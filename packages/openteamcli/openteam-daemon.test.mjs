import { afterEach, describe, expect, it } from 'vitest'
import { connect } from 'node:net'
import { createServer, request as httpRequest } from 'node:http'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_EXTENSION_ORIGINS, DEFAULT_PORT, createControlDaemon, isLoopbackHostHeader } from './openteam-daemon.mjs'

const EXTENSION_ORIGIN = DEFAULT_EXTENSION_ORIGINS[0]

describe('openteam local daemon', () => {
  const daemons = []
  const servers = []
  const tempDirs = []

  afterEach(async () => {
    await Promise.all(daemons.map(daemon => daemon.close()))
    await Promise.all(servers.map(server => closeServer(server)))
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
    daemons.length = 0
    servers.length = 0
    tempDirs.length = 0
  })

  it('uses the shared OpenTeam control default port', () => {
    expect(DEFAULT_PORT).toBe(19305)
  })

  it('names its CLI version on /ping and in its status, so the extension can tell an old one', async () => {
    const daemon = await createControlDaemon({ port: 0, token: 'test-token', logToConsole: false })
    daemons.push(daemon)
    const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
    expect(await (await fetch(`http://127.0.0.1:${daemon.port}/ping`)).json()).toEqual({ ok: true, version })
    expect(daemon.status().daemonVersion).toBe(version)
  })

  it('forwards authenticated HTTP commands to the connected extension WebSocket', async () => {
    const daemon = await createControlDaemon({ port: 0, token: 'test-token', logToConsole: false })
    daemons.push(daemon)
    const extension = new WebSocket(`ws://127.0.0.1:${daemon.port}/ext?profileId=test-profile`, { headers: { Origin: EXTENSION_ORIGIN } })
    const commands = []
    extension.addEventListener('open', () => {
      extension.send(JSON.stringify({
        type: 'hello',
        extensionVersion: '1.0.0',
        protocolVersion: 1,
        profileId: 'test-profile',
        capabilities: ['chat.list'],
      }))
    })
    extension.addEventListener('message', event => {
      const message = JSON.parse(String(event.data))
      if (message.type !== 'command') return
      commands.push(message.command)
      extension.send(JSON.stringify({
        type: 'result',
        result: {
          id: message.command.id,
          ok: true,
          data: { chats: [{ id: 'chat-1', name: '评审群' }] },
        },
      }))
    })
    await waitFor(() => daemon.status().extensionConnected)

    const response = await fetch(`http://127.0.0.1:${daemon.port}/command`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-OpenTeam': '1',
        Authorization: 'Bearer test-token',
      },
      body: JSON.stringify({ id: 'cmd-1', action: 'chat.list' }),
    })

    await expect(response.json()).resolves.toEqual({
      id: 'cmd-1',
      ok: true,
      data: { chats: [{ id: 'chat-1', name: '评审群' }] },
    })
    expect(commands).toEqual([{ id: 'cmd-1', action: 'chat.list' }])
    extension.close()
  })

  it('rejects commands when the bearer token is missing', async () => {
    const daemon = await createControlDaemon({ port: 0, token: 'test-token', logToConsole: false })
    daemons.push(daemon)

    const response = await fetch(`http://127.0.0.1:${daemon.port}/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-OpenTeam': '1' },
      body: JSON.stringify({ id: 'cmd-1', action: 'chat.list' }),
    })

    expect(response.status).toBe(401)
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'permission_denied' },
    })
  })

  it('accepts fragmented extension WebSocket messages', async () => {
    const daemon = await createControlDaemon({ port: 0, token: 'test-token', logToConsole: false })
    daemons.push(daemon)
    const socket = await openRawWebSocket(daemon.port, '/ext?profileId=test-profile')
    const hello = JSON.stringify({
      type: 'hello',
      extensionVersion: '1.0.0',
      protocolVersion: 1,
      profileId: 'test-profile',
      capabilities: ['chat.list'],
    })

    socket.write(clientFrame(hello.slice(0, 31), 1, false))
    socket.write(clientFrame(hello.slice(31), 0, true))

    await waitFor(() => daemon.status().extensionVersion === '1.0.0')
    expect(daemon.status()).toMatchObject({
      extensionConnected: true,
      extensionVersion: '1.0.0',
      protocolVersion: 1,
      profiles: [expect.objectContaining({ profileId: 'test-profile' })],
    })
    socket.destroy()
  })

  it('rejects extension WebSocket upgrades from web pages and keeps the real extension connected', async () => {
    const daemon = await createControlDaemon({ port: 0, token: 'test-token', logToConsole: false })
    daemons.push(daemon)
    const extension = await openRawWebSocket(daemon.port, '/ext?profileId=real')
    await waitFor(() => daemon.status().extensionConnected)

    const fromWebPage = await openRawWebSocket(daemon.port, '/ext?profileId=attacker', { origin: 'https://evil.example' })
    const withoutOrigin = await openRawWebSocket(daemon.port, '/ext?profileId=attacker', { origin: null })

    expect(fromWebPage.response).toMatch(/^HTTP\/1\.1 403/)
    expect(withoutOrigin.response).toMatch(/^HTTP\/1\.1 403/)
    expect(daemon.status().profiles).toEqual([expect.objectContaining({ profileId: 'real' })])
    extension.destroy()
  })

  it('accepts extension origins configured for development builds', async () => {
    const devOrigin = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop'
    const daemon = await createControlDaemon({ port: 0, token: 'test-token', logToConsole: false, allowedExtensionOrigins: [devOrigin] })
    daemons.push(daemon)

    const socket = await openRawWebSocket(daemon.port, '/ext?profileId=dev', { origin: devOrigin })

    expect(socket.response).toMatch(/^HTTP\/1\.1 101/)
    await waitFor(() => daemon.status().extensionConnected)
    socket.destroy()
  })

  it('rejects HTTP requests whose Host header is not loopback to block DNS rebinding', async () => {
    const daemon = await createControlDaemon({ port: 0, token: 'test-token', logToConsole: false })
    daemons.push(daemon)

    // fetch() drops a custom Host header, so use node:http to send it as a rebinding page would.
    const statusFor = host => new Promise((resolve, reject) => {
      httpRequest({ host: '127.0.0.1', port: daemon.port, path: '/status', headers: { Host: host } }, response => {
        response.resume()
        resolve(response.statusCode)
      }).on('error', reject).end()
    })

    expect(await statusFor(`attacker.example:${daemon.port}`)).toBe(403)
    expect(await statusFor(`127.0.0.1:${daemon.port}`)).toBe(200)
    expect(isLoopbackHostHeader('localhost:19305')).toBe(true)
    expect(isLoopbackHostHeader('[::1]:19305')).toBe(true)
    expect(isLoopbackHostHeader('127.0.0.1.attacker.example')).toBe(false)
    expect(isLoopbackHostHeader(undefined)).toBe(false)
  })

  it('runs a local ACP agent for the extension: events stream back, permissions are asked, the folder is enforced', async () => {
    const { realpathSync, readFileSync, existsSync } = await import('node:fs')
    const { resolve } = await import('node:path')
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'ot-daemon-acp-')))
    tempDirs.push(workspace)
    const daemon = await createControlDaemon({
      port: 0,
      token: 'test-token',
      logToConsole: false,
      acpAgents: [
        { id: 'mock', name: 'Mock agent', type: 'stdio', command: process.execPath, args: [resolve(import.meta.dirname, 'test-fixtures/mock-acp-agent.mjs')], mode: 'default', cwdAllowlist: [workspace] },
        { id: 'remote', name: 'Remote', type: 'websocket', url: 'ws://127.0.0.1:1', cwdAllowlist: [workspace] },
      ],
    })
    daemons.push(daemon)
    const extension = new WebSocket(`ws://127.0.0.1:${daemon.port}/ext?profileId=test-profile`, { headers: { Origin: EXTENSION_ORIGIN } })
    const responses = new Map()
    const events = []
    extension.addEventListener('message', event => {
      const message = JSON.parse(String(event.data))
      if (message.type === 'response') responses.set(message.response.id, message.response)
      if (message.type === 'agent-event') {
        events.push(message.event)
        if (message.event.kind === 'permission') {
          extension.send(JSON.stringify({ type: 'request', request: { id: 'perm', action: 'agent.permission', payload: { runId: message.runId, permissionId: message.event.permissionId, optionId: 'allow' } } }))
        }
      }
    })
    await waitFor(() => daemon.status().extensionConnected)
    const ask = async (id, action, payload) => {
      extension.send(JSON.stringify({ type: 'request', request: { id, action, payload } }))
      await waitFor(() => responses.has(id))
      return responses.get(id)
    }

    expect((await ask('list', 'agent.list', {})).data.agents.map(agent => agent.id)).toEqual(['mock', 'remote'])
    expect(await ask('outside', 'agent.run', { agentId: 'mock', prompt: 'x', cwd: tmpdir() })).toMatchObject({ ok: false, error: { code: 'workspace_not_allowed' } })
    expect(await ask('ws', 'agent.run', { agentId: 'remote', prompt: 'x', cwd: workspace })).toMatchObject({ ok: false, error: { code: 'unsupported_agent_endpoint' } })
    expect(await ask('bad', 'chat.list', {})).toMatchObject({ ok: false, error: { code: 'unsupported_action' } })

    const started = await ask('run', 'agent.run', { agentId: 'mock', prompt: '写个文件', cwd: workspace })
    expect(started).toMatchObject({ ok: true, data: { runId: expect.any(String) } })
    await waitFor(() => events.some(event => event.kind === 'done'))
    expect(events.map(event => event.kind)).toEqual(expect.arrayContaining(['started', 'text', 'tool', 'permission', 'file', 'done']))
    expect(events.find(event => event.kind === 'permission')).toMatchObject({ title: '写入 hello.txt', toolKind: 'edit', options: [{ optionId: 'allow' }, { optionId: 'reject' }] })
    expect(events.find(event => event.kind === 'done').output).toContain('已写入 hello.txt。')
    expect(events.find(event => event.kind === 'done').output).toContain('（default）')
    // The agent's conversation, for the member's next task to go on with.
    expect(events.find(event => event.kind === 'started')).toEqual({ kind: 'started', conversationId: 'session-1' })
    expect(events.find(event => event.kind === 'done').conversationId).toBe('session-1')
    expect(readFileSync(join(workspace, 'hello.txt'), 'utf8')).toContain('写个文件')
    expect(existsSync(join(workspace, 'hello.txt'))).toBe(true)
    extension.close()
  })

  it('keeps a Claude Code member\'s session open between its tasks, with Remote Control on', async () => {
    const { realpathSync } = await import('node:fs')
    const { resolve } = await import('node:path')
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'ot-daemon-kept-')))
    tempDirs.push(workspace)
    const daemon = await createControlDaemon({
      port: 0,
      token: 'test-token',
      logToConsole: false,
      maxKeptSessions: 1,
      acpAgents: [{ id: 'claude', type: 'stdio', command: process.execPath, args: [resolve(import.meta.dirname, 'test-fixtures/mock-acp-agent.mjs')], env: { MOCK_ACP_RC: '1' }, keepSession: true, mode: 'default', cwdAllowlist: [workspace] }],
    })
    daemons.push(daemon)
    const extension = new WebSocket(`ws://127.0.0.1:${daemon.port}/ext?profileId=test-profile`, { headers: { Origin: EXTENSION_ORIGIN } })
    const responses = new Map()
    const runs = new Map()
    extension.addEventListener('message', event => {
      const message = JSON.parse(String(event.data))
      if (message.type === 'response') responses.set(message.response.id, message.response)
      if (message.type === 'agent-event') runs.set(message.runId, [...(runs.get(message.runId) ?? []), message.event])
    })
    await waitFor(() => daemon.status().extensionConnected)
    const task = async (id, payload) => {
      extension.send(JSON.stringify({ type: 'request', request: { id, action: 'agent.run', payload: { agentId: 'claude', cwd: workspace, title: 'OpenTeam · 群 · 成员', ...payload } } }))
      await waitFor(() => responses.has(id))
      const runId = responses.get(id).data.runId
      await waitFor(() => (runs.get(runId) ?? []).some(event => event.kind === 'done' || event.kind === 'error'))
      return runs.get(runId)
    }

    const first = await task('one', { prompt: 'COUNT' })
    const conversationId = first[0].conversationId
    const remoteUrl = `https://claude.ai/code/remote-${conversationId}`
    expect(first[0]).toEqual({ kind: 'started', conversationId, remoteUrl })
    expect(first.at(-1)).toMatchObject({ kind: 'done', output: `第 1 个任务（default，${workspace}）`, conversationId, remoteUrl })

    // The same process: it counts on.
    const second = await task('two', { prompt: 'COUNT', conversationId })
    expect(second[0]).toEqual({ kind: 'started', conversationId, continued: true, remoteUrl })
    expect(second.at(-1).output).toContain('第 2 个任务')

    // Used at claude.ai between tasks: the next task's events say what was said there, after started.
    await task('web', { prompt: 'WEB', conversationId })
    await new Promise(resolve => setTimeout(resolve, 300))
    const afterWeb = await task('after-web', { prompt: 'COUNT', conversationId })
    expect(afterWeb.slice(0, 2)).toEqual([
      { kind: 'started', conversationId, continued: true, remoteUrl },
      { kind: 'elsewhere', entries: [{ role: 'user', text: '说一个数字' }, { role: 'agent', text: '7' }], tools: 1, where: 'claude.ai' },
    ])
    // Told once.
    expect((await task('after-that', { prompt: 'COUNT', conversationId })).some(event => event.kind === 'elsewhere')).toBe(false)

    // Answered at claude.ai: OpenTeam's question is withdrawn.
    const away = await task('three', { prompt: 'AWAY', conversationId })
    const asked = away.find(event => event.kind === 'permission')
    expect(away).toContainEqual({ kind: 'permission-withdrawn', permissionId: asked.permissionId })
    expect(away.at(-1).output).toContain('已写入 hello.txt。')

    // Another member's session closes the least recently used one; its next task resumes it.
    const other = await task('four', { prompt: 'COUNT' })
    expect(other[0].conversationId).not.toBe(conversationId)
    const resumed = await task('five', { prompt: 'COUNT', conversationId })
    expect(resumed[0]).toEqual({ kind: 'started', conversationId, continued: true, remoteUrl })
    expect(resumed.at(-1).output).toContain('第 1 个任务')
    extension.close()
  })

  it('lists the members\' open sessions, closes them on request (not while working), and closes those left idle', async () => {
    const { realpathSync } = await import('node:fs')
    const { resolve } = await import('node:path')
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'ot-daemon-sessions-')))
    tempDirs.push(workspace)
    const logged = []
    const daemon = await createControlDaemon({
      port: 0,
      token: 'test-token',
      logToConsole: false,
      keptSessionIdleMs: 1_200,
      onLog: (event, details) => logged.push({ event, details }),
      acpAgents: [{ id: 'claude', type: 'stdio', command: process.execPath, args: [resolve(import.meta.dirname, 'test-fixtures/mock-acp-agent.mjs')], env: { MOCK_ACP_RC: '1', MOCK_ACP_LATER_MS: '700' }, keepSession: true, mode: 'default', cwdAllowlist: [workspace] }],
    })
    daemons.push(daemon)
    const extension = new WebSocket(`ws://127.0.0.1:${daemon.port}/ext?profileId=test-profile`, { headers: { Origin: EXTENSION_ORIGIN } })
    const responses = new Map()
    const runs = new Map()
    extension.addEventListener('message', event => {
      const message = JSON.parse(String(event.data))
      if (message.type === 'response') responses.set(message.response.id, message.response)
      if (message.type === 'agent-event') runs.set(message.runId, [...(runs.get(message.runId) ?? []), message.event])
    })
    await waitFor(() => daemon.status().extensionConnected)
    const start = async (id, payload) => {
      extension.send(JSON.stringify({ type: 'request', request: { id, action: 'agent.run', payload: { agentId: 'claude', cwd: workspace, ...payload } } }))
      await waitFor(() => responses.has(id))
      return responses.get(id).data.runId
    }
    const finished = runId => waitFor(() => (runs.get(runId) ?? []).some(event => ['done', 'error', 'cancelled'].includes(event.kind)), 5_000)
    const ask = async (action, payload) => (await authenticatedCommand(daemon, { id: action, action, payload })).json()

    const first = await start('one', { prompt: 'COUNT', title: 'OpenTeam · 群 · 甲' })
    await finished(first)
    const conversationId = runs.get(first)[0].conversationId
    const listed = await ask('agent.sessions')
    expect(listed).toMatchObject({ ok: true, data: { idleCloseHours: 1_200 / 3_600_000, sessions: [{ agentId: 'claude', conversationId, title: 'OpenTeam · 群 · 甲', cwd: workspace, remoteUrl: `https://claude.ai/code/remote-${conversationId}`, busy: false }] } })
    expect(Date.parse(listed.data.sessions[0].lastActiveAt)).toBeGreaterThan(0)
    // The list needs the token: /status answers anyone on this machine.
    expect(JSON.stringify(daemon.status())).not.toContain(conversationId)

    // A session at work is not closed; stopping the reply comes first.
    const slow = await start('slow', { prompt: 'SLOW', conversationId })
    await waitFor(async () => (await ask('agent.sessions')).data.sessions[0]?.busy === true, 3_000)
    expect(await ask('agent.session.close', { conversationId })).toMatchObject({ ok: false, error: { code: 'session_busy' } })
    expect(await ask('agent.session.close', { all: true })).toMatchObject({ ok: true, data: { closed: [], busy: [conversationId] } })
    extension.send(JSON.stringify({ type: 'request', request: { id: 'stop', action: 'agent.cancel', payload: { runId: slow } } }))
    await finished(slow)

    expect(await ask('agent.session.close', { conversationId: 'nope' })).toMatchObject({ ok: false, error: { code: 'session_not_found' } })
    expect(await ask('agent.session.close', {})).toMatchObject({ ok: false, error: { code: 'invalid_payload' } })
    // A stopped task's session closes by itself (the adapter may not stop at once); else it is closed here.
    await waitFor(async () => (await ask('agent.sessions')).data.sessions.every(session => !session.busy), 3_000)
    const left = (await ask('agent.sessions')).data.sessions
    if (left.length) expect(await ask('agent.session.close', { conversationId })).toMatchObject({ ok: true, data: { closed: [conversationId] } })
    expect((await ask('agent.sessions')).data.sessions).toEqual([])

    // Its next task resumes the conversation.
    const again = await start('again', { prompt: 'LATER', conversationId })
    await finished(again)
    expect(runs.get(again)[0]).toMatchObject({ conversationId, continued: true })
    // Work seen after the task (claude.ai) keeps it open past the idle time counted from the task.
    await new Promise(resolve => setTimeout(resolve, 1_400))
    expect((await ask('agent.sessions')).data.sessions).toHaveLength(1)
    // Left idle: closed, and said so in the log.
    await waitFor(async () => (await ask('agent.sessions')).data.sessions.length === 0, 3_000)
    expect(logged).toContainEqual({ event: 'agent:session-idle', details: expect.objectContaining({ agentId: 'claude', conversationId }) })
    extension.close()
  }, 20_000)

  it('runs an Antigravity member for the extension in a conversation of its own, titled as OpenTeam asks', async () => {
    const { realpathSync } = await import('node:fs')
    const { standIn, userInput, answer, command } = await import('./test-fixtures/antigravity-stand-in.mjs')
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'ot-daemon-ag-')))
    tempDirs.push(workspace)
    const ag = await standIn({
      snapshots: [['RUNNING', [userInput('x'), command('ls', 'CORTEX_STEP_STATUS_RUNNING')]], ['IDLE', [userInput('x'), command('ls'), answer('两个文件。')]]],
      servers,
      folders: tempDirs,
    })
    const daemon = await createControlDaemon({
      port: 0,
      token: 'test-token',
      logToConsole: false,
      antigravity: { hubFolder: ag.hubFolder, pollMs: 5 },
      acpAgents: [{ id: 'antigravity', name: 'Antigravity', type: 'antigravity', model: 'Hydrogen (Low)', cwdAllowlist: [workspace] }],
    })
    daemons.push(daemon)
    const extension = new WebSocket(`ws://127.0.0.1:${daemon.port}/ext?profileId=test-profile`, { headers: { Origin: EXTENSION_ORIGIN } })
    const responses = new Map()
    const events = []
    extension.addEventListener('message', event => {
      const message = JSON.parse(String(event.data))
      if (message.type === 'response') responses.set(message.response.id, message.response)
      if (message.type === 'agent-event') events.push(message.event)
    })
    await waitFor(() => daemon.status().extensionConnected)
    const ask = async (id, action, payload) => {
      extension.send(JSON.stringify({ type: 'request', request: { id, action, payload } }))
      await waitFor(() => responses.has(id))
      return responses.get(id)
    }

    expect((await ask('list', 'agent.list', {})).data.agents).toEqual([expect.objectContaining({ id: 'antigravity', type: 'antigravity' })])
    expect(await ask('outside', 'agent.run', { agentId: 'antigravity', prompt: 'x', cwd: tmpdir() })).toMatchObject({ ok: false, error: { code: 'workspace_not_allowed' } })
    expect(await ask('run', 'agent.run', { agentId: 'antigravity', prompt: '列文件', cwd: workspace, title: 'OpenTeam · 群 · 成员' })).toMatchObject({ ok: true })
    await waitFor(() => events.some(event => event.kind === 'done'))
    expect(events.map(event => event.kind)).toEqual(['started', 'tool', 'tool', 'text', 'done'])
    expect(events.at(-1)).toMatchObject({ output: '两个文件。', stopReason: 'end_turn', conversationId: 'cascade-1' })
    expect(events[0]).toEqual({ kind: 'started', conversationId: 'cascade-1' })
    expect(ag.called('UpdateConversationAnnotations')[0].body.annotations.title).toBe('OpenTeam · 群 · 成员')
    expect(ag.called('SendUserCascadeMessage')[0].body.cascadeConfig.plannerConfig.planModel).toBe('MODEL_LOW')
    extension.close()
  })

  it('goes on in the Antigravity conversation the extension names', async () => {
    const { realpathSync } = await import('node:fs')
    const { standIn, userInput, answer } = await import('./test-fixtures/antigravity-stand-in.mjs')
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'ot-daemon-ag-')))
    tempDirs.push(workspace)
    const before = [userInput('上次'), answer('上次的回答')]
    const ag = await standIn({ existing: { id: 'old-1', steps: before }, snapshots: [['IDLE', [...before, userInput('x'), answer('接着做了')]]], servers, folders: tempDirs })
    const daemon = await createControlDaemon({ port: 0, token: 'test-token', logToConsole: false, antigravity: { hubFolder: ag.hubFolder, pollMs: 5 }, acpAgents: [{ id: 'antigravity', type: 'antigravity', cwdAllowlist: [workspace] }] })
    daemons.push(daemon)
    const extension = new WebSocket(`ws://127.0.0.1:${daemon.port}/ext?profileId=test-profile`, { headers: { Origin: EXTENSION_ORIGIN } })
    const events = []
    extension.addEventListener('message', event => {
      const message = JSON.parse(String(event.data))
      if (message.type === 'agent-event') events.push(message.event)
    })
    await waitFor(() => daemon.status().extensionConnected)
    extension.send(JSON.stringify({ type: 'request', request: { id: 'run', action: 'agent.run', payload: { agentId: 'antigravity', prompt: 'x', cwd: workspace, conversationId: 'old-1' } } }))
    await waitFor(() => events.some(event => event.kind === 'done'))
    expect(events.at(-1)).toMatchObject({ kind: 'done', output: '接着做了', conversationId: 'old-1' })
    expect(ag.called('StartCascade')).toEqual([])
    extension.close()
  })

  it('runs an Antigravity agent from the command line too', async () => {
    const { realpathSync } = await import('node:fs')
    const { standIn, userInput, answer } = await import('./test-fixtures/antigravity-stand-in.mjs')
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'ot-daemon-ag-')))
    tempDirs.push(workspace)
    const ag = await standIn({ snapshots: [['IDLE', [userInput('x'), answer('OK')]]], servers, folders: tempDirs })
    const daemon = await createControlDaemon({
      port: 0,
      token: 'test-token',
      logToConsole: false,
      antigravity: { hubFolder: ag.hubFolder, pollMs: 5 },
      acpAgents: [{ id: 'antigravity', type: 'antigravity', cwdAllowlist: [workspace] }],
    })
    daemons.push(daemon)
    const response = await authenticatedCommand(daemon, { action: 'agent.run', payload: { agentId: 'antigravity', prompt: 'x', cwd: workspace } })
    expect(await response.json()).toMatchObject({ ok: true, data: { run: { status: 'completed', output: 'OK' } } })
  })

  it('keeps an Antigravity entry and the model it names', async () => {
    const { normalizeAcpAgents } = await import('./openteam-daemon.mjs')
    expect(normalizeAcpAgents([{ id: 'ag', type: 'antigravity', model: ' Hydrogen (Low) ', cwdAllowlist: ['/tmp/x'] }])[0]).toMatchObject({ type: 'antigravity', model: 'Hydrogen (Low)' })
    expect(normalizeAcpAgents([{ id: 'other', type: 'stdio', command: 'x' }])[0].model).toBeUndefined()
  })

  it('runs an agent on another machine in its own folder there, the same subfolder as here', async () => {
    const { realpathSync } = await import('node:fs')
    const { resolve } = await import('node:path')
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'ot-daemon-remote-')))
    tempDirs.push(workspace)
    mkdirSync(join(workspace, 'demo'))
    const daemon = await createControlDaemon({
      port: 0,
      token: 'test-token',
      logToConsole: false,
      acpAgents: [{ id: 'vm', name: 'DeepSeek（VM）', type: 'stdio', command: process.execPath, args: [resolve(import.meta.dirname, 'test-fixtures/mock-acp-agent.mjs')], cwdAllowlist: [workspace], remoteCwd: '/home/purge/workspace/' }],
    })
    daemons.push(daemon)
    const extension = new WebSocket(`ws://127.0.0.1:${daemon.port}/ext?profileId=test-profile`, { headers: { Origin: EXTENSION_ORIGIN } })
    const responses = new Map()
    const events = []
    extension.addEventListener('message', event => {
      const message = JSON.parse(String(event.data))
      if (message.type === 'response') responses.set(message.response.id, message.response)
      if (message.type === 'agent-event') events.push(message.event)
    })
    await waitFor(() => daemon.status().extensionConnected)
    const ask = async (id, action, payload) => {
      extension.send(JSON.stringify({ type: 'request', request: { id, action, payload } }))
      await waitFor(() => responses.has(id))
      return responses.get(id)
    }
    expect((await ask('list', 'agent.list', {})).data.agents[0]).toMatchObject({ id: 'vm', remoteCwd: '/home/purge/workspace' })
    await ask('run', 'agent.run', { agentId: 'vm', prompt: 'WHERE', cwd: join(workspace, 'demo') })
    await waitFor(() => events.some(event => event.kind === 'done'))
    expect(events.find(event => event.kind === 'done').output).toBe('工作目录：/home/purge/workspace/demo；可读：false；可写：false')
    extension.close()
  })

  it('reads a remote folder only as an absolute path without .. steps, and maps subfolders onto it', async () => {
    const { normalizeAcpAgents, agentFolder } = await import('./openteam-daemon.mjs')
    const agents = normalizeAcpAgents([
      { id: 'a', type: 'stdio', command: 'ssh', cwdAllowlist: ['/Users/me/vm'], remoteCwd: '/home/purge/ws//' },
      { id: 'b', type: 'stdio', command: 'ssh', cwdAllowlist: ['/Users/me/vm'], remoteCwd: 'home/purge' },
      { id: 'c', type: 'stdio', command: 'ssh', cwdAllowlist: ['/Users/me/vm'], remoteCwd: '/home/../etc' },
      { id: 'd', type: 'stdio', command: 'claude', cwdAllowlist: ['/Users/me/code'] },
    ])
    expect(agents.map(agent => agent.remoteCwd)).toEqual(['/home/purge/ws', undefined, undefined, undefined])
    expect(agentFolder(agents[0], '/Users/me/vm')).toEqual({ agentCwd: '/home/purge/ws' })
    expect(agentFolder(agents[0], '/Users/me/vm/demo/src')).toEqual({ agentCwd: '/home/purge/ws/demo/src' })
    expect(agentFolder(agents[3], '/Users/me/code')).toEqual({})
  })

  it('starts Claude Code entries without a mode in the mode that asks', async () => {
    const { normalizeAcpAgents } = await import('./openteam-daemon.mjs')
    const [old, auto, other] = normalizeAcpAgents([
      { id: 'claude-code', type: 'stdio', command: 'npx', args: ['-y', '@agentclientprotocol/claude-agent-acp'] },
      { id: 'claude-auto', type: 'stdio', command: 'npx', args: ['-y', '@agentclientprotocol/claude-agent-acp@0.101.0'], mode: 'auto' },
      { id: 'codex', type: 'stdio', command: 'npx', args: ['-y', '@agentclientprotocol/codex-acp'] },
    ])
    expect([old.mode, auto.mode, other.mode]).toEqual(['default', 'auto', undefined])
    // Only an entry that says so has keepSession; Claude Code's adapter keeps its session anyway.
    const [kept, notKept] = normalizeAcpAgents([
      { id: 'a', type: 'stdio', command: 'x', keepSession: true },
      { id: 'b', type: 'stdio', command: 'npx', args: ['-y', '@agentclientprotocol/claude-agent-acp'], keepSession: 'no' },
    ])
    expect([kept.keepSession, 'keepSession' in notKept]).toEqual([true, false])
  })

  it('lists configured ACP agents without requiring an extension connection', async () => {
    const daemon = await createControlDaemon({
      port: 0,
      token: 'test-token',
      logToConsole: false,
      acpAgents: [{
        id: 'opencode',
        name: 'OpenCode',
        type: 'websocket',
        url: 'ws://127.0.0.1:3030',
        enabled: true,
        cwdAllowlist: [process.cwd()],
      }],
    })
    daemons.push(daemon)

    const response = await authenticatedCommand(daemon, {
      id: 'cmd-agent-list',
      action: 'agent.list',
    })

    await expect(response.json()).resolves.toEqual({
      id: 'cmd-agent-list',
      ok: true,
      data: {
        agents: [{
          id: 'opencode',
          name: 'OpenCode',
          type: 'websocket',
          enabled: true,
          cwdAllowlist: [process.cwd()],
        }],
        capabilities: ['agent.list', 'agent.run', 'agent.cancel', 'agent.read', 'agent.permission'],
      },
    })
  })

  it('loads ACP agent configuration from a JSON file', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'openteam-acp-config-'))
    tempDirs.push(tempDir)
    const configPath = join(tempDir, 'acp-agents.json')
    writeFileSync(configPath, JSON.stringify({
      agents: [{
        id: 'configured-agent',
        name: 'Configured Agent',
        type: 'websocket',
        url: 'ws://127.0.0.1:3030',
        enabled: true,
        cwdAllowlist: [process.cwd()],
      }],
    }))
    const daemon = await createControlDaemon({
      port: 0,
      token: 'test-token',
      logToConsole: false,
      agentConfigPath: configPath,
    })
    daemons.push(daemon)

    const response = await authenticatedCommand(daemon, {
      id: 'cmd-agent-list',
      action: 'agent.list',
    })

    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      data: {
        agents: [{
          id: 'configured-agent',
          name: 'Configured Agent',
        }],
      },
    })
  })

  it('runs a configured WebSocket ACP agent through JSON-RPC', async () => {
    const acp = await createMockAcpServer(message => ({
      jsonrpc: '2.0',
      id: message.id,
      result: { content: [{ type: 'text', text: 'done from acp' }] },
    }))
    servers.push(acp.server)
    const daemon = await createControlDaemon({
      port: 0,
      token: 'test-token',
      logToConsole: false,
      acpAgents: [{
        id: 'opencode',
        name: 'OpenCode',
        type: 'websocket',
        url: `ws://127.0.0.1:${acp.port}`,
        enabled: true,
        cwdAllowlist: [process.cwd()],
      }],
    })
    daemons.push(daemon)

    const response = await authenticatedCommand(daemon, {
      id: 'cmd-agent-run',
      action: 'agent.run',
      payload: {
        agentId: 'opencode',
        prompt: 'Please inspect the repo',
        cwd: process.cwd(),
      },
    })

    await expect(response.json()).resolves.toMatchObject({
      id: 'cmd-agent-run',
      ok: true,
      data: {
        run: {
          id: expect.any(String),
          agentId: 'opencode',
          status: 'completed',
          cwd: process.cwd(),
          output: 'done from acp',
          result: { content: [{ type: 'text', text: 'done from acp' }] },
        },
      },
    })
    expect(acp.messages).toEqual([{
      jsonrpc: '2.0',
      id: expect.any(String),
      method: 'session/prompt',
      params: {
        prompt: 'Please inspect the repo',
        cwd: process.cwd(),
      },
    }])
  })

  it('rejects ACP runs outside the configured workspace allowlist', async () => {
    const daemon = await createControlDaemon({
      port: 0,
      token: 'test-token',
      logToConsole: false,
      acpAgents: [{
        id: 'opencode',
        name: 'OpenCode',
        type: 'websocket',
        url: 'ws://127.0.0.1:3030',
        enabled: true,
        cwdAllowlist: [process.cwd()],
      }],
    })
    daemons.push(daemon)

    const response = await authenticatedCommand(daemon, {
      id: 'cmd-agent-run',
      action: 'agent.run',
      payload: {
        agentId: 'opencode',
        prompt: 'Please inspect /etc',
        cwd: '/etc',
      },
    })

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toMatchObject({
      id: 'cmd-agent-run',
      ok: false,
      error: {
        code: 'workspace_not_allowed',
      },
    })
  })
})

