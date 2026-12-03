import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { checksOutcome, checksumProblems, commitMessage, compareVersions, extensionId, hasServiceWorker, parseArgs, planRelease, repoSlug, reservedEntries } from './release.mjs'

describe('release arguments', () => {
  it('reads the version and the options', () => {
    expect(parseArgs(['v1.46.0', '--cli', '0.11.0', '--remote', 'fork', '--branches', 'feat/x, main', '--trailer', 'A: b', '--trailer', 'C: d', '--no-load-check'])).toEqual({
      version: '1.46.0', cli: '0.11.0', remote: 'fork', branches: ['feat/x', 'main'], trailers: ['A: b', 'C: d'], loadCheck: false,
    })
    expect(parseArgs(['1.46.0'])).toEqual({ version: '1.46.0', trailers: [], loadCheck: true })
  })

  it('refuses a missing version, a missing value or an unknown option', () => {
    expect(() => parseArgs([])).toThrow('usage')
    expect(() => parseArgs(['1.0.0', '--cli'])).toThrow('--cli needs a value')
    expect(() => parseArgs(['1.0.0', '--cli', '--remote', 'fork'])).toThrow('--cli needs a value')
    expect(() => parseArgs(['1.0.0', '--push'])).toThrow('unknown option --push')
  })
})

describe('versions, remotes and the commit', () => {
  it('orders versions by number, not as text', () => {
    expect(compareVersions('1.10.0', '1.9.9')).toBeGreaterThan(0)
    expect(compareVersions('1.44.1', '1.45.0')).toBeLessThan(0)
    expect(compareVersions('2.0.0', '2.0.0')).toBe(0)
    expect(() => compareVersions('1.0', '1.0.0')).toThrow('not a version: 1.0')
  })

  it('reads owner/name from a GitHub remote', () => {
    expect(repoSlug('https://github.com/Lushangtu123/openteam.git')).toBe('Lushangtu123/openteam')
    expect(repoSlug('git@github.com:afumu/openteam.git')).toBe('afumu/openteam')
    expect(repoSlug('https://github.com/a/b')).toBe('a/b')
    expect(() => repoSlug('https://gitlab.com/a/b.git')).toThrow('not a GitHub remote')
  })

  it('names the versions in the commit, with trailers below', () => {
    expect(commitMessage('1.46.0')).toBe('chore: version 1.46.0')
    expect(commitMessage('1.46.0', '0.11.0', ['Co-Authored-By: X <x@example.com>'])).toBe('chore: version 1.46.0, CLI 0.11.0\n\nCo-Authored-By: X <x@example.com>')
  })

  it('computes the extension id Chrome gives this manifest\'s key', () => {
    const manifest = JSON.parse(readFileSync(new URL('../../public/manifest.json', import.meta.url), 'utf8'))
    expect(extensionId(manifest.key)).toBe('cnccbifloajlkjglmiojkpimjciamlpe')
  })
})

