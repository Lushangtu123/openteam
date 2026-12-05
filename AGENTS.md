# Repository Guidelines

## Project Structure & Module Organization

OpenTeam is a Manifest V3 Chrome extension built with Vite and TypeScript. Core source lives in `src/`: `background/` contains the service worker, routing, runtime, and control handlers; `content/` contains AI-site content scripts and adapters; `group/` contains group state, prompts, roles, and mention parsing; `teamPage/` contains the workspace UI. Shared utilities are in `src/shared/`, and protocol types are in `src/control/`.

Static extension files are in `public/`. Design docs and images are in `docs/`. The local agent CLI package is in `packages/openteamcli/`. `dist/` is generated build output; do not edit it directly.

## Build, Test, and Development Commands

- `npm install`: install dependencies.
- `npm run dev`: watch-build the extension in development mode.
- `npm run build`: create a production extension build in `dist/`.
- `npm run typecheck`: run strict TypeScript checks.
- `npm test`: run Vitest unit tests across `src/` and package tests.
- `npm run verify`: run typecheck, unit tests, and build before a PR.
- `npm run openteamcli -- doctor`: run the local CLI.
- `npm run release -- <version> [--cli <version>]`: bump, verify, commit, push, wait for CI, tag, wait for the release workflow, and check the published files. It pushes and publishes, so run it only when a release is wanted; where it pushes comes from `git config openteam.releaseRemote` / `openteam.releaseBranches` or `--remote` / `--branches`.
- `npm run visual:snap -- <folder>` and `npm run visual:compare -- <before> <after>`: take 144 screenshots of the built extension (both styles, both themes, three widths) and compare two sets pixel by pixel. Use them around style or layout refactors that should not change the screen. The snap run also checks every screen with axe-core (WCAG 2.2 AA) and lists problems in `a11y.txt`, and buttons drawn over text in `overlaps.txt`; keep both at zero. Add `--narrow` (`npm run visual:snap -- <folder> --narrow`) to check every screen and settings tab again at 720 and 390 px for covered text, after layout changes; it takes several minutes more. Add `--en` to open the screens in the English interface, whose longer labels find text that no longer fits, and to list Chinese left in it in `chinese.txt`; run it after changing labels or layout, and keep that list at zero too.

## Coding Style & Naming Conventions

Use TypeScript ES modules, 2-space indentation, single quotes, and no semicolons, matching existing files. Prefer explicit exported interfaces/types for shared contracts. Keep filenames camelCase for source and tests, with tests named beside code as `*.test.ts`. The project has no separate lint or formatting script; `tsconfig.json` enforces `strict`, `noUnusedLocals`, and `noUnusedParameters`.

## Testing Guidelines

Vitest is the test framework. Add focused unit tests beside changed modules, especially for routing, prompt construction, storage, UI state, and site adapters. Run `npm run verify` before changes that affect runtime behavior or packaging.

## Commit & Pull Request Guidelines

Recent history uses short imperative subjects, sometimes with Conventional Commit prefixes such as `feat:` or `docs:`. Keep commits scoped and descriptive, for example `feat: add group chat template` or `Fix duplicate orchestration retry handling`.

PRs should include a clear summary, test results, linked issues when relevant, and screenshots or recordings for UI changes. Call out permission, manifest, DNR rule, or AI-site adapter changes explicitly.

## Security & Configuration Tips

Review `public/manifest.json` and `public/openteam-frame-rules.json` carefully when changing permissions or frame behavior. Do not commit local browser data, generated `test-artifacts/`, or secrets. On a Mac whose Documents folder syncs to iCloud, keep `test-artifacts` a link to `test-artifacts.nosync` and `dist` a link to `dist.nosync` (iCloud skips `.nosync` names): screenshot runs add tens of megabytes each, and the syncing slows tests enough to fail them; in `dist`, iCloud's conflict copies (`_metadata 2`) stop Chrome loading the extension.
