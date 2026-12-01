// The user's message to the group: who it goes to, what each member is sent, and starting a
// discussion, a project or a workflow from it.
import { readMessageUploads } from '../group/messageUploads'
import { isProjectActive } from '../group/project'
import { updateUserMessageDeliveryStatus } from '../group/deliveryStatus'
import { isDiscussionRunning, startsDiscussion } from '../group/discussion'
import { readScheduledRunRequest, recordScheduledRunSent } from '../group/scheduledTasks'
import { defaultMentionTargetForMessage, parseGroupMentions, roleMentionLabelOptionsFromSettings } from '../group/mentionParser'
import { siteLimitSkipReason } from '../group/siteUsage'
import { capReachedReason, modelSpendToday } from '../group/spendCap'
import { pollMessageText, readPollInput } from '../group/poll'
import type { GroupMessage, GroupRole, MessagePoll } from '../group/types'
import { normalizeLanguage } from '../shared/i18n'
import { backupModelFor, memberModelAtCap, memberSite, memberSiteLimit } from './memberBackup'
import { upsertErrorAssistantAfterPrompt } from './replyMessages'
import type { PromptDelivery } from './promptDelivery'
import { type ExternalPromptDelivery, getExternalModelForRole, isExternalModelRole, prepareRolePromptDelivery } from './rolePromptDelivery'
import type { RuntimeMessage } from './runtimeClient'
import { getChatMessages, getChatRoles, mutateStore, requireChat } from './storeAccess'
import { startOrchestrationRun } from './orchestrationRuntime'
import { sendPromptDeliveries } from './siteDeliveries'
import { isRoleDeliverable, isStaleThinkingRole, readPersonaLength, recoverDeliverableRoleStatus } from './roleState'
import { requireString, resolveOrchestrationMentionFlow, resolveReference } from './messageInput'
import { uploadAttachment, uploadsCopiedFrom } from './messageAttachments'
import type { MessageHandlerContext } from './messageHandlerDeps'
import type { RoundHandlers } from './roundHandlers'

