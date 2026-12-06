import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";
import { resolve } from "node:path";

const extensionPath = resolve("build/chrome-mv3-prod");
const memory = "Lighthouse paint is ultramarine blue.";
const query = "lighthouse";
const hosts = [
  {
    name: "ChatGPT",
    url: "https://chatgpt.com/",
    editor: '<div id="prompt-textarea" contenteditable="true"></div>',
    toolbar: '<button type="button" data-testid="send-button">Send</button>',
  },
  {
    name: "ChatGPT responsive composer",
    url: "https://chatgpt.com/",
    editor: '<textarea id="mobile-composer-prompt" name="prompt"></textarea>',
    toolbar: '<button type="button" name="composer-expanded">Expand</button>',
  },
  {
    name: "Claude",
    url: "https://claude.ai/new",
    editor: '<div class="ProseMirror" contenteditable="true"></div>',
    toolbar: '<button data-testid="model-selector-dropdown">Model</button><span><button class="h-8 rounded-lg overflow-hidden">Mic</button></span>',
  },
  {
    name: "Gemini",
    url: "https://gemini.google.com/app",
    editor: '<rich-textarea><div contenteditable="true" class="ql-editor"></div></rich-textarea>',
    toolbar: '<div class="model-picker-container"></div><div><div class="input-buttons-wrapper-bottom"><button>Send</button></div></div>',
  },
  {
    name: "Grok",
    url: "https://grok.com/",
    editor: '<div class="tiptap ProseMirror" contenteditable="true"></div>',
    toolbar: '<div class="rounded-full overflow-hidden shrink-0"><button><svg class="lucide-mic"></svg></button></div>',
  },
  {
    name: "Perplexity",
    url: "https://www.perplexity.ai/",
    editor: '<div data-lexical-editor="true" contenteditable="true"></div>',
    toolbar: '<button aria-label="Choose a model"></button><button aria-label="Dictation"></button>',
  },
];

let context: BrowserContext;
let extension: Page;

