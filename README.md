# Delegate

A [Mirador](https://github.com/getmirador/mirador) plugin that lets an agent hand self-contained tasks to new conversations on specialized Mirador profiles and models — including a cheaper model on the same profile or another agent altogether.

## Roles

Configure any combination of roles per profile under **Profiles → Plugins → Delegate** (and override any of them for a single conversation from the **Plugins → Delegate** side panel in the conversation's header):

- **Scout** — cheap, fast, parallel exploration: broad codebase searches, reading logs, summarizing files, and triaging lists so noisy reads stay out of the main context. The agent uses Scout proactively without asking.
- **Advisor** — strong reasoning / cross-family second opinion: unblocking tough bugs, challenging assumptions, and weighing architectural trade-offs. The agent uses Advisor selectively when stuck, facing real design trade-offs, or when you ask.
- **Reviewer** — fresh-eyes review: inspects `git diff` and touched files in the same workspace or worktree without author bias, grouping concrete findings by severity (`Blocking`, `Worth fixing`, `Minor`). The agent uses Reviewer before finishing substantial or risky changes, or when you ask.

Each role has **Profile** (any profile, including the current one), **Model**, and **Effort** (shown when that profile's agent offers effort levels). Leave a role set to **None** to disable it; unconfigured roles add zero tokens to the agent's instructions. Existing `Delegate to` / `Delegate model` settings migrate automatically into **Scout**.

## How it works

- `delegate({ role?, task, title?, profile?, model?, effort?, worktree? })` starts the conversation in the same workspace (or worktree) and returns at once. If the calling conversation bypasses permissions, the new one does too.
- Leaving `role` out runs ad-hoc delegation to `profile` (or Scout's configured profile if omitted).
- When the delegated conversation's first turn ends, its last message reaches the calling agent as its next message (cut at 8,000 characters), labelled with the role and the model/effort it actually ran on. A caller still at work takes the reply into its turn once running tools finish. Mirador restarts preserve role tracking and deliver the reply.
- Mirador shows the task above the calling conversation's composer, where you can stop it, and nests it under the caller in the sidebar with a role-prefixed title (`Scout: …`, `Advisor: …`, `Review: …`).
- A delegated conversation can't delegate again.

Needs Mirador's plugin API 31 (`profileSettingGroups`, `all-profiles`, `effortsOf`, and `legacyId`).

## Develop

```bash
bun install
bun run typecheck
bun run test     # unit tests
scripts/e2e.sh   # e2e in a Mirador test host from MIRADOR_DIR, with Mirador's Playwright
```

`MIRADOR_DIR` is Mirador's checkout, by default `../visualized-claude-sessions`.
