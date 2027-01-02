import type { CanvasHost, CanvasPluginStorage, ConversationReply, ConversationUsage, ProfileGuidance, RanOn, StartedConversation } from "./mirador/api.ts";

/** In the order a piece of work goes through them: read, change, review; and a second opinion when stuck. */
export const DELEGATE_ROLES = ["scout", "implementer", "reviewer", "advisor"] as const;
export type DelegateRole = (typeof DELEGATE_ROLES)[number];

export const FIXED_RULES = "lead";

interface RoleSpec {
  id: DelegateRole;
  label: string;
  titlePrefix: string;
  profileSetting: string;
  modelSetting: string;
  effortSetting: string;
  promptFooter: string;
  replyVerify: string;
  /** Its task may leave edits on disk however its turn ended. */
  edits: boolean;
  /** The role's line; `share` is what the profile has it take while the agent leads, for a role with a Takes setting. */
  guidance: (target: string, share?: LeadShare) => string;
  /** What What happens says the role does on the agent's judgement, after its name. */
  judged: string;
  /** What What happens adds after "not set", for a role whose work then falls to the agent in a way worth saying. */
  unset?: string;
}

/** What a role takes while the agent leads, as the profile chose in the role's Takes setting. */
interface LeadShare {
  /** What goes to the role, as its line starts. */
  takes: string;
  /** What the agent does itself instead, as its line ends. */
  keeps?: string;
  /** The reminder's clause for the role, ending with it. */
  handOut: string;
  /** What What happens says the role does, after its name, and what the agent keeps. */
  described: string;
}

const LAST_MESSAGE =
  "Your last message goes back to the calling agent, which sees nothing else of this conversation, no canvas page either: put the whole answer in it as text.";

const ROLE_SPECS: Record<DelegateRole, RoleSpec> = {
  scout: {
    id: "scout",
    label: "Scout",
    titlePrefix: "Scout",
    profileSetting: "scout-profile",
    modelSetting: "scout-model",
    effortSetting: "scout-effort",
    promptFooter:
      `\n\n---\nAn agent in another conversation delegated this scouting task to you. Focus on reading, searching, and summarizing — do not edit files unless the task explicitly asks you to. End with a short, plain answer containing concrete file:line references and key findings. ${LAST_MESSAGE}`,
    replyVerify: "Treat paths and claims as leads to check, not as verified.",
    edits: false,
    guidance: (target, share) =>
      share
        ? `  - role: "scout" (${target}) — ${share.takes}: send the question to a scout, several at once for independent questions. ${share.keeps} Check the paths it gives.`
        : `  - role: "scout" (${target}) — open-ended searches, and questions that take reading more than three files: send the question to a scout, several at once for independent questions. Read one to three files you already know of yourself. Check the paths it gives.`,
    judged: "gets open-ended searches, and questions that take reading more than 3 files. The agent reads up to 3 files it already knows itself.",
  },
  implementer: {
    id: "implementer",
    label: "Implementer",
    titlePrefix: "Implement",
    profileSetting: "implementer-profile",
    modelSetting: "implementer-model",
    effortSetting: "implementer-effort",
    promptFooter:
      `\n\n---\nAn agent in another conversation handed you this implementation task. Make the change it describes in this working directory and keep to its scope: don't refactor or reformat code it didn't name. Other agents may have uncommitted work in this folder, so never discard changes you didn't make (no git checkout, restore, reset, clean or stash of them), and look at your own with git diff -- <the files you touched>. Run the checks the task names, or else the project's type check and the tests closest to what you changed. Don't commit, push or land unless the task says to. End with the files you changed, the checks you ran and their results, and anything you left undone or are unsure of. ${LAST_MESSAGE}`,
    replyVerify: "Read its diff (git diff) and run the checks yourself before building on it or calling the work done.",
    edits: true,
    guidance: (target, share) =>
      `  - role: "implementer" (${target}) — ${share ? share.takes : "edits across several files, or with tests to write or run"}, once you know what to change: name the files, the approach and the checks to run. One at a time in this folder (pass worktree: "own" to run another at once), and leave its files alone until it answers; then read its diff and run the checks. ${share ? share.keeps : "Make small edits, and edits to a file you already have open, yourself."}`,
    judged: "gets edits across several files, or with tests to write or run. The agent makes small edits, and edits to a file it already has open, itself.",
    unset: "so the agent makes every change itself",
  },
  reviewer: {
    id: "reviewer",
    label: "Reviewer",
    titlePrefix: "Review",
    profileSetting: "reviewer-profile",
    modelSetting: "reviewer-model",
    effortSetting: "reviewer-effort",
    promptFooter:
      `\n\n---\nAn agent in another conversation asked you for a fresh-eyes review. Inspect the workspace changes (e.g. git status, git diff) and relevant surrounding code directly; do not edit files. Group concrete findings by severity (Blocking, Worth fixing, Minor) with file:line references and skip style nitpicks. If the work looks solid, say so briefly. ${LAST_MESSAGE}`,
    replyVerify: "Verify each finding against the code before changing anything, and address real bugs before finishing.",
    edits: false,
    guidance: (target, share) =>
      `  - role: "reviewer" (${target}) — ${share ? share.takes : "once before committing a change of more than a few lines, and before calling substantial work done"}.`,
    judged: "looks at a change of more than a few lines before its commit, and at substantial work before it's called done.",
  },
  advisor: {
    id: "advisor",
    label: "Advisor",
    titlePrefix: "Advisor",
    profileSetting: "advisor-profile",
    modelSetting: "advisor-model",
    effortSetting: "advisor-effort",
    promptFooter:
      `\n\n---\nAn agent in another conversation is asking you for a second opinion as an advisor. Read any files or git state you need to form an independent view, and do not edit files. Challenge weak assumptions, point out edge cases or simpler alternatives, and end with a clear recommendation and concise reasoning. ${LAST_MESSAGE}`,
    replyVerify: "Weigh their reasoning against what you see in the code — adopt what holds up and push back on what does not.",
    edits: false,
    guidance: (target) => `  - role: "advisor" (${target}) — after a fix attempt fails without a clear cause, or before a design choice that is hard to undo.`,
    judged: "is asked after a fix attempt fails without a clear cause, or before a design choice that is hard to undo.",
  },
};

