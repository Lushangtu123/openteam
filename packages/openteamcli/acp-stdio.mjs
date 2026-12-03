// Runs one prompt on a local agent that speaks ACP (Agent Client Protocol: JSON-RPC 2.0, one message
// per line, over the agent's stdin and stdout), as Claude Code, Codex and Gemini CLI do through their
// ACP adapters. The agent works in one folder: OpenTeam answers its file reads and writes only inside
// that folder, and asks the user (through `requestPermission`) whenever the agent asks permission
// for a tool call.
import { accessSync, chmodSync, constants } from 'node:fs'
import { CODEX_RELAY_PATH } from './codex-relay.mjs'
import { spawn } from 'node:child_process'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

const ACP_PROTOCOL_VERSION = 1
const STDERR_TAIL_CHARS = 2000
const CANCEL_GRACE_MS = 2000
// How long a new session has to list its slash commands (Remote Control among them).
const COMMANDS_WAIT_MS = 3000
// Of what was said in a session between OpenTeam's prompts, the latest this many characters are kept.
const ELSEWHERE_KEEP_CHARS = 6000
const MAX_READ_BYTES = 2 * 1024 * 1024

export class AcpError extends Error {
  constructor(message, code) {
    super(message)
    this.code = code
  }
}

// ACP's error for an agent that is not logged in.
const AUTH_REQUIRED_CODE = -32000

// What to tell the user when the agent refuses for lack of a usable account. Agents give this one
// answer both when nobody is logged in and when the account cannot be used (Claude Code says so for
// a subscription with a payment past due), so the user is told how to see the agent's own reason.
export function loginHint(authMethods) {
  const ways = (Array.isArray(authMethods) ? authMethods : [])
    .map(method => [method?.name, method?.description].filter(text => typeof text === 'string' && text.trim()).join('：'))
    .filter(Boolean)
  return [
    '本机智能体不能用你的账号：可能还没有登录，或者账号/订阅暂时不能用。',
    '在终端里直接用一次这个智能体就能看到具体原因（例如 Claude Code：运行 claude -p "hi"）。',
    ways.length ? `登录方式：${ways.join('；')}。` : '',
  ].filter(Boolean).join('')
}

/**
 * `agent.mode`: the session mode to start in (ACP `session/set_mode`), e.g. `default` for Claude
 * Code, where it asks before every edit and command instead of deciding by itself.
 *
 * @param {{ command: string, args?: string[], env?: Record<string, string>, mode?: string }} agent
 * @param {{
 *   prompt: string,
 *   cwd: string,
 *   agentCwd?: string,
 *   timeoutMs: number,
 *   signal?: AbortSignal,
 *   onEvent?: (event: Record<string, unknown>) => void,
 *   requestPermission?: (request: { toolCall: Record<string, unknown>, options: Array<{ optionId: string, name: string, kind: string }> }) => Promise<string | undefined>,
 * }} input
 */
// `input.agentCwd`: an agent on another machine (started over SSH, say) works in this folder there.
// The command still starts in `cwd` on this machine, the session is opened in `agentCwd`, and
// OpenTeam does not offer to read or write files for it: its paths are not this machine's.
// The environment an agent starts in. Codex's adapter is pointed at the relay that marks its
// conversations as the user's, so the Codex app lists them (codex-relay.mjs), unless the user named
// a codex of their own.
export function agentEnvironment(agent, base = process.env) {
  const env = { ...base, ...(agent.env ?? {}) }
  const codexAdapter = [agent.command, ...(agent.args ?? [])].some(part => typeof part === 'string' && /codex-acp(@|$)/.test(part))
  if (!codexAdapter || env.CODEX_PATH) return env
  ensureRunnable(CODEX_RELAY_PATH)
  return { ...env, CODEX_PATH: CODEX_RELAY_PATH }
}

// The adapter runs CODEX_PATH as a program: the relay must be executable, whatever the install did.
function ensureRunnable(path) {
  try {
    accessSync(path, constants.X_OK)
  } catch {
    try {
      chmodSync(path, 0o755)
    } catch {
      // Left as it is: the adapter says it could not start codex.
    }
  }
}

// A Claude Code adapter (claude-agent-acp). Its sessions stay open between tasks with Remote
// Control on, so the member's conversation can be followed and continued at claude.ai/code.
// `agent.keepSession` says otherwise for any agent.
export function keepsSession(agent) {
  if (typeof agent.keepSession === 'boolean') return agent.keepSession
  return [agent.command, ...(agent.args ?? [])].some(part => typeof part === 'string' && /claude-agent-acp(@|$)/.test(part))
}

