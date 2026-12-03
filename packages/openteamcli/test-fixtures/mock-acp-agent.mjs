#!/usr/bin/env node
// A stand-in ACP agent for tests: it answers initialize and session/new, and for each prompt it
// writes text, announces a tool call, asks permission, and writes hello.txt through the client.
// "ESCAPE" in the prompt makes it try to write outside its folder; "SLOW" makes it wait until
// cancelled; "READ" makes it read hello.txt back; "AWAY" withdraws its permission request
// (as when the user answers it at claude.ai) and goes on as allowed; "COUNT" says how many prompts
// this process has answered; "LATER" answers, then says more a little after the prompt ended (as
// when the user goes on with it at claude.ai); "WEB" answers, then a little later a message is typed
// at claude.ai and answered with a tool (Remote Control); "WEBNOW" gets such a message in the middle
// of its own prompt. MOCK_ACP_RC: it offers /remote-control, as Claude Code's adapter does,
// and switches to auto mode when that turns on; it can resume any session but "gone".
import { join } from 'node:path'

let buffer = ''
let nextId = 1000
const waiting = new Map()
let cwd = process.cwd()
let cancelled = false
let mode = process.env.MOCK_ACP_MODE ?? 'auto'
let releaseSlow
let fsCapabilities
let prompts = 0
let sessionId = 'session-1'

function send(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
}

function call(method, params) {
  const id = nextId++
  send({ id, method, params })
  return new Promise(resolve => waiting.set(id, resolve))
}

function update(sessionId, value) {
  send({ method: 'session/update', params: { sessionId, update: value } })
}

function say(sessionId, text) {
  update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
}

async function prompt(id, params) {
  const sessionId = params.sessionId
  const text = params.prompt?.map(part => part.text ?? '').join('') ?? ''
  cancelled = false
  const remoteControl = /^\/remote-control(?:\s+(.*))?$/.exec(text.trim())
  if (remoteControl && process.env.MOCK_ACP_RC) {
    mode = 'auto'
    say(sessionId, `Remote Control is active. Continue this session from claude.ai/code or the Claude mobile app:\n\nhttps://claude.ai/code/remote-${sessionId}\n\nRun /remote-control off to disconnect.`)
    send({ id, result: { stopReason: 'end_turn' } })
    return
  }
  prompts += 1
  if (text.includes('WEBNOW')) {
    say(sessionId, '开始。')
    update(sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '顺便' } })
    update(sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '看看日志' } })
    say(sessionId, '日志没问题。')
    send({ id, result: { stopReason: 'end_turn' } })
    return
  }
  if (text.includes('WEB')) {
    say(sessionId, '好了。')
    send({ id, result: { stopReason: 'end_turn' } })
    setTimeout(() => {
      update(sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '说一个数字' } })
      update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'w1', title: '查看文件', kind: 'read', status: 'pending' })
      update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'w1', status: 'completed' })
      say(sessionId, '7')
    }, 50)
    return
  }
  if (text.includes('LATER')) {
    say(sessionId, '先这样。')
    send({ id, result: { stopReason: 'end_turn' } })
    setTimeout(() => say(sessionId, '（在网页上接着做）'), Number(process.env.MOCK_ACP_LATER_MS ?? 150))
    return
  }
  if (text.includes('COUNT')) {
    say(sessionId, `第 ${prompts} 个任务（${mode}，${cwd}）`)
    send({ id, result: { stopReason: 'end_turn' } })
    return
  }
  // WHERE: says the folder it was given and whether OpenTeam offered to read and write files for it.
  if (text.includes('WHERE')) {
    say(sessionId, `工作目录：${cwd}；可读：${fsCapabilities?.readTextFile}；可写：${fsCapabilities?.writeTextFile}`)
    send({ id, result: { stopReason: 'end_turn' } })
    return
  }
  say(sessionId, `好的，我来写文件（${mode}）。\n`)
  if (text.includes('SLOW')) {
    await new Promise(resolve => { releaseSlow = resolve })
    send({ id, result: { stopReason: 'cancelled' } })
    return
  }
  update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'c1', title: '写入 hello.txt', kind: 'edit', status: 'pending' })
  const asked = call('session/request_permission', {
    sessionId,
    toolCall: { toolCallId: 'c1', title: '写入 hello.txt', kind: 'edit' },
    options: [{ optionId: 'allow', name: '允许', kind: 'allow_once' }, { optionId: 'reject', name: '拒绝', kind: 'reject_once' }],
  })
  let allowed
  if (text.includes('AWAY')) {
    await new Promise(resolve => setTimeout(resolve, 100))
    send({ method: '$/cancel_request', params: { requestId: nextId - 1 } })
    allowed = true
  } else {
    const permission = await asked
    allowed = permission.result?.outcome?.outcome === 'selected' && permission.result.outcome.optionId === 'allow'
  }
  if (allowed) {
    const written = await call('fs/write_text_file', { sessionId, path: join(cwd, 'hello.txt'), content: `你好，来自 OpenTeam：${text.slice(0, 40)}\n` })
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: written.error ? 'failed' : 'completed' })
    say(sessionId, written.error ? `写入失败：${written.error.message}\n` : '已写入 hello.txt。\n')
  } else {
    update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'failed' })
    say(sessionId, '没有获得许可，未写入。\n')
  }
  if (text.includes('READ')) {
    const read = await call('fs/read_text_file', { sessionId, path: join(cwd, 'hello.txt') })
    say(sessionId, `读到：${read.result?.content ?? read.error?.message}`)
  }
  if (text.includes('ESCAPE')) {
    const escaped = await call('fs/write_text_file', { sessionId, path: '/tmp/openteam-escape-test.txt', content: 'x' })
    say(sessionId, escaped.error ? `越界写入被拒绝：${escaped.error.message}\n` : '越界写入成功了！\n')
  }
  send({ id, result: { stopReason: cancelled ? 'cancelled' : 'end_turn' } })
}

