import { expect, it, vi } from "vitest";

it("mounts one Recall control in the active composer as ChatGPT replaces its layout", async () => {
  document.body.innerHTML = `
    <form><div contenteditable="true" role="textbox"></div></form>
    <form hidden><div data-testid="composer-speech-button-container"></div></form>
    <form id="active"><textarea name="prompt-textarea"></textarea></form>`;
  const { config } = await import("../../../src/contents/chatgpt-injector");
  expect(config.matches).toEqual(expect.arrayContaining(["https://chatgpt.com/*", "https://chat.openai.com/*"]));
  const active = document.querySelector<HTMLFormElement>("#active")!;
  const buttonSelector = "#ai-memory-recall-btn";
  await vi.waitFor(() => expect(active.querySelector(buttonSelector)).toBeTruthy());
  const textarea = active.querySelector("textarea")!;
  textarea.value = "my question";
  const sendMessage = vi.fn((_message: unknown, callback?: (response: unknown) => void) => {
    callback?.({ payload: { results: [{ content: "remembered fact", score: 1 }] } });
    return Promise.resolve();
  });
  vi.stubGlobal("chrome", { ...chrome, runtime: { ...chrome.runtime, sendMessage } });
  active.querySelector<HTMLButtonElement>(buttonSelector)!.click();
  await vi.waitFor(() => expect(textarea.value).toContain("remembered fact"));
  expect(textarea.value).toContain("my question");
  expect(sendMessage).toHaveBeenCalledWith(
    { type: "SEARCH_MEMORIES", payload: { query: "my question", topK: 3 } }, expect.any(Function),
  );

  const next = document.createElement("form");
  next.innerHTML = '<div id="prompt-textarea" contenteditable="true"></div><div><button data-testid="send-button"></button></div>';
  active.hidden = true;
  document.body.append(next);
  await vi.waitFor(() => expect(next.querySelector(buttonSelector)).toBeTruthy());
  expect(document.querySelectorAll(buttonSelector)).toHaveLength(1);
  vi.unstubAllGlobals();
});
