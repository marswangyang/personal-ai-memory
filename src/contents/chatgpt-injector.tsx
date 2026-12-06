/**
 * ChatGPT Recall Button — Content Script
 *
 * Injects a "🧠 Recall" button adjacent to the ChatGPT composer send button.
 * On click, it:
 *   1. Extracts the current textarea text as the query.
 *   2. Sends SEARCH_MEMORIES to the background service worker.
 *   3. Formats top-k results as a RAG prompt.
 *   4. Overwrites the textarea using React's native value setter hack so the
 *      send button becomes active.
 */

import { conversationVisitStartedAt } from "../utils/conversation-visit";
import type { PlasmoCSConfig } from "plasmo";
import type {
  DomMessage,
  DomSyncResponse,
} from "../types/messages";
import { watchOnboardingStep3 } from "../utils/onboarding-highlight";
import { handleRecallClick as sharedHandleRecallClick } from "../utils/recall-helpers";
import { createRecallButton as sharedCreateRecallButton } from "../utils/recall-button";

export const config: PlasmoCSConfig = {
  matches: ["https://chatgpt.com/*", "https://chat.openai.com/*"],
};

const BUTTON_ID = "ai-memory-recall-btn";
const INPUT_ID = "ai-memory-recall-topk";
const DEFAULT_TOP_K = 3;

// ─── React Textarea Sync Hack ─────────────────────────────────────────────────
// React tracks input value through a synthetic event system. Setting
// element.value directly skips this and leaves the send button disabled.
// This hack uses the prototype's native setter (before React wraps it) so
// React's onChange fires correctly.

function setNativeValue(element: HTMLTextAreaElement, value: string): void {
  const nativeSetter = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype, "value",
  )?.set;
  nativeSetter?.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

// ─── Text Extraction & Injection ──────────────────────────────────────────────
// ChatGPT's composer has used both <textarea> (older) and
// <div contenteditable> (current). We handle both.

function isVisible(el: HTMLElement): boolean {
  return !el.closest('[hidden], [inert], [aria-hidden="true"]') &&
    (typeof el.checkVisibility !== "function" || el.checkVisibility({ visibilityProperty: true }));
}

function findEditor(): HTMLElement | undefined {
  // Prefer a named composer over other editable fields (e.g. a message editor).
  for (const selector of [
    'textarea#prompt-textarea, [contenteditable="true"]#prompt-textarea, textarea[name="prompt-textarea"]',
    'textarea#mobile-composer-prompt, form textarea[name="prompt"]',
    'form [contenteditable="true"][role="textbox"], form [contenteditable="true"].ProseMirror',
  ]) {
    const editor = Array.from(document.querySelectorAll<HTMLElement>(selector)).find(isVisible);
    if (editor) return editor;
  }
}

function getInputText(el: HTMLElement): string {
  if (el instanceof HTMLTextAreaElement) return el.value;
  // Contenteditable div — innerText preserves line breaks
  return (el as HTMLElement).innerText ?? el.textContent ?? "";
}

function injectText(el: HTMLElement, text: string): void {
  if (!el.isConnected || !isVisible(el)) return;
  if (el instanceof HTMLTextAreaElement) {
    setNativeValue(el, text);
    el.focus();
    el.setSelectionRange(text.length, text.length);
  } else if ((el as HTMLElement).isContentEditable) {
    // execCommand fires native DOM events that React's synthetic layer captures,
    // correctly activating the send button. It also handles undo history.
    el.focus();
    document.execCommand("selectAll", false, undefined);
    document.execCommand("insertText", false, text);
  }
}

// ─── Button Creation ──────────────────────────────────────────────────────────

function createRecallButton(editor: HTMLElement): HTMLElement {
  return sharedCreateRecallButton({
    buttonId: BUTTON_ID,
    inputId: INPUT_ID,
    defaultTopK: DEFAULT_TOP_K,
    onButtonClick: (btn) =>
      void sharedHandleRecallClick(btn, {
        buttonId: BUTTON_ID,
        inputId: INPUT_ID,
        defaultTopK: DEFAULT_TOP_K,
        getInputText: () => getInputText(editor),
        injectText: (text) => injectText(editor, text),
      }),
  });
}

