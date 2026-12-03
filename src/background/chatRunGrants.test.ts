import { describe, expect, it, vi } from 'vitest'
import { createDefaultStore } from '../group/store'
import type { OpenTeamStore } from '../group/types'
import { allowChatRuns, chatRunAllowance, createChatRunGrants, revokeChatRuns } from './chatRunGrants'

// Two groups, each with a local agent member.
function setup(): OpenTeamStore {
  const store = createDefaultStore()
  for (const [chatId, roleId] of [['c', 'dev'], ['other', 'ops']]) {
    store.chatsById[chatId] = { id: chatId, name: chatId, mode: 'collaborative', roleIds: [roleId], messageIds: [], nextMessageSeq: 1, status: 'running', createdAt: 1, updatedAt: 1 }
    store.rolesById[roleId] = { id: roleId, chatId, name: roleId, modelSource: 'external', externalModelId: 'agent', status: 'ready', contextCursor: 0, createdAt: 1, updatedAt: 1 }
  }
  return store
}

const dev = { chatId: 'c', roleId: 'dev' }
const here = { agentId: 'claude-code', workspace: '/Users/me/app' }

describe('letting a local agent member run every task in its group', () => {
  it('can be offered to a member of the group, and once given holds for that member, agent and folder only', () => {
    const store = setup()
    expect(chatRunAllowance(store, dev, here)).toBe('can-allow')
    expect(allowChatRuns(store, dev, here, 500)).toBe(true)
    expect(store.rolesById.dev.runsAllowed).toEqual({ ...here, allowedAt: 500 })
    expect(chatRunAllowance(store, dev, here)).toBe('allowed')
    // Another agent, or another folder: asked again.
    expect(chatRunAllowance(store, dev, { ...here, agentId: 'codex' })).toBe('can-allow')
    expect(chatRunAllowance(store, dev, { ...here, workspace: '/Users/me' })).toBe('can-allow')
    // Another member is not covered.
    expect(chatRunAllowance(store, { chatId: 'other', roleId: 'ops' }, here)).toBe('can-allow')
  })

  it('is neither offered nor given outside the member\'s own group', () => {
    const store = setup()
    allowChatRuns(store, dev, here, 1)
    expect(chatRunAllowance(store, { chatId: 'other', roleId: 'dev' }, here)).toBeUndefined()
    expect(allowChatRuns(store, { chatId: 'other', roleId: 'dev' }, here, 2)).toBe(false)
    expect(chatRunAllowance(store, { chatId: 'c', roleId: 'gone' }, here)).toBeUndefined()
    // A member taken out of the group keeps no grant that works.
    store.chatsById.c.roleIds = []
    expect(chatRunAllowance(store, dev, here)).toBeUndefined()
  })

  it('is taken back', () => {
    const store = setup()
    expect(revokeChatRuns(store.rolesById.dev)).toBe(false)
    allowChatRuns(store, dev, here, 1)
    expect(revokeChatRuns(store.rolesById.dev)).toBe(true)
    expect(store.rolesById.dev.runsAllowed).toBeUndefined()
    expect(chatRunAllowance(store, dev, here)).toBe('can-allow')
  })

  it('reads and writes the store, telling the page when it changes', async () => {
    let store = setup()
    const broadcastStoreUpdated = vi.fn()
    const log = { info: vi.fn() }
    const grants = createChatRunGrants({
      loadStore: async () => store,
      mutateStore: async mutator => {
        const next = structuredClone(store)
        const result = await mutator(next)
        store = next
        return { store, result }
      },
      broadcastStoreUpdated,
      now: () => 900,
      log,
    })
    expect(await grants.check(dev, here)).toBe('can-allow')
    expect(await grants.allow(dev, here)).toBe(true)
    expect(broadcastStoreUpdated).toHaveBeenCalledWith(store)
    expect(log.info).toHaveBeenCalledWith('chat-grant:runs-allowed', { chatId: 'c', roleId: 'dev', agentId: 'claude-code' })
    expect(await grants.check(dev, here)).toBe('allowed')
    expect(await grants.revoke(dev)).toBe(true)
    expect(await grants.check(dev, here)).toBe('can-allow')
    broadcastStoreUpdated.mockClear()
    expect(await grants.revoke(dev)).toBe(false)
    expect(broadcastStoreUpdated).not.toHaveBeenCalled()
  })
})
