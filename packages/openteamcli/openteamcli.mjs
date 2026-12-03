#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_AGENT_CONFIG_PATH, DEFAULT_PORT, DEFAULT_TOKEN_PATH, readOrCreateToken, readRemoteFolder } from './openteam-daemon.mjs'
import { chooseNodePath, createLaunchAgent, daemonEnvironment, describeLaunchAgent, nodeFileSystem, runLaunchctl } from './launch-agent.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DAEMON_SCRIPT = resolve(__dirname, 'openteam-daemon.mjs')
const DEFAULT_COMMAND_TIMEOUT_MS = 300_000
// The extension's own limit for a site check (pages loading, then replies, and again for the sites
// asked a second time), and the daemon's on top of it, so the daemon never gives up first.
const SITE_CHECK_DEFAULT_TIMEOUT_MS = 790_000
const SITE_CHECK_DAEMON_MARGIN_MS = 30_000

export function buildCliRequest(argv) {
  const [group, subcommand, ...rest] = argv
  const options = parseOptions(rest)

  if (!group || group === 'help' || group === '--help' || group === '-h') return { kind: 'help' }
  if (group === 'doctor') return { kind: 'doctor' }

  if (group === 'daemon') {
    if (subcommand === 'start') return { kind: 'daemon-start' }
    if (subcommand === 'status') return { kind: 'daemon-status' }
    if (subcommand === 'stop') return { kind: 'daemon-stop' }
    if (subcommand === 'restart') return { kind: 'daemon-restart' }
    if (subcommand === 'logs') return { kind: 'daemon-logs' }
    // macOS: a LaunchAgent starts the daemon at login and again after a crash.
    if (subcommand === 'install') return { kind: 'daemon-install' }
    if (subcommand === 'uninstall') return { kind: 'daemon-uninstall' }
  }

  if (group === 'chat') {
    if (subcommand === 'list') return command('chat.list')
    if (subcommand === 'get') return command('chat.get', { chatId: positional(rest, 0) ?? requireOption(options, 'chat') })
    if (subcommand === 'create') return command('chat.create', {
      name: requireOption(options, 'name'),
      description: options.description,
      mode: options.mode,
      // How members answer a message to several of them (协作 groups): review (answer, then review
      // each other), turns or parallel; --reply-all makes a message without @ reach everyone.
      ...(typeof options.style === 'string' ? { collaboration: { style: options.style, replyAll: options['reply-all'] === true } } : {}),
    })
    if (subcommand === 'activate') return command('chat.activate', { chatId: positional(rest, 0) ?? requireOption(options, 'chat') })
    if (subcommand === 'initialize') return command('chat.initialize', {
      chatId: requireOption(options, 'chat'),
      waitForReady: true,
      timeoutMs: numberOption(options.timeout),
    })
  }

  if (group === 'role') {
    if (subcommand === 'list') return command('chat.get', { chatId: requireOption(options, 'chat') })
    if (subcommand === 'batch-add') {
      return {
        kind: 'file-command',
        action: 'roles.batchAdd',
        file: requireOption(options, 'file'),
        decoratePayload: payload => ({
          chatId: requireOption(options, 'chat'),
          ...(Array.isArray(payload) ? { items: payload } : payload),
        }),
      }
    }
  }

  if (group === 'task') {
    if (subcommand === 'post') return command('task.post', {
      chatId: requireOption(options, 'chat'),
      target: parseTarget(options.target ?? 'all'),
      content: requireOption(options, 'content'),
    })
    if (subcommand === 'read') return command('task.read', {
      chatId: requireOption(options, 'chat'),
      messageId: requireOption(options, 'message'),
    })
    if (subcommand === 'wait') return command('task.wait', {
      chatId: requireOption(options, 'chat'),
      messageId: requireOption(options, 'message'),
      timeoutMs: numberOption(options.timeout),
    })
  }

  // The memory store as one member sees it, and saving to it (as the user, who holds the token).
  if (group === 'memory') {
    if (subcommand === 'search') return command('memory.search', {
      chatId: requireOption(options, 'chat'),
      ...parseRole(requireOption(options, 'role')),
      // Only --query: positional() would take an option's value (the chat id) for the query.
      ...(typeof options.query === 'string' ? { query: options.query } : {}),
      ...(numberOption(options.limit) ? { limit: numberOption(options.limit) } : {}),
    })
    if (subcommand === 'add') {
      const scope = requireOption(options, 'scope')
      return command('memory.add', {
        scope,
        ...(typeof options.chat === 'string' ? { chatId: options.chat } : {}),
        ...(typeof options.role === 'string' ? parseRole(options.role) : {}),
        kind: typeof options.kind === 'string' ? options.kind : 'fact',
        content: requireOption(options, 'content'),
        ...(typeof options.tags === 'string' ? { tags: options.tags.split(/[,，]/).map(tag => tag.trim()).filter(Boolean) } : {}),
        ...(options.pinned === true ? { pinned: true } : {}),
      })
    }
  }

  // 群资料库: a text file or text saved into a group's library; its documents listed.
  if (group === 'library') {
    if (subcommand === 'list') return command('library.list', { chatId: requireOption(options, 'chat') })
    if (subcommand === 'add') {
      const chatId = requireOption(options, 'chat')
      if (typeof options.file === 'string') {
        const name = basename(options.file)
        return { kind: 'text-file-command', action: 'library.add', file: options.file, payload: { chatId, kind: 'file', title: typeof options.title === 'string' ? options.title : name, source: name } }
      }
      return command('library.add', { chatId, kind: 'note', title: typeof options.title === 'string' ? options.title : '', text: requireOption(options, 'text') })
    }
  }

  // The extension background's own log (not the daemon's: daemon logs), filtered; it was cleaned of
  // keys, message text and names when it was kept.
  if (group === 'logs') {
    const logOptions = parseOptions(argv.slice(1))
    const level = logOptions.level
    if (level !== undefined && level !== 'warn' && level !== 'error') throw new Error('--level 只能是 warn 或 error')
    const limit = numberOption(logOptions.limit)
    return command('logs.read', {
      ...(typeof logOptions.search === 'string' && logOptions.search.trim() ? { search: logOptions.search.trim() } : {}),
      ...(level ? { level } : {}),
      ...(logOptions.since !== undefined ? { withinMs: durationMs(logOptions.since) } : {}),
      ...(limit ? { limit } : {}),
    })
  }

  // 网站自检: every AI site is asked to reply OK; the result says, site by site, whether it works.
  if (group === 'site-check') {
    const checkOptions = parseOptions(argv.slice(1))
    const timeoutMs = numberOption(checkOptions.timeout)
    const request = command('site.check', {
      ...(checkOptions['no-wait'] === true ? { wait: false } : {}),
      ...(timeoutMs ? { timeoutMs } : {}),
    })
    request.command.timeoutMs = (timeoutMs ?? SITE_CHECK_DEFAULT_TIMEOUT_MS) + SITE_CHECK_DAEMON_MARGIN_MS
    return request
  }

  if (group === 'run' && subcommand === 'create-and-post') {
    return {
      kind: 'file-command',
      action: 'run.createAndPost',
      file: requireOption(options, 'file'),
      wait: options.wait === true,
      decoratePayload: payload => ({
        ...payload,
        options: {
          ...(payload && typeof payload === 'object' && !Array.isArray(payload) ? payload.options : {}),
          ...(options.wait === true ? {
            waitForReplies: true,
            waitForReady: true,
            activateChat: true,
            openTeamPage: true,
          } : {}),
          ...(numberOption(options.timeout) ? { timeoutMs: numberOption(options.timeout) } : {}),
        },
      }),
    }
  }

  if (group === 'agent') {
    if (subcommand === 'add') return { kind: 'agent-add', agent: agentFromOptions(options) }
    if (subcommand === 'remove') return { kind: 'agent-remove', id: positional(rest, 0) ?? requireOption(options, 'id') }
    if (subcommand === 'list') return command('agent.list')
    // Claude Code members' sessions the daemon keeps open between tasks.
    if (subcommand === 'sessions') return command('agent.sessions')
    if (subcommand === 'close-session') {
      const conversationId = positional(rest, 0) ?? (typeof options.conversation === 'string' ? options.conversation : undefined)
      if (options.all === true) return command('agent.session.close', { all: true })
      if (!conversationId) throw new Error('缺少要关闭的会话 ID（或用 --all）')
      return command('agent.session.close', { conversationId })
    }
    if (subcommand === 'run') return command('agent.run', {
      agentId: requireOption(options, 'agent'),
      prompt: requireOption(options, 'content'),
      cwd: requireOption(options, 'cwd'),
      timeoutMs: numberOption(options.timeout),
    })
  }

  throw new Error(`未知命令：${argv.join(' ')}`)
}

