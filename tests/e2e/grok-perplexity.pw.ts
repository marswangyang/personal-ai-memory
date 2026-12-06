import { chromium, expect, test } from "@playwright/test";
import { resolve } from "node:path";

const request = "What color is the lighthouse?";
const answer = "The lighthouse is painted ultramarine.";

const providers = [
  {
    name: "Grok", provider: "xai", origin: "https://grok.com",
    streamPath: "/rest/app-chat/conversations/new",
    historyPath: "/rest/app-chat/conversations/fixture/load-responses",
    streamType: "application/json",
    streamBody: [
      { result: { conversation: { conversationId: "fixture" } } },
      { result: { response: { userResponse: { responseId: "question", message: request } } } },
      { result: { response: { modelResponse: { responseId: "answer", message: answer } } } },
    ].map(part => JSON.stringify(part)).join(""),
    requestBody: { message: request },
    history: { responses: [
      { sender: "human", responseId: "question", message: request },
      { sender: "assistant", responseId: "answer", message: answer },
      { sender: "assistant", responseId: "earlier", message: "A message only present in history." },
    ] },
  },
  {
    name: "Perplexity", provider: "perplexity", origin: "https://www.perplexity.ai",
    streamPath: "/rest/sse/perplexity_ask", historyPath: "/rest/thread/fixture",
    streamType: "text/event-stream",
    streamBody: "data: " + JSON.stringify({
      context_uuid: "fixture", backend_uuid: "answer", uuid: "question", final_sse_message: true,
      blocks: [{ intended_usage: "ask_text_0_markdown", markdown_block: { answer } }],
    }) + "\n\nevent: end_of_stream\n\n",
    requestBody: { query_str: request, params: { frontend_uuid: "question" } },
    history: { status: "success", entries: [
      { context_uuid: "fixture", frontend_uuid: "question", backend_uuid: "answer", query_str: request,
        blocks: [{ intended_usage: "ask_text", markdown_block: { answer } }] },
      { context_uuid: "fixture", backend_uuid: "earlier",
        blocks: [{ intended_usage: "ask_text", markdown_block: { answer: "A message only present in history." } }] },
    ] },
  },
];

for (const host of providers) {
  test(host.name + " captures both live roles and fills gaps from thread history without duplicate turns", async () => {
    const extension = resolve("build/chrome-mv3-prod");
    const context = await chromium.launchPersistentContext("", {
      headless: true, channel: "chromium",
      args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
    });
    try {
      await context.route(/^https?:/, route => route.abort());
      const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
      const control = await context.newPage();
      await control.goto(new URL("/tabs/onboarding.html", worker.url()).href);
      const page = await context.newPage();
      await page.route(host.origin + "/", route => route.fulfill({ contentType: "text/html", body: "<main></main>" }));
      await page.route(host.origin + host.streamPath, route => route.fulfill({ contentType: host.streamType, body: host.streamBody }));
      await page.route(host.origin + host.historyPath, route => route.fulfill({ json: host.history }));
      await page.goto(host.origin);
      await page.waitForFunction(() => "__aiMemoryIntercepted" in window.fetch);
      await page.evaluate(async ({ path, body }) => {
        const response = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
        await response.text();
      }, { path: host.streamPath, body: host.requestBody });

      const records = () => control.evaluate(async session => {
        const result = await chrome.runtime.sendMessage({ type: "QUERY_RECORDS", payload: { filters: { sessionId: session } } });
        return result.payload.records.map((r: { role: string; content: string }) => [r.role, r.content]).sort();
      }, host.provider + ":fixture");
      const expected = [["assistant", answer], ["user", request]];
      await expect.poll(records).toEqual(expected);
      await page.evaluate(async path => { await (await fetch(path)).json(); }, host.historyPath);
      await expect.poll(records).toEqual([["assistant", "A message only present in history."], ...expected]);
    } finally {
      await context.close();
    }
  });
}

test("Perplexity keeps Recall in the localized action row as the draft changes", async () => {
  const extension = resolve("build/chrome-mv3-prod");
  const context = await chromium.launchPersistentContext("", {
    headless: true, channel: "chromium",
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  try {
    const page = await context.newPage();
    await context.route(/^https?:/, route => route.abort());
    const url = "https://www.perplexity.ai/";
    await page.route(url, route => route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<main class="relative"><div class="group/composer-row">
        <div role="textbox" contenteditable="true" data-lexical-editor></div>
        <div data-testid="actions" style="display:flex;align-items:center">
          <button aria-haspopup="menu">模型</button><button aria-label="聽寫">Mic</button>
          <button aria-label="使用語音模式">Voice</button>
        </div></div></main>`,
    }));
    await page.goto(url);
    const row = page.getByTestId("actions");
    const recall = row.getByRole("button", { name: "Recall" });
    const count = row.getByRole("spinbutton");
    const mic = row.getByLabel("聽寫");
    const editor = page.getByRole("textbox");
    await expect(recall).toBeVisible();
    const left = async (control: typeof mic) => (await control.boundingBox())!.x;
    expect(await left(mic)).toBeLessThan(await left(count));
    expect(await left(recall)).toBeLessThan(await left(row.getByLabel("使用語音模式")));
    await editor.fill("lighthouse");
    await expect.poll(async () => (await left(recall)) < (await left(mic))).toBe(true);
    await expect(row.locator("button").nth(1)).toHaveText("Recall");
    await editor.fill("");
    await expect(row.locator("button").nth(1)).toHaveText("Mic");
    await expect(page.getByRole("button", { name: "Recall" })).toHaveCount(1);
  } finally {
    await context.close();
  }
});
