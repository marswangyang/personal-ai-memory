import 'fake-indexeddb/auto'
import { expect, it, vi } from 'vitest'
import { db } from '../../../src/background/db'
import { handleSearchMemories, hydrateSearchIndex } from '../../../src/background/search'
import { makeRecord } from '../../__fixtures__/records'

it('recalls keyword matches while their embeddings are pending', async () => {
  await db.memories.put(makeRecord({ content: 'quartz notebook', hasEmbedding: 0 }))
  await hydrateSearchIndex()
  const embed = vi.fn().mockRejectedValue(new Error('offline'))
  const result = await handleSearchMemories({
    type: 'SEARCH_MEMORIES', payload: { query: 'quartz', topK: 1 },
  }, embed)
  expect(result.payload.results.map(hit => hit.content)).toEqual(['quartz notebook'])
})