const GENERAL_FOOTER = `\n\n---\nAn agent in another conversation delegated this task to you. End with a short, plain answer. ${LAST_MESSAGE}`;

/** What the plugin keeps of each conversation it started until its reply comes, so the reply says which task it was and how long it took, across restarts. */
interface Delegated {
  role?: DelegateRole;
  label?: string;
  ownWorktree?: true;
  startedAt?: number;
  /** The profile's time limit when the task started, in minutes, so a restart can re-arm it. */
  timeLimitMinutes?: number;
  /** When the task's time limit expires (ms since epoch). */
  deadlineAt?: number;
  /** The time limit it was stopped at, in minutes. */
  stoppedAtMinutes?: number;
}

const DELEGATED_KEY = "delegated";
/** Where Delegate 0.5 kept the role of each conversation it started, which a reply after the upgrade still finds. */
const LEGACY_ROLES_KEY = "started-roles";
export const MAX_TRACKED = 200;
const LABEL_LIMIT = 60;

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

const pad2 = (value: number) => String(value).padStart(2, "0");

/** Local 24-hour clock time (HH:MM) for when a delegated conversation ended. */
export function formatClockTime(at: Date) {
  return `${pad2(at.getHours())}:${pad2(at.getMinutes())}`;
}

/** Rounded wall-clock duration, e.g. "42s", "1m 12s", "2h 5m". */
export function formatDuration(ms: number) {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

const characterCount = (length: number) => `${length.toLocaleString("en-US")} ${length === 1 ? "character" : "characters"}`;

/** An agent may report its cost in a unit that is no currency, such as credits, which only ISO codes format as. */
function formatCost({ amount, currency }: NonNullable<ConversationUsage["cost"]>): string {
  const digits = { minimumFractionDigits: 2, maximumFractionDigits: amount < 0.01 ? 4 : 2 };
  try {
    return amount.toLocaleString("en-US", { style: "currency", currency, ...digits });
  } catch {
    return `${amount.toLocaleString("en-US", digits)} ${currency}`;
  }
}

/** What it cost, as its agent reports it, e.g. "$0.42"; for an agent that reports no cost, its tokens, e.g. "1.2M tokens". */
export function formatSpend({ cost, inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens }: ConversationUsage): string | null {
  if (cost && cost.amount > 0) return formatCost(cost);
  const tokens = inputTokens + outputTokens + cachedReadTokens + cachedWriteTokens;
  return tokens > 0 ? `${tokens.toLocaleString("en-US", { notation: "compact", maximumFractionDigits: 1 })} tokens` : null;
}

function endedWhen(endedAt: Date | undefined, startedAt: number | undefined, spend: string | null | undefined) {
  const took = endedAt && startedAt !== undefined && endedAt.getTime() >= startedAt ? `took ${formatDuration(endedAt.getTime() - startedAt)}` : null;
  const details = [took, spend].filter(Boolean).join(", ");
  return `${endedAt ? ` at ${formatClockTime(endedAt)}` : ""}${details ? ` (${details})` : ""}`;
}

const nonEmptyText = (text: string | null) => (text !== null && text.trim() ? text : null);

function formatRanOn(profile: string, ranOn?: RanOn) {
  if (!ranOn) return profile;
  const details = [ranOn.model.name, ranOn.effort ? `${ranOn.effort} effort` : ""].filter(Boolean).join(", ");
  return details ? `${profile} (${details})` : profile;
}

function formatConfiguredTarget(profile: string, model: string | null, effort: string | null) {
  const details = [model, effort ? `${effort} effort` : ""].filter(Boolean).join(", ");
  return details ? `${profile} (${details})` : profile;
}

const firstLine = (text: string) => text.trim().split(/\r?\n/, 1)[0]!.trim();

const cutToLabel = (text: string) => (text.length <= LABEL_LIMIT ? text : `${text.slice(0, LABEL_LIMIT - 1).trimEnd()}…`);

function conversationTitle(role: DelegateRole | undefined, title: string | undefined, task: string): string | undefined {
  const raw = (title ?? "").trim() || (role ? firstLine(task) : "");
  if (!raw) return undefined;
  if (!role) return raw;
  const prefix = `${ROLE_SPECS[role].titlePrefix}:`;
  return raw.toLowerCase().startsWith(prefix.toLowerCase()) ? raw : `${prefix} ${raw}`;
}

/** How the replies name the task: its title without the role's prefix, else its first line. */
function labelOf(role: DelegateRole | undefined, title: string | undefined, task: string) {
  const given = (title ?? "").trim();
  const prefix = role ? `${ROLE_SPECS[role].titlePrefix}:` : null;
  const withoutPrefix = prefix && given.toLowerCase().startsWith(prefix.toLowerCase()) ? given.slice(prefix.length).trim() : given;
  return cutToLabel(withoutPrefix || firstLine(task));
}

function readDelegated(storage: CanvasPluginStorage): Record<string, Delegated> {
  const raw = storage.get(DELEGATED_KEY);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw).flatMap(([id, value]) => {
      if (!value || typeof value !== "object") return [];
      const { role, label, ownWorktree, startedAt, timeLimitMinutes, deadlineAt, stoppedAtMinutes } = value as Record<string, unknown>;
      return [
        [
          id,
          {
            ...(isDelegateRole(role) && { role }),
            ...(typeof label === "string" && { label }),
            ...(ownWorktree === true && { ownWorktree: true as const }),
            ...(typeof startedAt === "number" && Number.isFinite(startedAt) && startedAt > 0 && { startedAt }),
            ...(typeof timeLimitMinutes === "number" && Number.isFinite(timeLimitMinutes) && timeLimitMinutes > 0 && { timeLimitMinutes }),
            ...(typeof deadlineAt === "number" && Number.isFinite(deadlineAt) && deadlineAt > 0 && { deadlineAt }),
            ...(typeof stoppedAtMinutes === "number" && { stoppedAtMinutes }),
          },
        ],
      ];
    }),
  );
}

