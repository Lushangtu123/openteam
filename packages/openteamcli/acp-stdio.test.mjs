import { mkdtempSync, readFileSync, realpathSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { agentEnvironment, keepsSession, openAcpSession, pathInside, runStdioAcpAgent } from './acp-stdio.mjs'
import { CODEX_RELAY_PATH } from './codex-relay.mjs'

const MOCK = resolve(import.meta.dirname, 'test-fixtures/mock-acp-agent.mjs')
const agent = { command: process.execPath, args: [MOCK] }
const folders = []

function workspace() {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ot-acp-')))
  folders.push(folder)
  return folder
}

const sessions = []
async function open(target, options) {
  const session = await openAcpSession(target, options)
  sessions.push(session)
  return session
}

afterEach(async () => {
  for (const session of sessions.splice(0)) await session.close()
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})

describe('ACP over stdio', () => {
  it('runs a prompt: streams text and tool calls, asks permission, writes inside the folder', async () => {
    const cwd = workspace()
    const events = []
    const asked = []
    const result = await runStdioAcpAgent(agent, {
      prompt: '写个文件 READ',
      cwd,
      timeoutMs: 10_000,
      onEvent: event => events.push(event),
      requestPermission: async request => {
        asked.push(request)
        return 'allow'
      },
    })
    expect(result.stopReason).toBe('end_turn')
    expect(result.output).toContain('已写入 hello.txt。')
    expect(result.output).toContain('读到：你好，来自 OpenTeam：写个文件 READ')
    expect(readFileSync(join(cwd, 'hello.txt'), 'utf8')).toBe('你好，来自 OpenTeam：写个文件 READ\n')
    expect(asked[0]).toMatchObject({ toolCall: { title: '写入 hello.txt' }, options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'reject' }] })
    expect(events.filter(event => event.kind === 'tool').map(event => event.status)).toEqual(['pending', 'completed'])
    expect(events).toContainEqual({ kind: 'file', action: 'write', path: 'hello.txt' })
  })

  it('writes nothing when permission is refused, and never outside the folder', async () => {
    const cwd = workspace()
    const refused = await runStdioAcpAgent(agent, { prompt: '写', cwd, timeoutMs: 10_000, requestPermission: async () => 'reject' })
    expect(refused.output).toContain('没有获得许可，未写入。')
    expect(existsSync(join(cwd, 'hello.txt'))).toBe(false)

    const escape = await runStdioAcpAgent(agent, { prompt: 'ESCAPE', cwd, timeoutMs: 10_000, requestPermission: async () => 'allow' })
    expect(escape.output).toContain('越界写入被拒绝：不能访问工作目录以外的文件。')
    expect(existsSync('/tmp/openteam-escape-test.txt')).toBe(false)
  })

  it('says a run stopped at its time limit timed out, also when the agent answers the stop', async () => {
    await expect(runStdioAcpAgent(agent, { prompt: 'SLOW', cwd: workspace(), timeoutMs: 300 })).rejects.toThrow('本地智能体运行超时。')
  })

  it('goes on with the member\'s conversation when the agent can, and names the conversation it went into', async () => {
    const cwd = workspace()
    const canResume = { ...agent, env: { MOCK_ACP_RC: '1' } }
    const firstEvents = []
    const first = await runStdioAcpAgent(canResume, { prompt: 'COUNT', cwd, timeoutMs: 10_000, onEvent: event => firstEvents.push(event) })
    expect(first.conversationId).toMatch(/^session-/)
    expect(firstEvents[0]).toEqual({ kind: 'started', conversationId: first.conversationId })

    const againEvents = []
    const again = await runStdioAcpAgent(canResume, { prompt: 'COUNT', cwd, conversationId: first.conversationId, timeoutMs: 10_000, onEvent: event => againEvents.push(event) })
    expect(again.conversationId).toBe(first.conversationId)
    expect(againEvents[0]).toEqual({ kind: 'started', conversationId: first.conversationId, continued: true })

    // Gone, or an agent that cannot go on with one: a new conversation, named for next time.
    expect((await runStdioAcpAgent(canResume, { prompt: 'COUNT', cwd, conversationId: 'gone', timeoutMs: 10_000 })).conversationId).not.toBe('gone')
    expect((await runStdioAcpAgent(agent, { prompt: 'COUNT', cwd, conversationId: 'old', timeoutMs: 10_000 })).conversationId).toBe('session-1')
  })

  it('cancels a running prompt', async () => {
    const controller = new AbortController()
    const run = runStdioAcpAgent(agent, { prompt: 'SLOW', cwd: workspace(), timeoutMs: 10_000, signal: controller.signal })
    setTimeout(() => controller.abort(), 300)
    await expect(run).rejects.toThrow('本地智能体运行已取消。')
  })

  it('starts in the mode the agent entry names, and refuses to run when it cannot', async () => {
    const cwd = workspace()
    const asked = await runStdioAcpAgent({ ...agent, mode: 'default' }, { prompt: '写', cwd, timeoutMs: 10_000, requestPermission: async () => 'reject' })
    expect(asked.output).toContain('好的，我来写文件（default）。')
    const untouched = await runStdioAcpAgent(agent, { prompt: '写', cwd, timeoutMs: 10_000, requestPermission: async () => 'reject' })
    expect(untouched.output).toContain('（auto）')
    await expect(runStdioAcpAgent({ ...agent, mode: 'nope' }, { prompt: '写', cwd, timeoutMs: 10_000 })).rejects.toThrow('没能让本地智能体进入「nope」模式，所以没有开始执行')
  })

  it('says how to log in when the agent is not logged in', async () => {
    await expect(runStdioAcpAgent({ ...agent, env: { MOCK_ACP_AUTH: '1' } }, { prompt: 'x', cwd: workspace(), timeoutMs: 10_000 }))
      .rejects.toThrow('本机智能体不能用你的账号：可能还没有登录，或者账号/订阅暂时不能用。在终端里直接用一次这个智能体就能看到具体原因（例如 Claude Code：运行 claude -p "hi"）。登录方式：Log in with Claude Code：Run `claude /login` in the terminal。')
  })

  it('starts Codex\'s adapter through the relay that marks its conversations as the user\'s, and no other agent', () => {
    const base = { PATH: '/bin' }
    expect(agentEnvironment({ command: 'npx', args: ['-y', '@agentclientprotocol/codex-acp@2.5.0'] }, base)).toEqual({ PATH: '/bin', CODEX_PATH: CODEX_RELAY_PATH })
    expect(agentEnvironment({ command: '/opt/homebrew/bin/npx', args: ['-y', '@agentclientprotocol/codex-acp'], env: { A: '1' } }, base)).toEqual({ PATH: '/bin', A: '1', CODEX_PATH: CODEX_RELAY_PATH })
    // A Codex the user named, and other agents, as they are.
    expect(agentEnvironment({ command: 'npx', args: ['-y', '@agentclientprotocol/codex-acp'], env: { CODEX_PATH: '/my/codex' } }, base)).toEqual({ PATH: '/bin', CODEX_PATH: '/my/codex' })
    expect(agentEnvironment({ command: 'npx', args: ['-y', '@agentclientprotocol/claude-agent-acp'] }, base)).toEqual({ PATH: '/bin' })
  })

  it('says the reason an agent gives inside a generic error, as Codex does at its usage limit', async () => {
    await expect(runStdioAcpAgent({ ...agent, env: { MOCK_ACP_LIMIT: '1' } }, { prompt: 'x', cwd: workspace(), timeoutMs: 10_000 }))
      .rejects.toThrow('You’ve hit your usage limit. Try again at 4:47 PM.')
  })

  it('fails the run, and nothing else, when the agent leaves while a long prompt is being written to it', async () => {
    // Answers the handshake, then quits as soon as a prompt starts to arrive: the rest of a prompt
    // longer than the pipe holds can no longer be written (EPIPE). Unhandled, that ended the daemon.
    const leavesMidPrompt = {
      command: process.execPath,
      args: ['-e', `let buffer = ''
        const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
        process.stdin.on('data', chunk => {
          buffer += chunk
          if (buffer.includes('"session/prompt"')) process.exit(0)
          let end
          while ((end = buffer.indexOf('\\n')) >= 0) {
            const message = JSON.parse(buffer.slice(0, end))
            buffer = buffer.slice(end + 1)
            if (message.method === 'initialize') reply(message.id, { protocolVersion: 1, agentCapabilities: {} })
            else if (message.method === 'session/new') reply(message.id, { sessionId: 's1' })
          }
        })`],
    }

    await expect(runStdioAcpAgent(leavesMidPrompt, { prompt: '很长的群聊上下文。'.repeat(40_000), cwd: workspace(), timeoutMs: 10_000 })).rejects.toThrow(/本地智能体/)
  })

  it('opens a remote agent\'s session in its own folder, and does not offer to read or write files for it', async () => {
    const cwd = workspace()
    const local = await runStdioAcpAgent(agent, { prompt: 'WHERE', cwd, timeoutMs: 10_000 })
    expect(local.output).toBe(`工作目录：${cwd}；可读：true；可写：true`)
    const remote = await runStdioAcpAgent(agent, { prompt: 'WHERE', cwd, agentCwd: '/home/purge/workspace/demo', timeoutMs: 10_000 })
    expect(remote.output).toBe('工作目录：/home/purge/workspace/demo；可读：false；可写：false')
    // An agent that asks anyway is refused, and nothing is written here.
    const asked = await runStdioAcpAgent(agent, { prompt: '写', cwd, agentCwd: cwd, timeoutMs: 10_000, requestPermission: async () => 'allow' })
    expect(asked.output).toContain('写入失败：OpenTeam 不替远程智能体读写文件')
    expect(existsSync(join(cwd, 'hello.txt'))).toBe(false)
  })

  it('explains an agent that cannot start', async () => {
    await expect(runStdioAcpAgent({ command: '/nonexistent/agent' }, { prompt: 'x', cwd: workspace(), timeoutMs: 5_000 })).rejects.toThrow('无法启动本地智能体')
  })

  it('keeps paths inside the folder, links included', async () => {
    const cwd = workspace()
    await expect(pathInside(cwd, join(cwd, 'a/b.txt'))).resolves.toBe(join(cwd, 'a/b.txt'))
    await expect(pathInside(cwd, 'relative.txt')).rejects.toThrow('绝对路径')
    await expect(pathInside(cwd, join(cwd, '../x.txt'))).rejects.toThrow('工作目录以外')
    const { symlinkSync } = await import('node:fs')
    symlinkSync(tmpdir(), join(cwd, 'out'))
    await expect(pathInside(cwd, join(cwd, 'out/x.txt'))).rejects.toThrow('工作目录以外')
  })
})

