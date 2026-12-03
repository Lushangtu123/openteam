import { describe, expect, it, vi } from 'vitest'
import { createDefaultStore } from '../group/store'
import type { OpenTeamStore, PendingApproval } from '../group/types'
import { approvalNotificationText, createApprovalNotifier } from './approvalNotifications'
import { chatIdFromNotificationId } from './replyNotifications'

function setup(options: { inView?: boolean; off?: boolean; language?: string } = {}) {
  const store: OpenTeamStore = createDefaultStore()
  store.chatsById.c = { id: 'c', name: '评审群', mode: 'collaborative', roleIds: ['dev'], messageIds: [], nextMessageSeq: 1, status: 'running', createdAt: 1, updatedAt: 1 }
  store.rolesById.dev = { id: 'dev', chatId: 'c', name: '程序员', modelSource: 'external', status: 'thinking', contextCursor: 0, createdAt: 1, updatedAt: 1 }
  if (options.off) store.settings.replyNotifications = false
  store.settings.language = (options.language ?? 'zh-CN') as OpenTeamStore['settings']['language']
  const create = vi.fn(async () => undefined)
  const clear = vi.fn(async () => true)
  const notifier = createApprovalNotifier({
    loadStore: async () => store,
    create,
    clear,
    isTeamPageInView: async () => options.inView ?? false,
    iconUrl: 'icon.png',
    log: { warn: vi.fn() },
  })
  return { notifier, create, clear, store }
}

const context = { chatId: 'c', roleId: 'dev' }
const approval: PendingApproval = { id: 'approval-1', kind: 'run', title: '「程序员」要在 /Users/me/app 里执行这项任务', options: [], createdAt: 1 }

describe('approval notifications', () => {
  it('tells the user a member waits, while OpenTeam is not in front, and clears it once answered', async () => {
    const { notifier, create, clear } = setup()
    expect(await notifier.asked(context, approval)).toBe(true)
    expect(create).toHaveBeenCalledWith('openteam-replies:c:approval-1', { type: 'basic', iconUrl: 'icon.png', title: '「评审群」里「程序员」在等你决定', message: approval.title, requireInteraction: true })
    // Clicking it opens the group.
    expect(chatIdFromNotificationId('openteam-replies:c:approval-1')).toBe('c')
    notifier.settled(context, 'approval-1')
    expect(clear).toHaveBeenCalledWith('openteam-replies:c:approval-1')
  })

  it('stays quiet while the page is in view, or when notifications are off', async () => {
    const inView = setup({ inView: true })
    expect(await inView.notifier.asked(context, approval)).toBe(false)
    const off = setup({ off: true })
    expect(await off.notifier.asked(context, approval)).toBe(false)
    expect(inView.create).not.toHaveBeenCalled()
    expect(off.create).not.toHaveBeenCalled()
    inView.notifier.settled(context, 'approval-1')
    expect(inView.clear).not.toHaveBeenCalled()
  })

  it('does not show a question answered while it was being shown, or leave one up', async () => {
    const before = setup()
    const asked = before.notifier.asked(context, approval)
    before.notifier.settled(context, 'approval-1')
    expect(await asked).toBe(false)
    expect(before.create).not.toHaveBeenCalled()

    const during = setup()
    let finishCreate = () => {}
    during.create.mockImplementationOnce(() => new Promise<undefined>(resolve => { finishCreate = () => resolve(undefined) }))
    const showing = during.notifier.asked(context, approval)
    await vi.waitFor(() => expect(during.create).toHaveBeenCalled())
    during.notifier.settled(context, 'approval-1')
    finishCreate()
    await showing
    expect(during.clear).toHaveBeenCalledWith('openteam-replies:c:approval-1')
  })

  it('names the group and the member in English too', () => {
    const { store } = setup({ language: 'en' })
    expect(approvalNotificationText(store, context, approval).title).toBe('程序员 is waiting for you: 评审群')
    expect(approvalNotificationText(store, { chatId: 'c', roleId: 'gone' }, approval).title).toBe('A member is waiting for you: 评审群')
  })
})