async function main(argv) {
  try {
    const request = buildCliRequest(argv)
    const result = await runRequest(request)
    if (result !== undefined) writeJson(result)
    if (request.kind === 'command' && request.command.action === 'site.check') process.exitCode = siteCheckExitCode(result)
  } catch (error) {
    // The daemon's own error, with its code and hint, when it answered with one.
    const answered = error?.data?.error
    writeJson({
      ok: false,
      error: answered && typeof answered.message === 'string' ? answered : {
        code: 'cli_error',
        message: error instanceof Error ? error.message : String(error),
      },
    })
    process.exitCode = 1
  }
}

// 0 when every site works (or the check was only started), 2 when one needs attention, could not be
// asked, or did not answer in time, 1 when the command itself failed: a scheduled job can act on it.
export function siteCheckExitCode(result) {
  if (!result || result.ok === false) return 1
  const data = result.data ?? {}
  if (data.finished === false && data.waiting === undefined) return 0
  if (data.error || data.needsAttention > 0 || data.waiting > 0 || data.finished === false) return 2
  return 0
}

async function runRequest(request) {
  if (request.kind === 'help') return help()
  if (request.kind === 'daemon-start') return startDaemon()
  if (request.kind === 'daemon-status') return daemonStatusReport()
  if (request.kind === 'daemon-stop') return stopDaemon()
  if (request.kind === 'daemon-restart') {
    await stopDaemon().catch(() => undefined)
    // Otherwise the one on its way out still answers, and the start below does nothing.
    await waitForDaemonDown()
    return startDaemon()
  }
  if (request.kind === 'daemon-install') return launchAgent().install()
  if (request.kind === 'daemon-uninstall') return launchAgent().uninstall()
  if (request.kind === 'daemon-logs') return daemonFetch('/logs')
  if (request.kind === 'doctor') return doctor()
  if (request.kind === 'agent-add') {
    const saved = saveAgent(agentConfigPath(), request.agent)
    // The values (API keys) are saved, but not printed: the output may be shared or logged.
    return { ok: true, ...saved, agent: withHiddenEnv(saved.agent) }
  }
  if (request.kind === 'agent-remove') return { ok: true, ...removeAgent(agentConfigPath(), request.id) }
  if (request.kind === 'command') {
    await ensureDaemon()
    return daemonFetch('/command', { method: 'POST', body: request.command })
  }
  if (request.kind === 'text-file-command') {
    const text = readFileSync(resolve(process.cwd(), request.file), 'utf8')
    await ensureDaemon()
    return daemonFetch('/command', { method: 'POST', body: { id: newCommandId(), action: request.action, payload: { ...request.payload, text }, timeoutMs: DEFAULT_COMMAND_TIMEOUT_MS } })
  }
  if (request.kind === 'file-command') {
    const filePayload = JSON.parse(readFileSync(resolve(process.cwd(), request.file), 'utf8'))
    const payload = request.decoratePayload ? request.decoratePayload(filePayload) : filePayload
    await ensureDaemon()
    return daemonFetch('/command', {
      method: 'POST',
      body: {
        id: newCommandId(),
        action: request.action,
        payload,
        timeoutMs: payload?.options?.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
      },
    })
  }
  throw new Error('未知请求类型')
}