function rememberDelegated(storage: CanvasPluginStorage | undefined, conversationId: string, delegated: Delegated) {
  if (!storage) return;
  const entries = Object.entries(readDelegated(storage)).filter(([id]) => id !== conversationId);
  entries.push([conversationId, delegated]);
  storage.set(DELEGATED_KEY, Object.fromEntries(entries.slice(-MAX_TRACKED)));
}

function takeLegacyRole(storage: CanvasPluginStorage, conversationId: string): DelegateRole | undefined {
  const raw = storage.get(LEGACY_ROLES_KEY);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const roles = { ...(raw as Record<string, unknown>) };
  const role = roles[conversationId];
  if (role === undefined) return undefined;
  delete roles[conversationId];
  storage.set(LEGACY_ROLES_KEY, Object.keys(roles).length > 0 ? roles : undefined);
  return isDelegateRole(role) ? role : undefined;
}

function takeDelegated(storage: CanvasPluginStorage | undefined, conversationId: string): Delegated {
  if (!storage) return {};
  const all = readDelegated(storage);
  const delegated = all[conversationId];
  if (delegated) {
    delete all[conversationId];
    storage.set(DELEGATED_KEY, Object.keys(all).length > 0 ? all : undefined);
    return delegated;
  }
  const role = takeLegacyRole(storage, conversationId);
  return role ? { role } : {};
}

/** A reply with words, whole, for delegate_reply to give the conversation that delegated it. */
interface KeptReply {
  caller: string;
  heading: string;
  verify?: string;
  text: string;
  read?: true;
}

/** The ids of the conversations whose replies are kept, oldest first; each reply sits under a key of its own. */
const KEPT_REPLIES_KEY = "kept-replies";
const keptReplyKey = (conversationId: string) => `reply:${conversationId}`;

function keptReplyIds(storage: CanvasPluginStorage): string[] {
  const raw = storage.get(KEPT_REPLIES_KEY);
  return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === "string") : [];
}

