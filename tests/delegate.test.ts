import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import host, { DELEGATE_ROLES, describeSettings, formatClockTime, formatDuration, formatSpend, MAX_TRACKED, replyMessage, type DelegateRole } from "../host.ts";
import type { CanvasActionContext, CanvasPluginStorage, CanvasToolContext, ConversationUsage, StartedConversation } from "../mirador/api.ts";

const delegate = host.tools.delegate!;

function memoryStorage(): CanvasPluginStorage {
  const data = new Map<string, unknown>();
  return {
    get: (key) => data.get(key),
    set: (key, value) => {
      if (value === undefined) data.delete(key);
      else data.set(key, structuredClone(value));
    },
  };
}

const settingsOf =
  (settings: Record<string, string>) =>
  (id: string): string | null =>
    settings[id] ?? null;

test("the delegate tool loads on demand, and the guidance every profile gets stays neutral about roles", () => {
  expect(delegate.onDemand).toBe(true);
  expect(host.guidance?.instructions).toStartWith("- delegate: ");
  expect(host.guidance?.instructions).toContain("roles set up for this profile");
  expect(host.guidance?.often).toBeUndefined();
  expect(host.guidance?.summary).toContain("when the user asks to delegate");
  for (const role of ["scout", "implementer", "reviewer", "advisor"]) expect(host.guidance?.summary).not.toContain(role);
});

const NO_USAGE: ConversationUsage = { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, cost: null, turns: 0 };

/** Conversation `conversationId`'s context, starting conversations c2, c3… on the profile as Mirador names it. */
function contexts(settings: Record<string, string | null> = {}, storage = memoryStorage(), callerWorktree?: { folder: string; branch: string }) {
  const started: { profile: string; prompt: string; title?: string; model?: string; effort?: string; worktree?: "own" | { from: string } }[] = [];
  const prompts: { conversationId: string; text: string; afterTurn?: boolean }[] = [];
  const stopped: string[] = [];
  const cannotStop = new Set<string>();
  const usage = new Map<string, ConversationUsage>();
  const contextOf = (conversationId: string) =>
    ({
      conversationId,
      storage,
      profileSetting: (id: string) => settings[id] ?? null,
      usageOf: (id: string) => usage.get(id) ?? NO_USAGE,
      stopConversation: async (id: string) => {
        if (cannotStop.has(id)) throw new Error("Whoever approves in the room said no.");
        stopped.push(id);
      },
      prompt: async (text: string, options?: { afterTurn?: boolean }) => void prompts.push({ conversationId, text, ...options }),
      startConversation: async (start: (typeof started)[number]): Promise<StartedConversation> => {
        if (start.profile === "nope") throw new Error("There is no profile named nope; the profiles are Pi Radiance.");
        started.push(start);
        const id = `c${started.length + 1}`;
        const profile = start.profile.trim().toLowerCase() === "pi radiance" ? "Pi Radiance" : start.profile.trim();
        const worktree = start.worktree === "own" ? { folder: `/worktrees/${id}`, branch: `mirador/${id}` } : callerWorktree;
        return { id, profile, ...(worktree && { worktree }) };
      },
    }) as unknown as CanvasToolContext & CanvasActionContext;
  return { contextOf, started, prompts, storage, stopped, cannotStop, usage };
}

const AT_END_WITH_DURATION = /at \d\d:\d\d \(took \d+s\)/;
const AT_END = /at \d\d:\d\d/;

test("ad-hoc delegation starts a conversation on the named profile, posts a short end notice, and keeps the full reply for delegate_reply", async () => {
  const { contextOf, started, prompts, storage } = contexts();
  const answer = await delegate.run({ profile: "pi radiance", task: "Summarise build.log\nKeep it short." }, contextOf("c1"));

  expect(answer).toBe(
    "Started conversation c2 on Pi Radiance. When it ends, a short notice arrives as your next message and you read its reply with delegate_reply; don't do the task yourself meanwhile: carry on with other work, or end your turn.",
  );
  expect(started).toHaveLength(1);
  expect(started[0]!.prompt).toStartWith("Summarise build.log\nKeep it short.\n\n---\n");
  expect(started[0]!.prompt).toContain("End with a short, plain answer");
  expect(started[0]!.title).toBeUndefined();
  expect(prompts).toEqual([]);

  await host.replied!({ id: "c2", profile: "Pi Radiance" }, { text: "Two tests fail on a timeout.", ended: "finished" }, contextOf("c1"));
  expect(prompts).toHaveLength(1);
  expect(prompts[0]!.conversationId).toBe("c1");
  expect(prompts[0]!.text).toMatch(
    /^The task "Summarise build\.log" delegated to Pi Radiance \(conversation c2\) finished at \d\d:\d\d \(took \d+s\)\. Treat it as leads to check, not as verified\. Call delegate_reply with conversation c2 to read its reply \(28 characters\)\.$/,
  );
  expect(prompts[0]!.text).not.toContain("Two tests fail on a timeout.");
  expect(storage.get("delegated")).toBeUndefined();
});

test("a profile that isn't there reaches the agent as Mirador's error", async () => {
  const { contextOf, started, storage } = contexts();
  await expect(delegate.run({ profile: "nope", task: "Anything" }, contextOf("c1"))).rejects.toThrow("the profiles are Pi Radiance");
  expect(started).toEqual([]);
  expect(storage.get("delegated")).toBeUndefined();
});

