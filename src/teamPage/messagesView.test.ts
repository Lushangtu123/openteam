// @vitest-environment jsdom

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GroupChat, GroupMessage, GroupRole, OpenTeamStore } from '../group/types'
import { createDefaultStore } from '../group/store'
import { createTeamPageState } from './appState'
import { THINKING_TIMEOUT_MS } from './chatExperience'
import { createMessagesView } from './messagesView'
import { TEAM_STYLESHEETS } from './teamStylesheets'

afterEach(() => {
  window.getSelection()?.removeAllRanges()
  document.body.replaceChildren()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function settleMarkMenuTimer(): void {
  vi.advanceTimersByTime(90)
}

describe('team page messages view boundary', () => {
  it('offers jump and copy actions on replies', () => {
    const viewSource = readFileSync(resolve(process.cwd(), 'src/teamPage/messagesView.ts'), 'utf8')

    expect(viewSource).toContain("createMessageIconButton('跳转到原始窗口'")
    expect(viewSource).toContain('showCopyFeedback(button)')
  })

  it('keeps the image download action pinned inside the image tile', () => {
    const css = TEAM_STYLESHEETS.map(name => readFileSync(resolve(process.cwd(), 'public/styles', name), 'utf8')).join('\n')
    const selectorIndex = css.indexOf('.message-image-download.message-tool-btn')
    expect(selectorIndex).toBeGreaterThan(-1)

    const rule = css.slice(selectorIndex, css.indexOf('}', selectorIndex))
    expect(rule).toContain('position: absolute')
    expect(rule).toContain('right: 8px')
    expect(rule).toContain('bottom: 8px')
  })

  it('does not mark a role as failed from the UI when a thinking bubble expires', () => {
    const now = Date.now()
    const chat: GroupChat = {
      id: 'chat-1',
      name: '群聊',
      mode: 'independent',
      roleIds: ['role-1'],
      messageIds: [],
      nextMessageSeq: 1,
      status: 'running',
      createdAt: now,
      updatedAt: now,
    }
    const role: GroupRole = {
      id: 'role-1',
      chatId: chat.id,
      name: '工程师',
      status: 'thinking',
      contextCursor: 0,
      lastPromptMessageId: 'msg-1',
      createdAt: now,
      updatedAt: now - THINKING_TIMEOUT_MS,
    }
    const store: OpenTeamStore = {
      ...createDefaultStore(),
      currentChatId: chat.id,
      chatOrder: [chat.id],
      chatsById: { [chat.id]: chat },
      rolesById: { [role.id]: role },
    }
    const runCommand = vi.fn(async () => undefined)

    createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl: document.createElement('section'),
      getCurrentChat: () => chat,
      getCurrentRoles: () => [role],
      getCurrentMessages: () => [],
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? 'AI 成员',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply: vi.fn(async () => undefined),
      stopRoleReply: vi.fn(async () => undefined),
      runCommand,
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    }).renderMessages()

    expect(runCommand).not.toHaveBeenCalled()
  })

  it('updates the message list in place instead of re-inserting unchanged messages', () => {
    const { messagesEl, messages, view, role } = createLongChatView(40)
    view.renderMessages()
    const firstRows = [...messagesEl.querySelectorAll('.message-row')]
    const firstDividers = [...messagesEl.querySelectorAll('.message-time-divider')]
    const observer = new MutationObserver(() => undefined)
    observer.observe(messagesEl, { childList: true })

    role.status = 'ready'
    view.renderMessages()
    expect(observer.takeRecords()).toEqual([])

    messages.push({ ...makeLongChatMessage(messages.length, 'new reply'), createdAt: messages[messages.length - 1].createdAt + 1000 })
    view.renderMessages()
    const records = observer.takeRecords()
    observer.disconnect()

    expect(records.flatMap(record => [...record.removedNodes])).toEqual([])
    expect(records.flatMap(record => [...record.addedNodes]).map(node => (node as HTMLElement).dataset.messageId)).toEqual([messages[messages.length - 1].id])
    const rows = [...messagesEl.querySelectorAll('.message-row')]
    expect(sameNodeCount(rows, firstRows)).toBe(firstRows.length)
    expect(sameNodeCount([...messagesEl.querySelectorAll('.message-time-divider')], firstDividers)).toBe(firstDividers.length)
  })

  it('shows a member\'s replies under its current name and avatar, redrawing them when either changes', () => {
    const { messagesEl, view, role } = createLongChatView(2)
    view.renderMessages()
    const row = () => messagesEl.querySelector<HTMLElement>('.message-row.assistant')!
    expect(row().querySelector('.message-name-text')?.textContent).toBe('工程师')
    expect(row().querySelector('.message-avatar')?.textContent).toBe('工')

    // An older reply still carries the name it was sent under; the member's current name wins.
    Object.assign(role, { name: '小工', avatarColor: 'tone-2', avatarImage: 'data:image/png;base64,iVBORw0KGgo=' })
    view.renderMessages()
    expect(row().querySelector('.message-name-text')?.textContent).toBe('小工')
    const avatar = row().querySelector('.message-avatar')!
    expect(avatar.className).toContain('has-avatar-image')
    expect(avatar.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,iVBORw0KGgo=')

    delete role.avatarImage
    view.renderMessages()
    expect(row().querySelector('.message-avatar')?.className).toContain('role-tone-2')
    expect(row().querySelector('.message-avatar')?.textContent).toBe('小')
  })

  it('says 排队中 for a member whose turn has not come, and 正在回复中 once it has', () => {
    const { messagesEl, messages, view, role, deps } = createLongChatView(1)
    deps.getStore().settings.language = 'zh-CN'
    role.status = 'thinking'
    role.updatedAt = Date.now()
    messages[0] = { ...messages[0], type: 'user', roleId: undefined, deliveryStatus: { [role.id]: 'pending' } }
    const bubbleText = () => messagesEl.querySelector<HTMLElement>('.message-row.thinking .message-body')?.textContent?.trim()
    view.renderMessages()
    expect(bubbleText()).toBe('排队中')
    messages[0] = { ...messages[0], deliveryStatus: { [role.id]: 'sent' } }
    view.renderMessages()
    expect(bubbleText()).toBe('正在回复中')
    deps.getStore().settings.language = 'en'
    view.renderMessages()
    expect(bubbleText()).toBe('Replying')
  })

  it('says when an API reply is being retried, and why', () => {
    const { messagesEl, messages, view, deps } = createLongChatView(1)
    deps.getStore().settings.language = 'en'
    messages.push({ ...makeLongChatMessage(1, ''), status: 'pending', retry: { attempt: 2, total: 5, reason: 'upstream overloaded' } })
    view.renderMessages()
    expect([...messagesEl.querySelectorAll<HTMLElement>('.message-row .message-body')].pop()!.textContent?.trim()).toBe('Retrying (2 of 5): upstream overloaded')
    deps.getStore().settings.language = 'zh-CN'
    messages[messages.length - 1] = { ...messages[messages.length - 1], retry: { attempt: 3, total: 5, reason: 'upstream overloaded' } }
    view.renderMessages()
    const body = [...messagesEl.querySelectorAll<HTMLElement>('.message-row .message-body')].pop()!
    expect(body.textContent?.trim()).toBe('正在重试（第 3/5 次）：upstream overloaded')
    messages[messages.length - 1] = { ...messages[messages.length - 1], retry: undefined }
    view.renderMessages()
    expect([...messagesEl.querySelectorAll<HTMLElement>('.message-row .message-body')].pop()!.textContent?.trim()).toBe('正在回复中')
  })

  it("names the backup model on a reply it wrote, and redraws when that changes", () => {
    const { messagesEl, messages, view, deps } = createLongChatView(2)
    deps.getStore().settings.language = 'zh-CN'
    Object.assign(deps.getStore().rolesById['role-1'], { modelSource: 'external', externalModelId: 'model-1' })
    const label = () => messagesEl.querySelector<HTMLElement>('.message-row.assistant .message-fallback')
    view.renderMessages()
    expect(label()).toBeNull()

    messages[1] = { ...messages[1], answeredByFallback: 'gemini-flash-lite-latest' }
    view.renderMessages()
    expect(label()?.textContent).toBe('备用 gemini-flash-lite-latest')
    expect(label()?.title).toBe('主模型这次没能回答，由备用模型 gemini-flash-lite-latest 回答')

    // Why, when it is known.
    messages[1] = { ...messages[1], fallbackReason: 'HTTP 503：This model is currently experiencing high demand.' }
    view.renderMessages()
    expect(label()?.title).toBe('主模型这次没能回答（HTTP 503：This model is currently experiencing high demand.），由备用模型 gemini-flash-lite-latest 回答')

    deps.getStore().settings.language = 'en'
    messages[1] = { ...messages[1], answeredByFallback: 'lite' }
    view.renderMessages()
    expect(label()?.textContent).toBe('Backup lite')
  })

  it('says on a web member\'s reply that its backup API model answered because the site could not take the prompt', () => {
    const { messagesEl, messages, view, deps } = createLongChatView(2)
    deps.getStore().settings.language = 'zh-CN'
    messages[1] = { ...messages[1], answeredByFallback: 'DeepSeek API' }
    view.renderMessages()
    const label = messagesEl.querySelector<HTMLElement>('.message-row.assistant .message-fallback')
    expect(label?.textContent).toBe('备用 DeepSeek API')
    expect(label?.title).toBe('网页这次接不了提问，由备用 API 模型 DeepSeek API 代答')
  })

  it('says on a web reply that it was taken while its site still said it was writing', () => {
    const { messagesEl, messages, view, deps } = createLongChatView(2)
    deps.getStore().settings.language = 'zh-CN'
    const label = () => messagesEl.querySelector<HTMLElement>('.message-row.assistant .message-stalled')
    view.renderMessages()
    expect(label()).toBeNull()

    messages[1] = { ...messages[1], stalledWhileGenerating: true }
    view.renderMessages()
    expect(label()?.textContent).toBe('按现有内容收尾')
    expect(label()?.title).toContain('3 分钟没有新内容')

    const english = createLongChatView(2)
    english.deps.getStore().settings.language = 'en'
    english.messages[1] = { ...english.messages[1], stalledWhileGenerating: true }
    english.view.renderMessages()
    expect(english.messagesEl.querySelector<HTMLElement>('.message-row.assistant .message-stalled')?.textContent).toBe('Taken as it stood')
  })

  it('offers the three ways to start a group when none is open', () => {
    const { messagesEl, deps } = createLongChatView(0)
    const startNewChat = vi.fn()
    const view = createMessagesView({ ...deps, getCurrentChat: () => undefined, getCurrentMessages: () => [], startNewChat, emptyCard: (title, body) => {
      const card = document.createElement('div')
      card.textContent = `${title}|${body}`
      return card
    } })
    view.renderMessages()
    const card = messagesEl.querySelector('.no-chat-card')!
    expect(card.textContent).toContain('选一个群聊，或者新建一个')
    const buttons = [...card.querySelectorAll<HTMLButtonElement>('.no-chat-actions button')]
    expect(buttons.map(button => [button.textContent, button.classList.contains('btn-primary')])).toEqual([['按任务组队', true], ['从模板创建', false], ['空白群聊', false]])
    buttons[2].click()
    expect(startNewChat).toHaveBeenCalledWith('blank')
    view.renderMessages()
    expect(messagesEl.querySelector('.no-chat-card')).toBe(card)
  })

  it('walks someone with no group yet through signing in, checking the sites and making a first group', () => {
    const { messagesEl, deps } = createLongChatView(0)
    deps.getStore().chatOrder = []
    const startNewChat = vi.fn()
    const openSiteLogin = vi.fn()
    const startSiteCheck = vi.fn()
    const view = createMessagesView({ ...deps, getCurrentChat: () => undefined, getCurrentMessages: () => [], startNewChat, openSiteLogin, startSiteCheck })
    view.renderMessages()

    const guide = messagesEl.querySelector<HTMLElement>('.onboarding-guide')!
    expect(guide).toBeTruthy()
    const steps = [...guide.querySelectorAll<HTMLElement>('.onboarding-step')]
    expect(steps.map(step => step.querySelector('.onboarding-step-title')?.textContent)).toEqual(['登录要用的 AI 网站', '检查能不能用（可选）', '建第一个群'])

    // One button per site that opens inside OpenTeam; each opens that site to sign in.
    const siteButtons = [...steps[0].querySelectorAll<HTMLButtonElement>('button')]
    expect(siteButtons.map(button => button.textContent)).toEqual(['Gemini', 'ChatGPT', 'Claude', 'DeepSeek', 'Grok', 'Qwen', 'Kimi'])
    siteButtons[3].click()
    expect(openSiteLogin).toHaveBeenCalledWith('deepseek')

    steps[1].querySelector<HTMLButtonElement>('button')!.click()
    expect(startSiteCheck).toHaveBeenCalled()

    const startButtons = [...steps[2].querySelectorAll<HTMLButtonElement>('button')]
    expect(startButtons.map(button => [button.textContent, button.classList.contains('btn-primary')])).toEqual([['按任务组队', true], ['从模板创建', false], ['空白群聊', false]])
    startButtons[0].click()
    expect(startNewChat).toHaveBeenCalledWith('team')
    expect(guide.textContent).toContain('@所有人')

    // Once there is a group, the ordinary card comes back.
    deps.getStore().chatOrder = ['chat-1']
    view.renderMessages()
    expect(messagesEl.querySelector('.onboarding-guide')).toBeNull()
    expect(messagesEl.querySelector('.no-chat-card')).toBeTruthy()
  })

  it('shows attached text files as chips that open the file, which can be downloaded from there', () => {
    const { messagesEl, messages, view } = createLongChatView(1)
    messages[0] = { ...messages[0], attachments: [{ id: 'f1', type: 'file', status: 'ready', fileName: 'notes.md', mimeType: 'text/markdown', size: 2048, text: '# 目标' }] }
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:notes'), revokeObjectURL: vi.fn() }))
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)

    view.renderMessages()
    const chip = messagesEl.querySelector<HTMLButtonElement>('.message-file-chip')
    expect(chip?.textContent).toBe('MDnotes.md2.0 KB')
    expect(chip?.title).toBe('查看 notes.md')
    chip?.click()

    const preview = document.querySelector('.file-preview-modal')
    expect(preview?.querySelector('#file-preview-title')?.textContent).toBe('notes.md')
    expect(preview?.querySelector('.file-preview-body h1')?.textContent).toBe('目标')
    expect(click).not.toHaveBeenCalled()
    preview?.querySelector<HTMLButtonElement>('.file-preview-actions .btn')?.click()
    expect(click).toHaveBeenCalled()
    preview?.remove()
  })

  it('offers to compare replies once two people have answered a question', () => {
    const { messagesEl, messages, view, deps } = createLongChatView(0)
    const openReplyComparison = vi.fn()
    deps.openReplyComparison = openReplyComparison
    const question = { ...makeLongChatMessage(0, '@all 能上线吗'), type: 'user' as const, roleId: undefined, roleName: undefined }
    const answer = (index: number, roleId: string) => ({ ...makeLongChatMessage(index, `回答 ${index}`), type: 'assistant' as const, roleId, sourceMessageId: question.id, createdAt: question.createdAt + index * 1000 })
    messages.push(question, answer(1, 'role-1'))

    view.renderMessages()
    expect(messagesEl.querySelector('.message-compare-btn')).toBeNull()

    messages.push(answer(2, 'role-2'))
    view.renderMessages()
    const button = messagesEl.querySelector<HTMLButtonElement>(`[data-message-id="${question.id}"] .message-compare-btn`)
    expect(button?.textContent).toBe('对比 2 个回复')
    expect(button?.querySelector('svg')).not.toBeNull()
    button?.click()
    expect(openReplyComparison).toHaveBeenCalledWith(question.id)
  })

  it('folds a long reply to its key points and opens it on click', () => {
    const { messagesEl, messages, view } = createLongChatView(0)
    const long = '详细说明。'.repeat(80)
    messages.push(
      { ...makeLongChatMessage(1, `**要点**\n- 选方案 A\n- 成本更低\n\n${long}`), id: 'long' },
      { ...makeLongChatMessage(3, '**要点**\n- 很短\n\n就这样。'), id: 'short' },
      { ...makeLongChatMessage(5, long), id: 'plain' },
      { ...makeLongChatMessage(7, `**要点**\nGo 编译为单文件。\nPython 开发更快。\n\n${long}`), id: 'lines' },
      { ...makeLongChatMessage(9, `**要点**\n\nGo 编译为单文件。\nPython 开发更快。\n\n${long}`), id: 'heading-and-lines' },
    )

    view.renderMessages()
    const body = messagesEl.querySelector<HTMLElement>('[data-message-id="long"] .message-body')
    const toggle = messagesEl.querySelector<HTMLButtonElement>('[data-message-id="long"] .key-points-toggle')
    expect(body?.classList.contains('folded')).toBe(true)
    expect(body?.querySelector('.key-points-list')?.textContent).toContain('选方案 A')
    expect(toggle?.textContent).toBe('展开全文')
    // The whole reply is still there, so copying and highlights see all of it.
    expect(body?.textContent).toContain('详细说明。')

    toggle?.click()
    expect(body?.classList.contains('folded')).toBe(false)
    expect(toggle?.textContent).toBe('收起')
    expect(toggle?.getAttribute('aria-expanded')).toBe('true')

    // Short replies keep their key points box without folding; replies without key points are as before.
    expect(messagesEl.querySelector('[data-message-id="short"] .message-body.has-key-points')).not.toBeNull()
    expect(messagesEl.querySelector('[data-message-id="short"] .key-points-toggle')).toBeNull()
    expect(messagesEl.querySelector('[data-message-id="plain"] .message-body.has-key-points')).toBeNull()
    // Key points written as lines, with or without a blank line after the heading, fold the same way.
    expect(messagesEl.querySelector('[data-message-id="lines"] .key-points-block')?.textContent).toContain('Python 开发更快。')
    expect(messagesEl.querySelector('[data-message-id="lines"] .message-body.folded')).not.toBeNull()
    expect(messagesEl.querySelector('[data-message-id="heading-and-lines"] .key-points-list')?.textContent).toContain('Go 编译为单文件。')
    expect(messagesEl.querySelector('[data-message-id="heading-and-lines"] .message-body.folded')).not.toBeNull()
  })

  it('finds key points after a short opening line, and key points written as short paragraphs', () => {
    const { messagesEl, messages, view } = createLongChatView(0)
    const long = '详细说明。'.repeat(80)
    messages.push(
      // Gemini says who it is first.
      { ...makeLongChatMessage(1, `我是「实测Gemini」。\n\n**要点**\n\n- 选方案 A\n- 成本更低\n\n${long}`), id: 'intro' },
      // Grok replies read before its line breaks were read correctly: one paragraph per point.
      { ...makeLongChatMessage(3, `**要点**\n\n海水咸味来自溶解的矿物质。\n\n河流长期冲刷岩石带入盐分。\n\n蒸发使盐分不断浓缩积累。\n\n${long}\n\n完毕`), id: 'paragraphs' },
      // Not key points: the heading is followed by ordinary text, or comes after a long opening.
      { ...makeLongChatMessage(5, `**要点**\n\n${long}`), id: 'heading-then-text' },
      { ...makeLongChatMessage(7, `${long}\n\n**要点**\n\n- 选方案 A\n\n${long}`), id: 'late' },
    )

    view.renderMessages()
    const body = (id: string) => messagesEl.querySelector<HTMLElement>(`[data-message-id="${id}"] .message-body`)!

    expect(body('intro').classList.contains('folded')).toBe(true)
    expect(body('intro').querySelector('.key-points-heading')?.textContent).toBe('要点')
    expect(body('intro').querySelector('.key-points-list')?.textContent).toContain('选方案 A')
    // The opening line is not part of the key points; folded, it is hidden with the rest.
    expect(body('intro').firstElementChild?.className).toBe('')

    expect(body('paragraphs').classList.contains('folded')).toBe(true)
    expect([...body('paragraphs').querySelectorAll('.key-points-list')].map(element => element.textContent)).toEqual(['海水咸味来自溶解的矿物质。', '河流长期冲刷岩石带入盐分。', '蒸发使盐分不断浓缩积累。'])

    expect(body('heading-then-text').classList.contains('has-key-points')).toBe(false)
    expect(body('late').classList.contains('has-key-points')).toBe(false)
  })

  it('shows a round summary as a card, its request as a notice, and offers to summarize other rounds', () => {
    const { messagesEl, messages, view, deps } = createLongChatView(0)
    const runCommand = vi.fn(async () => undefined)
    deps.runCommand = runCommand
    const question = (id: string, seq: number) => ({ ...makeLongChatMessage(seq, '@all 选哪个'), id, type: 'user' as const, roleId: undefined, roleName: undefined, targetRoleIds: ['role-1', 'role-2'] })
    const answer = (questionId: string, seq: number, roleId: string) => ({ ...makeLongChatMessage(seq, `回答 ${seq}`), id: `a-${seq}`, roleId, sourceMessageId: questionId })
    messages.push(
      question('q1', 0), answer('q1', 1, 'role-1'), answer('q1', 3, 'role-2'),
      { ...question('s1', 4), content: '汇总本轮回复', targetRoleIds: ['role-1'], roundSummaryOf: 'q1' },
      { ...answer('s1', 5, 'role-1'), content: '**共识**\n- 选 A' },
      question('q2', 6), answer('q2', 7, 'role-1'), answer('q2', 9, 'role-2'),
    )

    view.renderMessages()
    expect(messagesEl.querySelector('[data-message-id="s1"]')?.textContent).toBe('已请「工程师」汇总本轮回复')
    const summary = messagesEl.querySelector('[data-message-id="a-5"]')
    expect(summary?.classList.contains('round-summary')).toBe(true)
    expect(summary?.querySelector('.round-summary-label')?.textContent).toBe('本轮汇总')

    // The summarized round has no button; the other one does.
    expect(messagesEl.querySelector('[data-message-id="q1"] .message-summary-btn')).toBeNull()
    const button = messagesEl.querySelector<HTMLButtonElement>('[data-message-id="q2"] .message-summary-btn')
    expect(button?.textContent).toBe('汇总本轮')
    expect(button?.querySelector('svg')).not.toBeNull()
    button?.click()
    expect(runCommand).toHaveBeenCalledWith('GROUP_ROUND_SUMMARY_REQUEST', { chatId: 'chat-1', messageId: 'q2' })
    expect(button?.disabled).toBe(true)
  })

  it('notes a review round (互相审), and leaves the reviewed question without a summary button', () => {
    const { messagesEl, messages, view } = createLongChatView(0)
    const question = (id: string, seq: number) => ({ ...makeLongChatMessage(seq, '@all 选哪个'), id, type: 'user' as const, roleId: undefined, roleName: undefined, targetRoleIds: ['role-1', 'role-2'] })
    const answer = (questionId: string, seq: number, roleId: string) => ({ ...makeLongChatMessage(seq, `回答 ${seq}`), id: `a-${seq}`, roleId, sourceMessageId: questionId })
    messages.push(
      question('q1', 0), answer('q1', 1, 'role-1'), answer('q1', 2, 'role-2'),
      { ...question('r1', 3), content: '互相审阅上一轮的回答', crossReviewOf: 'q1' },
      answer('r1', 4, 'role-1'), answer('r1', 5, 'role-2'),
    )

    view.renderMessages()
    const note = messagesEl.querySelector('[data-message-id="r1"]')
    expect(note?.classList.contains('cross-review-request')).toBe(true)
    expect(note?.textContent).toMatch(/^已请(「[^」]+」)+互相审阅回答$/)
    expect(messagesEl.querySelector('[data-message-id="q1"] .message-summary-btn')).toBeNull()
  })

  it('marks a message a scheduled task sent, also once the mark arrives after it is drawn', () => {
    const { messagesEl, messages, view } = createLongChatView(0)
    const sent = { ...makeLongChatMessage(0, '@所有人 总结今天的新闻'), id: 'sched-msg', type: 'user' as const, roleId: undefined, roleName: undefined }
    messages.push(sent)
    view.renderMessages()
    expect(messagesEl.querySelector('[data-message-id="sched-msg"] .discussion-message-label')).toBeNull()
    messages[messages.length - 1] = { ...sent, scheduledTaskId: 'sched-1' }
    view.renderMessages()
    expect(messagesEl.querySelector('[data-message-id="sched-msg"] .discussion-message-label')?.textContent).toBe('定时任务发出')
  })

  it('announces discussion turns and shows the discussion bar with its controls', () => {
    const { messagesEl, messages, view, deps } = createLongChatView(0)
    const runCommand = vi.fn(async () => undefined)
    deps.runCommand = runCommand
    const chat = deps.getCurrentChat()!
    const topic = { ...makeLongChatMessage(0, '要不要重写？'), id: 'topic', type: 'user' as const, roleId: undefined, roleName: undefined, targetRoleIds: ['role-1', 'role-2'], discussionTopic: true }
    messages.push(
      topic,
      { ...makeLongChatMessage(1, '第 1/4 轮 · 请「工程师」发言'), id: 't1', type: 'user', roleId: undefined, roleName: undefined, targetRoleIds: ['role-1'], discussionTurnOf: 'topic', discussionTurn: 1 },
      { ...makeLongChatMessage(3, '应该重写'), id: 'r1', sourceMessageId: 't1' },
    )
    chat.discussion = { id: 'd1', topicMessageId: 'topic', roleIds: ['role-1', 'role-2'], maxTurns: 4, turn: 2, status: 'running', currentRoleId: 'role-1', currentMessageId: 't2', failedTurns: 0, startedAt: 0, updatedAt: 0 }

    view.renderMessages()
    expect(messagesEl.querySelector('[data-message-id="topic"] .discussion-message-label')?.textContent).toBe('轮流讨论')
    expect(messagesEl.querySelector('[data-message-id="t1"]')?.textContent).toBe('第 1/4 轮 · 请「工程师」发言')
    const bar = messagesEl.querySelector('.discussion-bar.running')
    expect(bar?.textContent).toContain('轮流讨论中 · 第 2/4 轮')
    expect(bar?.textContent).toContain('「工程师」正在发言')
    ;[...bar!.querySelectorAll('button')].find(button => button.textContent === '停止讨论')?.click()
    expect(runCommand).toHaveBeenCalledWith('GROUP_DISCUSSION_STOP', { chatId: 'chat-1' })

    chat.discussion = { ...chat.discussion, status: 'done', currentMessageId: undefined }
    view.renderMessages()
    const finished = messagesEl.querySelector('.discussion-bar:not(.running)')
    expect(finished?.textContent).toContain('讨论结束 · 共 2 轮')
    const buttons = [...finished!.querySelectorAll('button')]
    buttons.find(button => button.textContent === '再讨论一轮')?.click()
    buttons.find(button => button.textContent === '汇总讨论')?.click()
    expect(runCommand).toHaveBeenCalledWith('GROUP_DISCUSSION_CONTINUE', { chatId: 'chat-1' })
    expect(runCommand).toHaveBeenCalledWith('GROUP_ROUND_SUMMARY_REQUEST', { chatId: 'chat-1', messageId: 'topic' })

    // Once the user moves on, the finished discussion's bar goes away.
    messages.push({ ...makeLongChatMessage(4, '下一个话题'), id: 'next', type: 'user', roleId: undefined, roleName: undefined })
    view.renderMessages()
    expect(messagesEl.querySelector('.discussion-bar')).toBeNull()
  })

  it('replaces a changed older message without moving the messages after it', () => {
    const { messagesEl, messages, view } = createLongChatView(40)
    view.renderMessages()
    const observer = new MutationObserver(() => undefined)
    observer.observe(messagesEl, { childList: true })

    messages[3] = { ...messages[3], content: 'edited reply' }
    view.renderMessages()
    const records = observer.takeRecords()
    observer.disconnect()

    // One node out and its new one in: the 36 messages after it stay where they are.
    expect(records.flatMap(record => [...record.addedNodes]).map(node => (node as HTMLElement).dataset.messageId)).toEqual([messages[3].id])
    expect(records.flatMap(record => [...record.removedNodes])).toHaveLength(1)
    expect(messagesEl.querySelector(`[data-message-id="${messages[3].id}"] .message-body`)?.textContent).toContain('edited reply')
  })

  it('keeps every message node of a long chat cached between renders', () => {
    const { messagesEl, view } = createLongChatView(450)
    view.renderMessages()
    const firstRows = [...messagesEl.querySelectorAll('.message-row')]
    expect(firstRows).toHaveLength(450)

    view.renderMessages()

    // Same node objects, not just equal markup (toEqual compares DOM nodes structurally).
    expect(sameNodeCount([...messagesEl.querySelectorAll('.message-row')], firstRows)).toBe(450)
  })

  it('renders assistant markdown even when older replies do not have a content format flag', () => {
    const now = Date.now()
    const chat: GroupChat = {
      id: 'chat-1',
      name: '群聊',
      mode: 'independent',
      roleIds: ['role-1'],
      messageIds: ['msg-1'],
      nextMessageSeq: 2,
      status: 'ready',
      createdAt: now,
      updatedAt: now,
    }
    const role: GroupRole = {
      id: 'role-1',
      chatId: chat.id,
      name: '工程师',
      status: 'ready',
      contextCursor: 0,
      createdAt: now,
      updatedAt: now,
    }
    const message: GroupMessage = {
      id: 'msg-1',
      chatId: chat.id,
      seq: 1,
      type: 'assistant',
      content: '这是 **重点** 内容',
      roleId: role.id,
      roleName: role.name,
      createdAt: now,
      status: 'received',
    }
    const store: OpenTeamStore = {
      ...createDefaultStore(),
      currentChatId: chat.id,
      chatOrder: [chat.id],
      chatsById: { [chat.id]: chat },
      rolesById: { [role.id]: role },
      messagesById: { [message.id]: message },
    }
    const messagesEl = document.createElement('section')

    createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [role],
      getCurrentMessages: () => [message],
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? 'AI 成员',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply: vi.fn(async () => undefined),
      stopRoleReply: vi.fn(async () => undefined),
      runCommand: vi.fn(async () => undefined),
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    }).renderMessages()

    expect(messagesEl.querySelector('.markdown-body strong')?.textContent).toBe('重点')
  })

  it('renders pure image replies as an adaptive grid with preview, download, and failure states', async () => {
    const now = Date.now()
    const chat: GroupChat = {
      id: 'chat-1',
      name: '群聊',
      mode: 'independent',
      roleIds: ['role-1'],
      messageIds: ['msg-image'],
      nextMessageSeq: 2,
      status: 'ready',
      createdAt: now,
      updatedAt: now,
    }
    const role: GroupRole = {
      id: 'role-1',
      chatId: chat.id,
      chatSite: 'chatgpt',
      name: '视觉设计师',
      status: 'ready',
      contextCursor: 0,
      createdAt: now,
      updatedAt: now,
    }
    const message: GroupMessage = {
      id: 'msg-image',
      chatId: chat.id,
      seq: 1,
      type: 'assistant',
      content: '',
      roleId: role.id,
      roleName: role.name,
      attachments: [
        {
          id: 'attachment-ready',
          type: 'image',
          status: 'ready',
          alt: '已生成图片：产品草图',
          width: 1024,
          height: 1024,
          mimeType: 'image/png',
          size: 5,
          fileName: 'chatgpt-image-1.png',
        },
        {
          id: 'attachment-error',
          type: 'image',
          status: 'error',
          error: '图片获取失败',
        },
      ],
      createdAt: now,
      status: 'received',
    }
    const store: OpenTeamStore = {
      ...createDefaultStore(),
      currentChatId: chat.id,
      chatOrder: [chat.id],
      chatsById: { [chat.id]: chat },
      rolesById: { [role.id]: role },
      messagesById: { [message.id]: message },
    }
    const messagesEl = document.createElement('section')
    document.body.append(messagesEl)
    const open = vi.spyOn(window, 'open').mockImplementation(() => null)
    const createObjectURL = vi.fn(() => 'blob:openteam-image')
    const revokeObjectURL = vi.fn()
    const NativeURL = URL
    class MockURL extends NativeURL {
      static createObjectURL = createObjectURL
      static revokeObjectURL = revokeObjectURL
    }
    vi.stubGlobal('URL', MockURL)

    createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [role],
      getCurrentMessages: () => [message],
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: currentMessage => currentMessage.roleName ?? 'AI 成员',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply: vi.fn(async () => undefined),
      stopRoleReply: vi.fn(async () => undefined),
      loadImageAttachment: vi.fn(async () => ({
        id: 'attachment-ready',
        chatId: chat.id,
        messageId: message.id,
        blob: new Blob(['image'], { type: 'image/png' }),
        mimeType: 'image/png',
        size: 5,
        fileName: 'chatgpt-image-1.png',
        createdAt: now,
      })),
      runCommand: vi.fn(async () => undefined),
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    }).renderMessages()

    const grid = messagesEl.querySelector('.message-image-grid.image-count-2')
    expect(grid).not.toBeNull()
    await vi.waitFor(() => {
      expect(grid?.querySelector('img')?.getAttribute('src')).toBe('blob:openteam-image')
    })
    expect(grid?.querySelector('.message-image-error')?.textContent).toContain('图片获取失败')
    expect(messagesEl.querySelector('.message-body')).toBeNull()
    expect(messagesEl.querySelector('[aria-label="复制回复"]')).toBeNull()
    expect(messagesEl.querySelector('[aria-label="引用回复"]')).toBeNull()
    expect(messagesEl.querySelector('[aria-label="下载图片"]')).not.toBeNull()

    const preview = messagesEl.querySelector<HTMLButtonElement>('[aria-label="预览图片"]')
    preview?.click()
    expect(open).toHaveBeenCalledWith('blob:openteam-image', '_blank', 'noopener')
  })

  it('renders assistant html table fragments as visible markdown tables', () => {
    const now = Date.now()
    const chat: GroupChat = {
      id: 'chat-1',
      name: '群聊',
      mode: 'independent',
      roleIds: ['role-1'],
      messageIds: ['msg-1'],
      nextMessageSeq: 2,
      status: 'ready',
      createdAt: now,
      updatedAt: now,
    }
    const role: GroupRole = {
      id: 'role-1',
      chatId: chat.id,
      name: '工程师',
      status: 'ready',
      contextCursor: 0,
      createdAt: now,
      updatedAt: now,
    }
    const message: GroupMessage = {
      id: 'msg-1',
      chatId: chat.id,
      seq: 1,
      type: 'assistant',
      content: '<table><thead><tr><th>模型</th><th>结论</th></tr></thead><tbody><tr><td>Claude</td><td>可行</td></tr></tbody></table>',
      roleId: role.id,
      roleName: role.name,
      createdAt: now,
      status: 'received',
    }
    const store: OpenTeamStore = {
      ...createDefaultStore(),
      currentChatId: chat.id,
      chatOrder: [chat.id],
      chatsById: { [chat.id]: chat },
      rolesById: { [role.id]: role },
      messagesById: { [message.id]: message },
    }
    const messagesEl = document.createElement('section')

    createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [role],
      getCurrentMessages: () => [message],
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: currentMessage => currentMessage.roleName ?? 'AI 成员',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply: vi.fn(async () => undefined),
      stopRoleReply: vi.fn(async () => undefined),
      runCommand: vi.fn(async () => undefined),
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    }).renderMessages()

    const table = messagesEl.querySelector('.markdown-body table')
    expect(table).not.toBeNull()
    expect(table?.textContent).toContain('模型')
    expect(table?.textContent).toContain('Claude')
    expect(table?.textContent).toContain('可行')
  })

  it('renders assistant math html fragments as visible text instead of blank output', () => {
    const now = Date.now()
    const chat: GroupChat = {
      id: 'chat-1',
      name: '群聊',
      mode: 'independent',
      roleIds: ['role-1'],
      messageIds: ['msg-1'],
      nextMessageSeq: 2,
      status: 'ready',
      createdAt: now,
      updatedAt: now,
    }
    const role: GroupRole = {
      id: 'role-1',
      chatId: chat.id,
      name: '工程师',
      status: 'ready',
      contextCursor: 0,
      createdAt: now,
      updatedAt: now,
    }
    const message: GroupMessage = {
      id: 'msg-1',
      chatId: chat.id,
      seq: 1,
      type: 'assistant',
      content: '<math><mi>E</mi><mo>=</mo><mi>m</mi><msup><mi>c</mi><mn>2</mn></msup></math>',
      roleId: role.id,
      roleName: role.name,
      createdAt: now,
      status: 'received',
    }
    const store: OpenTeamStore = {
      ...createDefaultStore(),
      currentChatId: chat.id,
      chatOrder: [chat.id],
      chatsById: { [chat.id]: chat },
      rolesById: { [role.id]: role },
      messagesById: { [message.id]: message },
    }
    const messagesEl = document.createElement('section')

    createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [role],
      getCurrentMessages: () => [message],
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: currentMessage => currentMessage.roleName ?? 'AI 成员',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply: vi.fn(async () => undefined),
      stopRoleReply: vi.fn(async () => undefined),
      runCommand: vi.fn(async () => undefined),
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    }).renderMessages()

    expect(messagesEl.querySelector('.markdown-body')?.textContent?.replace(/\s+/g, '')).toContain('E=mc2')
  })

  it('renders a direct iframe jump icon beside assistant site badges', () => {
    const now = Date.now()
    const chat: GroupChat = {
      id: 'chat-1',
      name: '群聊',
      mode: 'independent',
      roleIds: ['role-1'],
      messageIds: ['msg-1'],
      nextMessageSeq: 2,
      status: 'ready',
      createdAt: now,
      updatedAt: now,
    }
    const role: GroupRole = {
      id: 'role-1',
      chatId: chat.id,
      name: '工程师',
      chatSite: 'deepseek',
      status: 'ready',
      contextCursor: 0,
      createdAt: now,
      updatedAt: now,
    }
    const message: GroupMessage = {
      id: 'msg-1',
      chatId: chat.id,
      seq: 1,
      type: 'assistant',
      content: '可以这样做',
      roleId: role.id,
      roleName: role.name,
      createdAt: now,
      status: 'received',
    }
    const store: OpenTeamStore = {
      ...createDefaultStore(),
      currentChatId: chat.id,
      chatOrder: [chat.id],
      chatsById: { [chat.id]: chat },
      rolesById: { [role.id]: role },
      messagesById: { [message.id]: message },
    }
    const messagesEl = document.createElement('section')
    const focusRoleFrame = vi.fn()
    const insertMention = vi.fn()

    createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [role],
      getCurrentMessages: () => [message],
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? 'AI 成员',
      focusRoleFrame,
      insertMention,
      setReference: vi.fn(),
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply: vi.fn(async () => undefined),
      stopRoleReply: vi.fn(async () => undefined),
      runCommand: vi.fn(async () => undefined),
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    }).renderMessages()

    const jump = messagesEl.querySelector<HTMLButtonElement>('.message-name .message-site-jump-btn')
    expect(messagesEl.querySelector('.role-site-badge')?.textContent).toBe('DeepSeek')
    expect(jump?.getAttribute('aria-label')).toBe('跳转到原始窗口')

    jump?.click()

    expect(focusRoleFrame).toHaveBeenCalledWith(chat.id, role.id)
    expect(insertMention).not.toHaveBeenCalled()
  })

  it('shows configured external model names in assistant badges and user mentions', () => {
    const now = Date.now()
    const chat: GroupChat = {
      id: 'chat-1',
      name: '群聊',
      mode: 'independent',
      roleIds: ['role-1'],
      messageIds: ['msg-user', 'msg-assistant'],
      nextMessageSeq: 3,
      status: 'ready',
      createdAt: now,
      updatedAt: now,
    }
    const role: GroupRole = {
      id: 'role-1',
      chatId: chat.id,
      name: '弗兰克尔',
      modelSource: 'external',
      externalModelId: 'model-1',
      status: 'ready',
      contextCursor: 0,
      createdAt: now,
      updatedAt: now,
    }
    const userMessage: GroupMessage = {
      id: 'msg-user',
      chatId: chat.id,
      seq: 1,
      type: 'user',
      content: '你能做什么',
      targetRoleIds: [role.id],
      mentionedRoleIds: [role.id],
      createdAt: now,
      status: 'received',
    }
    const assistantMessage: GroupMessage = {
      id: 'msg-assistant',
      chatId: chat.id,
      seq: 2,
      type: 'assistant',
      content: '你好',
      roleId: role.id,
      roleName: role.name,
      createdAt: now,
      status: 'received',
    }
    const store: OpenTeamStore = {
      ...createDefaultStore(),
      currentChatId: chat.id,
      chatOrder: [chat.id],
      chatsById: { [chat.id]: chat },
      rolesById: { [role.id]: role },
      messagesById: { [userMessage.id]: userMessage, [assistantMessage.id]: assistantMessage },
    }
    store.settings.externalModelOrder = ['model-1']
    store.settings.externalModelsById = {
      'model-1': {
        id: 'model-1',
        name: 'OpenRouter Claude',
        format: 'openai',
        baseUrl: 'https://api.example.test/v1',
        apiKey: 'sk-test',
        modelName: 'anthropic/claude-sonnet',
        createdAt: now,
        updatedAt: now,
      },
    }
    const messagesEl = document.createElement('section')

    createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [role],
      getCurrentMessages: () => [userMessage, assistantMessage],
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? 'AI 成员',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply: vi.fn(async () => undefined),
      stopRoleReply: vi.fn(async () => undefined),
      runCommand: vi.fn(async () => undefined),
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    }).renderMessages()

    expect(messagesEl.querySelector('.message-mention')?.textContent).toBe('@弗兰克尔（OpenRouter Claude）')
    expect(messagesEl.querySelector('.role-site-badge')?.textContent).toBe('OpenRouter Claude')
  })

  it('shows all-members mentions on user messages', () => {
    const now = Date.now()
    const chat: GroupChat = {
      id: 'chat-1',
      name: '群聊',
      mode: 'independent',
      roleIds: ['role-1'],
      messageIds: ['msg-user'],
      nextMessageSeq: 2,
      status: 'ready',
      createdAt: now,
      updatedAt: now,
    }
    const role: GroupRole = {
      id: 'role-1',
      chatId: chat.id,
      name: '工程师',
      chatSite: 'deepseek',
      status: 'ready',
      contextCursor: 0,
      createdAt: now,
      updatedAt: now,
    }
    const userMessage: GroupMessage = {
      id: 'msg-user',
      chatId: chat.id,
      seq: 1,
      type: 'user',
      content: '一起看一下',
      targetRoleIds: [role.id],
      mentionsAll: true,
      createdAt: now,
      status: 'received',
    }
    const store: OpenTeamStore = {
      ...createDefaultStore(),
      currentChatId: chat.id,
      chatOrder: [chat.id],
      chatsById: { [chat.id]: chat },
      rolesById: { [role.id]: role },
      messagesById: { [userMessage.id]: userMessage },
    }
    const renderInto = (messagesEl: HTMLElement) => createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [role],
      getCurrentMessages: () => [userMessage],
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? 'AI 成员',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply: vi.fn(async () => undefined),
      stopRoleReply: vi.fn(async () => undefined),
      runCommand: vi.fn(async () => undefined),
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    }).renderMessages()
    // Written as the user would type it in each language.
    store.settings = { ...store.settings, language: 'zh-CN' }
    const chinese = document.createElement('section')
    renderInto(chinese)
    expect(chinese.querySelector('.message-mention')?.textContent).toBe('@所有人')
    expect(chinese.querySelector('.message-body')?.textContent).toContain('一起看一下')

    store.settings = { ...store.settings, language: 'en' }
    const english = document.createElement('section')
    renderInto(english)
    expect(english.querySelector('.message-mention')?.textContent).toBe('@all')
  })

  it('redraws the @all chip when the language changes', () => {
    const now = Date.now()
    const chat: GroupChat = { id: 'chat-all', name: 'Team', mode: 'independent', roleIds: [], messageIds: ['msg-all'], nextMessageSeq: 2, status: 'ready', createdAt: now, updatedAt: now }
    const message: GroupMessage = { id: 'msg-all', chatId: chat.id, seq: 1, type: 'user', content: 'hi', targetRoleIds: [], mentionsAll: true, createdAt: now, status: 'received' }
    const store: OpenTeamStore = { ...createDefaultStore(), currentChatId: chat.id, chatOrder: [chat.id], chatsById: { [chat.id]: chat }, messagesById: { [message.id]: message } }
    store.settings = { ...store.settings, language: 'zh-CN' }
    const messagesEl = document.createElement('section')
    const view = createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [],
      getCurrentMessages: () => [message],
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: () => 'AI',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply: vi.fn(async () => undefined),
      stopRoleReply: vi.fn(async () => undefined),
      runCommand: vi.fn(async () => undefined),
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    })
    view.renderMessages()
    expect(messagesEl.querySelector('.message-mention')?.textContent).toBe('@所有人')

    store.settings = { ...store.settings, language: 'en' }
    view.renderMessages()
    expect(messagesEl.querySelector('.message-mention')?.textContent).toBe('@all')
  })

  it('uses API-specific actions for completed external model replies', () => {
    const now = Date.now()
    const chat: GroupChat = {
      id: 'chat-1',
      name: '群聊',
      mode: 'independent',
      roleIds: ['role-1'],
      messageIds: ['msg-assistant'],
      nextMessageSeq: 2,
      status: 'ready',
      createdAt: now,
      updatedAt: now,
    }
    const role: GroupRole = {
      id: 'role-1',
      chatId: chat.id,
      name: '弗兰克尔',
      modelSource: 'external',
      externalModelId: 'model-1',
      status: 'ready',
      contextCursor: 0,
      createdAt: now,
      updatedAt: now,
    }
    const message: GroupMessage = {
      id: 'msg-assistant',
      chatId: chat.id,
      seq: 1,
      type: 'assistant',
      content: 'API 回复',
      roleId: role.id,
      roleName: role.name,
      createdAt: now,
      status: 'received',
    }
    const store: OpenTeamStore = {
      ...createDefaultStore(),
      currentChatId: chat.id,
      chatOrder: [chat.id],
      chatsById: { [chat.id]: chat },
      rolesById: { [role.id]: role },
      messagesById: { [message.id]: message },
    }
    const messagesEl = document.createElement('section')
    const retryRoleReply = vi.fn(async () => undefined)

    createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [role],
      getCurrentMessages: () => [message],
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? 'AI 成员',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply,
      stopRoleReply: vi.fn(async () => undefined),
      runCommand: vi.fn(async () => undefined),
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    }).renderMessages()

    expect(messagesEl.querySelector('[aria-label="跳转到原始窗口"]')).toBeNull()
    expect(messagesEl.querySelector('[aria-label="重新同步完整回复"]')).toBeNull()
    const retryButton = messagesEl.querySelector<HTMLButtonElement>('[aria-label="重新回复"]')
    expect(retryButton).not.toBeNull()
    retryButton?.click()
    expect(retryRoleReply).toHaveBeenCalledWith(role, message.id)
  })

  it('renders retry controls for failed site assistant replies', () => {
    const now = Date.now()
    const chat: GroupChat = {
      id: 'chat-1',
      name: '群聊',
      mode: 'independent',
      roleIds: ['role-1'],
      messageIds: ['msg-assistant'],
      nextMessageSeq: 2,
      status: 'error',
      createdAt: now,
      updatedAt: now,
    }
    const role: GroupRole = {
      id: 'role-1',
      chatId: chat.id,
      name: '工程师',
      status: 'error',
      chatSite: 'gemini',
      contextCursor: 0,
      createdAt: now,
      updatedAt: now,
    }
    const message: GroupMessage = {
      id: 'msg-assistant',
      chatId: chat.id,
      seq: 1,
      type: 'assistant',
      content: '回复超时了。\n\n可以点击下方的重新回复按钮再试一次。',
      contentFormat: 'markdown',
      roleId: role.id,
      roleName: role.name,
      createdAt: now,
      status: 'error',
    }
    const store: OpenTeamStore = {
      ...createDefaultStore(),
      currentChatId: chat.id,
      chatOrder: [chat.id],
      chatsById: { [chat.id]: chat },
      rolesById: { [role.id]: role },
      messagesById: { [message.id]: message },
    }
    const messagesEl = document.createElement('section')
    const retryRoleReply = vi.fn(async () => undefined)

    createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [role],
      getCurrentMessages: () => [message],
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? 'AI 成员',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply,
      stopRoleReply: vi.fn(async () => undefined),
      runCommand: vi.fn(async () => undefined),
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    }).renderMessages()

    const retryButton = messagesEl.querySelector<HTMLButtonElement>('.message-tools [aria-label="重新回复"]')
    expect(retryButton).not.toBeNull()
    expect(messagesEl.querySelector('.message-tools [aria-label="重新同步完整回复"]')).toBeNull()
    retryButton?.click()
    expect(retryRoleReply).toHaveBeenCalledWith(role, message.id)
  })

  it('lists the web pages an API member read under its reply, as links that open in a new tab', () => {
    const now = Date.now()
    const chat: GroupChat = {
      id: 'chat-1',
      name: '群聊',
      mode: 'independent',
      roleIds: ['role-1'],
      messageIds: ['msg-assistant'],
      nextMessageSeq: 2,
      status: 'error',
      createdAt: now,
      updatedAt: now,
    }
    const role: GroupRole = {
      id: 'role-1',
      chatId: chat.id,
      name: '工程师',
      status: 'error',
      chatSite: 'gemini',
      contextCursor: 0,
      createdAt: now,
      updatedAt: now,
    }
    const message: GroupMessage = {
      id: 'msg-assistant',
      chatId: chat.id,
      seq: 1,
      type: 'assistant',
      content: '根据 IEA 的报告，需求还在涨。',
      readPages: [{ url: 'https://www.iea.org/report', title: 'Electricity 2026' }, { url: 'https://example.com/a', title: 'example.com' }],
      searches: [{ query: 'IEA 2026 电力需求', results: 5 }, { query: 'data center power', results: 0 }],
      contentFormat: 'markdown',
      roleId: role.id,
      roleName: role.name,
      createdAt: now,
      status: 'received',
    }
    const store: OpenTeamStore = {
      ...createDefaultStore(),
      currentChatId: chat.id,
      chatOrder: [chat.id],
      chatsById: { [chat.id]: chat },
      rolesById: { [role.id]: role },
      messagesById: { [message.id]: message },
    }
    store.settings.language = 'zh-CN'
    const messagesEl = document.createElement('section')
    const retryRoleReply = vi.fn(async () => undefined)

    createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [role],
      getCurrentMessages: () => [message],
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? 'AI 成员',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply,
      stopRoleReply: vi.fn(async () => undefined),
      runCommand: vi.fn(async () => undefined),
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    }).renderMessages()

    const list = messagesEl.querySelector('.message-read-pages')!
    expect(list.querySelector('.message-read-pages-label')?.textContent).toBe('读了 2 个网页：')
    const links = [...list.querySelectorAll('a')]
    expect(links.map(link => [link.textContent, link.getAttribute('href'), link.target, link.rel])).toEqual([
      ['Electricity 2026', 'https://www.iea.org/report', '_blank', 'noopener noreferrer'],
      ['example.com', 'https://example.com/a', '_blank', 'noopener noreferrer'],
    ])
    expect(links[0].title).toBe('https://www.iea.org/report')
    // 联网搜索: what it searched for, before the pages it read.
    const searches = messagesEl.querySelector('.message-searches')!
    expect(searches.textContent).toBe('搜索了：「IEA 2026 电力需求」、「data center power」（没有结果）')
    expect(searches.nextElementSibling).toBe(list)
    void retryRoleReply
  })

  it('keeps a finished reply in the group\'s library from its tools', () => {
    const now = Date.now()
    const chat: GroupChat = {
      id: 'chat-1',
      name: '群聊',
      mode: 'independent',
      roleIds: ['role-1'],
      messageIds: ['msg-assistant'],
      nextMessageSeq: 2,
      status: 'error',
      createdAt: now,
      updatedAt: now,
    }
    const role: GroupRole = {
      id: 'role-1',
      chatId: chat.id,
      name: '工程师',
      status: 'error',
      chatSite: 'gemini',
      contextCursor: 0,
      createdAt: now,
      updatedAt: now,
    }
    const message: GroupMessage = {
      id: 'msg-assistant',
      chatId: chat.id,
      seq: 1,
      type: 'assistant',
      content: '根据 IEA 的报告，需求还在涨。',
      readPages: [{ url: 'https://www.iea.org/report', title: 'Electricity 2026' }, { url: 'https://example.com/a', title: 'example.com' }],
      contentFormat: 'markdown',
      roleId: role.id,
      roleName: role.name,
      createdAt: now,
      status: 'received',
    }
    const store: OpenTeamStore = {
      ...createDefaultStore(),
      currentChatId: chat.id,
      chatOrder: [chat.id],
      chatsById: { [chat.id]: chat },
      rolesById: { [role.id]: role },
      messagesById: { [message.id]: message },
    }
    store.settings.language = 'zh-CN'
    const messagesEl = document.createElement('section')
    const retryRoleReply = vi.fn(async () => undefined)
    const saveToLibrary = vi.fn()

    createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [role],
      getCurrentMessages: () => [message],
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? 'AI 成员',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply,
      saveToLibrary,
      stopRoleReply: vi.fn(async () => undefined),
      runCommand: vi.fn(async () => undefined),
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    }).renderMessages()

    const button = messagesEl.querySelector<HTMLButtonElement>('.message-tools [aria-label="存入资料库"]')!
    button.click()
    expect(saveToLibrary).toHaveBeenCalledWith(message, button)
    void retryRoleReply
  })

  it('offers Keep using today under a reply refused at the spending cap, lifting the cap and asking again in one click', async () => {
    const now = Date.now()
    const chat: GroupChat = {
      id: 'chat-1',
      name: '群聊',
      mode: 'independent',
      roleIds: ['role-1'],
      messageIds: ['msg-assistant'],
      nextMessageSeq: 2,
      status: 'error',
      createdAt: now,
      updatedAt: now,
    }
    const role: GroupRole = {
      id: 'role-1',
      chatId: chat.id,
      name: '工程师',
      status: 'error',
      modelSource: 'external',
      externalModelId: 'ds',
      contextCursor: 0,
      createdAt: now,
      updatedAt: now,
    }
    const message: GroupMessage = {
      id: 'msg-assistant',
      chatId: chat.id,
      seq: 1,
      type: 'assistant',
      content: '「DeepSeek」今天的估算花费 ¥5.20 已到每日上限 ¥5.00，明天 0 点前不再调用。点「今天继续用」可以放开今天的上限。',
      spendCapModelId: 'ds',
      contentFormat: 'markdown',
      roleId: role.id,
      roleName: role.name,
      createdAt: now,
      status: 'error',
    }
    const store: OpenTeamStore = {
      ...createDefaultStore(),
      currentChatId: chat.id,
      chatOrder: [chat.id],
      chatsById: { [chat.id]: chat },
      rolesById: { [role.id]: role },
      messagesById: { [message.id]: message },
    }
    store.settings.language = 'zh-CN'
    store.settings.externalModelsById = { ds: { id: 'ds', name: 'DeepSeek', format: 'openai', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'k', modelName: 'deepseek-chat', pricing: { input: 2, output: 8, currency: 'CNY' }, dailyCap: 5, createdAt: 0, updatedAt: 0 } }
    const today = new Date(now)
    const day = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
    store.modelSpendById = { ds: { day, spent: 5.2, reached: true } }
    const runCommand = vi.fn(async (_type: string, _payload?: Record<string, unknown>) => undefined)
    const messagesEl = document.createElement('section')
    const retryRoleReply = vi.fn(async () => undefined)

    const view = createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [role],
      getCurrentMessages: () => [message],
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? 'AI 成员',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply,
      stopRoleReply: vi.fn(async () => undefined),
      runCommand,
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    })
    view.renderMessages()

    const keepUsing = messagesEl.querySelector<HTMLButtonElement>('.message-tools [aria-label="今天继续用"]')
    expect(keepUsing?.textContent).toContain('今天继续用')
    keepUsing!.click()
    await vi.waitFor(() => expect(retryRoleReply).toHaveBeenCalledWith(role, message.id))
    expect(runCommand).toHaveBeenCalledWith('MODEL_SPEND_CAP_LIFT', { modelId: 'ds' })
    expect(runCommand.mock.invocationCallOrder[0]).toBeLessThan(retryRoleReply.mock.invocationCallOrder[0])

    // Once lifted (or the next day) only 重新回复 is left.
    store.modelSpendById = { ds: { day, spent: 5.2, reached: true, lifted: true } }
    message.content += ' '
    view.renderMessages()
    expect(messagesEl.querySelector('.message-tools [aria-label="今天继续用"]')).toBeNull()
    expect(messagesEl.querySelector('.message-tools [aria-label="重新回复"]')).not.toBeNull()
  })

  it('stops a streaming external reply on pointer down before stream renders can replace the button', () => {
    const now = Date.now()
    const chat: GroupChat = {
      id: 'chat-1',
      name: '群聊',
      mode: 'independent',
      roleIds: ['role-1'],
      messageIds: ['msg-assistant'],
      nextMessageSeq: 2,
      status: 'running',
      createdAt: now,
      updatedAt: now,
    }
    const role: GroupRole = {
      id: 'role-1',
      chatId: chat.id,
      name: '产品经理',
      modelSource: 'external',
      externalModelId: 'model-1',
      status: 'thinking',
      contextCursor: 0,
      lastPromptMessageId: 'msg-user',
      replyAttemptId: 'attempt-1',
      createdAt: now,
      updatedAt: now,
    }
    const message: GroupMessage = {
      id: 'msg-assistant',
      chatId: chat.id,
      seq: 1,
      type: 'assistant',
      content: '已经流式返回的内容',
      roleId: role.id,
      roleName: role.name,
      createdAt: now,
      status: 'pending',
    }
    const store: OpenTeamStore = {
      ...createDefaultStore(),
      currentChatId: chat.id,
      chatOrder: [chat.id],
      chatsById: { [chat.id]: chat },
      rolesById: { [role.id]: role },
      messagesById: { [message.id]: message },
    }
    const messagesEl = document.createElement('section')
    const stopRoleReply = vi.fn(async () => undefined)

    createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [role],
      getCurrentMessages: () => [message],
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? 'AI 成员',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply: vi.fn(async () => undefined),
      stopRoleReply,
      runCommand: vi.fn(async () => undefined),
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    }).renderMessages()

    const stopButton = messagesEl.querySelector<HTMLButtonElement>('[aria-label="停止回复"]')
    stopButton?.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }))

    expect(stopRoleReply).toHaveBeenCalledWith(role)
  })

  it('keeps the streaming stop button stable while assistant content updates', () => {
    // Shown at once: these check what is shown, not how it flows in (see streamingReveal.test.ts).
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    const now = Date.now()
    const chat: GroupChat = {
      id: 'chat-1',
      name: '群聊',
      mode: 'independent',
      roleIds: ['role-1'],
      messageIds: ['msg-assistant'],
      nextMessageSeq: 2,
      status: 'running',
      createdAt: now,
      updatedAt: now,
    }
    const role: GroupRole = {
      id: 'role-1',
      chatId: chat.id,
      name: '产品经理',
      modelSource: 'external',
      externalModelId: 'model-1',
      status: 'thinking',
      contextCursor: 0,
      lastPromptMessageId: 'msg-user',
      replyAttemptId: 'attempt-1',
      createdAt: now,
      updatedAt: now,
    }
    const message: GroupMessage = {
      id: 'msg-assistant',
      chatId: chat.id,
      seq: 1,
      type: 'assistant',
      content: '第一段',
      roleId: role.id,
      roleName: role.name,
      createdAt: now,
      status: 'pending',
    }
    const store: OpenTeamStore = {
      ...createDefaultStore(),
      currentChatId: chat.id,
      chatOrder: [chat.id],
      chatsById: { [chat.id]: chat },
      rolesById: { [role.id]: role },
      messagesById: { [message.id]: message },
    }
    const messagesEl = document.createElement('section')
    const view = createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [role],
      getCurrentMessages: () => [message],
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? 'AI 成员',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply: vi.fn(async () => undefined),
      stopRoleReply: vi.fn(async () => undefined),
      runCommand: vi.fn(async () => undefined),
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    })

    view.renderMessages()
    const firstButton = messagesEl.querySelector<HTMLButtonElement>('[aria-label="停止回复"]')
    message.content = '第一段第二段'
    view.renderMessages()

    expect(messagesEl.querySelector<HTMLButtonElement>('[aria-label="停止回复"]')).toBe(firstButton)
    expect(messagesEl.querySelector('.message-body')?.textContent).toContain('第一段第二段')
  })

  it('turns the options a new reply ends with into buttons that answer that member', () => {
    const now = Date.now()
    const chat: GroupChat = { id: 'chat-1', name: '群聊', mode: 'independent', roleIds: ['role-1'], messageIds: ['q1', 'r1', 'q2', 'r2'], nextMessageSeq: 5, status: 'ready', createdAt: now, updatedAt: now }
    const role: GroupRole = { id: 'role-1', chatId: chat.id, name: '工程师', status: 'ready', contextCursor: 0, createdAt: now, updatedAt: now }
    const options = '先选方向？\n\nA. 先压测\nB. 先灰度'
    const q1: GroupMessage = { id: 'q1', chatId: chat.id, seq: 1, type: 'user', content: '怎么上线', createdAt: now, status: 'sent' }
    const r1: GroupMessage = { id: 'r1', chatId: chat.id, seq: 2, type: 'assistant', roleId: role.id, roleName: role.name, content: options, createdAt: now, status: 'received' }
    const q2: GroupMessage = { id: 'q2', chatId: chat.id, seq: 3, type: 'user', content: '再想想', createdAt: now, status: 'sent' }
    const r2: GroupMessage = { id: 'r2', chatId: chat.id, seq: 4, type: 'assistant', roleId: role.id, roleName: role.name, content: options, createdAt: now, status: 'received' }
    const messages = [q1, r1, q2, r2]
    const store: OpenTeamStore = { ...createDefaultStore(), currentChatId: chat.id, chatOrder: [chat.id], chatsById: { [chat.id]: chat }, rolesById: { [role.id]: role }, messagesById: Object.fromEntries(messages.map(message => [message.id, message])) }
    const answerChoice = vi.fn()
    const messagesEl = document.createElement('section')
    const view = createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [role],
      getCurrentMessages: () => messages,
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? '你',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      answerChoice,
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply: vi.fn(async () => undefined),
      stopRoleReply: vi.fn(async () => undefined),
      runCommand: vi.fn(async () => undefined),
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    })

    view.renderMessages()
    // Only the reply after the user's latest message offers its options.
    const blocks = [...messagesEl.querySelectorAll('.reply-choices')]
    expect(blocks).toHaveLength(1)
    const buttons = [...blocks[0].querySelectorAll<HTMLButtonElement>('.reply-choice')]
    expect(buttons.map(button => button.textContent)).toEqual(['A先压测', 'B先灰度'])
    buttons[1].click()
    expect(answerChoice).toHaveBeenCalledWith(role, { label: 'B', text: '先灰度' })

    // Once the user writes again, the options go away.
    const q3: GroupMessage = { ...q2, id: 'q3', seq: 5 }
    messages.push(q3)
    view.renderMessages()
    expect(messagesEl.querySelectorAll('.reply-choices')).toHaveLength(0)
  })

  it("offers to edit and resend the user's own messages", () => {
    const now = Date.now()
    const chat: GroupChat = { id: 'chat-1', name: '群聊', mode: 'independent', roleIds: [], messageIds: ['msg-user', 'msg-task'], nextMessageSeq: 3, status: 'ready', createdAt: now, updatedAt: now }
    const userMessage: GroupMessage = { id: 'msg-user', chatId: chat.id, seq: 1, type: 'user', content: '再看一遍', createdAt: now, status: 'sent' }
    const flowTask: GroupMessage = { id: 'msg-task', chatId: chat.id, seq: 2, type: 'user', content: '编排任务', orchestrationKind: 'task', createdAt: now, status: 'sent' }
    const store: OpenTeamStore = { ...createDefaultStore(), currentChatId: chat.id, chatOrder: [chat.id], chatsById: { [chat.id]: chat }, messagesById: { [userMessage.id]: userMessage, [flowTask.id]: flowTask } }
    const editAndResend = vi.fn()
    const messagesEl = document.createElement('section')
    const view = createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [],
      getCurrentMessages: () => [userMessage, flowTask],
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? '你',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      editAndResend,
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply: vi.fn(async () => undefined),
      stopRoleReply: vi.fn(async () => undefined),
      runCommand: vi.fn(async () => undefined),
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    })

    view.renderMessages()
    const buttons = [...messagesEl.querySelectorAll<HTMLButtonElement>('[aria-label="编辑后重新发送"]')]
    // Only the user's own message, not an orchestration task.
    expect(buttons).toHaveLength(1)
    buttons[0].click()
    expect(editAndResend).toHaveBeenCalledWith(userMessage)
  })

  it('offers to remember a finished reply and the user\'s own message, not a reply still being written', () => {
    const now = Date.now()
    const chat: GroupChat = { id: 'chat-1', name: '群聊', mode: 'independent', roleIds: [], messageIds: ['msg-user', 'msg-done', 'msg-writing', 'msg-failed'], nextMessageSeq: 5, status: 'ready', createdAt: now, updatedAt: now }
    const userMessage: GroupMessage = { id: 'msg-user', chatId: chat.id, seq: 1, type: 'user', content: '数据库用 Postgres', createdAt: now, status: 'sent' }
    const done: GroupMessage = { id: 'msg-done', chatId: chat.id, seq: 2, type: 'assistant', roleName: 'Kimi', content: '主键用 UUID', createdAt: now, status: 'received' }
    const writing: GroupMessage = { id: 'msg-writing', chatId: chat.id, seq: 3, type: 'assistant', roleName: 'Kimi', content: '正在写', createdAt: now, status: 'pending' }
    const failed: GroupMessage = { id: 'msg-failed', chatId: chat.id, seq: 4, type: 'assistant', roleName: 'Kimi', content: '出错了', createdAt: now, status: 'error' }
    const messages = [userMessage, done, writing, failed]
    const store: OpenTeamStore = { ...createDefaultStore(), currentChatId: chat.id, chatOrder: [chat.id], chatsById: { [chat.id]: chat }, messagesById: Object.fromEntries(messages.map(message => [message.id, message])) }
    const rememberMessage = vi.fn()
    const messagesEl = document.createElement('section')
    const view = createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [],
      getCurrentMessages: () => messages,
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? '你',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      rememberMessage,
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply: vi.fn(async () => undefined),
      stopRoleReply: vi.fn(async () => undefined),
      runCommand: vi.fn(async () => undefined),
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    })

    view.renderMessages()
    const buttons = [...messagesEl.querySelectorAll<HTMLButtonElement>('[aria-label="记住这条"]')]
    expect(buttons).toHaveLength(2)
    // A line icon, as on the other message buttons.
    expect(buttons.every(button => button.querySelector('svg.ui-icon-memory'))).toBe(true)
    buttons[0].click()
    expect(rememberMessage).toHaveBeenLastCalledWith(userMessage, buttons[0])
    buttons[1].click()
    expect(rememberMessage).toHaveBeenLastCalledWith(done, buttons[1])
  })

  it('shows what a member proposed to remember under its reply, to be saved or dismissed', async () => {
    const now = Date.now()
    const chat: GroupChat = { id: 'chat-1', name: '群聊', mode: 'independent', roleIds: [], messageIds: ['msg-plain', 'msg-reply'], nextMessageSeq: 3, status: 'ready', createdAt: now, updatedAt: now }
    const plain: GroupMessage = { id: 'msg-plain', chatId: chat.id, seq: 1, type: 'assistant', roleName: 'Kimi', content: '没有提议的回复', createdAt: now, status: 'received' }
    const decision = { id: 'p1', kind: 'decision' as const, content: '数据库用 PostgreSQL 15。' }
    const preference = { id: 'p2', kind: 'preference' as const, content: '回答先给结论。' }
    const reply: GroupMessage = { id: 'msg-reply', chatId: chat.id, seq: 2, type: 'assistant', roleName: 'Kimi', content: '用 PostgreSQL。', memoryProposals: [decision, preference], createdAt: now, status: 'received' }
    const store: OpenTeamStore = { ...createDefaultStore(), currentChatId: chat.id, chatOrder: [chat.id], chatsById: { [chat.id]: chat }, messagesById: { [plain.id]: plain, [reply.id]: reply } }
    store.settings.language = 'zh-CN'
    const rememberProposal = vi.fn()
    const runCommand = vi.fn(async (_type: string, _payload?: Record<string, unknown>) => undefined)
    const messagesEl = document.createElement('section')
    const view = createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [],
      getCurrentMessages: () => chat.messageIds.map(id => store.messagesById[id]),
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? '你',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      rememberProposal,
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply: vi.fn(async () => undefined),
      stopRoleReply: vi.fn(async () => undefined),
      runCommand,
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    })

    view.renderMessages()
    const blocks = [...messagesEl.querySelectorAll<HTMLElement>('.memory-proposals')]
    expect(blocks).toHaveLength(1)
    expect(blocks[0].getAttribute('aria-label')).toBe('保存到记忆库？')
    expect(blocks[0].querySelector('.memory-proposals-title svg.ui-icon-memory')).not.toBeNull()
    const rows = [...blocks[0].querySelectorAll<HTMLElement>('.memory-proposal')]
    expect(rows.map(row => [row.querySelector('.memory-proposal-kind')?.textContent, row.querySelector('.memory-proposal-text')?.textContent])).toEqual([['决定', '数据库用 PostgreSQL 15。'], ['偏好', '回答先给结论。']])

    const [save, dismiss] = [...rows[0].querySelectorAll<HTMLButtonElement>('button')]
    expect(save.getAttribute('aria-label')).toBe('保存到记忆库：数据库用 PostgreSQL 15。')
    save.click()
    expect(rememberProposal).toHaveBeenCalledWith(reply, decision, save)
    // Nothing is written by opening the window.
    expect(runCommand).not.toHaveBeenCalled()
    dismiss.click()
    expect(runCommand).toHaveBeenCalledWith('GROUP_MEMORY_PROPOSAL_DISMISS', { messageId: 'msg-reply', proposalId: 'p1' })

    // Answered: the row goes, and the block with the last one.
    reply.memoryProposals = [preference]
    view.renderMessages()
    expect(messagesEl.querySelectorAll('.memory-proposal')).toHaveLength(1)
    delete reply.memoryProposals
    view.renderMessages()
    expect(messagesEl.querySelector('.memory-proposals')).toBeNull()

    // In English.
    reply.memoryProposals = [decision]
    store.settings.language = 'en'
    view.renderMessages()
    expect(messagesEl.querySelector('.memory-proposals')?.textContent).toBe('Save to memory?Decision数据库用 PostgreSQL 15。Save…Dismiss')
  })

  it('offers to adopt a round summary as a decision, and only a summary', () => {
    const now = Date.now()
    const chat: GroupChat = { id: 'chat-1', name: '群聊', mode: 'collaborative', roleIds: [], messageIds: ['q', 'a', 'sq', 's'], nextMessageSeq: 5, status: 'ready', createdAt: now, updatedAt: now }
    const messages: GroupMessage[] = [
      { id: 'q', chatId: chat.id, seq: 1, type: 'user', content: '数据库怎么选？', createdAt: now, status: 'received' },
      { id: 'a', chatId: chat.id, seq: 2, type: 'assistant', roleName: 'Kimi', content: '用 PostgreSQL', sourceMessageId: 'q', createdAt: now, status: 'received' },
      { id: 'sq', chatId: chat.id, seq: 3, type: 'user', content: '汇总本轮回复', roundSummaryOf: 'q', targetRoleIds: [], createdAt: now, status: 'received' },
      { id: 's', chatId: chat.id, seq: 4, type: 'assistant', roleName: 'Kimi', content: '**共识**\n- 用 PostgreSQL', sourceMessageId: 'sq', createdAt: now, status: 'received' },
    ]
    const store: OpenTeamStore = { ...createDefaultStore(), currentChatId: chat.id, chatOrder: [chat.id], chatsById: { [chat.id]: chat }, messagesById: Object.fromEntries(messages.map(message => [message.id, message])) }
    const adoptSummary = vi.fn()
    const messagesEl = document.createElement('section')
    const view = createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [],
      getCurrentMessages: () => messages,
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? '你',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      adoptSummary,
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply: vi.fn(async () => undefined),
      stopRoleReply: vi.fn(async () => undefined),
      runCommand: vi.fn(async () => undefined),
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    })

    view.renderMessages()
    const buttons = [...messagesEl.querySelectorAll<HTMLButtonElement>('[aria-label="采纳为决定"]')]
    expect(buttons).toHaveLength(1)
    expect(buttons[0].textContent).toBe('采纳')
    buttons[0].click()
    expect(adoptSummary).toHaveBeenCalledWith(messages[3], buttons[0])
  })

  it("shows a web member's reply as it is written in its replying row", () => {
    // Shown at once: these check what is shown, not how it flows in (see streamingReveal.test.ts).
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    const now = Date.now()
    const chat: GroupChat = {
      id: 'chat-1',
      name: '群聊',
      mode: 'independent',
      roleIds: ['role-1'],
      messageIds: ['msg-user'],
      nextMessageSeq: 2,
      status: 'running',
      createdAt: now,
      updatedAt: now,
    }
    const role: GroupRole = {
      id: 'role-1',
      chatId: chat.id,
      name: '工程师',
      chatSite: 'gemini',
      status: 'thinking',
      contextCursor: 0,
      lastPromptMessageId: 'msg-user',
      replyAttemptId: 'attempt-1',
      liveReply: { promptMessageId: 'msg-user', replyAttemptId: 'attempt-1', content: '**结论**：可以上线', contentFormat: 'markdown', updatedAt: now },
      createdAt: now,
      updatedAt: now,
    }
    const userMessage: GroupMessage = {
      id: 'msg-user',
      chatId: chat.id,
      seq: 1,
      type: 'user',
      content: '能上线吗？',
      targetRoleIds: [role.id],
      createdAt: now,
      status: 'sent',
    }
    const store: OpenTeamStore = {
      ...createDefaultStore(),
      settings: { ...createDefaultStore().settings, language: 'zh-CN' },
      currentChatId: chat.id,
      chatOrder: [chat.id],
      chatsById: { [chat.id]: chat },
      rolesById: { [role.id]: role },
      messagesById: { [userMessage.id]: userMessage },
    }
    const messagesEl = document.createElement('section')
    const view = createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [role],
      getCurrentMessages: () => [userMessage],
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? 'AI 成员',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply: vi.fn(async () => undefined),
      stopRoleReply: vi.fn(async () => undefined),
      runCommand: vi.fn(async () => undefined),
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    })

    view.renderMessages()
    const row = messagesEl.querySelector('.message-row.thinking')
    expect(row?.classList.contains('live')).toBe(true)
    expect(row?.querySelector('.message-body strong')?.textContent).toBe('结论')
    expect(row?.querySelector('.message-body')?.textContent).toContain('可以上线')
    expect(row?.querySelector('[aria-label="停止回复"]')).not.toBeNull()

    // As more text arrives the card is kept, with its button, so the button stays under the pointer.
    const stop = row?.querySelector('[aria-label="停止回复"]')
    role.liveReply = { ...role.liveReply!, content: '**结论**：可以上线，再补一句' }
    view.renderMessages()
    expect(messagesEl.querySelector('.message-row.thinking')).toBe(row)
    expect(row?.querySelector('[aria-label="停止回复"]')).toBe(stop)
    expect(row?.querySelector('.message-body')?.textContent).toContain('再补一句')

    // Live text left over from another question is not shown.
    role.liveReply = { ...role.liveReply!, promptMessageId: 'msg-earlier' }
    view.renderMessages()
    const waiting = messagesEl.querySelector('.message-row.thinking')
    expect(waiting?.classList.contains('live')).toBe(false)
    expect(waiting?.querySelector('.message-body')?.textContent).toContain('正在回复中')
  })

  it('holds still while the pointer is on a message’s buttons, and follows new text again after', () => {
    const now = Date.now()
    const chat: GroupChat = { id: 'chat-1', name: '群聊', mode: 'independent', roleIds: ['role-1'], messageIds: ['msg-1'], nextMessageSeq: 2, status: 'running', createdAt: now, updatedAt: now }
    const role: GroupRole = { id: 'role-1', chatId: chat.id, name: '工程师', chatSite: 'gemini', status: 'ready', contextCursor: 0, createdAt: now, updatedAt: now }
    const reply: GroupMessage = { id: 'msg-1', chatId: chat.id, seq: 1, type: 'assistant', roleId: role.id, roleName: role.name, content: '第一条回复', createdAt: now, status: 'received' }
    const store: OpenTeamStore = { ...createDefaultStore(), currentChatId: chat.id, chatOrder: [chat.id], chatsById: { [chat.id]: chat }, rolesById: { [role.id]: role }, messagesById: { [reply.id]: reply } }
    const messagesEl = document.createElement('section')
    document.body.append(messagesEl)
    // A list scrolled to its bottom, which grows while it is rendered (new reply text).
    let height = 1000
    let growing = false
    Object.defineProperty(messagesEl, 'scrollHeight', { get: () => height, configurable: true })
    Object.defineProperty(messagesEl, 'clientHeight', { get: () => 400, configurable: true })
    const view = createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => {
        if (growing) height += 100
        growing = false
        return [role]
      },
      getCurrentMessages: () => [reply],
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? 'AI 成员',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply: vi.fn(async () => undefined),
      stopRoleReply: vi.fn(async () => undefined),
      runCommand: vi.fn(async () => undefined),
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    })
    view.renderMessages()
    messagesEl.scrollTop = 600
    const tools = messagesEl.querySelector('.message-tools')!
    tools.dispatchEvent(new Event('pointerover', { bubbles: true }))
    growing = true
    view.renderMessages()
    expect(height).toBe(1100)
    expect(messagesEl.scrollTop).toBe(600)

    // Away from the buttons, the list catches up with the reply, though it is no longer at the bottom.
    messagesEl.dispatchEvent(new Event('pointerleave'))
    growing = true
    view.renderMessages()
    expect(messagesEl.scrollTop).toBe(height)
    messagesEl.remove()
  })

  it('requests a full reply resync for the current assistant message without retrying the prompt', async () => {
    const now = Date.now()
    const chat: GroupChat = {
      id: 'chat-1',
      name: '群聊',
      mode: 'independent',
      roleIds: ['role-1'],
      messageIds: ['msg-1'],
      nextMessageSeq: 2,
      status: 'ready',
      createdAt: now,
      updatedAt: now,
    }
    const role: GroupRole = {
      id: 'role-1',
      chatId: chat.id,
      name: '工程师',
      status: 'ready',
      contextCursor: 0,
      createdAt: now,
      updatedAt: now,
    }
    const message: GroupMessage = {
      id: 'msg-1',
      chatId: chat.id,
      seq: 1,
      type: 'assistant',
      content: '不完整回复',
      roleId: role.id,
      roleName: role.name,
      createdAt: now,
      status: 'received',
    }
    const store: OpenTeamStore = {
      ...createDefaultStore(),
      currentChatId: chat.id,
      chatOrder: [chat.id],
      chatsById: { [chat.id]: chat },
      rolesById: { [role.id]: role },
      messagesById: { [message.id]: message },
    }
    const messagesEl = document.createElement('section')
    const resyncMessageReply = vi.fn(async () => undefined)
    const showSuccess = vi.fn()
    const log = { warn: vi.fn() }

    createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [role],
      getCurrentMessages: () => [message],
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? 'AI 成员',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      resyncMessageReply,
      retryRoleReply: vi.fn(async () => undefined),
      stopRoleReply: vi.fn(async () => undefined),
      runCommand: vi.fn(async () => undefined),
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess,
      log,
    }).renderMessages()

    messagesEl.querySelector<HTMLButtonElement>('button[aria-label="重新同步完整回复"]')?.click()

    expect(resyncMessageReply).toHaveBeenCalledWith(message)
    await resyncMessageReply.mock.results[0]?.value
    await new Promise(resolve => window.setTimeout(resolve, 0))
    expect(showSuccess).toHaveBeenCalledWith('执行成功了')
    expect(log.warn).toHaveBeenCalledWith('ui:message-resync:click', {
      chatId: chat.id,
      roleId: role.id,
      messageId: message.id,
      contentLength: message.content.length,
    })
  })

  it('preserves message scroll once after a reply resync render', () => {
    const now = Date.now()
    const chat: GroupChat = {
      id: 'chat-1',
      name: '群聊',
      mode: 'independent',
      roleIds: ['role-1'],
      messageIds: ['msg-1'],
      nextMessageSeq: 2,
      status: 'ready',
      createdAt: now,
      updatedAt: now,
    }
    const role: GroupRole = {
      id: 'role-1',
      chatId: chat.id,
      name: '工程师',
      status: 'ready',
      contextCursor: 0,
      createdAt: now,
      updatedAt: now,
    }
    const message: GroupMessage = {
      id: 'msg-1',
      chatId: chat.id,
      seq: 1,
      type: 'assistant',
      content: '同步后的完整回复',
      roleId: role.id,
      roleName: role.name,
      createdAt: now,
      status: 'received',
    }
    const store: OpenTeamStore = {
      ...createDefaultStore(),
      currentChatId: chat.id,
      chatOrder: [chat.id],
      chatsById: { [chat.id]: chat },
      rolesById: { [role.id]: role },
      messagesById: { [message.id]: message },
    }
    const state = createTeamPageState()
    state.preserveNextMessageScroll = true
    const messagesEl = document.createElement('section')
    messagesEl.scrollTop = 120
    Object.defineProperty(messagesEl, 'scrollHeight', { configurable: true, value: 960 })

    createMessagesView({
      state,
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [role],
      getCurrentMessages: () => [message],
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? 'AI 成员',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply: vi.fn(async () => undefined),
      stopRoleReply: vi.fn(async () => undefined),
      runCommand: vi.fn(async () => undefined),
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    }).renderMessages()

    expect(messagesEl.scrollTop).toBe(120)
    expect(state.preserveNextMessageScroll).toBe(true)
  })

  it('preserves message scroll across push and command renders during reply resync', async () => {
    const now = Date.now()
    const chat: GroupChat = {
      id: 'chat-1',
      name: '群聊',
      mode: 'independent',
      roleIds: ['role-1'],
      messageIds: ['msg-1'],
      nextMessageSeq: 2,
      status: 'ready',
      createdAt: now,
      updatedAt: now,
    }
    const role: GroupRole = {
      id: 'role-1',
      chatId: chat.id,
      name: '工程师',
      status: 'ready',
      contextCursor: 0,
      createdAt: now,
      updatedAt: now,
    }
    const message: GroupMessage = {
      id: 'msg-1',
      chatId: chat.id,
      seq: 1,
      type: 'assistant',
      content: '不完整回复',
      roleId: role.id,
      roleName: role.name,
      createdAt: now,
      status: 'received',
    }
    const store: OpenTeamStore = {
      ...createDefaultStore(),
      currentChatId: chat.id,
      chatOrder: [chat.id],
      chatsById: { [chat.id]: chat },
      rolesById: { [role.id]: role },
      messagesById: { [message.id]: message },
    }
    const state = createTeamPageState()
    const messagesEl = document.createElement('section')
    Object.defineProperty(messagesEl, 'scrollHeight', { configurable: true, value: 960 })
    let finishResync: (() => void) | undefined
    const resyncMessageReply = vi.fn(() => new Promise<void>(resolve => {
      finishResync = resolve
    }))

    const view = createMessagesView({
      state,
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [role],
      getCurrentMessages: () => [message],
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? 'AI 成员',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      resyncMessageReply,
      retryRoleReply: vi.fn(async () => undefined),
      stopRoleReply: vi.fn(async () => undefined),
      runCommand: vi.fn(async () => undefined),
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    })

    view.renderMessages()
    messagesEl.scrollTop = 120
    messagesEl.querySelector<HTMLButtonElement>('button[aria-label="重新同步完整回复"]')?.click()

    view.renderMessages()
    expect(messagesEl.scrollTop).toBe(120)
    expect(state.preserveNextMessageScroll).toBe(true)

    view.renderMessages()
    expect(messagesEl.scrollTop).toBe(120)

    finishResync?.()
    await resyncMessageReply.mock.results[0]?.value
    await new Promise(resolve => window.setTimeout(resolve, 0))

    expect(state.preserveNextMessageScroll).toBe(false)
  })

  it('keeps the current reading position when new replies render away from the bottom', () => {
    const now = Date.now()
    const chat: GroupChat = {
      id: 'chat-1',
      name: '群聊',
      mode: 'independent',
      roleIds: ['role-1'],
      messageIds: ['msg-1', 'msg-2'],
      nextMessageSeq: 3,
      status: 'ready',
      createdAt: now,
      updatedAt: now,
    }
    const role: GroupRole = {
      id: 'role-1',
      chatId: chat.id,
      name: '工程师',
      status: 'ready',
      contextCursor: 0,
      createdAt: now,
      updatedAt: now,
    }
    const messages: GroupMessage[] = [
      {
        id: 'msg-1',
        chatId: chat.id,
        seq: 1,
        type: 'user',
        content: '请分析这个方案',
        createdAt: now,
        status: 'sent',
      },
      {
        id: 'msg-2',
        chatId: chat.id,
        seq: 2,
        type: 'assistant',
        content: '后续成员的新回复',
        roleId: role.id,
        roleName: role.name,
        createdAt: now + 1,
        status: 'received',
      },
    ]
    const store: OpenTeamStore = {
      ...createDefaultStore(),
      currentChatId: chat.id,
      chatOrder: [chat.id],
      chatsById: { [chat.id]: chat },
      rolesById: { [role.id]: role },
      messagesById: Object.fromEntries(messages.map(message => [message.id, message])),
    }
    const messagesEl = document.createElement('section')
    messagesEl.scrollTop = 120
    Object.defineProperty(messagesEl, 'clientHeight', { configurable: true, value: 300 })
    Object.defineProperty(messagesEl, 'scrollHeight', { configurable: true, value: 1000 })

    createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [role],
      getCurrentMessages: () => messages,
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? 'AI 成员',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply: vi.fn(async () => undefined),
      stopRoleReply: vi.fn(async () => undefined),
      runCommand: vi.fn(async () => undefined),
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    }).renderMessages()

    expect(messagesEl.scrollTop).toBe(120)
  })

  it('continues following new replies when the reader is already near the bottom', () => {
    const now = Date.now()
    const chat: GroupChat = {
      id: 'chat-1',
      name: '群聊',
      mode: 'independent',
      roleIds: ['role-1'],
      messageIds: ['msg-1'],
      nextMessageSeq: 2,
      status: 'ready',
      createdAt: now,
      updatedAt: now,
    }
    const role: GroupRole = {
      id: 'role-1',
      chatId: chat.id,
      name: '工程师',
      status: 'ready',
      contextCursor: 0,
      createdAt: now,
      updatedAt: now,
    }
    const message: GroupMessage = {
      id: 'msg-1',
      chatId: chat.id,
      seq: 1,
      type: 'assistant',
      content: '最新回复',
      roleId: role.id,
      roleName: role.name,
      createdAt: now,
      status: 'received',
    }
    const store: OpenTeamStore = {
      ...createDefaultStore(),
      currentChatId: chat.id,
      chatOrder: [chat.id],
      chatsById: { [chat.id]: chat },
      rolesById: { [role.id]: role },
      messagesById: { [message.id]: message },
    }
    const messagesEl = document.createElement('section')
    messagesEl.scrollTop = 680
    Object.defineProperty(messagesEl, 'clientHeight', { configurable: true, value: 300 })
    Object.defineProperty(messagesEl, 'scrollHeight', { configurable: true, value: 1000 })

    createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [role],
      getCurrentMessages: () => [message],
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? 'AI 成员',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply: vi.fn(async () => undefined),
      stopRoleReply: vi.fn(async () => undefined),
      runCommand: vi.fn(async () => undefined),
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    }).renderMessages()

    expect(messagesEl.scrollTop).toBe(1000)
  })

  it('renders saved message highlights without changing the message text', () => {
    const now = Date.now()
    const chat: GroupChat = {
      id: 'chat-1',
      name: '群聊',
      mode: 'independent',
      roleIds: ['role-1'],
      messageIds: ['msg-1'],
      nextMessageSeq: 2,
      status: 'ready',
      createdAt: now,
      updatedAt: now,
    }
    const role: GroupRole = {
      id: 'role-1',
      chatId: chat.id,
      name: '工程师',
      status: 'ready',
      contextCursor: 0,
      createdAt: now,
      updatedAt: now,
    }
    const message: GroupMessage = {
      id: 'msg-1',
      chatId: chat.id,
      seq: 1,
      type: 'assistant',
      content: '这里有一段重点内容',
      roleId: role.id,
      roleName: role.name,
      createdAt: now,
      status: 'received',
    }
    const store: OpenTeamStore = {
      ...createDefaultStore(),
      currentChatId: chat.id,
      chatOrder: [chat.id],
      chatsById: { [chat.id]: chat },
      rolesById: { [role.id]: role },
      messagesById: { [message.id]: message },
      messageHighlightsById: {
        [message.id]: [
          {
            id: 'highlight-1',
            messageId: message.id,
            text: '重点',
            startOffset: 5,
            endOffset: 7,
            createdAt: now,
          },
        ],
      },
    }
    const messagesEl = document.createElement('section')

    createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [role],
      getCurrentMessages: () => [message],
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? 'AI 成员',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply: vi.fn(async () => undefined),
      stopRoleReply: vi.fn(async () => undefined),
      runCommand: vi.fn(async () => undefined),
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    }).renderMessages()

    expect(messagesEl.textContent).toContain(message.content)
    expect(messagesEl.querySelector('.message-highlight')?.textContent).toBe('重点')
  })

  it('renders saved message highlights with their selected color', () => {
    const now = Date.now()
    const chat: GroupChat = {
      id: 'chat-1',
      name: '群聊',
      mode: 'independent',
      roleIds: [],
      messageIds: ['msg-1'],
      nextMessageSeq: 2,
      status: 'ready',
      createdAt: now,
      updatedAt: now,
    }
    const message: GroupMessage = {
      id: 'msg-1',
      chatId: chat.id,
      seq: 1,
      type: 'assistant',
      content: '这里有一段重点内容',
      createdAt: now,
      status: 'received',
    }
    const store: OpenTeamStore = {
      ...createDefaultStore(),
      currentChatId: chat.id,
      chatOrder: [chat.id],
      chatsById: { [chat.id]: chat },
      messagesById: { [message.id]: message },
      messageHighlightsById: {
        [message.id]: [
          {
            id: 'highlight-1',
            messageId: message.id,
            text: '重点',
            startOffset: 5,
            endOffset: 7,
            color: '#7dd3fc',
            createdAt: now,
          },
        ],
      },
    }
    const messagesEl = document.createElement('section')

    createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [],
      getCurrentMessages: () => [message],
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? 'AI 成员',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply: vi.fn(async () => undefined),
      stopRoleReply: vi.fn(async () => undefined),
      runCommand: vi.fn(async () => undefined),
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    }).renderMessages()

    expect(messagesEl.querySelector<HTMLElement>('.message-highlight')?.style.getPropertyValue('--message-highlight-rgb')).toBe('125, 211, 252')
  })

  it('offers selected message text actions that can highlight and add to notes', async () => {
    const now = Date.now()
    const chat: GroupChat = {
      id: 'chat-1',
      name: '群聊',
      mode: 'independent',
      roleIds: ['role-1'],
      messageIds: ['msg-1'],
      nextMessageSeq: 2,
      status: 'ready',
      createdAt: now,
      updatedAt: now,
    }
    const role: GroupRole = {
      id: 'role-1',
      chatId: chat.id,
      name: '工程师',
      status: 'ready',
      contextCursor: 0,
      createdAt: now,
      updatedAt: now,
    }
    const message: GroupMessage = {
      id: 'msg-1',
      chatId: chat.id,
      seq: 1,
      type: 'assistant',
      content: '这里有一段重点内容',
      roleId: role.id,
      roleName: role.name,
      createdAt: now,
      status: 'received',
    }
    const store: OpenTeamStore = {
      ...createDefaultStore(),
      currentChatId: chat.id,
      chatOrder: [chat.id],
      chatsById: { [chat.id]: chat },
      rolesById: { [role.id]: role },
      messagesById: { [message.id]: message },
    }
    const messagesEl = document.createElement('section')
    document.body.append(messagesEl)
    const runCommand = vi.fn(async () => undefined)
    const insertTextIntoActiveNote = vi.fn()

    createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [role],
      getCurrentMessages: () => [message],
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? 'AI 成员',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      insertTextIntoActiveNote,
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply: vi.fn(async () => undefined),
      stopRoleReply: vi.fn(async () => undefined),
      runCommand,
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    }).renderMessages()

    const bodyText = messagesEl.querySelector('.message-body')?.firstChild?.firstChild
    expect(bodyText?.textContent).toContain('重点')
    const range = document.createRange()
    range.setStart(bodyText as Text, 5)
    range.setEnd(bodyText as Text, 7)
    window.getSelection()?.removeAllRanges()
    window.getSelection()?.addRange(range)

    vi.useFakeTimers()
    messagesEl.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    settleMarkMenuTimer()
    document.querySelector<HTMLButtonElement>('button[aria-label="高亮并加入笔记"]')?.click()
    await Promise.resolve()

    expect(insertTextIntoActiveNote).toHaveBeenCalledWith('重点')
    expect(runCommand).toHaveBeenCalledWith('GROUP_MESSAGE_HIGHLIGHT_CREATE', {
      chatId: chat.id,
      messageId: message.id,
      text: '重点',
      startOffset: 5,
      endOffset: 7,
      color: '#f8b84e',
    })
  })

  it('shows the mark menu from selection changes and applies the selected highlight color', async () => {
    const now = Date.now()
    const chat: GroupChat = {
      id: 'chat-1',
      name: '群聊',
      mode: 'independent',
      roleIds: [],
      messageIds: ['msg-1'],
      nextMessageSeq: 2,
      status: 'ready',
      createdAt: now,
      updatedAt: now,
    }
    const message: GroupMessage = {
      id: 'msg-1',
      chatId: chat.id,
      seq: 1,
      type: 'assistant',
      content: '这里有一段重点内容',
      createdAt: now,
      status: 'received',
    }
    const store: OpenTeamStore = {
      ...createDefaultStore(),
      currentChatId: chat.id,
      chatOrder: [chat.id],
      chatsById: { [chat.id]: chat },
      messagesById: { [message.id]: message },
    }
    const messagesEl = document.createElement('section')
    document.body.append(messagesEl)
    const runCommand = vi.fn(async () => undefined)

    createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [],
      getCurrentMessages: () => [message],
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? 'AI 成员',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply: vi.fn(async () => undefined),
      stopRoleReply: vi.fn(async () => undefined),
      runCommand,
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    }).renderMessages()

    const bodyText = messagesEl.querySelector('.message-body')?.firstChild?.firstChild
    const range = document.createRange()
    range.setStart(bodyText as Text, 5)
    range.setEnd(bodyText as Text, 7)
    window.getSelection()?.removeAllRanges()
    window.getSelection()?.addRange(range)

    vi.useFakeTimers()
    document.dispatchEvent(new Event('selectionchange'))
    settleMarkMenuTimer()
    document.querySelector<HTMLButtonElement>('button[aria-label="高亮颜色：蓝色"]')?.click()
    document.querySelector<HTMLButtonElement>('button[aria-label="高亮"]')?.click()
    await Promise.resolve()

    expect(runCommand).toHaveBeenCalledWith('GROUP_MESSAGE_HIGHLIGHT_CREATE', {
      chatId: chat.id,
      messageId: message.id,
      text: '重点',
      startOffset: 5,
      endOffset: 7,
      color: '#7dd3fc',
    })
  })

  it('waits until drag selection ends before showing the mark menu', async () => {
    const now = Date.now()
    const chat: GroupChat = {
      id: 'chat-1',
      name: '群聊',
      mode: 'independent',
      roleIds: [],
      messageIds: ['msg-1'],
      nextMessageSeq: 2,
      status: 'ready',
      createdAt: now,
      updatedAt: now,
    }
    const message: GroupMessage = {
      id: 'msg-1',
      chatId: chat.id,
      seq: 1,
      type: 'assistant',
      content: '这里有一段重点内容',
      createdAt: now,
      status: 'received',
    }
    const store: OpenTeamStore = {
      ...createDefaultStore(),
      currentChatId: chat.id,
      chatOrder: [chat.id],
      chatsById: { [chat.id]: chat },
      messagesById: { [message.id]: message },
    }
    const messagesEl = document.createElement('section')
    document.body.append(messagesEl)

    createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [],
      getCurrentMessages: () => [message],
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? 'AI 成员',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply: vi.fn(async () => undefined),
      stopRoleReply: vi.fn(async () => undefined),
      runCommand: vi.fn(async () => undefined),
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    }).renderMessages()

    const bodyText = messagesEl.querySelector('.message-body')?.firstChild?.firstChild
    const range = document.createRange()
    range.setStart(bodyText as Text, 5)
    range.setEnd(bodyText as Text, 7)
    window.getSelection()?.removeAllRanges()
    window.getSelection()?.addRange(range)

    vi.useFakeTimers()
    messagesEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    document.dispatchEvent(new Event('selectionchange'))
    expect(document.querySelector('.mark-menu')).toBeNull()

    messagesEl.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    settleMarkMenuTimer()
    expect(document.querySelector('.mark-menu')).not.toBeNull()
  })

  it('keeps the pending mark menu when the drag-ending click lands outside the message body', async () => {
    const now = Date.now()
    const chat: GroupChat = {
      id: 'chat-1',
      name: '群聊',
      mode: 'independent',
      roleIds: [],
      messageIds: ['msg-1'],
      nextMessageSeq: 2,
      status: 'ready',
      createdAt: now,
      updatedAt: now,
    }
    const message: GroupMessage = {
      id: 'msg-1',
      chatId: chat.id,
      seq: 1,
      type: 'assistant',
      content: '这里有一段重点内容',
      createdAt: now,
      status: 'received',
    }
    const store: OpenTeamStore = {
      ...createDefaultStore(),
      currentChatId: chat.id,
      chatOrder: [chat.id],
      chatsById: { [chat.id]: chat },
      messagesById: { [message.id]: message },
    }
    const messagesEl = document.createElement('section')
    const outsideEl = document.createElement('div')
    document.body.append(messagesEl, outsideEl)

    createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [],
      getCurrentMessages: () => [message],
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? 'AI 成员',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply: vi.fn(async () => undefined),
      stopRoleReply: vi.fn(async () => undefined),
      runCommand: vi.fn(async () => undefined),
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    }).renderMessages()

    const bodyText = messagesEl.querySelector('.message-body')?.firstChild?.firstChild
    const range = document.createRange()
    range.setStart(bodyText as Text, 5)
    range.setEnd(bodyText as Text, 7)
    window.getSelection()?.removeAllRanges()
    window.getSelection()?.addRange(range)

    vi.useFakeTimers()
    messagesEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
    document.dispatchEvent(new Event('selectionchange'))
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    outsideEl.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    settleMarkMenuTimer()

    expect(document.querySelector('.mark-menu')).not.toBeNull()
  })

  it('positions the mark menu well above the selected text', async () => {
    const now = Date.now()
    const chat: GroupChat = {
      id: 'chat-1',
      name: '群聊',
      mode: 'independent',
      roleIds: [],
      messageIds: ['msg-1'],
      nextMessageSeq: 2,
      status: 'ready',
      createdAt: now,
      updatedAt: now,
    }
    const message: GroupMessage = {
      id: 'msg-1',
      chatId: chat.id,
      seq: 1,
      type: 'assistant',
      content: '这里有一段重点内容',
      createdAt: now,
      status: 'received',
    }
    const store: OpenTeamStore = {
      ...createDefaultStore(),
      currentChatId: chat.id,
      chatOrder: [chat.id],
      chatsById: { [chat.id]: chat },
      messagesById: { [message.id]: message },
    }
    const messagesEl = document.createElement('section')
    document.body.append(messagesEl)

    createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [],
      getCurrentMessages: () => [message],
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? 'AI 成员',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply: vi.fn(async () => undefined),
      stopRoleReply: vi.fn(async () => undefined),
      runCommand: vi.fn(async () => undefined),
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    }).renderMessages()

    const bodyText = messagesEl.querySelector('.message-body')?.firstChild?.firstChild
    const range = document.createRange()
    range.setStart(bodyText as Text, 5)
    range.setEnd(bodyText as Text, 7)
    Object.defineProperty(range, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({
        x: 120,
        y: 180,
        left: 120,
        top: 180,
        right: 168,
        bottom: 200,
        width: 48,
        height: 20,
        toJSON: () => ({}),
      } as DOMRect),
    })
    window.getSelection()?.removeAllRanges()
    window.getSelection()?.addRange(range)

    vi.useFakeTimers()
    document.dispatchEvent(new Event('selectionchange'))
    settleMarkMenuTimer()

    expect(document.querySelector<HTMLElement>('.mark-menu')?.style.top).toBe('20px')
  })

  it('renders orchestration metadata labels and review summaries', () => {
    const now = Date.now()
    const chat: GroupChat = {
      id: 'chat-1',
      name: '群聊',
      mode: 'independent',
      roleIds: ['role-1'],
      messageIds: ['msg-review'],
      nextMessageSeq: 2,
      status: 'ready',
      createdAt: now,
      updatedAt: now,
    }
    const role: GroupRole = {
      id: 'role-1',
      chatId: chat.id,
      name: '复核员',
      status: 'ready',
      contextCursor: 0,
      createdAt: now,
      updatedAt: now,
    }
    const message: GroupMessage = {
      id: 'msg-review',
      chatId: chat.id,
      seq: 1,
      type: 'assistant',
      content: '复核结果',
      roleId: role.id,
      roleName: role.name,
      orchestrationRunId: 'run-1',
      orchestrationRound: 1,
      orchestrationStageId: 'stage-2',
      orchestrationStageIndex: 1,
      orchestrationKind: 'review',
      createdAt: now,
      status: 'received',
    }
    const store: OpenTeamStore = {
      ...createDefaultStore(),
      currentChatId: chat.id,
      chatOrder: [chat.id],
      chatsById: { [chat.id]: chat },
      rolesById: { [role.id]: role },
      messagesById: { [message.id]: message },
      orchestrationRunsById: {
        'run-1': {
          id: 'run-1',
          chatId: chat.id,
          flowId: 'flow-1',
          status: 'completed',
          currentRound: 1,
          maxRounds: 2,
          stageRuns: [
            {
              stageId: 'stage-2',
              stageIndex: 1,
              kind: 'review',
              round: 1,
              status: 'completed',
              roleRuns: { [role.id]: { roleId: role.id, status: 'completed', messageId: message.id } },
              reviewResults: [
                {
                  round: 1,
                  stageRunId: 'stage-2',
                  reviewerRoleId: role.id,
                  messageId: message.id,
                  decision: 'fail',
                  reason: '还需要补充测试',
                  failedCriteria: ['测试不足'],
                  nextRoundInstruction: '下一轮补齐测试',
                  rawJson: '{}',
                  createdAt: now,
                },
              ],
            },
          ],
          createdAt: now,
          updatedAt: now,
        },
      },
    }
    const messagesEl = document.createElement('section')

    createMessagesView({
      state: createTeamPageState(),
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [role],
      getCurrentMessages: () => [message],
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? 'AI 成员',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply: vi.fn(async () => undefined),
      stopRoleReply: vi.fn(async () => undefined),
      runCommand: vi.fn(async () => undefined),
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    }).renderMessages()

    expect(messagesEl.querySelector('.orchestration-message-label')?.textContent).toBe('编排 · 第 2 步 · 复核')
    expect(messagesEl.querySelector('.orchestration-review-summary')?.textContent).toContain('决策：不通过')
    expect(messagesEl.querySelector('.orchestration-review-summary')?.textContent).toContain('原因：还需要补充测试')
    expect(messagesEl.querySelector('.orchestration-review-summary')?.textContent).toContain('未通过：测试不足')
    expect(messagesEl.querySelector('.orchestration-review-summary')?.textContent).toContain('重试说明：下一轮补齐测试')
  })

  it('invalidates cached message nodes when orchestration metadata changes', () => {
    const now = Date.now()
    const chat: GroupChat = {
      id: 'chat-1',
      name: '群聊',
      mode: 'independent',
      roleIds: [],
      messageIds: ['msg-status'],
      nextMessageSeq: 2,
      status: 'ready',
      createdAt: now,
      updatedAt: now,
    }
    const message: GroupMessage = {
      id: 'msg-status',
      chatId: chat.id,
      seq: 1,
      type: 'system',
      content: '状态更新',
      orchestrationRunId: 'run-1',
      orchestrationRound: 1,
      orchestrationStageIndex: 0,
      orchestrationKind: 'status',
      createdAt: now,
      status: 'received',
    }
    const store: OpenTeamStore = {
      ...createDefaultStore(),
      currentChatId: chat.id,
      chatOrder: [chat.id],
      chatsById: { [chat.id]: chat },
      messagesById: { [message.id]: message },
    }
    const state = createTeamPageState()
    const messagesEl = document.createElement('section')
    const view = createMessagesView({
      state,
      getStore: () => store,
      messagesEl,
      getCurrentChat: () => chat,
      getCurrentRoles: () => [],
      getCurrentMessages: () => [message],
      emptyCard: () => document.createElement('div'),
      openAddPersonDialog: vi.fn(),
      messageTitle: message => message.roleName ?? 'AI 成员',
      focusRoleFrame: vi.fn(),
      insertMention: vi.fn(),
      setReference: vi.fn(),
      resyncMessageReply: vi.fn(async () => undefined),
      retryRoleReply: vi.fn(async () => undefined),
      stopRoleReply: vi.fn(async () => undefined),
      runCommand: vi.fn(async () => undefined),
      render: vi.fn(),
      showError: vi.fn(),
      showSuccess: vi.fn(),
      log: { warn: vi.fn() },
    })

    view.renderMessages()
    expect(messagesEl.querySelector('.orchestration-message-label')?.textContent).toBe('编排 · 第 1 步 · 状态')
    message.orchestrationStageIndex = 1
    view.renderMessages()

    expect(messagesEl.querySelector('.orchestration-message-label')?.textContent).toBe('编排 · 第 2 步 · 状态')
  })
})