function authenticatedCommand(daemon, body) {
  return fetch(`http://127.0.0.1:${daemon.port}/command`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-OpenTeam': '1',
      Authorization: 'Bearer test-token',
    },
    body: JSON.stringify(body),
  })
}

async function waitFor(predicate, timeoutMs = 1_000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('waitFor timed out')
}

function openRawWebSocket(port, path, { origin = EXTENSION_ORIGIN } = {}) {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1')
    socket.once('error', reject)
    socket.once('connect', () => {
      socket.write([
        `GET ${path} HTTP/1.1`,
        'Host: 127.0.0.1',
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        ...(origin ? [`Origin: ${origin}`] : []),
        '',
        '',
      ].join('\r\n'))
    })
    let response = ''
    socket.on('data', chunk => {
      if (socket.response !== undefined) return
      response += chunk.toString('utf8')
      if (!response.includes('\r\n\r\n')) return
      socket.off('error', reject)
      socket.response = response
      resolve(socket)
    })
  })
}

function clientFrame(data, opcode, fin) {
  const payload = Buffer.from(data)
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78])
  const length = payload.length
  const header = length < 126
    ? Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | length])
    : Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | 126, length >> 8, length & 0xff])
  const masked = Buffer.from(payload)
  for (let index = 0; index < masked.length; index += 1) masked[index] ^= mask[index % 4]
  return Buffer.concat([header, mask, masked])
}

