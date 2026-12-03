import { forgetLibrarySent } from '../group/groupLibrary'
import { forgetHandbookSent } from '../group/teamHandbooks'
import { forgetMemorySent } from '../group/memoryPrompt'
import { copyMemoryForChat, deleteMemoryForChat } from '../group/memoryStore'
import { chatSiteLabel, isChatSite } from '../group/chatSites'
import { MAX_TEAM_HANDBOOKS, readTeamHandbook } from '../group/teamHandbooks'
import { createGroupRole, createGroupRolesBatch, type GroupRoleBatchInput } from '../group/roleTemplates'
import { planTeamRounds, readTeamFormation, splitPositions, TEAM_MAX_COPIES_PER_MODEL, TEAM_MAX_MEMBERS, TEAM_MAX_TEMPLATES, TEAM_MIN_MEMBERS, teamModelKey, teamTemplateFromChat } from '../group/teamFormation'
import { applyCollaborationStyle, isCollaborationStyle, readNewChatCollaboration } from '../group/collaboration'
import { isRoomMode, switchChatMode } from '../group/chatMode'
import type { GroupChat, GroupMessage, GroupRole, OpenTeamStore, OrchestrationFlow, OrchestrationStage, RoomMode } from '../group/types'
import type { BackgroundMessageRoute } from './messageRouter'
import { messageTabId, type RuntimeMessage } from './runtimeClient'
import type { RuntimeFrameRegistry } from './runtimeFrames'
import { mutateStore, requireChat } from './storeAccess'

const TEAM_MEMBERS_JOINING_MAX = 6

export const CHAT_ROUTE_TYPES = [
  'GROUP_CHAT_CREATE',
  'GROUP_TEAM_CREATE',
  'GROUP_TEAM_JOIN',
  'GROUP_TEAM_HANDBOOK_SAVE',
  'GROUP_TEAM_TEMPLATE_SAVE',
  'GROUP_TEAM_TEMPLATE_DELETE',
  'GROUP_CHAT_DUPLICATE',
  'GROUP_CHAT_SWITCH',
  'GROUP_CHAT_UPDATE',
  'GROUP_CHAT_DELETE',
  'GROUP_CHATS_DELETE',
  'GROUP_CHAT_CLEAR_MESSAGES',
  'GROUP_CHAT_CLOSE',
  'GROUP_CHAT_MARK_READ',
] as const

export interface ChatHandlersDependencies {
  broadcastStoreUpdated(store: OpenTeamStore, excludeTabId?: number): Promise<void> | void
  getChatStatusFromRoles(store: OpenTeamStore, chat: GroupChat): GroupChat['status']
  log: {
    info(event: string, details?: Record<string, unknown>): void
    warn(event: string, details?: Record<string, unknown>): void
  }
  newId(prefix: string): string
  now(): number
  runtimeFrames: Pick<RuntimeFrameRegistry, 'removeRole'>
  imageAttachments?: {
    deleteByMessageIds(messageIds: string[]): Promise<void>
    deleteByChatId(chatId: string): Promise<void>
  }
}