// ─── Insertion Point Resolution ───────────────────────────────────────────────
// Resolve action slots inside the editor's own composer. ChatGPT can retain a
// hidden composer while rendering a replacement during SPA navigation.
function findInsertionPoint(editor: HTMLElement): { container: HTMLElement; before: Element | null } {
  const composer = editor.closest<HTMLElement>('form, [data-type="unified-composer"]') ?? editor.parentElement!;
  // The empty responsive composer exposes voice mode as a link. Its toolbar
  // labels are localized, but the voice-mode URL is the same in every locale.
  if (!getInputText(editor).trim()) {
    const voiceLink = Array.from(composer.querySelectorAll<HTMLAnchorElement>('a[href*="mode=voice"]'))
      .find(link => isVisible(link) && new URL(link.href).searchParams.get("mode") === "voice");
    if (voiceLink) {
      let voiceSlot: HTMLElement = voiceLink;
      while (voiceSlot.parentElement && voiceSlot.parentElement !== composer) {
        const row = voiceSlot.parentElement;
        const hasPrecedingButton = Array.from(row.querySelectorAll<HTMLButtonElement>("button")).some(
          button => button.id !== BUTTON_ID && isVisible(button) &&
            !voiceSlot.contains(button) && !!(button.compareDocumentPosition(voiceSlot) & Node.DOCUMENT_POSITION_FOLLOWING),
        );
        if (hasPrecedingButton) return { container: row, before: voiceSlot };
        voiceSlot = row;
      }
    }
  }

  const actionSlots = composer.querySelectorAll<HTMLElement>(
    '[data-testid="composer-speech-button-container"], [class~="[grid-area:trailing]"]',
  );
  for (const slot of actionSlots) {
    if (!isVisible(slot)) continue;
    if (slot.dataset.testid === "composer-speech-button-container") {
      return { container: slot.parentElement!, before: slot };
    }
    return { container: slot, before: slot.firstElementChild };
  }

  const actions = composer.querySelectorAll<HTMLElement>(
    '#composer-submit-button, button[name="composer-expanded"], [data-testid="send-button"], [data-testid="composer-speech-button"], ' +
    '[data-testid="voice-input-button"], button[aria-label="Start Voice"], ' +
    'button[aria-label="Send message"], button[aria-label="Send prompt"], button[aria-label="傳送訊息"], ' +
    'button[aria-label="送信"], button[aria-label^="Dictation"], button[aria-label="Dictate button"]',
  );
  for (const action of actions) {
    if (!isVisible(action)) continue;
    let slot = action;
    while (slot.parentElement && slot.parentElement !== composer && slot.parentElement.childElementCount === 1) {
      slot = slot.parentElement;
    }
    return { container: slot.parentElement!, before: slot };
  }

  // A composer can hydrate before its toolbar, or use unrecognised controls.
  return { container: composer, before: null };
}

// ─── Smart Sync Engine — DOM Scanner ─────────────────────────────────────────
// Runs ONCE per page load (including hard refresh) to capture historical messages
// that predate the network interceptor.  SPA navigations between conversations
// also trigger a re-scan because the URL changes and we treat each conversation
// URL as an independent "page".
//
// Algorithm:
//   1. Extract sessionId from URL (/c/<uuid>).
//   2. Scan all [data-testid^="conversation-turn-"] blocks.
//   3. Inside each turn, collect every [data-message-id] bubble.
//   4. Send the array to the background via DOM_SYNC.
//   5. Background deduplicates against IndexedDB and queues new items.

/** Extract the ChatGPT conversation UUID from the current URL. */
function extractSessionId(): string | null {
  const m = window.location.pathname.match(/\/c\/([0-9a-f-]{36})/i);
  return m ? `openai:${m[1]}` : null;
}

/**
 * Infer role from a conversation-turn block.
 * ChatGPT uses alternating turns: odd = user, even = assistant (0-indexed).
 * We rely on the data-testid suffix number rather than CSS classes since classes
 * are obfuscated and change with deployments.
 */
function inferRoleFromTurn(turnEl: Element): "user" | "assistant" {
  const testId = turnEl.getAttribute("data-testid") ?? "";
  const match = testId.match(/conversation-turn-(\d+)/);
  if (!match) return "user";
  // Turn numbers start at 1; odd = user (1,3,5…), even = assistant (2,4,6…)
  return parseInt(match[1], 10) % 2 === 1 ? "user" : "assistant";
}

/** Extract visible text from a message bubble, stripping code-block labels etc. */
function extractBubbleText(bubbleEl: Element): string {
  // ChatGPT wraps code blocks with a header bar (language label + copy button).
  // We strip only headers that sit inside <pre> ancestors to avoid accidentally
  // removing flex toolbars that are part of the actual message content.
  const clone = bubbleEl.cloneNode(true) as Element;
  clone
    .querySelectorAll('pre [class*="flex items-center"]')
    .forEach((el) => el.remove());
  return (
    (clone as HTMLElement).innerText?.trim() ?? clone.textContent?.trim() ?? ""
  );
}

