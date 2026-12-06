import 'fake-indexeddb/auto'
import { afterEach, expect, it, vi } from 'vitest'
import { db } from '../../../src/background/db'
import { expandToChunks } from '../../../src/background/chunking'
import { makeRecord } from '../../__fixtures__/records'
import { chromeMock } from '../../__mocks__/chrome'
import '../../../src/background/index'

vi.mock('../../../src/background/offscreen', () => ({
  queueEmbedding: vi.fn(), embedViaOffscreen: vi.fn(), embedBatchViaOffscreen: vi.fn(),
}))

const listener = chromeMock.runtime.onMessage.addListener.mock.calls[0]![0] as Function
function send(message: unknown): Promise<unknown> {
  return new Promise((resolve) => listener(message, {}, resolve))
}

afterEach(async () => { await db.clearAllMemories() })

it.each(['network history', 'DOM history'])('restores a deleted message once on the next visit via %s', async (source) => {
  const dom = source === 'DOM history'
  const provider = dom ? 'openai' : 'xai'
  const sessionId = provider + ':conversation'
  const id = dom ? 'turn' : 'grok-turn'
  const content = 'one long reply '.repeat(50).trim()
  const chunks = expandToChunks(makeRecord({ id, content, provider, sessionId }))
  for (const chunk of chunks) {
    await db.addRecord(chunk)
    await send({ type: 'DELETE_RECORD', payload: { recordId: chunk.id } })
  }
  await db.addRecord(makeRecord({ id: 'sibling', provider, sessionId }))
  const snapshot = (visitStartedAt: number) => dom ? {
    type: 'DOM_SYNC', payload: { provider, url: 'https://chatgpt.com/c/conversation', visitStartedAt,
      messages: [{ messageId: id, content, role: 'user', sessionId, pageTitle: 'Test', scannedAt: Date.now(), turnIndex: 1 }] },
  } : {
    type: 'CAPTURE_MESSAGE', payload: { provider, timestamp: Date.now(), visitStartedAt,
      url: 'https://grok.com/rest/app-chat/conversations/conversation/load-responses',
      rawData: { _conversationId: 'conversation', responses: [{ responseId: 'turn', sender: 'human', message: content }] } },
  }
  await send(snapshot(Date.now() - 10000))
  expect(await db.countTotal()).toBe(1)
  await send(snapshot(Date.now() + 1))
  await send(snapshot(Date.now() + 1))
  expect(await db.countTotal()).toBe(1 + chunks.length)
  expect(await db.memories.count()).toBe(1 + chunks.length)
})

it('recovers older chunked Gemini captures that used a random ID and no deletion timestamp', async () => {
  const sessionId = 'google:gemini-chat'
  const content = 'some long legacy content '.repeat(38).trim()
  const original = makeRecord({ id: 'legacy-id', provider: 'google', sessionId, content, isDeleted: true })
  const chunks = expandToChunks(original)
  for (const chunk of chunks) await db.addRecord(chunk)

  const snapshot = {
    type: 'DOM_SYNC',
    payload: {
      provider: 'google', url: 'https://gemini.google.com/app/gemini-chat', visitStartedAt: Date.now(),
      messages: [{ messageId: 'container-u', content, role: 'user', sessionId, pageTitle: 'Test', scannedAt: Date.now(), turnIndex: 0 }],
    },
  }
  await send(snapshot)
  await send(snapshot)
  expect((await db.queryRecords()).records.map((r) => r.id).sort()).toEqual(chunks.map((r) => r.id).sort())
  expect(await db.memories.count()).toBe(chunks.length)
})

it('keeps an absent Grok turn deleted when a different provider ID has the same text', async () => {
  const sessionId = 'xai:conversation'
  await db.addRecord(makeRecord({ id: 'grok-absent', provider: 'xai', sessionId, content: 'again', isDeleted: true }))
  await send({
    type: 'CAPTURE_MESSAGE',
    payload: {
      provider: 'xai', timestamp: Date.now(), visitStartedAt: Date.now(),
      url: 'https://grok.com/rest/app-chat/conversations/conversation/load-responses',
      rawData: { _conversationId: 'conversation', responses: [{ responseId: 'present', sender: 'human', message: 'again' }] },
    },
  })
  expect((await db.queryRecords()).records.map((r) => r.id)).toEqual(['grok-present'])
})