async function doctor() {
  await ensureDaemon()
  const status = await getDaemonStatus()
  return {
    ok: Boolean(status.ok && status.extensionConnected),
    daemon: {
      reachable: Boolean(status.ok),
      port: status.port,
      pid: status.pid,
      // The running daemon's CLI version: older than the installed CLI after an update until it restarts.
      version: status.daemonVersion,
    },
    launchAgent: describeLaunchAgent(launchAgent().status(), status.pid),
    extension: {
      connected: Boolean(status.extensionConnected),
      version: status.extensionVersion,
      protocolVersion: status.protocolVersion,
      profiles: status.profiles ?? [],
    },
    hint: status.extensionConnected ? undefined : '请打开 OpenTeam 页面，在设置里开启“本机智能体控制”。',
  }
}

async function ensureDaemon() {
  try {
    await getDaemonStatus()
    return
  } catch {
    await startDaemon()
  }
}

async function startDaemon() {
  try {
    const status = await getDaemonStatus()
    return { ok: true, alreadyRunning: true, status }
  } catch {
    // Installed with `daemon install`: started by launchd, so it is the one that comes back after a
    // crash. If launchd's does not answer, one is started directly as before.
    if (launchAgent().kickstart()) {
      try {
        await waitForDaemon(5_000)
        return { ok: true, started: true, launchAgent: true, status: await getDaemonStatus() }
      } catch {
        // Started below.
      }
    }
    const child = spawn(process.execPath, [DAEMON_SCRIPT, `--port=${controlPort()}`], {
      detached: true,
      stdio: 'ignore',
      env: process.env,
    })
    child.unref()
    await waitForDaemon()
    return { ok: true, started: true, status: await getDaemonStatus() }
  }
}

