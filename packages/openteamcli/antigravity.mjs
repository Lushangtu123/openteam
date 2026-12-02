// Runs one task on Antigravity, Google's agent app, through the local server the running app opens
// on 127.0.0.1. A member's tasks in a group go into one Antigravity conversation in its folder,
// titled after the group and the member (OpenTeam keeps its id with the member and passes it back;
// one Antigravity no longer has starts a new one), so its work can be looked at, and gone on with,
// in the Antigravity app.
// Antigravity works by its own settings (which commands run by themselves, which need the user's
// approval); an approval it waits for is answered in the Antigravity app, and the reply says so.
//
// The app writes where its server is, and the token that server wants, to
// ~/.gemini/antigravity/daemon/hub_<port>.json while it runs. The token is never logged or shown.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const ANTIGRAVITY_HUB_FOLDER = join(homedir(), '.gemini', 'antigravity', 'daemon')
const LS = 'exa.language_server_pb.LanguageServerService'
const POLL_MS = 500
const REQUEST_TIMEOUT_MS = 30_000
const TITLE_CHARS = 120
const DETAIL_CHARS = 200
const BUSY_TITLE = '等 Antigravity 里这段对话正在做的事做完'
const NOT_RUNNING = '请先打开 Antigravity 应用：OpenTeam 通过正在运行的 Antigravity 让它干活。'

export class AntigravityError extends Error {
  constructor(message, status) {
    super(message)
    this.status = status
  }
}

// The running Antigravity's server: its port and token, from the newest file of a live app.
export function findAntigravity(hubFolder = ANTIGRAVITY_HUB_FOLDER) {
  let names
  try {
    names = readdirSync(hubFolder).filter(name => /^hub_\d+\.json$/.test(name))
  } catch {
    return undefined
  }
  const found = []
  for (const name of names) {
    const path = join(hubFolder, name)
    try {
      const hub = JSON.parse(readFileSync(path, 'utf8'))
      if (!Number.isInteger(hub?.httpPort) || typeof hub.csrfToken !== 'string' || !hub.csrfToken) continue
      if (Number.isInteger(hub.pid) && !isAlive(hub.pid)) continue
      found.push({ port: hub.httpPort, token: hub.csrfToken, at: statSync(path).mtimeMs })
    } catch {
      // Not a file of the app's, or half written.
    }
  }
  const newest = found.sort((left, right) => right.at - left.at)[0]
  return newest ? { port: newest.port, token: newest.token } : undefined
}

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

