// Runs a local agent member's prompt through the OpenTeam daemon (ACP) and streams its work as the
// member's reply. Nothing runs before the user allows it; each permission the agent asks for (to edit
// a file, run a command) is asked of the user too, unless the user let that kind (reading, editing)
// through for the running project (projectRunGrants.ts). The task itself may be allowed for the
// running project, or for every task of the member in its group (chatRunGrants.ts). A run is never
// retried on its own: what an agent did cannot be undone by sending it again. A run that goes quiet (a tool that does not end) says so
// in the reply, naming the tool, and stops at the agent's 运行时限 (src/shared/localAgentLimits.ts).
import { normalizeLanguage } from '../shared/i18n'
import type { ControlHttpResult, ExtensionRequest, LocalAgentEvent } from '../shared/localControlProtocol'
import type { LocalAgentConversation } from '../group/types'
import type { ExternalModelCompletionInput } from './externalModelClient'
import { DEFAULT_RUN_LIMIT_MINUTES, STALL_NOTICE_MS, STALL_REPEAT_MS } from '../shared/localAgentLimits'
import type { LocalAgentApprovals } from './localAgentApprovals'
import { projectToolKind, type ProjectRunGrants } from './projectRunGrants'
import type { ChatRunGrants } from './chatRunGrants'
import { createWorkspaceQueue, type WorkspaceQueue } from './workspaceQueue'

export interface LocalAgentControl {
  request(action: ExtensionRequest['action'], payload?: Record<string, unknown>, timeoutMs?: number): Promise<ControlHttpResult>
  onAgentEvents(runId: string, handler: (event: LocalAgentEvent) => void): () => void
}

export interface LocalAgentClientDependencies {
  control: LocalAgentControl
  approvals: Pick<LocalAgentApprovals, 'ask'>
  // 这个项目都允许 (projectRunGrants.ts): a project's requests run without asking once it is given,
  // and the kinds of the agent's actions let through for the project are answered without asking.
  projectRuns?: Pick<ProjectRunGrants, 'check' | 'allow' | 'checkTool' | 'allowTool'>
  // 这个群里都允许 (chatRunGrants.ts): the member's tasks in its group start without asking, while it
  // works with the agent and folder the user allowed.
  chatRuns?: Pick<ChatRunGrants, 'check' | 'allow'>
  getLanguage(): unknown
  // Shared by every run of this client: one agent at a time in a folder.
  workspaces?: WorkspaceQueue
  // The group's name, for the title of the run: an agent that keeps each run as a conversation of
  // its own (Antigravity) shows it in its app.
  getChatName?(chatId: string): Promise<string | undefined>
  // The member's conversation in its agent's app, kept with the member (GroupRole.localAgentConversation).
  conversations?: {
    get(context: RunContext): Promise<LocalAgentConversation | undefined>
    save(context: RunContext, conversation: LocalAgentConversation): Promise<void>
  }
}

type RunContext = NonNullable<ExternalModelCompletionInput['context']>

const PROMPT_PREVIEW_CHARS = 6000
// Of what was said in the member's session elsewhere (claude.ai), the reply shows the latest this many
// characters.
const ELSEWHERE_SUMMARY_CHARS = 1500

function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined
  try {
    return new URL(url).host || undefined
  } catch {
    return undefined
  }
}

function quoted(text: string): string {
  return text.trim().split('\n').map(line => `> ${line}`.trimEnd()).join('\n')
}

