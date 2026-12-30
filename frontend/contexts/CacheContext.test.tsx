import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, act } from '@testing-library/react'
import { CacheProvider, useCache } from './CacheContext'
import type { HtmlNoteItem, AllPagesJson } from '../services/api'

// Mock the API service - use vi.hoisted to define mocks that can be referenced in vi.mock
const { mockListHtmlNotes, mockGetMarkdownContent, mockGetAllPagesJson } = vi.hoisted(() => ({
  mockListHtmlNotes: vi.fn(),
  mockGetMarkdownContent: vi.fn(),
  mockGetAllPagesJson: vi.fn(),
}))

vi.mock('../services/api', () => ({
  apiService: {
    listHtmlNotes: mockListHtmlNotes,
    getMarkdownContent: mockGetMarkdownContent,
    getAllPagesJson: mockGetAllPagesJson,
  },
}))

// Mock cacheService with async functions
const mockCacheStore = new Map<string, { data: unknown; timestamp: number }>()

const {
  mockGetCacheItem,
  mockSetCacheItem,
  mockRemoveCacheItem,
  mockClearCache,
  mockClearCacheByPattern,
  mockInitCacheDb,
} = vi.hoisted(() => ({
  mockGetCacheItem: vi.fn(),
  mockSetCacheItem: vi.fn(),
  mockRemoveCacheItem: vi.fn(),
  mockClearCache: vi.fn(),
  mockClearCacheByPattern: vi.fn(),
  mockInitCacheDb: vi.fn(),
}))

vi.mock('../services/cacheService', () => ({
  getCacheItem: mockGetCacheItem,
  setCacheItem: mockSetCacheItem,
  removeCacheItem: mockRemoveCacheItem,
  clearCache: mockClearCache,
  clearCacheByPattern: mockClearCacheByPattern,
  initCacheDb: mockInitCacheDb,
  CacheKeys: {
    NOTES_LIST: 'notes_list',
    MARKDOWN_CONTENT: (taskId: string, fileName: string) => `markdown_${taskId}_${fileName}`,
    ALL_PAGES_JSON: (taskId: string, folder: string) => `all_pages_${taskId}_${folder}`,
  },
}))

// Suppress console.log during tests
vi.spyOn(console, 'log').mockImplementation(() => {})
vi.spyOn(console, 'warn').mockImplementation(() => {})

// Test component that uses the cache context
function TestConsumer({ testFn }: { testFn: (cache: ReturnType<typeof useCache>) => void }) {
  const cache = useCache()
  testFn(cache)
  return <div data-testid="consumer">Consumer</div>
}

