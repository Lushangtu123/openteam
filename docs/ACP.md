# ACP Support Design

## Goal

Let OpenTeam route work from web AI roles to a local ACP-capable coding or office agent without granting arbitrary web pages direct access to the user's local machine.

## Proposed Architecture

OpenTeam should keep the existing local-control daemon as the only browser-to-local bridge. ACP support should be implemented behind that daemon:

1. The extension connects only to `127.0.0.1` OpenTeam control daemon as it does today.
2. The daemon owns ACP process or WebSocket configuration.
3. The browser sends high-level `agent.*` commands through the existing authenticated `/command` channel.
4. The daemon translates those commands to ACP requests and streams results back to the extension.

This avoids exposing an arbitrary ACP WebSocket URL directly to AI web pages or content scripts.

## Implemented MVP

- Local agent config is loaded by the daemon from `~/.openteam/acp-agents.json`, or from the `OPENTEAM_ACP_AGENTS` environment variable.
- Daemon capabilities are exposed through the existing token-authenticated `/command` channel:
  - `agent.list`
  - `agent.run`
  - `agent.cancel`
  - `agent.read`
- `agent.run` supports ACP-over-WebSocket endpoints such as a `stdio-to-ws` bridge.
- `agent.run` enforces a per-agent working directory allowlist before sending any prompt to the ACP endpoint.
- `openteamcli agent list` and `openteamcli agent run --agent <id> --content <prompt> --cwd <path>` expose the MVP locally.

Example config:

```json
{
  "agents": [
    {
      "id": "opencode",
      "name": "OpenCode",
      "type": "websocket",
      "url": "ws://127.0.0.1:3030",
      "enabled": true,
      "cwdAllowlist": ["/Users/me/workspace/project"]
    }
  ]
}
```

The default JSON-RPC method sent to the ACP endpoint is `session/prompt` with `{ "prompt": "...", "cwd": "..." }`. Advanced bridges can override the method with `runMethod` in the agent config.

## Remaining UI Follow-Up

- ~~Add team page UI for local agent selection and run status.~~ Done: a model of the 本机智能体 format picks the agent and its folder in the models window, which shows whether the daemon and the agent are reachable; a member's reply shows the run as it goes (tools, files written, questions, stalls, the run time limit).
- ~~Require explicit user action before sending page-derived prompts from the web UI to a local ACP agent.~~ Done: nothing runs before the user clicks 允许执行 on the run card, which shows the whole task (`src/background/localAgentClient.ts`); in a project, 这个项目都允许 is that click for the rest of the project.

## Security Boundaries

- ACP is disabled by default.
- Commands run only through the daemon token-authenticated control channel.
- The daemon should enforce workspace allowlists and reject paths outside approved roots.
- Content scripts should never receive raw local filesystem output unless the user requested that run.
- Store only run metadata and user-visible output in the extension store; do not persist secrets.

## Local agents as group members (implemented, November 2026)

A local agent (Claude Code, Codex, Gemini CLI, or anything that speaks ACP over stdio) can be a member of an OpenTeam group: it gets the member's prompt like an API member does, works in one folder, and its reply streams into the chat. Web members can plan and review; the local agent does the work in the repository.

### Setup