describe('what is left to do', () => {
  const fresh = {
    version: '1.46.0', packageVersion: '1.45.0', manifestVersion: '1.45.0', cliVersion: '0.10.0',
    headSubject: 'feat: something', cliChanged: false, trackedChanges: false, headSha: 'abc1234', releaseExists: false,
  }

  it('does everything for a new version', () => {
    expect(planRelease(fresh)).toEqual({ bump: true, commit: true, push: true, tag: true, waitRelease: true })
  })

  it('goes on from where it stopped: committed, tagged, published', () => {
    const committed = { ...fresh, packageVersion: '1.46.0', manifestVersion: '1.46.0', headSubject: 'chore: version 1.46.0' }
    expect(planRelease(committed)).toEqual({ bump: false, commit: false, push: true, tag: true, waitRelease: true })
    expect(planRelease({ ...committed, tagSha: 'abc1234' })).toEqual({ bump: false, commit: false, push: true, tag: false, waitRelease: true })
    expect(planRelease({ ...committed, tagSha: 'abc1234', releaseExists: true })).toMatchObject({ tag: false, waitRelease: false })
    // With a CLI version too.
    expect(planRelease({ ...committed, cli: '0.11.0', cliVersion: '0.11.0', headSubject: 'chore: version 1.46.0, CLI 0.11.0' })).toMatchObject({ bump: false, commit: false })
  })

  it('stops on what would publish the wrong thing', () => {
    expect(() => planRelease({ ...fresh, trackedChanges: true })).toThrow('uncommitted changes')
    expect(() => planRelease({ ...fresh, version: '1.45.0' })).toThrow('already 1.45.0')
    expect(() => planRelease({ ...fresh, version: '1.44.9' })).toThrow('not after the current version 1.45.0')
    expect(() => planRelease({ ...fresh, version: '1.46' })).toThrow('not a version')
    expect(() => planRelease({ ...fresh, cli: '0.10.0' })).toThrow('not after the current CLI version 0.10.0')
    // CLI files changed: a new CLI version is needed, or the same version would hold other files.
    expect(() => planRelease({ ...fresh, cliChanged: true })).toThrow('pass --cli <version> (now 0.10.0)')
    expect(planRelease({ ...fresh, cliChanged: true, cli: '0.11.0' })).toMatchObject({ bump: true })
    // A tag of that version that is not this commit.
    expect(() => planRelease({ ...fresh, tagSha: 'fff0000' })).toThrow('exists already')
    expect(() => planRelease({ ...fresh, packageVersion: '1.46.0', manifestVersion: '1.46.0', headSubject: 'chore: version 1.46.0', tagSha: 'fff0000' })).toThrow('points elsewhere (fff0000)')
  })
})

describe('waiting on CI and checking the published files', () => {
  it('waits for every Checks run of the commit, and names the failed', () => {
    const passed = { name: 'Checks', status: 'completed', conclusion: 'success', url: 'u1' }
    expect(checksOutcome([], 2)).toBeUndefined()
    expect(checksOutcome([passed], 2)).toBeUndefined()
    expect(checksOutcome([passed, { name: 'Checks', status: 'in_progress', conclusion: '' }], 2)).toBeUndefined()
    expect(checksOutcome([passed, passed, { name: 'Release', status: 'in_progress' }], 2)).toEqual({ passed: true, failed: [] })
    const failed = { name: 'Checks', status: 'completed', conclusion: 'failure', url: 'u2' }
    expect(checksOutcome([passed, failed], 2)).toEqual({ passed: false, failed: [failed] })
  })

  it('checks each file against SHA256SUMS.txt', () => {
    const sums = 'aaa  one.zip\nbbb  two.tgz\nccc  three.tgz\n'
    const digests = { 'one.zip': 'aaa', 'two.tgz': 'xxx' }
    expect(checksumProblems(sums, name => digests[name])).toEqual(['two.tgz does not match its checksum', 'three.tgz is missing'])
    expect(checksumProblems('aaa  one.zip', name => digests[name])).toEqual([])
  })

  it('needs the extension\'s own background service worker running', () => {
    const id = 'cnccbifloajlkjglmiojkpimjciamlpe'
    const page = { type: 'page', url: `chrome-extension://${id}/team.html` }
    expect(hasServiceWorker([page, { type: 'service_worker', url: `chrome-extension://${id}/background.js` }], id)).toBe(true)
    // Only the page, or another extension's worker: the background did not start.
    expect(hasServiceWorker([page], id)).toBe(false)
    expect(hasServiceWorker([page, { type: 'service_worker', url: 'chrome-extension://other/background.js' }], id)).toBe(false)
  })

  it('finds the names Chrome refuses at the top of an extension, iCloud copies too', () => {
    const folder = mkdtempSync(join(tmpdir(), 'openteam-reserved-'))
    try {
      writeFileSync(join(folder, 'manifest.json'), '{}')
      mkdirSync(join(folder, 'assets'))
      expect(reservedEntries(folder)).toEqual([])
      mkdirSync(join(folder, '_metadata 2'))
      expect(reservedEntries(folder)).toEqual(['_metadata 2'])
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })
})
