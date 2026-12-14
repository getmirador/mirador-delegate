import type { CanvasHost, CanvasPluginStorage, ConversationReply, RanOn } from "./mirador/api.ts";

/** Past this, the agent gets the start of the reply and a pointer to the conversation, which keeps all of it. */
export const REPLY_LIMIT = 8000;

export const DELEGATE_ROLES = ["scout", "advisor", "reviewer"] as const;
export type DelegateRole = (typeof DELEGATE_ROLES)[number];

interface RoleSpec {
  id: DelegateRole;
  label: string;
  titlePrefix: string;
  profileSetting: string;
  modelSetting: string;
  effortSetting: string;
  promptFooter: string;
  replyVerify: string;
  guidance: (target: string) => string;
}

const ROLE_SPECS: Record<DelegateRole, RoleSpec> = {
  scout: {
    id: "scout",
    label: "Scout",
    titlePrefix: "Scout",
    profileSetting: "scout-profile",
    modelSetting: "scout-model",
    effortSetting: "scout-effort",
    promptFooter:
      "\n\n---\nAn agent in another conversation delegated this scouting task to you. Focus on reading, searching, and summarizing — do not edit files unless the task explicitly asks you to. End with a short, plain answer containing concrete file:line references and key findings: your last message goes back to the calling agent.",
    replyVerify: "Treat paths and claims as leads to check, not as verified.",
    guidance: (target) =>
      `  - role: "scout" (${target}) — hand off broad codebase search, file/log summarization, and exploration that answers in a few lines, without asking first; you may run several scouts in parallel.`,
  },
  advisor: {
    id: "advisor",
    label: "Advisor",
    titlePrefix: "Advisor",
    profileSetting: "advisor-profile",
    modelSetting: "advisor-model",
    effortSetting: "advisor-effort",
    promptFooter:
      "\n\n---\nAn agent in another conversation is asking you for a second opinion as an advisor. Read any files or git state you need to form an independent view, and do not edit files. Challenge weak assumptions, point out edge cases or simpler alternatives, and end with a clear recommendation and concise reasoning: your last message goes back to the calling agent.",
    replyVerify: "Weigh their reasoning against what you see in the code — adopt what holds up and push back on what does not.",
    guidance: (target) =>
      `  - role: "advisor" (${target}) — ask for a second opinion when stuck after a failed attempt, weighing a tricky design trade-off, or when the user asks; save it for real decisions, not routine steps.`,
  },
  reviewer: {
    id: "reviewer",
    label: "Reviewer",
    titlePrefix: "Review",
    profileSetting: "reviewer-profile",
    modelSetting: "reviewer-model",
    effortSetting: "reviewer-effort",
    promptFooter:
      "\n\n---\nAn agent in another conversation asked you for a fresh-eyes review. Inspect the workspace changes (e.g. git status, git diff) and relevant surrounding code directly; do not edit files. Group concrete findings by severity (Blocking, Worth fixing, Minor) with file:line references and skip style nitpicks. If the work looks solid, say so briefly. Your last message goes back to the calling agent.",
    replyVerify: "Verify each finding against the code before changing anything, and address real bugs before finishing.",
    guidance: (target) =>
      `  - role: "reviewer" (${target}) — ask for a fresh-eyes review of your diff or plan before finishing substantial or risky changes, or when the user asks.`,
  },
};

const GENERAL_FOOTER =
  "\n\n---\nAn agent in another conversation delegated this task to you. End with a short, plain answer: your last message goes back to it.";

const STARTED_ROLES_KEY = "started-roles";
const MAX_TRACKED_ROLES = 200;

interface DelegateInput {
  role?: DelegateRole;
  profile?: string;
  model?: string;
  effort?: string;
  title?: string;
  worktree?: "own";
  task: string;
}

const isDelegateRole = (value: unknown): value is DelegateRole => typeof value === "string" && (DELEGATE_ROLES as readonly string[]).includes(value);

const isSameProfile = (name: string, other: string | null) => other !== null && name.trim().toLowerCase() === other.trim().toLowerCase();

function cappedReply(text: string, conversationId: string) {
  if (text.length <= REPLY_LIMIT) return text;
  return `${text.slice(0, REPLY_LIMIT)}\n\n[Cut at ${REPLY_LIMIT} characters; conversation ${conversationId} has the whole reply.]`;
}

