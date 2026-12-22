import { readFileSync } from "node:fs";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { helpers, startHostWithThisPlugin, type TestHost } from "./mirador.ts";

let host: TestHost;
let promptsFile: string;
const delegatorName = "delegator";
const workerName = "worker";
const task = "SAY Found 3 callers.";
/** The stub agent then lists Default, Opus and Haiku, and answers CHOICES with the model it is on. */
const WORKER_OFFERS_MODELS = "FAKE_ACP_MODES=1\nFAKE_ACP_MODELS=1";
/** The stub agent then takes messages into a `REPLY STEERED ` turn, which runs until one comes. */
const DELEGATOR_TAKES_MESSAGES_MID_TURN = "FAKE_ACP_STEERS=1\nFAKE_ACP_MODES=1\nFAKE_ACP_MODELS=1";

/** Everything the agent was given, in order; a prompt of several lines is written as it stands. */
const agentSaw = () => readFileSync(promptsFile, "utf8");

test.beforeAll(async () => {
  ({ host, promptsFile } = await startHostWithThisPlugin());
});
test.afterAll(async () => {
  await host?.stop();
  await host?.cleanUp();
});

async function startConversationWithoutModel(page: Page) {
  const previousUrl = page.url();
  await page.getByRole("button", { name: "+ New conversation" }).click();
  await expect(page).not.toHaveURL(previousUrl);
  return page.url().match(/#\/c\/(.+)$/)![1]!;
}

async function sendAndWait(page: Page, text: string) {
  await helpers().sendMessage(page, text);
  await expect(page.locator(".chat-header:visible .badge")).toHaveText("idle", { timeout: 60_000 });
}

/** What the agent hears before each message the user sends once the profile leads, with all four roles set and the Implementer's Takes at Changes beyond 5 lines. */
const LEAD_REMINDER =
  "Delegate (fixed rules): send searches that take reading more than three files to a scout; every change of more than five lines, however mechanical, to the implementer; every diff to the reviewer before you commit; a hard call to the advisor. Make a change of up to five lines yourself. Check what comes back before building on it.";

/** One side of a two-way switch, which is a radio inside its label. */
const segment = (group: Locator, label: string) => group.locator("label", { hasText: label });

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const ENDED_WHEN = "at \\d\\d:\\d\\d \\(took \\d+(?:s|m(?: \\d+s)?|h(?: \\d+m)?)(?:, (?:\\$[\\d.]+|[\\d.]+[KMB]? tokens))?\\)";
/** The heading of a role's reply: the role, the task's label, the conversation, what it ran on, and when it ended. */
const roleReply = (role: string, label: string, ranOn: string) => new RegExp(`${role} "${escaped(label)}" \\(conversation [0-9a-f-]+, on ${escaped(ranOn)}\\) finished ${ENDED_WHEN}\\.`);
const startedIdOf = (result: string) => result.match(/^Started (?:[a-z]+ )?conversation ([0-9a-f-]+) on/m)![1]!;

test("delegate supports ad-hoc tasks, configured Scout, Implementer, Reviewer and Advisor roles with profile and conversation overrides, and Fixed rules", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 850 });
  await helpers().signIn(page, host);
  await helpers().addWorkspace(page, host.projectDir);
  const profiles = await helpers().createProfile(page, delegatorName, DELEGATOR_TAKES_MESSAGES_MID_TURN, "", "Antigravity");
  await profiles.getByRole("button", { name: "Close" }).click();
  const other = await helpers().createProfile(page, workerName, WORKER_OFFERS_MODELS, "", "opencode");
  await other.getByRole("button", { name: "Close" }).click();
  await page.getByLabel("Agent", { exact: true }).selectOption({ label: `${delegatorName} · Antigravity` });
  const conversationId = await startConversationWithoutModel(page);
  await sendAndWait(page, "Start");

  const delegate = (conversation: string, input: Record<string, unknown>) =>
    helpers().callCanvasTool(host, conversation, "use_tool", { tool: "delegate", input });
  let delegatedId = "";

  await test.step("ad-hoc delegation returns at once, nests in the sidebar, sends an end notice without inlining the reply, and steers notices into a running turn", async () => {
    const started = await delegate(conversationId, { profile: workerName, task });
    expect(started).toMatch(/^Started conversation [0-9a-f-]+ on worker\./m);
    delegatedId = startedIdOf(started);
    await expect(page.locator(`.sidebar li[data-reorder-id="${conversationId}"]`).getByRole("button", { name: "1 delegated" })).toBeVisible();

    const heading = new RegExp(`The task "${escaped(task)}" delegated to ${workerName}.*? \\(conversation ${delegatedId}\\) finished ${ENDED_WHEN}\\.`);
    await expect.poll(agentSaw).toMatch(heading);
    const delivered = agentSaw().slice(agentSaw().search(heading));
    expect(delivered).toMatch(new RegExp(`Call delegate_reply with conversation ${delegatedId} to read its reply \\([\\d,]+ characters?\\)\\.`));
    expect(delivered).not.toContain("Its agent's last message:");
    const fromDelegate = page.locator(".timeline-entry:visible", { has: page.locator(".author", { hasText: "From Delegate" }) });
    await expect(fromDelegate).toContainText(`The task "${task}" delegated to ${workerName}`);
    await expect(fromDelegate).toContainText(`Call delegate_reply with conversation ${delegatedId} to read its reply`);
    await expect(fromDelegate).not.toContainText("Its agent's last message:");
    await expect(page).toHaveTitle("Mirador");

    const badge = page.locator(".chat-header:visible .badge");
    await helpers().sendMessage(page, "REPLY STEERED the review");
    await expect(page.locator(".timeline:visible")).toContainText("Starting on the review");
    await expect(badge).not.toHaveText("idle");

    await delegate(conversationId, { profile: workerName, task });
    await expect(page.locator(".timeline:visible")).toContainText(`Also The task "${task}" delegated to ${workerName}`, { timeout: 60_000 });
    await expect(badge).toHaveText("idle");
  });

  await test.step("delegate_reply returns the full reply by its conversation id, and lists only the replies of the conversation that delegated them", async () => {
    const readReply = (conversation: string, input: Record<string, unknown>) => helpers().callCanvasTool(host, conversation, "use_tool", { tool: "delegate_reply", input });
    const heading = `The task "${task}" delegated to ${workerName}`;
    const again = await readReply(conversationId, { conversation: delegatedId });
    expect(again).toMatch(new RegExp(`^${escaped(heading)}`));
    expect(again).toMatch(new RegExp(`\\(conversation ${delegatedId}\\) finished ${ENDED_WHEN}\\.`));
    expect(again).toContain("Its agent's whole last message:\n\nFound 3 callers.");
    const kept = await readReply(conversationId, {});
    expect(kept).toMatch(/^The replies kept for this conversation, newest first:\n/);
    expect(kept).toMatch(new RegExp(`\\(conversation ${delegatedId}\\) finished ${ENDED_WHEN}\\. [\\d,]+ characters?\\.`));
    expect(await readReply(delegatedId, {})).toBe("No reply is kept for this conversation.");
  });

  await test.step("delegate_stop stops a task at work, and a failed task's notice says why", async () => {
    const stop = (conversation: string) => helpers().callCanvasTool(host, conversationId, "use_tool", { tool: "delegate_stop", input: { conversation } });
    const hanging = startedIdOf(await delegate(conversationId, { profile: workerName, title: "long review", task: "STOPPED REPLY Half of it." }));
    expect(await stop(hanging)).toBe(`Stopping conversation ${hanging}. Its end notice arrives as your next message.`);
    await expect.poll(agentSaw).toMatch(new RegExp(`The task "long review" delegated to ${workerName}.*? \\(conversation ${hanging}\\) stopped ${ENDED_WHEN}\\.`));
    expect(await stop(delegatedId)).toContain("had already ended");
    expect(await stop("no-such-task")).toContain("No task delegated from this conversation is at work");

    const failing = startedIdOf(await delegate(conversationId, { profile: workerName, title: "doomed", task: "FAIL The model server is down." }));
    await expect.poll(agentSaw).toMatch(new RegExp(`\\(conversation ${failing}\\) failed ${ENDED_WHEN}\\. The problem: .*The model server is down\\.`));
    await expect(page.locator(".chat-header:visible .badge")).toHaveText("idle");
  });

  await test.step("invalid profile and nested delegation return clear errors", async () => {
    const error = await delegate(conversationId, { profile: "nope", task });
    expect(error).toMatch(/^There is no profile named nope; the profiles are .*\.$/);
    const refused = await delegate(delegatedId, { profile: workerName, task });
    expect(refused).toContain("can't start another");
    const unset = await delegate(conversationId, { role: "advisor", task });
    expect(unset).toContain("No profile is set for Advisor in Delegate");
    expect(await delegate(conversationId, { role: "implementer", task })).toContain("No profile is set for Implementer in Delegate");
    const tools = await helpers().canvasToolNames(host, conversationId);
    expect(tools).not.toContain("delegate");
    expect(tools).not.toContain("delegate_reply");
  });

  await test.step("configuring the roles in Profiles supports model, effort, and this-profile choices, says what happens, and puts delegate straight into the tool list", async () => {
    const dialog = await helpers().openProfiles(page);
    await dialog.locator(".profile-list li", { hasText: delegatorName }).click();
    await helpers().openProfileTab(dialog, "Plugins");
    const row = await helpers().openPluginRow(dialog, "Delegate");

    expect(await row.locator("[data-group]").evaluateAll((groups) => groups.map((group) => group.getAttribute("data-group")))).toEqual(["scout", "implementer", "reviewer", "advisor"]);
    const scout = row.locator('[data-group="scout"]');
    const implementer = row.locator('[data-group="implementer"]');
    const advisor = row.locator('[data-group="advisor"]');
    const reviewer = row.locator('[data-group="reviewer"]');
    const delegation = row.getByRole("radiogroup", { name: "Profile Delegation" });
    const whatHappens = row.getByRole("region", { name: "What happens" });

    await expect(segment(delegation, "Agent decides")).toHaveAttribute("data-chosen", "true");
    await expect(row.locator(".plugin-field:has([role=radiogroup]) + .what-happens + .plugin-setting-group"), "the Delegation switch, then What happens, then the roles").toBeVisible();
    await expect(whatHappens).toContainText("No role has a profile yet, so the agent does all the work itself unless you ask it to delegate.");
    await expect(whatHappens, "with no role set it still says what the chosen mode will do").toContainText("Give a role a profile and the agent decides on its own when a role is worth it");
    await segment(delegation, "Fixed rules").click();
    await expect(whatHappens).toContainText("Give a role a profile and the agent leads: it plans the work, hands out reading, changes and reviews by the rule you set under each role's Takes");
    await segment(delegation, "Agent decides").click();
    await expect(whatHappens).toContainText("Give a role a profile and the agent decides on its own");
    await expect(scout, "a role with no profile folds").toHaveClass(/folded/);
    await expect(row.locator(".plugin-summary")).toHaveText("Delegation: Agent decides · Time limit: None · None configured");

    await expect(scout.getByLabel("Profile Scout · Model")).toHaveCount(0);
    await scout.getByLabel("Profile Scout · Profile").selectOption({ label: workerName });
    await expect(scout.getByLabel("Profile Scout · Model").locator("option")).toHaveText(["Agent's default", "Default (recommended)", "Opus", "Haiku"]);
    await scout.getByLabel("Profile Scout · Model").selectOption({ label: "Haiku" });

    await implementer.getByLabel("Profile Implementer · Profile").selectOption({ label: workerName });

    await advisor.getByLabel("Profile Advisor · Profile").selectOption({ label: workerName });
    await advisor.getByLabel("Profile Advisor · Model").selectOption({ label: "Opus" });
    await advisor.getByLabel("Profile Advisor · Effort").selectOption({ label: "High" });

    await reviewer.getByLabel("Profile Reviewer · Profile").selectOption({ label: `${delegatorName} (this profile)` });
    await reviewer.getByLabel("Profile Reviewer · Model").selectOption({ label: "Opus" });
    await reviewer.getByLabel("Profile Reviewer · Effort").selectOption({ label: "Low" });

    await expect(row.getByLabel(/ · Takes$/), "Takes is only for Fixed rules").toHaveCount(0);
    await expect(whatHappens).toContainText("The agent decides on its own when a role is worth it, and may keep work a role could take. Nothing is added to your messages.");
    await expect(whatHappens).toContainText(`Scout (${workerName} · haiku) gets open-ended searches`);
    await expect(whatHappens).toContainText(`Reviewer (${delegatorName} · opus · low effort) looks at a change of more than a few lines`);
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog.locator(".saved")).toHaveText("Saved");
    await expect(row.locator(".plugin-summary")).toHaveText("Delegation: Agent decides · Time limit: None · Scout, Implementer, Reviewer, and Advisor");
    await dialog.getByRole("button", { name: "Close" }).click();
    await expect.poll(() => helpers().canvasToolNames(host, conversationId)).toEqual(expect.arrayContaining(["delegate", "delegate_reply"]));
  });

  await test.step("each role runs on its configured profile, model, and effort, sends an end notice, and returns its full reply through direct delegate_reply", async () => {
    const direct = (input: Record<string, unknown>) => helpers().callCanvasTool(host, conversationId, "delegate", input);
    const directReply = (conversation: string) => helpers().callCanvasTool(host, conversationId, "delegate_reply", { conversation });

    const scoutStarted = await direct({ role: "scout", title: "find callers", task: "CHOICES" });
    expect(scoutStarted).toMatch(/^Started scout conversation [0-9a-f-]+ on worker\./);
    const scoutId = startedIdOf(scoutStarted);
    await expect.poll(agentSaw).toMatch(roleReply("Scout", "find callers", `${workerName} (Haiku)`));
    expect(agentSaw()).toContain(`Call delegate_reply with conversation ${scoutId} to read its reply`);
    expect(await directReply(scoutId)).toContain("On model haiku, ");

    const implementerStarted = await direct({ role: "implementer", title: "add a guard", task: "SAY Added the guard." });
    expect(implementerStarted).toMatch(/^Started implementer conversation [0-9a-f-]+ on worker\./);
    const implementerId = startedIdOf(implementerStarted);
    await expect.poll(agentSaw).toMatch(new RegExp(`Implementer "add a guard" \\(conversation ${implementerId}, on worker.*?\\) finished ${ENDED_WHEN}\\. Read its diff`));
    expect(agentSaw()).toContain("An agent in another conversation handed you this implementation task.");
    expect(await directReply(implementerId)).toContain("Added the guard.");

    const reviewerStarted = await delegate(conversationId, { role: "reviewer", title: "check diff", task: "CHOICES" });
    expect(reviewerStarted).toMatch(new RegExp(`^Started reviewer conversation [0-9a-f-]+ on ${delegatorName}\\.`));
    const reviewerId = startedIdOf(reviewerStarted);
    await expect.poll(agentSaw).toMatch(roleReply("Reviewer", "check diff", `${delegatorName} (Opus, low effort)`));
    expect(await directReply(reviewerId)).toContain("On model opus, mode default, effort low.");

    const advisorStarted = await delegate(conversationId, { role: "advisor", title: "lock design", task: "CHOICES" });
    expect(advisorStarted).toMatch(/^Started advisor conversation [0-9a-f-]+ on worker\./);
    const advisorId = startedIdOf(advisorStarted);
    await expect.poll(agentSaw).toMatch(roleReply("Advisor", "lock design", `${workerName} (Opus, high effort)`));
    expect(await directReply(advisorId)).toContain("On model opus, mode default, effort high.");
  });

  await test.step("overriding a role or Delegation in the conversation settings Delegate side panel applies immediately, shows in What happens, and resets cleanly", async () => {
    const panel = await helpers().conversationPluginSettings(page, "Delegate");
    const whatHappens = panel.getByRole("region", { name: "What happens" });
    await expect(whatHappens, "the conversation's settings say what happens too").toContainText(`Advisor (${workerName} · opus · high effort) is asked after a fix attempt fails`);
    await helpers().chooseForThisConversation(panel.getByLabel("Advisor · Effort", { exact: true }), "Low");
    const settings = await helpers().conversationSettings(page);
    await expect(settings.locator('.conversation-plugin-row[data-plugin="delegate"] .conversation-plugin-override-badge')).toHaveText("1 overridden");
    await expect(whatHappens, "What happens follows the conversation's own effort").toContainText(`Advisor (${workerName} · opus · low effort)`);

    expect(await delegate(conversationId, { role: "advisor", task: "CHOICES" })).toMatch(/^Started advisor conversation [0-9a-f-]+ on worker\./);
    await expect.poll(agentSaw).toMatch(roleReply("Advisor", "CHOICES", `${workerName} (Opus, low effort)`));

    const delegation = panel.getByRole("radiogroup", { name: "Delegation" });
    await expect(panel.getByLabel(/ · Takes$/)).toHaveCount(0);
    await segment(delegation, "Fixed rules").click();
    await expect(panel.getByLabel(/ · Takes$/), "the conversation's own Fixed rules shows Takes").toHaveCount(3);
    await expect(whatHappens).toContainText("The agent leads: it plans the work, hands out each piece by the rules below, checks what comes back, and commits.");

    await panel.getByRole("button", { name: "Reset to profile" }).click();
    await expect(settings.locator('.conversation-plugin-row[data-plugin="delegate"] .conversation-plugin-override-badge')).toHaveCount(0);
    await expect(panel.getByLabel(/ · Takes$/)).toHaveCount(0);
    await expect(whatHappens).toContainText("The agent decides on its own when a role is worth it");
    await expect(whatHappens).toContainText(`Advisor (${workerName} · opus · high effort)`);
    await page.keyboard.press("Escape");
  });

  await test.step("Fixed rules shows each role's Takes, says what happens, and puts a reminder of the shares before each message the user sends, and not before a delegated task's reply", async () => {
    await sendAndWait(page, "SAY Before leading.");
    expect(agentSaw()).not.toContain(`${LEAD_REMINDER}\n\nSAY Before leading.`);

    const dialog = await helpers().openProfiles(page);
    await dialog.locator(".profile-list li", { hasText: delegatorName }).click();
    await helpers().openProfileTab(dialog, "Plugins");
    const row = await helpers().openPluginRow(dialog, "Delegate");
    await segment(row.getByRole("radiogroup", { name: "Profile Delegation" }), "Fixed rules").click();
    await expect(row.getByLabel(/ · Takes$/), "Scout, Implementer and Reviewer get Takes; the Advisor stays on judgement").toHaveCount(3);
    await row.locator('[data-group="implementer"]').getByLabel("Profile Implementer · Takes").selectOption({ label: "Changes beyond 5 lines" });
    const whatHappens = row.getByRole("region", { name: "What happens" });
    await expect(whatHappens).toContainText("The agent leads: it plans the work, hands out each piece by the rules below, checks what comes back, and commits.");
    await expect(whatHappens, "What happens follows the unsaved Takes").toContainText(`Implementer (${workerName}) gets every change of more than 5 lines. The agent makes changes of up to 5 lines itself.`);
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog.locator(".saved")).toHaveText("Saved");
    await expect(row.locator(".plugin-summary")).toHaveText("Delegation: Fixed rules · Time limit: None · Scout, Implementer, Reviewer, and Advisor");
    await dialog.getByRole("button", { name: "Close" }).click();
    const summary = (await helpers().conversationSettings(page)).locator('.conversation-plugin-row[data-plugin="delegate"] .conversation-plugin-summary');
    await expect(summary).toHaveText("Delegation: Fixed rules · Time limit: None · Scout, Implementer, Reviewer, and Advisor");
    await page.keyboard.press("Escape");

    await sendAndWait(page, "SAY Leading now.");
    expect(agentSaw()).toContain(`${LEAD_REMINDER}\n\nSAY Leading now.`);

    await delegate(conversationId, { role: "scout", title: "after leading", task: "SAY Scouted." });
    await expect.poll(agentSaw).toMatch(roleReply("Scout", "after leading", `${workerName} (Haiku)`));
    expect(agentSaw()).not.toMatch(new RegExp(`${escaped(LEAD_REMINDER)}\\s+Scout "after leading"`));
  });
});