describe('a session kept open between tasks', () => {
  const claudeLike = { ...agent, env: { MOCK_ACP_RC: '1' } }

  it('is kept for Claude Code\'s adapter, or as the agent entry says', () => {
    expect(keepsSession({ command: 'npx', args: ['-y', '@agentclientprotocol/claude-agent-acp'] })).toBe(true)
    expect(keepsSession({ command: 'npx', args: ['-y', '@agentclientprotocol/claude-agent-acp@0.114.0'] })).toBe(true)
    expect(keepsSession({ command: 'npx', args: ['-y', '@agentclientprotocol/codex-acp'] })).toBe(false)
    expect(keepsSession({ command: 'npx', args: ['-y', '@agentclientprotocol/claude-agent-acp'], keepSession: false })).toBe(false)
    expect(keepsSession({ ...agent, keepSession: true })).toBe(true)
  })

  it('answers one task after another in one process, with Remote Control on, in the mode asked for', async () => {
    const cwd = workspace()
    const session = await open(claudeLike, { cwd, remoteControlName: 'OpenTeam · 新群聊 · Claude Code', mode: 'default' })
    expect(session.continued).toBe(false)
    expect(session.remoteUrl).toBe(`https://claude.ai/code/remote-${session.sessionId}`)
    expect((await session.prompt({ prompt: 'COUNT', mode: 'default' })).output).toBe(`第 1 个任务（default，${cwd}）`)
    expect((await session.prompt({ prompt: 'COUNT', mode: 'default' })).output).toBe(`第 2 个任务（default，${cwd}）`)
    expect(session.alive).toBe(true)
    await session.close()
    expect(session.alive).toBe(false)
    await expect(session.prompt({ prompt: 'COUNT' })).rejects.toThrow(/本地智能体/)
  })

  it('sets the mode again after Remote Control, which changes it without saying so', async () => {
    const session = await open({ ...claudeLike, env: { MOCK_ACP_RC: '1', MOCK_ACP_MODE: 'default' } }, { cwd: workspace(), remoteControlName: 'x', mode: 'default' })
    expect((await session.prompt({ prompt: 'COUNT' })).output).toContain('（default，')
  })

  it('goes on with the conversation in a new process, under the same link, or starts a new one when it is gone', async () => {
    const cwd = workspace()
    const first = await open(claudeLike, { cwd, remoteControlName: 'x', mode: 'default' })
    await first.close()
    const again = await open(claudeLike, { cwd, conversationId: first.sessionId, remoteControlName: 'x', mode: 'default' })
    expect(again).toMatchObject({ sessionId: first.sessionId, continued: true, remoteUrl: first.remoteUrl })
    expect((await again.prompt({ prompt: 'COUNT' })).output).toContain('第 1 个任务')

    const fresh = await open(claudeLike, { cwd, conversationId: 'gone', remoteControlName: 'x' })
    expect(fresh.continued).toBe(false)
    expect(fresh.sessionId).not.toBe('gone')
  })

  it('has no link for an agent without Remote Control', async () => {
    const session = await open(agent, { cwd: workspace(), remoteControlName: 'x', commandsWaitMs: 50 })
    expect(session.remoteUrl).toBeUndefined()
    expect((await session.prompt({ prompt: 'COUNT' })).output).toContain('第 1 个任务')
  })

  it('knows when it was last used: by a task, or by work seen after the task ended (claude.ai)', async () => {
    const session = await open(claudeLike, { cwd: workspace(), remoteControlName: 'x' })
    const opened = session.lastActivityAt
    await new Promise(resolve => setTimeout(resolve, 30))
    const before = Date.now()
    await session.prompt({ prompt: 'LATER' })
    const ended = session.lastActivityAt
    expect(ended).toBeGreaterThanOrEqual(before)
    expect(ended).toBeGreaterThan(opened)
    // The agent goes on by itself after the task: that is use too, though OpenTeam asked nothing.
    await new Promise(resolve => setTimeout(resolve, 400))
    expect(session.lastActivityAt).toBeGreaterThan(ended)
    expect(session.busy).toBe(false)
  })

  it('keeps what was said in the session between OpenTeam\'s prompts (claude.ai), for the next reply, once', async () => {
    const session = await open(claudeLike, { cwd: workspace(), remoteControlName: 'x' })
    // Opening (the Remote Control command) is not use elsewhere.
    expect(session.takeElsewhere()).toBeUndefined()
    await session.prompt({ prompt: 'WEB' })
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(session.takeElsewhere()).toEqual({ entries: [{ role: 'user', text: '说一个数字' }, { role: 'agent', text: '7' }], tools: 1 })
    expect(session.takeElsewhere()).toBeUndefined()
  })

  it('marks a message typed elsewhere during OpenTeam\'s prompt where it came', async () => {
    const session = await open(claudeLike, { cwd: workspace(), remoteControlName: 'x' })
    const events = []
    const result = await session.prompt({ prompt: 'WEBNOW', onEvent: event => events.push(event) })
    expect(events.filter(event => event.kind === 'text' || event.kind === 'elsewhere')).toEqual([
      { kind: 'text', text: '开始。' },
      { kind: 'elsewhere', during: true, entries: [{ role: 'user', text: '顺便看看日志' }], tools: 0 },
      { kind: 'text', text: '日志没问题。' },
    ])
    expect(result.output).toBe('开始。日志没问题。')
    expect(session.takeElsewhere()).toBeUndefined()
  })

  it('lets a task wait for the one before it', async () => {
    const session = await open(claudeLike, { cwd: workspace(), remoteControlName: 'x' })
    const events = []
    const [first, second] = await Promise.all([
      session.prompt({ prompt: 'COUNT' }),
      session.prompt({ prompt: 'COUNT', onEvent: event => events.push(event) }),
    ])
    expect(first.output).toContain('第 1 个任务')
    expect(second.output).toContain('第 2 个任务')
    expect(events.filter(event => event.id === 'busy').map(event => event.status)).toEqual(['pending', 'completed'])
  })

  it('withdraws a permission question the user answered elsewhere', async () => {
    const cwd = workspace()
    const session = await open(claudeLike, { cwd, remoteControlName: 'x' })
    let withdrawn
    const result = await session.prompt({
      prompt: 'AWAY',
      requestPermission: ({ signal }) => new Promise(resolve => {
        signal.addEventListener('abort', () => {
          withdrawn = true
          resolve(undefined)
        })
      }),
    })
    expect(withdrawn).toBe(true)
    expect(result.output).toContain('已写入 hello.txt。')
  })

  it('stays open after a cancelled or timed out task', async () => {
    const session = await open(claudeLike, { cwd: workspace(), remoteControlName: 'x' })
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 200)
    await expect(session.prompt({ prompt: 'SLOW', signal: controller.signal })).rejects.toThrow('本地智能体运行已取消。')
    await expect(session.prompt({ prompt: 'SLOW', timeoutMs: 200 })).rejects.toThrow('本地智能体运行超时。')
    expect(session.alive).toBe(true)
    expect((await session.prompt({ prompt: 'COUNT' })).output).toContain('第 3 个任务')
  })
})
