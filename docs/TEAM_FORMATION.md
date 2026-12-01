# Team formation: AIs choose their own positions

"按任务组队" (Team up for a task) builds a group around a task. You describe the task and pick the AIs; each AI then decides which position on the project suits it. You confirm the result before any work starts.

## Flow

1. **Setup window** (new-chat popover → 按任务组队): the task, the members (any chat site or API model, the same one up to 5 times, 2–12 in all), optional files for the task, optional required positions, and an optional group name. `GROUP_TEAM_CREATE` creates a collaborative group whose members are named after their model ("Claude", "Claude2") and stores `chat.teamFormation`.
   - Files for the task (images and text files, up to 4, as in the input box; also by paste or drop) are posted in the new group as a record-only "项目资料" message, whose id is kept as `teamFormation.materialsMessageId`. Every invitation (each round and each re-pick) is sent with `attachmentsFrom` set to it, so the background attaches copies of those files and every member receives them with the task. A saved team, which skips the invitations, gets them with its kickoff instead.
2. **Check the members**: the role card lists each member's page health (the same states as the member panel). Inviting is possible once every page can send; members with a problem can be opened or removed.
3. **Invitations, in rounds**: one copy of every model is asked first; a second copy of a model is asked once the first round has answered, and its invitation lists the positions already taken. Copies of the same model given the same prompt would otherwise pick the same position. Each invitation asks for a ```json reply: first choice, second choice, why, responsible for, not responsible for, first deliverable, and the positions the project needs. A round is sent once (`teamRound` on `GROUP_MESSAGE_SEND`), even with two team pages open.
4. **The role card** reads every member's latest claim (`collectTeamMembers`) and resolves positions (`resolveTeamPositions`):
   - a first choice nobody else wants is taken;
   - in a clash, a member that claimed earlier (answered an earlier invitation) keeps the position, and so does a position you typed;
   - otherwise one of the equals keeps it if the others can move to a free second choice;
   - what is left is a conflict: change a position by hand, or "让重复的重选" asks only the members who have to change again.
   The card also lists positions the task needs (required, or mentioned by the members) that nobody holds.
5. **Confirm**: each member is renamed to its position and gets a description and persona from its own answer. A member moved to its second choice, or given a position by hand, gets the position alone, since what it wrote describes its first choice. Then the kickoff message goes to everyone with `refreshPersona`, so the new persona reaches members that already have history (personas are otherwise sent only with a member's first message).

## Code

### Optional execution handbook

The setup window has an **Execution handbook** selector, initially set to **No handbook**. Import a `.md` or `.txt` guide (for example a local export of Personal Work Agent / PWA skills), preview it, and select it for the team. Imports stay in browser storage; importing the same name updates the library entry for future teams. Each team keeps its own snapshot, including when duplicated or restored from a backup.

The selected guide accompanies every member request, including invitations, kickoff, project tasks and reviews, orchestration, web members, API members and local agents. Its full content is added after conversation-history budgeting. A web member's site conversation keeps it, so it goes with the first prompt of each site conversation only (later prompts name it), and again when the conversation starts over; a guide over 30,000 characters goes as a `.md` file attached to that prompt, since a site cannot take a message of hundreds of thousands of characters (ChatGPT's page never sent a 226,000-character invitation). API members, local agents and a web member's backup model keep no conversation and get the full text every time (`src/group/teamHandbooks.ts`). It is workflow text: it does not install plugins, grant tools or change an agent's permissions. Include referenced sections in the imported document when members cannot access the original skill files. The selector works when creating a fresh team or using a saved team.

Only import content you want sent to the selected members. Files are limited to 1 MB and 256K characters; the library holds up to 20 guides. Private skill content is imported locally rather than bundled with the extension's source.

- `src/group/teamFormation.ts`: rounds, invitation and kickoff text, claim parsing, resolution, member names and briefs.
- `src/background/chatHandlers.ts`: `GROUP_TEAM_CREATE`, and `teamFormation` in `GROUP_CHAT_UPDATE` patches.
- `src/background/messageHandlers.ts`: `teamInvitation`, `teamRound` and `refreshPersona` on `GROUP_MESSAGE_SEND`.
- `src/teamPage/teamFormationView.ts`: the setup window, the role card, the banner, claim replies shown as a summary, and the driver that sends the next round.

## After confirming

The role card stays open on the confirmed team, with each member's brief, and three next steps:

- **按分工生成流程** (plan a flow from the roles) opens the orchestration editor and starts an auto plan for the task. The instruction (`buildTeamFlowInstruction`) lists the members by position and asks the planner to use only them, keep their personas, give each node to the best-placed position and end with a review. The planner is an API model, as for any auto plan; without one, the editor asks for one.
- **存为群聊模板** (save the team) stores the members' names, descriptions, personas and models in `settings.teamTemplates` (`GROUP_TEAM_TEMPLATE_SAVE`, up to 20; `GROUP_TEAM_TEMPLATE_DELETE`). Saved teams are listed in the setup window. "用这个团队" creates the same line-up for the task typed there (`GROUP_TEAM_CREATE` with `templateId`), as a `preset` formation: after the page check, "开工" sends the kickoff directly, or "让它们重新自荐" asks them to choose again. Backups carry saved teams, and a merge restore adds the ones that are missing.
- **重新分工** (divide again) asks what the new phase is about, then resets the formation to the check stage with that task, fresh rounds and `previousPositions`. The new invitations show where everyone stands ("这是新阶段。到目前为止的分工……") and members may keep or change their position. Confirming renames and re-briefs them as the first time.
