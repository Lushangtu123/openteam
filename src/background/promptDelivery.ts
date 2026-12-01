import type { PromptFile, SendPromptMessage } from '../group/runtimeProtocol'
import type { ChatSite } from '../group/types'

export interface PromptDelivery {
  roleId: string
  chatSite?: ChatSite
  tabId: number
  frameId: number
  message: SendPromptMessage
  // Uploaded images to load and send along with the prompt.
  imageAttachmentIds?: string[]
  // The member has a backup API model (memberBackup.ts): only then is its store looked up for one.
  hasBackup?: boolean
  // What the backup is sent instead of `message.content`. The site's conversation already holds the
  // persona, the earlier group messages and the member's own answers, so the site is sent only what
  // is new; the backup has none of that, so it gets a whole prompt, as an API member does. Unset for
  // OpenTeam's own requests (a summary, a discussion turn, a project step), which carry everything.
  backupPrompt?: string
}

export type PromptSender = (delivery: PromptDelivery, isTest?: boolean) => Promise<void>

export interface PromptSenderDependencies {
  log: {
    info(event: string, details?: Record<string, unknown>): void
    warn(event: string, details?: Record<string, unknown>): void
  }
  loadImages?(ids: string[]): Promise<PromptFile[]>
  // How a message reaches a member's page; by default through its tab. Pages in the side panel are
  // reached over their ports (memberPorts.ts).
  sendToFrame?(tabId: number, frameId: number, message: unknown): Promise<unknown>
}

export function createPromptSender({ log, loadImages, sendToFrame = (tabId, frameId, message) => chrome.tabs.sendMessage(tabId, message, { frameId }) }: PromptSenderDependencies): PromptSender {
  return async (delivery, isTest = false) => {
    if (isTest) {
      log.info('prompt:send:test-mode', {
        chatId: delivery.message.chatId,
        roleId: delivery.roleId,
        messageId: delivery.message.messageId,
      })
      // In test mode, we do not send the prompt to the iframe.
      // The actual mock response is handled by the orchestration runtime 
      // which manually injects a dummy message and advances the run.
      return
    }

    log.info('prompt:send:start', {
      chatId: delivery.message.chatId,
      roleId: delivery.roleId,
      messageId: delivery.message.messageId,
      tabId: delivery.tabId,
      frameId: delivery.frameId,
      contentLength: delivery.message.content.length,
      includesPersona: delivery.message.includesPersona ?? false,
    })

    try {
      const imageIds = delivery.imageAttachmentIds ?? []
      if (imageIds.length > 0 && !loadImages) throw new Error('当前环境不支持发送图片')
      // Files the prompt already carries (the team's handbook, teamHandbooks.ts) go with the images.
      const message = imageIds.length > 0 && loadImages ? { ...delivery.message, files: [...(delivery.message.files ?? []), ...await loadImages(imageIds)] } : delivery.message
      const response = await sendToFrame(delivery.tabId, delivery.frameId, message)
      if (isRecord(response) && response.ok === false) {
        throw new Error(readOptionalString(response.error) ?? readOptionalString(response.message) ?? 'Gemini prompt delivery failed')
      }
      log.info('prompt:send:response', {
        chatId: delivery.message.chatId,
        roleId: delivery.roleId,
        messageId: delivery.message.messageId,
        tabId: delivery.tabId,
        frameId: delivery.frameId,
        response,
      })
    } catch (error) {
      const reason = (error instanceof Error && error.message.includes('Could not establish connection')) ? 'SEND_FAILED' : 'UNKNOWN'
      log.warn('prompt:send:failed', {
        chatId: delivery.message.chatId,
        roleId: delivery.roleId,
        messageId: delivery.message.messageId,
        tabId: delivery.tabId,
        frameId: delivery.frameId,
        error: error instanceof Error ? error.message : String(error),
        reason,
      })
      throw error
    }
  }
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