/** Scan the current DOM and return all discovered DomMessage objects. */
function scanDomMessages(sessionId: string): DomMessage[] {
  const results: DomMessage[] = [];
  const pageTitle = document.title ?? "";
  const scannedAt = Date.now();

  // Each top-level conversation block
  const turnEls = document.querySelectorAll(
    '[data-testid^="conversation-turn-"]',
  );

  for (const turnEl of turnEls) {
    const testId = turnEl.getAttribute("data-testid") ?? "";
    const turnMatch = testId.match(/conversation-turn-(\d+)/);
    if (!turnMatch) continue;
    const turnIndex = parseInt(turnMatch[1], 10);
    const roleFromTurn = inferRoleFromTurn(turnEl);

    // Within each turn there may be multiple message bubbles (e.g. multi-part responses)
    const bubbles = turnEl.querySelectorAll("[data-message-id]");

    for (const bubble of bubbles) {
      const messageId = bubble.getAttribute("data-message-id");
      if (!messageId) continue;

      const content = extractBubbleText(bubble);
      if (!content) continue; // skip empty / image-only bubbles

      // The bubble's own role attribute overrides the turn-level inference when present
      const roleAttr = bubble.getAttribute("data-message-author-role");
      const role: "user" | "assistant" =
        roleAttr === "user" || roleAttr === "assistant"
          ? roleAttr
          : roleFromTurn;

      results.push({
        messageId,
        role,
        content,
        turnIndex,
        sessionId,
        pageTitle,
        scannedAt,
      });
    }
  }

  return results;
}

/** Send scanned messages to the background for deduplication + queuing. */
function sendDomSync(messages: DomMessage[]): void {
  if (!messages.length) return;

  chrome.runtime.sendMessage(
    {
      type: "DOM_SYNC",
      payload: {
        visitStartedAt: conversationVisitStartedAt(),
        messages,
        provider: "openai",
        url: window.location.href,
      },
    },
    (resp: DomSyncResponse | undefined) => {
      if (chrome.runtime.lastError) {
        console.warn(
          "[AI Memory] DOM_SYNC error:",
          chrome.runtime.lastError.message,
        );
        return;
      }
      const { queued = 0, skipped = 0 } = resp?.payload ?? {};
    },
  );
}

// ─── Sync Trigger Logic ───────────────────────────────────────────────────────
// Scan once on each visit, including SPA navigation back to the same chat.
// Cancel work scheduled by the previous route before inspecting the new DOM.
let scanSession: string | null = null;
let cancelScan: (() => void) | undefined;

function maybeScanCurrentConversation(): void {
  const sessionId = extractSessionId();
  if (sessionId === scanSession) return;
  cancelScan?.();
  scanSession = sessionId;
  if (!sessionId) return;

  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  const observer = new MutationObserver(waitForMessages);
  const timeout = setTimeout(() => observer.disconnect(), 15_000);
  cancelScan = () => {
    observer.disconnect();
    clearTimeout(timeout);
    clearTimeout(settleTimer);
  };

  function waitForMessages(): void {
    if (!document.querySelector("[data-message-id]")) return;
    observer.disconnect();
    clearTimeout(timeout);
    settleTimer = setTimeout(() => {
      if (sessionId && extractSessionId() === sessionId) sendDomSync(scanDomMessages(sessionId));
    }, 800);
  }

  observer.observe(document.body, { childList: true, subtree: true });
  waitForMessages();
}

// ─── DOM Injection ────────────────────────────────────────────────────────────

let mountedEditor: HTMLElement | null = null;
let recallWrapper: HTMLElement | null = null;

function tryInjectButton(): void {
  const editor = findEditor();
  if (editor !== mountedEditor) {
    recallWrapper?.remove();
    recallWrapper = null;
    mountedEditor = editor ?? null;
  }
  if (!editor) return;
  const { container, before } = findInsertionPoint(editor);
  recallWrapper ??= createRecallButton(editor);
  if (recallWrapper.parentElement !== container ||
      (before !== recallWrapper && recallWrapper.nextElementSibling !== before)) {
    container.insertBefore(recallWrapper, before);
  }
}

// ─── SPA Navigation Observer ──────────────────────────────────────────────────
// ChatGPT is a React SPA; navigating between conversations replaces DOM nodes.
// We use a MutationObserver + rAF debounce to re-inject after each render.
// We also hook into SPA URL changes (popstate / replaceState) to trigger DOM
// scans when the user navigates to a new conversation.

let rafPending = false;
let _lastObservedUrl = window.location.href;

function scheduleInjection(): void {
  if (rafPending) return;
  rafPending = true;
  requestAnimationFrame(() => {
    rafPending = false;
    tryInjectButton();

    // Detect SPA navigation (URL changed without a full page reload)
    const currentUrl = window.location.href;
    if (currentUrl !== _lastObservedUrl) {
      _lastObservedUrl = currentUrl;
      maybeScanCurrentConversation();
    }
  });
}

const observer = new MutationObserver(scheduleInjection);

function start(): void {
  tryInjectButton();
  observer.observe(document.body, {
    childList: true, subtree: true, attributes: true,
    attributeFilter: ["hidden", "inert", "aria-hidden", "contenteditable"],
  });
  document.addEventListener("input", event => {
    if (event.target === mountedEditor) scheduleInjection();
  }, true);
  window.addEventListener("resize", scheduleInjection);

  // Scan on initial page load (covers hard refresh and direct link navigation)
  maybeScanCurrentConversation();

  // Onboarding Step 3: highlight Recall button if active
  watchOnboardingStep3(BUTTON_ID);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", start);
} else {
  start();
}
