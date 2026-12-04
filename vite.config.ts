/// <reference types="vitest" />
import { configDefaults, defineConfig } from 'vitest/config'
import { build as buildWithEsbuild } from 'esbuild'
import { join, resolve } from 'path'
import { copyFileSync, cpSync, mkdirSync, readFileSync, readdirSync } from 'fs'

export function hasTopLevelStaticImport(source: string): boolean {
  return /^\s*import(?:[\s{*"']|\w)/m.test(source)
}

export function createViteBuildHardeningOptions(mode: string): { minify: false | 'esbuild'; sourcemap: false } {
  return {
    minify: mode === 'development' ? false : 'esbuild',
    sourcemap: false,
  }
}

export function createEsbuildScriptHardeningOptions(mode: string): { minify: boolean; sourcemap: false; legalComments: 'none' } {
  return {
    minify: mode !== 'development',
    sourcemap: false,
    legalComments: 'none',
  }
}

function mustBeSelfContainedScript(fileName: string): boolean {
  return /(?:content|PageWorldBridge)\.js$/.test(fileName)
}

export function assertCompliantReleaseScript(fileName: string, source: string): void {
  if (mustBeSelfContainedScript(fileName) && hasTopLevelStaticImport(source)) {
    throw new Error(`${fileName} must be self-contained because Chrome content_scripts are not ES modules`)
  }
  if (/(?:sourceMappingURL|sourceURL)=/.test(source)) {
    throw new Error(`${fileName} must not expose a source map reference in release builds`)
  }
  if (/\beval\s*\(|\b(?:new\s+)?Function\s*\(/.test(source)) {
    throw new Error(`${fileName} must not use dynamic code execution in release builds`)
  }
}

// zod (under the AI SDK) asks once whether `new Function` works, to compile faster parsers. The
// extension's content security policy forbids it, so the answer here is always no; answering no
// without trying also keeps dynamic code out of the release scripts (esbuild 0.28 folds zod's
// `const F = Function; new F("")` into a plain `new Function("")`).
export function withoutZodEvalProbe(source: string): string {
  return source.replace(/try\s*\{\s*const F = Function;\s*new F\(""\);\s*return true;\s*\}\s*catch\s*\(_\)\s*\{\s*return false;\s*\}/, 'return false;')
}

export function collectJavaScriptFiles(directory: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const entryPath = join(directory, entry.name)
    if (entry.isDirectory()) {
      files.push(...collectJavaScriptFiles(entryPath))
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      files.push(entryPath)
    }
  }
  return files
}

export default defineConfig(({ mode }) => ({
  define: {
    __OPENTEAM_DEV__: JSON.stringify(mode === 'development'),
  },
  plugins: [
    {
      name: 'safe-lodash-global-root',
      transform(source, id) {
        if (!id.endsWith('/lodash-es/_root.js')) return undefined
        return source.replace("Function('return this')()", 'globalThis')
      },
    },
    {
      name: 'zod-without-eval-probe',
      transform(source, id) {
        if (!id.endsWith('/zod/v4/core/util.js')) return undefined
        return withoutZodEvalProbe(source)
      },
    },
    {
      name: 'extension-files',
      apply: 'build',
      async closeBundle() {
        mkdirSync('dist', { recursive: true })
        copyFileSync('public/manifest.json', 'dist/manifest.json')
        // pdf.js's character maps, for reading the text of PDFs in Chinese, Japanese or Korean
        // (see src/teamPage/pdfText.ts).
        cpSync('node_modules/pdfjs-dist/cmaps', 'dist/pdfjs/cmaps', { recursive: true })
        copyFileSync('node_modules/pdfjs-dist/LICENSE', 'dist/pdfjs/LICENSE')
        const esbuildHardeningOptions = createEsbuildScriptHardeningOptions(mode)

        await buildWithEsbuild({
          entryPoints: [resolve(__dirname, 'src/content/index.ts')],
          outfile: resolve(__dirname, 'dist/content.js'),
          bundle: true,
          format: 'iife',
          platform: 'browser',
          target: 'chrome114',
          define: {
            __OPENTEAM_DEV__: JSON.stringify(mode === 'development'),
          },
          ...esbuildHardeningOptions,
        })

        for (const scriptPath of collectJavaScriptFiles('dist')) {
          assertCompliantReleaseScript(scriptPath, readFileSync(scriptPath, 'utf8'))
        }
      }
    }
  ],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    ...createViteBuildHardeningOptions(mode),
    rollupOptions: {
      input: {
        background: resolve(__dirname, 'src/background/index.ts'),
        team: resolve(__dirname, 'src/teamPage/index.ts')
      },
      output: {
        entryFileNames: '[name].js'
      }
    }
  },
  test: {
    // Other checkouts of this repository kept inside it: their tests are not this checkout's.
    exclude: [...configDefaults.exclude, '**/.worktrees/**', '**/.claude/**'],
    // A test that waits on real time (polling a page, a child process) takes about a second, and
    // many times that on a machine busy with something else (seen during a release while iCloud
    // synced screenshots): five seconds failed tests that were fine. A test that hangs still fails.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  }
}))
