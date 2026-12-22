# Delegate

A [Mirador](https://github.com/getmirador/mirador) plugin that lets an agent hand self-contained tasks to new conversations on specialized Mirador profiles and models — including a cheaper model on the same profile or another agent altogether.

## Roles

Configure any combination of roles per profile under **Profiles → Plugins → Delegate** (and override any of them for a single conversation from the **Plugins → Delegate** side panel in the conversation's header):

- **Scout** — cheap, fast, parallel exploration: broad codebase searches, reading logs, summarizing files, and triaging lists so noisy reads stay out of the main context. The agent sends a scout questions that take reading more than three files, several at once when they're independent.
- **Implementer** — makes a worked-out code change in the caller's folder: edits across several files, or with tests to write or run, once the agent knows what to change. It keeps to the task's scope, never discards changes it didn't make, runs the checks the task names, and doesn't commit unless told to. One works in the caller's folder at a time; `worktree: "own"` runs another in a git worktree of its own. The caller reads its diff and runs the checks before building on it.
- **Reviewer** — fresh-eyes review: inspects `git diff` and touched files in the same workspace or worktree without author bias, grouping concrete findings by severity (`Blocking`, `Worth fixing`, `Minor`). The agent asks for one before committing a change of more than a few lines.
- **Advisor** — strong reasoning / cross-family second opinion: unblocking tough bugs, challenging assumptions, and weighing architectural trade-offs. The agent asks after a fix attempt fails without a clear cause, or before a design choice that is hard to undo.

Each role has **Profile** (any profile, including the current one), **Model**, and **Effort** (shown when that profile's agent offers effort levels). Leave a role set to **None** to disable it: it folds to one line, and adds zero tokens to the agent's instructions. Existing `Delegate to` / `Delegate model` settings migrate automatically into **Scout**.

Once a profile has a role set, its agent uses the roles without being asked, in place of a built-in subagent tool such as Claude Code's Agent tool, and both `delegate` and `delegate_reply` are in its tool list directly rather than behind `use_tool`.

### Time limit

**Time limit**, none by default, stops a task that is still at work after 15, 30, 60 or 120 minutes, and the calling agent hears that the limit stopped it. The clock runs from the task's start and doesn't outlive a Mirador restart: a task that carries on after one has no limit.

### Delegation

A two-way switch above the roles that says who decides when work goes to a role, with a **What happens** box under it that says in plain words what the agent will do with these settings: how it works with the roles, and what each role gets and runs on. While no role has a profile, the box says what the chosen mode will do once one has. Both show in Profiles and in a conversation's settings, where the box follows the conversation's own choices.

- **Agent decides** (the default): the agent hands work to the roles when it judges it worth it, as the limits above say, and may keep work a role could take.
- **Fixed rules**: the agent leads the work and hands it out: it plans, hands each role its share, checks what comes back, and commits. The **Takes** choice of Scout, Implementer and Reviewer, shown under Fixed rules once the role has a profile, sets its share as a firm count rather than the agent's judgement, which kept even seven-file changes to itself as "small and mechanical":
  - Scout: searches that take reading more than 3 files (the default), any lookup beyond 1 file, or only broad searches.
  - Implementer: every change to 2 or more files, however small (the default), every change beyond 5 lines, or only big changes (4 or more files, or tests to write). The agent makes the rest itself.
  - Reviewer: every commit (the default), commits beyond 20 lines, or once when the work is done.

  The Advisor stays on the agent's judgement. A short reminder of the shares goes with each message you send, since instructions alone fade over a long conversation; messages from plugins, jobs and Mirador itself go without it.

## How it works

- `delegate({ role?, task, title?, profile?, model?, effort?, worktree? })` starts the conversation in the same workspace (or worktree) and returns at once. If the calling conversation bypasses permissions, the new one does too.
- Leaving `role` out runs ad-hoc delegation to `profile` (or Scout's configured profile if omitted).
- When the delegated conversation's first turn ends, Delegate keeps its full last message in plugin storage and sends the calling chat a short end notice headed with the role, task title, actual model/effort, finish time and duration — e.g. `Scout "find auth middleware" (conversation …, on Claude (haiku)) finished at 14:03 (took 42s, $0.12).` — along with the reply's character count and conversation id to read with `delegate_reply`, without pasting the reply into the main chat or cutting it at a character limit. The notice gives what the task cost, or its tokens where its agent reports no cost, and why a failed task failed, such as a model server that was down. A task that ran in its own worktree says where; an editing task that stopped or failed says its edits may already be on disk, so the caller checks `git status` before sending it again. A caller still at work takes the notice into its turn once running tools finish. Mirador restarts preserve what each task was, when it started, and deliver the notice.
- `delegate_reply({ conversation? })` reads a delegated conversation's full, uncut last message by the conversation id its end notice named (and again later if it leaves context, e.g. after compaction). It is a direct tool alongside `delegate` when roles are set, and reached through `use_tool` for ad-hoc delegation. Without an id it lists the caller's kept replies, newest first. The plugin keeps up to 200 replies with words in its own storage (evicting already-read replies before unread ones), so an agent in a sandbox reads them too, without digging through its transcript; each is readable only from the conversation that delegated it. (If saving to plugin storage fails, Delegate falls back to inlining the reply so nothing is lost.)
- `delegate_stop({ conversation })` stops a task that is no longer needed; its end notice still arrives, with what it had said until then. It is reached through `use_tool`.
- Each task is told that its caller sees only its last message, so an answer isn't left on a canvas page the caller can't see.
- Mirador shows the task above the calling conversation's composer, where you can stop it, and nests it under the caller in the sidebar with a role-prefixed title (`Scout: …`, `Implement: …`, `Review: …`, `Advisor: …`).
- A delegated conversation can't delegate again.

Says why a task failed on Mirador with plugin API 40 or later. Needs Mirador's plugin API 38, which draws Delegation as a switch, shows Takes only under Fixed rules (`shownWhen` naming a choice) and gives the What happens box (`describeSettings`); API 37 brought `delegate` straight into the tool list (`directTools`) and the Fixed rules reminder (`reminder`).

## Develop

```bash
bun install
bun run typecheck
bun run test     # unit tests
scripts/e2e.sh   # e2e in a Mirador test host from MIRADOR_DIR, with Mirador's Playwright
```

`MIRADOR_DIR` is Mirador's checkout, by default `../visualized-claude-sessions`.