test("each role resolves its own profile, model, effort, title prefix and prompt framing, and its reply names the task across a restart", async () => {
  const storage = memoryStorage();
  const roleSettings = {
    "scout-profile": "Local DeepSeek",
    "scout-model": "deepseek-v3",
    "implementer-profile": "Claude Local",
    "implementer-model": "sonnet",
    "implementer-effort": "high",
    "reviewer-profile": "Claude Personal",
    "reviewer-model": "opus",
    "reviewer-effort": "high",
    "advisor-profile": "Codex",
    "advisor-model": "gpt-5.4",
    "advisor-effort": "xhigh",
  };
  const { contextOf, started, prompts } = contexts(roleSettings, storage);

  const scoutOut = await delegate.run({ role: "scout", title: "find auth middleware", task: "Locate every auth middleware." }, contextOf("c1"));
  expect(scoutOut).toStartWith("Started scout conversation c2 on Local DeepSeek.");
  expect(started[0]).toMatchObject({ profile: "Local DeepSeek", model: "deepseek-v3", title: "Scout: find auth middleware" });
  expect(started[0]).not.toHaveProperty("effort");
  expect(started[0]!.prompt).toContain("scouting task");
  expect(started[0]!.prompt).toContain("file:line");

  const implementerOut = await delegate.run({ role: "implementer", title: "null check in auth", task: "Add a null check at host/auth.ts:44." }, contextOf("c1"));
  expect(implementerOut).toStartWith("Started implementer conversation c3 on Claude Local.");
  expect(started[1]).toMatchObject({ profile: "Claude Local", model: "sonnet", effort: "high", title: "Implement: null check in auth" });
  expect(started[1]).not.toHaveProperty("worktree");
  expect(started[1]!.prompt).toContain("implementation task");
  expect(started[1]!.prompt).toContain("never discard changes you didn't make");
  expect(started[1]!.prompt).toContain("Don't commit, push or land unless the task says to.");

  const reviewerOut = await delegate.run({ role: "reviewer", title: "Review: auth refactor", task: "Review uncommitted changes." }, contextOf("c1"));
  expect(reviewerOut).toStartWith("Started reviewer conversation c4 on Claude Personal.");
  expect(started[2]).toMatchObject({ profile: "Claude Personal", model: "opus", effort: "high", title: "Review: auth refactor" });
  expect(started[2]!.prompt).toContain("fresh-eyes review");
  expect(started[2]!.prompt).toContain("git diff");

  const advisorOut = await delegate.run({ role: "advisor", task: "Compare lock strategies\nDetails here..." }, contextOf("c1"));
  expect(advisorOut).toStartWith("Started advisor conversation c5 on Codex.");
  expect(started[3]).toMatchObject({ profile: "Codex", model: "gpt-5.4", effort: "xhigh", title: "Advisor: Compare lock strategies" });
  expect(started[3]!.prompt).toContain("second opinion as an advisor");

  const restarted = contexts(roleSettings, storage);
  await host.replied!(
    { id: "c2", profile: "Local DeepSeek" },
    { text: "Found auth in host/auth.ts:12.", ended: "finished", ranOn: { model: { id: "deepseek-v3", name: "DeepSeek V3" }, effort: null } },
    restarted.contextOf("c1"),
  );
  await host.replied!(
    { id: "c3", profile: "Claude Local" },
    { text: "Changed host/auth.ts; bun test passes.", ended: "finished", ranOn: { model: { id: "sonnet", name: "Sonnet 5.5" }, effort: "high" } },
    restarted.contextOf("c1"),
  );
  await host.replied!(
    { id: "c4", profile: "Claude Personal" },
    { text: "Blocking: missing null check at host/auth.ts:44.", ended: "finished", ranOn: { model: { id: "opus", name: "Opus 5.5" }, effort: "high" } },
    restarted.contextOf("c1"),
  );
  await host.replied!(
    { id: "c5", profile: "Codex" },
    { text: "Use a single queue instead of a mutex.", ended: "finished", ranOn: { model: { id: "gpt-5.4", name: "GPT-5.4" }, effort: "xhigh" } },
    restarted.contextOf("c1"),
  );

  const normalizeWhen = (text: string) => text.replace(AT_END_WITH_DURATION, "at HH:MM (took Ns)");
  expect(restarted.prompts.map(({ text }) => normalizeWhen(text))).toEqual([
    'Scout "find auth middleware" (conversation c2, on Local DeepSeek (DeepSeek V3)) finished at HH:MM (took Ns). Treat paths and claims as leads to check, not as verified. Call delegate_reply with conversation c2 to read its reply (30 characters).',
    'Implementer "null check in auth" (conversation c3, on Claude Local (Sonnet 5.5, high effort)) finished at HH:MM (took Ns). Read its diff (git diff) and run the checks yourself before building on it or calling the work done. Call delegate_reply with conversation c3 to read its reply (38 characters).',
    'Reviewer "auth refactor" (conversation c4, on Claude Personal (Opus 5.5, high effort)) finished at HH:MM (took Ns). Verify each finding against the code before changing anything, and address real bugs before finishing. Call delegate_reply with conversation c4 to read its reply (48 characters).',
    'Advisor "Compare lock strategies" (conversation c5, on Codex (GPT-5.4, xhigh effort)) finished at HH:MM (took Ns). Weigh their reasoning against what you see in the code — adopt what holds up and push back on what does not. Call delegate_reply with conversation c5 to read its reply (38 characters).',
  ]);
  expect(prompts).toEqual([]);
  expect(storage.get("delegated")).toBeUndefined();
});

test("a task in a worktree of its own says where it runs and where its work is; one beside the caller doesn't", async () => {
  const caller = { folder: "/worktrees/caller", branch: "mirador/caller" };
  const { contextOf, prompts } = contexts({ "implementer-profile": "Claude Local" }, memoryStorage(), caller);

  const own = await delegate.run({ role: "implementer", title: "second fix", worktree: "own", task: "Fix the flaky test." }, contextOf("c1"));
  expect(own).toStartWith("Started implementer conversation c2 on Claude Local in worktree /worktrees/c2 on branch mirador/c2. When it ends");
  const beside = await delegate.run({ role: "implementer", title: "first fix", task: "Fix the typo." }, contextOf("c1"));
  expect(beside).toStartWith("Started implementer conversation c3 on Claude Local. When it ends");

  await host.replied!({ id: "c2", profile: "Claude Local", worktree: { folder: "/worktrees/c2", branch: "mirador/c2" } }, { text: "Done.", ended: "finished" }, contextOf("c1"));
  await host.replied!({ id: "c3", profile: "Claude Local", worktree: caller }, { text: "Done.", ended: "finished" }, contextOf("c1"));
  expect(prompts.map(({ text }) => text.split(" Read its diff")[0]!.replace(AT_END_WITH_DURATION, "at HH:MM (took Ns)"))).toEqual([
    'Implementer "second fix" (conversation c2, on Claude Local) finished at HH:MM (took Ns). Its work is in worktree /worktrees/c2 on branch mirador/c2.',
    'Implementer "first fix" (conversation c3, on Claude Local) finished at HH:MM (took Ns).',
  ]);
});

test("a reply to a conversation Delegate 0.5 started still finds its role, and omits duration when no start time was kept", async () => {
  const storage = memoryStorage();
  storage.set("started-roles", { c7: "advisor", c8: "scout" });
  const { contextOf, prompts } = contexts({}, storage);

  await host.replied!({ id: "c7", profile: "Codex" }, { text: "Use a queue.", ended: "finished" }, contextOf("c1"));
  expect(prompts[0]!.text).toMatch(/^Advisor \(conversation c7, on Codex\) finished at \d\d:\d\d\. Weigh their reasoning/);
  expect(storage.get("started-roles")).toEqual({ c8: "scout" });

  await host.replied!({ id: "c8", profile: "Local" }, { text: "host/auth.ts:12", ended: "finished" }, contextOf("c1"));
  expect(prompts[1]!.text).toMatch(/^Scout \(conversation c8, on Local\) finished at \d\d:\d\d\./);
  expect(storage.get("started-roles")).toBeUndefined();
});