function makeLongChatMessage(index: number, content = `reply ${index}`): GroupMessage {
  return {
    id: `msg-${index}`,
    chatId: 'chat-1',
    seq: index + 1,
    type: index % 2 ? 'assistant' : 'user',
    roleId: index % 2 ? 'role-1' : undefined,
    roleName: index % 2 ? '工程师' : undefined,
    content,
    contentFormat: 'markdown',
    // Every 10th message is more than five minutes after the previous one, so time dividers appear.
    createdAt: 1_700_000_000_000 + index * 60_000 + Math.floor(index / 10) * 10 * 60_000,
    status: 'received',
  }
}

function sameNodeCount(nodes: Element[], expected: Element[]): number {
  return expected.filter((node, index) => nodes[index] === node).length
}

function createLongChatView(messageCount: number) {
  const messages = Array.from({ length: messageCount }, (_, index) => makeLongChatMessage(index))
  const chat: GroupChat = {
    id: 'chat-1',
    name: '群聊',
    mode: 'independent',
    roleIds: ['role-1'],
    messageIds: messages.map(message => message.id),
    nextMessageSeq: messageCount + 1,
    status: 'ready',
    createdAt: 1,
    updatedAt: 1,
  }
  const role: GroupRole = {
    id: 'role-1',
    chatId: chat.id,
    name: '工程师',
    status: 'ready',
    contextCursor: 0,
    createdAt: 1,
    updatedAt: 1,
  }
  const store: OpenTeamStore = {
    ...createDefaultStore(),
    currentChatId: chat.id,
    chatOrder: [chat.id],
    chatsById: { [chat.id]: chat },
    rolesById: { [role.id]: role },
  }
  const messagesEl = document.createElement('section')
  document.body.append(messagesEl)
  const deps: Parameters<typeof createMessagesView>[0] = {
    state: createTeamPageState(),
    getStore: () => store,
    messagesEl,
    getCurrentChat: () => chat,
    getCurrentRoles: () => [role],
    getCurrentMessages: () => messages,
    emptyCard: () => document.createElement('div'),
    openAddPersonDialog: vi.fn(),
    messageTitle: message => message.roleName ?? 'AI 成员',
    focusRoleFrame: vi.fn(),
    insertMention: vi.fn(),
    setReference: vi.fn(),
    resyncMessageReply: vi.fn(async () => undefined),
    retryRoleReply: vi.fn(async () => undefined),
    stopRoleReply: vi.fn(async () => undefined),
    runCommand: vi.fn(async () => undefined),
    render: vi.fn(),
    showError: vi.fn(),
    showSuccess: vi.fn(),
    log: { warn: vi.fn() },
  }
  const view = createMessagesView(deps)
  return { messagesEl, messages, view, role, deps }
}
