// One command for a release: bump the versions, check and package, commit, push, wait for CI, tag,
// wait for the release workflow, then download what it published and check it against the local
// build (checksums, contents, versions, and the extension loading in a headless Chrome). The local
// build is loaded in that Chrome too before anything is pushed, so a build that does not load is
// never published.
//
//   npm run release -- <version> [--cli <version>] [--remote <name>] [--branches a,b]
//                                [--trailer "<line>"]... [--no-load-check]
//
// Where to push comes from --remote / --branches, or from this clone's git config, so a fork never
// pushes to the upstream by default:
//   git config openteam.releaseRemote fork
//   git config openteam.releaseBranches feat/modern-ui,main
// Without branches it pushes the current branch.
//
// It stops at the first problem and says what to do. Running the same command again goes on from
// where it stopped: versions already bumped and committed, a tag already pushed, a release already
// published are each kept.
//
// The CLI (packages/openteamcli) gets a new version only with --cli; when its files changed since the
// last release and --cli is missing, it stops, since the published package would otherwise change
// under the same version.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const CI_TIMEOUT_MS = 25 * 60_000
const POLL_MS = 10_000

export function parseArgs(argv) {
  const options = { trailers: [], loadCheck: true }
  const rest = []
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const value = () => {
      const next = argv[index + 1]
      if (next === undefined || next.startsWith('--')) throw new Error(`${arg} needs a value`)
      index += 1
      return next
    }
    if (arg === '--cli') options.cli = value()
    else if (arg === '--remote') options.remote = value()
    else if (arg === '--branches') options.branches = value().split(',').map(item => item.trim()).filter(Boolean)
    else if (arg === '--trailer') options.trailers.push(value())
    else if (arg === '--no-load-check') options.loadCheck = false
    else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`)
    else rest.push(arg)
  }
  if (rest.length !== 1) throw new Error('usage: npm run release -- <version> [--cli <version>] [--remote <name>] [--branches a,b] [--trailer "<line>"] [--no-load-check]')
  options.version = rest[0].replace(/^v/, '')
  return options
}

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/

// Negative when a comes before b.
export function compareVersions(a, b) {
  const left = VERSION.exec(a)
  const right = VERSION.exec(b)
  if (!left || !right) throw new Error(`not a version: ${left ? b : a}`)
  for (let index = 1; index <= 3; index += 1) {
    const diff = Number(left[index]) - Number(right[index])
    if (diff !== 0) return diff
  }
  return 0
}

// owner/name of a GitHub remote URL (https or ssh).
export function repoSlug(url) {
  const match = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.trim())
  if (!match) throw new Error(`not a GitHub remote: ${url}`)
  return `${match[1]}/${match[2]}`
}

export function commitMessage(version, cli, trailers = []) {
  const subject = `chore: version ${version}${cli ? `, CLI ${cli}` : ''}`
  return trailers.length ? `${subject}\n\n${trailers.join('\n')}` : subject
}

// What is left to do, from where the repository stands. Throws what stands in the way.
export function planRelease(facts) {
  const { version, cli, packageVersion, manifestVersion, cliVersion, headSubject, cliChanged, trackedChanges, tagSha, headSha, releaseExists } = facts
  if (!VERSION.test(version)) throw new Error(`not a version: ${version}`)
  if (cli !== undefined && !VERSION.test(cli)) throw new Error(`not a CLI version: ${cli}`)
  const bumped = packageVersion === version && manifestVersion === version && (cli === undefined || cliVersion === cli)
  const committed = bumped && headSubject === commitMessage(version, cli)
  if (trackedChanges) throw new Error('there are uncommitted changes to tracked files: commit or stash them first')
  if (!committed) {
    if (packageVersion === version && headSubject !== commitMessage(version, cli)) {
      throw new Error(`package.json is already ${version}, but the last commit is not "${commitMessage(version, cli)}"`)
    }
    if (compareVersions(version, packageVersion) <= 0) throw new Error(`${version} is not after the current version ${packageVersion}`)
    if (cli !== undefined && compareVersions(cli, cliVersion) <= 0) throw new Error(`CLI ${cli} is not after the current CLI version ${cliVersion}`)
    if (cli === undefined && cliChanged) throw new Error(`the CLI (packages/openteamcli) changed since the last release: pass --cli <version> (now ${cliVersion})`)
  }
  if (tagSha && committed && tagSha !== headSha) throw new Error(`the tag v${version} exists and points elsewhere (${tagSha.slice(0, 7)})`)
  if (tagSha && !committed) throw new Error(`the tag v${version} exists already`)
  return {
    bump: !committed,
    commit: !committed,
    // Each time: CI decides on the commit, and pushing what is there already is harmless.
    push: true,
    tag: !tagSha,
    waitRelease: !releaseExists,
  }
}

// The Checks runs of a commit: undefined while waiting, else whether all passed (with the failed).
export function checksOutcome(runs, expected) {
  const checks = runs.filter(run => run.name === 'Checks')
  if (checks.length < expected || checks.some(run => run.status !== 'completed')) return undefined
  const failed = checks.filter(run => run.conclusion !== 'success')
  return { passed: failed.length === 0, failed }
}

// SHA256SUMS.txt against the files: the names that do not match (or are missing).
export function checksumProblems(sums, digestOf) {
  const problems = []
  for (const line of sums.split('\n').map(item => item.trim()).filter(Boolean)) {
    const [digest, name] = line.split(/\s+/)
    const actual = digestOf(name)
    if (actual !== digest) problems.push(actual === undefined ? `${name} is missing` : `${name} does not match its checksum`)
  }
  return problems
}

// The extension's id from the manifest's key, as Chrome computes it.
export function extensionId(key) {
  const digest = createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex').slice(0, 32)
  return [...digest].map(char => String.fromCharCode(97 + parseInt(char, 16))).join('')
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

// Every file under a folder, by relative path, with its digest.
function treeDigests(folder) {
  const files = new Map()
  const walk = dir => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else files.set(relative(folder, path), sha256(path))
    }
  }
  walk(folder)
  return files
}

function sameTree(left, right) {
  const a = treeDigests(left)
  const b = treeDigests(right)
  const names = new Set([...a.keys(), ...b.keys()])
  return [...names].filter(name => a.get(name) !== b.get(name))
}

function createShell() {
  return {
    run(command, args, options = {}) {
      return execFileSync(command, args, { cwd: root, encoding: 'utf8', stdio: options.quiet ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'pipe', 'inherit'], ...options }).trim()
    },
    show(command, args) {
      execFileSync(command, args, { cwd: root, stdio: 'inherit' })
    },
    tryRun(command, args) {
      try {
        return execFileSync(command, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
      } catch {
        return undefined
      }
    },
  }
}

const sleep = ms => new Promise(resolveSleep => setTimeout(resolveSleep, ms))

function step(text) {
  console.log(`\n== ${text}`)
}

async function waitForChecks(sh, slug, sha, expected) {
  const started = Date.now()
  while (Date.now() - started < CI_TIMEOUT_MS) {
    const runs = JSON.parse(sh.run('gh', ['run', 'list', '--repo', slug, '--commit', sha, '--json', 'name,status,conclusion,url'], { quiet: true }) || '[]')
    const outcome = checksOutcome(runs, expected)
    if (outcome?.passed) return
    if (outcome) throw new Error(`CI failed on ${sha.slice(0, 7)}: ${outcome.failed.map(run => run.url).join(' ')}`)
    await sleep(POLL_MS)
  }
  throw new Error(`CI did not finish in ${CI_TIMEOUT_MS / 60_000} minutes`)
}

async function waitForRelease(sh, slug, tag) {
  const started = Date.now()
  while (Date.now() - started < CI_TIMEOUT_MS) {
    const runs = JSON.parse(sh.run('gh', ['run', 'list', '--repo', slug, '--workflow', 'release.yml', '--branch', tag, '--json', 'databaseId,status,conclusion,url'], { quiet: true }) || '[]')
    const run = runs[0]
    if (run?.status === 'completed') {
      if (run.conclusion !== 'success') throw new Error(`the release workflow failed: ${run.url}`)
      return
    }
    await sleep(POLL_MS)
  }
  throw new Error(`the release workflow did not finish in ${CI_TIMEOUT_MS / 60_000} minutes`)
}

// Downloads the published files and checks them against release/.
function verifyPublished(sh, slug, tag, version, cli) {
  const work = mkdtempSync(join(tmpdir(), 'openteam-release-check-'))
  try {
    const published = join(work, 'published')
    sh.run('gh', ['release', 'download', tag, '--repo', slug, '--dir', published], { quiet: true })
    const problems = checksumProblems(readFileSync(join(published, 'SHA256SUMS.txt'), 'utf8'), name => existsSync(join(published, name)) ? sha256(join(published, name)) : undefined)
    const zipName = `openteam-extension-${tag}.zip`
    const local = join(root, 'release')
    for (const name of readdirSync(published).filter(item => item.endsWith('.tgz'))) {
      if (!existsSync(join(local, name))) problems.push(`${name} is not in the local release/`)
      else if (!gunzipSync(readFileSync(join(published, name))).equals(gunzipSync(readFileSync(join(local, name))))) problems.push(`${name} differs from the local build`)
    }
    const unpacked = join(work, 'extension')
    const localUnpacked = join(work, 'local-extension')
    sh.run('unzip', ['-q', join(published, zipName), '-d', unpacked], { quiet: true })
    sh.run('unzip', ['-q', join(local, zipName), '-d', localUnpacked], { quiet: true })
    if (reservedEntries(unpacked).length) problems.push(`the ZIP holds ${reservedEntries(unpacked).join(', ')}`)
    const differing = sameTree(unpacked, localUnpacked)
    if (differing.length) problems.push(`the ZIP differs from the local build: ${differing.slice(0, 5).join(', ')}`)
    const manifest = readJson(join(unpacked, 'manifest.json'))
    if (manifest.version !== version) problems.push(`the ZIP's manifest says ${manifest.version}`)
    const cliFolder = join(work, 'cli')
    mkdirSync(cliFolder)
    sh.run('tar', ['-xzf', join(published, 'openteamcli.tgz'), '-C', cliFolder], { quiet: true })
    const cliVersion = readJson(join(cliFolder, 'package', 'package.json')).version
    if (cli !== undefined && cliVersion !== cli) problems.push(`the CLI package says ${cliVersion}, not ${cli}`)
    if (problems.length) throw new Error(`the published release has problems:\n- ${problems.join('\n- ')}`)
    console.log(`published files match the local build (extension ${manifest.version}, CLI ${cliVersion})`)
    return unpacked
  } catch (error) {
    rmSync(work, { recursive: true, force: true })
    throw error
  }
}

