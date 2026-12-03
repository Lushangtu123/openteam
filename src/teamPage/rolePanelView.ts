import { backupModelLabel, openRoleBackupDialog } from './roleBackupDialog'
import { CHAT_SITES, chatSiteLabel, isChatSite } from '../group/chatSites'
import { activeSiteLimit, clockTime, siteUsageToday } from '../group/siteUsage'
import { roleMentionLabel, roleMentionLabelOptionsFromSettings } from '../group/mentionParser'
import { countMemoryForRole } from '../group/memoryStore'
import { memoryItemsLeftUnreadBy } from '../group/memoryRetrieval'
import type { ChatSite, ExternalModelConfig, GroupRole, OpenTeamStore, RoleModelSource, RoleStatus } from '../group/types'
import { normalizeLanguage, translateUi } from '../shared/i18n'
import type { TeamPageState } from './appState'
import { createIcon } from './icons'
import { paintRoleAvatar } from './viewHelpers'
import { openRoleProfileDialog } from './roleProfileDialog'
import { PROBLEM_HEALTH_STATUSES, rolePageHealthLabel, type RolePageHealth } from './roleHealth'

const VISIBLE_CHAT_SITES = CHAT_SITES

interface RolePanelIframeHost {
  recoverRole(role: GroupRole): void
}

export interface RolePanelViewDependencies {
  state: TeamPageState
  getStore(): OpenTeamStore
  rolePanelEl: HTMLElement
  roleSummaryEl: HTMLElement
  roleListEl: HTMLElement
  iframeHost: RolePanelIframeHost
  getCurrentChat(): unknown
  getCurrentRoles(): GroupRole[]
  emptyCard(title: string, body: string): HTMLElement
  insertMention(role: GroupRole): void
  refreshCurrentChat(): Promise<void>
  focusRoleFrame(chatId: string, roleId: string | undefined): void
  runCommand(type: string, payload?: Record<string, unknown>): Promise<void>
  showError(message: string): void
  // Live health of a web role's page; without it the card falls back to the stored connection info.
  getRoleHealth?(role: GroupRole): RolePageHealth | undefined
  openRoleSite?(role: GroupRole): void
  // Opens a page in a new tab (a member's conversation at claude.ai).
  openUrl?(url: string): void
  // A card was chosen (the side panel shows that member's AI page in the OpenTeam tab).
  onSelectRole?(role: GroupRole): void
  now?(): number
}

export interface RolePanelView {
  renderRolePanel(): void
}

