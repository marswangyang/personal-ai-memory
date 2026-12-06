import type { MemoryRecord } from '../types/memory'
import { normalizeContent } from './adapters/base'
import { CHUNK_OVERLAP_CHARS, expandToChunks } from './chunking'
import { db } from './db'
import { miniSearch } from './search'
import { queueEmbedding } from './offscreen'

type HistoryMessage = Pick<MemoryRecord, 'id' | 'sessionId' | 'role' | 'content'>

function contentKey(message: HistoryMessage): string {
  return JSON.stringify([message.sessionId, message.role, normalizeContent(message.content)])
}

/**
 * Reconcile the provider snapshot with logical messages, including those saved
 * by the live interceptor under different IDs. Keep original offsets and vectors
 * when a later visit encounters a soft-deleted message again.
 */
export async function reconcileHistory(messages: HistoryMessage[], visitStartedAt?: number) {
  const newIds = new Set<string>()
  const replaced: { old: MemoryRecord[]; expanded: MemoryRecord[] }[] = []
  const restored = await db.transaction('rw', db.memories, async () => {
    const ids = new Set(messages.map((m) => m.id))
    const keys = [...ids]
    const [standalone, chunks] = await Promise.all([
      db.memories.bulkGet(keys),
      db.memories.where('parentId').anyOf(keys).toArray(),
    ])
    let stored = [...standalone.filter((r): r is MemoryRecord => !!r), ...chunks]
    const foundIds = new Set(stored.map((r) => r.parentId ?? r.id))
    // A repeated DOM scan usually has all stable IDs. Only load other messages
    // if an unknown ID might correspond to an older capture of the same text.
    if (keys.some((id) => !foundIds.has(id))) {
      const sessionIds = [...new Set(messages.map((m) => m.sessionId))]
      stored = await db.memories.where('sessionId').anyOf(sessionIds).toArray()
    }
    const byId = new Map<string, MemoryRecord[]>()
    for (const row of stored) {
      const id = row.parentId ?? row.id
      const group = byId.get(id)
      if (group) group.push(row)
      else byId.set(id, [row])
    }

    // Reserve exact matches first. A legacy live record with a random ID can
    // represent at most one occurrence of repeated text in this snapshot.
    const byContent = new Map<string, MemoryRecord[][]>()
    for (const [id, group] of byId) {
      const first = group[0]
      if (ids.has(id) || first.metadata?.source === 'dom_scan') continue
      // Grok and Perplexity prefix provider-issued IDs. Distinct IDs there
      // represent distinct turns even if both contain the same prompt.
      if (id.startsWith('grok-') && first.metadata?.source !== 'grok-export') continue
      if (id.startsWith('perplexity-')) continue
      if (first.provider === 'anthropic' && first.metadata?.fromHistory) continue
      group.sort((a, b) => (a.chunkIndex ?? 0) - (b.chunkIndex ?? 0))
      const content = group.map((r, i) => i ? r.content.slice(CHUNK_OVERLAP_CHARS) : r.content).join('')
      const key = contentKey({ ...group[0], content })
      const matches = byContent.get(key)
      if (matches) matches.push(group)
      else byContent.set(key, [group])
    }

    const restored: MemoryRecord[] = []
    for (const message of messages) {
      const exact = byId.get(message.id)
      const group = exact?.[0].sessionId === message.sessionId
        ? exact
        : byContent.get(contentKey(message))?.shift()
      if (!group) {
        newIds.add(message.id)
        continue
      }
      const first = group[0]
      if (group === exact && first.provider === 'google' &&
          first.role === 'assistant' && first.metadata?.source === 'dom_scan' &&
          group.every(row => !row.isDeleted)) {
        const ordered = [...group].sort((a, b) => (a.chunkIndex ?? 0) - (b.chunkIndex ?? 0))
        const previous = ordered.map((row, i) => i ? row.content.slice(CHUNK_OVERLAP_CHARS) : row.content).join('')
        if (message.content.length > previous.length && message.content.startsWith(previous)) {
          const expanded = expandToChunks({
            ...ordered[0], id: message.id, content: message.content,
            parentId: undefined, chunkIndex: undefined,
            embedding: undefined, embeddingModel: undefined, embeddingVersion: undefined, hasEmbedding: 0,
          })
          await db.memories.bulkDelete(group.map(row => row.id))
          await db.memories.bulkPut(expanded)
          replaced.push({ old: group, expanded })
          continue
        }
      }
      for (const row of group) {
        if (row.isDeleted && visitStartedAt !== undefined && visitStartedAt > (row.deletedAt ?? 0)) {
          row.isDeleted = false
          delete row.deletedAt
          restored.push(row)
        }
      }
    }
    if (restored.length) await db.memories.bulkPut(restored)
    return restored
  })

  for (const { old, expanded } of replaced) {
    for (const row of old) if (miniSearch.has(row.id)) miniSearch.discard(row.id)
    for (const row of expanded) {
      if (!miniSearch.has(row.id)) miniSearch.add(row)
      queueEmbedding(row)
    }
  }
  for (const record of restored) {
    if (!miniSearch.has(record.id)) miniSearch.add(record)
    if (!record.hasEmbedding) queueEmbedding(record)
  }
  return { newIds, restoredCount: restored.length + replaced.length }
}