describe('CacheContext', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    mockCacheStore.clear()
    mockListHtmlNotes.mockReset()
    mockGetMarkdownContent.mockReset()
    mockGetAllPagesJson.mockReset()
    mockInitCacheDb.mockResolvedValue(undefined)

    // Default implementations for cache service
    mockGetCacheItem.mockImplementation(async (key: string) => {
      const entry = mockCacheStore.get(key)
      if (!entry) return null
      return entry.data
    })
    mockSetCacheItem.mockImplementation(async (key: string, data: unknown) => {
      mockCacheStore.set(key, { data, timestamp: Date.now() })
    })
    mockRemoveCacheItem.mockImplementation(async (key: string) => {
      mockCacheStore.delete(key)
    })
    mockClearCache.mockImplementation(async () => {
      mockCacheStore.clear()
    })
    mockClearCacheByPattern.mockImplementation(async (pattern: string) => {
      for (const key of mockCacheStore.keys()) {
        if (key.startsWith(pattern)) {
          mockCacheStore.delete(key)
        }
      }
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('CacheProvider', () => {
    it('should render children', async () => {
      render(
        <CacheProvider>
          <div data-testid="child">Child content</div>
        </CacheProvider>,
      )

      await waitFor(() => {
        expect(screen.getByTestId('child')).toBeInTheDocument()
      })
    })

    it('should throw error when useCache is used outside provider', () => {
      // Suppress React error boundary logs
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      expect(() => {
        render(<TestConsumer testFn={() => {}} />)
      }).toThrow('useCache must be used within CacheProvider')

      consoleSpy.mockRestore()
    })

    it('should initialize cache database on mount', async () => {
      render(
        <CacheProvider>
          <div>Test</div>
        </CacheProvider>,
      )

      await waitFor(() => {
        expect(mockInitCacheDb).toHaveBeenCalled()
      })
    })
  })

  describe('fetchNotesList', () => {
    const mockNotes: HtmlNoteItem[] = [
      {
        task_id: 'task1',
        file_name: 'note1.md',
        display_name: 'Note 1',
        mtime: 1700000000,
        size: 1024,
      },
      {
        task_id: 'task2',
        file_name: 'note2.html',
        display_name: 'Note 2',
        mtime: 1700000001,
        size: 2048,
      },
    ]

    it('should fetch notes from API when cache is empty', async () => {
      mockListHtmlNotes.mockResolvedValue(mockNotes)
      mockGetCacheItem.mockResolvedValue(null)

      let fetchFn: ReturnType<typeof useCache>['fetchNotesList']

      render(
        <CacheProvider>
          <TestConsumer
            testFn={(cache) => {
              fetchFn = cache.fetchNotesList
            }}
          />
        </CacheProvider>,
      )

      await waitFor(() => {
        expect(fetchFn).toBeDefined()
      })

      let result: HtmlNoteItem[]
      await act(async () => {
        result = await fetchFn!()
      })

      expect(mockListHtmlNotes).toHaveBeenCalledTimes(1)
      expect(result!).toEqual(mockNotes)
    })

    it('should fetch fresh notes even when an IndexedDB value exists', async () => {
      mockGetCacheItem.mockResolvedValue(mockNotes)
      mockListHtmlNotes.mockResolvedValue(mockNotes)

      let fetchFn: ReturnType<typeof useCache>['fetchNotesList']

      render(
        <CacheProvider>
          <TestConsumer
            testFn={(cache) => {
              fetchFn = cache.fetchNotesList
            }}
          />
        </CacheProvider>,
      )

      await waitFor(() => {
        expect(fetchFn).toBeDefined()
      })

      let result: HtmlNoteItem[]
      await act(async () => {
        result = await fetchFn!()
      })

      expect(mockListHtmlNotes).toHaveBeenCalledTimes(1)
      expect(result!).toEqual(mockNotes)
    })

    it('should fetch the latest list on every call', async () => {
      // Pre-populate cache
      mockGetCacheItem.mockResolvedValue(mockNotes)

      const newNotes: HtmlNoteItem[] = [
        {
          task_id: 'task3',
          file_name: 'note3.md',
          display_name: 'Note 3',
          mtime: 1700000002,
          size: 3072,
        },
      ]
      mockListHtmlNotes.mockResolvedValue(newNotes)

      let fetchFn: ReturnType<typeof useCache>['fetchNotesList']

      render(
        <CacheProvider>
          <TestConsumer
            testFn={(cache) => {
              fetchFn = cache.fetchNotesList
            }}
          />
        </CacheProvider>,
      )

      await waitFor(() => {
        expect(fetchFn).toBeDefined()
      })

      let result: HtmlNoteItem[]
      await act(async () => {
        result = await fetchFn!()
      })

      expect(mockListHtmlNotes).toHaveBeenCalledTimes(1)
      expect(result!).toEqual(newNotes)
    })
  })

  describe('fetchNotesList ordering', () => {
    it('keeps the list of the newest request when an older response arrives last', async () => {
      const note = (taskId: string): HtmlNoteItem => ({
        task_id: taskId,
        file_name: `${taskId}.md`,
        display_name: taskId,
        mtime: 1700000000,
        size: 1,
      })
      let resolveOld!: (list: HtmlNoteItem[]) => void
      let resolveNew!: (list: HtmlNoteItem[]) => void
      mockListHtmlNotes
        .mockReturnValueOnce(new Promise<HtmlNoteItem[]>((resolve) => (resolveOld = resolve)))
        .mockReturnValueOnce(new Promise<HtmlNoteItem[]>((resolve) => (resolveNew = resolve)))
      let latest: ReturnType<typeof useCache> | undefined
      render(
        <CacheProvider>
          <TestConsumer testFn={(cache) => (latest = cache)} />
        </CacheProvider>,
      )
      await waitFor(() => expect(latest).toBeDefined())

      let oldRequest!: Promise<HtmlNoteItem[]>
      let newRequest!: Promise<HtmlNoteItem[]>
      act(() => {
        oldRequest = latest!.fetchNotesList()
        newRequest = latest!.fetchNotesList()
      })
      await act(async () => {
        resolveNew([note('new')])
        await newRequest
        resolveOld([note('old')])
        await oldRequest
      })

      expect(latest!.notesList).toEqual([note('new')])
      expect(latest!.isLoadingNotes).toBe(false)
    })
  })

  describe('addNoteToCache', () => {
    it('should add note to the beginning of the list', async () => {
      const existingNotes: HtmlNoteItem[] = [
        {
          task_id: 'task1',
          file_name: 'note1.md',
          display_name: 'Note 1',
          mtime: 1700000000,
          size: 1024,
        },
      ]
      mockListHtmlNotes.mockResolvedValue(existingNotes)

      let addFn: ReturnType<typeof useCache>['addNoteToCache']
      let fetchFn: ReturnType<typeof useCache>['fetchNotesList']
      let currentNotes: HtmlNoteItem[] | null = null

      render(
        <CacheProvider>
          <TestConsumer
            testFn={(cache) => {
              addFn = cache.addNoteToCache
              fetchFn = cache.fetchNotesList
              currentNotes = cache.notesList
            }}
          />
        </CacheProvider>,
      )

      await waitFor(() => {
        expect(addFn).toBeDefined()
      })

      const newNote: HtmlNoteItem = {
        task_id: 'task2',
        file_name: 'note2.md',
        display_name: 'Note 2',
        mtime: 1700000001,
        size: 2048,
      }

      await act(async () => {
        await fetchFn!()
        await addFn!(newNote)
      })

      await waitFor(() => {
        expect(currentNotes).toEqual([newNote, ...existingNotes])
      })
    })
  })

  describe('removeNoteFromCache', () => {
    it('should remove note from list and clear related caches', async () => {
      const notes: HtmlNoteItem[] = [
        {
          task_id: 'task1',
          file_name: 'note1.md',
          display_name: 'Note 1',
          mtime: 1700000000,
          size: 1024,
        },
        {
          task_id: 'task2',
          file_name: 'note2.md',
          display_name: 'Note 2',
          mtime: 1700000001,
          size: 2048,
        },
      ]
      mockListHtmlNotes.mockResolvedValue(notes)

      let removeFn: ReturnType<typeof useCache>['removeNoteFromCache']
      let fetchFn: ReturnType<typeof useCache>['fetchNotesList']
      let currentNotes: HtmlNoteItem[] | null = null

      render(
        <CacheProvider>
          <TestConsumer
            testFn={(cache) => {
              removeFn = cache.removeNoteFromCache
              fetchFn = cache.fetchNotesList
              currentNotes = cache.notesList
            }}
          />
        </CacheProvider>,
      )

      await waitFor(() => {
        expect(removeFn).toBeDefined()
      })

      await act(async () => {
        await fetchFn!()
        await removeFn!('task1')
      })

      await waitFor(() => {
        expect(currentNotes).toEqual([notes[1]])
      })

      // Should have called clearCacheByPattern for markdown and all_pages caches
      expect(mockClearCacheByPattern).toHaveBeenCalledWith('markdown_task1')
      expect(mockClearCacheByPattern).toHaveBeenCalledWith('all_pages_task1')
    })
  })

  describe('fetchMarkdownContent', () => {
    it('should fetch markdown from API when cache is empty', async () => {
      const markdownContent = '# Hello World\n\nThis is a test.'
      mockGetMarkdownContent.mockResolvedValue(markdownContent)
      mockGetCacheItem.mockResolvedValue(null)

      let fetchFn: ReturnType<typeof useCache>['fetchMarkdownContent']

      render(
        <CacheProvider>
          <TestConsumer
            testFn={(cache) => {
              fetchFn = cache.fetchMarkdownContent
            }}
          />
        </CacheProvider>,
      )

      await waitFor(() => {
        expect(fetchFn).toBeDefined()
      })

      let result: string
      await act(async () => {
        result = await fetchFn!('task1', 'note.md')
      })

      expect(mockGetMarkdownContent).toHaveBeenCalledWith('task1', 'note.md')
      expect(result!).toBe(markdownContent)
    })

    it('should use cached markdown when available', async () => {
      const cachedContent = '# Cached Content'
      mockGetCacheItem.mockResolvedValue(cachedContent)

      let fetchFn: ReturnType<typeof useCache>['fetchMarkdownContent']

      render(
        <CacheProvider>
          <TestConsumer
            testFn={(cache) => {
              fetchFn = cache.fetchMarkdownContent
            }}
          />
        </CacheProvider>,
      )

      await waitFor(() => {
        expect(fetchFn).toBeDefined()
      })

      let result: string
      await act(async () => {
        result = await fetchFn!('task1', 'note.md')
      })

      expect(mockGetMarkdownContent).not.toHaveBeenCalled()
      expect(result!).toBe(cachedContent)
    })
  })

  describe('fetchAllPagesJson', () => {
    it('should fetch all_pages.json from API when cache is empty', async () => {
      const mockAllPages: AllPagesJson = {
        page_001: { brief_summary: 'Summary 1', detailed_markdown: '# Page 1\nDetailed content' },
        page_002: { brief_summary: 'Summary 2', detailed_markdown: '# Page 2\nDetailed content' },
      }
      mockGetAllPagesJson.mockResolvedValue(mockAllPages)
      mockGetCacheItem.mockResolvedValue(null)

      let fetchFn: ReturnType<typeof useCache>['fetchAllPagesJson']

      render(
        <CacheProvider>
          <TestConsumer
            testFn={(cache) => {
              fetchFn = cache.fetchAllPagesJson
            }}
          />
        </CacheProvider>,
      )

      await waitFor(() => {
        expect(fetchFn).toBeDefined()
      })

      let result: AllPagesJson | null
      await act(async () => {
        result = await fetchFn!('task1', 'slides_img')
      })

      expect(mockGetAllPagesJson).toHaveBeenCalledWith('task1', 'slides_img')
      expect(result!).toEqual(mockAllPages)
      expect(mockSetCacheItem).toHaveBeenCalledWith('all_pages_task1_slides_img', mockAllPages)
    })

    it('skips cache writes for failed and missing all_pages.json responses', async () => {
      const failure = new Error('Document storage is temporarily unavailable')
      mockGetAllPagesJson.mockRejectedValueOnce(failure).mockResolvedValueOnce(null)
      let fetchFn!: ReturnType<typeof useCache>['fetchAllPagesJson']
      render(
        <CacheProvider>
          <TestConsumer testFn={(cache) => (fetchFn = cache.fetchAllPagesJson)} />
        </CacheProvider>,
      )

      await act(async () => {
        await expect(fetchFn('task1', 'frames')).rejects.toBe(failure)
        await expect(fetchFn('task1', 'frames')).resolves.toBeNull()
      })

      expect(mockSetCacheItem).not.toHaveBeenCalled()
    })
  })

  describe('clearMarkdownCache', () => {
    it('should clear all markdown cache for a task', async () => {
      let clearFn: ReturnType<typeof useCache>['clearMarkdownCache']

      render(
        <CacheProvider>
          <TestConsumer
            testFn={(cache) => {
              clearFn = cache.clearMarkdownCache
            }}
          />
        </CacheProvider>,
      )

      await waitFor(() => {
        expect(clearFn).toBeDefined()
      })

      await act(async () => {
        await clearFn!('task1')
      })

      expect(mockClearCacheByPattern).toHaveBeenCalledWith('markdown_task1')
    })
  })

  describe('updateNoteInCache', () => {
    it('should update a specific note in the cache', async () => {
      const notes: HtmlNoteItem[] = [
        {
          task_id: 'task1',
          file_name: 'note1.md',
          display_name: 'Note 1',
          mtime: 1700000000,
          size: 1024,
        },
        {
          task_id: 'task2',
          file_name: 'note2.md',
          display_name: 'Note 2',
          mtime: 1700000001,
          size: 2048,
        },
      ]
      mockListHtmlNotes.mockResolvedValue(notes)

      let updateFn: ReturnType<typeof useCache>['updateNoteInCache']
      let fetchFn: ReturnType<typeof useCache>['fetchNotesList']
      let currentNotes: HtmlNoteItem[] | null = null

      render(
        <CacheProvider>
          <TestConsumer
            testFn={(cache) => {
              updateFn = cache.updateNoteInCache
              fetchFn = cache.fetchNotesList
              currentNotes = cache.notesList
            }}
          />
        </CacheProvider>,
      )

      await waitFor(() => {
        expect(updateFn).toBeDefined()
      })

      await act(async () => {
        await fetchFn!()
        await updateFn!('task1', { display_name: 'Updated Note 1' })
      })

      await waitFor(() => {
        expect(currentNotes?.[0].display_name).toBe('Updated Note 1')
        expect(currentNotes?.[1].display_name).toBe('Note 2')
      })
    })
  })

  describe('isLoadingNotes', () => {
    it('should be false initially', async () => {
      let isLoading: boolean

      render(
        <CacheProvider>
          <TestConsumer
            testFn={(cache) => {
              isLoading = cache.isLoadingNotes
            }}
          />
        </CacheProvider>,
      )

      await waitFor(() => {
        expect(isLoading!).toBe(false)
      })
    })
  })

  describe('isCacheReady', () => {
    it('should be true after initialization', async () => {
      let isCacheReady: boolean

      render(
        <CacheProvider>
          <TestConsumer
            testFn={(cache) => {
              isCacheReady = cache.isCacheReady
            }}
          />
        </CacheProvider>,
      )

      await waitFor(() => {
        expect(isCacheReady!).toBe(true)
      })
    })
  })
})