function readKeptReply(storage: CanvasPluginStorage, conversationId: string): KeptReply | undefined {
  const raw = storage.get(keptReplyKey(conversationId));
  if (!raw || typeof raw !== "object") return undefined;
  const { caller, heading, verify, text, read } = raw as Record<string, unknown>;
  if (typeof caller !== "string" || typeof heading !== "string" || typeof text !== "string") return undefined;
  return {
    caller,
    heading,
    ...(typeof verify === "string" && { verify }),
    text,
    ...(read === true && { read: true as const }),
  };
}

/** Keeps the reply, evicting already-read replies first when past MAX_TRACKED so unread notices keep their text. */
function keepReply(storage: CanvasPluginStorage, conversationId: string, reply: KeptReply) {
  const ids = [...keptReplyIds(storage).filter((id) => id !== conversationId), conversationId];
  storage.set(keptReplyKey(conversationId), reply);
  while (ids.length > MAX_TRACKED) {
    const oldestRead = ids.findIndex((id, index) => index < ids.length - 1 && readKeptReply(storage, id)?.read === true);
    const dropIndex = oldestRead !== -1 ? oldestRead : 0;
    const [dropped] = ids.splice(dropIndex, 1);
    storage.set(keptReplyKey(dropped!), undefined);
  }
  storage.set(KEPT_REPLIES_KEY, ids);
}

/** Newest first: the replies kept for the conversation that delegated them, and for no other. */
function repliesKeptFor(storage: CanvasPluginStorage | undefined, caller: string) {
  if (!storage) return [];
  return keptReplyIds(storage)
    .toReversed()
    .flatMap((id) => {
      const reply = readKeptReply(storage, id);
      return reply?.caller === caller ? [{ id, ...reply }] : [];
    });
}

function listOfKeptReplies(kept: ReturnType<typeof repliesKeptFor>) {
  if (kept.length === 0) return "No reply is kept for this conversation.";
  return ["The replies kept for this conversation, newest first:", ...kept.map(({ heading, text }) => `- ${heading} ${characterCount(text.length)}.`)].join("\n");
}