// The lines a reply gets when the member's session was used elsewhere: before the work, what was said
// there since its last task (the latest of it), so the group knows; or, where it came, a message
// typed there during this task.
export function elsewhereNote(event: Extract<LocalAgentEvent, { kind: 'elsewhere' }>, who: string, en: boolean, where: string | undefined): string {
  const place = where ?? (en ? 'elsewhere' : '别处')
  const at = where ? (en ? `at ${where}` : `在 ${where} 上`) : place
  if (event.during) {
    const text = event.entries.map(entry => entry.text).join('\n').trim()
    return `\n\n${quoted(en ? `💬 You wrote ${at}: ${text}` : `💬 你${at}发来：${text}`)}\n\n`
  }
  const messages = event.entries.filter(entry => entry.role === 'user').length
  const counts = [
    messages ? (en ? `${messages} message${messages === 1 ? '' : 's'}` : `${messages} 条消息`) : '',
    event.tools ? (en ? `${event.tools} tool${event.tools === 1 ? '' : 's'} used` : `用了 ${event.tools} 个工具`) : '',
  ].filter(Boolean).join(en ? ', ' : '，')
  const head = en
    ? `💬 Since its last task, you worked with ${who} ${at}${counts ? ` (${counts})` : ''}:`
    : `💬 上次任务之后，你${at}和「${who}」聊过${counts ? `（${counts}）` : ''}：`
  // The latest entries that fit; the one cut keeps its end.
  const shown: string[] = []
  let room = ELSEWHERE_SUMMARY_CHARS
  let cut = false
  for (const entry of [...event.entries].reverse()) {
    const text = entry.text.trim()
    if (!text) continue
    if (room <= 0) {
      cut = true
      break
    }
    const kept = text.length > room ? `…${text.slice(-room)}` : text
    if (kept !== text) cut = true
    room -= kept.length
    const name = entry.role === 'user' ? (en ? 'You' : '你') : who
    shown.unshift(`**${name}**${en ? ': ' : '：'}${kept}`)
  }
  const body = [...(cut ? [en ? '… (earlier part left out)' : '…（更早的内容省略）'] : []), ...shown]
  return `${[quoted(head), ...body.map(quoted)].join('\n>\n')}\n\n`
}
// The card's own option, next to the agent's: let this kind through for the rest of the project.
const PROJECT_TOOLS_OPTION = 'openteam-allow-project-tools'

