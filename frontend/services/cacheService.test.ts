import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import {
  getCacheItem,
  setCacheItem,
  removeCacheItem,
  clearCache,
  clearCacheByPattern,
  CacheKeys,
  initCacheDb,
} from './cacheService'

describe('cacheService', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let consoleLogSpy: any
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let consoleWarnSpy: any

  beforeEach(async () => {
    // Reset IndexedDB before each test
    indexedDB = new IDBFactory()
    // Initialize the database
    await initCacheDb()
    // Set up console spies before each test
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    consoleLogSpy.mockRestore()
    consoleWarnSpy.mockRestore()
  })

  describe('CacheKeys', () => {
    it('should have correct NOTES_LIST key', () => {
      expect(CacheKeys.NOTES_LIST).toBe('notes_list')
    })

    it('should generate correct MARKDOWN_CONTENT key', () => {
      expect(CacheKeys.MARKDOWN_CONTENT('task123', 'note.md')).toBe('markdown_task123_note.md')
    })

    it('should generate correct ALL_PAGES_JSON key', () => {
      expect(CacheKeys.ALL_PAGES_JSON('task123', 'slides_img')).toBe('all_pages_task123_slides_img')
    })
  })

  describe('getCacheItem', () => {
    it('should return null for non-existent key', async () => {
      const result = await getCacheItem('nonexistent')
      expect(result).toBeNull()
    })

    it('should return cached data for existing key', async () => {
      const testData = { foo: 'bar', count: 42 }
      await setCacheItem('test_key', testData)

      const result = await getCacheItem<typeof testData>('test_key')
      expect(result).toEqual(testData)
    })

    it('should return null for expired cache with maxAgeMs', async () => {
      const testData = { foo: 'bar' }
      // Set cache item with a very short TTL that has already expired
      await setCacheItem('test_key', testData, 1) // 1ms TTL

      // Wait for expiration
      await new Promise((resolve) => setTimeout(resolve, 10))

      const result = await getCacheItem('test_key', 1)
      expect(result).toBeNull()
    })

    it('should return cached data when within maxAgeMs', async () => {
      const testData = { foo: 'bar' }
      await setCacheItem('test_key', testData)

      // Cache is fresh, and we allow 5 seconds
      const result = await getCacheItem<typeof testData>('test_key', 5000)
      expect(result).toEqual(testData)
    })

  })

  describe('setCacheItem', () => {
    it('should store data in IndexedDB', async () => {
      const testData = { name: 'test', value: 123 }
      await setCacheItem('new_item', testData)

      const result = await getCacheItem<typeof testData>('new_item')
      expect(result).toEqual(testData)
    })

    it('should store data with TTL', async () => {
      const testData = { foo: 'bar' }
      await setCacheItem('ttl_test', testData, 10000) // 10 second TTL

      const result = await getCacheItem<typeof testData>('ttl_test')
      expect(result).toEqual(testData)
    })
  })

  describe('removeCacheItem', () => {
    it('should remove item from IndexedDB', async () => {
      await setCacheItem('to_remove', 'test data')

      // Verify it exists
      let result = await getCacheItem('to_remove')
      expect(result).toBe('test data')

      await removeCacheItem('to_remove')

      // Verify it's removed
      result = await getCacheItem('to_remove')
      expect(result).toBeNull()
    })

  })

  describe('clearCache', () => {
    it('should remove all cache items', async () => {
      await setCacheItem('item1', 'a')
      await setCacheItem('item2', 'b')

      await clearCache()

      const result1 = await getCacheItem('item1')
      const result2 = await getCacheItem('item2')
      expect(result1).toBeNull()
      expect(result2).toBeNull()
    })

  })

  describe('clearCacheByPattern', () => {
    it('should remove items matching pattern', async () => {
      await setCacheItem('markdown_task1_note.md', 'md1')
      await setCacheItem('markdown_task1_summary.md', 'md2')
      await setCacheItem('markdown_task2_note.md', 'md3')
      await setCacheItem('notes_list', [])

      await clearCacheByPattern('markdown_task1')

      // These should be removed
      const result1 = await getCacheItem('markdown_task1_note.md')
      const result2 = await getCacheItem('markdown_task1_summary.md')
      expect(result1).toBeNull()
      expect(result2).toBeNull()

      // These should remain
      const result3 = await getCacheItem('markdown_task2_note.md')
      const result4 = await getCacheItem('notes_list')
      expect(result3).toBe('md3')
      expect(result4).toEqual([])
    })

  })

  describe('integration scenarios', () => {
    it('should correctly round-trip complex data', async () => {
      const complexData = {
        items: [
          { id: 1, name: 'Item 1', tags: ['a', 'b'] },
          { id: 2, name: 'Item 2', tags: ['c'] },
        ],
        metadata: {
          count: 2,
          lastUpdated: '2024-01-01',
        },
      }

      await setCacheItem('complex', complexData)
      const retrieved = await getCacheItem<typeof complexData>('complex')
      expect(retrieved).toEqual(complexData)
    })

    it('should handle null values correctly', async () => {
      await setCacheItem('nullable', null)
      const retrieved = await getCacheItem('nullable')
      expect(retrieved).toBeNull()
    })

    it('should handle string values correctly', async () => {
      const stringData = 'This is a markdown content string'
      await setCacheItem('string_test', stringData)

      const retrieved = await getCacheItem<string>('string_test')
      expect(retrieved).toBe(stringData)
    })
  })
})