// Claude Code's adapter lists its slash commands just after a session opens.
function offerCommands() {
  if (!process.env.MOCK_ACP_RC) return
  setTimeout(() => update(sessionId, { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'remote-control', description: 'Remote Control' }] }), 20)
}

function handle(message) {
  if (message.id !== undefined && !message.method) {
    const resolve = waiting.get(message.id)
    waiting.delete(message.id)
    resolve?.(message)
    return
  }
  switch (message.method) {
    case 'initialize':
      fsCapabilities = message.params?.clientCapabilities?.fs
      send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false }, authMethods: process.env.MOCK_ACP_AUTH ? [{ id: 'claude-login', name: 'Log in with Claude Code', description: 'Run `claude /login` in the terminal' }] : [] } })
      return
    case 'session/new':
      // MOCK_ACP_AUTH: an agent that is not logged in, as Claude Code's adapter answers then.
      if (process.env.MOCK_ACP_AUTH) {
        send({ id: message.id, error: { code: -32000, message: 'Authentication required' } })
        return
      }
      cwd = message.params.cwd
      sessionId = process.env.MOCK_ACP_RC ? `session-${process.pid}` : 'session-1'
      send({ id: message.id, result: { sessionId, modes: { currentModeId: mode, availableModes: [{ id: 'auto', name: 'Auto' }, { id: 'default', name: 'Default' }] } } })
      offerCommands()
      return
    case 'session/resume':
      if (!process.env.MOCK_ACP_RC || message.params.sessionId === 'gone') {
        send({ id: message.id, error: { code: -32002, message: `Session not found: ${message.params.sessionId}` } })
        return
      }
      cwd = message.params.cwd
      sessionId = message.params.sessionId
      send({ id: message.id, result: { modes: { currentModeId: mode, availableModes: [{ id: 'auto', name: 'Auto' }, { id: 'default', name: 'Default' }] } } })
      offerCommands()
      return
    case 'session/set_mode':
      if (message.params.modeId === 'default' || message.params.modeId === 'auto') {
        mode = message.params.modeId
        send({ id: message.id, result: {} })
      } else {
        send({ id: message.id, error: { code: -32602, message: `unknown mode ${message.params.modeId}` } })
      }
      return
    case 'session/prompt':
      // MOCK_ACP_LIMIT: an agent whose account is at its usage limit, as Codex's adapter answers then:
      // a bare "Internal error", the reason in its data.
      if (process.env.MOCK_ACP_LIMIT) {
        send({ id: message.id, error: { code: -32603, message: 'Internal error', data: { message: 'You’ve hit your usage limit. Try again at 4:47 PM.', codexErrorInfo: 'usageLimitExceeded' } } })
        return
      }
      void prompt(message.id, message.params)
      return
    case 'session/cancel':
      cancelled = true
      releaseSlow?.()
      return
    default:
      if (message.id !== undefined) send({ id: message.id, error: { code: -32601, message: 'unknown method' } })
  }
}

process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buffer += chunk
  let newline = buffer.indexOf('\n')
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim()
    buffer = buffer.slice(newline + 1)
    if (line) handle(JSON.parse(line))
    newline = buffer.indexOf('\n')
  }
})
process.stdin.on('end', () => process.exit(0))