export function createLocalAgentClient(deps: LocalAgentClientDependencies) {
  const workspaces = deps.workspaces ?? createWorkspaceQueue()

  // 「OpenTeam · 群名 · 成员」: the member's tasks go on in one conversation.
  async function runTitle(chatId: string, who: string): Promise<string> {
    const group = await deps.getChatName?.(chatId).catch(() => undefined)
    return ['OpenTeam', group, who].filter(Boolean).join(' · ')
  }

  async function* stream(input: ExternalModelCompletionInput): AsyncIterable<string> {
    const model = input.model
    const context = input.context
    if (!context) throw new Error('本机智能体只能作为群聊成员使用')
    if (!model.localAgentId || !model.workspace) throw new Error('这个本机智能体缺少设置，请在「设置 → 模型」里重新保存')
    const en = normalizeLanguage(deps.getLanguage()) === 'en'
    const who = context.roleName ?? model.name
    const signal = input.abortSignal

    // Another member's agent working in this folder goes first; this run is asked for after it.
    const ticket = workspaces.enter(model.workspace, who)
    try {
      if (ticket.waitingFor.length > 0) {
        const names = ticket.waitingFor.map(name => en ? `"${name}"` : `「${name}」`).join(en ? ', ' : '、')
        yield en ? `> ⏳ Waiting for ${names} to finish in ${model.workspace}\n\n` : `> ⏳ 等${names}在 ${model.workspace} 里做完再开始\n\n`
      }
      await ticket.ready(signal)
      yield* run(input, model.workspace, who, en, signal)
    } finally {
      ticket.release()
    }
  }

  async function* run(input: ExternalModelCompletionInput, workspace: string, who: string, en: boolean, signal: AbortSignal | undefined): AsyncIterable<string> {
    const model = { ...input.model, workspace }
    const context = input.context!

    // A request of the running project: allowed already for the whole project, or that can be offered.
    const project = await deps.projectRuns?.check(context)
    // Every task of this member in this group, with this agent in this folder.
    const target = { agentId: model.localAgentId!, workspace: model.workspace }
    const group = await deps.chatRuns?.check(context, target)
    if (project !== 'allowed' && group !== 'allowed') {
      const runAnswer = await deps.approvals.ask(context, {
        kind: 'run',
        title: en ? `${who} wants to work in ${model.workspace}` : `「${who}」要在 ${model.workspace} 里执行这项任务`,
        detail: input.prompt.length > PROMPT_PREVIEW_CHARS ? `${input.prompt.slice(0, PROMPT_PREVIEW_CHARS)}\n…` : input.prompt,
        options: [
          { id: 'allow', label: en ? 'Allow this run' : '允许执行', kind: 'allow_once' },
          ...(project === 'can-allow' ? [{ id: 'allow-project', label: en ? 'Allow for this project' : '这个项目都允许', kind: 'allow_always' }] : []),
          ...(group === 'can-allow' ? [{ id: 'allow-chat', label: en ? 'Allow in this group' : '这个群里都允许', kind: 'allow_always' }] : []),
          { id: 'deny', label: en ? 'Refuse' : '拒绝', kind: 'reject_once' },
        ],
      }, signal)
      throwIfAborted(signal)
      // The project may have ended while the question waited: then this run alone is allowed.
      if (runAnswer === 'allow-project') await deps.projectRuns?.allow(context)
      else if (runAnswer === 'allow-chat') await deps.chatRuns?.allow(context, target)
      else if (runAnswer !== 'allow') throw new Error(en ? 'You refused this run.' : '你拒绝了这次执行。')
    }

    const limitMinutes = model.runLimitMinutes ?? DEFAULT_RUN_LIMIT_MINUTES
    const startedAt = Date.now()
    const stoppedAtLimit = en ? `Stopped at its run time limit (${limitMinutes} min).` : `到了运行时限（${limitMinutes} 分钟），已停止这次运行。`
    const title = await runTitle(context.chatId, who)
    // The member's conversation from its earlier tasks, if it was with this agent in this folder.
    const agentId = model.localAgentId!
    const saved = await deps.conversations?.get(context).catch(() => undefined)
    const conversationId = saved && saved.agentId === agentId && saved.workspace === model.workspace ? saved.conversationId : undefined
    let kept = saved && conversationId ? { conversationId, remoteUrl: saved.remoteUrl } : undefined
    const keepConversation = (id: string | undefined, remoteUrl: string | undefined) => {
      if (!id || (id === kept?.conversationId && remoteUrl === kept?.remoteUrl)) return
      kept = { conversationId: id, remoteUrl }
      void deps.conversations?.save(context, { agentId, workspace: model.workspace, conversationId: id, ...(remoteUrl ? { remoteUrl } : {}) }).catch(() => {})
    }
    // Questions the user can also answer elsewhere (claude.ai), by permission id: withdrawn there.
    const openQuestions = new Map<string, AbortController>()
    const pendingTitles = new Map<string, string>()
    const started = await deps.control.request('agent.run', { agentId, prompt: input.prompt, cwd: model.workspace, timeoutMs: limitMinutes * 60_000, title, ...(conversationId ? { conversationId } : {}) })
    if (!started.ok) throw new Error([started.error?.message ?? '本机智能体没有启动', started.error?.hint].filter(Boolean).join(' '))
    const runId = (started.data as { runId?: unknown } | undefined)?.runId
    if (typeof runId !== 'string') throw new Error('本机智能体没有启动')

    const queue: string[] = []
    let finished = false
    let failure: Error | undefined
    let wake: (() => void) | undefined
    const push = (text: string) => {
      queue.push(text)
      wake?.()
    }
    const fail = (error: Error) => {
      failure = error
      wake?.()
    }
    // Run without a question: the reply says why.
    if (project === 'allowed') push(en ? `> ✅ ${who} may work on every task of this project\n\n` : `> ✅ 这个项目里已允许「${who}」执行任务\n\n`)
    else if (group === 'allowed') push(en ? `> ✅ ${who} may work on every task in this group (take it back in the member's menu)\n\n` : `> ✅ 这个群里已允许「${who}」执行任务（可在成员菜单里收回）\n\n`)
    const seenTools = new Set<string>()
    let wroteText = false
    // Going quiet: the last sign of work, the tools not yet ended (by title), and the questions the
    // user has not answered yet (that wait is not the agent's).
    let lastActivity = Date.now()
    let nextNoticeAt = lastActivity + STALL_NOTICE_MS
    const openTools = new Map<string, string>()
    let waitingForUser = 0
    // News starts the clock again; the waiting loop below sets its timer anew.
    const touch = () => {
      lastActivity = Date.now()
      nextNoticeAt = lastActivity + STALL_NOTICE_MS
      wake?.()
    }

    // The session's link, for naming where a message typed elsewhere came from.
    let startedRemoteUrl: string | undefined
    const unsubscribe = deps.control.onAgentEvents(runId, event => {
      touch()
      if (event.kind === 'tool') {
        const title = event.title || openTools.get(event.id)
        if (event.status === 'completed' || event.status === 'failed') openTools.delete(event.id)
        else if (title) openTools.set(event.id, title)
      }
      switch (event.kind) {
        case 'started':
          keepConversation(event.conversationId, event.remoteUrl)
          startedRemoteUrl = event.remoteUrl
          return
        case 'elsewhere':
          push(elsewhereNote(event, who, en, event.where ?? hostOf(startedRemoteUrl)))
          return
        case 'text':
          wroteText = true
          push(event.text)
          return
        case 'tool':
          if (!seenTools.has(event.id) && event.title) {
            seenTools.add(event.id)
            push(`\n\n> 🛠 ${event.title}\n\n`)
          } else if (event.status === 'failed' && event.title) {
            push(`\n\n> ✗ ${event.title}${en ? ' failed' : ' 失败'}\n\n`)
          }
          return
        case 'file':
          if (event.action === 'write') push(`\n\n> 📝 ${en ? 'Wrote' : '已写入'} ${event.path}\n\n`)
          return
        case 'permission': {
          // Registered at once: the user may answer it at claude.ai before OpenTeam asks.
          const withdrawn = new AbortController()
          openQuestions.set(event.permissionId, withdrawn)
          pendingTitles.set(event.permissionId, event.title)
          void answerPermission(runId, event, withdrawn).finally(() => {
            openQuestions.delete(event.permissionId)
            pendingTitles.delete(event.permissionId)
          })
          return
        }
        case 'permission-withdrawn': {
          // Answered at claude.ai: the agent goes on with that answer, and waits for none here.
          const question = openQuestions.get(event.permissionId)
          if (!question || question.signal.aborted) return
          const title = pendingTitles.get(event.permissionId) ?? ''
          question.abort()
          push(en ? `\n\n> Answered elsewhere: ${title}\n\n` : `\n\n> 已在别处回答：${title}\n\n`)
          return
        }
        case 'done':
          keepConversation(event.conversationId, event.remoteUrl)
          // Stopped without the user asking: at the run time limit (a daemon before CLI 0.6.1 ends
          // such a run as done, cancelled), or by the agent itself.
          if (event.stopReason === 'cancelled' && !signal?.aborted) {
            fail(new Error(Date.now() - startedAt >= limitMinutes * 60_000 - 5_000 ? stoppedAtLimit : en ? 'The agent stopped this run.' : '智能体中止了这次运行。'))
            return
          }
          if (!wroteText && !event.output.trim()) push(en ? '(The agent finished without writing anything.)' : '（智能体完成了，没有输出文字。）')
          finished = true
          wake?.()
          return
        case 'error':
        case 'cancelled':
          fail(new Error(event.message === '本地智能体运行超时。' ? stoppedAtLimit : event.message))
          return
        default:
      }
    })

    async function answerPermission(id: string, event: Extract<LocalAgentEvent, { kind: 'permission' }>, withdrawn: AbortController): Promise<void> {
      // Answered at claude.ai (said in the reply when it was withdrawn).
      const answeredElsewhere = () => withdrawn.signal.aborted && !signal?.aborted
      // Reading or editing let through for the rest of the project (projectRunGrants.ts): answered
      // with the agent's "allow this once", so the grant stays OpenTeam's and 收回 can take it back.
      const toolKind = projectToolKind(event.toolKind)
      const allowOnce = event.options.find(option => option.kind === 'allow_once') ?? event.options.find(option => option.kind === 'allow_always')
      const grant = toolKind && allowOnce ? await deps.projectRuns?.checkTool(context!, toolKind) : undefined
      const kindLabel = toolKind === 'read' ? (en ? 'reading and searching' : '读取和搜索') : (en ? 'editing files' : '编辑文件')
      if (answeredElsewhere()) return
      if (grant === 'allowed' && allowOnce) {
        push(en ? `\n\n> ✅ Allowed for this project (${kindLabel}): ${event.title}\n\n` : `\n\n> ✅ 项目授权（${kindLabel}）：${event.title}\n\n`)
        await tellAgent(id, event.permissionId, allowOnce.optionId)
        return
      }

      waitingForUser += 1
      const options = event.options.map(option => ({ id: option.optionId, label: option.name, kind: option.kind }))
      const offered = grant === 'can-allow'
      if (offered) {
        // After the agent's own allow options, before its refusals.
        const at = options.findIndex(option => !option.kind.startsWith('allow'))
        options.splice(at === -1 ? options.length : at, 0, { id: PROJECT_TOOLS_OPTION, label: en ? `Allow ${kindLabel} for this project` : `这个项目里都允许${kindLabel}`, kind: 'allow_always' })
      }
      const kindLine = event.toolKind ? (en ? `Kind: ${event.toolKind}` : `类型：${event.toolKind}`) : undefined
      const editNote = offered && toolKind === 'edit'
        ? (en ? `"Allow editing files for this project": it no longer asks you before changing a file in this project. Its file tools follow its own rules, not OpenTeam's folder.` : '选「这个项目里都允许编辑文件」，之后它在这个项目里改文件不再问你。它的文件工具只受它自己的规则约束，不受 OpenTeam 的文件夹限制。')
        : undefined
      const onRunAbort = () => withdrawn.abort()
      if (signal?.aborted) withdrawn.abort()
      else signal?.addEventListener('abort', onRunAbort, { once: true })
      const optionId = await deps.approvals.ask(context!, {
        kind: 'permission',
        title: en ? `${who} wants to: ${event.title}` : `「${who}」想要：${event.title}`,
        detail: [kindLine, editNote].filter(Boolean).join('\n') || undefined,
        options,
      }, withdrawn.signal).finally(() => {
        waitingForUser -= 1
        signal?.removeEventListener('abort', onRunAbort)
        touch()
      })
      if (answeredElsewhere()) return
      if (optionId === PROJECT_TOOLS_OPTION && toolKind && allowOnce) {
        await deps.projectRuns?.allowTool(context!, toolKind)
        push(en ? `\n\n> ✅ Allow ${kindLabel} for this project: ${event.title}\n\n` : `\n\n> ✅ 这个项目里都允许${kindLabel}：${event.title}\n\n`)
        await tellAgent(id, event.permissionId, allowOnce.optionId)
        return
      }
      const chosen = event.options.find(option => option.optionId === optionId)
      if (chosen) push(`\n\n> ${chosen.kind.startsWith('allow') ? '✅' : '⛔'} ${chosen.name}：${event.title}\n\n`)
      await tellAgent(id, event.permissionId, optionId)
    }

    async function tellAgent(id: string, permissionId: string, optionId: string | undefined): Promise<void> {
      const answered = await deps.control.request('agent.permission', { runId: id, permissionId, ...(optionId ? { optionId } : {}) })
      // Answered at claude.ai just before: the agent no longer needed this answer.
      if (!answered.ok && !signal?.aborted && !openQuestions.get(permissionId)?.signal.aborted) fail(new Error(answered.error?.message ?? '没能把你的决定告诉本机智能体'))
    }

    const onAbort = () => void deps.control.request('agent.cancel', { runId })
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      for (;;) {
        if (queue.length > 0) {
          yield queue.shift()!
          continue
        }
        if (failure) throw failure
        if (finished) return
        if (waitingForUser > 0) touch()
        else if (Date.now() >= nextNoticeAt) {
          yield stallNotice(Date.now() - lastActivity, [...openTools.values()].pop(), limitMinutes, en)
          nextNoticeAt = Date.now() + STALL_REPEAT_MS
          continue
        }
        let timer: ReturnType<typeof setTimeout> | undefined
        await new Promise<void>(resolve => {
          wake = resolve
          timer = setTimeout(resolve, Math.max(0, nextNoticeAt - Date.now()))
        })
        clearTimeout(timer)
        wake = undefined
      }
    } finally {
      signal?.removeEventListener('abort', onAbort)
      unsubscribe()
      if (!finished && !failure) void deps.control.request('agent.cancel', { runId })
    }
  }

  return { stream }
}

// "> ⏳ 已经 3 分钟没有新动静，可能卡在「运行 npm test」……", a line of the reply.
export function stallNotice(quietMs: number, tool: string | undefined, limitMinutes: number, en: boolean): string {
  const minutes = Math.max(1, Math.round(quietMs / 60_000))
  return en
    ? `\n\n> ⏳ Nothing new for ${minutes} min${tool ? `; it may be stuck on "${tool}"` : ''}. You can wait, or click Stop to end this run (it stops on its own after ${limitMinutes} min).\n\n`
    : `\n\n> ⏳ 已经 ${minutes} 分钟没有新动静${tool ? `，可能卡在「${tool}」` : ''}。可以等它继续，或点「停止」结束这次运行（满 ${limitMinutes} 分钟会自动停止）。\n\n`
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    const error = new Error('aborted')
    error.name = 'AbortError'
    throw error
  }
}
