import type { OpenTeamStore } from '../group/types'
import { CLI_INSTALL_COMMAND, EXPECTED_CLI_VERSION, cliUpdateNeeded } from '../shared/cliVersion'
import type { OpenTeamControlConnectionState, OpenTeamControlConnectionStatus } from '../shared/localControlProtocol'

export function agentControlStatusState(store: OpenTeamStore, status: OpenTeamControlConnectionStatus): OpenTeamControlConnectionState {
  if (!store.settings.agentControlEnabled) return 'disabled'
  if (status.port === store.settings.agentControlPort && status.state !== 'disabled') return status.state
  return 'connecting'
}

// Connected to a daemon whose CLI is older than this extension was released with.
export function agentControlCliOutdated(store: OpenTeamStore, status: OpenTeamControlConnectionStatus, expected = EXPECTED_CLI_VERSION): boolean {
  return agentControlStatusState(store, status) === 'connected' && cliUpdateNeeded(status.cliVersion, expected)
}

export function agentControlStatusText(store: OpenTeamStore, status: OpenTeamControlConnectionStatus, expected = EXPECTED_CLI_VERSION): string {
  const port = store.settings.agentControlPort
  const state = agentControlStatusState(store, status)
  if (state === 'disabled') return `端口 ${port}，仅允许本机连接。开启后本机工具可创建群聊并发送任务。`
  if (agentControlCliOutdated(store, status, expected)) {
    const running = status.cliVersion ? `正在运行的是 ${status.cliVersion}` : '正在运行的是旧版本'
    return `已连接 OpenTeam CLI daemon（端口 ${port}），但 CLI 需要更新：${running}，这个版本的 OpenTeam 需要 ${expected} 或更新，否则部分功能不会生效。运行 ${CLI_INSTALL_COMMAND}，再运行 openteamcli daemon restart。`
  }
  if (state === 'connected') return `已连接 OpenTeam CLI daemon（端口 ${port}）。本机工具可以创建群聊并发送任务。`
  if (state === 'connecting') return `正在连接 OpenTeam CLI daemon（端口 ${port}）。`
  return `未连接 OpenTeam CLI daemon（端口 ${port}）。请安装 OpenTeam CLI，或运行 openteamcli daemon start 启动守护进程。`
}
