import { chromium, expect, test } from "@playwright/test";
import { resolve } from "node:path";

test("Claude streaming and Gemini conversation history can be recalled across providers", async () => {
  const extensionPath = resolve("build/chrome-mv3-prod");
  const context = await chromium.launchPersistentContext("", {
    channel: "chromium",
    headless: true,
    args: [`--load-extension=${extensionPath}`, `--disable-extensions-except=${extensionPath}`],
  });
  try {
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    await context.route(/^https?:/, route => route.abort());
    const control = await context.newPage();
    await control.goto(new URL("/tabs/onboarding.html", worker.url()).href);
    await control.evaluate(() => chrome.storage.local.set({ onboarding_completed: true }));

    const gemini = await context.newPage();
    const geminiUrl = "https://gemini.google.com/app/fixture";
    const geminiAnswer = "The opalescent mineral is labradorite.";
    await gemini.route(geminiUrl, route => route.fulfill({
      contentType: "text/html",
      body: `<main><infinite-scroller data-test-id="chat-history-container">
        <div id="18"><p class="query-text-line">Identify the sample.</p>
          <div id="model-response-message-contentr_18">${geminiAnswer}</div>
        </div></infinite-scroller>
        <form><rich-textarea><div class="ql-editor" contenteditable="true"></div></rich-textarea>
        <div class="model-picker-container"></div><div class="input-buttons-wrapper-bottom"><button>Send</button></div></form></main>`,
    }));
    await gemini.goto(geminiUrl);

    const claude = await context.newPage();
    const claudeUrl = "https://claude.ai/chat/fixture";
    const completionUrl = "https://claude.ai/api/organizations/test/chat_conversations/fixture/completion";
    const claudeAnswer = "The turquoise pigment is malachite.";
    await claude.route(claudeUrl, route => route.fulfill({
      contentType: "text/html",
      body: '<form><div class="ProseMirror" contenteditable="true"></div><button data-testid="model-selector-dropdown">Model</button></form>',
    }));
    await claude.route(completionUrl, route => route.fulfill({
      contentType: "text/event-stream",
      body: ["The turquoise ", "pigment is malachite."].map(text =>
        `event: content_block_delta\ndata: ${JSON.stringify({type: "content_block_delta", delta: {type: "text_delta", text}})}\n\n`
      ).join("") + 'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    }));
    await claude.goto(claudeUrl);
    await claude.waitForFunction(() => "__aiMemoryIntercepted" in window.fetch);
    await claude.evaluate(async url => {
      const response = await fetch(url, { method: "POST", body: JSON.stringify({ prompt: "Identify the pigment." }) });
      await response.text();
    }, completionUrl);

    const stored = () => control.evaluate(async () => {
      const result = await chrome.runtime.sendMessage({type: "QUERY_RECORDS", payload: {filters: {}}});
      return result.payload.records.map((r: { sessionId: string; role: string; content: string }) =>
        [r.sessionId, r.role, r.content]);
    });
    const expected = [
      ["google:fixture", "user", "Identify the sample."],
      ["google:fixture", "assistant", geminiAnswer],
      ["anthropic:fixture", "user", "Identify the pigment."],
      ["anthropic:fixture", "assistant", claudeAnswer],
    ];
    await expect.poll(stored).toEqual(expect.arrayContaining(expected));

    const geminiEditor = gemini.locator(".ql-editor");
    await geminiEditor.fill("turquoise");
    await gemini.getByRole("button", {name: "Recall", exact: true}).click();
    await expect(geminiEditor).toContainText(claudeAnswer);

    const claudeEditor = claude.locator(".ProseMirror");
    await claudeEditor.fill("opalescent");
    await claude.getByRole("button", {name: "Recall", exact: true}).click();
    await expect(claudeEditor).toContainText(geminiAnswer);

    await control.evaluate(() => chrome.runtime.sendMessage({type: "DELETE_RECORD", payload: {recordId: "model-response-message-contentr_18"}}));
    await expect.poll(stored).toHaveLength(3);
    await gemini.reload();
    await expect.poll(stored).toEqual(expect.arrayContaining(expected));
    expect(await stored()).toHaveLength(4);

    // Gemini sometimes pauses between streamed chunks after its first draft has settled.
    const finalAnswer = geminiAnswer + " The specimen comes from Labrador.";
    await gemini.locator("#model-response-message-contentr_18").evaluate((node, text) => {
      node.append(document.createTextNode(text));
    }, " The specimen comes from Labrador.");
    await expect.poll(stored).toEqual(expect.arrayContaining([
      ["google:fixture", "assistant", finalAnswer],
    ]));
    expect(await stored()).toHaveLength(4);
  } finally {
    await context.close();
  }
});
