import { describe, expect, it } from 'vitest'
import { createDefaultStore } from '../group/store'
import { EXPECTED_CLI_VERSION } from '../shared/cliVersion'
import { translateUi } from '../shared/i18n'
import { agentControlCliOutdated, agentControlStatusText } from './agentControlStatusView'

describe('agent control status view', () => {
  it('prompts users to install the CLI or start the daemon when enabled but disconnected', () => {
    const store = createDefaultStore()
    store.settings.agentControlEnabled = true

    expect(agentControlStatusText(store, {
      state: 'disconnected',
      port: 19305,
      lastError: 'OpenTeam CLI daemon is not reachable.',
    })).toBe('未连接 OpenTeam CLI daemon（端口 19305）。请安装 OpenTeam CLI，或运行 openteamcli daemon start 启动守护进程。')
  })

  it('shows a connected status when the extension has joined the local daemon', () => {
    const store = createDefaultStore()
    store.settings.agentControlEnabled = true

    expect(agentControlStatusText(store, { state: 'connected', port: 19305, cliVersion: EXPECTED_CLI_VERSION })).toBe('已连接 OpenTeam CLI daemon（端口 19305）。本机工具可以创建群聊并发送任务。')
  })

  it('keeps the original explanatory copy while local agent control is off', () => {
    const store = createDefaultStore()

    expect(agentControlStatusText(store, { state: 'disabled', port: 19305 })).toBe('端口 19305，仅允许本机连接。开启后本机工具可创建群聊并发送任务。')
  })

  it('tells the user to update a CLI older than this extension needs, in both languages', () => {
    const store = createDefaultStore()
    store.settings.agentControlEnabled = true
    const install = 'npm install -g https://github.com/Lushangtu123/openteam/releases/latest/download/openteamcli.tgz'
    const old = { state: 'connected' as const, port: 19305, cliVersion: '0.10.0' }
    expect(agentControlCliOutdated(store, old, '0.11.0')).toBe(true)
    const text = agentControlStatusText(store, old, '0.11.0')
    expect(text).toBe(`已连接 OpenTeam CLI daemon（端口 19305），但 CLI 需要更新：正在运行的是 0.10.0，这个版本的 OpenTeam 需要 0.11.0 或更新，否则部分功能不会生效。运行 ${install}，再运行 openteamcli daemon restart。`)
    expect(translateUi(text, 'en')).toBe(`Connected to OpenTeam CLI daemon (port 19305), but the CLI needs updating: it runs 0.10.0, and this version of OpenTeam needs 0.11.0 or later, or some features will not work. Run ${install}, then openteamcli daemon restart.`)
    // A daemon from before the version report.
    const unreported = agentControlStatusText(store, { state: 'connected', port: 19305 }, '0.11.0')
    expect(unreported).toContain('正在运行的是旧版本，')
    expect(translateUi(unreported, 'en')).toContain('it runs an older version, and')
    // Up to date, or not connected: no update notice.
    expect(agentControlCliOutdated(store, { ...old, cliVersion: '0.11.0' }, '0.11.0')).toBe(false)
    expect(agentControlStatusText(store, { ...old, cliVersion: '0.11.0' }, '0.11.0')).toBe('已连接 OpenTeam CLI daemon（端口 19305）。本机工具可以创建群聊并发送任务。')
    expect(agentControlCliOutdated(store, { ...old, state: 'disconnected' }, '0.11.0')).toBe(false)
    store.settings.agentControlEnabled = false
    expect(agentControlCliOutdated(store, old, '0.11.0')).toBe(false)
  })
})
