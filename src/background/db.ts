import Dexie, { type Table } from "dexie";
import type {
  ConversationTitle,
  ErrorLog,
  MemoryRecord,
} from "../types/memory";
import { normalizeContent } from "./adapters/base";

export class MemoryDatabase extends Dexie {
  memories!: Table<MemoryRecord, string>;
  errors!: Table<ErrorLog, number>;
  conversations!: Table<ConversationTitle, string>;

  constructor() {
    super("AIMemoryDB");

    // v1: adds parentId index to support chunk → parent queries
    this.version(1).stores({
      memories:
        "id, sessionId, provider, timestamp, createdAt, parentId, hasEmbedding, [provider+sessionId], [provider+timestamp]",
      errors: "++id, timestamp",
      conversations: "sessionId, updatedAt",
    });
  }

  // ─── Memory Record DAO ──────────────────────────────────────────────────────

  async addRecord(record: MemoryRecord): Promise<string> {
    const recordToSave = {
      ...record,
      hasEmbedding: record.embedding && record.embedding.length > 0 ? 1 : 0,
    };
    return (await this.memories.add(recordToSave as MemoryRecord)) as string;
  }

  async updateEmbedding(
    id: string,
    embedding: Float32Array,
    model: string,
    version: string,
    expectedContent?: string,
  ): Promise<void> {
    await this.memories.where('id').equals(id)
      .filter(row => expectedContent === undefined || row.content === expectedContent)
      .modify({
      embedding,
      embeddingModel: model,
      embeddingVersion: version,
      hasEmbedding: 1,
    });
  }

  async getPendingEmbeddings(limit = 50): Promise<MemoryRecord[]> {
    return this.memories
      .where("hasEmbedding")
      .equals(0)
      .filter((r) => !r.isDeleted)
      .limit(limit)
      .toArray();
  }

  /** Soft-delete a record (sets isDeleted = true). */
  async softDeleteRecord(id: string): Promise<void> {
    await this.memories.update(id, { isDeleted: true, deletedAt: Date.now() });
  }

  /** Hard-delete all memory records and conversation titles from the DB. */
  async clearAllMemories(): Promise<void> {
    await this.memories.clear();
    await this.conversations.clear();
  }

  /** Returns the most recent non-deleted records by createdAt (desc). */
  async getRecent(limit = 10): Promise<MemoryRecord[]> {
    return this.memories
      .orderBy("createdAt")
      .reverse()
      .limit(Math.max(limit * 3, 50))
      .toArray()
      .then((records) => records.filter((r) => !r.isDeleted).slice(0, limit));
  }

  async countTotal(): Promise<number> {
    return this.memories.filter((r) => !r.isDeleted).count();
  }

  async queryRecords(filters?: {
    provider?: MemoryRecord["provider"];
    sessionId?: string;
    startTime?: number;
    endTime?: number;
    limit?: number;
    offset?: number;
    query?: string;
    oldestFirst?: boolean;
  }): Promise<{ records: MemoryRecord[]; total: number }> {
    let collection = this.memories.filter((r) => !r.isDeleted);

    if (filters?.provider) {
      collection = this.memories
        .where("provider")
        .equals(filters.provider)
        .filter((r) => !r.isDeleted);
    }

    if (filters?.sessionId) {
      collection = this.memories
        .where("sessionId")
        .equals(filters.sessionId)
        .filter((r) => !r.isDeleted);
    }

    const all = await collection.sortBy("timestamp");
    let filtered = all.filter((r) => {
      if (filters?.startTime && r.timestamp < filters.startTime) return false;
      if (filters?.endTime && r.timestamp > filters.endTime) return false;
      return true;
    });

    const query = filters?.query?.trim().toLowerCase();
    if (query) {
      const titles = await this.getConversationTitles([...new Set(filtered.map(row => row.sessionId))]);
      const matching = new Set(filtered.filter(row =>
        row.content.toLowerCase().includes(query) || titles.get(row.sessionId)?.toLowerCase().includes(query),
      ).map(row => row.sessionId));
      filtered = filtered.filter(row => matching.has(row.sessionId));
    }

    const limit = filters?.limit ?? 50;
    const offset = filters?.offset ?? 0;
    const total = filtered.length;

    // Slice from the newest end: skip `offset` from the end, then take `limit` before that.
    // Records are sorted ascending by timestamp, so the most recent are at the end.
    const endIdx = total - offset;
    const startIdx = Math.max(0, endIdx - limit);
    const recentRecords = filters?.oldestFirst
      ? filtered.slice(offset, offset + limit)
      : endIdx > 0 ? filtered.slice(startIdx, endIdx) : [];

    return {
      records: recentRecords,
      total,
    };
  }

  // ─── Error Log DAO ──────────────────────────────────────────────────────────