export function createRolePanelView(deps: RolePanelViewDependencies): RolePanelView {
  const now = () => deps.now?.() ?? Date.now()
  // Draws the cards again when the earliest shown site limit runs out.
  let limitTimer: ReturnType<typeof setTimeout> | undefined

  function renderRolePanel(): void {
    if (limitTimer !== undefined) clearTimeout(limitTimer)
    limitTimer = undefined
    const roles = deps.getCurrentRoles()
    const store = deps.getStore()
    const selectedRole = deps.state.selectedRoleId ? store.rolesById[deps.state.selectedRoleId] : undefined
    deps.rolePanelEl.classList.toggle('open', deps.state.peopleDrawerOpen)
    deps.roleSummaryEl.textContent = ui(`${roles.length} 位成员${selectedRole ? ` · 当前：${selectedRole.name}` : ''}`)
    deps.roleListEl.replaceChildren()

    if (!deps.getCurrentChat()) {
      deps.roleListEl.append(deps.emptyCard(ui('未选择群聊'), ui('选择群聊后可添加、查看、恢复和唤醒成员。')))
    } else if (roles.length === 0) {
      deps.roleListEl.append(deps.emptyCard(ui('暂无成员'), ui('点「添加成员」，从角色库批量加入或临时添加。')))
    } else {
      for (const role of roles) deps.roleListEl.append(roleCard(role))
      const until = Math.min(...roles.map(role => roleSiteLimit(role)?.limitedUntil ?? Infinity))
      if (Number.isFinite(until)) limitTimer = setTimeout(renderRolePanel, Math.max(0, until - now()) + 1000)
    }
  }

  function roleSite(role: GroupRole): ChatSite | undefined {
    return role.modelSource === 'external' ? undefined : role.chatSite ?? deps.getStore().settings.defaultChatSite
  }

  function roleSiteLimit(role: GroupRole) {
    const site = roleSite(role)
    return site ? activeSiteLimit(deps.getStore(), site, now()) : undefined
  }

  // 网站额度提醒: the prompts the member's site took today (its members together), with the count it
  // was limited at last time, flagged once today's count nears it.
  function roleSiteUsage(role: GroupRole): HTMLElement | undefined {
    const site = roleSite(role)
    if (!site) return undefined
    const usage = siteUsageToday(deps.getStore(), site, now())
    if (usage.sent === 0) return undefined
    const english = language() === 'en'
    const item = document.createElement('span')
    item.className = `role-meta-item role-site-usage${usage.nearLimit ? ' role-site-usage-near' : ''}`
    item.textContent = usage.limitCount
      ? english ? `${usage.sent} sent today; last limited at ${usage.limitCount}` : `今天已发 ${usage.sent} 条，上次限流时是 ${usage.limitCount} 条`
      : english ? `${usage.sent} sent today` : `今天已发 ${usage.sent} 条`
    item.title = english ? `Messages ${siteLabel(site)} took today, all its members together` : `${siteLabel(site)} 今天收下的消息，用它的成员合计`
    return item
  }

  // The member's site is limiting: until when it is passed over, and a button for when it recovered.
  function roleSiteLimitHelp(role: GroupRole): HTMLElement | undefined {
    const site = roleSite(role)
    const limit = roleSiteLimit(role)
    if (!site || !limit) return undefined
    const english = language() === 'en'
    const since = clockTime(limit.limitedAt, now(), english)
    const until = clockTime(limit.limitedUntil, now(), english)
    const backup = role.backupModelId ? deps.getStore().settings.externalModelsById[role.backupModelId]?.name : undefined
    const help = document.createElement('div')
    help.className = 'reference-box role-health-help role-site-limit'
    const text = document.createElement('p')
    text.textContent = english
      ? `${siteLabel(site)} has been rate-limiting since ${since}. Until ${until} ${backup ? `its backup model "${backup}" answers for this member` : 'this member is skipped'}.`
      : `${siteLabel(site)} 从 ${since} 起在限流。${until} 前${backup ? `由备用模型「${backup}」替这个成员回答` : '发消息时跳过这个成员'}。`
    help.append(text)
    if (limit.detail) {
      const detail = document.createElement('p')
      detail.className = 'role-health-detail'
      detail.textContent = limit.detail
      help.append(detail)
    }
    const actions = document.createElement('div')
    actions.className = 'role-health-actions'
    const recovered = roleHealthAction('已恢复', () => {
      deps.runCommand('GROUP_SITE_LIMIT_CLEAR', { site })
        .catch(error => deps.showError(error instanceof Error ? error.message : String(error)))
    })
    recovered.dataset.siteLimitClear = site
    actions.append(recovered)
    help.append(actions)
    return help
  }

  function roleCard(role: GroupRole): HTMLElement {
    const card = document.createElement('section')
    card.className = `role-card${role.id === deps.state.selectedRoleId ? ' active' : ''}`
    card.addEventListener('click', () => {
      deps.state.selectedRoleId = role.id
      deps.state.roleSiteMenuRoleId = undefined
      deps.state.roleActionMenuRoleId = undefined
      renderRolePanel()
      deps.onSelectRole?.(role)
    })

    const avatar = document.createElement('div')
    paintRoleAvatar(avatar, 'role-avatar', role)
    wireMentionShortcut(avatar, role)

    const main = document.createElement('div')
    main.className = 'role-card-main'

    const row = document.createElement('div')
    row.className = 'role-row'
    const name = document.createElement('div')
    name.className = 'role-name'
    name.textContent = role.name
    wireMentionShortcut(name, role)
    row.append(name, statusPill(role.status, ui(roleStatusLabel(role.status))))

    const description = document.createElement('div')
    description.className = 'role-description'
    description.textContent = role.description || ui('未填写描述')

    const health = role.modelSource === 'external' ? undefined : deps.getRoleHealth?.(role)
    const meta = document.createElement('div')
    meta.className = 'chat-row tiny role-meta'
    meta.append(roleSiteControl(role), roleContextProgress(role, ui), health ? roleHealthBadge(health) : roleConnectionStatus(role, ui))
    const usage = roleSiteUsage(role)
    if (usage) meta.append(usage)
    if (roleRunsAllowed(role, deps.getStore())) meta.append(roleRunsAllowedMark())
    main.append(row, description, meta)

    // One ⋯ button per card; its menu holds the prompt, the web page's actions and, last, removing.
    const actions = document.createElement('div')
    actions.className = 'role-card-actions'
    actions.append(roleMoreButton(role))
    if (deps.state.roleActionMenuRoleId === role.id) actions.append(roleActionMenu(role))
    card.append(avatar, main, actions)

    const limitHelp = roleSiteLimitHelp(role)
    if (limitHelp) card.append(limitHelp)
    const healthHelp = health ? roleHealthHelp(role, health) : undefined
    if (healthHelp) {
      // Below the whole card: the middle column is too narrow for advice and buttons.
      card.append(healthHelp)
    } else if (role.status === 'error') {
      const error = document.createElement('div')
      error.className = 'reference-box'
      error.textContent = ui('成员异常。若目标站点未登录，请打开登录页后点击恢复成员。')
      main.append(error)
    }
    return card
  }

  function roleMoreButton(role: GroupRole): HTMLButtonElement {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'icon-btn role-more-btn'
    button.dataset.roleMore = role.id
    const open = deps.state.roleActionMenuRoleId === role.id
    button.setAttribute('aria-label', language() === 'en' ? `More for ${role.name}` : `${role.name} 的更多操作`)
    button.setAttribute('aria-haspopup', 'menu')
    button.setAttribute('aria-expanded', String(open))
    button.append(createIcon('more'))
    button.addEventListener('click', event => {
      event.stopPropagation()
      deps.state.roleSiteMenuRoleId = undefined
      deps.state.roleActionMenuRoleId = open ? undefined : role.id
      renderRolePanel()
      if (!open) deps.roleListEl.querySelector<HTMLButtonElement>('.role-action-menu [role="menuitem"]')?.focus()
    })
    return button
  }

  function roleActionMenu(role: GroupRole): HTMLElement {
    const menu = document.createElement('div')
    menu.className = 'role-action-menu'
    menu.setAttribute('role', 'menu')
    menu.addEventListener('click', event => event.stopPropagation())
    const web = role.modelSource !== 'external'
    menu.append(roleProfileButton(role), rolePromptDetailButton(role))
    if (web) menu.append(roleRefreshButton(role), roleJumpButton(role), roleBackupButton(role))
    const remoteUrl = web ? undefined : roleRemoteUrl(role, deps.getStore())
    if (remoteUrl && deps.openUrl) menu.append(roleRemoteButton(role, remoteUrl))
    if (!web && roleRunsAllowed(role, deps.getStore())) menu.append(roleRevokeRunsButton(role))
    menu.append(roleDeleteButton(role))
    menu.addEventListener('keydown', event => {
      const items = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
      const at = items.indexOf(document.activeElement as HTMLButtonElement)
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        items[(at + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus()
      } else if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        closeRoleActionMenu()
        deps.roleListEl.querySelector<HTMLButtonElement>(`[data-role-more="${CSS.escape(role.id)}"]`)?.focus()
      }
    })
    return menu
  }

  function closeRoleActionMenu(): void {
    deps.state.roleActionMenuRoleId = undefined
    renderRolePanel()
  }

  // Named by its visible words and then whose they are, so voice control finds it by what it says.
  function roleMenuItem(className: string, icon: Parameters<typeof createIcon>[0], label: string, roleName: string, run: () => void): HTMLButtonElement {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = `role-action-item ${className}`
    button.setAttribute('role', 'menuitem')
    button.setAttribute('aria-label', language() === 'en' ? `${ui(label)}: ${roleName}` : `${label}：${roleName}`)
    const text = document.createElement('span')
    text.textContent = ui(label)
    button.append(createIcon(icon), text)
    button.addEventListener('click', event => {
      event.stopPropagation()
      deps.state.roleActionMenuRoleId = undefined
      run()
    })
    return button
  }

  // First in the menu: rename the member and change its avatar.
  function roleProfileButton(role: GroupRole): HTMLButtonElement {
    const button = roleMenuItem('role-edit-profile', 'edit', '编辑名字和头像', role.name, () => {
      renderRolePanel()
      openRoleProfileDialog(role, {
        getStore: deps.getStore,
        runCommand: deps.runCommand,
        onClose: () => [...deps.roleListEl.querySelectorAll<HTMLButtonElement>('[data-role-more]')].find(button => button.dataset.roleMore === role.id)?.focus(),
      })
    })
    button.dataset.roleEditProfile = role.id
    return button
  }

  function rolePromptDetailButton(role: GroupRole): HTMLButtonElement {
    const button = roleMenuItem('role-prompt-detail', 'prompt', '查看提示词', role.name, () => {
      renderRolePanel()
      openRolePromptDetail(role)
    })
    button.dataset.rolePromptDetail = role.id
    return button
  }

  function openRolePromptDetail(role: GroupRole): void {
    document.querySelector('.role-prompt-modal')?.remove()

    const backdrop = document.createElement('div')
    backdrop.className = 'modal-backdrop role-prompt-modal'
    backdrop.addEventListener('click', event => {
      if (event.target === backdrop) backdrop.remove()
    })

    const modal = document.createElement('section')
    modal.className = 'modal template-detail-modal'
    modal.setAttribute('role', 'dialog')
    modal.setAttribute('aria-modal', 'true')
    modal.setAttribute('aria-labelledby', 'role-prompt-detail-title')
    modal.addEventListener('click', event => event.stopPropagation())

    const header = document.createElement('div')
    header.className = 'modal-header'
    const copy = document.createElement('div')
    const title = document.createElement('h2')
    title.id = 'role-prompt-detail-title'
    title.textContent = role.name
    const description = document.createElement('p')
    description.className = 'tiny'
    description.textContent = role.description || ui('未填写描述')
    copy.append(title, description)

    const close = document.createElement('button')
    close.type = 'button'
    close.className = 'icon-btn modal-close role-prompt-close'
    close.setAttribute('aria-label', ui('关闭提示词详情'))
    close.append(createIcon('close'))
    close.addEventListener('click', () => backdrop.remove())
    header.append(copy, close)

    const prompt = document.createElement('pre')
    prompt.className = 'template-prompt-preview'
    prompt.textContent = role.systemPrompt?.trim() || ui('未填写提示词')

    modal.append(header, prompt)
    backdrop.append(modal)
    document.body.append(backdrop)
    close.focus()
  }

  // Web members only: the API model that answers for it when its site cannot take a prompt.
  function roleBackupButton(role: GroupRole): HTMLButtonElement {
    const store = deps.getStore()
    const label = backupModelLabel(store, role, language() === 'en')
    const button = roleMenuItem('role-backup', 'compare', label, role.name, () => {
      renderRolePanel()
      openRoleBackupDialog(role, {
        getStore: deps.getStore,
        runCommand: deps.runCommand,
        onClose: () => [...deps.roleListEl.querySelectorAll<HTMLButtonElement>('[data-role-more]')].find(more => more.dataset.roleMore === role.id)?.focus(),
      })
    })
    button.dataset.roleBackup = role.id
    return button
  }

  // Web members only: reloads the member's AI page.
  function roleRefreshButton(role: GroupRole): HTMLButtonElement {
    const button = roleMenuItem('role-refresh', 'refresh', '刷新网页', role.name, () => {
      renderRolePanel()
      reloadRoleFrame(role)
    })
    button.dataset.roleRefresh = role.id
    return button
  }

  function reloadRoleFrame(role: GroupRole): void {
    deps.iframeHost.recoverRole(role)
    deps.runCommand('GROUP_ROLE_RECOVER', { chatId: role.chatId, roleId: role.id })
      .catch(error => deps.showError(error instanceof Error ? error.message : String(error)))
  }

  function roleHealthBadge(health: RolePageHealth): HTMLElement {
    const badge = document.createElement('span')
    badge.className = `role-meta-item role-health role-health-${health.status}`
    badge.dataset.health = health.status
    badge.textContent = ui(rolePageHealthLabel(health))
    if (health.detail) badge.title = health.detail
    return badge
  }

  // What went wrong with the role's page and what the user can do about it.
  function roleHealthHelp(role: GroupRole, health: RolePageHealth): HTMLElement | undefined {
    if (!PROBLEM_HEALTH_STATUSES.has(health.status)) return undefined
    const help = document.createElement('div')
    help.className = 'reference-box role-health-help'
    const text = document.createElement('p')
    text.textContent = ui(roleHealthAdvice(health, role))
    help.append(text)
    if (health.detail) {
      const detail = document.createElement('p')
      detail.className = 'role-health-detail'
      detail.textContent = health.detail
      help.append(detail)
    }

    const actions = document.createElement('div')
    actions.className = 'role-health-actions'
    const needsSiteVisit = health.status === 'login-required' || health.status === 'unresponsive' || health.reason === 'verification'
    if (needsSiteVisit && deps.openRoleSite) actions.append(roleHealthAction('打开网站', () => deps.openRoleSite?.(role)))
    if (health.reason === 'overlay') actions.append(roleHealthAction('查看网页', () => deps.focusRoleFrame(role.chatId, role.id)))
    actions.append(roleHealthAction('重新加载', () => reloadRoleFrame(role)))
    help.append(actions)
    return help
  }

  function roleHealthAction(label: string, run: () => void): HTMLButtonElement {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'btn btn-ghost btn-small role-health-action'
    button.textContent = ui(label)
    button.addEventListener('click', event => {
      event.stopPropagation()
      run()
    })
    return button
  }

  // Local agent members whose conversation has a link (Claude Code with Remote Control on): opens
  // the conversation at claude.ai, where the user can follow and continue it.
  function roleRemoteButton(role: GroupRole, url: string): HTMLButtonElement {
    const button = roleMenuItem('role-remote', 'external', '在网页上继续', role.name, () => {
      renderRolePanel()
      deps.openUrl?.(url)
    })
    button.title = url
    button.dataset.roleRemote = role.id
    return button
  }

  // 这个群里都允许 was given: its next task is asked about again.
  function roleRevokeRunsButton(role: GroupRole): HTMLButtonElement {
    const button = roleMenuItem('role-revoke-runs', 'stop', '收回执行许可', role.name, () => {
      renderRolePanel()
      deps.runCommand('GROUP_LOCAL_AGENT_REVOKE_RUNS', { chatId: role.chatId, roleId: role.id })
        .catch(error => deps.showError(error instanceof Error ? error.message : String(error)))
    })
    button.dataset.roleRevokeRuns = role.id
    return button
  }

  function roleRunsAllowedMark(): HTMLElement {
    const mark = document.createElement('span')
    mark.className = 'role-meta-item role-runs-allowed'
    mark.textContent = ui('这个群里都允许执行')
    mark.title = ui('它在这个群里的任务不再逐个问你，它自己的操作仍会问。可在成员菜单里收回。')
    return mark
  }

  // Web members only: shows the member's AI page.
  function roleJumpButton(role: GroupRole): HTMLButtonElement {
    return roleMenuItem('role-jump', 'external', '查看网页', role.name, () => {
      renderRolePanel()
      deps.focusRoleFrame(role.chatId, role.id)
    })
  }

  // Last in the menu, and asks first.
  function roleDeleteButton(role: GroupRole): HTMLButtonElement {
    const button = roleMenuItem('role-delete', 'trash', '移出群聊', role.name, () => {
      deps.state.roleSiteMenuRoleId = undefined
      kickRoleFromChat(role).catch(error => deps.showError(error instanceof Error ? error.message : String(error)))
    })
    button.dataset.roleDelete = role.id
    return button
  }

  function roleSiteControl(role: GroupRole): HTMLElement {
    const control = document.createElement('div')
    control.className = 'role-site-control'
    const sitePill = document.createElement('button')
    sitePill.type = 'button'
    const model = roleModelOption(role, deps.getStore())
    sitePill.className = `site-pill ${model.className}`
    sitePill.setAttribute('aria-expanded', String(deps.state.roleSiteMenuRoleId === role.id))
    sitePill.textContent = model.label
    sitePill.addEventListener('click', event => {
      event.stopPropagation()
      deps.state.roleActionMenuRoleId = undefined
      deps.state.roleSiteMenuRoleId = deps.state.roleSiteMenuRoleId === role.id ? undefined : role.id
      renderRolePanel()
    })
    control.append(sitePill)
    if (deps.state.roleSiteMenuRoleId === role.id) control.append(roleSiteMenu(role))
    return control
  }

  function roleSiteMenu(role: GroupRole): HTMLElement {
    const menu = document.createElement('div')
    menu.className = 'role-site-menu'
    menu.addEventListener('click', event => event.stopPropagation())
    for (const model of selectableModels(deps.getStore())) {
      const option = document.createElement('button')
      option.type = 'button'
      const active = roleModelKey(role, deps.getStore()) === model.key
      option.className = `role-site-option${active ? ' active' : ''}`
      if (active) option.append(createIcon('check'))
      option.append(document.createTextNode(model.label))
      option.addEventListener('click', () => {
        deps.state.roleSiteMenuRoleId = undefined
        if (active) {
          renderRolePanel()
          return
        }
        switchRoleSite(role, model.key).catch(error => deps.showError(error instanceof Error ? error.message : String(error)))
      })
      menu.append(option)
    }
    return menu
  }

  async function kickRoleFromChat(role: GroupRole): Promise<void> {
    // The items kept for this member alone go with it, and in an 独立 group the items saved for the
    // group from its replies are read by nobody after it: say both before the user agrees.
    const memoryCount = countMemoryForRole(deps.getStore(), role.id)
    const unreadCount = memoryItemsLeftUnreadBy(deps.getStore(), role.chatId, role.id).length
    const en = language() === 'en'
    const items = (count: number) => en ? `${count} memory ${count === 1 ? 'item' : 'items'}` : `${count} 条记忆`
    const question = en
      ? `Remove "${role.name}" from this group? The chat history stays.${memoryCount ? ` The ${items(memoryCount)} saved for this member alone will be deleted.` : ''}${unreadCount ? ` The ${items(unreadCount)} saved for the group from its replies will be read by no one: in an independent group only the member who wrote them reads them.` : ''}`
      : `确定将「${role.name}」移出当前群聊吗？历史聊天记录会保留。${memoryCount ? `只为这位成员保存的 ${items(memoryCount)}会一并删除。` : ''}${unreadCount ? `另有出自它的回复、存为本群的 ${items(unreadCount)}，之后没有成员会读到：独立模式的群里只有写它的成员读得到。` : ''}`
    if (!window.confirm(question)) {
      renderRolePanel()
      return
    }
    await deps.runCommand('GROUP_ROLE_DELETE', { roleId: role.id })
  }

  async function switchRoleSite(role: GroupRole, modelKey: string): Promise<void> {
    if (roleModelKey(role, deps.getStore()) === modelKey) return
    // A reply under way cannot be read from the old model once the member has moved: it is ended
    // first, with what it wrote kept, so its question does not wait for it.
    const replying = role.status === 'thinking' || (role.status === 'stopped' && Boolean(role.lastPromptMessageId))
    if (replying) {
      const question = language() === 'en'
        ? `"${role.name}" is still replying. Moving it to another model ends that reply; what it has written is kept, and you can ask the new model again. Go on?`
        : `「${role.name}」还在回复。换模型会结束这条回复，已写的部分会保留，之后可以用新模型重新回复。继续吗？`
      if (!window.confirm(question)) {
        renderRolePanel()
        return
      }
      await deps.runCommand('GROUP_ROLE_REPLY_END', { chatId: role.chatId, roleId: role.id })
    }
    const patch = rolePatchForModelKey(modelKey)
    await deps.runCommand('GROUP_ROLE_UPDATE', { roleId: role.id, patch })
    const updatedRole = deps.getStore().rolesById[role.id]
    if (!updatedRole) return
    if (updatedRole.modelSource === 'external') return
    deps.iframeHost.recoverRole(updatedRole)
    await deps.runCommand('GROUP_ROLE_RECOVER', { chatId: updatedRole.chatId, roleId: updatedRole.id })
  }

  return { renderRolePanel }

  function language() {
    return normalizeLanguage(deps.getStore().settings.language)
  }

  function ui(source: string): string {
    return translateUi(source, language())
  }

  function wireMentionShortcut(element: HTMLElement, role: GroupRole): void {
    element.classList.add('mention-shortcut')
    element.title = `@${roleMentionLabel(role, roleMentionLabelOptionsFromSettings(deps.getStore().settings))}`
    element.addEventListener('click', event => {
      event.stopPropagation()
      deps.insertMention(role)
    })
    element.addEventListener('contextmenu', event => {
      event.preventDefault()
      event.stopPropagation()
      deps.insertMention(role)
    })
  }
}

