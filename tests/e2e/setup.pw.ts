import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";
import { resolve } from "node:path";

const extensionPath = resolve("build/chrome-mv3-prod");
const claudeUrl = "https://claude.ai/new";
const historyUrl = "https://claude.ai/api/organizations/fixture/chat_conversations/setup?tree=True";
let context: BrowserContext;
let setup: Page;
let claude: Page;

test.beforeEach(async () => {
  context = await chromium.launchPersistentContext("", {
    channel: "chromium",
    headless: true,
    locale: "en-US",
    args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`],
  });
  await context.route(/^https?:/, route => route.abort());
  // Use the actual onboarding tab opened on installation.
  await expect.poll(() => context.pages().some(p => p.url().endsWith("/tabs/onboarding.html"))).toBe(true);
  setup = context.pages().find(p => p.url().endsWith("/tabs/onboarding.html"))!;
  claude = await context.newPage();
  await claude.route(claudeUrl, route => route.fulfill({
    contentType: "text/html",
    body: '<main><form><div class="ProseMirror" contenteditable="true"></div><div><button data-testid="model-selector-dropdown" type="button">Model</button></div></form></main>',
  }));
  await claude.goto(claudeUrl);
  await setup.getByRole("button", { name: "Get started" }).click();
  await expect(claude.getByText("2 / 4", { exact: true })).toBeVisible();
});

test.afterEach(async () => { await context?.close(); });

async function expectRecallStep() {
  await expect(setup.getByRole("heading", { name: /Try Recall now/ })).toBeVisible();
  await expect(claude.getByText("3 / 4", { exact: true })).toBeVisible();
}

for (const surface of ["setup tab", "overlay"]) {
  test(`Next on the ${surface} advances both views and progress survives reload`, async () => {
    const view = surface === "setup tab" ? setup : claude;
    await view.getByRole("button", { name: "Next", exact: true }).click();
    await expectRecallStep();
    await Promise.all([setup.reload(), claude.reload()]);
    await expectRecallStep();
    const state = await setup.evaluate(() => chrome.storage.local.get(["onboarding_first_memory_saved", "onboarding_completed"]));
    expect(state.onboarding_first_memory_saved).toBeFalsy();
    expect(state.onboarding_completed).toBeFalsy();
    await view.getByRole("button", { name: "Next", exact: true }).click();
    await expect(setup.getByRole("heading", { name: /Your AI memory system is live/ })).toBeVisible();
    await expect(claude.getByText("4 / 4", { exact: true })).toBeVisible();
    await setup.reload();
    await expect(setup.getByRole("heading", { name: /Your AI memory system is live/ })).toBeVisible();
    const completed = await setup.evaluate(() => chrome.storage.local.get(["onboarding_first_recall_used", "onboarding_completed"]));
    expect(completed.onboarding_first_recall_used).toBeFalsy();
    expect(completed.onboarding_completed).toBe(true);
  });
}

test("Saving the first memory and recalling it advances onboarding automatically", async () => {
  await claude.route(historyUrl, route => route.fulfill({ json: {
    uuid: "setup",
    chat_messages: [{ uuid: "setup-message", sender: "human", text: "My lighthouse is red." }],
  } }));
  await claude.waitForFunction(() => "__aiMemoryIntercepted" in window.fetch);
  await claude.evaluate(async url => {
    history.pushState({}, "", "/chat/setup");
    await (await fetch(url)).json();
  }, historyUrl);
  await expectRecallStep();
  await claude.locator(".ProseMirror").fill("lighthouse");
  await claude.getByRole("button", { name: "Recall", exact: true }).click();
  await expect(claude.locator(".ProseMirror")).toContainText("My lighthouse is red.");
  await expect(setup.getByRole("heading", { name: /Your AI memory system is live/ })).toBeVisible();
  await expect(claude.getByText("4 / 4", { exact: true })).toBeVisible();
});