// One prompt, and the agent ends after it. `input.conversationId`: the member's conversation to go
// on with (a new one when the agent cannot); the result names the conversation it went into, as
// the started event does, for the next task.
export async function runStdioAcpAgent(agent, input) {
  const controller = new AbortController()
  let timedOut = false
  const timeout = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, input.timeoutMs)
  const abort = () => controller.abort()
  input.signal?.addEventListener('abort', abort, { once: true })
  let session
  try {
    session = await openAcpSession(agent, { cwd: input.cwd, agentCwd: input.agentCwd, conversationId: input.conversationId, mode: agent.mode, signal: controller.signal })
    ;(input.onEvent ?? (() => {}))({ kind: 'started', conversationId: session.sessionId, ...(session.continued ? { continued: true } : {}) })
    const result = await session.prompt({ prompt: input.prompt, signal: controller.signal, onEvent: input.onEvent, requestPermission: input.requestPermission })
    return { ...result, conversationId: session.sessionId }
  } catch (error) {
    // An agent that answers the stop at the time limit ends its prompt as cancelled: still a timeout.
    if (timedOut) throw new AcpError('本地智能体运行超时。')
    if (input.signal?.aborted) throw new AcpError('本地智能体运行已取消。')
    throw error
  } finally {
    clearTimeout(timeout)
    input.signal?.removeEventListener('abort', abort)
    await session?.close()
  }
}

/**
 * Starts the agent and opens a session in it, which can take one prompt after another.
 *
 * - `conversationId`: the session to go on with (ACP `session/resume`); a new one when it cannot.
 * - `remoteControlName`: turns on Remote Control under this name, if the agent offers
 *   `/remote-control` (Claude Code's adapter does); `remoteUrl` is then its link.
 * - `mode`: the mode to start in, when the session is in another.
 * - `signal`: stops the start.
 * - `commandsWaitMs`: how long to wait for the agent to list its slash commands.
 *
 * Between prompts the agent may go on working for someone else (a message typed at claude.ai):
 * what it says then is not reported, and its permission requests wait for an answer there.
 */