test("explicit profile, model, effort, and worktree overrides win over role defaults; another profile does not inherit the role's model or effort", async () => {
  const { contextOf, started } = contexts({
    "scout-profile": "Claude Qwen 27b",
    "scout-model": "haiku",
    "scout-effort": "low",
  });

  const run = async (input: { role?: DelegateRole; profile?: string; model?: string; effort?: string; worktree?: "own" }) => {
    await delegate.run({ ...input, task: "Summarise build.log" }, contextOf("c1"));
    return started.at(-1)!;
  };

  expect(await run({})).toMatchObject({ profile: "Claude Qwen 27b", model: "haiku", effort: "low" });
  expect(await run({ profile: " claude qwen 27B" })).toMatchObject({ model: "haiku", effort: "low" });
  expect(await run({ role: "scout", model: "opus", effort: "high" })).toMatchObject({ profile: "Claude Qwen 27b", model: "opus", effort: "high" });
  const other = await run({ role: "scout", profile: "Pi Radiance", worktree: "own" });
  expect(other.model).toBeUndefined();
  expect(other.effort).toBeUndefined();
  expect(other.worktree).toBe("own");
  expect(await run({ profile: "Pi Radiance", model: "opus", effort: "medium" })).toMatchObject({ model: "opus", effort: "medium" });
});

test("an unconfigured role throws an error naming the role and any roles that are configured", async () => {
  const none = contexts();
  await expect(delegate.run({ task: "Summarise build.log" }, none.contextOf("c1"))).rejects.toThrow("has no Scout set in Delegate");
  await expect(delegate.run({ role: "implementer", task: "Fix it" }, none.contextOf("c1"))).rejects.toThrow("No profile is set for Implementer in Delegate");

  const partial = contexts({ "advisor-profile": "Codex", "reviewer-profile": "Claude" });
  await expect(delegate.run({ role: "scout", task: "Search" }, partial.contextOf("c1"))).rejects.toThrow("Configured roles: reviewer, advisor.");
  await expect(delegate.run({ task: "Search" }, partial.contextOf("c1"))).rejects.toThrow("Or pass role: reviewer | advisor.");
});

describe("time and duration formatting", () => {
  test("formatClockTime formats local 24-hour HH:MM with leading zeros", () => {
    expect(formatClockTime(new Date(2026, 11, 19, 0, 5, 0))).toBe("00:05");
    expect(formatClockTime(new Date(2026, 11, 19, 14, 3, 59))).toBe("14:03");
  });

  test("formatDuration rounds seconds and uses compact s / m / h units", () => {
    expect(formatDuration(-500)).toBe("0s");
    expect(formatDuration(0)).toBe("0s");
    expect(formatDuration(42_000)).toBe("42s");
    expect(formatDuration(59_400)).toBe("59s");
    expect(formatDuration(59_600)).toBe("1m");
    expect(formatDuration(60_000)).toBe("1m");
    expect(formatDuration(72_000)).toBe("1m 12s");
    expect(formatDuration(3_600_000)).toBe("1h");
    expect(formatDuration(3_720_000)).toBe("1h 2m");
  });
});

describe("replyMessage", () => {
  const local: StartedConversation = { id: "c2", profile: "Local" };
  const endedAt = new Date(2026, 11, 19, 14, 3, 0);
  const startedAt = endedAt.getTime() - 42_000;

  test("an editing task that stopped, failed or said nothing says its edits may already be on disk; a read-only role doesn't", () => {
    expect(replyMessage(local, { text: null, ended: "failed" }, { startedAt }, { endedAt })).toBe(
      "The task delegated to Local (conversation c2) failed at 14:03 (took 42s). Its edits may already be on disk: check git status and git diff before sending the task again. Its agent said nothing in words.",
    );
    expect(replyMessage(local, { text: "   ", ended: "finished" }, { role: "implementer", startedAt }, { endedAt })).toBe(
      "Implementer (conversation c2, on Local) finished at 14:03 (took 42s). Its edits may already be on disk: check git status and git diff before sending the task again. Its agent said nothing in words.",
    );
    expect(replyMessage(local, { text: "Half done.", ended: "stopped" }, { role: "implementer", label: "fix", startedAt }, { endedAt, kept: true })).toBe(
      'Implementer "fix" (conversation c2, on Local) stopped at 14:03 (took 42s). Its edits may already be on disk: check git status and git diff before sending the task again. Read its diff (git diff) and run the checks yourself before building on it or calling the work done. Call delegate_reply with conversation c2 to read its reply (10 characters).',
    );
    expect(replyMessage(local, { text: null, ended: "finished" }, { role: "implementer" })).toContain("Its edits may already be on disk");
    expect(replyMessage(local, { text: "All done.", ended: "finished" }, { role: "implementer" })).not.toContain("Its edits may already be on disk");
    expect(
      replyMessage({ id: "c2", profile: "Codex" }, { text: null, ended: "stopped", ranOn: { model: { id: "gpt", name: "GPT-5.4" }, effort: "high" } }, { role: "advisor" }, { endedAt }),
    ).toBe("Advisor (conversation c2, on Codex (GPT-5.4, high effort)) stopped at 14:03. Its agent said nothing in words.");
  });

  test("an editing task in its own worktree says to look there", () => {
    const inWorktree: StartedConversation = { id: "c2", profile: "Local", worktree: { folder: "/worktrees/c2", branch: "mirador/c2" } };
    expect(replyMessage(inWorktree, { text: null, ended: "failed" }, { role: "implementer", ownWorktree: true, startedAt }, { endedAt })).toBe(
      "Implementer (conversation c2, on Local) failed at 14:03 (took 42s). Its work is in worktree /worktrees/c2 on branch mirador/c2. Its edits may already be on disk: check git status and git diff in its worktree before sending the task again. Its agent said nothing in words.",
    );
  });

  test("omits duration if the clock jumped backwards, formats character counts, and defaults kept to false so callers never emit a dead pointer", () => {
    expect(replyMessage(local, { text: "x", ended: "finished" }, { startedAt: endedAt.getTime() + 5_000 }, { endedAt, kept: true })).toBe(
      "The task delegated to Local (conversation c2) finished at 14:03. Treat it as leads to check, not as verified. Call delegate_reply with conversation c2 to read its reply (1 character).",
    );
    const huge = "x".repeat(25_000);
    expect(replyMessage(local, { text: huge, ended: "finished" }, { startedAt }, { endedAt, kept: true })).toBe(
      "The task delegated to Local (conversation c2) finished at 14:03 (took 42s). Treat it as leads to check, not as verified. Call delegate_reply with conversation c2 to read its reply (25,000 characters).",
    );
    expect(replyMessage(local, { text: huge, ended: "finished" }, { startedAt }, { endedAt })).toBe(
      `The task delegated to Local (conversation c2) finished at 14:03 (took 42s). Treat it as leads to check, not as verified. Its agent's last message:\n\n${huge}`,
    );
  });
});