function formatRanOn(profile: string, ranOn?: RanOn) {
  if (!ranOn) return profile;
  const details = [ranOn.model.name, ranOn.effort ? `${ranOn.effort} effort` : ""].filter(Boolean).join(", ");
  return details ? `${profile} (${details})` : profile;
}

function formatConfiguredTarget(profile: string, model: string | null, effort: string | null) {
  const details = [model, effort ? `${effort} effort` : ""].filter(Boolean).join(", ");
  return details ? `${profile} (${details})` : profile;
}

function conversationTitle(role: DelegateRole | undefined, title: string | undefined, task: string): string | undefined {
  const raw = (title ?? "").trim() || (role ? task.trim().split(/\r?\n/, 1)[0]!.trim() : "");
  if (!raw) return undefined;
  if (!role) return raw;
  const prefix = `${ROLE_SPECS[role].titlePrefix}:`;
  return raw.toLowerCase().startsWith(prefix.toLowerCase()) ? raw : `${prefix} ${raw}`;
}

function readStoredRoles(storage: CanvasPluginStorage | undefined): Record<string, DelegateRole> {
  const raw = storage?.get(STARTED_ROLES_KEY);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw).filter((entry): entry is [string, DelegateRole] => isDelegateRole(entry[1])));
}

function rememberRole(storage: CanvasPluginStorage | undefined, conversationId: string, role: DelegateRole) {
  if (!storage) return;
  const entries = Object.entries(readStoredRoles(storage)).filter(([id]) => id !== conversationId);
  entries.push([conversationId, role]);
  storage.set(STARTED_ROLES_KEY, Object.fromEntries(entries.slice(-MAX_TRACKED_ROLES)));
}

function takeRememberedRole(storage: CanvasPluginStorage | undefined, conversationId: string): DelegateRole | undefined {
  if (!storage) return undefined;
  const roles = readStoredRoles(storage);
  const role = roles[conversationId];
  if (!role) return undefined;
  delete roles[conversationId];
  storage.set(STARTED_ROLES_KEY, Object.keys(roles).length > 0 ? roles : undefined);
  return role;
}

function readRoleConfig(role: DelegateRole, profileSetting: (id: string) => string | null) {
  const spec = ROLE_SPECS[role];
  const profile = profileSetting(spec.profileSetting);
  return {
    profile,
    model: profile ? profileSetting(spec.modelSetting) : null,
    effort: profile ? profileSetting(spec.effortSetting) : null,
  };
}

export function replyMessage(profile: string, conversationId: string, { text, ended, ranOn }: ConversationReply, role?: DelegateRole) {
  const who = formatRanOn(profile, ranOn);
  const heading = role ? `${ROLE_SPECS[role].label} (${who}) ${ended}.` : `The task delegated to ${who} ${ended}.`;
  const verify = role ? ROLE_SPECS[role].replyVerify : "Treat it as leads to check, not as verified.";
  if (text === null) return `${heading} Its agent said nothing in words.`;
  return `${heading} ${verify} Its agent's last message:\n\n${cappedReply(text, conversationId)}`;
}

