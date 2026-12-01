#!/usr/bin/env node
// Sits between Codex's ACP adapter (@agentclientprotocol/codex-acp) and the codex program it starts
// as an app-server. The adapter starts each conversation with `thread/start` and does not say where
// it came from, so the Codex app takes it for a background conversation and leaves it out of its
// list. The relay adds `threadSource: "user"`, as the Codex app does for the conversations a user
// starts, so what a Codex member does in OpenTeam can be looked at, and gone on with, in the Codex
// app. Everything else passes through unchanged. The daemon points the adapter at it with
// CODEX_PATH (acp-stdio.mjs); it runs the codex on the path, the one the adapter brings with it.
import { spawn } from 'node:child_process'
import { accessSync, constants, realpathSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

export const CODEX_RELAY_PATH = fileURLToPath(import.meta.url)

// One line from the adapter to codex: a `thread/start` with no source gets the user's.
export function markThreadFromUser(line) {
  if (!line.includes('"thread/start"')) return line
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return line
  }
  if (message?.method !== 'thread/start' || (message.params && message.params.threadSource != null)) return line
  return JSON.stringify({ ...message, params: { ...(message.params ?? {}), threadSource: 'user' } })
}

// The codex on the path that is not this relay.
function findCodex(path = process.env.PATH ?? '') {
  const self = realpathSync(CODEX_RELAY_PATH)
  for (const folder of path.split(delimiter).filter(Boolean)) {
    const candidate = join(folder, 'codex')
    try {
      accessSync(candidate, constants.X_OK)
      if (realpathSync(candidate) !== self) return candidate
    } catch {
      // Not there, or not a program.
    }
  }
  return undefined
}

function main() {
  const codex = findCodex()
  if (!codex) {
    process.stderr.write('OpenTeam 的 Codex 中转找不到 codex 程序：它要和 @agentclientprotocol/codex-acp 一起运行（npx 会把 codex 放进 PATH）。\n')
    process.exit(1)
  }
  const child = spawn(codex, process.argv.slice(2), { stdio: ['pipe', 'inherit', 'inherit'] })
  createInterface({ input: process.stdin, crlfDelay: Infinity })
    .on('line', line => child.stdin.write(`${markThreadFromUser(line)}\n`))
    .on('close', () => child.stdin.end())
  child.stdin.on('error', () => {})
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => child.kill(signal))
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)))
  child.on('error', error => {
    process.stderr.write(`OpenTeam 的 Codex 中转没能启动 codex：${error.message}\n`)
    process.exit(1)
  })
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(CODEX_RELAY_PATH)) main()
