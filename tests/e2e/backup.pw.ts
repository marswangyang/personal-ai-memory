import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const formats = [
  { label: "ChatGPT (conversations.json)", provider: "openai", file: [{ id: "a", title: "A", mapping: {
    node: { message: { id: "a1", author: { role: "user" }, content: { parts: ["Amber"], content_type: "text" }, status: "finished_successfully" } },
  } }] },
  { label: "Claude (conversations.json)", provider: "anthropic", file: [{ uuid: "b", chat_messages: [
    { uuid: "b1", sender: "human", text: "Beryl" },
  ] }] },
  { label: "Gemini (Google Takeout JSON)", provider: "google", file: [
    { header: "Gemini Apps", time: "2026-01-01T00:00:00Z", title: "Prompted Citrine" },
  ] },
  { label: "Grok (prod-grok-backend.json)", provider: "xai", file: { conversations: [
    { conversation: { id: "d" }, responses: [{ response: { _id: "d1", sender: "human", message: "Diamond" } }] },
  ] } },
];

let context: BrowserContext;
let page: Page;
let control: Page;

test.beforeEach(async () => {
  const ext = resolve("build/chrome-mv3-prod");
  context = await chromium.launchPersistentContext("", {
    channel: "chromium", headless: true, locale: "en-US",
    args: [`--load-extension=${ext}`, `--disable-extensions-except=${ext}`],
  });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  control = await context.newPage();
  await control.goto(new URL("/tabs/onboarding.html", worker.url()).href);
  await control.evaluate(() => chrome.storage.local.set({ onboarding_completed: true }));
  await context.route(/^https?:/, route => route.abort());
  page = await context.newPage();
  await page.route("https://chatgpt.com/", route => route.fulfill({
    contentType: "text/html", body: '<main><form><textarea id="prompt-textarea"></textarea></form></main>',
  }));
  await page.goto("https://chatgpt.com/");
  await page.getByTitle("Personal AI Memory", { exact: true }).click();
});
test.afterEach(async () => { await context?.close(); });

async function upload(label: string, file: unknown) {
  const panel = page.getByRole("dialog", { name: "AI Memory panel" });
  await panel.getByRole("button", { name: "Import backup", exact: true }).click();
  const chooser = page.waitForEvent("filechooser");
  await panel.getByRole("button", { name: label, exact: true }).click();
  await (await chooser).setFiles({ name: "fixture.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(file)) });
}
const backup = () => control.evaluate(async () => (await chrome.runtime.sendMessage({ type: "EXPORT_MEMORIES" })).payload.envelope);

test("imports all four provider file formats through the panel and deduplicates reimports", async () => {
  for (const fmt of formats) {
    await upload(fmt.label, fmt.file);
    await expect.poll(async () => (await backup()).payload.map((r: { provider: string }) => r.provider)).toContain(fmt.provider);
  }
  await upload(formats[0].label, formats[0].file);
  await expect(page.getByText(/already imported|already exist|duplicate/i).first()).toBeVisible();
  expect((await backup()).payload).toHaveLength(4);
});

test("restores a prompt and folder backup even when there are no new memory rows", async () => {
  const prompts = [{ id: "p", text: "Sample", createdAt: 1 }];
  const folders = [{ id: "f", name: "Samples", promptIds: ["p"], createdAt: 1 }];
  await upload("AI Memory backup (.json)", { metadata: { app: "PersonalAIMemoryLayer", version: "1.2" }, payload: [], prompts, folders });
  await expect.poll(backup).toMatchObject({ payload: [], prompts, folders });
});

test("exports an actual downloadable backup of a provider import and reads it back", async () => {
  await upload(formats[1].label, formats[1].file);
  await expect.poll(async () => (await backup()).payload.length).toBe(1);
  // Chromium's native OS save dialog is unavailable in headless mode. Exercise
  // the supported download fallback in the extension's isolated content world.
  const session = await context.newCDPSession(page);
  const worlds: { id: number; origin: string }[] = [];
  session.on("Runtime.executionContextCreated", ({ context }) => worlds.push(context));
  await session.send("Runtime.enable");
  const world = worlds.find(item => item.origin.startsWith("chrome-extension://"));
  expect(world).toBeDefined();
  await session.send("Runtime.evaluate", {
    contextId: world!.id, expression: "window.showSaveFilePicker = undefined",
  });
  const download = page.waitForEvent("download", { timeout: 10000 });
  await page.getByRole("button", { name: "Export backup", exact: true }).click();
  const file = await download;
  const envelope = JSON.parse(await readFile((await file.path())!, "utf8"));
  expect(envelope.payload).toMatchObject([{ provider: "anthropic", content: "Beryl" }]);
  await control.evaluate(() => chrome.runtime.sendMessage({ type: "CLEAR_ALL_MEMORIES" }));
  await upload("AI Memory backup (.json)", envelope);
  await expect.poll(async () => (await backup()).payload).toMatchObject([{ provider: "anthropic", content: "Beryl" }]);
});