const host: CanvasHost = {
  items: {},
  tools: {
    delegate: {
      onDemand: true,
      description:
        "Hand a self-contained task to a new conversation on a configured role (scout, advisor, reviewer) or another Mirador profile in this workspace. Returns at once; that conversation's final reply arrives as your next message. The task must stand on its own: the other agent sees nothing of this conversation, though it shares the workspace.",
      input: {
        type: "object",
        properties: {
          role: {
            type: "string",
            enum: [...DELEGATE_ROLES],
            description:
              'Which configured role to use: "scout" (cheap, fast exploration and summaries), "advisor" (deep second opinion on hard bugs or trade-offs), or "reviewer" (fresh-eyes review of diffs or plans). Leave out for any other task, such as an editing task on a profile you name; without a profile it runs on Scout\'s.',
          },
          title: {
            type: "string",
            minLength: 1,
            description: "Short label for the delegated conversation in the sidebar, e.g. \"find auth middleware\".",
          },
          profile: {
            type: "string",
            minLength: 1,
            description: "The Mirador profile to run it on, by name, e.g. the one the user named. Leave out to use the role's configured profile (or Scout's when no role is named).",
          },
          model: {
            type: "string",
            minLength: 1,
            description: 'A model of that profile\'s agent, by id or name, e.g. "haiku", only when the user names one. Leave out for the role\'s configured model, else that profile\'s own.',
          },
          effort: {
            type: "string",
            minLength: 1,
            description: 'An effort level of that model, e.g. "high" or "xhigh", only when the user names one. Leave out for the role\'s configured effort, else that profile\'s own.',
          },
          worktree: {
            type: "string",
            enum: ["own"],
            description: 'Set to "own" only for an editing task that should run in an isolated git worktree rather than this conversation\'s working directory.',
          },
          task: {
            type: "string",
            minLength: 1,
            description: "Everything the other agent needs: what to do, which files or commands, and what to answer with.",
          },
        },
        required: ["task"],
      },
      async run(input, context) {
        const { role, profile: namedProfile, model: namedModel, effort: namedEffort, title: givenTitle, worktree, task } = input as DelegateInput;
        const effectiveConfigRole: DelegateRole = role ?? "scout";
        const configured = readRoleConfig(effectiveConfigRole, context.profileSetting);
        const profile = namedProfile ?? configured.profile;
        if (!profile) {
          if (role) {
            const available = DELEGATE_ROLES.filter((each) => context.profileSetting(ROLE_SPECS[each].profileSetting));
            const hint = available.length > 0 ? ` Configured roles: ${available.join(", ")}.` : "";
            throw new Error(
              `No profile is set for ${ROLE_SPECS[role].label} in Delegate (in Mirador's Profiles or this conversation's settings). Name a profile explicitly or configure ${ROLE_SPECS[role].label} there.${hint}`,
            );
          }
          const available = DELEGATE_ROLES.filter((each) => context.profileSetting(ROLE_SPECS[each].profileSetting));
          const hint = available.length > 0 ? ` Or pass role: ${available.join(" | ")}.` : "";
          throw new Error(`Name the profile to delegate to: this conversation's profile has no Scout set in Delegate (in Mirador's Profiles).${hint}`);
        }
        const inheritsRoleSettings = isSameProfile(profile, configured.profile);
        const model = namedModel ?? (inheritsRoleSettings ? configured.model : null) ?? undefined;
        const effort = namedEffort ?? (inheritsRoleSettings ? configured.effort : null) ?? undefined;
        const title = conversationTitle(role, givenTitle, task);
        const footer = role ? ROLE_SPECS[role].promptFooter : GENERAL_FOOTER;
        const started = await context.startConversation({
          profile,
          prompt: `${task}${footer}`,
          ...(title && { title }),
          ...(model && { model }),
          ...(effort && { effort }),
          ...(worktree && { worktree }),
        });
        if (role) rememberRole(context.storage, started.id, role);
        const what = role ? `${role} conversation` : "conversation";
        return `Started ${what} ${started.id} on ${started.profile}. Its reply comes as your next message; carry on with other work meanwhile, or end your turn.`;
      },
    },
  },
  async replied(started, reply, context) {
    const role = takeRememberedRole(context.storage, started.id);
    await context.prompt(replyMessage(started.profile, started.id, reply, role));
  },
  guidance: {
    instructions:
      '- delegate: hand a self-contained task to a conversation on a configured role ("scout" for cheap broad reading/search, "advisor" for a deep second opinion, "reviewer" for fresh-eyes review of diffs or plans) or any named profile when the user asks. Its reply arrives as your next message; verify leads and findings against the code.',
    often: "- delegate: when the user asks, for read-heavy scouting that answers in a few lines, or to get advice or a fresh-eyes review from configured roles.",
    summary:
      "hand a self-contained task to a conversation on a configured role (scout, advisor, reviewer) or another profile; when the user asks to delegate, or for read-heavy scouting, advice, or review.",
  },
  guidanceFor(profileSetting) {
    const lines = DELEGATE_ROLES.flatMap((role) => {
      const { profile, model, effort } = readRoleConfig(role, profileSetting);
      if (!profile) return [];
      return [ROLE_SPECS[role].guidance(formatConfiguredTarget(profile, model, effort))];
    });
    if (lines.length === 0) return null;
    return {
      instructions: `- delegate: your configured delegation roles (pass role, title and task; leave out profile, model and effort unless the user names them):\n${lines.join("\n")}`,
    };
  },
};

export default host;