describe("how a task ended", () => {
  const scout = { "scout-profile": "Local" };
  const delegated = async (settings: Record<string, string> = {}) => {
    const mirador = contexts({ ...scout, ...settings });
    await delegate.run({ role: "scout", title: "callers", task: "Find the callers." }, mirador.contextOf("c1"));
    return mirador;
  };

  test("every task is told that the caller sees only its last message, not its canvas", async () => {
    const { contextOf, started } = contexts({ "scout-profile": "A", "implementer-profile": "A", "reviewer-profile": "A", "advisor-profile": "A" });
    for (const role of [...DELEGATE_ROLES, undefined]) await delegate.run({ ...(role && { role }), task: "Do it." }, contextOf("c1"));
    expect(started).toHaveLength(5);
    for (const { prompt } of started) expect(prompt).toEndWith("sees nothing else of this conversation, no canvas page either: put the whole answer in it as text.");
  });

  test("the notice and the kept reply say what it cost, or its tokens where the agent reports no cost", async () => {
    const { contextOf, prompts, usage } = await delegated();
    usage.set("c2", { ...NO_USAGE, inputTokens: 1200, cost: { amount: 0.4163, currency: "USD" } });
    await host.replied!({ id: "c2", profile: "Local" }, { text: "Three callers.", ended: "finished" }, contextOf("c1"));
    expect(prompts[0]!.text).toMatch(/finished at \d\d:\d\d \(took \d+s, \$0\.42\)\./);
    expect(await host.tools.delegate_reply!.run({ conversation: "c2" }, contextOf("c1"))).toContain("$0.42");
    expect(formatSpend({ ...NO_USAGE, inputTokens: 200_000, cachedReadTokens: 1_000_000, outputTokens: 34_000 })).toBe("1.2M tokens");
    expect(formatSpend({ ...NO_USAGE, inputTokens: 5, cost: { amount: 0, currency: "USD" } }), "a local model's").toBe("5 tokens");
    expect(formatSpend({ ...NO_USAGE, cost: { amount: 0.0042, currency: "USD" } })).toBe("$0.0042");
    expect(formatSpend({ ...NO_USAGE, cost: { amount: 3, currency: "credits" } }), "a unit that is no currency").toBe("3.00 credits");
    expect(formatSpend(NO_USAGE)).toBeNull();
  });

  test("a usage Mirador can't give doesn't keep the notice from the caller", async () => {
    const { contextOf, prompts } = await delegated();
    const context = { ...contextOf("c1"), usageOf: () => { throw new Error("gone"); } };
    await host.replied!({ id: "c2", profile: "Local" }, { text: "Three callers.", ended: "finished" }, context);
    expect(prompts[0]!.text).toContain("Call delegate_reply with conversation c2");
  });

  test("a failed task says why on one line, cut when long", async () => {
    const { contextOf, prompts } = await delegated();
    await host.replied!({ id: "c2", profile: "Local" }, { text: null, ended: "failed", problem: "503:\n GPU maintenance window" }, contextOf("c1"));
    expect(prompts[0]!.text).toContain("The problem: 503: GPU maintenance window");
    expect(prompts[0]!.text).toEndWith("Its agent said nothing in words.");
    expect(replyMessage({ id: "c2", profile: "Local" }, { text: null, ended: "failed", problem: "x".repeat(900) })).toContain(`${"x".repeat(499)}…`);
  });

  test("delegate_stop stops a task at work, says so for one that had ended, and refuses another conversation's", async () => {
    const { contextOf, stopped } = await delegated();
    const stop = host.tools.delegate_stop!;
    expect(stop.onDemand).toBe(true);
    expect(await stop.run({ conversation: "c2" }, contextOf("c1"))).toContain("end notice arrives");
    expect(stopped).toEqual(["c2"]);
    await host.replied!({ id: "c2", profile: "Local" }, { text: "Half.", ended: "stopped" }, contextOf("c1"));
    expect(await stop.run({ conversation: "c2" }, contextOf("c1"))).toContain("had already ended");
    expect(stopped, "the user may be talking in a conversation whose task has ended").toEqual(["c2"]);
    for (const [conversation, caller] of [["other", "c1"], ["c2", "c9"]] as const) {
      await expect(stop.run({ conversation }, contextOf(caller))).rejects.toThrow(`No task delegated from this conversation is at work as conversation ${conversation}.`);
    }
  });

  test("a task past the profile's time limit is stopped, and its notice says why", async () => {
    const { contextOf, stopped, prompts } = await delegated({ "time-limit": "0.0005" });
    await Bun.sleep(80);
    expect(stopped).toEqual(["c2"]);
    await host.replied!({ id: "c2", profile: "Local" }, { text: "Half.", ended: "stopped" }, contextOf("c1"));
    expect(prompts[0]!.text).toContain("It ran into this profile's Delegate time limit of 0.0005 minutes.");
  });

  test("a task stopped otherwise isn't said to have run into its time limit", async () => {
    const byAgent = await delegated({ "time-limit": "0.0005" });
    await host.tools.delegate_stop!.run({ conversation: "c2" }, byAgent.contextOf("c1"));
    const refused = await delegated({ "time-limit": "0.0005" });
    refused.cannotStop.add("c2");
    await Bun.sleep(80);
    expect([byAgent.stopped, refused.stopped]).toEqual([["c2"], []]);
    for (const { contextOf, prompts } of [byAgent, refused]) {
      await host.replied!({ id: "c2", profile: "Local" }, { text: "Half.", ended: "stopped" }, contextOf("c1"));
      expect(prompts[0]!.text).not.toContain("time limit");
    }
  });

  test("a task that ends in time, or has no limit, isn't stopped", async () => {
    const inTime = await delegated({ "time-limit": "0.0005" });
    await inTime.contextOf("c1").prompt("busy");
    await host.replied!({ id: "c2", profile: "Local" }, { text: "Done.", ended: "finished" }, inTime.contextOf("c1"));
    const noLimit = await delegated({ "time-limit": "none" });
    await Bun.sleep(80);
    expect([...inTime.stopped, ...noLimit.stopped]).toEqual([]);
  });

  test("a task whose time limit survives a restart is re-armed by background() and stopped with the reason", async () => {
    const storage = memoryStorage();
    storage.set("delegated", {
      c2: { label: "Long task", startedAt: Date.now() - 1_000, timeLimitMinutes: 0.0005, deadlineAt: Date.now() + 30 },
    });
    const stopped: string[] = [];
    const controller = new AbortController();
    host.background!({
      storage,
      stopped: controller.signal,
      stopStarted: async (id) => void stopped.push(id),
    });
    expect(stopped).toEqual([]);
    await Bun.sleep(80);
    expect(stopped).toEqual(["c2"]);
    expect((storage.get("delegated") as Record<string, { stoppedAtMinutes?: number }>).c2?.stoppedAtMinutes).toBe(0.0005);
  });

  test("an overdue task whose deadline passed while Mirador was down stops promptly when background() starts", async () => {
    const storage = memoryStorage();
    storage.set("delegated", {
      c3: { label: "Overdue task", startedAt: Date.now() - 60_000, timeLimitMinutes: 1, deadlineAt: Date.now() - 10_000 },
    });
    const stopped: string[] = [];
    host.background!({
      storage,
      stopped: new AbortController().signal,
      stopStarted: async (id) => void stopped.push(id),
    });
    await Bun.sleep(30);
    expect(stopped).toEqual(["c3"]);
    expect((storage.get("delegated") as Record<string, { stoppedAtMinutes?: number }>).c3?.stoppedAtMinutes).toBe(1);
  });

  test("background() clears armed timers when stopped aborts and ignores hosts without stopStarted", async () => {
    const storage = memoryStorage();
    storage.set("delegated", {
      c4: { label: "Aborted timer", startedAt: Date.now(), timeLimitMinutes: 0.0005, deadlineAt: Date.now() + 30 },
    });
    const stopped: string[] = [];
    const controller = new AbortController();
    host.background!({
      storage,
      stopped: controller.signal,
      stopStarted: async (id) => void stopped.push(id),
    });
    controller.abort();
    await Bun.sleep(60);
    expect(stopped).toEqual([]);

    expect(() => host.background!({ storage })).not.toThrow();
  });

  test("What happens says the time limit, and nothing without one", () => {
    expect(describeSettings(settingsOf({ ...scout, "time-limit": "30" }))).toEndWith("\n\nA task still at work after 30 minutes is stopped, and the agent hears so.");
    expect(describeSettings(settingsOf({ "time-limit": "30" })), "an ad-hoc task has it too").toEndWith("A task still at work after 30 minutes is stopped, and the agent hears so.");
    expect(describeSettings(settingsOf({ ...scout, "time-limit": "none" }))).not.toContain("is stopped");
  });
});