// Chrome for Testing as Playwright installs it, if it is there.
function findTestChrome() {
  const caches = [join(homedir(), 'Library/Caches/ms-playwright'), join(homedir(), '.cache/ms-playwright')]
  for (const cache of caches.filter(existsSync)) {
    for (const build of readdirSync(cache).filter(name => name.startsWith('chromium-')).sort().reverse()) {
      const candidates = [
        join(cache, build, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
        join(cache, build, 'chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
        join(cache, build, 'chrome-linux/chrome'),
        join(cache, build, 'chrome-linux64/chrome'),
      ]
      const found = candidates.find(existsSync)
      if (found) return found
    }
  }
  return undefined
}

// Loads an unpacked extension in a throwaway headless Chrome and opens its page: the version it
// reports, the errors the page throws, and whether the background service worker is running.
async function loadCheck(unpacked, version, what) {
  const chromePath = findTestChrome()
  // Missing Chrome stops the release rather than skipping: the check is what keeps a broken build
  // from being published.
  if (!chromePath) throw new Error('no Chrome for Testing for the load check: run npx playwright install chromium, or pass --no-load-check')
  const { spawn } = await import('node:child_process')
  const id = extensionId(readJson(join(unpacked, 'manifest.json')).key)
  const profile = mkdtempSync(join(tmpdir(), 'openteam-release-chrome-'))
  const chrome = spawn(chromePath, ['--headless=new', '--no-first-run', '--remote-debugging-port=0', `--user-data-dir=${profile}`, `--disable-extensions-except=${unpacked}`, `--load-extension=${unpacked}`, '--window-size=1400,900'], { stdio: 'ignore' })
  try {
    let port
    for (let attempt = 0; attempt < 100 && !port; attempt += 1) {
      await sleep(100)
      const file = join(profile, 'DevToolsActivePort')
      if (existsSync(file)) port = readFileSync(file, 'utf8').split('\n')[0]
    }
    if (!port) throw new Error('the headless Chrome did not start')
    const socket = new WebSocket((await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).webSocketDebuggerUrl)
    await new Promise((resolveOpen, rejectOpen) => {
      socket.addEventListener('open', resolveOpen)
      socket.addEventListener('error', rejectOpen)
    })
    let nextId = 0
    const pending = new Map()
    const errors = []
    socket.addEventListener('message', event => {
      const message = JSON.parse(String(event.data))
      if (message.id && pending.has(message.id)) {
        pending.get(message.id)(message)
        pending.delete(message.id)
      } else if (message.method === 'Runtime.exceptionThrown') errors.push(message.params?.exceptionDetails?.exception?.description ?? message.params?.exceptionDetails?.text ?? 'exception')
    })
    const send = (method, params = {}, sessionId) => new Promise(resolveSend => {
      nextId += 1
      pending.set(nextId, resolveSend)
      socket.send(JSON.stringify({ id: nextId, method, params, ...(sessionId ? { sessionId } : {}) }))
    })
    await sleep(1500)
    const target = await send('Target.createTarget', { url: `chrome-extension://${id}/team.html` })
    const session = (await send('Target.attachToTarget', { targetId: target.result.targetId, flatten: true })).result.sessionId
    await send('Runtime.enable', {}, session)
    await sleep(3000)
    const result = await send('Runtime.evaluate', { expression: '({ version: chrome.runtime.getManifest().version, drawn: document.body.innerText.length })', returnByValue: true }, session)
    // A service worker that throws while it starts is not registered, so it has no target.
    const targets = (await send('Target.getTargets')).result?.targetInfos ?? []
    socket.close()
    const value = result.result?.result?.value
    if (value?.version !== version) throw new Error(`${what}: the extension page reports version ${value?.version ?? 'nothing'}`)
    if (!value.drawn) throw new Error(`${what}: the extension page drew nothing`)
    if (errors.length) throw new Error(`${what}: the extension page threw:\n${errors.slice(0, 3).join('\n')}`)
    if (!hasServiceWorker(targets, id)) throw new Error(`${what}: the background service worker is not running`)
    console.log(`${what} loads: version ${value.version}, background running, no errors`)
  } finally {
    chrome.kill('SIGKILL')
    await sleep(500)
    rmSync(profile, { recursive: true, force: true })
  }
}

// Names Chrome reserves (_metadata, or an iCloud copy such as "_metadata 2"): an extension holding
// one does not load.
export function reservedEntries(folder) {
  return readdirSync(folder).filter(name => name.startsWith('_'))
}

export function hasServiceWorker(targets, id) {
  return targets.some(target => target.type === 'service_worker' && target.url?.startsWith(`chrome-extension://${id}/`))
}

// The release ZIP as built here, checked before anything is pushed: a build that does not load stops
// the release while it can still be fixed, instead of being found after it is published.
export async function checkLocalBuild(zipPath, version, { load = true } = {}) {
  const work = mkdtempSync(join(tmpdir(), 'openteam-release-local-'))
  try {
    const unpacked = join(work, 'extension')
    execFileSync('unzip', ['-q', zipPath, '-d', unpacked])
    if (reservedEntries(unpacked).length) throw new Error(`the local ZIP holds ${reservedEntries(unpacked).join(', ')}`)
    const manifestVersion = readJson(join(unpacked, 'manifest.json')).version
    if (manifestVersion !== version) throw new Error(`the local ZIP's manifest says ${manifestVersion}, not ${version}`)
    if (load) await loadCheck(unpacked, version, 'the local build')
    else console.log(`the local ZIP says ${version} (load check off)`)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

function bumpVersions(sh, version, cli) {
  sh.run('npm', ['version', version, '--no-git-tag-version', '--allow-same-version'], { quiet: true })
  const manifestPath = join(root, 'public/manifest.json')
  const manifest = readFileSync(manifestPath, 'utf8')
  const current = readJson(manifestPath).version
  writeFileSync(manifestPath, manifest.replace(`"version": "${current}"`, `"version": "${version}"`))
  if (readJson(manifestPath).version !== version) throw new Error('could not set the version in public/manifest.json')
  if (cli !== undefined) sh.run('npm', ['version', cli, '--no-git-tag-version', '--allow-same-version'], { cwd: join(root, 'packages/openteamcli'), quiet: true })
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const sh = createShell()
  const { version, cli } = options
  const tag = `v${version}`

  step('Checking where things stand')
  const remote = options.remote ?? sh.tryRun('git', ['config', 'openteam.releaseRemote'])
  if (!remote) throw new Error(`say where to push: --remote <name>, or git config openteam.releaseRemote <name> (remotes: ${sh.run('git', ['remote']).split('\n').join(', ')})`)
  const slug = repoSlug(sh.run('git', ['remote', 'get-url', remote]))
  const currentBranch = sh.run('git', ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (currentBranch === 'HEAD') throw new Error('not on a branch')
  const configuredBranches = sh.tryRun('git', ['config', 'openteam.releaseBranches'])
  const branches = options.branches ?? (configuredBranches ? configuredBranches.split(',').map(item => item.trim()).filter(Boolean) : [currentBranch])
  if (!sh.tryRun('gh', ['auth', 'status'])) throw new Error('gh is not signed in: run gh auth login')
  const lastTag = sh.tryRun('git', ['describe', '--tags', '--abbrev=0', '--match', 'v*'])
  const cliChanged = lastTag ? Boolean(sh.run('git', ['diff', '--name-only', lastTag, 'HEAD', '--', 'packages/openteamcli', ':!packages/openteamcli/package.json'])) : false
  sh.tryRun('git', ['fetch', '--quiet', remote, 'tag', tag])
  const plan = planRelease({
    version,
    cli,
    packageVersion: readJson(join(root, 'package.json')).version,
    manifestVersion: readJson(join(root, 'public/manifest.json')).version,
    cliVersion: readJson(join(root, 'packages/openteamcli/package.json')).version,
    headSubject: sh.run('git', ['log', '-1', '--format=%s']),
    cliChanged,
    trackedChanges: Boolean(sh.run('git', ['status', '--porcelain', '--untracked-files=no'])),
    tagSha: sh.tryRun('git', ['rev-parse', '--verify', '--quiet', `${tag}^{commit}`]),
    headSha: sh.run('git', ['rev-parse', 'HEAD']),
    releaseExists: Boolean(sh.tryRun('gh', ['release', 'view', tag, '--repo', slug, '--json', 'tagName'])),
  })
  console.log(`${slug}: ${tag}${cli ? `, CLI ${cli}` : ''}; pushing ${branches.join(', ')} to ${remote}`)

  const localZip = join(root, 'release', `openteam-extension-${tag}.zip`)
  if (plan.bump) {
    step('Setting the versions')
    bumpVersions(sh, version, cli)
  }
  if (plan.commit) {
    const versionFiles = ['package.json', 'package-lock.json', 'public/manifest.json', ...(cli ? ['packages/openteamcli/package.json'] : [])]
    try {
      step('Typecheck, tests, build and package')
      sh.show('npm', ['run', 'verify'])
      // dist/_metadata is Chrome's, in a folder it has loaded: it stays (the ZIP leaves it out).
      // Deleting it while Chrome writes it again left an iCloud conflict copy, "_metadata 2", that
      // Chrome refuses to load.
      sh.show('npm', ['run', 'package', '--', '--tag', tag])
      step('Loading the local build')
      await checkLocalBuild(localZip, version, { load: options.loadCheck })
      step('Committing')
      sh.run('git', ['add', ...versionFiles])
      sh.run('git', ['commit', '-q', '-m', commitMessage(version, cli, options.trailers)])
    } catch (error) {
      // These files were clean when it started (checked above): only the new versions are undone,
      // so the same command starts over once the problem is fixed.
      sh.tryRun('git', ['restore', '--staged', '--worktree', '--source=HEAD', '--', ...versionFiles])
      throw error
    }
  } else {
    if (!existsSync(localZip)) {
      step('Packaging (release/ was missing)')
      sh.show('npm', ['run', 'build'])
      sh.show('npm', ['run', 'package', '--', '--tag', tag])
    }
    // Going on from a commit made earlier: check again before it is published.
    if (plan.waitRelease) {
      step('Loading the local build')
      await checkLocalBuild(localZip, version, { load: options.loadCheck })
    }
  }
  const sha = sh.run('git', ['rev-parse', 'HEAD'])

  step(`Pushing ${sha.slice(0, 7)} and waiting for CI`)
  sh.show('git', ['push', '-q', remote, ...branches.map(branch => `HEAD:refs/heads/${branch}`)])
  await waitForChecks(sh, slug, sha, branches.length)
  console.log('CI passed')

  if (plan.tag) {
    step(`Tagging ${tag}`)
    sh.run('git', ['tag', '-a', tag, '-m', `OpenTeam ${tag}`, sha])
  }
  sh.show('git', ['push', '-q', remote, `refs/tags/${tag}`])
  if (plan.waitRelease) {
    step('Waiting for the release workflow')
    // The run appears a few seconds after the tag.
    await sleep(5_000)
    await waitForRelease(sh, slug, tag)
  }

  step('Checking the published files')
  const unpacked = verifyPublished(sh, slug, tag, version, cli)
  try {
    if (options.loadCheck) await loadCheck(unpacked, version, 'the published extension')
  } finally {
    rmSync(resolve(unpacked, '..'), { recursive: true, force: true })
  }
  console.log(`\nReleased ${tag}: https://github.com/${slug}/releases/tag/${tag}`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(`\nStopped: ${error instanceof Error ? error.message : String(error)}`)
    console.error('Fix it and run the same command again: what is done already is kept.')
    process.exit(1)
  })
}