function siteLabel(site: ChatSite | undefined): string {
  return chatSiteLabel(site)
}

function selectableModels(store: OpenTeamStore): Array<{ key: string; label: string; className: string }> {
  return [
    ...VISIBLE_CHAT_SITES.map(site => ({ key: modelKeyForSite(site), label: siteLabel(site), className: `site-pill-${site}` })),
    ...externalModels(store).map(model => ({ key: modelKeyForExternal(model.id), label: `API · ${model.name}`, className: 'site-pill-external' })),
  ]
}

function roleModelOption(role: GroupRole, store: OpenTeamStore): { key: string; label: string; className: string } {
  const key = roleModelKey(role, store)
  return selectableModels(store).find(model => model.key === key) ?? { key, label: 'API · 未配置', className: 'site-pill-external' }
}

// The link of a local agent member's conversation, while it is the conversation of the member's
// agent and folder now (its next task goes on there); https only.
export function roleRemoteUrl(role: GroupRole, store: OpenTeamStore): string | undefined {
  const conversation = role.localAgentConversation
  const model = role.externalModelId ? store.settings.externalModelsById[role.externalModelId] : undefined
  if (!conversation?.remoteUrl || model?.format !== 'local-agent') return undefined
  if (conversation.agentId !== model.localAgentId || conversation.workspace !== model.workspace) return undefined
  try {
    return new URL(conversation.remoteUrl).protocol === 'https:' ? conversation.remoteUrl : undefined
  } catch {
    return undefined
  }
}

