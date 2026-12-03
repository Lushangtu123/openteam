import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { EXPECTED_CLI_VERSION, cliUpdateNeeded } from './cliVersion'

describe('OpenTeam CLI version', () => {
  it('is the CLI package this extension is built with', () => {
    const cliPackage = JSON.parse(readFileSync(new URL('../../packages/openteamcli/package.json', import.meta.url), 'utf8'))
    expect(EXPECTED_CLI_VERSION).toBe(cliPackage.version)
  })

  it('asks for an update only when the running CLI is older, by number', () => {
    expect(cliUpdateNeeded('0.10.0', '0.11.0')).toBe(true)
    expect(cliUpdateNeeded('0.9.9', '0.10.0')).toBe(true)
    expect(cliUpdateNeeded('0.11.0', '0.11.0')).toBe(false)
    // A newer one (a local build) and a later major are fine.
    expect(cliUpdateNeeded('0.12.0', '0.11.0')).toBe(false)
    expect(cliUpdateNeeded('1.0.0', '0.11.0')).toBe(false)
  })

  it('counts a daemon that reports no version as older, and ignores what is not a version', () => {
    expect(cliUpdateNeeded(undefined, '0.11.0')).toBe(true)
    expect(cliUpdateNeeded('dev', '0.11.0')).toBe(true)
    expect(cliUpdateNeeded('0.1.0', 'unknown')).toBe(false)
  })
})