async function stopDaemon() {
  return daemonFetch('/shutdown', { method: 'POST', body: {} })
}

async function waitForDaemon(timeoutMs = 2_000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      await getDaemonStatus()
      return
    } catch {
      await new Promise(resolve => setTimeout(resolve, 80))
    }
  }
  throw new Error('本地守护进程启动超时')
}

async function waitForDaemonDown(timeoutMs = 3_000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      await getDaemonStatus()
    } catch {
      return
    }
    await new Promise(resolve => setTimeout(resolve, 80))
  }
}

// `daemon status`: the daemon's own status and the LaunchAgent's, also when the daemon is not running.
async function daemonStatusReport() {
  const agent = launchAgent().status()
  try {
    const status = await getDaemonStatus()
    // The members' open sessions: asked with the token, since /status answers anyone on this machine.
    const sessions = await daemonFetch('/command', { method: 'POST', body: { id: newCommandId(), action: 'agent.sessions' } })
      .then(result => result?.data?.sessions)
      .catch(() => undefined)
    return { ...status, ...(Array.isArray(sessions) ? { keptSessions: sessions } : {}), launchAgent: describeLaunchAgent(agent, status.pid) }
  } catch (error) {
    process.exitCode = 1
    return {
      ok: false,
      running: false,
      error: {
        code: 'daemon_unreachable',
        message: `端口 ${controlPort()} 上没有守护进程响应：${error instanceof Error ? error.message : String(error)}`,
      },
      launchAgent: describeLaunchAgent(agent),
    }
  }
}

function launchAgent() {
  const nodePath = chooseNodePath(process.execPath, process.env.PATH)
  return createLaunchAgent({
    platform: process.platform,
    uid: process.getuid?.(),
    home: homedir(),
    port: controlPort(),
    nodePath,
    daemonScript: realpathSync(DAEMON_SCRIPT),
    environment: daemonEnvironment(process.env, nodePath),
    fs: nodeFileSystem,
    launchctl: runLaunchctl,
    daemon: {
      status: () => getDaemonStatus().catch(() => undefined),
      shutdown: () => stopDaemon(),
    },
    kill: (pid, signal) => process.kill(pid, signal),
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  })
}

async function getDaemonStatus() {
  const response = await fetch(controlUrl('/status'))
  if (!response.ok) throw new Error(`本地守护进程不可用：HTTP ${response.status}`)
  return response.json()
}

