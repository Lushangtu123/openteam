import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CODEX_RELAY_PATH, markThreadFromUser } from './codex-relay.mjs'

const folders = []
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

describe('the Codex relay', () => {
  it('marks a conversation the adapter starts as the user\'s, so the Codex app lists it, and leaves the rest as it is', () => {
    const start = JSON.stringify({ id: 3, method: 'thread/start', params: { cwd: '/w', model: 'm' } })
    expect(JSON.parse(markThreadFromUser(start))).toEqual({ id: 3, method: 'thread/start', params: { cwd: '/w', model: 'm', threadSource: 'user' } })
    // A source already given, another request, an answer, and what is not JSON: unchanged.
    const given = JSON.stringify({ id: 4, method: 'thread/start', params: { threadSource: 'cli' } })
    expect(markThreadFromUser(given)).toBe(given)
    for (const line of [JSON.stringify({ id: 5, method: 'turn/start', params: {} }), JSON.stringify({ id: 6, result: {} }), 'not json', '']) expect(markThreadFromUser(line)).toBe(line)
  })

  it('runs the codex on the path with the adapter\'s arguments, passing lines both ways', async () => {
    // A stand-in codex that answers each line with what it got, and its arguments.
    const folder = mkdtempSync(join(tmpdir(), 'ot-relay-'))
    folders.push(folder)
    const fake = join(folder, 'codex')
    writeFileSync(fake, `#!/usr/bin/env node
const readline = require('node:readline')
readline.createInterface({ input: process.stdin }).on('line', line => process.stdout.write(JSON.stringify({ args: process.argv.slice(2), got: JSON.parse(line) }) + '\\n'))
`)
    chmodSync(fake, 0o755)
    const relay = spawn(process.execPath, [CODEX_RELAY_PATH, 'app-server'], { env: { ...process.env, PATH: `${folder}:${process.env.PATH}` }, stdio: ['pipe', 'pipe', 'pipe'] })
    const answer = new Promise(resolve => relay.stdout.once('data', data => resolve(JSON.parse(String(data).split('\n')[0]))))
    relay.stdin.write(JSON.stringify({ id: 1, method: 'thread/start', params: { cwd: '/w' } }) + '\n')
    expect(await answer).toEqual({ args: ['app-server'], got: { id: 1, method: 'thread/start', params: { cwd: '/w', threadSource: 'user' } } })
    relay.stdin.end()
    expect(await new Promise(resolve => relay.on('exit', resolve))).toBe(0)
  })

  it('says so when there is no codex to run', async () => {
    const relay = spawn(process.execPath, [CODEX_RELAY_PATH, 'app-server'], { env: { ...process.env, PATH: '/nonexistent' }, stdio: ['pipe', 'pipe', 'pipe'] })
    let stderr = ''
    relay.stderr.on('data', data => { stderr += data })
    expect(await new Promise(resolve => relay.on('exit', resolve))).toBe(1)
    expect(stderr).toContain('找不到 codex')
  })
})