// 这个群里都允许 holds: given for the agent and folder the member's model has now.
export function roleRunsAllowed(role: GroupRole, store: OpenTeamStore): boolean {
  const grant = role.runsAllowed
  const model = role.externalModelId ? store.settings.externalModelsById[role.externalModelId] : undefined
  if (!grant || role.modelSource !== 'external' || model?.format !== 'local-agent') return false
  return grant.agentId === model.localAgentId && grant.workspace === model.workspace
}

function roleModelKey(role: Pick<GroupRole, 'modelSource' | 'externalModelId' | 'chatSite'>, store: OpenTeamStore): string {
  if (role.modelSource === 'external' && role.externalModelId) return modelKeyForExternal(role.externalModelId)
  return modelKeyForSite(role.chatSite ?? store.settings.defaultChatSite)
}

function rolePatchForModelKey(key: string): { modelSource: RoleModelSource; chatSite?: ChatSite; externalModelId?: string } {
  const externalModelId = key.startsWith('external:') ? key.slice('external:'.length) : ''
  if (externalModelId) return { modelSource: 'external', externalModelId }
  return { modelSource: 'site', chatSite: visibleChatSite(key.startsWith('site:') ? key.slice('site:'.length) : key) }
}

function externalModels(store: OpenTeamStore): ExternalModelConfig[] {
  return store.settings.externalModelOrder
    .map(modelId => store.settings.externalModelsById[modelId])
    .filter((model): model is ExternalModelConfig => Boolean(model))
}