async function daemonFetch(path, options = {}) {
  const token = readOrCreateToken(DEFAULT_TOKEN_PATH)
  const response = await fetch(controlUrl(path), {
    method: options.method ?? 'GET',
    headers: {
      'Content-Type': 'application/json',
      'X-OpenTeam': '1',
      Authorization: `Bearer ${token}`,
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
  const data = await response.json()
  if (!response.ok) {
    const message = data?.error?.message ?? `请求失败：HTTP ${response.status}`
    const error = new Error(message)
    error.data = data
    throw error
  }
  return data
}

function command(action, payload) {
  return {
    kind: 'command',
    command: {
      id: newCommandId(),
      action,
      ...(payload === undefined ? {} : { payload }),
      timeoutMs: DEFAULT_COMMAND_TIMEOUT_MS,
    },
  }
}

function parseTarget(value) {
  if (!value || value === 'all') return 'all'
  if (String(value).startsWith('role:')) return { roleIds: [String(value).slice('role:'.length)] }
  if (String(value).startsWith('name:')) return { roleNames: [String(value).slice('name:'.length)] }
  return value
}

// --role name:<name> or role:<id>, as --target takes them; a bare value is an id.
function parseRole(value) {
  const text = String(value)
  if (text.startsWith('name:')) return { roleName: text.slice('name:'.length) }
  if (text.startsWith('role:')) return { roleId: text.slice('role:'.length) }
  return { roleId: text }
}

function parseOptions(args) {
  const options = {}
  for (let index = 0; index < args.length; index += 1) {
    const item = args[index]
    if (!item.startsWith('--')) continue
    const key = item.slice(2)
    if (key === 'wait') {
      options.wait = true
      continue
    }
    const next = args[index + 1]
    if (next === undefined || next.startsWith('--')) {
      options[key] = true
      continue
    }
    options[key] = next
    index += 1
  }
  return options
}

function positional(args, position) {
  return args.filter(item => !item.startsWith('--'))[position]
}

function requireOption(options, key) {
  const value = options[key]
  if (typeof value !== 'string' || !value.trim()) throw new Error(`缺少 --${key}`)
  return value.trim()
}

// "30m", "2h", "1d", "45s" as milliseconds.
function durationMs(value) {
  const match = /^(\d+)(s|m|h|d)$/.exec(String(value).trim())
  if (!match) throw new Error('--since 写成 30m、2h 或 1d 这样')
  return Number(match[1]) * { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2]]
}

function numberOption(value) {
  if (value === undefined) return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

function controlPort() {
  const parsed = Number(process.env.OPENTEAM_DAEMON_PORT)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_PORT
}

function controlUrl(path) {
  return `http://127.0.0.1:${controlPort()}${path}`
}

function newCommandId() {
  return `cmd-${Date.now()}-${Math.random().toString(16).slice(2)}`
}

function writeJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

// Well-known ACP adapters. npx downloads the adapter the first time it runs.
export const AGENT_PRESETS = {
  // Formerly @zed-industries/claude-code-acp and @zed-industries/codex-acp, which are deprecated.
  // `default` mode: Claude Code asks before each edit and command (its adapter otherwise starts in
  // `auto`, where Claude Code approves what it judges safe by itself).
  'claude-code': { id: 'claude-code', name: 'Claude Code', command: 'npx', args: ['-y', '@agentclientprotocol/claude-agent-acp'], mode: 'default' },
  codex: { id: 'codex', name: 'Codex', command: 'npx', args: ['-y', '@agentclientprotocol/codex-acp'] },
  gemini: { id: 'gemini-cli', name: 'Gemini CLI', command: 'gemini', args: ['--experimental-acp'] },
  // Google's Antigravity app: the daemon drives the running app itself (antigravity.mjs), each task
  // a conversation of its own there. `--model` picks one of its models; otherwise its default.
  antigravity: { id: 'antigravity', name: 'Antigravity', type: 'antigravity' },
}

// The full path of a program on PATH, if it is there.
export function findOnPath(name, path = process.env.PATH ?? '') {
  for (const folder of path.split(delimiter).filter(Boolean)) {
    const candidate = join(folder, name)
    try {
      accessSync(candidate, constants.X_OK)
      if (statSync(candidate).isFile()) return candidate
    } catch {
      // Not here.
    }
  }
  return undefined
}

// Extra environment for the agent, from `--env KEY=VALUE[,KEY=VALUE]`.
function envFromOption(value) {
  if (typeof value !== 'string') return {}
  const env = {}
  for (const pair of value.split(',').map(item => item.trim()).filter(Boolean)) {
    const equals = pair.indexOf('=')
    if (equals <= 0) throw new Error(`--env 的格式是 KEY=VALUE：${pair}`)
    env[pair.slice(0, equals)] = pair.slice(equals + 1)
  }
  return env
}

// A local agent to add, from `agent add` options. Folders are checked to exist; `~` is the home folder.
export function agentFromOptions(options) {
  const preset = typeof options.preset === 'string' ? AGENT_PRESETS[options.preset] : undefined
  if (options.preset !== undefined && !preset) throw new Error(`没有这个预设：${options.preset}（可选 ${Object.keys(AGENT_PRESETS).join('、')}）`)
  const model = typeof options.model === 'string' ? options.model.trim() : undefined
  if (preset?.type === 'antigravity') {
    if (options.command !== undefined) throw new Error('Antigravity 不用 --command：守护进程直接和打开着的 Antigravity 应用对话')
    const id = typeof options.id === 'string' ? options.id.trim() : preset.id
    if (!id || !/^[\w.-]{1,40}$/.test(id)) throw new Error('请用 --id 给智能体起一个 ID（字母、数字、- _ .）')
    return {
      id,
      name: typeof options.name === 'string' ? options.name.trim() : preset.name,
      type: 'antigravity',
      ...(model ? { model } : {}),
      enabled: true,
      cwdAllowlist: allowedFolders(options),
    }
  }
  if (options.model !== undefined) throw new Error('--model 只用于 Antigravity（--preset antigravity）')
  const commandLine = typeof options.command === 'string' ? options.command.trim().split(/\s+/) : undefined
  const command = commandLine?.[0] ?? preset?.command
  if (!command) throw new Error('请用 --preset 选一个智能体，或用 --command 写出启动命令')
  const id = typeof options.id === 'string' ? options.id.trim() : preset?.id
  if (!id || !/^[\w.-]{1,40}$/.test(id)) throw new Error('请用 --id 给智能体起一个 ID（字母、数字、- _ .）')
  const cwdAllowlist = allowedFolders(options)
  // Claude Code's adapter starts its own bundled copy of Claude Code; pointing it at the installed
  // `claude` makes it use the same program, settings and login as the terminal.
  const installedClaude = options.preset === 'claude-code' ? findOnPath('claude') : undefined
  const env = { ...(installedClaude ? { CLAUDE_CODE_EXECUTABLE: installedClaude } : {}), ...envFromOption(options.env) }
  // An agent on another machine, started over SSH: the folder it works in there. The folders above
  // stay the ones on this Mac that OpenTeam checks and starts the command in.
  const remoteOption = options['remote-cwd']
  const remoteCwd = remoteOption === undefined ? undefined : readRemoteFolder(typeof remoteOption === 'string' ? remoteOption : '')
  if (remoteOption !== undefined && !remoteCwd) throw new Error('--remote-cwd 要写远程机器上的绝对路径，例如 /home/purge/workspace（不能有 ..）')
  return {
    id,
    name: typeof options.name === 'string' ? options.name.trim() : preset?.name ?? id,
    type: 'stdio',
    command,
    args: commandLine ? commandLine.slice(1) : preset?.args ?? [],
    ...(Object.keys(env).length ? { env } : {}),
    ...((typeof options.mode === 'string' ? options.mode.trim() : preset?.mode) ? { mode: typeof options.mode === 'string' ? options.mode.trim() : preset.mode } : {}),
    enabled: true,
    cwdAllowlist,
    ...(remoteCwd ? { remoteCwd } : {}),
  }
}

// The folders from `--cwd`, each checked to exist; `~` is the home folder.
function allowedFolders(options) {
  return String(requireOption(options, 'cwd')).split(',').map(item => item.trim()).filter(Boolean).map(folder => {
    const absolute = resolve(folder.replace(/^~(?=$|\/)/, homedir()))
    if (!existsSync(absolute)) throw new Error(`文件夹不存在：${absolute}`)
    return realpathSync(absolute)
  })
}

function agentConfigPath() {
  return process.env.OPENTEAM_ACP_AGENTS_FILE || DEFAULT_AGENT_CONFIG_PATH
}

function readAgentsFile(path) {
  if (!existsSync(path)) return []
  const value = JSON.parse(readFileSync(path, 'utf8'))
  return Array.isArray(value) ? value : Array.isArray(value?.agents) ? value.agents : []
}

// Adds the agent to the config file, or replaces the one with its ID. The daemon reads the file on
// each use, so it needs no restart.
export function saveAgent(path, agent) {
  const agents = readAgentsFile(path).filter(item => item?.id !== agent.id)
  agents.push(agent)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify({ agents }, null, 2)}\n`, { mode: 0o600 })
  return { agent, configPath: path }
}

// The agent as printed: its environment values hidden, all but the last four characters.
export function withHiddenEnv(agent) {
  if (!agent.env) return agent
  return { ...agent, env: Object.fromEntries(Object.entries(agent.env).map(([key, value]) => [key, key === 'CLAUDE_CODE_EXECUTABLE' ? value : hideValue(value)])) }
}

function hideValue(value) {
  const text = String(value)
  return text.length <= 8 ? '********' : `********${text.slice(-4)}`
}

export function removeAgent(path, id) {
  const agents = readAgentsFile(path)
  const kept = agents.filter(item => item?.id !== id)
  if (kept.length === agents.length) throw new Error(`没有这个智能体：${id}`)
  writeFileSync(path, `${JSON.stringify({ agents: kept }, null, 2)}\n`, { mode: 0o600 })
  return { removed: id, configPath: path }
}

export function help() {
  return {
    ok: true,
    commands: [
      'openteamcli doctor',
      'openteamcli daemon start|status|stop|restart|logs',
      'openteamcli daemon install|uninstall',
      'openteamcli chat list|get|create|activate|initialize',
      'openteamcli chat create --name <name> [--mode collaborative|independent] [--style review|turns|parallel] [--reply-all]',
      'openteamcli role batch-add --chat <chatId> --file roles.json',
      'openteamcli task post|wait|read',
      'openteamcli run create-and-post --file task.json --wait',
      'openteamcli memory search --chat <chatId> --role name:<name>|role:<id> [--query <text>] [--limit <n>]',
      'openteamcli site-check [--no-wait] [--timeout <ms>]',
      'openteamcli logs [--search <text>] [--level warn|error] [--since 30m|2h|1d] [--limit <n>]',
      'openteamcli memory add --scope global|chat|role [--chat <chatId>] [--role name:<name>|role:<id>] [--kind fact|decision|preference|note] --content <text> [--tags a,b] [--pinned]',
      'openteamcli library add --chat <chatId> (--file <path> | --text <text>) [--title <title>]',
      'openteamcli library list --chat <chatId>',
      'openteamcli agent list|run --agent <id> --content <prompt> --cwd <path>',
      'openteamcli agent add --preset claude-code|codex|gemini --cwd <folder>[,<folder>] [--id <id>] [--name <name>] [--env KEY=VALUE,...] [--mode <session mode>]',
      'openteamcli agent add --preset antigravity --cwd <folder>[,<folder>] [--id <id>] [--name <name>] [--model <model shown in Antigravity>]',
      'openteamcli agent add --id <id> --name <name> --command "<command and arguments>" --cwd <folder>[,<folder>] [--remote-cwd <folder on the remote machine>]',
      'openteamcli agent remove <id>',
      'openteamcli agent sessions',
      'openteamcli agent close-session <conversationId> | --all',
    ],
  }
}

function isMainModule(importMetaUrl, argvPath) {
  if (!argvPath) return false
  try {
    return realpathSync(fileURLToPath(importMetaUrl)) === realpathSync(argvPath)
  } catch {
    return fileURLToPath(importMetaUrl) === argvPath
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  main(process.argv.slice(2))
}