async function createMockAcpServer(reply) {
  const messages = []
  const sockets = new Set()
  const server = createServer()
  server.__sockets = sockets
  server.on('upgrade', (request, socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    const key = request.headers['sec-websocket-key']
    if (typeof key !== 'string') {
      socket.destroy()
      return
    }
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${webSocketAcceptKey(key)}`,
      '',
      '',
    ].join('\r\n'))
    let buffer = Buffer.alloc(0)
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk])
      buffer = readServerFrames(buffer, frame => {
        if (frame.opcode === 8) {
          socket.end()
          return
        }
        if (frame.opcode !== 1) return
        const message = JSON.parse(frame.payload.toString('utf8'))
        messages.push(message)
        socket.write(serverFrame(JSON.stringify(reply(message))))
      })
    })
  })
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen)
      resolveListen(undefined)
    })
  })
  return {
    server,
    messages,
    port: server.address().port,
  }
}

function webSocketAcceptKey(key) {
  return createHash('sha1')
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest('base64')
}

function closeServer(server) {
  if (server.__sockets) {
    for (const socket of server.__sockets) socket.destroy()
    server.__sockets.clear()
  }
  return new Promise(resolve => server.close(() => resolve(undefined)))
}

function readServerFrames(buffer, onFrame) {
  let offset = 0
  while (buffer.length - offset >= 2) {
    const first = buffer[offset]
    const second = buffer[offset + 1]
    const fin = Boolean(first & 0x80)
    const opcode = first & 0x0f
    const masked = Boolean(second & 0x80)
    let length = second & 0x7f
    let headerLength = 2
    if (length === 126) {
      if (buffer.length - offset < 4) break
      length = buffer.readUInt16BE(offset + 2)
      headerLength = 4
    }
    const maskLength = masked ? 4 : 0
    const frameLength = headerLength + maskLength + length
    if (buffer.length - offset < frameLength) break
    const mask = masked ? buffer.subarray(offset + headerLength, offset + headerLength + 4) : undefined
    const payloadStart = offset + headerLength + maskLength
    const payload = Buffer.from(buffer.subarray(payloadStart, payloadStart + length))
    if (mask) {
      for (let index = 0; index < payload.length; index += 1) payload[index] ^= mask[index % 4]
    }
    onFrame({ fin, opcode, payload })
    offset += frameLength
  }
  return buffer.subarray(offset)
}

function serverFrame(data) {
  const payload = Buffer.from(data)
  return payload.length < 126
    ? Buffer.concat([Buffer.from([0x81, payload.length]), payload])
    : Buffer.concat([Buffer.from([0x81, 126, payload.length >> 8, payload.length & 0xff]), payload])
}

describe('the daemon process', () => {
  it('writes why it ended to its log file, and notices a run that ended without saying so', async () => {
    // A daemon of its own: its home (token, log) in a temporary folder, on a free port.
    const home = mkdtempSync(join(tmpdir(), 'ot-daemon-home-'))
    const script = fileURLToPath(new URL('./openteam-daemon.mjs', import.meta.url))
    const start = () => new Promise((resolveStart, rejectStart) => {
      const child = spawn(process.execPath, [script, '--port=0'], { env: { ...process.env, HOME: home }, stdio: ['ignore', 'ignore', 'pipe'] })
      child.stderr.on('data', chunk => { if (String(chunk).includes('listening on')) resolveStart(child) })
      child.once('exit', code => rejectStart(new Error(`daemon ended at start (${code})`)))
    })
    const stop = (child, signal) => new Promise(resolveStop => {
      child.once('exit', resolveStop)
      child.kill(signal)
    })
    const events = () => readFileSync(join(home, '.openteam/daemon.log'), 'utf8').trim().split('\n').map(line => line.split(' ')[1])
    try {
      // Stopped by a signal (as the system does at shut down).
      await stop(await start(), 'SIGTERM')
      expect(events()).toEqual(['daemon:start', 'daemon:signal', 'daemon:exit'])
      expect(readFileSync(join(home, '.openteam/daemon.log'), 'utf8')).toContain('daemon:signal {"signal":"SIGTERM"}')

      // Killed outright: nothing more is written, and the next start says so.
      await stop(await start(), 'SIGKILL')
      await stop(await start(), 'SIGTERM')
      expect(events()).toEqual([
        'daemon:start', 'daemon:signal', 'daemon:exit',
        'daemon:start',
        'daemon:previous-run-ended-without-record', 'daemon:start', 'daemon:signal', 'daemon:exit',
      ])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }, 20_000)

  it('ends with exit code 0 when asked to stop and 1 when it cannot listen, run from a folder with a space', async () => {
    // The LaunchAgent's KeepAlive starts it again after an exit that is not 0 and leaves it
    // stopped after 0. Its own home (token, log) in a temporary folder, the program in a folder
    // whose file URL spells the space differently from the path launchd passes.
    const home = mkdtempSync(join(tmpdir(), 'ot-daemon-home-'))
    const folder = join(home, 'Open Team')
    mkdirSync(folder)
    // The scripts the package publishes, so one the daemon needs and the package leaves out fails here.
    const published = JSON.parse(readFileSync(fileURLToPath(new URL('./package.json', import.meta.url)), 'utf8')).files.filter(file => file.endsWith('.mjs'))
    for (const file of [...published, 'package.json']) {
      copyFileSync(fileURLToPath(new URL(`./${file}`, import.meta.url)), join(folder, file))
    }
    const run = port => spawn(process.execPath, [join(folder, 'openteam-daemon.mjs'), `--port=${port}`], { env: { ...process.env, HOME: home }, stdio: ['ignore', 'ignore', 'pipe'] })
    const exitCode = child => new Promise(resolveExit => child.once('exit', code => resolveExit(code)))
    const taken = createServer()
    try {
      const child = run(0)
      const exited = exitCode(child)
      const port = await new Promise((resolveListen, rejectListen) => {
        child.stderr.on('data', chunk => {
          const match = /listening on 127\.0\.0\.1:(\d+)/.exec(String(chunk))
          if (match) resolveListen(Number(match[1]))
        })
        exited.then(code => rejectListen(new Error(`daemon ended at start (${code})`)))
      })
      const token = readFileSync(join(home, '.openteam/control-token'), 'utf8').trim()
      const response = await fetch(`http://127.0.0.1:${port}/shutdown`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-OpenTeam': '1', Authorization: `Bearer ${token}` },
        body: '{}',
      })
      expect(response.status).toBe(200)
      expect(await exited).toBe(0)

      // The port is taken (by another program, or a daemon `daemon start` ran).
      await new Promise(resolveListen => taken.listen(0, '127.0.0.1', () => resolveListen(undefined)))
      expect(await exitCode(run(taken.address().port))).toBe(1)
      expect(readFileSync(join(home, '.openteam/daemon.log'), 'utf8')).toContain('daemon:start-failed')
    } finally {
      await closeServer(taken)
      rmSync(home, { recursive: true, force: true })
    }
  }, 20_000)
})