describe("delegate_reply", () => {
  const delegateReply = host.tools.delegate_reply!;
  const readReply = (input: { conversation?: string }, context: CanvasToolContext) => Promise.resolve().then(() => delegateReply.run(input, context));

  test("loads on demand for ad-hoc chats, goes straight into directTools with roles, and combined guidance says once how to read a reply and stop a task, without contradictory use_tool wording", () => {
    expect(delegateReply.onDemand).toBe(true);
    const withRoles = host.guidanceFor!(settingsOf({ "scout-profile": "Local" }))!;
    expect(withRoles.directTools).toEqual(["delegate", "delegate_reply"]);
    const combined = [withRoles.instructions, host.guidance?.instructions].join("\n");
    expect(combined.split("call delegate_reply with its conversation id to read the full reply")).toHaveLength(2);
    expect(combined.split("with delegate_stop")).toHaveLength(2);
    expect(combined).not.toContain("through use_tool");
  });

  test("keeps a long reply whole across a restart without cutting it or pasting it into the notice, and includes verification guidance", async () => {
    const storage = memoryStorage();
    const { contextOf, prompts } = contexts({ "advisor-profile": "Codex" }, storage);
    await delegate.run({ role: "advisor", title: "lock design", task: "Compare locks." }, contextOf("c1"));
    const long = `${"x".repeat(25_000)}the end`;
    await host.replied!({ id: "c2", profile: "Codex" }, { text: long, ended: "finished" }, contextOf("c1"));
    expect(prompts[0]!.text).toMatch(
      /^Advisor "lock design" \(conversation c2, on Codex\) finished at \d\d:\d\d \(took \d+s\)\. Weigh their reasoning.*Call delegate_reply with conversation c2 to read its reply \(25,007 characters\)\.$/,
    );
    expect(prompts[0]!.text).not.toContain("the end");

    const restarted = contexts({}, storage);
    const full = await readReply({ conversation: " c2 " }, restarted.contextOf("c1"));
    expect(full).toMatch(
      /^Advisor "lock design" \(conversation c2, on Codex\) finished at \d\d:\d\d \(took \d+s\)\. Weigh their reasoning against what you see in the code — adopt what holds up and push back on what does not\. Its agent's whole last message:\n\n/,
    );
    expect(full).toEndWith(long);
  });

  test("still reads legacy 0.8 kept replies that have no stored verify field", async () => {
    const storage = memoryStorage();
    storage.set("kept-replies", ["c2"]);
    storage.set("reply:c2", { caller: "c1", heading: 'Scout "old" (conversation c2, on Local) finished.', text: "Legacy text." });
    const { contextOf } = contexts({}, storage);
    expect(await readReply({ conversation: "c2" }, contextOf("c1"))).toBe('Scout "old" (conversation c2, on Local) finished. Its agent\'s whole last message:\n\nLegacy text.');
  });

  test("ignores invalid startedAt values in stored delegated entries by omitting duration", async () => {
    const storage = memoryStorage();
    storage.set("delegated", {
      badStr: { role: "scout", startedAt: "123" },
      badNan: { role: "scout", startedAt: Number.NaN },
      badZero: { role: "scout", startedAt: 0 },
      badNeg: { role: "scout", startedAt: -500 },
    });
    const { contextOf, prompts } = contexts({ "scout-profile": "Local" }, storage);
    for (const id of ["badStr", "badNan", "badZero", "badNeg"]) {
      await host.replied!({ id, profile: "Local" }, { text: "ok", ended: "finished" }, contextOf("c1"));
    }
    expect(prompts).toHaveLength(4);
    for (const { text } of prompts) {
      expect(text).toMatch(/finished at \d\d:\d\d\. Treat paths/);
      expect(text).not.toContain("took ");
    }
  });

  test("without an id lists this conversation's replies newest first, and another conversation's stay out of its reach", async () => {
    const { contextOf } = contexts({ "scout-profile": "Local" });
    expect(await readReply({}, contextOf("c1"))).toBe("No reply is kept for this conversation.");
    await delegate.run({ role: "scout", title: "find auth", task: "Find auth." }, contextOf("c1"));
    await delegate.run({ role: "scout", title: "find tests", task: "Find tests." }, contextOf("c1"));
    await delegate.run({ role: "scout", title: "elsewhere", task: "Look elsewhere." }, contextOf("c9"));
    await host.replied!({ id: "c2", profile: "Local" }, { text: "host/auth.ts:12", ended: "finished" }, contextOf("c1"));
    await host.replied!({ id: "c3", profile: "Local" }, { text: "tests/", ended: "stopped" }, contextOf("c1"));
    await host.replied!({ id: "c4", profile: "Local" }, { text: "Not yours.", ended: "finished" }, contextOf("c9"));

    const list = await readReply({}, contextOf("c1"));
    const normalizeWhen = (text: string) => text.replaceAll(/at \d\d:\d\d \(took \d+s\)/g, "at HH:MM (took Ns)");
    expect(normalizeWhen(list)).toBe(
      [
        "The replies kept for this conversation, newest first:",
        '- Scout "find tests" (conversation c3, on Local) stopped at HH:MM (took Ns). 6 characters.',
        '- Scout "find auth" (conversation c2, on Local) finished at HH:MM (took Ns). 15 characters.',
      ].join("\n"),
    );
    await expect(readReply({ conversation: "c4" }, contextOf("c1"))).rejects.toThrow(`No reply of conversation c4 is kept for this conversation. ${list}`);
    expect(await readReply({ conversation: "c4" }, contextOf("c9"))).toEndWith("whole last message:\n\nNot yours.");
    await expect(readReply({ conversation: " c8 " }, contextOf("c9")), "the error names the id trimmed").rejects.toThrow(/^No reply of conversation c8 is kept for this conversation\. The replies kept/);
    expect(await readReply({ conversation: "  " }, contextOf("c1")), "a blank id lists").toBe(list);
  });

  test("a reply from a worktree of its own keeps where its work is", async () => {
    const { contextOf } = contexts({ "implementer-profile": "Claude Local" });
    await delegate.run({ role: "implementer", title: "second fix", worktree: "own", task: "Fix it." }, contextOf("c1"));
    await host.replied!({ id: "c2", profile: "Claude Local", worktree: { folder: "/worktrees/c2", branch: "mirador/c2" } }, { text: "Done.", ended: "finished" }, contextOf("c1"));
    expect(await readReply({ conversation: "c2" }, contextOf("c1"))).toMatch(
      /^Implementer "second fix" \(conversation c2, on Claude Local\) finished at \d\d:\d\d \(took \d+s\)\. Its work is in worktree \/worktrees\/c2 on branch mirador\/c2\. Read its diff \(git diff\) and run the checks yourself before building on it or calling the work done\. Its agent's whole last message:\n\nDone\.$/,
    );
  });

  test("without storage or when storage.set throws, the reply falls back to inline so nothing is lost", async () => {
    const prompts: string[] = [];
    const bare = { conversationId: "c1", profileSetting: () => null, prompt: async (text: string) => void prompts.push(text) } as unknown as CanvasToolContext & CanvasActionContext;
    await host.replied!({ id: "c2", profile: "Local" }, { text: "Done.", ended: "finished" }, bare);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatch(AT_END);
    expect(prompts[0]).toEndWith("Its agent's last message:\n\nDone.");
    expect(await readReply({}, bare)).toBe("No reply is kept for this conversation.");
    await expect(readReply({ conversation: "c2" }, bare)).rejects.toThrow("No reply of conversation c2 is kept for this conversation.");

    const failingStorage: CanvasPluginStorage = {
      get: () => undefined,
      set: () => {
        throw new Error("disk full");
      },
    };
    const failing = contexts({}, failingStorage);
    await host.replied!({ id: "c3", profile: "Local" }, { text: "Saved inline.", ended: "finished" }, failing.contextOf("c1"));
    expect(failing.prompts).toHaveLength(1);
    expect(failing.prompts[0]!.text).toEndWith("Its agent's last message:\n\nSaved inline.");
  });

  test("a reply without words keeps nothing, and eviction drops already-read replies before unread ones", async () => {
    const storage = memoryStorage();
    const { contextOf } = contexts({}, storage);
    await host.replied!({ id: "silent", profile: "Local" }, { text: null, ended: "failed" }, contextOf("c1"));
    await host.replied!({ id: "blank", profile: "Local" }, { text: "   ", ended: "finished" }, contextOf("c1"));
    expect(storage.get("kept-replies")).toBeUndefined();

    // Keep an unread reply first, then one that gets read, then fill past MAX_TRACKED.
    await host.replied!({ id: "unread-0", profile: "Local" }, { text: "Still unread.", ended: "finished" }, contextOf("c1"));
    await host.replied!({ id: "read-1", profile: "Local" }, { text: "Already read.", ended: "finished" }, contextOf("c1"));
    expect(await readReply({ conversation: "read-1" }, contextOf("c1"))).toEndWith("Already read.");

    for (let n = 2; n <= MAX_TRACKED; n++) {
      await host.replied!({ id: `r${n}`, profile: "Local" }, { text: `Reply r${n}.`, ended: "finished" }, contextOf("c1"));
    }
    expect(storage.get("reply:read-1"), "oldest read reply evicted first").toBeUndefined();
    expect(await readReply({ conversation: "unread-0" }, contextOf("c1")), "unread reply survives").toEndWith("Still unread.");

    // Once every entry is unread (unread-0 was just read above, so push one more to evict it, then verify FIFO on all-unread).
    await host.replied!({ id: "overflow-read", profile: "Local" }, { text: "Evicts unread-0 now that it was read.", ended: "finished" }, contextOf("c1"));
    expect(storage.get("reply:unread-0")).toBeUndefined();
    await host.replied!({ id: "overflow-fifo", profile: "Local" }, { text: "Evicts oldest unread r2.", ended: "finished" }, contextOf("c1"));
    expect(storage.get("reply:r2")).toBeUndefined();
    expect((storage.get("kept-replies") as string[]).length).toBe(MAX_TRACKED);
  });
});