export function createChatHandlers(deps: ChatHandlersDependencies): BackgroundMessageRoute[] {
  const handleHandbookSave = async (message: RuntimeMessage) => {
    const { store, result } = await mutateStore(store => {
      const name = requireString(message.name, '请填写手册名称')
      const handbooks = store.settings.teamHandbooks ?? []
      const existing = handbooks.find(item => item.name === name)
      const handbook = readTeamHandbook({ id: existing?.id ?? deps.newId('handbook'), name, content: message.content })
      if (!handbook) throw new Error('手册无效：名称最多 100 字，内容不能为空且最多 256K 字符')
      if (!existing && handbooks.length >= MAX_TEAM_HANDBOOKS) throw new Error(`最多保存 ${MAX_TEAM_HANDBOOKS} 本手册`)
      store.settings.teamHandbooks = [...handbooks.filter(item => item.id !== handbook.id), handbook]
      return handbook
    })
    await deps.broadcastStoreUpdated(store)
    return { ok: true, handbook: result, store }
  }

  const handleChatCreate = async (message: RuntimeMessage) => {
    const { store, result } = await mutateStore(store => createChat(store, message, deps))
    await deps.broadcastStoreUpdated(store)
    return { ok: true, chat: result, store }
  }

  // A group built around a task: its members are AIs that will pick their own positions.
  const handleTeamCreate = async (message: RuntimeMessage) => {
    const { store, result } = await mutateStore(store => createTeam(store, message, deps))
    deps.log.info('team-create:stored', { chatId: result.chat.id, roleIds: result.roles.map(role => role.id), rounds: result.chat.teamFormation?.rounds.length })
    await deps.broadcastStoreUpdated(store)
    return { ok: true, chat: result.chat, roles: result.roles, store }
  }

  // 添加成员 → 新成员自己认领: AIs join a group that has members, and claim positions as a team does.
  const handleTeamJoin = async (message: RuntimeMessage) => {
    const { store, result } = await mutateStore(store => joinTeam(store, message, deps))
    deps.log.info('team-join:stored', { chatId: result.chat.id, roleIds: result.roles.map(role => role.id) })
    await deps.broadcastStoreUpdated(store)
    return { ok: true, chat: result.chat, roles: result.roles, store }
  }

  const handleTeamTemplateSave = async (message: RuntimeMessage) => {
    const { store, result } = await mutateStore(store => {
      const chat = requireChat(store, message.chatId)
      if (!chat.teamFormation) throw new Error('只有按任务组队的群聊可以存为团队')
      const template = teamTemplateFromChat(store, chat, readOptionalString(message.name) ?? chat.name, deps.newId('team'), deps.now())
      const templates = store.settings.teamTemplates ?? []
      if (templates.length >= TEAM_MAX_TEMPLATES) throw new Error(`最多保存 ${TEAM_MAX_TEMPLATES} 个团队，请先删掉一个`)
      store.settings.teamTemplates = [...templates, template]
      return template
    })
    deps.log.info('team-template:saved', { templateId: result.id, members: result.members.length })
    await deps.broadcastStoreUpdated(store)
    return { ok: true, template: result, store }
  }

  const handleTeamTemplateDelete = async (message: RuntimeMessage) => {
    const templateId = requireString(message.templateId, '缺少团队 ID')
    const { store } = await mutateStore(store => {
      const templates = (store.settings.teamTemplates ?? []).filter(template => template.id !== templateId)
      if (templates.length > 0) store.settings.teamTemplates = templates
      else delete store.settings.teamTemplates
    })
    await deps.broadcastStoreUpdated(store)
    return { ok: true, store }
  }

  const handleChatDuplicate = async (message: RuntimeMessage) => {
    const { store, result } = await mutateStore(store => duplicateChat(store, message.chatId, deps))
    deps.log.info('chat-duplicate:stored', { sourceChatId: message.chatId, chatId: result.chat.id, roleCount: result.roles.length })
    await deps.broadcastStoreUpdated(store)
    return { ok: true, chat: result.chat, roles: result.roles, store }
  }

  const handleChatSwitch = async (message: RuntimeMessage, sender: chrome.runtime.MessageSender) => {
    const { store } = await mutateStore(store => {
      const chat = requireChat(store, message.chatId)
      store.currentChatId = chat.id
      markChatRead(store, chat)
      chat.updatedAt = deps.now()
    })
    await deps.broadcastStoreUpdated(store, messageTabId(message, sender))
    return { ok: true, store }
  }

  const handleChatUpdate = async (message: RuntimeMessage) => {
    const patch = isRecord(message.patch) ? message.patch : message
    const timestamp = deps.now()
    const { store, result } = await mutateStore(store => {
      const chat = requireChat(store, message.chatId)
      const patchKeys: string[] = []

      if (patch.name !== undefined) {
        const name = requireString(patch.name, '群聊名称不能为空')
        chat.name = name
        patchKeys.push('name')
      }

      if (patch.description !== undefined) {
        const description = readOptionalString(patch.description)
        if (description) {
          chat.description = description
        } else {
          delete chat.description
        }
        patchKeys.push('description')
      }

      // 独立专家 ⇄ 协作群聊, not while members answer (src/group/chatMode.ts).
      if (patch.mode !== undefined) {
        if (!isRoomMode(patch.mode)) throw new Error('群聊模式无效')
        if (switchChatMode(store, chat, patch.mode)) patchKeys.push('mode')
      }

      if (patch.requireManualMention !== undefined) {
        chat.requireManualMention = !!patch.requireManualMention
        patchKeys.push('requireManualMention')
      }

      if (patch.pinned !== undefined) {
        if (patch.pinned) chat.pinned = true
        else delete chat.pinned
        patchKeys.push('pinned')
      }

      // No memory items are sent to this chat's members.
      if (patch.memoryDisabled !== undefined) {
        if (patch.memoryDisabled) chat.memoryDisabled = true
        else delete chat.memoryDisabled
        patchKeys.push('memoryDisabled')
      }

      // How members answer a message to several of them; 轮流讨论 and 互相审 are never both on.
      if (isCollaborationStyle(patch.collaborationStyle)) {
        applyCollaborationStyle(chat, patch.collaborationStyle)
        patchKeys.push('collaborationStyle')
      } else if (patch.discussionMode !== undefined) {
        applyCollaborationStyle(chat, patch.discussionMode ? 'turns' : chat.crossReview ? 'review' : 'parallel')
        patchKeys.push('discussionMode')
      }

      if (patch.teamFormation === null) {
        delete chat.teamFormation
        patchKeys.push('teamFormation')
      } else if (patch.teamFormation !== undefined) {
        const formation = readTeamFormation({ ...chat.teamFormation, ...(isRecord(patch.teamFormation) ? patch.teamFormation : {}) }, timestamp)
        if (!formation) throw new Error('组队信息无效')
        chat.teamFormation = formation
        patchKeys.push('teamFormation')
      }

      // A 网站自检 group the user changed stays when 定时自检 runs again (src/group/siteCheck.ts).
      if (chat.siteCheck && patchKeys.length > 0) chat.siteCheck.kept = true

      // Pinning moves a group in the list without being news in it.
      if (patchKeys.some(key => key !== 'pinned')) chat.updatedAt = timestamp
      return { chat, patchKeys }
    })
    deps.log.info('chat-update:stored', { chatId: result.chat.id, patchKeys: result.patchKeys })
    await deps.broadcastStoreUpdated(store)
    return { ok: true, chat: result.chat, store }
  }

  // A group and everything that belongs to it: its members (and their frames), messages, the
  // memory items saved for it and its members (items for every group stay), and its read state.
  const removeChatFromStore = (store: OpenTeamStore, chat: GroupChat) => {
    const roleIds = [...chat.roleIds]
    const messageIds = [...chat.messageIds]
    for (const roleId of roleIds) {
      delete store.rolesById[roleId]
      deps.runtimeFrames.removeRole(chat.id, roleId)
    }
    for (const messageId of messageIds) delete store.messagesById[messageId]
    const memoryItemCount = deleteMemoryForChat(store, chat.id, roleIds)
    if (store.libraryByChatId?.[chat.id]) delete store.libraryByChatId[chat.id]

    store.chatOrder = store.chatOrder.filter(id => id !== chat.id)
    delete store.chatsById[chat.id]
    if (store.currentChatId === chat.id) store.currentChatId = store.chatOrder[0]
    if (store.viewState?.chatReadSeqById) delete store.viewState.chatReadSeqById[chat.id]
    if (store.viewState?.chatHasNewMessageById) delete store.viewState.chatHasNewMessageById[chat.id]
    return { chatId: chat.id, roleIds, messageIds, memoryItemCount }
  }

  // Images live outside the store; a failure to remove them leaves the group deleted.
  const deleteChatImages = async (chatId: string) => {
    try {
      await deps.imageAttachments?.deleteByChatId(chatId)
    } catch (error) {
      deps.log.warn('chat-delete:image-cleanup-failed', { chatId, error: error instanceof Error ? error.message : String(error) })
    }
  }

  const handleChatDelete = async (message: RuntimeMessage) => {
    const chatId = requireString(message.chatId, '缺少群聊 ID')
    const { store, result } = await mutateStore(store => removeChatFromStore(store, requireChat(store, chatId)))
    await deleteChatImages(result.chatId)
    deps.log.info('chat-delete:stored', { chatId: result.chatId, roleCount: result.roleIds.length, messageCount: result.messageIds.length, memoryItemCount: result.memoryItemCount })
    await deps.broadcastStoreUpdated(store)
    return { ok: true, chatId: result.chatId, store }
  }

  // Several groups in one update and one broadcast. A group already gone is skipped.
  const handleChatsDelete = async (message: RuntimeMessage) => {
    const chatIds = Array.isArray(message.chatIds) ? [...new Set(message.chatIds.filter((id): id is string => typeof id === 'string' && id.length > 0))] : []
    if (chatIds.length === 0) throw new Error('没有选中要删除的群聊')
    const { store, result } = await mutateStore(store => chatIds
      .map(chatId => store.chatsById[chatId])
      .filter((chat): chat is GroupChat => Boolean(chat))
      .map(chat => removeChatFromStore(store, chat)))
    for (const removed of result) await deleteChatImages(removed.chatId)
    const memoryItemCount = result.reduce((total, removed) => total + removed.memoryItemCount, 0)
    deps.log.info('chats-delete:stored', { chatCount: result.length, memoryItemCount })
    await deps.broadcastStoreUpdated(store)
    return { ok: true, deleted: result.length, chatIds: result.map(removed => removed.chatId), memoryItemCount, store }
  }

  const handleChatClearMessages = async (message: RuntimeMessage) => {
    const chatId = requireString(message.chatId, '缺少群聊 ID')
    const timestamp = deps.now()
    const { store, result } = await mutateStore(store => {
      const chat = requireChat(store, chatId)
      const roleIds = [...chat.roleIds]
      const messageIds = [...chat.messageIds]

      for (const messageId of messageIds) delete store.messagesById[messageId]
      chat.messageIds = []
      chat.nextMessageSeq = 1
      chat.updatedAt = timestamp

      for (const roleId of roleIds) {
        const role = store.rolesById[roleId]
        if (!role) continue
        deps.runtimeFrames.removeRole(chat.id, role.id)
        role.status = 'loading'
        role.contextCursor = 0
        // Its site conversation starts over: it holds no memory items any more.
        forgetMemorySent(role)
        forgetLibrarySent(role)
        forgetHandbookSent(role)
        // A local agent's conversation in its app starts over too, and its tasks are asked about
        // again (这个群里都允许).
        delete role.localAgentConversation
        delete role.runsAllowed
        role.updatedAt = timestamp
        delete role.geminiConversationId
        delete role.geminiConversationUrl
        delete role.lastPromptMessageId
        delete role.replyAttemptId
      }

      chat.status = roleIds.length > 0 ? 'initializing' : 'draft'
      markChatRead(store, chat)
      return { chatId: chat.id, roleIds, messageIds }
    })
    try {
      await deps.imageAttachments?.deleteByMessageIds(result.messageIds)
    } catch (error) {
      deps.log.warn('chat-clear-messages:image-cleanup-failed', {
        chatId: result.chatId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
    deps.log.info('chat-clear-messages:stored', { chatId: result.chatId, roleCount: result.roleIds.length, messageCount: result.messageIds.length })
    await deps.broadcastStoreUpdated(store)
    return { ok: true, chatId: result.chatId, store }
  }

  const handleChatClose = async (message: RuntimeMessage) => {
    const chatId = requireString(message.chatId, '缺少群聊 ID')
    const timestamp = deps.now()
    const { store, result } = await mutateStore(store => {
      const chat = requireChat(store, chatId)
      const roleIds = [...chat.roleIds]

      for (const roleId of roleIds) {
        const role = store.rolesById[roleId]
        if (!role) continue
        deps.runtimeFrames.removeRole(chat.id, role.id)
        // A member waiting for a reply stays so, and keeps its time: how long it has waited decides
        // when it may be sent to again.
        if (role.status === 'thinking') continue
        role.status = 'loading'
        role.updatedAt = timestamp
      }
      chat.status = deps.getChatStatusFromRoles(store, chat)
      chat.updatedAt = timestamp
      return { chatId: chat.id, roleIds }
    })
    deps.log.info('chat-close:stored', { chatId: result.chatId, roleCount: result.roleIds.length })
    await deps.broadcastStoreUpdated(store)
    return { ok: true, chatId: result.chatId, store }
  }

  const handleChatMarkRead = async (message: RuntimeMessage) => {
    const { store } = await mutateStore(store => {
      const chat = requireChat(store, message.chatId)
      markChatRead(store, chat)
    })
    await deps.broadcastStoreUpdated(store)
    return { ok: true, store }
  }

  return [
    { type: 'GROUP_CHAT_CREATE', handler: handleChatCreate },
    { type: 'GROUP_TEAM_CREATE', handler: handleTeamCreate },
    { type: 'GROUP_TEAM_JOIN', handler: handleTeamJoin },
    { type: 'GROUP_TEAM_HANDBOOK_SAVE', handler: handleHandbookSave },
    { type: 'GROUP_TEAM_TEMPLATE_SAVE', handler: handleTeamTemplateSave },
    { type: 'GROUP_TEAM_TEMPLATE_DELETE', handler: handleTeamTemplateDelete },
    { type: 'GROUP_CHAT_DUPLICATE', handler: handleChatDuplicate },
    { type: 'GROUP_CHAT_SWITCH', handler: handleChatSwitch },
    { type: 'GROUP_CHAT_UPDATE', handler: handleChatUpdate },
    { type: 'GROUP_CHAT_DELETE', handler: handleChatDelete },
    { type: 'GROUP_CHATS_DELETE', handler: handleChatsDelete },
    { type: 'GROUP_CHAT_CLEAR_MESSAGES', handler: handleChatClearMessages },
    { type: 'GROUP_CHAT_CLOSE', handler: handleChatClose },
    { type: 'GROUP_CHAT_MARK_READ', handler: handleChatMarkRead },
  ]
}

function createChat(store: OpenTeamStore, message: RuntimeMessage, deps: ChatHandlersDependencies): GroupChat {
  const timestamp = deps.now()
  const name = typeof message.name === 'string' && message.name.trim() ? message.name.trim() : '新群聊'
  const description = readOptionalString(message.description)
  const chat: GroupChat = {
    id: deps.newId('chat'),
    name,
    ...(description ? { description } : {}),
    mode: readRoomMode(message.mode, store.settings.defaultMode),
    roleIds: [],
    messageIds: [],
    nextMessageSeq: 1,
    status: 'initializing',
    requireManualMention: true,
    createdAt: timestamp,
    updatedAt: timestamp,
  }
  // How its members work together, chosen when it is made (协作 groups); remembered for the next one.
  const collaboration = readNewChatCollaboration(message.collaboration)
  if (collaboration && chat.mode === 'collaborative') {
    applyCollaborationStyle(chat, collaboration.style)
    chat.requireManualMention = !collaboration.replyAll
    store.settings.newChatCollaboration = collaboration
  }

  store.chatsById[chat.id] = chat
  store.chatOrder.unshift(chat.id)
  store.currentChatId = chat.id

  const createdRoles: GroupRole[] = []
  const roles = Array.isArray(message.roles) ? message.roles : []
  for (const input of roles) {
    if (!isRecord(input)) continue
    const role = createGroupRole(store, {
      chatId: chat.id,
      templateId: readOptionalString(input.roleTemplateId) ?? readOptionalString(input.templateId),
      name: readOptionalString(input.name),
      description: readOptionalString(input.description),
      systemPrompt: readOptionalString(input.systemPrompt),
    }, deps.newId('role'), timestamp)
    createdRoles.push(role)
  }

  appendWelcomeMessage(store, chat, createdRoles[0], readOptionalString(message.welcomeMessage), deps, timestamp)
  chat.status = chat.roleIds.length > 0 ? 'initializing' : 'draft'
  return chat
}

function selectTeamHandbook(store: OpenTeamStore, chat: GroupChat, rawId: unknown): void {
  const id = readOptionalString(rawId)
  if (!id) return
  const handbook = readTeamHandbook(store.settings.teamHandbooks?.find(item => item.id === id))
  if (!handbook) throw new Error('找不到所选执行手册，请重新选择')
  chat.executionHandbook = { ...handbook }
}

function createTeam(store: OpenTeamStore, message: RuntimeMessage, deps: ChatHandlersDependencies): { chat: GroupChat; roles: GroupRole[] } {
  const templateId = readOptionalString(message.templateId)
  if (templateId) return createTeamFromTemplate(store, message, templateId, deps)
  const task = requireString(message.task, '请先写下要做的事')
  const members = (Array.isArray(message.members) ? message.members : []).map(member => readTeamMember(store, member))
  if (members.length < TEAM_MIN_MEMBERS || members.length > TEAM_MAX_MEMBERS) throw new Error(`请选择 ${TEAM_MIN_MEMBERS}–${TEAM_MAX_MEMBERS} 位队员`)
  const copies = new Map<string, number>()
  for (const member of members) {
    const count = (copies.get(member.key) ?? 0) + 1
    if (count > TEAM_MAX_COPIES_PER_MODEL) throw new Error(`同一个 AI 最多加 ${TEAM_MAX_COPIES_PER_MODEL} 位`)
    copies.set(member.key, count)
  }

  const name = readOptionalString(message.name) ?? (task.length > 20 ? `${task.slice(0, 20)}…` : task)
  const chat = createChat(store, { type: 'GROUP_CHAT_CREATE', name, mode: 'collaborative', collaboration: message.collaboration }, deps)
  selectTeamHandbook(store, chat, message.handbookId)
  // Named after their model until they pick a position: "Claude", "Claude2" (names cannot hold spaces).
  const seen = new Map<string, number>()
  const items: GroupRoleBatchInput[] = members.map(member => {
    const label = member.label.replace(/[\s@]+/g, '') || 'AI'
    const index = (seen.get(label) ?? 0) + 1
    seen.set(label, index)
    return {
      source: 'temporary',
      createdBy: 'team-formation',
      name: index > 1 ? `${label}${index}` : label,
      systemPrompt: '',
      modelSource: member.modelSource,
      ...(member.chatSite ? { chatSite: member.chatSite } : {}),
      ...(member.externalModelId ? { externalModelId: member.externalModelId } : {}),
    }
  })
  const roles = createGroupRolesBatch(store, chat.id, items, () => deps.newId('role'), deps.now())
  const requiredPositions = Array.isArray(message.requiredPositions)
    ? message.requiredPositions.filter((item): item is string => typeof item === 'string')
    : splitPositions(readOptionalString(message.requiredPositions) ?? '')
  chat.teamFormation = readTeamFormation({
    task,
    requiredPositions,
    status: 'checking',
    rounds: planTeamRounds(roles.map(role => ({ roleId: role.id, modelKey: teamModelKey(role) }))),
    nextRound: 0,
    invitationIds: [],
    createdAt: deps.now(),
  }, deps.now())
  chat.status = 'initializing'
  return { chat, roles }
}

// New AIs in a group that has members: named after their model until they choose, invited round by
// round like a new team's, with the members already there counted as positions taken.
function joinTeam(store: OpenTeamStore, message: RuntimeMessage, deps: ChatHandlersDependencies): { chat: GroupChat; roles: GroupRole[] } {
  const chat = requireChat(store, message.chatId)
  if (chat.teamFormation && chat.teamFormation.status !== 'confirmed') throw new Error('这个群还在分工，等确认后再加人')
  const task = requireString(message.task, '请先写下要做的事')
  const members = (Array.isArray(message.members) ? message.members : []).map(member => readTeamMember(store, member))
  if (members.length < 1 || members.length > TEAM_MEMBERS_JOINING_MAX) throw new Error(`请选择 1–${TEAM_MEMBERS_JOINING_MAX} 位新成员`)
  const taken = new Set(chat.roleIds.map(roleId => store.rolesById[roleId]?.name.toLowerCase()).filter(Boolean))
  const items: GroupRoleBatchInput[] = members.map(member => {
    const label = member.label.replace(/[\s@]+/g, '') || 'AI'
    let name = label
    for (let index = 2; taken.has(name.toLowerCase()); index += 1) name = `${label}${index}`
    taken.add(name.toLowerCase())
    return {
      source: 'temporary',
      createdBy: 'team-formation',
      name,
      systemPrompt: '',
      modelSource: member.modelSource,
      ...(member.chatSite ? { chatSite: member.chatSite } : {}),
      ...(member.externalModelId ? { externalModelId: member.externalModelId } : {}),
    }
  })
  const roles = createGroupRolesBatch(store, chat.id, items, () => deps.newId('role'), deps.now())
  chat.teamFormation = readTeamFormation({
    task,
    requiredPositions: [],
    status: 'checking',
    rounds: planTeamRounds(roles.map(role => ({ roleId: role.id, modelKey: teamModelKey(role) }))),
    nextRound: 0,
    invitationIds: [],
    joiningRoleIds: roles.map(role => role.id),
    createdAt: deps.now(),
  }, deps.now())
  chat.updatedAt = deps.now()
  return { chat, roles }
}

// The saved line-up with its positions and personas. The members can start at once, or be asked to
// choose again from the role card.
function createTeamFromTemplate(store: OpenTeamStore, message: RuntimeMessage, templateId: string, deps: ChatHandlersDependencies): { chat: GroupChat; roles: GroupRole[] } {
  const template = store.settings.teamTemplates?.find(item => item.id === templateId)
  if (!template) throw new Error('找不到这个团队')
  for (const member of template.members) {
    if (member.modelSource === 'external' && !store.settings.externalModelsById[member.externalModelId ?? '']) throw new Error(`「${member.name}」用的外部模型已经删除，无法使用这个团队`)
  }
  const task = readOptionalString(message.task) ?? template.task
  if (!task) throw new Error('请先写下要做的事')
  const chat = createChat(store, { type: 'GROUP_CHAT_CREATE', name: readOptionalString(message.name) ?? template.name, mode: 'collaborative', collaboration: message.collaboration }, deps)
  selectTeamHandbook(store, chat, message.handbookId)
  const roles = createGroupRolesBatch(store, chat.id, template.members.map(member => ({
    source: 'temporary',
    createdBy: 'team-formation',
    name: member.name,
    ...(member.description ? { description: member.description } : {}),
    systemPrompt: member.systemPrompt ?? '',
    modelSource: member.modelSource,
    ...(member.chatSite ? { chatSite: member.chatSite } : {}),
    ...(member.externalModelId ? { externalModelId: member.externalModelId } : {}),
    ...(member.avatarColor ? { avatarColor: member.avatarColor } : {}),
    ...(member.avatarText ? { avatarText: member.avatarText } : {}),
    ...(member.avatarImage ? { avatarImage: member.avatarImage } : {}),
    ...(member.userNamed ? { userNamed: true } : {}),
    ...(member.teamPosition ? { teamPosition: member.teamPosition } : {}),
  })), () => deps.newId('role'), deps.now())
  chat.teamFormation = readTeamFormation({
    task,
    requiredPositions: [],
    status: 'checking',
    preset: true,
    rounds: planTeamRounds(roles.map(role => ({ roleId: role.id, modelKey: teamModelKey(role) }))),
    nextRound: 0,
    invitationIds: [],
    createdAt: deps.now(),
  }, deps.now())
  chat.status = 'initializing'
  return { chat, roles }
}

function readTeamMember(store: OpenTeamStore, value: unknown): { key: string; label: string; modelSource: 'site' | 'external'; chatSite?: GroupRole['chatSite']; externalModelId?: string } {
  if (!isRecord(value)) throw new Error('队员无效')
  if (value.modelSource === 'external') {
    const externalModelId = requireString(value.externalModelId, '缺少外部模型')
    const model = store.settings.externalModelsById[externalModelId]
    if (!model) throw new Error('找不到这个外部模型')
    return { key: `external:${externalModelId}`, label: model.name, modelSource: 'external', externalModelId }
  }
  if (!isChatSite(value.chatSite)) throw new Error('队员的站点无效')
  return { key: `site:${value.chatSite}`, label: chatSiteLabel(value.chatSite), modelSource: 'site', chatSite: value.chatSite }
}

function appendWelcomeMessage(
  store: OpenTeamStore,
  chat: GroupChat,
  role: GroupRole | undefined,
  content: string | undefined,
  deps: ChatHandlersDependencies,
  timestamp: number,
): void {
  if (!content) return
  const welcome: GroupMessage = {
    id: deps.newId('msg'),
    chatId: chat.id,
    seq: chat.nextMessageSeq,
    type: role ? 'assistant' : 'system',
    content,
    contentFormat: 'markdown',
    ...(role ? { roleId: role.id, roleName: role.name } : {}),
    createdAt: timestamp,
    status: 'received',
  }
  store.messagesById[welcome.id] = welcome
  chat.messageIds.push(welcome.id)
  chat.nextMessageSeq += 1
  markChatRead(store, chat)
}

export function duplicateChat(store: OpenTeamStore, sourceChatId: unknown, deps: ChatHandlersDependencies): { chat: GroupChat; roles: GroupRole[] } {
  const timestamp = deps.now()
  const sourceChat = requireChat(store, sourceChatId)
  const chat: GroupChat = {
    id: deps.newId('chat'),
    name: duplicatedChatName(store, sourceChat.name),
    ...(sourceChat.description ? { description: sourceChat.description } : {}),
    ...(sourceChat.executionHandbook ? { executionHandbook: { ...sourceChat.executionHandbook } } : {}),
    mode: sourceChat.mode,
    roleIds: [],
    messageIds: [],
    nextMessageSeq: 1,
    status: sourceChat.roleIds.length > 0 ? 'initializing' : 'draft',
    requireManualMention: sourceChat.requireManualMention,
    ...(sourceChat.discussionMode ? { discussionMode: true } : {}),
    ...(sourceChat.crossReview ? { crossReview: true } : {}),
    ...(sourceChat.memoryDisabled ? { memoryDisabled: true } : {}),
    createdAt: timestamp,
    updatedAt: timestamp,
  }
  const roles: GroupRole[] = []
  const roleIdMap = new Map<string, string>()

  store.chatsById[chat.id] = chat
  store.chatOrder.unshift(chat.id)
  store.currentChatId = chat.id
  // The copy has the library too, as documents of its own.
  const library = store.libraryByChatId?.[sourceChat.id]
  if (library?.length) store.libraryByChatId = { ...store.libraryByChatId, [chat.id]: library.map(doc => ({ ...doc, id: deps.newId('library-doc') })) }

  for (const sourceRoleId of sourceChat.roleIds) {
    const sourceRole = store.rolesById[sourceRoleId]
    if (!sourceRole) continue

    const template = sourceRole.templateId ? store.roleTemplatesById[sourceRole.templateId] : undefined
    const effectiveModelSource = sourceRole.modelSource ?? template?.defaultModelSource ?? 'site'
    const effectiveChatSite = effectiveModelSource === 'external'
      ? undefined
      : (sourceRole.chatSite ?? template?.defaultChatSite ?? store.settings.defaultChatSite)
    const effectiveExternalModelId = effectiveModelSource === 'external'
      ? (sourceRole.externalModelId ?? template?.defaultExternalModelId)
      : undefined

    const role: GroupRole = {
      id: deps.newId('role'),
      chatId: chat.id,
      ...(sourceRole.templateId ? { templateId: sourceRole.templateId } : {}),
      name: sourceRole.name,
      ...(sourceRole.description ? { description: sourceRole.description } : {}),
      ...(sourceRole.systemPrompt ? { systemPrompt: sourceRole.systemPrompt } : {}),
      ...(sourceRole.avatarColor ? { avatarColor: sourceRole.avatarColor } : {}),
      ...(sourceRole.avatarText ? { avatarText: sourceRole.avatarText } : {}),
      ...(sourceRole.avatarImage ? { avatarImage: sourceRole.avatarImage } : {}),
      ...(sourceRole.userNamed ? { userNamed: true } : {}),
      ...(sourceRole.teamPosition ? { teamPosition: sourceRole.teamPosition } : {}),
      modelSource: effectiveModelSource,
      ...(effectiveChatSite ? { chatSite: effectiveChatSite } : {}),
      ...(effectiveExternalModelId ? { externalModelId: effectiveExternalModelId } : {}),
      status: 'pending',
      contextCursor: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
    }
    store.rolesById[role.id] = role
    chat.roleIds.push(role.id)
    roles.push(role)
    roleIdMap.set(sourceRole.id, role.id)
  }

  const sourceFlowIds = store.orchestrationFlowOrderByChatId[sourceChat.id] ?? []
  if (sourceFlowIds.length > 0) {
    const newFlowIds: string[] = []
    for (const sourceFlowId of sourceFlowIds) {
      const sourceFlow = store.orchestrationFlowsById[sourceFlowId]
      if (!sourceFlow) continue

      const newFlowId = deps.newId('flow')
      const newFlow = duplicateOrchestrationFlow(sourceFlow, newFlowId, chat.id, roleIdMap, timestamp)
      store.orchestrationFlowsById[newFlowId] = newFlow
      newFlowIds.push(newFlowId)
    }
    store.orchestrationFlowOrderByChatId[chat.id] = newFlowIds
  }

  // The group's memory items and its members', for the new group and its members.
  copyMemoryForChat(store, { fromChatId: sourceChat.id, toChatId: chat.id, roleIds: roleIdMap, now: timestamp })

  return { chat, roles }
}

function duplicateOrchestrationFlow(
  sourceFlow: OrchestrationFlow,
  flowId: string,
  chatId: string,
  roleIdMap: Map<string, string>,
  timestamp: number,
): OrchestrationFlow {
  return {
    ...sourceFlow,
    id: flowId,
    chatId,
    stages: sourceFlow.stages.map(stage => duplicateOrchestrationStage(stage, roleIdMap)),
    ...(sourceFlow.graph ? {
      graph: {
        stageNodes: sourceFlow.graph.stageNodes.map(stage => duplicateOrchestrationStage(stage, roleIdMap)),
        edges: sourceFlow.graph.edges.map(edge => ({
          ...edge,
          ...(edge.vertices ? { vertices: edge.vertices.map(vertex => ({ ...vertex })) } : {}),
        })),
      },
    } : {}),
    ...(sourceFlow.autoPlanHistory ? { autoPlanHistory: sourceFlow.autoPlanHistory.map(entry => ({ ...entry })) } : {}),
    createdAt: timestamp,
    updatedAt: timestamp,
  }
}

function duplicateOrchestrationStage(stage: OrchestrationStage, roleIdMap: Map<string, string>): OrchestrationStage {
  return {
    ...stage,
    ...(stage.position ? { position: { ...stage.position } } : {}),
    roleIds: stage.roleIds.map(roleId => roleIdMap.get(roleId) ?? roleId),
    ...(stage.review ? {
      review: {
        ...stage.review,
        reviewerRoleIds: stage.review.reviewerRoleIds.map(roleId => roleIdMap.get(roleId) ?? roleId),
      },
    } : {}),
  }
}

function duplicatedChatName(store: OpenTeamStore, sourceName: string): string {
  const baseName = `${sourceName} 副本`
  const existingNames = new Set(store.chatOrder.map(chatId => store.chatsById[chatId]?.name).filter(Boolean))
  if (!existingNames.has(baseName)) return baseName

  let index = 2
  while (existingNames.has(`${baseName} ${index}`)) index += 1
  return `${baseName} ${index}`
}

function markChatRead(store: OpenTeamStore, chat: GroupChat): void {
  store.viewState ??= { chatReadSeqById: {}, chatHasNewMessageById: {} }
  store.viewState.chatReadSeqById ??= {}
  store.viewState.chatHasNewMessageById ??= {}
  store.viewState.chatReadSeqById[chat.id] = chat.nextMessageSeq - 1
  delete store.viewState.chatHasNewMessageById[chat.id]
}

function readRoomMode(value: unknown, fallback: RoomMode): RoomMode {
  return value === 'collaborative' || value === 'independent' ? value : fallback
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined
}

function requireString(value: unknown, error: string): string {
  const result = readOptionalString(value)
  if (!result) throw new Error(error)
  return result
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