function modelKeyForSite(site: ChatSite): string {
  return `site:${site}`
}

function modelKeyForExternal(modelId: string): string {
  return `external:${modelId}`
}

function visibleChatSite(value: string | undefined): ChatSite {
  return isChatSite(value) ? value : 'gemini'
}

function statusPill(status: string, label: string): HTMLElement {
  const pill = document.createElement('span')
  pill.className = `status-pill status-${status}`
  pill.textContent = label
  return pill
}

function roleContextProgress(role: GroupRole, ui: (source: string) => string): HTMLElement {
  const progress = document.createElement('span')
  progress.className = 'role-meta-item'
  progress.textContent = ui(role.contextCursor > 0 ? `已读 ${role.contextCursor} 条` : '还没读过群消息')
  return progress
}

// Claude.ai sometimes refuses to load inside OpenTeam; removing the member and adding it again has
// brought it back (the user's report), so the advice says that first and the API as the fallback.
const CLAUDE_EMBED_ADVICE = 'Claude 网页这次没能在这里加载。把这个成员移出群聊，再重新添加，通常就能恢复。还不行的话，可以改用 Claude API：在「设置 → 模型」里添加 Anthropic 格式的模型，再让这个成员使用它。'

export function roleHealthAdvice(health: RolePageHealth, role?: Pick<GroupRole, 'chatSite' | 'modelSource'>): string {
  const claudeWeb = role?.modelSource !== 'external' && role?.chatSite === 'claude'
  if (health.reason === 'embed-blocked') return claudeWeb ? CLAUDE_EMBED_ADVICE : '这个网站会检查自己是否被嵌在别的页面里，发现后就拒绝运行，所以在 OpenTeam 里用不了它的网页版。可以改用这个模型的 API，在「设置 → 模型」里添加。'
  if (health.status === 'unresponsive' && claudeWeb) return CLAUDE_EMBED_ADVICE
  if (health.status === 'unresponsive') return '网页 20 秒内没有连上 OpenTeam。常见原因是网站跳转到了登录页、网络不通，或者网站拒绝在这里打开。可以先在新标签页打开网站登录，再点「重新加载」。'
  if (health.status === 'login-required') return '这个网站还没有登录。请在新标签页打开网站登录，然后点「重新加载」。'
  if (health.reason === 'verification') return '网站要求完成人机验证。请在新标签页打开网站完成验证，然后点「重新加载」。'
  if (health.reason === 'http-error') return '网站拒绝了这次访问，可能是网络、地区或访问频率的限制。稍后再试，或者换一个网络。'
  if (health.reason === 'overlay') return '页面上有弹窗（例如 Cookie 提示）挡住了输入框。点「查看网页」把它关掉。'
  if (health.reason === 'no-editor') return '页面里找不到输入框，可能还没加载完，或者网站改版了。可以点「重新加载」再试。'
  if (health.reason === 'site-error') return '网站显示了错误信息，消息可能发不出去。'
  return '网页暂时无法使用。可以点「重新加载」再试。'
}

function roleConnectionStatus(role: GroupRole, ui: (source: string) => string): HTMLElement {
  const status = document.createElement('span')
  status.className = 'role-meta-item'
  if (role.siteHealth) {
    const label = ui(siteHealthLabel(role.siteHealth.status))
    status.textContent = role.siteHealth.detail ? `${label}：${role.siteHealth.detail}` : label
    return status
  }
  status.textContent = ui(role.modelSource === 'external' ? '通过 API 回复' : role.geminiConversationUrl ? '网页已连接' : '等待连接')
  return status
}

function siteHealthLabel(status: NonNullable<GroupRole['siteHealth']>['status']): string {
  const labels: Record<NonNullable<GroupRole['siteHealth']>['status'], string> = {
    ready: '页面可用',
    generating: '页面回复中',
    error: '页面异常',
    blocked: '页面被阻止',
    unauthorized: '需要登录',
    loading: '页面加载中',
  }
  return labels[status]
}

function roleStatusLabel(status: RoleStatus): string {
  const labels: Record<RoleStatus, string> = {
    pending: '待唤醒',
    loading: '加载中',
    ready: '在线',
    thinking: '回复中',
    stopped: '已停止',
    error: '异常',
  }
  return labels[status]
}