test("the reply names a task by its title without the role's prefix, else by its first line cut to 60 characters", async () => {
  const { contextOf, prompts } = contexts({ "scout-profile": "Local" });
  await delegate.run({ role: "scout", title: "scout: where is auth", task: "Find auth." }, contextOf("c1"));
  await delegate.run({ role: "scout", task: `${"word ".repeat(20)}\nmore` }, contextOf("c1"));
  await host.replied!({ id: "c2", profile: "Local" }, { text: "a", ended: "finished" }, contextOf("c1"));
  await host.replied!({ id: "c3", profile: "Local" }, { text: "b", ended: "finished" }, contextOf("c1"));
  expect(prompts[0]!.text).toStartWith('Scout "where is auth" (conversation c2');
  const label = prompts[1]!.text.match(/^Scout "([^"]+)"/)![1]!;
  expect(label).toHaveLength(60);
  expect(label).toEndWith("…");
});

describe("guidanceFor", () => {
  const allRoles = {
    "scout-profile": "Local DeepSeek",
    "implementer-profile": "Claude Local",
    "implementer-model": "sonnet",
    "reviewer-profile": "Claude Personal",
    "reviewer-model": "opus",
    "advisor-profile": "Codex",
    "advisor-model": "gpt-5.4",
    "advisor-effort": "xhigh",
  };

  test("gives nothing while no role is set", () => {
    expect(host.guidanceFor!(() => null)).toBeNull();
    expect(host.guidanceFor!(settingsOf({ delegation: "lead" }))).toBeNull();
  });

  test("lists only the configured roles, in the order work goes through them, and puts delegate straight into the tool list", () => {
    const scoutOnly = host.guidanceFor!(settingsOf({ "scout-profile": "Claude Qwen 27b" }))!;
    expect(scoutOnly.instructions).toContain('role: "scout" (Claude Qwen 27b)');
    for (const role of ["implementer", "reviewer", "advisor"]) expect(scoutOnly.instructions).not.toContain(`role: "${role}"`);
    expect(scoutOnly.often).toBe("- delegate: the roles set up for this profile, without being asked: broad reading to a scout.");
    expect(scoutOnly.directTools).toEqual(["delegate", "delegate_reply"]);
    expect(scoutOnly.reminder).toBeUndefined();

    const all = host.guidanceFor!(settingsOf(allRoles))!;
    expect(all.instructions).toStartWith("- delegate: the user set up these roles for you to hand work to, so use them without asking, in place of any built-in subagent tool");
    const roleLines = all.instructions!.split("\n").slice(1);
    expect(roleLines.map((line) => line.match(/role: "(\w+)" \(([^—]+)\) —/)?.slice(1))).toEqual([
      ["scout", "Local DeepSeek"],
      ["implementer", "Claude Local (sonnet)"],
      ["reviewer", "Claude Personal (opus)"],
      ["advisor", "Codex (gpt-5.4, xhigh effort)"],
    ]);
    expect(all.instructions).not.toContain("fixed rules");
  });

  const roleLine = (guidance: { instructions?: string }, role: string) => guidance.instructions!.split("\n").find((line) => line.includes(`role: "${role}"`))!;

  test("Fixed rules adds a line on leading the work and a reminder with each message, naming only the roles set", () => {
    const all = host.guidanceFor!(settingsOf({ ...allRoles, delegation: "lead" }))!;
    expect(all.instructions!.split("\n").at(-1)).toBe(
      "  Delegation is set to fixed rules for this profile: you lead the work and hand it out. Plan it, hand each piece to its role as its line says, check what comes back, and commit.",
    );
    expect(all.reminder).toBe(
      "Delegate (fixed rules): send searches that take reading more than three files to a scout; every change to two or more files, however small or mechanical, to the implementer; every diff to the reviewer before you commit; a hard call to the advisor. Edit a single file yourself only for a few lines. Check what comes back before building on it.",
    );

    const scoutOnly = host.guidanceFor!(settingsOf({ "scout-profile": "Local", delegation: "lead" }))!;
    expect(scoutOnly.reminder).toBe("Delegate (fixed rules): send searches that take reading more than three files to a scout. Check what comes back before building on it.");

    expect(host.guidanceFor!(settingsOf({ ...allRoles, delegation: "when-it-helps" }))!.reminder).toBeUndefined();
  });

  test("while it leads, each role's line and its part of the reminder follow the profile's Takes choice", () => {
    const chosen = host.guidanceFor!(
      settingsOf({ ...allRoles, delegation: "lead", "scout-lead": "beyond-1-file", "implementer-lead": "beyond-5-lines", "reviewer-lead": "work-done" }),
    )!;
    expect(roleLine(chosen, "scout")).toContain("— every lookup beyond one file you already know of: send the question to a scout");
    expect(roleLine(chosen, "scout")).toContain("Read only a file you already know of yourself.");
    expect(roleLine(chosen, "implementer")).toContain("— every change of more than five lines in total, in one file or several, however mechanical, once you know what to change");
    expect(roleLine(chosen, "implementer")).toEndWith("Make a change of up to five lines yourself.");
    expect(roleLine(chosen, "reviewer")).toEndWith("— once before you call the work done, over all its commits.");
    expect(roleLine(chosen, "advisor")).toEndWith("— after a fix attempt fails without a clear cause, or before a design choice that is hard to undo.");
    expect(chosen.reminder).toBe(
      "Delegate (fixed rules): send every lookup beyond one file to a scout; every change of more than five lines, however mechanical, to the implementer; the whole change to the reviewer before you call the work done; a hard call to the advisor. Make a change of up to five lines yourself. Check what comes back before building on it.",
    );

    const big = host.guidanceFor!(settingsOf({ "implementer-profile": "Claude Local", delegation: "lead", "implementer-lead": "big", "scout-lead": "broad-only" }))!;
    expect(roleLine(big, "implementer")).toContain("— changes to four or more files, or with tests to write, once you know what to change");
    expect(big.reminder).toBe(
      "Delegate (fixed rules): send changes to four or more files, or with tests to write, to the implementer. Make smaller changes yourself. Check what comes back before building on it.",
    );
  });

  test("a Takes value the plugin doesn't know reads as the role's default", () => {
    const unknown = host.guidanceFor!(settingsOf({ ...allRoles, delegation: "lead", "implementer-lead": "everything", "reviewer-lead": "" }))!;
    expect(unknown.reminder).toBe(host.guidanceFor!(settingsOf({ ...allRoles, delegation: "lead" }))!.reminder);
  });

  test("with Agent decides, the lines leave the sizes to the agent's judgement whatever Takes says", () => {
    const helping = host.guidanceFor!(settingsOf({ ...allRoles, "implementer-lead": "beyond-5-lines", "scout-lead": "beyond-1-file", "reviewer-lead": "work-done" }))!;
    expect(roleLine(helping, "scout")).toContain("— open-ended searches, and questions that take reading more than three files: send the question to a scout");
    expect(roleLine(helping, "implementer")).toContain("— edits across several files, or with tests to write or run, once you know what to change");
    expect(roleLine(helping, "implementer")).toEndWith("Make small edits, and edits to a file you already have open, yourself.");
    expect(roleLine(helping, "reviewer")).toEndWith("— once before committing a change of more than a few lines, and before calling substantial work done.");
  });
});