export function createMessageSendHandler(ctx: MessageHandlerContext, roundHandlers: RoundHandlers) {
  const { deps, deliverExternalTogether } = ctx
  const { startDiscussion, projectRunner } = roundHandlers

  const handleMessageSend = async (message: RuntimeMessage) => {
    const chatId = requireString(message.chatId, '缺少群聊 ID')
    const raw = requireString(message.raw, '消息内容不能为空')
    const timestamp = deps.now()
    const copied = await uploadsCopiedFrom(deps, chatId, message.attachmentsFrom)
    const uploadCheck = readMessageUploads(copied.length > 0 ? [...(Array.isArray(message.uploads) ? message.uploads : []), ...copied] : message.uploads)
    if (!uploadCheck.ok) throw new Error(uploadCheck.error)
    const uploads = uploadCheck.uploads.map(upload => ({ id: deps.newId('attachment'), upload }))
    // A vote (投票): the question and options the user set up (src/group/poll.ts).
    const pollInput = message.poll === undefined ? undefined : readPollInput(message.poll)
    deps.log.info('message-send:start', { chatId, rawLength: raw.length, uploads: uploads.length })

    const { store: storedStore, result } = await mutateStore(store => {
      const chat = requireChat(store, chatId)
      const roles = getChatRoles(store, chat)
      const parsed = parseGroupMentions(raw, roles, { ...roleMentionLabelOptionsFromSettings(store.settings), defaultTarget: defaultMentionTargetForMessage(raw, chat) })
      if (!parsed.ok) throw new Error(parsed.error)
      if (parsed.orchestrationTarget && uploads.length > 0) throw new Error('编排任务暂不支持附件，请去掉附件后再发送')
      const teamInvitation = message.teamInvitation === true
      const teamRound = typeof message.teamRound === 'number' ? message.teamRound : undefined
      if (teamInvitation && !chat.teamFormation) throw new Error('这个群聊不在组队中')
      // A round is invited once, even when two team pages try at the same time.
      if (teamRound !== undefined && chat.teamFormation?.nextRound !== teamRound) throw new Error('这一轮已经邀请过了')

      if (parsed.orchestrationTarget) {
        const flow = resolveOrchestrationMentionFlow(store, chat, parsed.orchestrationTarget)
        return {
          orchestration: {
            chatId: chat.id,
            flowId: flow.id,
            task: parsed.content,
            maxRounds: flow.maxRounds,
            maxNodeExecutions: flow.maxNodeExecutions,
          },
        }
      }

      let finalTargetRoleIds = parsed.targetRoleIds
      const hasManualRoute = parsed.mentionedRoleIds.length > 0 || Boolean(parsed.mentionsAll) || Boolean(parsed.orchestrationTarget)
      if (chat.requireManualMention && !hasManualRoute) {
        finalTargetRoleIds = []
      }
      deps.log.debug('message-send:parsed-targets', { chatId: chat.id, targetRoleIds: finalTargetRoleIds })

      let poll: MessagePoll | undefined
      if (pollInput) {
        if (isProjectActive(chat.project)) throw new Error('项目进行中，不能发起投票')
        if (isDiscussionRunning(chat)) throw new Error('讨论进行中，不能发起投票')
        if (finalTargetRoleIds.length === 0) throw new Error('选几位成员来投票')
        let round: MessagePoll['round'] = 1
        if (pollInput.of) {
          const first = store.messagesById[pollInput.of]
          if (!first?.poll || first.chatId !== chat.id || first.poll.round !== 1) throw new Error('找不到第一轮投票')
          if (chat.messageIds.some(id => store.messagesById[id]?.poll?.of === first.id)) throw new Error('这次投票已经投过第二轮了')
          round = 2
        }
        poll = { question: pollInput.question, options: pollInput.options, round, ...(pollInput.of ? { of: pollInput.of } : {}) }
      }

      // A note may carry what the user attached (a web page, a PDF, a Word or text file): its text
      // goes to the members with the note. Not a picture: a project's and a discussion's requests
      // carry no images, as when a project starts.
      const noteAttachments = uploads.length ? uploads.map(({ id, upload }) => uploadAttachment(id, upload)) : undefined
      // While a project runs, what the user sends is a note for its coordinator; an answer to the
      // coordinator's question lets the project go on.
      if (isProjectActive(chat.project)) {
        if (uploads.some(({ upload }) => upload.kind === 'image')) throw new Error('项目进行中，补充的消息暂不支持图片，可以附上网页、PDF、Word 或文本文件')
        const { note, answered } = projectRunner.addNote(store, chat, raw, timestamp, noteAttachments)
        return { message: note, deliveries: [], externalDeliveries: [], resumeProject: answered }
      }
      // While members take turns, what the user sends goes to the next speakers as a note.
      if (isDiscussionRunning(chat) && chat.discussion) {
        if (uploads.some(({ upload }) => upload.kind === 'image')) throw new Error('讨论进行中，补充的消息暂不支持图片，可以附上网页、PDF、Word 或文本文件')
        const note: GroupMessage = { id: deps.newId('msg'), chatId: chat.id, seq: chat.nextMessageSeq, type: 'user', content: raw, ...(noteAttachments ? { attachments: noteAttachments } : {}), discussionNoteOf: chat.discussion.topicMessageId, targetRoleIds: [], createdAt: timestamp, status: 'received' }
        store.messagesById[note.id] = note
        chat.messageIds.push(note.id)
        chat.nextMessageSeq += 1
        chat.updatedAt = timestamp
        return { message: note, deliveries: [], externalDeliveries: [] }
      }
      // A vote, and a question asked with sources (then fact-checked), are answered by every member at
      // once, whatever the group's way of answering.
      if (!teamInvitation && !poll && message.wantsSources !== true && startsDiscussion(chat, finalTargetRoleIds)) {
        return startDiscussion(store, chat, parsed, finalTargetRoleIds, uploads, message.refreshPersona === true, timestamp)
      }

      const targetRoles = finalTargetRoleIds.map(roleId => store.rolesById[roleId]).filter((role): role is GroupRole => Boolean(role))
      const unavailable = targetRoles.filter(role => {
        if (isExternalModelRole(role)) return !getExternalModelForRole(store, role)
        return !isRoleDeliverable(role, deps.runtimeFrames.getByRole(chat.id, role.id), timestamp)
      })
      // A web member whose site is limiting is passed over this time, unless its backup answers for it
      // (src/group/siteUsage.ts, siteDeliveries.ts).
      // An API member at its daily spending cap is passed over the same way (src/group/spendCap.ts).
      const limited = targetRoles.filter(role => !unavailable.includes(role) && ((!backupModelFor(store, role) && memberSiteLimit(store, role, timestamp)) || memberModelAtCap(store, role, timestamp)))
      const deliverableTargetRoles = targetRoles.filter(role => !unavailable.includes(role) && !limited.includes(role))
      const english = normalizeLanguage(store.settings.language) === 'en'
      const limitReason = (role: GroupRole) => {
        const capped = memberModelAtCap(store, role, timestamp)
        if (capped) return capReachedReason(capped, modelSpendToday(store, capped.id, timestamp), english)
        return siteLimitSkipReason(memberSite(store, role)!, memberSiteLimit(store, role, timestamp)!, timestamp, english)
      }

      if (limited.length > 0) deps.log.warn('message-send:site-limited-targets', { chatId: chat.id, skippedTargets: limited.map(role => ({ id: role.id, name: role.name, site: memberSite(store, role) })) })
      // A member at its spending cap gets a reply with 今天继续用, so the message is kept for it.
      if (limited.length > 0 && deliverableTargetRoles.length === 0 && !limited.some(role => memberModelAtCap(store, role, timestamp))) {
        const unavailableNote = unavailable.length > 0 ? `以下成员不可用，请等待或恢复：${unavailable.map(role => role.name).join('、')}。` : ''
        throw new Error(`${unavailableNote}${limited.map(role => `「${role.name}」：${limitReason(role)}`).join('\n')}`)
      }
      if (unavailable.length > 0 && deliverableTargetRoles.length === 0) {
        deps.log.warn('message-send:unavailable-targets', {
          chatId: chat.id,
          targets: unavailable.map(role => ({
            id: role.id,
            name: role.name,
            status: role.status,
            updatedAt: role.updatedAt,
            staleThinking: isStaleThinkingRole(role, timestamp),
            binding: isExternalModelRole(role) ? undefined : deps.runtimeFrames.getByRole(chat.id, role.id),
          })),
        })
        throw new Error(`以下成员不可用，请等待或恢复：${unavailable.map(role => role.name).join('、')}`)
      }
      if (unavailable.length > 0) {
        deps.log.warn('message-send:partial-unavailable-targets', {
          chatId: chat.id,
          skippedTargets: unavailable.map(role => ({
            id: role.id,
            name: role.name,
            status: role.status,
            updatedAt: role.updatedAt,
            staleThinking: isStaleThinkingRole(role, timestamp),
            binding: isExternalModelRole(role) ? undefined : deps.runtimeFrames.getByRole(chat.id, role.id),
          })),
          deliverableTargetIds: deliverableTargetRoles.map(role => role.id),
        })
      }

      for (const role of deliverableTargetRoles) recoverDeliverableRoleStatus(role, timestamp, deps.log)

      const reference = resolveReference(store, chat, message.reference ?? (Array.isArray(message.references) ? message.references[0] : undefined), deps.newId)
      const userMessage: GroupMessage = {
        id: deps.newId('msg'),
        chatId: chat.id,
        seq: chat.nextMessageSeq,
        type: 'user',
        content: poll ? pollMessageText(poll, normalizeLanguage(store.settings.language) === 'en') : parsed.content,
        ...(poll ? { poll } : {}),
        // 要来源, for this message only (src/group/sources.ts); a vote has its own form.
        ...(message.wantsSources === true && !poll && finalTargetRoleIds.length > 0 ? { wantsSources: true } : {}),
        targetRoleIds: finalTargetRoleIds,
        mentionedRoleIds: parsed.mentionedRoleIds,
        mentionsAll: parsed.mentionsAll,
        references: reference ? [reference] : undefined,
        ...(uploads.length > 0 ? { attachments: uploads.map(({ id, upload }) => uploadAttachment(id, upload)) } : {}),
        ...(message.refreshPersona === true ? { refreshPersona: true } : {}),
        ...(message.siteCheckQuestion === true && chat.siteCheck ? { siteCheckQuestion: true } : {}),
        createdAt: timestamp,
        status: finalTargetRoleIds.length > 0 ? 'pending' : 'received',
        deliveryStatus: Object.fromEntries(finalTargetRoleIds.map(roleId => [roleId, unavailable.some(role => role.id === roleId) || limited.some(role => role.id === roleId) ? 'error' : 'pending'])),
      }
      updateUserMessageDeliveryStatus(userMessage)

      if (teamInvitation && chat.teamFormation) {
        chat.teamFormation.invitationIds.push(userMessage.id)
        chat.teamFormation.status = 'claiming'
        if (teamRound !== undefined) chat.teamFormation.nextRound = teamRound + 1
      }
      store.messagesById[userMessage.id] = userMessage
      chat.messageIds.push(userMessage.id)
      chat.nextMessageSeq += 1
      // Said in the chat, under the message, for each member passed over.
      for (const role of limited) {
        const reply = upsertErrorAssistantAfterPrompt(store, chat, role, userMessage.id, limitReason(role), timestamp, deps.newId)
        const capped = memberModelAtCap(store, role, timestamp)
        if (capped) reply.spendCapModelId = capped.id
      }
      deps.log.info('message-send:stored', { chatId: chat.id, messageId: userMessage.id, targetCount: parsed.targetRoleIds.length })
      chat.updatedAt = timestamp
      if (finalTargetRoleIds.length === 0) {
        return { message: userMessage, deliveries: [], externalDeliveries: [] }
      }

      if (deliverableTargetRoles.length > 0) chat.status = 'running'

      const messages = getChatMessages(store, chat)
      const deliveries: PromptDelivery[] = []
      const externalDeliveries: ExternalPromptDelivery[] = []
      for (const role of deliverableTargetRoles) {
        const prepared = prepareRolePromptDelivery({ store, chat, role, userMessage, roles, messages, reference, timestamp, newId: deps.newId, runtimeFrames: deps.runtimeFrames })
        if (prepared.delivery) deliveries.push(prepared.delivery)
        if (prepared.externalDelivery) externalDeliveries.push(prepared.externalDelivery)
        if (!prepared.includesPersona && prepared.delivery) {
          deps.log.debug('prompt:persona-skipped', {
            chatId: chat.id,
            roleId: role.id,
            messageId: userMessage.id,
            conversationUrlPresent: Boolean(role.geminiConversationUrl),
            contextCursor: role.contextCursor,
            roleHistoryCount: prepared.roleHistoryCount,
            personaLength: readPersonaLength(role),
          })
        }

        role.status = 'thinking'
        role.lastPromptMessageId = userMessage.id
        role.replyAttemptId = prepared.replyAttemptId
        role.updatedAt = timestamp
      }
      for (const role of unavailable) {
        // A member still waiting for an earlier reply is left as it is, its time too: being skipped
        // must not start that wait over (see isStaleThinkingRole).
        if (role.status === 'thinking' && !isStaleThinkingRole(role, timestamp)) continue
        role.status = 'error'
        role.updatedAt = timestamp
        if (role.lastPromptMessageId === userMessage.id) delete role.lastPromptMessageId
        delete role.replyAttemptId
      }

      return { message: userMessage, deliveries, externalDeliveries }
    })

    // Sent by a 定时任务 (scheduledTaskRunner.ts): marked as soon as it is stored.
    const scheduledRun = readScheduledRunRequest(message.scheduledRun)
    const sentMessageId = 'message' in result ? result.message?.id : undefined
    const store = scheduledRun
      ? (await mutateStore(store => recordScheduledRunSent(store, chatId, scheduledRun, sentMessageId, deps.now()))).store
      : storedStore
    const orchestration = 'orchestration' in result ? result.orchestration : undefined
    if (orchestration) {
      deps.log.info('message-send:orchestration-start', { chatId, flowId: orchestration.flowId, taskLength: orchestration.task.length })
      return { ok: true, ...(await startOrchestrationRun(deps, orchestration)) }
    }
    const messageResult = result as { message: GroupMessage; deliveries: PromptDelivery[]; externalDeliveries: ExternalPromptDelivery[]; deliveryMessageId?: string; resumeProject?: boolean }
    if (messageResult.resumeProject) {
      await deps.broadcastStoreUpdated(store)
      const resumed = await projectRunner.resume(chatId)
      return { ok: true, message: messageResult.message, deliveries: [], store: resumed.store }
    }
    // The images must be stored before any delivery reads them.
    const images = uploads.flatMap(({ id, upload }) => upload.kind === 'image' ? [{ id, fileName: upload.fileName, mimeType: upload.mimeType, data: upload.data }] : [])
    if (images.length > 0) {
      if (!deps.imageAttachments?.saveUploads) throw new Error('当前环境不支持图片上传')
      await deps.imageAttachments.saveUploads({ chatId, messageId: messageResult.message.id, images })
    }

    deps.log.info('message-send:deliveries-ready', {
      chatId,
      messageId: messageResult.message.id,
      deliveries: [
        ...messageResult.deliveries.map(delivery => ({ roleId: delivery.roleId, modelSource: 'site', chatSite: delivery.chatSite, tabId: delivery.tabId, frameId: delivery.frameId, contentLength: delivery.message.content.length })),
        ...messageResult.externalDeliveries.map(delivery => ({ roleId: delivery.roleId, modelSource: 'external', modelId: delivery.model.id, contentLength: delivery.prompt.length })),
      ],
    })
    await deps.broadcastStoreUpdated(store)

    await sendPromptDeliveries(deps, chatId, messageResult.deliveryMessageId ?? messageResult.message.id, messageResult.deliveries)
    const responseStore = await deliverExternalTogether(messageResult.externalDeliveries) ?? store

    return {
      ok: true,
      message: messageResult.message,
      deliveries: [
        ...messageResult.deliveries.map(delivery => ({ roleId: delivery.roleId, modelSource: 'site' })),
        ...messageResult.externalDeliveries.map(delivery => ({ roleId: delivery.roleId, modelSource: 'external' })),
      ],
      store: responseStore,
    }
  }

  return { handleMessageSend }
}

export type MessageSendHandler = ReturnType<typeof createMessageSendHandler>
