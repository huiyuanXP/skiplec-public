/**
 * Cache Service for Frontend Data
 *
 * Uses IndexedDB for async persistence to avoid blocking the main thread.
 * Automatically handles cache expiration via TTL.
 */

import { openDB, DBSchema, IDBPDatabase } from 'idb'

// Database constants
const DB_NAME = 'swl_cache'
const DB_VERSION = 1
const STORE_NAME = 'cache_entries'

// Cache entry with timestamp for TTL support
interface CacheEntry {
  data: unknown
  timestamp: number
  expiresAt: number | null
}

// IndexedDB schema
interface CacheDB extends DBSchema {
  [STORE_NAME]: {
    key: string
    value: CacheEntry
  }
}

// Database instance (lazy initialized)
let dbPromise: Promise<IDBPDatabase<CacheDB>> | null = null

/**
 * Initialize the cache database
 * This should be called on app startup
 */
export async function initCacheDb(): Promise<void> {
  if (!dbPromise) {
    dbPromise = openDB<CacheDB>(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME)
        }
      },
    })
  }
  await dbPromise
}

/**
 * Get the database instance, initializing if needed
 */
async function getDb(): Promise<IDBPDatabase<CacheDB>> {
  if (!dbPromise) {
    await initCacheDb()
  }
  return dbPromise!
}

/**
 * Cache keys enum for type safety
 */
export const CacheKeys = {
  NOTES_LIST: 'notes_list',
  MARKDOWN_CONTENT: (taskId: string, fileName: string) => `markdown_${taskId}_${fileName}`,
  ALL_PAGES_JSON: (taskId: string, folder: string) => `all_pages_${taskId}_${folder}`,
} as const

/**
 * Get an item from the cache
 * @param key - Cache key
 * @param maxAgeMs - Optional max age in milliseconds (default: no expiry)
 * @returns Cached data or null if not found/expired
 */
export async function getCacheItem<T>(key: string, maxAgeMs?: number): Promise<T | null> {
  try {
    const db = await getDb()
    const entry = await db.get(STORE_NAME, key)

    if (!entry) {
      return null
    }

    // Check if expired by TTL stored in entry
    if (entry.expiresAt !== null && Date.now() > entry.expiresAt) {
      await db.delete(STORE_NAME, key)
      return null
    }

    // Check if expired by maxAgeMs parameter
    if (maxAgeMs !== undefined) {
      const age = Date.now() - entry.timestamp
      if (age > maxAgeMs) {
        await db.delete(STORE_NAME, key)
        return null
      }
    }

    return entry.data as T
  } catch {
    // IndexedDB unavailable (private browsing, quota exceeded) — degrade gracefully
    return null
  }
}

/**
 * Set an item in the cache
 * @param key - Cache key
 * @param data - Data to cache
 * @param ttlMs - Optional TTL in milliseconds (default: no expiry)
 */
export async function setCacheItem<T>(key: string, data: T, ttlMs?: number): Promise<void> {
  try {
    const db = await getDb()
    const entry: CacheEntry = {
      data,
      timestamp: Date.now(),
      expiresAt: ttlMs !== undefined ? Date.now() + ttlMs : null,
    }
    await db.put(STORE_NAME, entry, key)
  } catch {
    // IndexedDB unavailable (private browsing, quota exceeded) — degrade gracefully
  }
}

/**
 * Remove an item from the cache
 * @param key - Cache key
 */
export async function removeCacheItem(key: string): Promise<void> {
  try {
    const db = await getDb()
    await db.delete(STORE_NAME, key)
  } catch {
    // IndexedDB unavailable — degrade gracefully
  }
}

/**
 * Clear all cache items
 */
export async function clearCache(): Promise<void> {
  try {
    const db = await getDb()
    await db.clear(STORE_NAME)
  } catch {
    // IndexedDB unavailable — degrade gracefully
  }
}

/**
 * Clear cache items matching a pattern
 * @param pattern - Partial key to match (e.g., 'markdown_taskId' to clear all markdown for a task)
 */
export async function clearCacheByPattern(pattern: string): Promise<void> {
  try {
    const db = await getDb()
    const tx = db.transaction(STORE_NAME, 'readwrite')
    const store = tx.objectStore(STORE_NAME)

    let cursor = await store.openCursor()
    const keysToRemove: string[] = []

    while (cursor) {
      if (cursor.key.startsWith(pattern)) {
        keysToRemove.push(cursor.key)
      }
      cursor = await cursor.continue()
    }

    // Delete matching keys
    for (const key of keysToRemove) {
      await store.delete(key)
    }

    await tx.done
  } catch {
    // IndexedDB unavailable — degrade gracefully
  }
}
