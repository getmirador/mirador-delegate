import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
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

/** What the agent hears before each message the user sends once the profile leads, with all four roles set and the Implementer's With Lead at Changes beyond 5 lines. */
const LEAD_REMINDER =
  "Delegate (lead and delegate): send searches that take reading more than three files to a scout; every change of more than five lines, however mechanical, to the implementer; every diff to the reviewer before you commit; a hard call to the advisor. Make a change of up to five lines yourself. Check what comes back before building on it.";

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The heading of a role's reply: the role, the task's label, the conversation, and what it ran on. */
const roleReply = (role: string, label: string, ranOn: string) => new RegExp(`${role} "${escaped(label)}" \\(conversation [0-9a-f-]+, on ${escaped(ranOn)}\\) finished\\.`);

test("delegate supports ad-hoc tasks, configured Scout, Implementer, Reviewer and Advisor roles with profile and conversation overrides, and Lead and delegate", async ({ page }) => {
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

  await test.step("ad-hoc delegation returns at once, nests in the sidebar, and steers replies into a running turn", async () => {
    const started = await delegate(conversationId, { profile: workerName, task });
    expect(started).toMatch(/^Started conversation [0-9a-f-]+ on worker\./m);
    delegatedId = started.match(/^Started conversation ([0-9a-f-]+) on/m)![1]!;
    await expect(page.locator(`.sidebar li[data-reorder-id="${conversationId}"]`).getByRole("button", { name: "1 delegated" })).toBeVisible();

    const heading = new RegExp(`The task "${escaped(task)}" delegated to ${workerName}.*? \\(conversation ${delegatedId}\\) finished\\.`);
    await expect.poll(agentSaw).toMatch(heading);
    const delivered = agentSaw().slice(agentSaw().search(heading));
    expect(delivered).toContain("Its agent's last message:\n\nFound 3 callers.");
    const fromDelegate = page.locator(".timeline-entry:visible", { has: page.locator(".author", { hasText: "From Delegate" }) });
    await expect(fromDelegate).toContainText(`The task "${task}" delegated to ${workerName}`);
    await expect(page).toHaveTitle("Mirador");

    const badge = page.locator(".chat-header:visible .badge");
    await helpers().sendMessage(page, "REPLY STEERED the review");
    await expect(page.locator(".timeline:visible")).toContainText("Starting on the review");
    await expect(badge).not.toHaveText("idle");

    await delegate(conversationId, { profile: workerName, task });
    await expect(page.locator(".timeline:visible")).toContainText(`Also The task "${task}" delegated to ${workerName}`, { timeout: 60_000 });
    await expect(badge).toHaveText("idle");
  });

  await test.step("invalid profile and nested delegation return clear errors", async () => {
    const error = await delegate(conversationId, { profile: "nope", task });
    expect(error).toMatch(/^There is no profile named nope; the profiles are .*\.$/);
    const refused = await delegate(delegatedId, { profile: workerName, task });
    expect(refused).toContain("can't start another");
    const unset = await delegate(conversationId, { role: "advisor", task });
    expect(unset).toContain("No profile is set for Advisor in Delegate");
    expect(await delegate(conversationId, { role: "implementer", task })).toContain("No profile is set for Implementer in Delegate");
    expect(await helpers().canvasToolNames(host, conversationId)).not.toContain("delegate");
  });

  await test.step("configuring the roles in Profiles supports model, effort, and this-profile choices, and puts delegate straight into the tool list", async () => {
    const dialog = await helpers().openProfiles(page);
    await dialog.locator(".profile-list li", { hasText: delegatorName }).click();
    await helpers().openProfileTab(dialog, "Plugins");
    const row = await helpers().openPluginRow(dialog, "Delegate");

    expect(await row.locator("[data-group]").evaluateAll((groups) => groups.map((group) => group.getAttribute("data-group")))).toEqual(["scout", "implementer", "reviewer", "advisor"]);
    const scout = row.locator('[data-group="scout"]');
    const implementer = row.locator('[data-group="implementer"]');
    const advisor = row.locator('[data-group="advisor"]');
    const reviewer = row.locator('[data-group="reviewer"]');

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

    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog.locator(".saved")).toHaveText("Saved");
    await expect(row.locator(".plugin-summary")).toHaveText(
      `Scout: ${workerName} (haiku · Searches beyond 3 files) · Implementer: ${workerName} (Changes to 2+ files) · Reviewer: ${delegatorName} (opus · low · Every commit) · Advisor: ${workerName} (opus · high) · Delegation: When it helps`,
    );
    await dialog.getByRole("button", { name: "Close" }).click();
    await expect.poll(() => helpers().canvasToolNames(host, conversationId)).toContain("delegate");
  });

  await test.step("each role runs on its configured profile, model, and effort, and its reply names the task", async () => {
    const direct = (input: Record<string, unknown>) => helpers().callCanvasTool(host, conversationId, "delegate", input);
    expect(await direct({ role: "scout", title: "find callers", task: "CHOICES" })).toMatch(/^Started scout conversation [0-9a-f-]+ on worker\./);
    await expect.poll(agentSaw).toMatch(roleReply("Scout", "find callers", `${workerName} (Haiku)`));
    await expect.poll(agentSaw).toContain("On model haiku, ");

    expect(await direct({ role: "implementer", title: "add a guard", task: "SAY Added the guard." })).toMatch(/^Started implementer conversation [0-9a-f-]+ on worker\./);
    await expect.poll(agentSaw).toMatch(/Implementer "add a guard" \(conversation [0-9a-f-]+, on worker.*?\) finished\. Read its diff/);
    expect(agentSaw()).toContain("An agent in another conversation handed you this implementation task.");

    expect(await delegate(conversationId, { role: "reviewer", title: "check diff", task: "CHOICES" })).toMatch(
      new RegExp(`^Started reviewer conversation [0-9a-f-]+ on ${delegatorName}\\.`),
    );
    await expect.poll(agentSaw).toMatch(roleReply("Reviewer", "check diff", `${delegatorName} (Opus, low effort)`));
    await expect.poll(agentSaw).toContain("On model opus, mode default, effort low.");

    expect(await delegate(conversationId, { role: "advisor", title: "lock design", task: "CHOICES" })).toMatch(/^Started advisor conversation [0-9a-f-]+ on worker\./);
    await expect.poll(agentSaw).toMatch(roleReply("Advisor", "lock design", `${workerName} (Opus, high effort)`));
    await expect.poll(agentSaw).toContain("On model opus, mode default, effort high.");
  });

  await test.step("overriding a role in the conversation settings Delegate side panel applies immediately and resets cleanly", async () => {
    const panel = await helpers().conversationPluginSettings(page, "Delegate");
    await panel.getByLabel("Advisor · Effort", { exact: true }).selectOption({ label: "Low" });
    const settings = await helpers().conversationSettings(page);
    await expect(settings.locator('.conversation-plugin-row[data-plugin="delegate"] .conversation-plugin-override-badge')).toHaveText("1 overridden");

    expect(await delegate(conversationId, { role: "advisor", task: "CHOICES" })).toMatch(/^Started advisor conversation [0-9a-f-]+ on worker\./);
    await expect.poll(agentSaw).toMatch(roleReply("Advisor", "CHOICES", `${workerName} (Opus, low effort)`));

    await panel.getByRole("button", { name: "Reset to profile" }).click();
    await expect(settings.locator('.conversation-plugin-row[data-plugin="delegate"] .conversation-plugin-override-badge')).toHaveCount(0);
    await page.keyboard.press("Escape");
  });

  await test.step("Lead and delegate puts a reminder of each role's With Lead share before each message the user sends, and not before a delegated task's reply", async () => {
    await sendAndWait(page, "SAY Before leading.");
    expect(agentSaw()).not.toContain(`${LEAD_REMINDER}\n\nSAY Before leading.`);

    const dialog = await helpers().openProfiles(page);
    await dialog.locator(".profile-list li", { hasText: delegatorName }).click();
    await helpers().openProfileTab(dialog, "Plugins");
    const row = await helpers().openPluginRow(dialog, "Delegate");
    await row.getByLabel("Profile Delegation").selectOption({ label: "Lead and delegate" });
    await row.locator('[data-group="implementer"]').getByLabel("Profile Implementer · With Lead").selectOption({ label: "Changes beyond 5 lines" });
    await dialog.getByRole("button", { name: "Save" }).click();
    await expect(dialog.locator(".saved")).toHaveText("Saved");
    await expect(row.locator(".plugin-summary")).toContainText(`Implementer: ${workerName} (Changes beyond 5 lines)`);
    await expect(row.locator(".plugin-summary")).toContainText("Delegation: Lead and delegate");
    await dialog.getByRole("button", { name: "Close" }).click();

    await sendAndWait(page, "SAY Leading now.");
    expect(agentSaw()).toContain(`${LEAD_REMINDER}\n\nSAY Leading now.`);

    await delegate(conversationId, { role: "scout", title: "after leading", task: "SAY Scouted." });
    await expect.poll(agentSaw).toMatch(roleReply("Scout", "after leading", `${workerName} (Haiku)`));
    expect(agentSaw()).not.toMatch(new RegExp(`${escaped(LEAD_REMINDER)}\\s+Scout "after leading"`));
  });
});
