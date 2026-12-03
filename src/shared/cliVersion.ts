// The OpenTeam CLI this extension was released with. The daemon reports the version it runs (on
// /ping); one older than this may lack what this extension asks of it (a newer event, a command), so
// the user is told to update it. Read from the package at build time, so a release keeps the two in step.
import cliPackage from '../../packages/openteamcli/package.json'

export const EXPECTED_CLI_VERSION: string = cliPackage.version

export const CLI_INSTALL_COMMAND = 'npm install -g https://github.com/Lushangtu123/openteam/releases/latest/download/openteamcli.tgz'

function versionParts(version: string): number[] | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version)
  return match ? match.slice(1, 4).map(Number) : undefined
}

// True when the running CLI is older than expected. A daemon that reports no version predates the
// report itself, so it is older too.
export function cliUpdateNeeded(reported: string | undefined, expected: string = EXPECTED_CLI_VERSION): boolean {
  const want = versionParts(expected)
  if (!want) return false
  const have = reported ? versionParts(reported) : undefined
  if (!have) return true
  for (let index = 0; index < 3; index += 1) {
    if (have[index] !== want[index]) return have[index] < want[index]
  }
  return false
}
