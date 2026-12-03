// A desktop notification when a member waits for the user's answer (允许执行, one of the agent's
// actions, reading a page from a new site) while the OpenTeam tab is not in front, so a task does not
// sit waiting unseen. It goes away when the question leaves the page, answered or not. Clicking it
// brings the tab and group back (the reply notifications' click: same id prefix). The switch is the
// reply notifications' one (桌面通知).
import type { OpenTeamStore, PendingApproval } from '../group/types'
import { normalizeLanguage } from '../shared/i18n'
import { REPLY_NOTIFICATION_PREFIX } from './replyNotifications'

export interface ApprovalNotifierDependencies {
  loadStore(): Promise<OpenTeamStore>
  create(id: string, options: { type: 'basic'; iconUrl: string; title: string; message: string; requireInteraction?: boolean }): Promise<unknown>
  clear(id: string): Promise<unknown>
  // True when an OpenTeam tab is the active tab of a focused window, so the user can see the card.
  isTeamPageInView(): Promise<boolean>
  iconUrl: string
  log: { warn(event: string, details?: Record<string, unknown>): void }
}

export interface ApprovalNotificationContext {
  chatId: string
  roleId: string
}

export function approvalNotificationId(chatId: string, approvalId: string): string {
  return `${REPLY_NOTIFICATION_PREFIX}${chatId}:${approvalId}`
}

export function approvalNotificationText(store: OpenTeamStore, context: ApprovalNotificationContext, approval: Pick<PendingApproval, 'title'>): { title: string; message: string } {
  const en = normalizeLanguage(store.settings.language) === 'en'
  const group = store.chatsById[context.chatId]?.name ?? context.chatId
  const who = store.rolesById[context.roleId]?.name
  const title = en
    ? `${who ?? 'A member'} is waiting for you: ${group}`
    : `「${group}」里${who ? `「${who}」` : '有成员'}在等你决定`
  return { title, message: approval.title }
}

export function createApprovalNotifier(deps: ApprovalNotifierDependencies) {
  // Shown and not yet cleared, by approval id.
  const shown = new Map<string, string>()
  const settled = new Set<string>()

  async function show(context: ApprovalNotificationContext, approval: PendingApproval): Promise<boolean> {
    try {
      const store = await deps.loadStore()
      if (store.settings.replyNotifications === false) return false
      if (await deps.isTeamPageInView()) return false
      // Answered while this looked: nothing to show.
      if (settled.delete(approval.id)) return false
      const id = approvalNotificationId(context.chatId, approval.id)
      shown.set(approval.id, id)
      // Stays until answered: a question is not news that can pass unseen.
      await deps.create(id, { type: 'basic', iconUrl: deps.iconUrl, ...approvalNotificationText(store, context, approval), requireInteraction: true })
      // Answered while it was being shown.
      if (!shown.has(approval.id)) await deps.clear(id)
      return true
    } catch (error) {
      shown.delete(approval.id)
      deps.log.warn('approval-notification:failed', { error: error instanceof Error ? error.message : String(error) })
      return false
    }
  }

  return {
    asked(context: ApprovalNotificationContext, approval: PendingApproval): Promise<boolean> {
      return show(context, approval)
    },
    settled(_context: ApprovalNotificationContext, approvalId: string): void {
      const id = shown.get(approvalId)
      if (!id) {
        // Settled before show() decided: remember it briefly so it is not shown after.
        settled.add(approvalId)
        setTimeout(() => settled.delete(approvalId), 60_000)
        return
      }
      shown.delete(approvalId)
      deps.clear(id).catch(() => undefined)
    },
  }
}

export type ApprovalNotifier = ReturnType<typeof createApprovalNotifier>