1. Add the agent to the daemon's config (`~/.openteam/acp-agents.json`, read again on every use, so no restart):
   ```bash
   openteamcli agent add --preset claude-code --cwd ~/projects/app
   openteamcli agent add --preset codex --cwd ~/projects/app
   openteamcli agent add --preset antigravity --cwd ~/projects/app [--model "Gemini 4 Hydrogen (Low)"]
   openteamcli agent add --id mine --name "My agent" --command "node /path/agent.mjs --acp" --cwd ~/projects/app
   ```
   Presets: `claude-code` (`npx -y @agentclientprotocol/claude-agent-acp`, needs Node 22+), `codex` (`npx -y @agentclientprotocol/codex-acp`), `gemini` (`gemini --experimental-acp`). The older `@zed-industries/*-acp` packages are deprecated. `--cwd` takes one or more folders (comma-separated); they must exist. `openteamcli agent remove <id>` removes one.
   A Codex member's conversations show in the Codex app, where its work can be looked at and gone on with. Its adapter starts each conversation through Codex's app-server (`thread/start`) without saying where it came from, and the Codex app lists only those marked as the user's (`threadSource: "user"`). The daemon starts the adapter with `CODEX_PATH` pointing at `packages/openteamcli/codex-relay.mjs`, which runs the codex the adapter brings and adds that mark; nothing else changes. A `CODEX_PATH` the agent entry sets is left as it is. A member's tasks go into one Codex conversation, as with Antigravity below: the daemon reports the session id with each run (`started` and `done` events), the extension keeps it with the member, and the next task's adapter goes on with it (`session/resume`) instead of starting a new thread, so the Codex app shows one conversation per group member. A new one starts in the same cases as Antigravity's, and when the agent cannot go on with it. This holds for any ACP agent whose adapter can resume a session; one that cannot starts a new session each time, as before. Tried live (December 2026, adapter 2.13.0): three tasks went into one conversation and the third answer recalled the second. Opening the conversation in the Codex app while a task is still running made the app fork it into a second conversation (its own `thread/fork`), which answered the last question again; open it after the reply has ended. The adapter must bring a codex that knows the model in `~/.codex/config.toml`: with 2.5.0 (codex 0.165) the app's default `gpt-6.2-sol` was refused as "not supported when using Codex with a ChatGPT account". A **Claude Code** member keeps one Claude Code session, open between its tasks, and that session can be followed and continued at claude.ai/code or in the Claude mobile app (Remote Control). The daemon keeps the adapter running after a task instead of ending it (`openAcpSession` in `acp-stdio.mjs`; any agent entry can set `"keepSession": true` or `false`, and Claude Code's adapter keeps it by default). When it opens the session it sends the adapter's `/remote-control 「OpenTeam · 群名 · 成员」` command, which answers with the session's link, and the daemon reports the session id and that link with the run (`started` and `done` events, `conversationId` and `remoteUrl`). The extension keeps both with the member, and the member's menu offers **在网页上继续**, which opens the link. The next task goes into the same process; if it has ended (the daemon restarted, more than six members' sessions were open and this one was the least recently used, it sat idle for 24 hours, or the user closed it), the daemon starts the adapter again and resumes the conversation (`session/resume`), whose link stays the same. Messages typed at claude.ai while the session is closed wait there and arrive when it opens again. `openteamcli agent sessions` lists the open sessions (agent, conversation, title, folder, link, whether it is working, when it opened and was last used), and `openteamcli daemon status` shows the same list as `keptSessions`; it is asked with the control token (`agent.sessions`), since `/status` answers anything on the machine. `openteamcli agent close-session <conversationId>` (or `--all`) ends a session's process (`agent.session.close`); one working on a task is left open until its reply is stopped in OpenTeam. A session no one has used for 24 hours closes by itself (`agent:session-idle` in the log). Use counts from OpenTeam's tasks and from the agent's own updates and questions, so work at claude.ai keeps it open while it shows to the daemon. A new conversation starts in the same cases as Antigravity's below. Turning on Remote Control switches Claude Code to `auto` mode without saying so, so the daemon sets the entry's mode (`default` for the preset) after it, and again before each task: an "allow all edits during this session" chosen during one task lasts only that task, while the agent's own "don't ask again" rules last as long as the session. The session's own activity between tasks (someone using it at claude.ai) is not reported to OpenTeam, and its permission requests are answered at claude.ai. A permission request during a task shows both in OpenTeam and at claude.ai; when it is answered at claude.ai first, the adapter withdraws it (`$/cancel_request`), the daemon sends `permission-withdrawn`, and OpenTeam takes its card back and writes 已在别处回答：… in the reply. A task sent while the member's session is still on an earlier one waits for it (等这位成员上一个任务做完); a task sent while someone works in the session at claude.ai joins that turn, so the reply may include the end of that work. Opening and closing a session are in the daemon's log (`agent:session-open`, `agent:session-close`). Tried live (December 2026) with test scripts driving the adapter the way the daemon does: the link came back, messages typed at claude.ai reached the local session and were answered, the session resumed in a new process under the same link, and a permission request in `default` mode showed at claude.ai and was answered there. The sessions are also ordinary Claude Code sessions (`~/.claude/projects/<folder>`), which `claude --resume` lists in that folder.
   **Antigravity** (Google's agent app) is not an ACP program: the daemon drives the running app through the local server it opens on 127.0.0.1 (`packages/openteamcli/antigravity.mjs`). The app writes that server's port and token to `~/.gemini/antigravity/daemon/hub_<port>.json` while it runs; the daemon reads the newest file of a live app and never logs the token. If Antigravity is not open, the run fails with 请先打开 Antigravity 应用. A member's tasks in a group go into one Antigravity conversation in its folder, so the work shows in the Antigravity app as one conversation per group member, where it can be looked at and gone on with, and Antigravity remembers the earlier tasks. The first task starts it (`StartCascade` with the folder as its workspace, source `AGENT_API`), titled 「OpenTeam · 群名 · 成员」 — set at the start and again at the end, since Antigravity renames a conversation after its first answer. The daemon reports the conversation's id with the run (`started` and `done` events), the extension keeps it with the member (`GroupRole.localAgentConversation`, with the agent and folder) and passes it as `conversationId` with the next task, which is sent into that conversation; its title is left as it is. If the user is working in that conversation in Antigravity at the time, the task waits until it is idle (等 Antigravity 里这段对话正在做的事做完), and stopping the reply then cancels nothing. A new conversation starts when Antigravity no longer has the old one (deleted: 404), when the member's agent or folder changes, when the member's model changes, and when the group's messages are cleared; a copied group starts its own. The message is sent with the model the entry names (`--model`, a label as Antigravity shows it, or a model id; a disabled or unknown one is refused with the list), or Antigravity's own default. The daemon reads the run's steps every half second: the answer streams as it grows, each command, edit and read shows as a 🛠 line, a file written in the folder as 📝, and an Antigravity error ends the run with its message. Antigravity works by its own settings: commands it runs by itself (its sandbox) need nothing, and an approval it waits for is answered in the Antigravity app; the reply shows 在 Antigravity 里等你确认：… until then. OpenTeam still asks 允许执行 (or 这个群里都允许 / 这个项目都允许) before each run. Stopping the reply, or the run time limit, stops the run in Antigravity (`CancelCascadeInvocation`). The run's Antigravity conversation id is in the daemon's `agent:run-end` log line.
2. Log the agent in once, in a terminal, as you would to use it there: for Claude Code run `claude` and type `/login`; for Codex run `codex login`. The adapters use that login (or an API key in the agent's `env`). Claude Code's adapter starts its own bundled copy of Claude Code; the `claude-code` preset sets `CLAUDE_CODE_EXECUTABLE` to the installed `claude` when it finds one on PATH, so the agent uses the same program and login as the terminal (`--env KEY=VALUE` adds other variables, such as an `ANTHROPIC_API_KEY`). An agent that cannot use the account answers ACP's "Authentication required", whether nobody is logged in or the account cannot be used; OpenTeam shows 本机智能体不能用你的账号, says to run the agent once in a terminal to see its own reason (for Claude Code, `claude -p "hi"`), and lists the agent's login methods.
3. Start the daemon (`openteamcli daemon start`, or `daemon restart` after updating OpenTeam) and turn on 本机智能体控制 in OpenTeam's settings.
4. In 添加大模型, choose 接口格式 → 本机智能体（ACP）: the agent list comes from the daemon, and 工作目录 offers its allowed folders (a subfolder is fine). 测试 checks that the agent is listed and the folder allowed.
5. Add a member with that model, like any API model.

### What happens on a run

- **Approval first.** Before anything is sent to the agent, the chat shows a card with the folder and the whole task (which may contain text from web members); nothing runs until the user clicks 允许执行. 拒绝 ends the reply with "你拒绝了这次执行。". **这个群里都允许** on the card allows the member's later tasks in its group too (`GroupRole.runsAllowed`, `src/background/chatRunGrants.ts`), for the agent and folder it has now: a member whose model, agent or folder changes is asked again, and the grant ends with 清空聊天 and with **收回执行许可** in the member's menu (`GROUP_LOCAL_AGENT_REVOKE_RUNS`); a copied group starts without it. The card shows the mark 这个群里都允许执行, and a run that goes ahead under the grant says so at the top of its reply. It covers starting a task only: the agent's own actions are still asked about. Grants and 收回 are logged (`chat-grant:runs-allowed`, `chat-grant:revoked`).
- **A card waiting is told.** While OpenTeam is not the active tab of a focused window, any card a member waits on (a run, one of the agent's actions, a page from a new site) raises a desktop notification that stays until the card is answered, withdrawn or dropped, and then goes away (`src/background/approvalNotifications.ts`). Clicking it opens that group. It follows the 桌面通知 switch in settings, the reply notifications' one.
- **The agent's permissions are the user's.** Every `session/request_permission` the agent sends appears as a card with the agent's own options; the run waits for the answer. A stopped reply answers "cancelled". A Claude Code member's request can also be answered at claude.ai, which takes the card back (see above). *When* an agent asks is its own permission mode: Claude Code's adapter starts in `auto`, where Claude Code approves what it judges safe by itself (it created a file in the test folder without asking). An agent entry's `mode` makes the run start in another mode through `session/set_mode` — the `claude-code` preset uses `default`, where Claude Code asks before every edit and command — and a run whose mode cannot be set does not start.
- **What the folder limits.** The daemon answers `fs/read_text_file` and `fs/write_text_file` only for absolute paths inside the run's folder, symbolic links included, and starts the agent in that folder. An agent's own tools (Claude Code's file and shell tools) follow its own permission rules, not this check; OpenTeam does not offer a terminal (`terminal: false`).
- **The reply** is the agent's message text, with lines for each tool call (🛠), permission decision (✅ / ⛔) and file written (📝).
- **No automatic retries.** A failed run is shown as failed; what an agent did cannot be undone by sending it again. Stop cancels the run (`session/cancel`, then the process ends).
- **Runs do not hold requests open.** The page's send returns at once; the run's reply arrives through store updates. A run started by the extension is cancelled if the extension disconnects, and gets 30 minutes at most.
- Local agents are only used as members: persona generation and auto-planning pick an API model.

### Protocol notes

- The extension talks to the daemon over its existing WebSocket (the daemon checks the extension's Origin): `{type:"request", request:{id, action, payload}}` with actions `agent.list`, `agent.run` (answers `{runId}` at once), `agent.permission` (`runId`, `permissionId`, `optionId`) and `agent.cancel`; the daemon answers `{type:"response", response}` and streams `{type:"agent-event", runId, event}` with `started`, `text`, `tool`, `plan`, `file`, `permission`, `done`, `error` and `cancelled`.
- ACP over stdio (`packages/openteamcli/acp-stdio.mjs`): `initialize` (protocol 1, `fs.readTextFile`/`writeTextFile`), `session/new` (`cwd`, no MCP servers), `session/prompt` (one text part), `session/update` notifications (`agent_message_chunk`, `tool_call`, `tool_call_update`, `plan`), and the client methods above.
- Tests use a stand-in agent (`packages/openteamcli/test-fixtures/mock-acp-agent.mjs`). Checked in Chrome for Testing with the real daemon and that agent: adding it in 添加大模型, the run card, the agent's permission card, the file written in the folder, the streamed reply, and a refused run.

## Follow-Up Tasks

- Try the presets with signed-in Claude Code, Codex and Gemini CLI, and long runs. Tried (November 2026), through the user's daemon, with another account: Claude Code created `hello.md` with exactly the requested line in 13 s, ran no commands, and the reply came back into the chat — without a permission card, because its adapter starts in `auto` mode, hence the `mode` setting above. Before that, with the first account: approval, the adapter's first download and start (about 40 s), and Claude Code's answer "Authentication required" — which `claude -p` showed to be the subscription refusing ("Claude Code can't use your Claude subscription, usually because a payment is past due"), not OpenTeam. The file task itself is still to be seen with a usable account.
- ~~Offer "allow for this project" so a project's tasks for a local agent do not each need a click.~~ Done: a project request's run card offers **这个项目都允许**. The grant is the member's, in the running project only (`ProjectRun.runAllowedRoleIds`, `src/background/projectRunGrants.ts`); it is cleared when the project stops or is done, so a continued project asks again. Requests outside the project, and the agent's own actions (editing files, running commands), are still asked one by one. A run that goes ahead under the grant says so at the top of its reply. The project board lists who holds the grant, each with **收回** (`GROUP_PROJECT_REVOKE_RUNS`): the member is asked again before its next task, and a run going on now goes on.
- ~~Let a project's reading and editing through without a click each.~~ Done: tried live (November 2026), a task under 这个项目都允许 still asked three times — Claude Code's `ls`, its Write and a `shasum` — since each run was then a new agent session and the agent's own "always allow" did not reach the next task. In a project request, a permission card for reading or searching (`read`, `search`) or for editing (`edit`) offers **这个项目里都允许读取和搜索** / **这个项目里都允许编辑文件** next to the agent's options; the edit one says the agent then changes files without asking, under its own rules rather than OpenTeam's folder check. OpenTeam keeps the grant by member and kind (`ProjectRun.toolAllowedKinds`) and answers later such requests in that project with the agent's allow-once option, with a ✅ 项目授权 line in the reply. Commands, deletes, moves and fetches are asked every time. The board lists each member's grants (执行任务, 读取和搜索, 编辑文件) and 收回 takes them all back; they end with the project. Grants and 收回 are logged (`project-grant:runs-allowed`, `project-grant:tools-allowed`, `project-grant:revoked`).
