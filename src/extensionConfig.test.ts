import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  assertCompliantReleaseScript,
  collectJavaScriptFiles,
  createEsbuildScriptHardeningOptions,
  createViteBuildHardeningOptions,
  hasTopLevelStaticImport,
  withoutZodEvalProbe,
} from '../vite.config'
import { CHAT_SITE_INFO, CHAT_SITES } from './group/chatSites'
import { WEBSOCKET_COOKIE_SITES } from './background/websocketCookies'

describe('extension security configuration', () => {
  it('pins the unpacked extension id with a stable manifest key', () => {
    const manifest = JSON.parse(readFileSync(resolve(process.cwd(), 'public/manifest.json'), 'utf8')) as {
      key?: string
    }

    expect(manifest.key).toBeDefined()
    expect(manifest.key).toMatch(/^[A-Za-z0-9+/=]+$/)
    expect(extensionIdFromManifestKey(manifest.key!)).toBe('cnccbifloajlkjglmiojkpimjciamlpe')
  })

  it('requires host access only to the supported AI chat sites, their image hosts and this computer', () => {
    const manifest = JSON.parse(readFileSync(resolve(process.cwd(), 'public/manifest.json'), 'utf8')) as {
      host_permissions?: string[]
    }

    expect(manifest.host_permissions).toEqual([
      'https://gemini.google.com/*',
      'https://*.gemini.google.com/*',
      'https://chatgpt.com/*',
      'https://*.chatgpt.com/*',
      'https://chat.openai.com/*',
      'https://claude.ai/*',
      'https://chat.deepseek.com/*',
      'https://grok.com/*',
      'https://*.grok.com/*',
      'wss://grok.com/*',
      'https://chat.qwen.ai/*',
      // Qwen signs in through auth.qwen.ai. A member page is a frame inside the OpenTeam page, and
      // the browser sends its sign-in cookies only to hosts OpenTeam may reach; without this the
      // page loads signed out and nothing sent to it is answered.
      'https://*.qwen.ai/*',
      'https://www.kimi.com/*',
      // Reply images the background downloads: Gemini's and ChatGPT's image hosts.
      'https://*.googleusercontent.com/*',
      'https://*.oaiusercontent.com/*',
      'https://*.openai.com/*',
      // The local daemon and local models.
      'http://127.0.0.1/*',
    ])
    expect(manifest.host_permissions).not.toContain('<all_urls>')
    for (const pattern of manifest.host_permissions ?? []) expect(pattern).not.toMatch(/^(\*|https?):\/\/\*\//)
  })

  it('asks for an API model\'s address only when the user adds it', () => {
    const manifest = JSON.parse(readFileSync(resolve(process.cwd(), 'public/manifest.json'), 'utf8')) as {
      optional_host_permissions?: string[]
      content_security_policy: { extension_pages: string }
    }

    expect(manifest.optional_host_permissions).toEqual(['https://*/*'])
    // The only plain-http address the pages may connect to is this computer.
    // data: reaches no network: Chrome checks a member's picture avatar (a data: URL) against
    // connect-src while the page first draws it, and reports an error without it.
    expect(manifest.content_security_policy.extension_pages).toMatch(/connect-src 'self' data: https:\/\/\* http:\/\/127\.0\.0\.1:\* ws:\/\/127\.0\.0\.1:\*;/)
  })

  it('does not declare page-world bridge scripts in release manifest', () => {
    const manifest = JSON.parse(readFileSync(resolve(process.cwd(), 'public/manifest.json'), 'utf8')) as {
      content_scripts?: Array<{
        matches?: string[]
        js?: string[]
        world?: string
      }>
    }

    const scripts = manifest.content_scripts ?? []
    expect(scripts.flatMap(script => script.js ?? []).some(script => script.endsWith('PageWorldBridge.js'))).toBe(false)
    expect(scripts.some(script => script.world === 'MAIN')).toBe(false)
  })

  it('allows extension pages to connect to the local OpenTeam control daemon', () => {
    const manifest = JSON.parse(readFileSync(resolve(process.cwd(), 'public/manifest.json'), 'utf8')) as {
      content_security_policy?: {
        extension_pages?: string
      }
    }

    expect(manifest.content_security_policy?.extension_pages).toContain('connect-src')
    expect(manifest.content_security_policy?.extension_pages).toContain('ws://127.0.0.1:*')
    expect(manifest.content_security_policy?.extension_pages).toContain('http://127.0.0.1:*')
  })

  it('allows background alarms for local control reconnection checks', () => {
    const manifest = JSON.parse(readFileSync(resolve(process.cwd(), 'public/manifest.json'), 'utf8')) as {
      permissions?: string[]
    }

    expect(manifest.permissions).toContain('alarms')
    expect(manifest.permissions).toContain('unlimitedStorage')
  })

  it('reads the page the user is on only when they use the icon or the menu on it (附上网页)', () => {
    const manifest = JSON.parse(readFileSync(resolve(process.cwd(), 'public/manifest.json'), 'utf8')) as {
      permissions?: string[]
      action?: { default_popup?: string }
    }

    for (const permission of ['activeTab', 'scripting', 'contextMenus']) expect(manifest.permissions).toContain(permission)
    // A popup would take the icon's click, and with it the page it grants.
    expect(manifest.action?.default_popup).toBeUndefined()
  })

  it('opens OpenTeam in the side panel as the panel view of the team page', () => {
    const manifest = JSON.parse(readFileSync(resolve(process.cwd(), 'public/manifest.json'), 'utf8')) as {
      permissions?: string[]
      side_panel?: { default_path?: string }
    }

    expect(manifest.permissions).toContain('sidePanel')
    expect(manifest.side_panel?.default_path).toBe('team.html?view=panel')
  })

  it('limits iframe header overrides to supported AI chat subframes', () => {
    const rules = JSON.parse(readFileSync(resolve(process.cwd(), 'public/openteam-frame-rules.json'), 'utf8')) as Array<{
      condition?: {
        urlFilter?: string
        initiatorDomains?: string[]
        resourceTypes?: string[]
      }
    }>
    const manifest = JSON.parse(readFileSync(resolve(process.cwd(), 'public/manifest.json'), 'utf8')) as { key: string }
    const extensionId = extensionIdFromManifestKey(manifest.key)

    expect(rules.map(rule => rule.condition?.urlFilter)).toEqual(CHAT_SITES.flatMap(site => CHAT_SITE_INFO[site].hosts.map(host => `||${host}/`)))

    for (const rule of rules) {
      expect(rule.condition?.resourceTypes).toEqual(['sub_frame'])
      expect(rule.condition?.urlFilter).not.toBe('*://*/*')
      expect(rule.condition?.resourceTypes).not.toContain('main_frame')
      // Without this, any website could frame the signed-in AI sites with their
      // X-Frame-Options and CSP stripped.
      expect(rule.condition?.initiatorDomains).toEqual([extensionId])
    }
  })

  it('lets every chat site in the registry run the content script inside the team page frames', () => {
    const manifest = JSON.parse(readFileSync(resolve(process.cwd(), 'public/manifest.json'), 'utf8')) as {
      host_permissions: string[]
      content_scripts: Array<{ matches: string[]; all_frames?: boolean }>
      content_security_policy: { extension_pages: string }
    }
    const frameSources = manifest.content_security_policy.extension_pages.match(/frame-src ([^;]*)/)?.[1].split(' ') ?? []

    for (const site of CHAT_SITES) {
      for (const host of CHAT_SITE_INFO[site].hosts) {
        expect(manifest.host_permissions).toContain(`https://${host}/*`)
        expect(manifest.content_scripts[0].matches).toContain(`*://${host}/*`)
        expect(frameSources).toContain(`https://${host}`)
      }
    }
    expect(manifest.content_scripts[0].all_frames).toBe(true)
  })

  it('can rewrite the WebSocket handshake of every site whose frames need their cookies on it', () => {
    const manifest = JSON.parse(readFileSync(resolve(process.cwd(), 'public/manifest.json'), 'utf8')) as { permissions: string[]; host_permissions: string[] }

    // Network rules only change requests the extension has host access to, and http(s) patterns do
    // not cover ws(s) URLs.
    expect(manifest.permissions).toContain('cookies')
    for (const site of WEBSOCKET_COOKIE_SITES) expect(manifest.host_permissions).toContain(`wss://${site.initiatorDomain}/*`)
  })

  it('can notify the user when every member has answered, with an icon of its own', () => {
    const manifest = JSON.parse(readFileSync(resolve(process.cwd(), 'public/manifest.json'), 'utf8')) as { permissions: string[]; icons: Record<string, string> }

    expect(manifest.permissions).toContain('notifications')
    expect(manifest.icons['128']).toBe('icons/openteam-128.png')
  })

  it('only lets the OpenTeam extension origin connect to the local control daemon', () => {
    const manifest = JSON.parse(readFileSync(resolve(process.cwd(), 'public/manifest.json'), 'utf8')) as { key: string }
    const daemonSource = readFileSync(resolve(process.cwd(), 'packages/openteamcli/openteam-daemon.mjs'), 'utf8')

    expect(daemonSource).toContain(`export const DEFAULT_EXTENSION_ORIGINS = ['chrome-extension://${extensionIdFromManifestKey(manifest.key)}']`)
  })

  it('detects compact static imports in content script output', () => {
    expect(hasTopLevelStaticImport('import{c as createLogger}from"./assets/logger.js";')).toBe(true)
    expect(hasTopLevelStaticImport('(() => { console.log("bundled") })();')).toBe(false)
  })

  it('keeps development builds readable and production builds minified without sourcemaps', () => {
    expect(createViteBuildHardeningOptions('development')).toEqual({
      minify: false,
      sourcemap: false,
    })

    expect(createViteBuildHardeningOptions('production')).toEqual({
      minify: 'esbuild',
      sourcemap: false,
    })
  })

  it('applies the same compliant minification policy to esbuild-only extension scripts', () => {
    expect(createEsbuildScriptHardeningOptions('development')).toEqual({
      minify: false,
      sourcemap: false,
      legalComments: 'none',
    })

    expect(createEsbuildScriptHardeningOptions('production')).toEqual({
      minify: true,
      sourcemap: false,
      legalComments: 'none',
    })
  })

  it('rejects release script artifacts that expose sourcemaps or dynamic execution primitives', () => {
    expect(() => assertCompliantReleaseScript('content.js', '(() => console.log("ok"))();')).not.toThrow()
    expect(() => assertCompliantReleaseScript('content.js', 'import{a}from"./chunk.js";')).toThrow(/self-contained/)
    expect(() => assertCompliantReleaseScript('team.js', 'console.log("ok");\n//# sourceMappingURL=team.js.map')).toThrow(/source map/)
    expect(() => assertCompliantReleaseScript('team.js', 'eval("alert(1)")')).toThrow(/dynamic code execution/)
    expect(() => assertCompliantReleaseScript('team.js', 'new Function("return 1")')).toThrow(/dynamic code execution/)
  })

  it('answers zod\'s eval probe with no instead of trying new Function', () => {
    const zodUtil = readFileSync(resolve(__dirname, '../node_modules/zod/v4/core/util.js'), 'utf8')
    const rewritten = withoutZodEvalProbe(zodUtil)
    expect(zodUtil).toContain('new F("")')
    expect(rewritten).not.toContain('new F("")')
    expect(rewritten).toMatch(/export const allowsEval = [^]*?return false;\s*\}\);/)
  })

  it('collects nested release JavaScript chunks for compliance scanning', () => {
    const root = mkdtempSync(resolve(tmpdir(), 'openteam-release-js-'))
    mkdirSync(resolve(root, 'assets'))
    writeFileSync(resolve(root, 'team.js'), 'console.log("team")')
    writeFileSync(resolve(root, 'assets', 'chunk.js'), 'console.log("chunk")')
    writeFileSync(resolve(root, 'team.css'), '.app{}')

    try {
      expect(collectJavaScriptFiles(root).map(file => file.replace(root, '<root>')).sort()).toEqual([
        '<root>/assets/chunk.js',
        '<root>/team.js',
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

function extensionIdFromManifestKey(key: string): string {
  const hash = createHash('sha256').update(Buffer.from(key, 'base64')).digest()
  return Array.from(hash.subarray(0, 16))
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('')
    .replace(/[0-9a-f]/g, value => String.fromCharCode('a'.charCodeAt(0) + Number.parseInt(value, 16)))
}
