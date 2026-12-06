import { chromium, expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { resolve } from "node:path";

const extensionPath = resolve("build/chrome-mv3-prod");
const site = "https://chatgpt.com/";
let context: BrowserContext;
let page: Page;
let controls: Page;
let panel: Locator;

test.beforeEach(async () => {
  context = await chromium.launchPersistentContext("", {
    channel: "chromium", headless: true, locale: "en-US", colorScheme: "light",
    args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`],
  });
  await context.route(/^https?:/, route => route.abort());
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  controls = await context.newPage();
  await controls.goto(new URL("/tabs/onboarding.html", worker.url()).href);
  await controls.evaluate(() => chrome.storage.local.set({ onboarding_completed: true, "ai-memory-theme": "light" }));
  page = await context.newPage();
  await page.route(site, route => route.fulfill({ contentType: "text/html", body: "<main></main>" }));
  await page.goto(site);
  await page.getByTitle("Personal AI Memory", { exact: true }).click();
  panel = page.getByRole("dialog", { name: "AI Memory panel" });
});
test.afterEach(async () => { await context?.close(); });

async function seedMemories() {
  const result = await controls.evaluate(() => chrome.runtime.sendMessage({
    type: "IMPORT_MEMORIES", payload: { records: [
      { id: "one", sessionId: "openai:first", provider: "openai", role: "user", content: "A violet lighthouse", timestamp: 1000, createdAt: 1000 },
      { id: "two", sessionId: "xai:second", provider: "xai", role: "assistant", content: "An amber airplane", timestamp: 2000, createdAt: 2000 },
    ] },
  }));
  expect(result.payload.count).toBe(2);
}
async function visibleMemories() {
  return controls.evaluate(async () => (await chrome.runtime.sendMessage({
    type: "QUERY_RECORDS", payload: { filters: {} },
  })).payload.records.map((r: { id: string }) => r.id));
}

test("memory list filters, searches, sorts, copies and deletes a single record", async () => {
  await seedMemories();
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: site });
  await panel.getByRole("button", { name: "View memory list" }).click();
  const sessions = panel.locator("button[aria-expanded]");
  await expect(sessions.first()).toContainText("xai:second");
  await panel.getByRole("button", { name: "Newest first" }).click();
  await expect(sessions.first()).toContainText("openai:first");
  await panel.getByRole("button", { name: "Grok", exact: true }).click();
  await expect(sessions).toHaveCount(1);
  await expect(sessions).toContainText("xai:second");
  await panel.getByRole("button", { name: "All", exact: true }).click();
  await panel.getByPlaceholder("Search memories…").fill("VIOLET");
  await expect(sessions).toHaveCount(1);
  await expect(panel.getByText("A violet lighthouse", { exact: true })).toBeVisible();
  await panel.getByTitle("Copy", { exact: true }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("A violet lighthouse");
  await panel.getByTitle("Delete", { exact: true }).click();
  await expect.poll(visibleMemories).toEqual(["two"]);
  await expect(panel.getByText("No memories match your search")).toBeVisible();
});

test("prompt folders persist favorites, accept drag and drop and support inline prompts", async () => {
  const favorite = "Write a lighthouse summary";
  const inline = "Give three examples";
  await panel.getByPlaceholder("Write your prompt here…").fill(favorite);
  await panel.getByRole("button", { name: "Save", exact: true }).click();
  await panel.getByRole("button", { name: "Prompt Folders" }).click();
  await panel.getByPlaceholder("Folder name…").fill("Writing");
  await panel.getByPlaceholder("Folder name…").press("Enter");
  const folder = panel.getByTitle("Add to folder", { exact: true });
  await panel.locator('[draggable="true"]').filter({ hasText: favorite }).last().dragTo(folder);
  await expect(folder.getByText(favorite, { exact: true })).toBeVisible();
  await folder.getByRole("button", { name: "Add prompt here" }).click();
  await folder.getByPlaceholder("Write your prompt here…").fill(inline);
  await folder.getByRole("button", { name: "Save", exact: true }).click();
  await expect(folder.getByText(inline, { exact: true })).toBeVisible();
  await folder.getByText(inline, { exact: true }).locator('xpath=ancestor::*[@draggable="true"][1]').getByTitle("Add to favorites").click();
  await page.reload();
  await expect(folder.getByText(favorite, { exact: true })).toBeVisible();
  await expect(folder.getByText(inline, { exact: true })).toBeVisible();
  await folder.getByText(inline, { exact: true }).locator('xpath=ancestor::*[@draggable="true"][1]').getByTitle("Delete").click();
  await expect(folder.getByText(inline, { exact: true })).toHaveCount(0);
  await folder.getByTitle("Delete").first().click();
  await expect(panel.getByText("No folders yet")).toBeVisible();
});

test("language and theme persist; deleting all memories requires confirmation", async () => {
  await seedMemories();
  await panel.getByTitle("Dark", { exact: true }).click();
  await panel.getByTitle("Language", { exact: true }).selectOption("zh-TW");
  await page.reload();
  await expect(panel.getByRole("button", { name: "查看記憶列表" })).toBeVisible();
  expect(await controls.evaluate(async () => (await chrome.storage.local.get("ai-memory-theme"))["ai-memory-theme"])).toBe("dark");
  await panel.locator("select").selectOption("en");
  await panel.getByTitle("Settings", { exact: true }).click();
  const deleteAll = panel.getByText("Delete all memories", { exact: true }).locator("../..").getByRole("button");
  await deleteAll.click();
  await panel.getByRole("button", { name: "Cancel" }).click();
  expect(await visibleMemories()).toHaveLength(2);
  await deleteAll.click();
  await panel.getByRole("button", { name: "Delete all", exact: true }).click();
  await expect(panel.getByText("✓ All memories deleted")).toBeVisible();
  await expect.poll(visibleMemories).toHaveLength(0);
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
});

test("library search and provider filters reach memories older than the first page", async () => {
  await controls.evaluate(() => chrome.runtime.sendMessage({
    type: "IMPORT_MEMORIES", payload: { records: Array.from({ length: 64 }, (_, i) => ({
      id: "archive-" + i, provider: i === 0 ? "xai" : "openai",
      sessionId: i === 0 ? "xai:archive" : "openai:recent-" + i, role: "user",
      content: i === 0 ? "Original violet ledger" : "Later topic " + i,
      createdAt: i + 1, timestamp: i + 1,
    })) },
  }));
  await panel.getByRole("button", { name: "View memory list" }).click();
  const search = panel.getByPlaceholder("Search memories…");
  await search.fill("violet ledger");
  await expect(panel.getByText("Original violet ledger", { exact: true })).toBeVisible();
  await search.fill("");
  await panel.getByRole("button", { name: "Grok", exact: true }).click();
  await expect(panel.getByRole("button", { name: "xai:archive" })).toBeVisible();
  await panel.getByRole("button", { name: "All", exact: true }).click();
  await panel.getByRole("button", { name: "Newest first" }).click();
  await expect(panel.locator("button[aria-expanded]").first()).toContainText("xai:archive");
});
