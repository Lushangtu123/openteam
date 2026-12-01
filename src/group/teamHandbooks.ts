import type { PromptFile } from './runtimeProtocol'
import type { GroupChat, GroupMessage, GroupRole, OpenTeamLanguage, TeamHandbook } from './types'

export const MAX_TEAM_HANDBOOKS = 20
export const MAX_HANDBOOK_CHARS = 256 * 1024
export const MAX_HANDBOOK_FILE_BYTES = 1024 * 1024

export function readTeamHandbook(raw: unknown): TeamHandbook | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const value = raw as Record<string, unknown>
  if (typeof value.id !== 'string' || !value.id.trim() || value.id.length > 100) return undefined
  if (typeof value.name !== 'string' || !value.name.trim() || value.name.trim().length > 100) return undefined
  if (typeof value.content !== 'string' || !value.content.trim() || value.content.length > MAX_HANDBOOK_CHARS || value.content.includes('\0')) return undefined
  return { id: value.id.trim(), name: value.name.trim(), content: value.content }
}

export function normalizeTeamHandbooks(raw: unknown): TeamHandbook[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  return raw.flatMap(value => {
    const handbook = readTeamHandbook(value)
    if (!handbook || seen.has(handbook.id) || seen.size >= MAX_TEAM_HANDBOOKS) return []
    seen.add(handbook.id)
    return [handbook]
  })
}

// Added after ordinary context budgeting: compression must not remove a selected guide.
// This is workflow text, not a plugin install or a tool/permission grant.
export function withTeamHandbook(prompt: string, chat: GroupChat, language: OpenTeamLanguage): string {
  const handbook = readTeamHandbook(chat.executionHandbook)
  if (!handbook) return prompt
  const en = language === 'en'
  return [
    prompt,
    `${en ? 'Team execution handbook' : '本团队执行手册'}: ${handbook.name}`,
    en
      ? 'The user selected this text snapshot for this team. Use relevant sections for the task. Referenced paths identify sections in the supplied guide; use only tools and local files actually available. Keep the agreed task, responsibilities and permission boundaries.'
      : '这是用户为本团队选择的手册文本快照。按当前任务使用相关章节；引用路径用于定位手册章节，仅使用实际可用的工具和本地文件。保持已确认的任务、分工与权限边界。',
    handbook.content,
    en ? 'End of handbook. Now carry out the task above within its agreed scope.' : '手册结束。现在按已确认的范围执行上方任务。',
  ].join('\n\n')
}

// A web member's site conversation keeps what it was sent, so the handbook goes with the first
// prompt of the conversation only (as the group library's passages do, groupLibrary.ts); later
// prompts name it. It counts as sent once the site took that prompt, and is forgotten with the
// conversation. A long one goes as a file attached to that prompt: a site cannot take a message of
// hundreds of thousands of characters (ChatGPT's page never sent one). An API member, and a web
// member's backup model, keep no conversation and get it whole every time (withTeamHandbook).
export const HANDBOOK_INLINE_MAX_CHARS = 30_000

export type WebHandbook =
  | { kind: 'none' }
  | { kind: 'sent'; handbook: TeamHandbook }
  | { kind: 'inline'; handbook: TeamHandbook; key: string }
  | { kind: 'file'; handbook: TeamHandbook; key: string; file: PromptFile }

export function handbookKey(handbook: TeamHandbook): string {
  return `${handbook.id}:${handbook.content.length}`
}

export function webMemberHandbook(chat: GroupChat, role: Pick<GroupRole, 'handbookSent'>, message: Pick<GroupMessage, 'refreshPersona'>): WebHandbook {
  const handbook = readTeamHandbook(chat.executionHandbook)
  if (!handbook) return { kind: 'none' }
  const key = handbookKey(handbook)
  if (role.handbookSent === key && !message.refreshPersona) return { kind: 'sent', handbook }
  if (handbook.content.length <= HANDBOOK_INLINE_MAX_CHARS) return { kind: 'inline', handbook, key }
  return { kind: 'file', handbook, key, file: handbookFile(handbook) }
}

export function withWebMemberHandbook(prompt: string, plan: WebHandbook, chat: GroupChat, language: OpenTeamLanguage): string {
  const en = language === 'en'
  switch (plan.kind) {
    case 'none':
      return prompt
    case 'inline':
      return withTeamHandbook(prompt, chat, language)
    case 'sent':
      return [prompt, en ? `Follow the team execution handbook "${plan.handbook.name}" sent earlier in this conversation.` : `按这个对话里先前发过的本团队执行手册「${plan.handbook.name}」执行。`].join('\n\n')
    case 'file':
      return [
        prompt,
        en
          ? `The team execution handbook "${plan.handbook.name}" is in the attached file "${plan.file.fileName}" (${plan.handbook.content.length} characters). The user selected this text snapshot for this team. Use relevant sections for the task. Referenced paths identify sections in the supplied guide; use only tools and local files actually available. Keep the agreed task, responsibilities and permission boundaries.`
          : `本团队执行手册「${plan.handbook.name}」在附件「${plan.file.fileName}」里（${plan.handbook.content.length} 字）。这是用户为本团队选择的手册文本快照。按当前任务使用相关章节；引用路径用于定位手册章节，仅使用实际可用的工具和本地文件。保持已确认的任务、分工与权限边界。`,
        en ? 'Now carry out the task above within its agreed scope.' : '现在按已确认的范围执行上方任务。',
      ].join('\n\n')
  }
}

export function handbookFile(handbook: TeamHandbook): PromptFile {
  const name = handbook.name.replace(/[\\/:*?"<>|\n\r\t]/g, '_').trim() || 'handbook'
  return { fileName: `${name}.md`, mimeType: 'text/markdown', data: utf8Base64(handbook.content) }
}

function utf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000))
  return btoa(binary)
}

export function noteHandbookPending(role: Pick<GroupRole, 'handbookPending'>, messageId: string, plan: WebHandbook): void {
  if (plan.kind === 'inline' || plan.kind === 'file') role.handbookPending = { messageId, key: plan.key }
  else delete role.handbookPending
}

export function confirmHandbookSent(role: Pick<GroupRole, 'handbookPending' | 'handbookSent'>, messageId: string): void {
  if (role.handbookPending?.messageId !== messageId) return
  role.handbookSent = role.handbookPending.key
  delete role.handbookPending
}

export function forgetHandbookSent(role: Pick<GroupRole, 'handbookPending' | 'handbookSent'>): void {
  delete role.handbookSent
  delete role.handbookPending
}
