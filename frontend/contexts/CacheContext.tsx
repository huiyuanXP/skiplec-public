/**
 * Cache Context for Frontend Data Management
 *
 * Notes list is always fetched fresh from the server — no IndexedDB caching.
 * Markdown content and all_pages.json are still cached in IndexedDB.
 */

import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { apiService, HtmlNoteItem, AllPagesJson } from '../services/api'
import { getCacheItem, setCacheItem, clearCacheByPattern, CacheKeys, initCacheDb } from '../services/cacheService'
import { captureError } from '../lib/errors'

/** Cache context value interface */
interface CacheContextValue {
  // Notes list
  /** In-memory notes list (null until first fetch) */
  notesList: HtmlNoteItem[] | null
  /** Fetch notes from server (always fresh — no cache) */
  fetchNotesList: () => Promise<HtmlNoteItem[]>
  /** Update in-memory list after creating a new note */
  addNoteToCache: (note: HtmlNoteItem) => Promise<void>
  /** Update in-memory list after deleting a note */
  removeNoteFromCache: (taskId: string) => Promise<void>
  /** Update a specific note in the in-memory list */
  updateNoteInCache: (taskId: string, updates: Partial<HtmlNoteItem>) => Promise<void>

  // Markdown content
  /** Fetch markdown content with cache-first strategy */
  fetchMarkdownContent: (taskId: string, fileName: string, forceRefresh?: boolean) => Promise<string>
  /** Clear markdown cache for a specific task */
  clearMarkdownCache: (taskId: string) => Promise<void>

  // Image descriptions (all_pages.json)
  /** Fetch all_pages.json with cache-first strategy */
  fetchAllPagesJson: (
    taskId: string,
    folder: 'slides_img' | 'frames',
    forceRefresh?: boolean,
  ) => Promise<AllPagesJson | null>

  // Loading states
  isLoadingNotes: boolean
  /** Whether the cache database is ready */
  isCacheReady: boolean
}

const CacheContext = createContext<CacheContextValue | undefined>(undefined)

/**
 * Hook to access cache context. Must be used within CacheProvider.
 * @throws Error if used outside of CacheProvider
 */
export function useCache(): CacheContextValue {
  const ctx = useContext(CacheContext)
  if (!ctx) {
    throw new Error('useCache must be used within CacheProvider')
  }
  return ctx
}

interface CacheProviderProps {
  children: React.ReactNode
}

/**
 * Provider component for cache context.
 * Notes list is always fetched fresh from the server.
 * Markdown content and all_pages.json are cached in IndexedDB.
 */
export function CacheProvider({ children }: CacheProviderProps): JSX.Element {
  const [notesList, setNotesList] = useState<HtmlNoteItem[] | null>(null)
  const [isLoadingNotes, setIsLoadingNotes] = useState(false)
  const [isCacheReady, setIsCacheReady] = useState(false)

  // Initialize IndexedDB (used for markdown + all_pages caching only)
  useEffect(() => {
    const init = async () => {
      try {
        await initCacheDb()
      } catch (err) {
        captureError(err, 'cache-init')
      } finally {
        setIsCacheReady(true)
      }
    }
    init()
  }, [])

  /**
   * Fetch notes list — always fetches fresh from the server.
   * Each caller receives its own response; only the newest request updates `notesList` and loading state.
   */
  const notesRequestIdRef = useRef(0)
  const fetchNotesList = useCallback(async (): Promise<HtmlNoteItem[]> => {
    const requestId = ++notesRequestIdRef.current
    setIsLoadingNotes(true)
    try {
      const list = await apiService.listHtmlNotes()
      if (requestId === notesRequestIdRef.current) setNotesList(list)
      return list
    } finally {
      if (requestId === notesRequestIdRef.current) setIsLoadingNotes(false)
    }
  }, [])

  /**
   * Add a new note to the in-memory list (called after note creation)
   */
  const addNoteToCache = useCallback(async (note: HtmlNoteItem): Promise<void> => {
    setNotesList((prev) => (prev ? [note, ...prev] : [note]))
  }, [])

  /**
   * Remove a note from the in-memory list (called after note deletion)
   */
  const removeNoteFromCache = useCallback(async (taskId: string): Promise<void> => {
    setNotesList((prev) => {
      if (!prev) return prev
      return prev.filter((n) => n.task_id !== taskId)
    })
    // Also clear related IndexedDB caches (markdown, all_pages)
    await clearCacheByPattern(`markdown_${taskId}`)
    await clearCacheByPattern(`all_pages_${taskId}`)
  }, [])

  /**
   * Update a specific note in the in-memory list
   */
  const updateNoteInCache = useCallback(async (taskId: string, updates: Partial<HtmlNoteItem>): Promise<void> => {
    setNotesList((prev) => {
      if (!prev) return prev
      return prev.map((n) => (n.task_id === taskId ? { ...n, ...updates } : n))
    })
  }, [])

  /**
   * Fetch markdown content with cache-first strategy
   */
  const fetchMarkdownContent = useCallback(
    async (taskId: string, fileName: string, forceRefresh = false): Promise<string> => {
      const cacheKey = CacheKeys.MARKDOWN_CONTENT(taskId, fileName)

      if (!forceRefresh) {
        const cached = await getCacheItem<string>(cacheKey)
        if (cached !== null) {
          return cached
        }
      }

      const content = await apiService.getMarkdownContent(taskId, fileName)
      await setCacheItem(cacheKey, content)
      return content
    },
    [],
  )

  /**
   * Clear markdown cache for a specific task
   */
  const clearMarkdownCache = useCallback(async (taskId: string): Promise<void> => {
    await clearCacheByPattern(`markdown_${taskId}`)
  }, [])

  /**
   * Fetch all_pages.json with cache-first strategy
   */
  const fetchAllPagesJson = useCallback(
    async (taskId: string, folder: 'slides_img' | 'frames', forceRefresh = false): Promise<AllPagesJson | null> => {
      const cacheKey = CacheKeys.ALL_PAGES_JSON(taskId, folder)

      if (!forceRefresh) {
        const cached = await getCacheItem<AllPagesJson | null>(cacheKey)
        if (cached !== undefined && cached !== null) {
          return cached
        }
      }

      const data = await apiService.getAllPagesJson(taskId, folder)
      if (data != null) await setCacheItem(cacheKey, data)
      return data
    },
    [],
  )

  const value = useMemo<CacheContextValue>(
    () => ({
      notesList,
      fetchNotesList,
      addNoteToCache,
      removeNoteFromCache,
      updateNoteInCache,
      fetchMarkdownContent,
      clearMarkdownCache,
      fetchAllPagesJson,
      isLoadingNotes,
      isCacheReady,
    }),
    [
      notesList,
      fetchNotesList,
      addNoteToCache,
      removeNoteFromCache,
      updateNoteInCache,
      fetchMarkdownContent,
      clearMarkdownCache,
      fetchAllPagesJson,
      isLoadingNotes,
      isCacheReady,
    ],
  )

  return <CacheContext.Provider value={value}>{children}</CacheContext.Provider>
}