describe("describeSettings", () => {
  const roles = { "scout-profile": "worker", "scout-model": "haiku", "reviewer-profile": "Claude Personal", "advisor-profile": "Codex", "advisor-model": "gpt-5.4", "advisor-effort": "xhigh" };
  const roleLines = (text: string) => text.split("\n").slice(2);

  test("is Mirador's describeSettings hook, and while no role is set says the agent works alone and what the chosen mode will do once one is", () => {
    expect(host.describeSettings).toBe(describeSettings);
    const alone = "No role has a profile yet, so the agent does all the work itself unless you ask it to delegate.";
    expect(describeSettings(() => null).split("\n")).toEqual([
      alone,
      "",
      "Give a role a profile and the agent decides on its own when a role is worth it, and may keep work a role could take. Nothing is added to your messages.",
    ]);
    expect(describeSettings(settingsOf({ delegation: "lead" })).split("\n")).toEqual([
      alone,
      "",
      "Give a role a profile and the agent leads: it plans the work, hands out reading, changes and reviews by the rule you set under each role's Takes, checks what comes back, and commits. A reminder of the rules goes with every message you send.",
    ]);
  });

  test("with Agent decides, the agent judges, nothing goes with the user's messages, and each role says what it gets and where it runs", () => {
    const text = describeSettings(settingsOf({ ...roles, "implementer-lead": "big" }));
    expect(text.split("\n").slice(0, 2)).toEqual(["The agent decides on its own when a role is worth it, and may keep work a role could take. Nothing is added to your messages.", ""]);
    expect(roleLines(text)).toEqual([
      "- **Scout** (worker · haiku) gets open-ended searches, and questions that take reading more than 3 files. The agent reads up to 3 files it already knows itself.",
      "- **Implementer**: not set, so the agent makes every change itself.",
      "- **Reviewer** (Claude Personal) looks at a change of more than a few lines before its commit, and at substantial work before it's called done.",
      "- **Advisor** (Codex · gpt-5.4 · xhigh effort) is asked after a fix attempt fails without a clear cause, or before a design choice that is hard to undo.",
    ]);
  });

  test("a role runs on its profile, with the model and effort it names: an empty one is the profile's own", () => {
    const implementerLine = (settings: Record<string, string>) => roleLines(describeSettings(settingsOf(settings)))[1];
    expect(implementerLine({ "implementer-profile": "worker", "implementer-model": "", "implementer-effort": "" })).toBe(
      "- **Implementer** (worker) gets edits across several files, or with tests to write or run. The agent makes small edits, and edits to a file it already has open, itself.",
    );
    expect(implementerLine({ "implementer-profile": "worker", "implementer-effort": "high" })).toStartWith("- **Implementer** (worker · high effort) gets");
    expect(implementerLine({ "implementer-profile": "worker", "implementer-model": "sonnet", "implementer-effort": "low" })).toStartWith("- **Implementer** (worker · sonnet · low effort) gets");
    expect(implementerLine({ "scout-profile": "worker", "implementer-profile": "", "implementer-model": "sonnet" }), "a model without a profile runs nowhere").toBe("- **Implementer**: not set, so the agent makes every change itself.");
  });

  test("with Fixed rules, the agent plans, a reminder goes with each message, and each role follows its Takes choice; the Advisor stays on judgement", () => {
    const text = describeSettings(settingsOf({ ...roles, delegation: "lead", "implementer-profile": "worker", "implementer-lead": "beyond-5-lines", "reviewer-lead": "work-done" }));
    expect(text.split("\n")[0]).toBe(
      "The agent leads: it plans the work, hands out each piece by the rules below, checks what comes back, and commits. A reminder of the rules goes with every message you send.",
    );
    expect(roleLines(text)).toEqual([
      "- **Scout** (worker · haiku) gets every question that takes reading more than 3 files. The agent reads up to 3 files it already knows itself.",
      "- **Implementer** (worker) gets every change of more than 5 lines. The agent makes changes of up to 5 lines itself.",
      "- **Reviewer** (Claude Personal) looks at the whole change once, before the work is called done.",
      "- **Advisor** (Codex · gpt-5.4 · xhigh effort) is asked after a fix attempt fails without a clear cause, or before a design choice that is hard to undo.",
    ]);
    expect(roleLines(describeSettings(settingsOf({ ...roles, delegation: "lead", "advisor-profile": "", "scout-lead": "unknown" })))).toEqual([
      "- **Scout** (worker · haiku) gets every question that takes reading more than 3 files. The agent reads up to 3 files it already knows itself.",
      "- **Implementer**: not set, so the agent makes every change itself.",
      "- **Reviewer** (Claude Personal) looks at every diff before its commit.",
      "- **Advisor**: not set.",
    ]);
  });

  test("every Takes choice in plugin.json says something of its own, and shows only under Fixed rules", () => {
    const manifest = JSON.parse(readFileSync(new URL("../plugin.json", import.meta.url), "utf8")) as {
      profileSettings: { id: string; label: string; shownWhen?: unknown; choices: unknown }[];
    };
    const takes = manifest.profileSettings.filter(({ id }) => id.endsWith("-lead"));
    expect(takes.map(({ id }) => id)).toEqual(["scout-lead", "implementer-lead", "reviewer-lead"]);
    for (const setting of takes) {
      expect(setting.label).toBe("Takes");
      expect(setting.shownWhen).toEqual({ setting: "delegation", is: "lead" });
      const role = setting.id.replace(/-lead$/, "") as DelegateRole;
      expect(DELEGATE_ROLES).toContain(role);
      const lines = (setting.choices as { value: string }[]).map(({ value }) =>
        roleLines(describeSettings(settingsOf({ [`${role}-profile`]: "worker", delegation: "lead", [setting.id]: value }))).find((line) => line.includes(`**${role[0]!.toUpperCase()}${role.slice(1)}**`)),
      );
      expect(lines.every(Boolean), `every ${setting.id} choice describes the role`).toBe(true);
      expect(new Set(lines).size).toBe(lines.length);
    }
    expect(manifest.profileSettings[0], "renaming a label keeps the stored value, so saved profiles keep their mode").toMatchObject({
      id: "delegation",
      display: "segmented",
      default: "when-it-helps",
      choices: [{ value: "when-it-helps" }, { value: "lead" }],
    });
  });
});