export async function runAntigravityAgent(agent, input, options = {}) {
  const server = findAntigravity(options.hubFolder)
  if (!server) throw new AntigravityError(NOT_RUNNING)
  const pollMs = options.pollMs ?? POLL_MS
  const onEvent = input.onEvent ?? (() => {})
  const workspace = await realpath(input.cwd)
  const title = (typeof input.title === 'string' && input.title.trim() ? input.title.trim() : `OpenTeam · ${agent.name ?? 'Antigravity'}`).slice(0, TITLE_CHARS)

  let cascadeId
  // Only a run OpenTeam began is stopped: not what the user does in that conversation in Antigravity.
  let sent = false
  let timedOut = false
  const stop = new AbortController()
  const timer = setTimeout(() => {
    timedOut = true
    stop.abort()
  }, input.timeoutMs ?? 30 * 60_000)
  const abort = () => stop.abort()
  if (input.signal?.aborted) stop.abort()
  input.signal?.addEventListener('abort', abort, { once: true })

  const call = async (method, body) => {
    let response
    try {
      response = await fetch(`http://127.0.0.1:${server.port}/${LS}/${method}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': server.token,
          'x-codeium-csrf-token': server.token,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    } catch (error) {
      throw new AntigravityError(`Antigravity 没有回应（它可能已经关闭）：${error?.cause?.code ?? error?.message ?? error}`)
    }
    const text = await response.text()
    let json
    try {
      json = text ? JSON.parse(text) : {}
    } catch {
      json = undefined
    }
    if (!response.ok || json === undefined) {
      throw new AntigravityError(`Antigravity 拒绝了请求（${method}，${response.status}）：${String(json?.message ?? text).slice(0, 300)}`, response.status)
    }
    return json
  }
  const stopped = () => {
    if (!stop.signal.aborted) return undefined
    return new AntigravityError(timedOut ? '本地智能体运行超时。' : '本地智能体运行已取消。')
  }
  // The saved conversation as Antigravity has it now; nothing when Antigravity no longer has it.
  const savedConversation = async id => {
    try {
      const trajectory = await call('GetCascadeTrajectory', { cascadeId: id })
      return Array.isArray(trajectory?.trajectory?.steps) ? trajectory : undefined
    } catch (error) {
      if (error instanceof AntigravityError && error.status === 404) return undefined
      throw error
    }
  }
  // Waits while the conversation is busy (the user working in it in Antigravity); its step count then.
  const untilIdle = async trajectory => {
    let waited = false
    for (;;) {
      if (trajectory?.status === 'CASCADE_RUN_STATUS_IDLE') break
      if (!waited) onEvent({ kind: 'tool', id: 'busy', title: BUSY_TITLE, toolKind: 'other', status: 'pending' })
      waited = true
      await pause(pollMs, stop.signal)
      const stoppedNow = stopped()
      if (stoppedNow) throw stoppedNow
      trajectory = await call('GetCascadeTrajectory', { cascadeId })
    }
    if (waited) onEvent({ kind: 'tool', id: 'busy', title: BUSY_TITLE, toolKind: 'other', status: 'completed' })
    return Array.isArray(trajectory?.trajectory?.steps) ? trajectory.trajectory.steps.length : 0
  }

  try {
    const model = await chooseModel(agent, call)
    // The member's conversation from its earlier tasks, if Antigravity still has it.
    const earlier = typeof input.conversationId === 'string' && input.conversationId ? await savedConversation(input.conversationId) : undefined
    let setTitle = async () => {}
    let base = 0
    if (earlier) {
      cascadeId = input.conversationId
      onEvent({ kind: 'started', conversationId: cascadeId, continued: true })
      base = await untilIdle(earlier)
    } else {
      const started = await call('StartCascade', {
        source: 'CORTEX_TRAJECTORY_SOURCE_AGENT_API',
        trajectoryType: 'CORTEX_TRAJECTORY_TYPE_CASCADE',
        interactionMode: 'INTERACTION_MODE_INTERACTIVE',
        workspaceUris: [pathToFileURL(workspace).href],
        tags: ['openteam'],
      })
      cascadeId = typeof started?.cascadeId === 'string' ? started.cascadeId : undefined
      if (!cascadeId) throw new AntigravityError('Antigravity 没有开始对话。')
      // The title is a help, not the task: a refusal does not stop the run. A conversation gone on
      // with keeps the title it has, which the user may have changed.
      setTitle = () => call('UpdateConversationAnnotations', { cascadeId, annotations: { title } }).catch(() => {})
      await setTitle()
      onEvent({ kind: 'started', conversationId: cascadeId })
    }
    const stoppedEarly = stopped()
    if (stoppedEarly) throw stoppedEarly
    sent = true
    await call('SendUserCascadeMessage', {
      cascadeId,
      cascadeConfig: { plannerConfig: { requestedModel: { model }, planModel: model } },
      items: [{ text: input.prompt }],
    })

    const follow = createFollower(workspace, onEvent)
    for (;;) {
      const trajectory = await call('GetCascadeTrajectory', { cascadeId })
      // This task's steps: from its message on.
      const steps = (Array.isArray(trajectory?.trajectory?.steps) ? trajectory.trajectory.steps : []).slice(base)
      follow(steps)
      const idle = trajectory?.status === 'CASCADE_RUN_STATUS_IDLE'
      // Right after the message is sent the run has not begun yet: idle, with the message alone.
      if (idle && steps.length > 1) break
      const stoppedNow = stopped()
      if (stoppedNow) throw stoppedNow
      await pause(pollMs, stop.signal)
      const stoppedAfter = stopped()
      if (stoppedAfter) throw stoppedAfter
    }

    const { output, error } = follow.result()
    if (!output && error) throw new AntigravityError(`Antigravity 出错了：${error}`)
    // Antigravity names a conversation after its first answer, over the title given at the start.
    await setTitle()
    return { output, stopReason: 'end_turn', conversationId: cascadeId }
  } catch (error) {
    if (stop.signal.aborted && cascadeId && sent) await call('CancelCascadeInvocation', { cascadeId }).catch(() => {})
    throw stopped() ?? error
  } finally {
    clearTimeout(timer)
    input.signal?.removeEventListener('abort', abort)
  }
}

// The model the agent names (a label as Antigravity shows it, or a model id), or Antigravity's own default.
async function chooseModel(agent, call) {
  const data = await call('GetCascadeModelConfigData', {})
  const configs = Array.isArray(data?.clientModelConfigs) ? data.clientModelConfigs : []
  const idOf = config => config?.modelOrAlias?.model
  const wanted = typeof agent.model === 'string' ? agent.model.trim() : ''
  if (wanted) {
    const config = configs.find(item => idOf(item) === wanted || String(item?.label ?? '').toLowerCase() === wanted.toLowerCase())
    if (!config) {
      const labels = configs.map(item => item?.label).filter(Boolean)
      throw new AntigravityError(`Antigravity 里没有这个模型：${wanted}（可选：${labels.join('、') || '无'}）`)
    }
    if (config.disabled) throw new AntigravityError(`Antigravity 的模型「${config.label ?? wanted}」现在不能用，请换一个。`)
    return idOf(config)
  }
  const model = data?.defaultOverrideModelConfig?.modelOrAlias?.model ?? idOf(configs.find(item => !item?.disabled && idOf(item)))
  if (!model) throw new AntigravityError('Antigravity 没有可用的模型。')
  return model
}

// Turns the run's steps, read again on each poll, into OpenTeam's events: the answer as it grows,
// each tool step as it starts and ends, and the approvals Antigravity waits for.
function createFollower(workspace, onEvent) {
  const answers = new Map()
  const shown = new Map()
  const written = new Set()
  let emitted = ''
  let error

  const show = event => {
    const key = `${event.title}\u0000${event.status}`
    if (shown.get(event.id) === key) return
    shown.set(event.id, key)
    onEvent({ kind: 'tool', ...event })
  }

  const follow = steps => {
    steps.forEach((step, index) => {
      const type = String(step?.type ?? '').replace('CORTEX_STEP_TYPE_', '')
      const status = String(step?.status ?? '').replace('CORTEX_STEP_STATUS_', '')
      if (type === 'PLANNER_RESPONSE') {
        const text = step.plannerResponse?.modifiedResponse ?? step.plannerResponse?.response
        if (typeof text === 'string' && text) {
          const before = answers.get(index) ?? ''
          answers.set(index, text)
          if (!before) {
            const lead = emitted ? '\n\n' : ''
            emitted += lead + text
            onEvent({ kind: 'text', text: lead + text })
          } else if (text.startsWith(before) && text.length > before.length) {
            emitted += text.slice(before.length)
            onEvent({ kind: 'text', text: text.slice(before.length) })
          }
        }
        return
      }
      if (type === 'ERROR_MESSAGE') {
        const detail = step.errorMessage?.error ?? {}
        const message = detail.userErrorMessage ?? detail.shortError
        if (message) error = detail.shortError && detail.shortError !== message ? `${message}（${detail.shortError}）` : message
        return
      }
      const approvalId = `step-${index}-approval`
      const permission = step?.requestedInteraction?.permission
      if (status === 'WAITING' && permission) {
        const what = [permission.actionDescription, permission.resource?.target].filter(Boolean)
        const title = `在 Antigravity 里等你确认：${what.length === 2 ? `${what[0]}（${what[1]}）` : what[0] ?? type}`
        show({ id: approvalId, title: clip(title), toolKind: 'other', status: 'pending' })
      } else if (shown.has(approvalId) && !shown.get(approvalId).endsWith('\u0000completed')) {
        const [title] = shown.get(approvalId).split('\u0000')
        show({ id: approvalId, title, toolKind: 'other', status: 'completed' })
      }
      const tool = describeStep(type, step, workspace)
      if (!tool) return
      show({ id: `step-${index}`, title: tool.title, toolKind: tool.toolKind, status: toolStatus(status) })
      if (tool.file && status === 'DONE' && !written.has(tool.file)) {
        written.add(tool.file)
        onEvent({ kind: 'file', action: 'write', path: tool.file })
      }
    })
  }
  follow.result = () => ({ output: [...answers.entries()].sort(([left], [right]) => left - right).map(([, text]) => text).join('\n\n'), error })
  return follow
}

function toolStatus(status) {
  if (status === 'DONE') return 'completed'
  if (['ERROR', 'CANCELED', 'HALTED', 'INTERRUPTED', 'INVALID'].includes(status)) return 'failed'
  if (status === 'WAITING') return 'pending'
  return 'in_progress'
}

const READ_TYPES = { VIEW_FILE: '读取', VIEW_CODE_ITEM: '读取', LIST_DIRECTORY: '查看目录', GREP_SEARCH: '搜索', FIND: '查找文件', READ_URL_CONTENT: '读取网页', SEARCH_WEB: '网上搜索' }

// What a tool step is, in a line; nothing for steps that are not tools.
function describeStep(type, step, workspace) {
  if (type === 'RUN_COMMAND') return { title: clip(`运行命令：${step.runCommand?.commandLine ?? step.runCommand?.proposedCommandLine ?? ''}`), toolKind: 'execute' }
  if (type === 'CODE_ACTION') {
    const edit = step.codeAction?.actionResult?.edit
    const uri = edit?.absoluteUri ?? findUri(step.codeAction?.actionSpec)
    const path = uri ? shownPath(uri, workspace) : ''
    const created = Boolean(edit?.createFile ?? step.codeAction?.actionSpec?.createFile)
    return { title: clip(`${created ? '新建' : '编辑'} ${path}`.trim()), toolKind: 'edit', file: path && !isAbsolute(path) ? path : undefined }
  }
  if (type === 'GENERIC') {
    const args = step.generic?.args ?? {}
    if (args.CommandLine) return { title: clip(`运行命令：${args.CommandLine}`), toolKind: 'execute' }
    if (args.toolSummary) return { title: clip(args.toolSummary), toolKind: 'other' }
    return undefined
  }
  const label = READ_TYPES[type] ?? (type.startsWith('BROWSER') ? '浏览器' : type === 'MCP_TOOL' ? 'MCP 工具' : undefined)
  if (!label) return undefined
  const payload = Object.entries(step).find(([key]) => !['type', 'status', 'metadata'].includes(key))?.[1]
  const uri = findUri(payload)
  const query = findValue(payload, ['query', 'searchPattern', 'pattern', 'url'])
  const detail = uri ? shownPath(uri, workspace) : query ?? ''
  return { title: clip(detail ? `${label}：${detail}` : label), toolKind: label === '读取网页' || label === '网上搜索' ? 'fetch' : label.includes('搜索') || label === '查找文件' ? 'search' : 'read' }
}

function findUri(value) {
  return findValue(value, ['absoluteUri', 'absolutePathUri', 'directoryPathUri', 'uri', 'fileUri'], text => text.startsWith('file:'))
}

function findValue(value, keys, accept = () => true, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 4) return undefined
  for (const key of keys) if (typeof value[key] === 'string' && value[key] && accept(value[key])) return value[key]
  for (const child of Object.values(value)) {
    const found = findValue(child, keys, accept, depth + 1)
    if (found) return found
  }
  return undefined
}

// A file the step names: relative to the folder when it is inside it.
function shownPath(uri, workspace) {
  let path
  try {
    path = fileURLToPath(uri)
  } catch {
    return uri
  }
  const inside = relative(workspace, path)
  return inside && !inside.startsWith('..') && !isAbsolute(inside) ? inside.split(sep).join('/') : path
}

function clip(text) {
  const line = String(text).replace(/\s+/g, ' ').trim()
  return line.length > DETAIL_CHARS ? `${line.slice(0, DETAIL_CHARS)}…` : line
}

function pause(ms, signal) {
  return new Promise(resolve => {
    if (signal.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })
}