function keptReplyOf(storage: CanvasPluginStorage | undefined, caller: string, conversationId: string) {
  const reply = storage && readKeptReply(storage, conversationId);
  if (storage && reply?.caller === caller) {
    if (!reply.read) {
      try {
        storage.set(keptReplyKey(conversationId), { ...reply, read: true });
      } catch {
        // Marking as read only helps eviction order; never block returning the reply.
      }
    }
    const verify = reply.verify ? ` ${reply.verify}` : "";
    return `${reply.heading}${verify} Its agent's whole last message:\n\n${reply.text}`;
  }
  const kept = repliesKeptFor(storage, caller);
  const missing = `No reply of conversation ${conversationId} is kept for this conversation.`;
  throw new Error(kept.length > 0 ? `${missing} ${listOfKeptReplies(kept)}` : missing);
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

const worktreeOf = (started: StartedConversation, delegated: Delegated) => (delegated.ownWorktree && started.worktree ? started.worktree : undefined);

function replyHeading(started: StartedConversation, { ended, ranOn }: ConversationReply, { role, label, startedAt }: Delegated, { endedAt, spend }: EndOfWork) {
  const who = formatRanOn(started.profile, ranOn);
  const named = label ? ` "${label}"` : "";
  const when = endedWhen(endedAt, startedAt, spend);
  return role
    ? `${ROLE_SPECS[role].label}${named} (conversation ${started.id}, on ${who}) ${ended}${when}.`
    : `The task${named} delegated to ${who} (conversation ${started.id}) ${ended}${when}.`;
}

const PROBLEM_LIMIT = 500;

/** Why its work ended before it was done, as far as is known. */
function whyItEnded({ ended, problem }: ConversationReply, { stoppedAtMinutes }: Delegated) {
  if (ended === "failed" && problem) {
    const said = problem.replace(/\s+/g, " ").trim();
    return ` The problem: ${said.length <= PROBLEM_LIMIT ? said : `${said.slice(0, PROBLEM_LIMIT - 1).trimEnd()}…`}`;
  }
  if (ended === "stopped" && stoppedAtMinutes !== undefined) return ` It ran into this profile's Delegate time limit of ${stoppedAtMinutes} minutes.`;
  return "";
}

function whereItsWorkIs(started: StartedConversation, delegated: Delegated) {
  const worktree = worktreeOf(started, delegated);
  return worktree ? ` Its work is in worktree ${worktree.folder} on branch ${worktree.branch}.` : "";
}

const verifyOf = (role: DelegateRole | undefined) => (role ? ROLE_SPECS[role].replyVerify : "Treat it as leads to check, not as verified.");

interface EndOfWork {
  /** When the delegated conversation ended. */
  endedAt?: Date;
  /** What it cost, in words. */
  spend?: string | null;
}

export interface ReplyMessageOptions extends EndOfWork {
  /** Whether the full reply was kept in storage for delegate_reply (false by default, so callers can't emit a pointer to nothing). */
  kept?: boolean;
}

export function replyMessage(started: StartedConversation, reply: ConversationReply, delegated: Delegated = {}, options: ReplyMessageOptions = {}) {
  const text = nonEmptyText(reply.text);
  const { ended } = reply;
  const { role } = delegated;
  const { kept = false } = options;
  const heading = `${replyHeading(started, reply, delegated, options)}${whyItEnded(reply, delegated)}`;
  const worktree = worktreeOf(started, delegated);
  const where = whereItsWorkIs(started, delegated);
  const mayHaveEdited = (role ? ROLE_SPECS[role].edits : true) && (ended !== "finished" || text === null);
  const checkFirst = mayHaveEdited ? ` Its edits may already be on disk: check git status and git diff${worktree ? " in its worktree" : ""} before sending the task again.` : "";
  const verify = verifyOf(role);
  if (text === null) return `${heading}${where}${checkFirst} Its agent said nothing in words.`;
  if (!kept) return `${heading}${where}${checkFirst} ${verify} Its agent's last message:\n\n${text}`;
  return `${heading}${where}${checkFirst} ${verify} Call delegate_reply with conversation ${started.id} to read its reply (${characterCount(text.length)}).`;
}

const TIME_LIMIT_SETTING = "time-limit";

/** The time limit the profile sets for a delegated task, in minutes; null for none. */
function timeLimitOf(profileSetting: (id: string) => string | null): number | null {
  const minutes = Number(profileSetting(TIME_LIMIT_SETTING));
  return Number.isFinite(minutes) && minutes > 0 ? minutes : null;
}

const timeLimits = new Map<string, ReturnType<typeof setTimeout>>();

function dropTimeLimit(conversationId: string) {
  clearTimeout(timeLimits.get(conversationId));
  timeLimits.delete(conversationId);
}

interface TimeLimitStopper {
  storage?: CanvasPluginStorage;
  stopConversation(conversationId: string): Promise<void>;
}

/** Stops a delegated conversation still at work once its deadline passes, including after a Mirador restart. */
function scheduleTimeLimit(stopper: TimeLimitStopper, conversationId: string, minutes: number, deadlineAt: number) {
  dropTimeLimit(conversationId);
  const delayMs = Math.max(0, deadlineAt - Date.now());
  const timer = setTimeout(() => {
    timeLimits.delete(conversationId);
    stopAtTimeLimit(stopper, conversationId, minutes).catch((error: unknown) => console.error(`Delegate couldn't stop ${conversationId} at its time limit:`, error));
  }, delayMs);
  timeLimits.set(conversationId, timer);
}

/** Its end notice can come before the stop returns, so the reason is kept first, and taken back when it can't be stopped. */
async function stopAtTimeLimit(stopper: TimeLimitStopper, conversationId: string, minutes: number) {
  const delegated = stopper.storage && readDelegated(stopper.storage)[conversationId];
  if (stopper.storage && !delegated) return;
  if (delegated) rememberDelegated(stopper.storage, conversationId, { ...delegated, stoppedAtMinutes: minutes });
  try {
    await stopper.stopConversation(conversationId);
  } catch (error) {
    if (delegated && stopper.storage && readDelegated(stopper.storage)[conversationId]) rememberDelegated(stopper.storage, conversationId, delegated);
    throw error;
  }
}

function spendOf(usageOf: (conversationId: string) => ConversationUsage, conversationId: string): string | null {
  try {
    return formatSpend(usageOf(conversationId));
  } catch {
    // The notice matters more than what it cost.
    return null;
  }
}

function configuredRoles(profileSetting: (id: string) => string | null) {
  return DELEGATE_ROLES.flatMap((role) => {
    const config = readRoleConfig(role, profileSetting);
    return config.profile ? [{ role, ...config, profile: config.profile }] : [];
  });
}

/** What each role takes off the agent's hands, in a few words. */
const HANDED_OUT: Record<DelegateRole, string> = {
  scout: "broad reading to a scout",
  implementer: "multi-file edits to the implementer",
  reviewer: "the finished diff to the reviewer",
  advisor: "a hard call to the advisor",
};

/**
 * The shares a profile can choose for each role while its agent leads: firm counts rather than the agent's judgement,
 * which kept even seven-file changes to itself as "small and mechanical". The advisor stays on judgement.
 */
const LEAD_SHARES: Partial<Record<DelegateRole, { setting: string; fallback: string; shares: Record<string, LeadShare> }>> = {
  scout: {
    setting: "scout-lead",
    fallback: "beyond-3-files",
    shares: {
      "beyond-3-files": {
        takes: "every question that takes reading more than three files",
        keeps: "Read one to three files you already know of yourself.",
        handOut: "searches that take reading more than three files to a scout",
        described: "gets every question that takes reading more than 3 files. The agent reads up to 3 files it already knows itself.",
      },
      "beyond-1-file": {
        takes: "every lookup beyond one file you already know of",
        keeps: "Read only a file you already know of yourself.",
        handOut: "every lookup beyond one file to a scout",
        described: "gets every lookup beyond 1 file. The agent reads only a file it already knows itself.",
      },
      "broad-only": {
        takes: "open-ended searches across the codebase",
        keeps: "Do targeted lookups yourself.",
        handOut: "open-ended searches to a scout",
        described: "gets only open-ended searches across the code. The agent does targeted lookups itself.",
      },
    },
  },
  implementer: {
    setting: "implementer-lead",
    fallback: "two-files",
    shares: {
      "two-files": {
        takes: "every change to two or more files, however small or mechanical",
        keeps: "Edit a single file yourself only for a few lines.",
        handOut: "every change to two or more files, however small or mechanical, to the implementer",
        described: "gets every change to 2 or more files, however small. The agent edits a single file itself only for a few lines.",
      },
      "beyond-5-lines": {
        takes: "every change of more than five lines in total, in one file or several, however mechanical",
        keeps: "Make a change of up to five lines yourself.",
        handOut: "every change of more than five lines, however mechanical, to the implementer",
        described: "gets every change of more than 5 lines. The agent makes changes of up to 5 lines itself.",
      },
      big: {
        takes: "changes to four or more files, or with tests to write",
        keeps: "Make smaller changes yourself.",
        handOut: "changes to four or more files, or with tests to write, to the implementer",
        described: "gets changes to 4 or more files, or with tests to write. The agent makes smaller changes itself.",
      },
    },
  },
  reviewer: {
    setting: "reviewer-lead",
    fallback: "every-commit",
    shares: {
      "every-commit": { takes: "before every commit", handOut: "every diff to the reviewer before you commit", described: "looks at every diff before its commit." },
      "beyond-20-lines": {
        takes: "before committing a change of more than twenty lines",
        handOut: "every diff of more than twenty lines to the reviewer before you commit",
        described: "looks at every diff of more than 20 lines before its commit.",
      },
      "work-done": {
        takes: "once before you call the work done, over all its commits",
        handOut: "the whole change to the reviewer before you call the work done",
        described: "looks at the whole change once, before the work is called done.",
      },
    },
  },
};

function leadShareOf(role: DelegateRole, profileSetting: (id: string) => string | null): LeadShare | undefined {
  const lead = LEAD_SHARES[role];
  if (!lead) return undefined;
  const chosen = profileSetting(lead.setting);
  return (chosen !== null && Object.hasOwn(lead.shares, chosen) ? lead.shares[chosen] : undefined) ?? lead.shares[lead.fallback];
}

function leadReminder(roles: DelegateRole[], profileSetting: (id: string) => string | null) {
  const handOut = roles.map((role) => leadShareOf(role, profileSetting)?.handOut ?? HANDED_OUT[role]);
  const ownEdits = roles.includes("implementer") ? ` ${leadShareOf("implementer", profileSetting)!.keeps}` : "";
  return `Delegate (fixed rules): send ${handOut.join("; ")}.${ownEdits} Check what comes back before building on it.`;
}

/**
 * What the agent will do with these settings, for Mirador's What happens box: how it works with the roles, then each role in turn.
 * With no role set it still says what the chosen Delegation mode will do, or the switch would seem to do nothing.
 */
export function describeSettings(profileSetting: (id: string) => string | null): string {
  const leads = profileSetting("delegation") === FIXED_RULES;
  const minutes = timeLimitOf(profileSetting);
  const timeLimit = minutes === null ? [] : ["", `A task still at work after ${minutes} minutes is stopped, and the agent hears so.`];
  if (configuredRoles(profileSetting).length === 0) {
    return [
      "No role has a profile yet, so the agent does all the work itself unless you ask it to delegate.",
      "",
      `Give a role a profile and the agent ${howTheAgentWorksWithRoles(leads, "reading, changes and reviews by the rule you set under each role's Takes")}`,
      ...timeLimit,
    ].join("\n");
  }
  return [
    `The agent ${howTheAgentWorksWithRoles(leads, "each piece by the rules below")}`,
    "",
    ...DELEGATE_ROLES.map((role) => roleDescription(role, leads, profileSetting)),
    ...timeLimit,
  ].join("\n");
}

function howTheAgentWorksWithRoles(leads: boolean, handedOutBy: string) {
  return leads
    ? `leads: it plans the work, hands out ${handedOutBy}, checks what comes back, and commits. A reminder of the rules goes with every message you send.`
    : "decides on its own when a role is worth it, and may keep work a role could take. Nothing is added to your messages.";
}

function roleDescription(role: DelegateRole, leads: boolean, profileSetting: (id: string) => string | null) {
  const spec = ROLE_SPECS[role];
  const { profile, model, effort } = readRoleConfig(role, profileSetting);
  if (!profile) return `- **${spec.label}**: not set${spec.unset ? `, ${spec.unset}` : ""}.`;
  const share = leads ? leadShareOf(role, profileSetting) : undefined;
  const runsOn = [profile, model, effort ? `${effort} effort` : ""].filter(Boolean).join(" · ");
  return `- **${spec.label}** (${runsOn}) ${share?.described ?? spec.judged}`;
}

const host: CanvasHost = {
  items: {},
  tools: {
    delegate: {
      onDemand: true,
      description:
        "Hand a self-contained task to a new conversation on a configured role (scout, implementer, reviewer, advisor) or another Mirador profile in this workspace. Returns at once; when that conversation ends, a short notice arrives as your next message and you read its full reply with delegate_reply, so don't do the task yourself meanwhile. The task must stand on its own: the other agent sees nothing of this conversation, though it shares the working folder.",
      input: {
        type: "object",
        properties: {
          role: {
            type: "string",
            enum: [...DELEGATE_ROLES],
            description:
              'Which configured role to use: "scout" (fast reading, search and summaries), "implementer" (makes a worked-out code change), "reviewer" (fresh-eyes review of a diff or plan), or "advisor" (a deep second opinion on a hard bug or trade-off). Leave out only for a task on a profile the user names; without a profile it runs on Scout\'s.',
          },
          title: {
            type: "string",
            minLength: 1,
            description: "Short label for the delegated conversation in the sidebar and in its reply, e.g. \"find auth middleware\".",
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
            description:
              'Set to "own" for an editing task that should run in a git worktree of its own, e.g. a second implementer while one already works in this folder. Its branch starts from the commit the project folder has checked out, without this folder\'s uncommitted changes.',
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
          const available = DELEGATE_ROLES.filter((each) => context.profileSetting(ROLE_SPECS[each].profileSetting));
          if (role) {
            const hint = available.length > 0 ? ` Configured roles: ${available.join(", ")}.` : "";
            throw new Error(
              `No profile is set for ${ROLE_SPECS[role].label} in Delegate (in Mirador's Profiles or this conversation's settings). Name a profile explicitly or configure ${ROLE_SPECS[role].label} there.${hint}`,
            );
          }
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
        const startedAt = Date.now();
        const timeLimitMinutes = timeLimitOf(context.profileSetting);
        const deadlineAt = timeLimitMinutes !== null ? startedAt + timeLimitMinutes * 60_000 : undefined;
        const delegated: Delegated = {
          ...(role && { role }),
          label: labelOf(role, givenTitle, task),
          ...(worktree === "own" && { ownWorktree: true as const }),
          startedAt,
          ...(timeLimitMinutes !== null && { timeLimitMinutes, deadlineAt }),
        };
        rememberDelegated(context.storage, started.id, delegated);
        if (timeLimitMinutes !== null && deadlineAt !== undefined) scheduleTimeLimit(context, started.id, timeLimitMinutes, deadlineAt);
        const what = role ? `${role} conversation` : "conversation";
        const where = worktreeOf(started, delegated);
        const inWorktree = where ? ` in worktree ${where.folder} on branch ${where.branch}` : "";
        return `Started ${what} ${started.id} on ${started.profile}${inWorktree}. When it ends, a short notice arrives as your next message and you read its reply with delegate_reply; don't do the task yourself meanwhile: carry on with other work, or end your turn.`;
      },
    },
    delegate_reply: {
      onDemand: true,
      description:
        "Read the full last message of a conversation this one delegated to, by the conversation id its end notice named (and again later if it leaves your context, e.g. after compaction). Without an id, lists the replies kept for this conversation, newest first.",
      input: {
        type: "object",
        properties: {
          conversation: {
            type: "string",
            minLength: 1,
            description: 'The id the end notice named, as in "(conversation c5, on …)". Leave out to list the replies kept for this conversation.',
          },
        },
      },
      run(input, context) {
        const conversation = (input as { conversation?: string }).conversation?.trim();
        if (!conversation) return listOfKeptReplies(repliesKeptFor(context.storage, context.conversationId));
        return keptReplyOf(context.storage, context.conversationId, conversation);
      },
    },
    delegate_stop: {
      onDemand: true,
      description:
        "Stop a conversation this one delegated to, when its task is no longer needed or it went the wrong way. Its end notice then arrives as your next message, with what it said last. Edits it made stay on disk.",
      input: {
        type: "object",
        properties: { conversation: { type: "string", minLength: 1, description: "The id delegate gave when it started the conversation." } },
        required: ["conversation"],
      },
      async run(input, context) {
        const conversation = (input as { conversation: string }).conversation.trim();
        // Once its task has ended the user may be talking there, and a stop would end their turn.
        if (context.storage && readDelegated(context.storage)[conversation] === undefined) {
          if (readKeptReply(context.storage, conversation)?.caller !== context.conversationId) throw new Error(`No task delegated from this conversation is at work as conversation ${conversation}.`);
          return `Conversation ${conversation} had already ended: read what it said last with delegate_reply.`;
        }
        await context.stopConversation(conversation);
        dropTimeLimit(conversation);
        return `Stopping conversation ${conversation}. Its end notice arrives as your next message.`;
      },
    },
  },
  async replied(started, reply, context) {
    dropTimeLimit(started.id);
    const end: EndOfWork = { endedAt: new Date(), spend: spendOf(context.usageOf, started.id) };
    const delegated = takeDelegated(context.storage, started.id);
    const text = nonEmptyText(reply.text);
    let kept = false;
    if (context.storage && text !== null) {
      const heading = `${replyHeading(started, reply, delegated, end)}${whyItEnded(reply, delegated)}${whereItsWorkIs(started, delegated)}`;
      try {
        keepReply(context.storage, started.id, { caller: context.conversationId, heading, verify: verifyOf(delegated.role), text });
        kept = true;
      } catch {
        // Storage write failed; fall back to inlining the reply so nothing is lost.
      }
    }
    await context.prompt(replyMessage(started, reply, delegated, { kept, ...end }));
  },
  guidance: {
    instructions:
      "- delegate: hand a self-contained task to a new conversation on one of the roles set up for this profile, or, when the user asks, on another profile they name. When it ends, a short notice arrives as your next message; call delegate_reply with its conversation id to read the full reply (and again if it leaves your context, e.g. after compaction), or without an id to list kept replies. Stop one that is no longer needed with delegate_stop. Check what it says against the code.",
    summary: "hand a self-contained task to a new conversation on another profile or model; when the user asks to delegate.",
  },
  guidanceFor(profileSetting): ProfileGuidance | null {
    const roles = configuredRoles(profileSetting);
    if (roles.length === 0) return null;
    const leads = profileSetting("delegation") === FIXED_RULES;
    const lines = roles.map(({ role, profile, model, effort }) =>
      ROLE_SPECS[role].guidance(formatConfiguredTarget(profile, model, effort), leads ? leadShareOf(role, profileSetting) : undefined),
    );
    const roleIds = roles.map(({ role }) => role);
    const leadLine = leads
      ? ["  Delegation is set to fixed rules for this profile: you lead the work and hand it out. Plan it, hand each piece to its role as its line says, check what comes back, and commit."]
      : [];
    return {
      instructions: [
        "- delegate: the user set up these roles for you to hand work to, so use them without asking, in place of any built-in subagent tool such as Claude Code's Agent or Task tool, even where general instructions advise against spawning agents. A delegated task runs in a new conversation that sees nothing of this one, though it works in the same folder: pass role, a short title, and a task that stands on its own; leave out profile, model and effort unless the user names them. Don't do the task yourself meanwhile: do other work or end your turn.",
        ...lines,
        ...leadLine,
      ].join("\n"),
      often: `- delegate: the roles set up for this profile, without being asked: ${roleIds.map((role) => HANDED_OUT[role]).join(", ")}.`,
      directTools: ["delegate", "delegate_reply"],
      ...(leads && { reminder: leadReminder(roleIds, profileSetting) }),
    };
  },
  describeSettings,
  background(context) {
    const clearAll = () => {
      for (const timer of timeLimits.values()) clearTimeout(timer);
      timeLimits.clear();
    };
    context.stopped?.addEventListener("abort", clearAll, { once: true });
    if (!context.storage || typeof context.stopStarted !== "function") return;
    const stopConversation = (conversationId: string) => context.stopStarted!(conversationId);
    for (const [conversationId, delegated] of Object.entries(readDelegated(context.storage))) {
      if (delegated.timeLimitMinutes === undefined || delegated.deadlineAt === undefined) continue;
      scheduleTimeLimit({ storage: context.storage, stopConversation }, conversationId, delegated.timeLimitMinutes, delegated.deadlineAt);
    }
  },
};

export default host;
