// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest'
import { isSiteLimitMessage } from '../../group/siteUsage'
import { createGrokAdapter, findGrokNotice, readGrokImages } from './grok'

describe('Grok site adapter', () => {
  it('extracts Grok conversation ids and normalized safe urls', () => {
    const adapter = createGrokAdapter({ href: 'https://grok.com/chat/abc-123?model=grok-4' })

    expect(adapter.getConversationSnapshot()).toEqual({
      conversationId: 'abc-123',
      conversationUrl: 'https://grok.com/chat/abc-123?model=grok-4',
    })
  })

  it('does not report non-Grok urls', () => {
    const adapter = createGrokAdapter({ href: 'https://grok.com.evil.example/chat/abc-123' })

    expect(adapter.getConversationSnapshot()).toEqual({
      conversationId: undefined,
      conversationUrl: undefined,
    })
  })

  it('writes prompt text into Grok contenteditable editors', async () => {
    document.body.innerHTML = '<form><div class="ProseMirror" contenteditable="true" role="textbox"><p><br></p></div></form>'
    const editor = document.querySelector<HTMLElement>('[contenteditable="true"]')!
    const inputListener = vi.fn()
    editor.addEventListener('input', inputListener)

    await createGrokAdapter().fillAndSend('你好 <grok>', false)

    expect(editor.textContent).toBe('你好 <grok>')
    expect(editor.querySelector('grok')).toBeNull()
    expect(inputListener).toHaveBeenCalledTimes(1)
  })

  it('prefers the visible query-bar ProseMirror over hidden autosize textareas', async () => {
    document.body.innerHTML = `
      <form>
        <div class="query-bar">
          <div data-testid="chat-input">
            <div class="ProseMirror" contenteditable="true" role="textbox"><p><br></p></div>
          </div>
        </div>
      </form>
      <textarea tabindex="-1" aria-hidden="true" style="visibility: hidden; height: 0px;"></textarea>
    `
    const editor = document.querySelector<HTMLElement>('[data-testid="chat-input"] .ProseMirror')!
    const hiddenTextarea = document.querySelector<HTMLTextAreaElement>('textarea[aria-hidden="true"]')!
    const hiddenInputListener = vi.fn()
    hiddenTextarea.addEventListener('input', hiddenInputListener)

    await createGrokAdapter().fillAndSend('visible grok', false)

    expect(editor.textContent).toBe('visible grok')
    expect(hiddenTextarea.value).toBe('')
    expect(hiddenInputListener).not.toHaveBeenCalled()
  })

  it('writes prompt text into Grok textarea composers', async () => {
    document.body.innerHTML = '<form><textarea placeholder="Ask Grok anything"></textarea></form>'
    const editor = document.querySelector<HTMLTextAreaElement>('textarea')!
    const inputListener = vi.fn()
    editor.addEventListener('input', inputListener)

    await createGrokAdapter().fillAndSend('hello grok', false)

    expect(editor.value).toBe('hello grok')
    expect(inputListener).toHaveBeenCalledTimes(1)
  })

  it('waits for a clickable Grok send button before clicking', async () => {
    document.body.innerHTML = `
      <form>
        <div class="query-bar">
          <div data-testid="chat-input">
            <div class="ProseMirror" contenteditable="true" role="textbox"></div>
          </div>
          <div class="composer-actions">
            <button type="button" aria-label="Attach" data-testid="attach-button"></button>
            <button type="button" aria-label="Dictation (Ctrl+D)"></button>
            <button type="submit" aria-label="Submit" data-testid="chat-submit" disabled></button>
          </div>
        </div>
      </form>
    `
    const button = document.querySelector<HTMLButtonElement>('[data-testid="chat-submit"]')!
    const clickListener = vi.fn()
    button.addEventListener('click', event => {
      event.preventDefault()
      clickListener()
    })
    window.setTimeout(() => {
      button.disabled = false
    }, 20)

    await createGrokAdapter({ inputTimeoutMs: 250 }).fillAndSend('hello', true)

    expect(clickListener).toHaveBeenCalledTimes(1)
  })

  it('does not click Grok attach or dictation buttons when locating submit', async () => {
    document.body.innerHTML = `
      <form>
        <div class="query-bar">
          <div data-testid="chat-input">
            <div class="ProseMirror" contenteditable="true" role="textbox"></div>
          </div>
          <div class="composer-actions">
            <button type="button" aria-label="Attach" data-testid="attach-button"></button>
            <button type="button" aria-label="Model select"></button>
            <button type="button" aria-label="Dictation (Ctrl+D)"></button>
            <button type="submit" aria-label="Submit" data-testid="chat-submit"></button>
          </div>
        </div>
      </form>
    `
    const attachButton = document.querySelector<HTMLButtonElement>('[data-testid="attach-button"]')!
    const modelButton = document.querySelectorAll<HTMLButtonElement>('button')[1]!
    const dictationButton = document.querySelectorAll<HTMLButtonElement>('button')[2]!
    const submitButton = document.querySelector<HTMLButtonElement>('[data-testid="chat-submit"]')!
    const attachListener = vi.fn()
    const modelListener = vi.fn()
    const dictationListener = vi.fn()
    const submitListener = vi.fn()
    attachButton.addEventListener('click', attachListener)
    modelButton.addEventListener('click', modelListener)
    dictationButton.addEventListener('click', dictationListener)
    submitButton.addEventListener('click', event => {
      event.preventDefault()
      submitListener()
    })

    await createGrokAdapter({ inputTimeoutMs: 250 }).fillAndSend('hello', true)

    expect(attachListener).not.toHaveBeenCalled()
    expect(modelListener).not.toHaveBeenCalled()
    expect(dictationListener).not.toHaveBeenCalled()
    expect(submitListener).toHaveBeenCalledTimes(1)
  })

  it('finds a Grok send button on the outer composer when the editor is nested in an input wrapper', async () => {
    document.body.innerHTML = `
      <form>
        <div class="message-input-shell">
          <textarea></textarea>
        </div>
        <button type="submit" aria-label="Send message" disabled>Send</button>
      </form>
    `
    const button = document.querySelector<HTMLButtonElement>('button')!
    const clickListener = vi.fn()
    button.addEventListener('click', event => {
      event.preventDefault()
      clickListener()
    })
    window.setTimeout(() => {
      button.disabled = false
    }, 20)

    await createGrokAdapter({ inputTimeoutMs: 250 }).fillAndSend('hello', true)

    expect(clickListener).toHaveBeenCalledTimes(1)
  })

  it('clicks Grok role buttons with send labels', async () => {
    document.body.innerHTML = `
      <form>
        <textarea></textarea>
        <div role="button" aria-label="Send message"></div>
      </form>
    `
    const button = document.querySelector<HTMLElement>('[role="button"]')!
    const clickListener = vi.fn()
    button.addEventListener('click', clickListener)

    await createGrokAdapter({ inputTimeoutMs: 250 }).fillAndSend('hello', true)

    expect(clickListener).toHaveBeenCalledTimes(1)
  })

  it('does not treat historical thought containers as active Grok generation', () => {
    document.body.innerHTML = `
      <div data-testid="assistant-message">
        <div class="thinking-container mb-3">Thought for 3s</div>
        <div class="message-bubble">GROK_VALIDATION_DONE</div>
      </div>
    `

    expect(createGrokAdapter().isGenerating()).toBe(false)
  })

  it('reads Grok assistant replies without action button text', () => {
    document.body.innerHTML = `
      <div data-testid="assistant-message">
        <p>第一段</p>
        <button aria-label="Copy">Copy</button>
        <p>第二段</p>
      </div>
    `

    expect(createGrokAdapter().getAllAssistantReplies()).toEqual(['第一段\n\n第二段'])
  })

  it('ignores Grok user bubbles when collecting assistant replies', () => {
    document.body.innerHTML = `
      <div data-testid="user-message" class="message-bubble">
        <p>这是发给 Grok 的完整群聊 prompt</p>
      </div>
      <div data-testid="assistant-message" class="message-bubble">
        <div class="thinking-container mb-3">Thought for 5s</div>
        <p>GROK_VALIDATION_DONE</p>
      </div>
    `

    expect(createGrokAdapter().getAllAssistantReplies()).toEqual(['GROK_VALIDATION_DONE'])
  })

  // Grok's reply bubble as of November 2026.
  it("leaves Grok's screen-reader heading and thinking toggle out of the reply, and an unwritten reply out entirely", () => {
    const bubble = (body: string) => `
      <div id="response-031d9d9b" class="relative group flex flex-col">
        <div data-testid="assistant-message" class="message-bubble relative rounded-3xl text-fg-primary">
          <h2 id="turn-heading-031d9d9b" class="sr-only">Grok</h2>
          <div class="thinking-container mb-1"><div class="not-prose relative mb-2 text-sm"><button data-testid="canvas-trigger"><span>Worked for 10s</span></button></div></div>
          <div class="relative response-content-markdown markdown">${body}</div>
          <section class="inline-media-container flex flex-col"></section>
          <div class="flex gap-2 mt-2"><button aria-label="Copy">Copy</button></div>
        </div>
      </div>`
    const adapter = createGrokAdapter()

    document.body.innerHTML = bubble('<p>收到。</p><p><strong>你此刻真正想做的事是什么？</strong></p>')
    const response = document.querySelector('[data-testid="assistant-message"]')!
    expect(adapter.readResponseMarkdown?.(response)).toBe('收到。\n\n**你此刻真正想做的事是什么？**')
    expect(adapter.getAllAssistantReplies()).toEqual(['收到。\n你此刻真正想做的事是什么？'])
    // The page itself keeps its heading.
    expect(response.querySelector('.sr-only')?.textContent).toBe('Grok')

    // Before its text arrives the bubble holds only the heading: not a reply yet.
    document.body.innerHTML = bubble('')
    expect(adapter.getResponseContainers()).toEqual([])
    expect(adapter.getAllAssistantReplies()).toEqual([])
  })

  it('names each reply by its response id, so a new "OK" is told from the old ones while the page shows only the last few', () => {
    // As Grok's page has it (December 2026): a row per turn, the reply's id on its wrapper and in
    // the heading it is labelled by. The page keeps only the last few turns: as a reply comes in,
    // the oldest leaves, and their count stays the same.
    const turn = (id: string) => `
      <div data-plane-row="gateway:${id}"><div id="response-${id}">
        <div dir="auto" role="article" aria-labelledby="turn-heading-${id}" data-testid="assistant-message" data-message-bubble="">
          <h2 id="turn-heading-${id}" class="sr-only">Grok</h2>
          <div data-response-markdown="true"><p>OK</p></div>
        </div>
      </div></div>`
    document.body.innerHTML = `<div role="log" data-testid="chat-transcript-scroller">${turn('37d1e2b3-8ecc')}${turn('21aa0e7f-0389')}</div>`

    const adapter = createGrokAdapter()
    const replies = adapter.getResponseContainers()
    expect(replies.map(reply => adapter.readResponseId?.(reply))).toEqual(['37d1e2b3-8ecc', '21aa0e7f-0389'])
    // Read from inside the reply too, and from the bubble when its wrapper is missing.
    expect(adapter.readResponseId?.(replies[1].querySelector('p')!)).toBe('21aa0e7f-0389')
    document.body.innerHTML = '<div dir="auto" role="article" aria-labelledby="turn-heading-abc" data-testid="assistant-message"><p>OK</p></div>'
    expect(adapter.readResponseId?.(adapter.getResponseContainers()[0])).toBe('abc')
    // Nothing to read: no id, rather than a made-up one.
    document.body.innerHTML = '<div data-testid="assistant-message"><p>OK</p></div>'
    expect(adapter.readResponseId?.(adapter.getResponseContainers()[0])).toBeUndefined()
  })

  it('converts Grok reply DOM to markdown', () => {
    document.body.innerHTML = `
      <div data-testid="assistant-message">
        <h2>方案</h2>
        <p><strong>结论</strong>：可以做</p>
        <ul><li>接入 adapter</li><li>验证登录态</li></ul>
      </div>
    `
    const response = document.querySelector('[data-testid="assistant-message"]')!

    expect(createGrokAdapter().readResponseMarkdown?.(response)).toBe('## 方案\n\n**结论**：可以做\n\n- 接入 adapter\n- 验证登录态')
  })

  it('recognises Grok\'s connection banner, its network error toast and the sign-up wall', () => {
    const composer = '<div class="query-bar"><div data-testid="chat-input"><div class="ProseMirror" contenteditable="true" role="textbox"></div></div></div>'
    const adapter = createGrokAdapter()

    document.body.innerHTML = composer + '<div class="banner"><svg></svg><div>Your network or security software is blocking Grok’s real-time connection. Try another network, or ask your IT team to allow WebSocket connections to grok.com.</div><button>Retry</button></div>'
    expect(findGrokNotice()).toEqual({ kind: 'error', text: 'Your network or security software is blocking Grok’s real-time connection. Try another network, or ask your IT team to allow WebSocket connections to grok.com.' })
    expect(adapter.checkStatus?.({ pageAgeMs: 60_000, now: 5 })).toMatchObject({ status: 'error', reason: 'site-error', detail: expect.stringContaining('blocking Grok’s real-time connection') })

    document.body.innerHTML = composer + '<ol><li data-sonner-toast="" data-type="error"><div>Network error occurred</div></li></ol>'
    expect(findGrokNotice()?.kind).toBe('error')

    // The free plan's limit (December 2026): no reply comes until it resets. Its wording is a site
    // limit's, so OpenTeam also leaves Grok's members alone for a while (siteUsage.ts).
    document.body.innerHTML = composer + '<div class="upsell"><div><span>Free tier limit reached</span><span>Try again later or upgrade for much higher limits and premium features.</span></div><button>Upgrade</button></div>'
    expect(findGrokNotice()).toEqual({ kind: 'error', text: 'Free tier limit reached' })
    expect(adapter.checkStatus?.({ pageAgeMs: 60_000, now: 5 })).toMatchObject({ status: 'error', reason: 'site-error', detail: 'Free tier limit reached' })
    expect(isSiteLimitMessage('Free tier limit reached')).toBe(true)

    document.body.innerHTML = composer + '<div class="card"><h3>Continue your conversation</h3><p>Sign up to continue seamlessly with Grok’s full power</p></div><button>Sign up</button>'
    expect(findGrokNotice()).toEqual({ kind: 'login', text: 'Continue your conversation' })
    expect(adapter.checkStatus?.({ pageAgeMs: 60_000, now: 5 })).toEqual({ status: 'unauthorized', reason: 'login', timestamp: 5 })

    // "Testing your connection…" is a check in progress; a reply that merely mentions an error is
    // part of the conversation.
    document.body.innerHTML = composer + '<div>Network issue detected. Testing your connection…</div><div data-testid="assistant-message"><p>If you see “Network error occurred”, retry.</p></div>'
    expect(findGrokNotice()).toBeUndefined()
    expect(adapter.checkStatus?.({ pageAgeMs: 60_000, now: 5 })).toEqual({ status: 'ready', timestamp: 5 })
  })
})

describe('Grok generated images', () => {
  it('reads the images Grok draws in a reply, not the profile picture', () => {
    document.body.innerHTML = `
      <img alt="" src="https://assets.grok.com/users/u1/abc-profile-picture.webp" width="300" height="300">
      <div class="message-bubble" role="article" data-testid="assistant-message">
        <div class="response-content-markdown">
          <div class="group/image"><div class="group/grok-image"><img alt="Generated image" width="784" height="1168" src="https://assets.grok.com/users/u1/generated/g1/image.jpg"></div></div>
          <img alt="" src="https://evil.example/generated/x.jpg">
        </div>
      </div>`
    const reply = document.querySelector('[data-testid="assistant-message"]')!
    expect(readGrokImages(reply)).toEqual([{ sourceUrl: 'https://assets.grok.com/users/u1/generated/g1/image.jpg', alt: 'Generated image', width: 784, height: 1168 }])
    expect(createGrokAdapter().readResponseImages?.(reply)).toHaveLength(1)
  })
})