export async function openAcpSession(agent, options) {
  if (!agent.command) throw new AcpError('缺少启动本地智能体的命令。')
  const workspace = await realpath(options.cwd)
  const remote = typeof options.agentCwd === 'string' && options.agentCwd.length > 0
  const child = spawn(agent.command, agent.args ?? [], {
    cwd: workspace,
    env: agentEnvironment(agent),
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const pending = new Map()
  // The agent's permission requests not answered yet, by request id: the agent withdraws one
  // (`$/cancel_request`) when the user answered it elsewhere.
  const asking = new Map()
  const closeListeners = []
  let nextId = 1
  let sessionId
  let stderrTail = ''
  let stdoutBuffer = ''
  let exited = false
  let closed = false
  let exitError
  // The prompt being answered for OpenTeam, and the text of an adapter command being run.
  let run
  let captured
  let currentMode
  // The last sign the session was used: a prompt of OpenTeam's, or the agent's own updates and
  // questions (work someone asked at claude.ai also shows here). The daemon closes a session left
  // idle too long.
  let lastActivityAt = Date.now()
  // What happened in the session while no prompt of OpenTeam's ran (Remote Control: someone typed at
  // claude.ai): the user's messages and the agent's answers, and how many tools it used, for the
  // member's next reply to tell the group (takeElsewhere).
  let elsewhere = []
  let elsewhereTools = 0
  let commands = []
  const commandListeners = new Set()
  let queue = Promise.resolve()
  let waitingPrompts = 0

  let resolveExit
  const exitedPromise = new Promise(resolveWait => { resolveExit = resolveWait })
  function markExited(error) {
    if (exited) return
    exited = true
    exitError ??= error
    failPending(exitError)
    for (const listener of closeListeners.splice(0)) listener()
    resolveExit(undefined)
  }
  child.on('exit', (code, signal) => {
    markExited(new AcpError(`本地智能体已退出（${signal ?? code}）${stderrTail.trim() ? `：${stderrTail.trim().slice(-400)}` : ''}`))
  })
  // A command that cannot start has no exit to wait for.
  child.on('error', error => {
    if (child.pid === undefined) markExited(new AcpError(`无法启动本地智能体：${error.message}`))
    else {
      exitError ??= new AcpError(`无法启动本地智能体：${error.message}`)
      failPending(exitError)
    }
  })
  // The agent stopped reading (it quit or closed its input) while something was being written to
  // it: the write fails with EPIPE. Unhandled, that error would end the whole daemon; here it ends
  // this session, as the agent leaving does.
  child.stdin.on('error', error => {
    exitError ??= new AcpError(`本地智能体不再接收消息（${error.code ?? error.message}）${stderrTail.trim() ? `：${stderrTail.trim().slice(-400)}` : ''}`)
    failPending(exitError)
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => {
    stderrTail = `${stderrTail}${chunk}`.slice(-STDERR_TAIL_CHARS)
  })
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    stdoutBuffer += chunk
    let newline = stdoutBuffer.indexOf('\n')
    while (newline >= 0) {
      const line = stdoutBuffer.slice(0, newline).trim()
      stdoutBuffer = stdoutBuffer.slice(newline + 1)
      if (line) handleLine(line)
      newline = stdoutBuffer.indexOf('\n')
    }
  })

  function failPending(error) {
    for (const entry of pending.values()) entry.reject(error)
    pending.clear()
  }

  function send(message) {
    if (exited || !child.stdin.writable) return
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  }

  function request(method, params) {
    if (exitError) return Promise.reject(exitError)
    const id = nextId++
    return new Promise((resolveRequest, rejectRequest) => {
      pending.set(id, { resolve: resolveRequest, reject: rejectRequest })
      send({ id, method, params })
    })
  }

  function handleLine(line) {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      // Agents sometimes print a stray line; it is not part of the protocol.
      return
    }
    if (!message || typeof message !== 'object') return
    if (message.method && message.id !== undefined) {
      void answerAgentRequest(message)
      return
    }
    if (message.method) {
      handleNotification(message)
      return
    }
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    if (message.error) entry.reject(new AcpError(readMessage(message.error) ?? '本地智能体返回了错误。', message.error?.code))
    else entry.resolve(message.result)
  }

  function noteElsewhere(role, text) {
    const last = elsewhere.at(-1)
    if (last?.role === role) last.text += text
    else elsewhere.push({ role, text })
    // Only the latest is kept: the reply shows the end of what was said.
    let total = elsewhere.reduce((sum, entry) => sum + entry.text.length, 0)
    while (total > ELSEWHERE_KEEP_CHARS && elsewhere.length > 1) total -= elsewhere.shift().text.length
    if (total > ELSEWHERE_KEEP_CHARS) elsewhere[0].text = elsewhere[0].text.slice(-ELSEWHERE_KEEP_CHARS)
  }

  function flushRemoteInRun() {
    if (!run?.remote) return
    run.onEvent({ kind: 'elsewhere', during: true, entries: [{ role: 'user', text: run.remote }], tools: 0 })
    run.remote = undefined
  }

  function handleNotification(message) {
    if (message.method === '$/cancel_request') {
      asking.get(message.params?.requestId)?.abort()
      return
    }
    if (message.method !== 'session/update') return
    const update = message.params?.update
    if (!update || typeof update !== 'object') return
    // The adapter's own list of commands is not work.
    if (update.sessionUpdate !== 'available_commands_update') lastActivityAt = Date.now()
    // A message typed elsewhere during OpenTeam's prompt is folded into its turn: the reply says so
    // where it came, once the message has all arrived.
    if (run && update.sessionUpdate !== 'user_message_chunk') flushRemoteInRun()
    switch (update.sessionUpdate) {
      case 'user_message_chunk': {
        // Claude Code's adapter reports only messages typed in another client of the session (its
        // own prompts, OpenTeam's, are not echoed).
        const text = textOf(update.content)
        if (!text) return
        if (run) run.remote = (run.remote ?? '') + text
        else if (captured === undefined) noteElsewhere('user', text)
        return
      }
      case 'available_commands_update':
        commands = Array.isArray(update.availableCommands) ? update.availableCommands.map(command => command?.name).filter(name => typeof name === 'string') : []
        for (const listener of commandListeners) listener()
        return
      case 'current_mode_update':
        if (typeof update.currentModeId === 'string') currentMode = update.currentModeId
        return
      case 'agent_message_chunk': {
        const text = textOf(update.content)
        if (!text) return
        if (captured !== undefined) captured += text
        else if (run) {
          run.output += text
          run.onEvent({ kind: 'text', text })
        } else noteElsewhere('agent', text)
        return
      }
      case 'tool_call':
      case 'tool_call_update': {
        if (!run) {
          if (update.sessionUpdate === 'tool_call' && captured === undefined) elsewhereTools += 1
          return
        }
        const id = String(update.toolCallId ?? '')
        const known = run.tools.get(id) ?? {}
        const tool = {
          id,
          title: typeof update.title === 'string' && update.title ? update.title : known.title ?? '',
          toolKind: typeof update.kind === 'string' ? update.kind : known.toolKind,
          status: typeof update.status === 'string' ? update.status : known.status ?? 'pending',
        }
        run.tools.set(id, tool)
        run.onEvent({ kind: 'tool', ...tool })
        return
      }
      case 'plan':
        run?.onEvent({ kind: 'plan', entries: Array.isArray(update.entries) ? update.entries.map(entry => ({ content: String(entry?.content ?? ''), status: String(entry?.status ?? '') })) : [] })
        return
      default:
    }
  }

  async function answerAgentRequest(message) {
    lastActivityAt = Date.now()
    const onEvent = run?.onEvent ?? (() => {})
    try {
      switch (message.method) {
        case 'session/request_permission': {
          // Asked while no prompt of OpenTeam's runs: for work someone asked at claude.ai, who
          // answers it there.
          if (!run) return
          const options = Array.isArray(message.params?.options) ? message.params.options.map(option => ({
            optionId: String(option?.optionId ?? ''),
            name: String(option?.name ?? option?.optionId ?? ''),
            kind: String(option?.kind ?? ''),
          })).filter(option => option.optionId) : []
          const toolCall = message.params?.toolCall && typeof message.params.toolCall === 'object' ? message.params.toolCall : {}
          const withdrawn = new AbortController()
          asking.set(message.id, withdrawn)
          const chosen = run.requestPermission ? await run.requestPermission({ toolCall, options, signal: withdrawn.signal }).finally(() => asking.delete(message.id)) : undefined
          asking.delete(message.id)
          // Answered elsewhere: the agent no longer waits for this answer.
          if (withdrawn.signal.aborted) return
          const valid = chosen && options.some(option => option.optionId === chosen)
          send({ id: message.id, result: { outcome: valid ? { outcome: 'selected', optionId: chosen } : { outcome: 'cancelled' } } })
          return
        }
        case 'fs/read_text_file': {
          if (remote) throw new AcpError('OpenTeam 不替远程智能体读写文件，请用它自己的工具。')
          const path = await pathInside(workspace, message.params?.path)
          const bytes = await readFile(path)
          if (bytes.length > MAX_READ_BYTES) throw new AcpError('文件太大，无法读取。')
          let content = bytes.toString('utf8')
          const line = Number(message.params?.line)
          const limit = Number(message.params?.limit)
          if (Number.isInteger(line) && line > 0) {
            const lines = content.split('\n')
            content = lines.slice(line - 1, Number.isInteger(limit) && limit > 0 ? line - 1 + limit : undefined).join('\n')
          }
          onEvent({ kind: 'file', action: 'read', path: relative(workspace, path) })
          send({ id: message.id, result: { content } })
          return
        }
        case 'fs/write_text_file': {
          if (remote) throw new AcpError('OpenTeam 不替远程智能体读写文件，请用它自己的工具。')
          const path = await pathInside(workspace, message.params?.path)
          if (typeof message.params?.content !== 'string') throw new AcpError('缺少要写入的内容。')
          await mkdir(dirname(path), { recursive: true })
          await writeFile(path, message.params.content, 'utf8')
          onEvent({ kind: 'file', action: 'write', path: relative(workspace, path) })
          send({ id: message.id, result: null })
          return
        }
        default:
          send({ id: message.id, error: { code: -32601, message: `OpenTeam does not support ${message.method}` } })
      }
    } catch (error) {
      send({ id: message.id, error: { code: -32000, message: error instanceof Error ? error.message : String(error) } })
    }
  }

  async function close() {
    if (closed) return exitedPromise
    closed = true
    if (!exited) {
      child.stdin.end()
      await Promise.race([exitedPromise, new Promise(resolveWait => setTimeout(resolveWait, 500))])
      if (!exited) child.kill()
    }
    await exitedPromise
  }

  async function setMode(mode) {
    try {
      await request('session/set_mode', { sessionId, modeId: mode })
      currentMode = mode
    } catch (error) {
      throw new AcpError(`没能让本地智能体进入「${mode}」模式，所以没有开始执行：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // Whether the agent offers this slash command; it lists them just after the session opens.
  function offers(name) {
    if (commands.includes(name)) return Promise.resolve(true)
    return new Promise(resolveOffer => {
      const done = value => {
        clearTimeout(timer)
        commandListeners.delete(listener)
        resolveOffer(value)
      }
      const listener = () => {
        if (commands.includes(name)) done(true)
      }
      const timer = setTimeout(() => done(false), options.commandsWaitMs ?? COMMANDS_WAIT_MS)
      commandListeners.add(listener)
    })
  }

  // `/remote-control <name>`: the adapter answers with the session's link.
  async function startRemoteControl(name) {
    if (!(await offers('remote-control'))) return undefined
    captured = ''
    try {
      await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: `/remote-control ${name.replace(/\s+/g, ' ').trim()}` }] })
      return captured.match(/https:\/\/[^\s)>\]]+/)?.[0]
    } catch {
      return undefined
    } finally {
      captured = undefined
    }
  }

  async function promptNow(input) {
    if (closed || exitError) throw exitError ?? new AcpError('本地智能体的会话已经关闭。')
    if (input.signal?.aborted) throw new AcpError('本地智能体运行已取消。')
    if (input.mode) await setMode(input.mode)
    run = { onEvent: input.onEvent ?? (() => {}), requestPermission: input.requestPermission, output: '', tools: new Map() }
    const current = run
    let settled = false
    let timedOut = false
    // Asks the agent to stop; one that does not stop is ended.
    const stop = () => {
      send({ method: 'session/cancel', params: { sessionId } })
      setTimeout(() => {
        if (!settled) void close()
      }, CANCEL_GRACE_MS)
    }
    const timeout = input.timeoutMs ? setTimeout(() => {
      timedOut = true
      stop()
    }, input.timeoutMs) : undefined
    input.signal?.addEventListener('abort', stop, { once: true })
    try {
      const result = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: input.prompt }] })
      if (timedOut) throw new AcpError('本地智能体运行超时。')
      if (input.signal?.aborted) throw new AcpError('本地智能体运行已取消。')
      return { output: current.output, stopReason: typeof result?.stopReason === 'string' ? result.stopReason : 'end_turn', tools: [...current.tools.values()] }
    } catch (error) {
      if (timedOut) throw new AcpError('本地智能体运行超时。')
      if (input.signal?.aborted) throw new AcpError('本地智能体运行已取消。')
      throw loginError(error)
    } finally {
      settled = true
      clearTimeout(timeout)
      input.signal?.removeEventListener('abort', stop)
      flushRemoteInRun()
      run = undefined
      lastActivityAt = Date.now()
    }
  }

  let authMethods = []
  function loginError(error) {
    if (error instanceof AcpError && ((error.code === AUTH_REQUIRED_CODE && /auth/i.test(error.message)) || /authentication required|not logged in|please run \/login/i.test(error.message))) {
      return new AcpError(loginHint(authMethods), AUTH_REQUIRED_CODE)
    }
    return error
  }

  const stopOpening = () => void close()
  options.signal?.addEventListener('abort', stopOpening, { once: true })
  let continued = false
  let remoteUrl
  try {
    const initialized = await request('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: !remote, writeTextFile: !remote }, terminal: false },
      clientInfo: { name: 'OpenTeam', version: '0.1.0' },
    })
    authMethods = Array.isArray(initialized?.authMethods) ? initialized.authMethods : []
    const cwd = remote ? options.agentCwd : workspace
    let session
    if (options.conversationId) {
      try {
        session = await request('session/resume', { sessionId: options.conversationId, cwd, mcpServers: [] })
        sessionId = options.conversationId
        continued = true
      } catch (error) {
        // Not logged in: a new session would fail the same way. Otherwise the conversation is gone
        // (or the agent cannot go on with one), and the member starts a new one.
        if (loginError(error) !== error || exitError) throw error
      }
    }
    if (!sessionId) {
      session = await request('session/new', { cwd, mcpServers: [] })
      sessionId = typeof session?.sessionId === 'string' ? session.sessionId : undefined
      if (!sessionId) throw new AcpError('本地智能体没有开始会话。')
    }
    currentMode = typeof session?.modes?.currentModeId === 'string' ? session.modes.currentModeId : undefined
    if (options.remoteControlName) remoteUrl = await startRemoteControl(options.remoteControlName)
    // The run does not start in a mode the user did not choose (one that acts without asking).
    // Turning on Remote Control can change the mode without saying so.
    if (options.mode && (options.remoteControlName || currentMode !== options.mode)) await setMode(options.mode)
    // What the adapter said while the session opened (a notice) is not someone's work elsewhere.
    elsewhere = []
    elsewhereTools = 0
  } catch (error) {
    await close()
    if (options.signal?.aborted) throw new AcpError('本地智能体运行已取消。')
    throw loginError(error)
  } finally {
    options.signal?.removeEventListener('abort', stopOpening)
  }

  return {
    sessionId,
    continued,
    remoteUrl,
    get alive() {
      return !closed && !exited && !exitError
    },
    get busy() {
      return Boolean(run) || waitingPrompts > 0
    },
    // What happened in the session since OpenTeam's last prompt (see `elsewhere`), once: undefined
    // when nothing did.
    takeElsewhere() {
      if (elsewhere.length === 0 && elsewhereTools === 0) return undefined
      const taken = { entries: elsewhere, tools: elsewhereTools }
      elsewhere = []
      elsewhereTools = 0
      return taken
    },
    get lastActivityAt() {
      return run || waitingPrompts > 0 ? Date.now() : lastActivityAt
    },
    get mode() {
      return currentMode
    },
    // One prompt after another: a prompt waits for the one before it to end.
    // `input.mode`: the mode to answer it in, set each time (the user may have chosen another at
    // claude.ai, or Remote Control may have changed it).
    async prompt(input) {
      const before = queue
      let release
      queue = new Promise(resolveTurn => { release = resolveTurn })
      const waits = Boolean(run) || waitingPrompts > 0
      const busy = { kind: 'tool', id: 'busy', title: '等这位成员上一个任务做完' }
      waitingPrompts += 1
      try {
        if (waits) {
          input.onEvent?.({ ...busy, status: 'pending' })
          // A run cancelled while it waits does not wait any longer.
          await Promise.race([before, new Promise(resolveAbort => input.signal?.addEventListener('abort', resolveAbort, { once: true }))])
          input.onEvent?.({ ...busy, status: 'completed' })
        }
      } finally {
        waitingPrompts -= 1
      }
      let started = false
      try {
        if (input.signal?.aborted) throw new AcpError('本地智能体运行已取消。')
        started = true
        return await promptNow(input)
      } finally {
        // A run cancelled while it waited starts nothing; the next one still waits for the one before.
        if (started) release()
        else void before.then(release)
      }
    },
    onClose(listener) {
      if (exited) listener()
      else closeListeners.push(listener)
    },
    close,
  }
}

// An absolute path the agent named, if it lies inside the workspace (symbolic links included).
export async function pathInside(workspace, value) {
  if (typeof value !== 'string' || !value.trim()) throw new AcpError('缺少文件路径。')
  if (!isAbsolute(value)) throw new AcpError('文件路径必须是绝对路径。')
  const target = resolve(value)
  if (!isWithin(workspace, target)) throw new AcpError('不能访问工作目录以外的文件。')
  // The nearest folder that exists must also resolve inside, so a link cannot lead outside.
  let existing = target
  for (;;) {
    try {
      const real = await realpath(existing)
      if (!isWithin(workspace, real)) throw new AcpError('不能访问工作目录以外的文件。')
      break
    } catch (error) {
      if (error instanceof AcpError) throw error
      const parent = dirname(existing)
      if (parent === existing) throw new AcpError('不能访问工作目录以外的文件。')
      existing = parent
    }
  }
  return target
}

function isWithin(root, path) {
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)
}

function textOf(content) {
  if (!content || typeof content !== 'object') return ''
  return content.type === 'text' && typeof content.text === 'string' ? content.text : ''
}

// An error's message, or the reason inside it when the message is only generic: Codex's adapter
// answers a usage limit with "Internal error" and the limit in data.message.
function readMessage(error) {
  if (!error || typeof error !== 'object') return undefined
  const inner = error.data && typeof error.data === 'object' && typeof error.data.message === 'string' && error.data.message.trim() ? error.data.message.trim() : undefined
  const outer = typeof error.message === 'string' ? error.message : undefined
  if (inner && (!outer || /^internal error$/i.test(outer.trim()))) return inner
  if (inner && outer && !outer.includes(inner)) return `${outer}：${inner}`
  return outer ?? inner
}