test.beforeAll(async () => {
  context = await chromium.launchPersistentContext("", {
    channel: "chromium",
    headless: true,
    args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`],
  });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  extension = await context.newPage();
  await extension.goto(new URL("/tabs/onboarding.html", worker.url()).href);
  // Keep all provider pages and the optional remote embedding model offline.
  // The real service worker imports into IndexedDB and retrieves the record via BM25.
  await context.route(/^https?:/, route => route.abort());
  const result = await extension.evaluate(async (content) => {
    await chrome.storage.local.set({ onboarding_completed: true });
    return chrome.runtime.sendMessage({
      type: "IMPORT_MEMORIES",
      payload: { records: [{
        id: "e2e-lighthouse", sessionId: "openai:e2e", provider: "openai", role: "user",
        content, createdAt: Date.now(), timestamp: Date.now(),
      }] },
    });
  }, memory);
  expect(result.payload).toMatchObject({ success: true, count: 1 });
});

test.afterAll(async () => { await context?.close(); });

for (const host of hosts) {
  test(`${host.name} restores Recall after a composer remount and inserts a stored memory`, async () => {
    const page = await context.newPage();
    try {
      const composer = `<form>${host.editor}<div role="toolbar">${host.toolbar}</div></form>`;
      await page.route(host.url, route => route.fulfill({ contentType: "text/html", body: `<main>${composer}</main>` }));
      await page.goto(host.url);
      const recall = page.locator("form").getByRole("button", { name: "Recall", exact: true });
      await expect(recall).toBeVisible();
      await page.locator("main").evaluate((main, html) => { main.innerHTML = html; }, composer);
      await expect(recall).toHaveCount(1);
      await expect(recall).toBeVisible();
      if (host.name === "Perplexity") {
        // Lexical handles synthetic paste events in the page world.
        await page.locator("[data-lexical-editor]").evaluate(editor => {
          editor.addEventListener("paste", event => {
            event.preventDefault();
            document.execCommand("insertText", false, (event as ClipboardEvent).clipboardData!.getData("text/plain"));
          });
        });
      }
      const editor = page.locator("form [contenteditable], form textarea");
      await editor.fill(query);
      await recall.click();
      if (await editor.evaluate(el => el instanceof HTMLTextAreaElement)) {
        await expect(editor).toHaveValue(new RegExp(memory));
        await expect(editor).toHaveValue(/\[User Query\]\s+lighthouse$/);
      } else {
        await expect(editor).toContainText(memory);
        await expect(editor).toContainText("[User Query] " + query, { useInnerText: true });
      }
      await expect(recall).toBeEnabled();
      await page.getByTitle("Personal AI Memory", { exact: true }).click();
      const panel = page.getByRole("dialog", { name: "AI Memory panel" });
      await expect(panel).toBeVisible();
      await panel.getByRole("button", { name: "Close panel" }).click();
      await expect(panel).toBeHidden();
    } finally {
      await page.close();
    }
  });
}

test("Claude captures a history request after navigating from /new without reloading", async () => {
  const page = await context.newPage();
  const start = "https://claude.ai/new";
  const historyUrl = "https://claude.ai/api/organizations/test/chat_conversations/fixture?tree=True";
  const content = "An offline Claude history message.";
  try {
    await page.route(start, route => route.fulfill({ contentType: "text/html", body: "<main>New chat</main>" }));
    await page.route(historyUrl, route => route.fulfill({ json: {
      uuid: "fixture",
      chat_messages: [{ uuid: "fixture-message", sender: "human", text: content }],
    } }));
    await page.goto(start);
    await expect(page.getByTitle("Personal AI Memory", { exact: true })).toBeVisible();
    await page.waitForFunction(() => "__aiMemoryIntercepted" in window.fetch);
    await page.evaluate(async url => {
      history.pushState({}, "", "/chat/fixture");
      await (await fetch(url)).json();
    }, historyUrl);
    await expect.poll(async () => {
      const result = await extension.evaluate(() => chrome.runtime.sendMessage({ type: "EXPORT_MEMORIES" }));
      return result.payload.envelope.payload;
    }).toEqual(expect.arrayContaining([expect.objectContaining({
      id: "fixture-message", provider: "anthropic", role: "user", sessionId: "anthropic:fixture", content,
    })]));
  } finally {
    await page.close();
  }
});

test("ChatGPT recaptures a deleted memory when the conversation is reopened in the same tab", async () => {
  const page = await context.newPage();
  const url = "https://chatgpt.com/c/10000000-abcd-1234-abcd-100000000001";
  const messageId = "revisit-fixture";
  const conversation = `<main><article data-testid="conversation-turn-1">
    <div data-message-id="${messageId}" data-message-author-role="user">A saved draft</div>
    </article><form><textarea id="prompt-textarea"></textarea></form></main>`;
  const count = () => extension.evaluate(async id => {
    const result = await chrome.runtime.sendMessage({ type: "QUERY_RECORDS", payload: { filters: {} } });
    return result.payload.records.filter((row: { id: string }) => row.id === id).length;
  }, messageId);
  try {
    await page.route(url, route => route.fulfill({ contentType: "text/html", body: conversation }));
    await page.goto(url);
    await expect.poll(count).toBe(1);
    await extension.evaluate(id => chrome.runtime.sendMessage({
      type: "DELETE_RECORD", payload: { recordId: id },
    }), messageId);
    await expect.poll(count).toBe(0);
    await page.evaluate(() => {
      history.pushState({}, "", "/");
      document.body.innerHTML = "<main></main>";
    });
    // Allow the content script to observe the navigation and the empty composer.
    await expect(page.getByRole("button", { name: "Recall", exact: true })).toHaveCount(0);
    await page.evaluate(() => new Promise<void>(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await page.evaluate(({ url, conversation }) => {
      history.pushState({}, "", url);
      document.body.innerHTML = conversation;
    }, { url, conversation });
    await expect.poll(count).toBe(1);
  } finally {
    await page.close();
  }
});

test("ChatGPT places Recall before Dictation and allows editing the result count", async () => {
  const page = await context.newPage();
  try {
    const url = "https://chatgpt.com/";
    await page.route(url, route => route.fulfill({
      contentType: "text/html",
      body: '<form><textarea id="prompt-textarea"></textarea><div role="toolbar"><button type="button" aria-label="Dictation (^D)">Mic</button></div></form>',
    }));
    await page.goto(url);
    const recall = page.getByRole("button", { name: "Recall", exact: true });
    const count = page.getByRole("spinbutton");
    await expect(recall).toBeVisible();
    await expect(page.getByRole("button", { name: "Dictation (^D)", exact: true })).toBeVisible();
    expect(await recall.evaluate(el => !!(el.compareDocumentPosition(
      document.querySelector('[aria-label^="Dictation"]')!,
    ) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
    await count.click();
    await expect(count).toBeFocused();
    await count.fill("7");
    await count.press("Tab");
    await page.reload();
    await expect(count).toHaveValue("7");
  } finally {
    await page.close();
  }
});

test("ChatGPT keeps empty-draft Recall between dictation and voice mode", async () => {
  const page = await context.newPage();
  try {
    await page.route("https://chatgpt.com/", route => route.fulfill({
      contentType: "text/html",
      body: `<meta charset="utf-8"><form><textarea id="mobile-composer-prompt" name="prompt"></textarea>
        <div data-testid="typed-slot"><button name="composer-expanded">Expand</button><button>Send</button></div>
        <div role="toolbar" style="display:flex;align-items:center">
          <span><button type="button" aria-label="開始聽寫">Mic</button></span>
          <span><a href="/?mode=voice">Voice</a></span>
        </div></form>`,
    }));
    await page.goto("https://chatgpt.com/");
    const toolbar = page.getByRole("toolbar");
    const count = toolbar.getByRole("spinbutton");
    const recall = toolbar.getByRole("button", { name: "Recall" });
    const editor = page.locator("textarea");
    await expect(recall).toBeVisible();
    const micBox = (await toolbar.getByLabel("開始聽寫").boundingBox())!;
    const countBox = (await count.boundingBox())!;
    const recallBox = (await recall.boundingBox())!;
    const voiceBox = (await toolbar.getByRole("link").boundingBox())!;
    expect(countBox.x).toBeGreaterThanOrEqual(micBox.x + micBox.width);
    expect(voiceBox.x).toBeGreaterThanOrEqual(recallBox.x + recallBox.width);
    expect(Math.abs(countBox.y + countBox.height / 2 - micBox.y - micBox.height / 2)).toBeLessThan(2);
    await editor.fill("hello");
    await expect(page.getByTestId("typed-slot").getByRole("button", { name: "Recall" })).toBeVisible();
    await editor.fill("");
    await expect(recall).toBeVisible();
    await expect(page.getByRole("button", { name: "Recall" })).toHaveCount(1);
  } finally {
    await page.close();
  }
});
