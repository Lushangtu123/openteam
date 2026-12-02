import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { findAntigravity, runAntigravityAgent } from './antigravity.mjs'
import { TOKEN, answer, command, standIn as playAntigravity, userInput } from './test-fixtures/antigravity-stand-in.mjs'

const folders = []
const servers = []

function folder(prefix) {
  const path = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  folders.push(path)
  return path
}

afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise(resolve => server.close(resolve))
  for (const path of folders.splice(0)) rmSync(path, { recursive: true, force: true })
})

const standIn = options => playAntigravity({ ...options, servers, folders })

const agent = { id: 'antigravity', name: 'Antigravity', type: 'antigravity' }

describe('Antigravity', () => {
  it('runs a task in its own conversation in the folder, streams the answer and the commands', async () => {
    const ag = await standIn({
      snapshots: [
        // As Antigravity does right after the message is sent: idle, before the run begins.
        ['IDLE', [userInput('列文件')]],
        ['RUNNING', [userInput('列文件')]],
        ['RUNNING', [userInput('列文件'), answer('先看看'), command('ls', 'CORTEX_STEP_STATUS_RUNNING')]],
        ['RUNNING', [userInput('列文件'), answer('先看看'), command('ls'), answer('有 2 个', 'CORTEX_STEP_STATUS_GENERATING')]],
        ['IDLE', [userInput('列文件'), answer('先看看'), command('ls'), answer('有 2 个文件。')]],
      ],
    })
    const cwd = folder('ot-ag-work-')
    const events = []
    const result = await runAntigravityAgent(agent, { prompt: '列文件', cwd, title: 'OpenTeam · 群 · 成员', timeoutMs: 10_000, onEvent: event => events.push(event) }, { hubFolder: ag.hubFolder, pollMs: 5 })

    expect(result).toMatchObject({ output: '先看看\n\n有 2 个文件。', stopReason: 'end_turn', conversationId: 'cascade-1' })
    expect(ag.called('StartCascade')[0].body).toMatchObject({ workspaceUris: [pathToFileURL(cwd).href], source: 'CORTEX_TRAJECTORY_SOURCE_AGENT_API' })
    const sent = ag.called('SendUserCascadeMessage')[0].body
    expect(sent).toMatchObject({ cascadeId: 'cascade-1', items: [{ text: '列文件' }] })
    expect(sent.cascadeConfig.plannerConfig).toEqual({ requestedModel: { model: 'MODEL_DEFAULT' }, planModel: 'MODEL_DEFAULT' })
    // Antigravity names a conversation after its first answer: the title is set again at the end.
    expect(ag.called('UpdateConversationAnnotations').map(call => call.body.annotations.title)).toEqual(['OpenTeam · 群 · 成员', 'OpenTeam · 群 · 成员'])
    expect(ag.calls.every(call => call.token === TOKEN)).toBe(true)

    expect(events[0]).toEqual({ kind: 'started', conversationId: 'cascade-1' })
    expect(events.filter(event => event.kind === 'text').map(event => event.text).join('')).toBe('先看看\n\n有 2 个文件。')
    expect(events.filter(event => event.kind === 'tool')).toEqual([
      { kind: 'tool', id: 'step-2', title: '运行命令：ls', toolKind: 'execute', status: 'in_progress' },
      { kind: 'tool', id: 'step-2', title: '运行命令：ls', toolKind: 'execute', status: 'completed' },
    ])
  })

  it('goes on in the conversation OpenTeam saved for the member: no new one, its own title kept, only this answer read', async () => {
    const before = [userInput('上次的任务'), answer('上次的回答')]
    const ag = await standIn({
      existing: { id: 'old-1', steps: before },
      snapshots: [
        ['IDLE', [...before, userInput('这次')]],
        ['RUNNING', [...before, userInput('这次'), command('ls', 'CORTEX_STEP_STATUS_RUNNING')]],
        ['IDLE', [...before, userInput('这次'), command('ls'), answer('这次的回答')]],
      ],
    })
    const events = []
    const result = await runAntigravityAgent(agent, { prompt: '这次', cwd: folder('ot-ag-work-'), conversationId: 'old-1', title: 'OpenTeam · 群 · 成员', timeoutMs: 5000, onEvent: event => events.push(event) }, { hubFolder: ag.hubFolder, pollMs: 5 })
    expect(result).toMatchObject({ output: '这次的回答', conversationId: 'old-1' })
    expect(ag.called('StartCascade')).toEqual([])
    expect(ag.called('UpdateConversationAnnotations')).toEqual([])
    expect(ag.called('SendUserCascadeMessage')[0].body).toMatchObject({ cascadeId: 'old-1', items: [{ text: '这次' }] })
    expect(events[0]).toEqual({ kind: 'started', conversationId: 'old-1', continued: true })
    expect(events.filter(event => event.kind === 'text').map(event => event.text).join('')).toBe('这次的回答')
    expect(events.filter(event => event.kind === 'tool').map(event => [event.title, event.status])).toEqual([['运行命令：ls', 'in_progress'], ['运行命令：ls', 'completed']])
  })

  it('waits for what the saved conversation is doing in Antigravity before sending', async () => {
    const before = [userInput('你在 Antigravity 里问的'), answer('正在做', 'CORTEX_STEP_STATUS_GENERATING')]
    const done = [userInput('你在 Antigravity 里问的'), answer('做完了')]
    const ag = await standIn({ existing: { id: 'old-1', steps: before, busyPolls: 3 }, snapshots: [['IDLE', [...done, userInput('x'), answer('OK')]]] })
    const events = []
    await runAntigravityAgent(agent, { prompt: 'x', cwd: folder('ot-ag-work-'), conversationId: 'old-1', timeoutMs: 5000, onEvent: event => events.push(event) }, { hubFolder: ag.hubFolder, pollMs: 5 })
    const waits = events.filter(event => event.kind === 'tool' && event.id === 'busy')
    expect(waits.map(event => event.status)).toEqual(['pending', 'completed'])
    expect(waits[0].title).toBe('等 Antigravity 里这段对话正在做的事做完')
    expect(events.filter(event => event.kind === 'text').map(event => event.text).join('')).toBe('OK')
  })

  it('leaves what the user does in the saved conversation running when OpenTeam stops waiting for it', async () => {
    const ag = await standIn({ existing: { id: 'old-1', steps: [userInput('你的'), answer('…', 'CORTEX_STEP_STATUS_GENERATING')], busyPolls: 1000 } })
    const controller = new AbortController()
    const running = runAntigravityAgent(agent, { prompt: 'x', cwd: folder('ot-ag-work-'), conversationId: 'old-1', timeoutMs: 10_000, signal: controller.signal }, { hubFolder: ag.hubFolder, pollMs: 5 })
    setTimeout(() => controller.abort(), 40)
    await expect(running).rejects.toThrow('本地智能体运行已取消。')
    expect(ag.called('CancelCascadeInvocation')).toEqual([])
    expect(ag.called('SendUserCascadeMessage')).toEqual([])
  })

  it('says what went wrong when Antigravity cannot read the saved conversation, rather than starting another', async () => {
    const ag = await standIn({ existing: { id: 'old-1', steps: [], failure: 'database is locked' } })
    await expect(runAntigravityAgent(agent, { prompt: 'x', cwd: folder('ot-ag-work-'), conversationId: 'old-1', timeoutMs: 5000 }, { hubFolder: ag.hubFolder, pollMs: 5 }))
      .rejects.toThrow('Antigravity 拒绝了请求（GetCascadeTrajectory，500）：database is locked')
    expect(ag.called('StartCascade')).toEqual([])
  })

  it('starts a new conversation when the saved one is gone from Antigravity', async () => {
    const ag = await standIn({ snapshots: [['IDLE', [userInput('x'), answer('OK')]]] })
    const events = []
    const result = await runAntigravityAgent(agent, { prompt: 'x', cwd: folder('ot-ag-work-'), conversationId: 'deleted-1', title: 'OpenTeam · 群 · 成员', timeoutMs: 5000, onEvent: event => events.push(event) }, { hubFolder: ag.hubFolder, pollMs: 5 })
    expect(result.conversationId).toBe('cascade-1')
    expect(ag.called('StartCascade')).toHaveLength(1)
    expect(events[0]).toEqual({ kind: 'started', conversationId: 'cascade-1' })
    expect(ag.called('UpdateConversationAnnotations')[0].body.annotations.title).toBe('OpenTeam · 群 · 成员')
  })

  it('uses the model the agent names, by label or by id, and refuses one it does not have', async () => {
    const ag = await standIn({ snapshots: [['IDLE', [userInput('x'), answer('OK')]]] })
    const cwd = folder('ot-ag-work-')
    await runAntigravityAgent({ ...agent, model: 'hydrogen (low)' }, { prompt: 'x', cwd, timeoutMs: 5000 }, { hubFolder: ag.hubFolder, pollMs: 5 })
    expect(ag.called('SendUserCascadeMessage')[0].body.cascadeConfig.plannerConfig.planModel).toBe('MODEL_LOW')
    await expect(runAntigravityAgent({ ...agent, model: 'Gemini 9' }, { prompt: 'x', cwd, timeoutMs: 5000 }, { hubFolder: ag.hubFolder, pollMs: 5 }))
      .rejects.toThrow(/没有这个模型：Gemini 9.*Hydrogen \(High\)、Hydrogen \(Low\)/)
    await expect(runAntigravityAgent({ ...agent, model: 'Neon' }, { prompt: 'x', cwd, timeoutMs: 5000 }, { hubFolder: ag.hubFolder, pollMs: 5 }))
      .rejects.toThrow(/Neon.*不能用/)
    expect(ag.called('StartCascade')).toHaveLength(1)
  })

  it('names the title after the agent when OpenTeam gives none', async () => {
    const ag = await standIn({ snapshots: [['IDLE', [userInput('x'), answer('OK')]]] })
    await runAntigravityAgent(agent, { prompt: 'x', cwd: folder('ot-ag-work-'), timeoutMs: 5000 }, { hubFolder: ag.hubFolder, pollMs: 5 })
    expect(ag.called('UpdateConversationAnnotations')[0].body).toEqual({ cascadeId: 'cascade-1', annotations: { title: 'OpenTeam · Antigravity' } })
  })

  it('says to open Antigravity when it is not running', async () => {
    const empty = folder('ot-ag-hub-')
    await expect(runAntigravityAgent(agent, { prompt: 'x', cwd: folder('ot-ag-work-'), timeoutMs: 5000 }, { hubFolder: empty })).rejects.toThrow(/请先打开 Antigravity/)
    await expect(runAntigravityAgent(agent, { prompt: 'x', cwd: folder('ot-ag-work-'), timeoutMs: 5000 }, { hubFolder: join(empty, 'missing') })).rejects.toThrow(/请先打开 Antigravity/)
    // A file left behind by an Antigravity that quit.
    writeFileSync(join(empty, 'hub_1.json'), JSON.stringify({ pid: 2 ** 22 + 12345, httpPort: 1, csrfToken: TOKEN }))
    expect(findAntigravity(empty)).toBeUndefined()
  })

  it('finds the running Antigravity among its files', () => {
    const hub = folder('ot-ag-hub-')
    mkdirSync(join(hub, 'hub_9.json'))
    writeFileSync(join(hub, 'notes.json'), '{}')
    writeFileSync(join(hub, 'hub_2.json'), 'not json')
    writeFileSync(join(hub, 'hub_3.json'), JSON.stringify({ pid: process.pid, httpPort: 4567, csrfToken: TOKEN }))
    expect(findAntigravity(hub)).toEqual({ port: 4567, token: TOKEN })
  })

  it('fails with what Antigravity said when the run ends in an error', async () => {
    const ag = await standIn({
      snapshots: [['IDLE', [userInput('x'), { type: 'CORTEX_STEP_TYPE_ERROR_MESSAGE', status: 'CORTEX_STEP_STATUS_DONE', errorMessage: { error: { userErrorMessage: 'Agent execution terminated due to error.', shortError: 'quota exhausted' } } }]]],
    })
    await expect(runAntigravityAgent(agent, { prompt: 'x', cwd: folder('ot-ag-work-'), timeoutMs: 5000 }, { hubFolder: ag.hubFolder, pollMs: 5 }))
      .rejects.toThrow('Antigravity 出错了：Agent execution terminated due to error.（quota exhausted）')
  })

  it('shows that it waits for an approval in Antigravity, and when it got one', async () => {
    const waiting = { type: 'CORTEX_STEP_TYPE_GENERIC', status: 'CORTEX_STEP_STATUS_WAITING', requestedInteraction: { permission: { resource: { action: 'command', target: 'curl -sI https://example.com' }, actionDescription: 'Fetch a header' } }, generic: { args: { CommandLine: 'curl -sI https://example.com' } } }
    const ag = await standIn({
      snapshots: [
        ['RUNNING', [userInput('x'), waiting]],
        ['RUNNING', [userInput('x'), waiting]],
        ['IDLE', [userInput('x'), command('curl -sI https://example.com'), answer('HTTP/2 200')]],
      ],
    })
    const events = []
    await runAntigravityAgent(agent, { prompt: 'x', cwd: folder('ot-ag-work-'), timeoutMs: 5000, onEvent: event => events.push(event) }, { hubFolder: ag.hubFolder, pollMs: 5 })
    const approval = events.filter(event => event.kind === 'tool' && event.id === 'step-1-approval')
    expect(approval).toEqual([
      { kind: 'tool', id: 'step-1-approval', title: '在 Antigravity 里等你确认：Fetch a header（curl -sI https://example.com）', toolKind: 'other', status: 'pending' },
      { kind: 'tool', id: 'step-1-approval', title: '在 Antigravity 里等你确认：Fetch a header（curl -sI https://example.com）', toolKind: 'other', status: 'completed' },
    ])
    expect(events.filter(event => event.kind === 'tool' && event.id === 'step-1').at(-1)).toMatchObject({ title: '运行命令：curl -sI https://example.com', status: 'completed' })
  })

  it('reports the files it writes in the folder', async () => {
    const cwd = folder('ot-ag-work-')
    const uri = pathToFileURL(join(cwd, 'docs/新.md')).href
    const ag = await standIn({
      snapshots: [['IDLE', [userInput('x'), { type: 'CORTEX_STEP_TYPE_CODE_ACTION', status: 'CORTEX_STEP_STATUS_DONE', codeAction: { actionSpec: { createFile: { path: { absoluteUri: uri } } }, actionResult: { edit: { absoluteUri: uri, createFile: true } } } }, answer('好了')]]],
    })
    const events = []
    await runAntigravityAgent(agent, { prompt: 'x', cwd, timeoutMs: 5000, onEvent: event => events.push(event) }, { hubFolder: ag.hubFolder, pollMs: 5 })
    expect(events).toContainEqual({ kind: 'tool', id: 'step-1', title: '新建 docs/新.md', toolKind: 'edit', status: 'completed' })
    expect(events).toContainEqual({ kind: 'file', action: 'write', path: 'docs/新.md' })
  })

  it('stops the run in Antigravity when OpenTeam cancels it, and at the time limit', async () => {
    const busy = [['RUNNING', [userInput('x'), command('sleep 100', 'CORTEX_STEP_STATUS_RUNNING')]]]
    const ag = await standIn({ snapshots: busy })
    const controller = new AbortController()
    const running = runAntigravityAgent(agent, { prompt: 'x', cwd: folder('ot-ag-work-'), timeoutMs: 10_000, signal: controller.signal }, { hubFolder: ag.hubFolder, pollMs: 5 })
    setTimeout(() => controller.abort(), 50)
    await expect(running).rejects.toThrow('本地智能体运行已取消。')
    expect(ag.called('CancelCascadeInvocation')[0].body).toEqual({ cascadeId: 'cascade-1' })

    const late = await standIn({ snapshots: busy })
    await expect(runAntigravityAgent(agent, { prompt: 'x', cwd: folder('ot-ag-work-'), timeoutMs: 80 }, { hubFolder: late.hubFolder, pollMs: 5 })).rejects.toThrow('本地智能体运行超时。')
    expect(late.called('CancelCascadeInvocation')).toHaveLength(1)
  })

  it('says so when Antigravity stops answering', async () => {
    const ag = await standIn({ snapshots: [['RUNNING', [userInput('x')]]] })
    const running = runAntigravityAgent(agent, { prompt: 'x', cwd: folder('ot-ag-work-'), timeoutMs: 10_000 }, { hubFolder: ag.hubFolder, pollMs: 5 })
    await new Promise(resolve => setTimeout(resolve, 40))
    for (const server of servers.splice(0)) {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
    await expect(running).rejects.toThrow(/Antigravity 没有回应/)
  })
})
