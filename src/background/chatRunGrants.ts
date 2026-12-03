// 这个群里都允许: a local agent member's tasks in its group may be allowed at once, so a group that
// works with it every day does not stop at each task for a click. The grant is the member's, in its
// own group only (GroupRole.runsAllowed), and for the agent and folder it was given for: a member
// moved to another agent or folder (or whose model now points elsewhere) is asked again. It ends
// with 收回执行许可 in the member's menu, with 清空聊天, and with changing the member's model. A copy
// of the group starts without it.
//
// It covers starting a task only. The agent's own actions (a command, an edit) are asked about as
// before, or let through for a project (projectRunGrants.ts).
import type { GroupRole, LocalAgentRunGrant, OpenTeamStore } from '../group/types'
import type { StoreMutationResult } from './storeAccess'

export interface ChatRunContext {
  chatId: string
  roleId: string
}

// Where the run would work: the member's agent and folder now.
export interface ChatRunTarget {
  agentId: string
  workspace: string
}

export type ChatRunAllowance = 'allowed' | 'can-allow'

// The member, when it is a member of that group.
function memberOf(store: OpenTeamStore, context: ChatRunContext): GroupRole | undefined {
  const role = store.rolesById[context.roleId]
  const chat = store.chatsById[context.chatId]
  if (!role || !chat || role.chatId !== chat.id || !chat.roleIds.includes(role.id)) return undefined
  return role
}

export function grantCovers(grant: LocalAgentRunGrant | undefined, target: ChatRunTarget): boolean {
  return Boolean(grant && grant.agentId === target.agentId && grant.workspace === target.workspace)
}

// Undefined: not a member of that group, so only this run can be allowed.
export function chatRunAllowance(store: OpenTeamStore, context: ChatRunContext, target: ChatRunTarget): ChatRunAllowance | undefined {
  const role = memberOf(store, context)
  if (!role) return undefined
  return grantCovers(role.runsAllowed, target) ? 'allowed' : 'can-allow'
}

// Inside a mutation. False when the member is not in that group.
export function allowChatRuns(store: OpenTeamStore, context: ChatRunContext, target: ChatRunTarget, now: number): boolean {
  const role = memberOf(store, context)
  if (!role) return false
  role.runsAllowed = { agentId: target.agentId, workspace: target.workspace, allowedAt: now }
  return true
}

// 收回执行许可. False when it had none.
export function revokeChatRuns(role: GroupRole): boolean {
  if (!role.runsAllowed) return false
  delete role.runsAllowed
  return true
}

export interface ChatRunGrantDependencies {
  loadStore(): Promise<OpenTeamStore>
  mutateStore<T>(mutator: (store: OpenTeamStore) => T | Promise<T>): Promise<StoreMutationResult<T>>
  broadcastStoreUpdated(store: OpenTeamStore): Promise<void> | void
  now(): number
  log?: { info(event: string, details?: Record<string, unknown>): void }
}

export function createChatRunGrants(deps: ChatRunGrantDependencies) {
  async function change(context: ChatRunContext, mutator: (store: OpenTeamStore) => boolean, event: string, details: Record<string, unknown> = {}): Promise<boolean> {
    const { store, result } = await deps.mutateStore(mutator)
    if (!result) return false
    deps.log?.info(event, { chatId: context.chatId, roleId: context.roleId, ...details })
    await deps.broadcastStoreUpdated(store)
    return true
  }
  return {
    async check(context: ChatRunContext, target: ChatRunTarget): Promise<ChatRunAllowance | undefined> {
      return chatRunAllowance(await deps.loadStore(), context, target)
    },
    allow(context: ChatRunContext, target: ChatRunTarget): Promise<boolean> {
      return change(context, store => allowChatRuns(store, context, target, deps.now()), 'chat-grant:runs-allowed', { agentId: target.agentId })
    },
    revoke(context: ChatRunContext): Promise<boolean> {
      return change(context, store => {
        const role = memberOf(store, context)
        return role ? revokeChatRuns(role) : false
      }, 'chat-grant:revoked')
    },
  }
}

export type ChatRunGrants = ReturnType<typeof createChatRunGrants>