  async logError(
    message: string,
    context?: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.errors.add({ timestamp: Date.now(), message, context });
    } catch {
      // Never throw from error logging
      console.warn("[AI Memory] Failed to log error to DB:", message);
    }
  }

  async getRecentErrors(limit = 20): Promise<ErrorLog[]> {
    return this.errors.orderBy("timestamp").reverse().limit(limit).toArray();
  }

  async clearErrors(): Promise<void> {
    await this.errors.clear();
  }

  // ─── Conversation Title DAO ────────────────────────────────────────────────────

  /** Upsert a conversation title (create or update). */
  async upsertConversationTitle(
    sessionId: string,
    title: string,
  ): Promise<void> {
    await this.conversations.put({
      sessionId,
      title: title.trim(),
      updatedAt: Date.now(),
    });
  }

  /** Get title for a specific sessionId. */
  async getConversationTitle(sessionId: string): Promise<string | undefined> {
    const conv = await this.conversations.get(sessionId);
    return conv?.title;
  }

  /** Get titles for multiple sessionIds. Returns a Map<sessionId, title>. */
  async getConversationTitles(
    sessionIds: string[],
  ): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    if (sessionIds.length === 0) return map;

    const convs = await this.conversations.bulkGet(sessionIds);
    for (const conv of convs) {
      if (conv) {
        map.set(conv.sessionId, conv.title);
      }
    }
    return map;
  }

  /** Delete a conversation title. */
  async deleteConversationTitle(sessionId: string): Promise<void> {
    await this.conversations.delete(sessionId);
  }

  // ─── Chat History Deduplication ─────────────────────────────────────────────

  /** Returns true if any non-deleted record exists for the given sessionId. */
  async hasSessionRecords(sessionId: string): Promise<boolean> {
    const count = await this.memories
      .where("sessionId")
      .equals(sessionId)
      .filter((r) => !r.isDeleted)
      .count();
    return count > 0;
  }

  /**
   * Bulk existence check for chat_message UUIDs (from Claude conversation history).
   * Returns only the UUIDs NOT yet stored in the DB.
   */
  async filterNewChatMessageUuids(uuids: string[]): Promise<string[]> {
    if (uuids.length === 0) return [];
    const existing = await this.memories.bulkGet(uuids);
    const found = new Set<string>();
    existing.forEach((r, i) => {
      if (r) found.add(uuids[i]);
    });
    return uuids.filter((id) => !found.has(id));
  }

  // ─── DOM Sync Deduplication ─────────────────────────────────────────────────

  /**
   * Checks whether a DOM-sourced message (identified by its ChatGPT messageId)
   * is already stored in IndexedDB.
   *
   * We store DOM messages with id = `dom:${messageId}` so they are distinct
   * from network-captured records (which use UUIDs or provider IDs).
   * Chunk records use `dom:${messageId}-c0` etc., so we only check the parent key.
   */
  async hasMessageId(messageId: string): Promise<boolean> {
    const key = `dom:${messageId}`;
    // A single chunk also means the parent was stored — check both.
    const direct = await this.memories.get(key);
    if (direct) return true;
    const firstChunk = await this.memories.get(`${key}-c0`);
    return !!firstChunk;
  }

  /**
   * Bulk existence check — returns the subset of messageIds NOT yet in the DB.
   * More efficient than calling hasMessageId() in a loop when dealing with
   * potentially dozens of DOM messages on first page load.
   */
  async filterNewMessageIds(messageIds: string[]): Promise<string[]> {
    if (messageIds.length === 0) return [];
    const keys = messageIds.flatMap((mid) => [mid, `${mid}-c0`]);
    const existing = await this.memories.bulkGet(keys);
    const foundSet = new Set<string>();
    for (let i = 0; i < messageIds.length; i++) {
      // each messageId maps to indices [i*2, i*2+1] in the bulkGet result
      if (existing[i * 2] || existing[i * 2 + 1]) {
        foundSet.add(messageIds[i]);
      }
    }
    return messageIds.filter((mid) => !foundSet.has(mid));
  }

  /**
   * Returns the set of content strings for all non-deleted records in a session.
   * Used by DOM sync to detect migration duplicates (XHR records have random UUIDs
   * that ID-based dedup cannot match against new DOM-derived stable IDs).
   */
  async getSessionContentSet(sessionId: string): Promise<Set<string>> {
    const records = await this.memories
      .where('sessionId')
      .equals(sessionId)
      .filter((r) => !r.isDeleted)
      .toArray()
    return new Set(records.map((r) => normalizeContent(r.content)))
  }
}

// Singleton instance shared across background service worker
export const db = new MemoryDatabase();

// ─── Storage Quota Handling ───────────────────────────────────────────────────

let _captureEnabled = true;
let _quotaExceeded = false;

export function isCaptureEnabled(): boolean {
  return _captureEnabled;
}

export function isQuotaExceeded(): boolean {
  return _quotaExceeded;
}

/**
 * Wraps db.addRecord with quota exceeded detection.
 * On QuotaExceededError, disables capture and logs the event.
 */
export async function safeAddRecord(
  record: MemoryRecord,
): Promise<string | null> {
  if (!_captureEnabled) return null;

  try {
    return await db.addRecord(record);
  } catch (err) {
    const isQuota =
      err instanceof DOMException &&
      (err.name === "QuotaExceededError" ||
        err.name === "NS_ERROR_DOM_QUOTA_REACHED");

    if (isQuota) {
      _captureEnabled = false;
      _quotaExceeded = true;
      await db.logError("QUOTA_EXCEEDED", { recordId: record.id });
      console.warn("[AI Memory] IndexedDB quota exceeded — capture disabled");
    } else {
      await db.logError("ADD_RECORD_FAILED", {
        recordId: record.id,
        error: String(err),
      });
    }
    return null;
  }
}

export const memoryDB = new MemoryDatabase();

// 只有在開發環境下，把 db 掛載到 globalThis (Service Worker 的全域)
if (process.env.NODE_ENV === "development") {
  (globalThis as any).aiDB = db;
}
