// Plays Antigravity's local server for tests (antigravity.mjs): each poll of the run after the
// message was sent returns the next of `snapshots` ([status, steps]), and the last one from then on.
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const TOKEN = 'test-csrf-token'
const LS = '/exa.language_server_pb.LanguageServerService/'

export const userInput = text => ({ type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text }] } })
export const answer = (text, status = 'CORTEX_STEP_STATUS_DONE') => ({ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status, plannerResponse: { response: text } })
export const command = (commandLine, status = 'CORTEX_STEP_STATUS_DONE') => ({ type: 'CORTEX_STEP_TYPE_RUN_COMMAND', status, runCommand: { commandLine } })

// `servers` and `folders` collect what the test cleans up.
export async function standIn({ snapshots = [], models, servers, folders } = {}) {
  const calls = []
  let polls = 0
  let sent = false
  let cancelled = false
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', chunk => { body += chunk })
    request.on('end', () => {
      const json = body ? JSON.parse(body) : {}
      calls.push({ path: request.url, body: json, token: request.headers['x-antigravity-csrf-token'] })
      const reply = (status, value) => {
        response.writeHead(status, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify(value))
      }
      if (request.headers['x-antigravity-csrf-token'] !== TOKEN) return reply(401, { code: 'unauthenticated', message: 'bad token' })
      switch (request.url) {
        case `${LS}GetCascadeModelConfigData`:
          return reply(200, models ?? {
            defaultOverrideModelConfig: { modelOrAlias: { model: 'MODEL_DEFAULT' } },
            clientModelConfigs: [
              { label: 'Hydrogen (High)', modelOrAlias: { model: 'MODEL_DEFAULT' } },
              { label: 'Hydrogen (Low)', modelOrAlias: { model: 'MODEL_LOW' } },
              { label: 'Neon', modelOrAlias: { model: 'MODEL_NEON' }, disabled: true },
            ],
          })
        case `${LS}StartCascade`:
          return reply(200, { cascadeId: 'cascade-1' })
        case `${LS}UpdateConversationAnnotations`:
          // As Antigravity does: the conversation is named by its cascade id.
          if (!json.cascadeId) return reply(400, { code: 'invalid_argument', message: 'invalid_argument: cascade_id or cascade_ids is required' })
          return reply(200, {})
        case `${LS}SendUserCascadeMessage`:
          sent = true
          return reply(200, {})
        case `${LS}CancelCascadeInvocation`:
          cancelled = true
          return reply(200, {})
        case `${LS}GetCascadeTrajectory`: {
          if (cancelled) return reply(200, { status: 'CASCADE_RUN_STATUS_IDLE', trajectory: { steps: [userInput('x'), command('sleep', 'CORTEX_STEP_STATUS_CANCELED')] } })
          if (!sent) return reply(200, { status: 'CASCADE_RUN_STATUS_IDLE', trajectory: { steps: [] } })
          const [status, steps] = snapshots[Math.min(polls, snapshots.length - 1)]
          polls += 1
          return reply(200, { status: `CASCADE_RUN_STATUS_${status}`, trajectory: { steps } })
        }
        default:
          return reply(404, { code: 'not_found', message: request.url })
      }
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  const hubFolder = realpathSync(mkdtempSync(join(tmpdir(), 'ot-ag-hub-')))
  folders.push(hubFolder)
  writeFileSync(join(hubFolder, `hub_${server.address().port}.json`), JSON.stringify({ pid: process.pid, httpPort: server.address().port, csrfToken: TOKEN, lsVersion: '2.37.0' }))
  return { calls, hubFolder, called: name => calls.filter(call => call.path === `${LS}${name}`) }
}

