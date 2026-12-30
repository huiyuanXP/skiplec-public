import { createHash } from 'node:crypto'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'

// Mock fetch globally
const mockFetch = vi.fn()
global.fetch = mockFetch

vi.mock('../../../utils/noteSource', async () => {
  const { htmlToMarkdown } = await vi.importActual<typeof import('../../../utils/markdownConverter')>(
    '../../../utils/markdownConverter',
  )
  return {
    createNoteWriter: (options: { imageBaseUrl?: string }) => ({
      prepare: vi.fn(),
      markdown: (html: string) => htmlToMarkdown(html, { imageBaseUrl: options.imageBaseUrl }),
    }),
  }
})

// Mock Tiptap useEditor
vi.mock('@tiptap/react', () => {
  const mockEditor = {
    getHTML: vi.fn(() => '<p>Test content</p>'),
    getJSON: vi.fn(() => ({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Test content' }] }],
    })),
    getText: vi.fn(() => 'Test content'),
    on: vi.fn(),
    off: vi.fn(),
  }

  return {
    useEditor: vi.fn(() => mockEditor),
    EditorContent: vi.fn(),
  }
})

import { useAutoSave } from './useAutoSave'

describe('useAutoSave', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    mockFetch.mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  describe('Initialization', () => {
    it('should initialize with idle status', () => {
      const { result } = renderHook(() =>
        useAutoSave({
          taskId: 'test-task',
          editor: null,
        }),
      )

      expect(result.current.saveStatus).toBe('idle')
      expect(result.current.lastSaved).toBeNull()
      expect(result.current.error).toBeNull()
    })

    it('should initialize with default debounce of 2000ms', () => {
      const { result } = renderHook(() =>
        useAutoSave({
          taskId: 'test-task',
          editor: null,
        }),
      )

      // Hook should be available
      expect(result.current).toBeDefined()
    })

    it('should accept custom debounce time', () => {
      const { result } = renderHook(() =>
        useAutoSave({
          taskId: 'test-task',
          editor: null,
          debounceMs: 500,
        }),
      )

      expect(result.current).toBeDefined()
    })

    it('should be disabled when enabled=false', () => {
      const { result } = renderHook(() =>
        useAutoSave({
          taskId: 'test-task',
          editor: null,
          enabled: false,
        }),
      )

      // Should not trigger save when disabled
      expect(result.current.saveStatus).toBe('idle')
    })
  })

  describe('Debounced Save Logic', () => {
    it('should debounce save calls', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, version: 2, saved_at: '2024-01-01T00:00:00Z' }),
      })

      const { result } = renderHook(() =>
        useAutoSave({
          taskId: 'test-task',
          editor: {
            getHTML: () => '<p>Content</p>',
            getText: () => 'Content',
            on: vi.fn(),
            off: vi.fn(),
          } as any,
          debounceMs: 500,
        }),
      )

      // Trigger save
      act(() => {
        result.current.triggerSave()
      })

      // Should not save immediately
      expect(mockFetch).not.toHaveBeenCalled()

      // Fast-forward past debounce delay
      await act(async () => {
        vi.advanceTimersByTime(500)
      })

      // Now save should be called
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('should coalesce multiple rapid triggers into one save', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, version: 2, saved_at: '2024-01-01T00:00:00Z' }),
      })

      const { result } = renderHook(() =>
        useAutoSave({
          taskId: 'test-task',
          editor: {
            getHTML: () => '<p>Content</p>',
            getText: () => 'Content',
            on: vi.fn(),
            off: vi.fn(),
          } as any,
          debounceMs: 500,
        }),
      )

      // Trigger save multiple times rapidly
      act(() => {
        result.current.triggerSave()
      })

      await act(async () => {
        vi.advanceTimersByTime(200)
        result.current.triggerSave()
      })

      await act(async () => {
        vi.advanceTimersByTime(200)
        result.current.triggerSave()
      })

      // Fast-forward past debounce
      await act(async () => {
        vi.advanceTimersByTime(500)
      })

      // Only one save call
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('should use default 2000ms debounce', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, version: 2, saved_at: '2024-01-01T00:00:00Z' }),
      })

      const { result } = renderHook(() =>
        useAutoSave({
          taskId: 'test-task',
          editor: {
            getHTML: () => '<p>Content</p>',
            getText: () => 'Content',
            on: vi.fn(),
            off: vi.fn(),
          } as any,
        }),
      )

      act(() => {
        result.current.triggerSave()
      })

      // At 1000ms, should not have saved
      await act(async () => {
        vi.advanceTimersByTime(1000)
      })
      expect(mockFetch).not.toHaveBeenCalled()

      // At 2000ms, should have saved
      await act(async () => {
        vi.advanceTimersByTime(1000)
      })
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })
  })

  describe('Version Tracking', () => {
    it('should track version number after save', async () => {
      vi.useRealTimers() // Use real timers for this async test

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, version: 5, saved_at: '2024-01-01T00:00:00Z' }),
      })

      const { result } = renderHook(() =>
        useAutoSave({
          taskId: 'test-task',
          editor: {
            getHTML: () => '<p>Content</p>',
            getText: () => 'Content',
            on: vi.fn(),
            off: vi.fn(),
          } as any,
          debounceMs: 10, // Short debounce for faster test
        }),
      )

      act(() => {
        result.current.triggerSave()
      })

      // Wait for debounce and save to complete
      await waitFor(
        () => {
          expect(result.current.version).toBe(5)
        },
        { timeout: 1000 },
      )

      vi.useFakeTimers() // Restore fake timers
    })

    it('should send current version in save request', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, version: 2, saved_at: '2024-01-01T00:00:00Z' }),
      })

      const { result } = renderHook(() =>
        useAutoSave({
          taskId: 'test-task',
          editor: {
            getHTML: () => '<p>Content</p>',
            getText: () => 'Content',
            on: vi.fn(),
            off: vi.fn(),
          } as any,
          debounceMs: 100,
          initialVersion: 1,
        }),
      )

      act(() => {
        result.current.triggerSave()
      })

      await act(async () => {
        vi.advanceTimersByTime(100)
      })

      // Check that version was sent
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/html_notes/task/test-task/note'),
        expect.objectContaining({
          method: 'PUT',
          body: expect.stringContaining('"version":1'),
        }),
      )
    })
  })

  describe('Save Source', () => {
    it('marks programmatic replacements and leaves typed saves unmarked', async () => {
      vi.useRealTimers()
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, version: 2, saved_at: '2024-01-01T00:00:00Z' }),
      })
      let html = '<p>Before</p>'
      const editor = {
        getHTML: () => html,
        getText: () => 'Before',
        on: vi.fn(),
        off: vi.fn(),
      }
      const { result } = renderHook(() => useAutoSave({ taskId: 'test-task', editor: editor as any, initiallyClean: true }))

      html = '<p>Typed</p>'
      expect(await result.current.save()).toBe(true)
      const typedBody = JSON.parse(mockFetch.mock.calls[0][1].body as string)
      expect(typedBody.content).toBe('Typed')
      expect(typedBody.source).toBeUndefined()

      html = '<p>Replaced</p>'
      expect(await result.current.save('replace')).toBe(true)
      const replacedBody = JSON.parse(mockFetch.mock.calls[1][1].body as string)
      expect(replacedBody.content).toBe('Replaced')
      expect(replacedBody.source).toBe('replace')
      vi.useFakeTimers()
    })

    it('keeps the replace source when a failed replacement is retried', async () => {
      vi.useRealTimers()
      mockFetch
        .mockRejectedValueOnce(new TypeError('network down'))
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ success: true, version: 2, saved_at: '2024-01-01T00:00:00Z' }),
        })
      let html = '<p>Before</p>'
      const editor = {
        getHTML: () => html,
        getText: () => 'Before',
        on: vi.fn(),
        off: vi.fn(),
      }
      const { result } = renderHook(() => useAutoSave({ taskId: 'test-task', editor: editor as any, initiallyClean: true }))

      html = '<p>Replaced</p>'
      expect(await result.current.save('replace')).toBe(false)
      expect(await result.current.save()).toBe(true)
      const retryBody = JSON.parse(mockFetch.mock.calls[1][1].body as string)
      expect(retryBody.source).toBe('replace')
      vi.useFakeTimers()
    })

    it('sends unsaved typing with an immediate programmatic replacement', async () => {
      vi.useRealTimers()
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, version: 5, saved_at: '2024-01-01T00:00:00Z' }),
      })
      let html = '<p>Saved</p>'
      const editor = {
        getHTML: () => html,
        getText: () => 'Saved',
        on: vi.fn(),
        off: vi.fn(),
      }
      const { result } = renderHook(() =>
        useAutoSave({ taskId: 'test-task', editor: editor as any, initiallyClean: true, initialVersion: 4 }),
      )

      const typed = '<p>Typed before replace</p>'
      html = '<p>Replaced</p>'
      expect(await result.current.save('replace', typed)).toBe(true)

      expect(mockFetch).toHaveBeenCalledTimes(1)
      const body = JSON.parse(mockFetch.mock.calls[0][1].body as string)
      expect(body).toEqual({
        content: 'Replaced',
        version: 4,
        source: 'replace',
        before_replace_content: 'Typed before replace',
      })
      expect(mockFetch.mock.calls[0][1].keepalive).toBe(true)
      vi.useFakeTimers()
    })

    it('finishes queued replacements after unmount with keepalive requests', async () => {
      vi.useRealTimers()
      let finishFirst!: (response: unknown) => void
      mockFetch
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishFirst = resolve
            }),
        )
        .mockResolvedValue({
          ok: true,
          json: async () => ({ success: true, version: 6, saved_at: '2024-01-01T00:00:00Z' }),
        })
      let html = '<p>Saved</p>'
      const editor = {
        getHTML: () => html,
        getText: () => 'Typed',
        on: vi.fn(),
        off: vi.fn(),
      }
      const { result, unmount } = renderHook(() =>
        useAutoSave({ taskId: 'test-task', editor: editor as any, initiallyClean: true, initialVersion: 4 }),
      )

      html = '<p>First replace</p>'
      let firstSave!: Promise<boolean>
      act(() => {
        firstSave = result.current.save('replace', '<p>Typed</p>')
      })
      html = '<p>Second replace</p>'
      act(() => {
        void result.current.save('replace', '<p>First replace</p>')
        html = '<p>Typed after replace</p>'
        result.current.triggerSave()
      })
      unmount()
      await act(async () => {
        finishFirst({ ok: true, json: async () => ({ success: true, version: 5, saved_at: '2024-01-01T00:00:00Z' }) })
        expect(await firstSave).toBe(true)
      })

      expect(mockFetch).toHaveBeenCalledTimes(3)
      const firstBody = JSON.parse(mockFetch.mock.calls[0][1].body as string)
      expect(firstBody).toEqual({
        content: 'First replace',
        version: 4,
        source: 'replace',
        before_replace_content: 'Typed',
      })
      const secondBody = JSON.parse(mockFetch.mock.calls[1][1].body as string)
      expect(secondBody).toEqual({
        content: 'Second replace',
        version: 5,
        source: 'replace',
        before_replace_content: 'First replace',
      })
      const thirdBody = JSON.parse(mockFetch.mock.calls[2][1].body as string)
      expect(thirdBody).toEqual({ content: 'Typed after replace', version: 6 })
      expect(mockFetch.mock.calls[0][1].keepalive).toBe(true)
      expect(mockFetch.mock.calls[1][1].keepalive).toBe(true)
      vi.useFakeTimers()
    })

    it('flushes the next queued replacement on pagehide at the in-flight version with its digest', async () => {
      vi.useRealTimers()
      let finishFirst!: (response: unknown) => void
      let serverVersion = 4
      let serverContent = 'Saved'
      const apply = (body: { content: string; version: number; in_flight_sha256?: string }) => {
        const matchesVersion = body.version === serverVersion
        const matchesInFlight =
          body.version === serverVersion - 1 &&
          typeof body.in_flight_sha256 === 'string' &&
          createHash('sha256').update(serverContent, 'utf8').digest('hex') === body.in_flight_sha256
        if (!matchesVersion && !matchesInFlight) {
          return new Response(JSON.stringify({ detail: 'Version conflict' }), {
            status: 409,
            headers: { 'X-Server-Version': String(serverVersion) },
          })
        }
        serverVersion += 1
        serverContent = body.content
        return new Response(
          JSON.stringify({ success: true, version: serverVersion, saved_at: '2024-01-01T00:00:00Z' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      mockFetch
        .mockImplementationOnce(
          (_url: string, init: RequestInit) =>
            new Promise((resolve) => {
              const body = JSON.parse(String(init.body))
              finishFirst = () => resolve(apply(body))
            }),
        )
        .mockImplementationOnce(async (_url: string, init: RequestInit) =>
          apply(JSON.parse(String(init.body))),
        )
      let html = '<p>Saved</p>'
      const editor = {
        getHTML: () => html,
        getText: () => 'Typed',
        on: vi.fn(),
        off: vi.fn(),
      }
      const { result, unmount } = renderHook(() =>
        useAutoSave({ taskId: 'test-task', editor: editor as any, initiallyClean: true, initialVersion: 4 }),
      )

      html = '<p>First replace</p>'
      let firstSave!: Promise<boolean>
      act(() => {
        firstSave = result.current.save('replace', '<p>Typed</p>')
      })
      html = '<p>Second replace</p>'
      act(() => {
        void result.current.save('replace', '<p>First replace</p>')
      })
      html = '<p>Third replace</p>'
      act(() => {
        void result.current.save('replace', '<p>Second replace</p>')
        window.dispatchEvent(new Event('pagehide'))
      })

      expect(mockFetch).toHaveBeenCalledTimes(2)
      const nextBody = JSON.parse(mockFetch.mock.calls[1][1].body as string)
      expect(nextBody).toEqual({
        content: 'Third replace',
        version: 4,
        in_flight_sha256: createHash('sha256').update('First replace', 'utf8').digest('hex'),
        source: 'replace',
        before_replace_content: 'Typed',
      })
      expect(mockFetch.mock.calls[1][1].keepalive).toBe(true)
      await act(async () => {
        finishFirst({})
        expect(await firstSave).toBe(true)
        await Promise.resolve()
      })
      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(serverContent).toBe('Third replace')
      expect(serverVersion).toBe(5)
      expect(result.current.saveStatus).toBe('saved')
      expect(result.current.conflictInfo).toBeNull()
      act(() => {
        unmount()
      })
      expect(mockFetch).toHaveBeenCalledTimes(2)
      vi.useFakeTimers()
    })

    it('does not queue or flush replacements while disabled', async () => {
      let html = '<p>Saved</p>'
      const editor = {
        getHTML: () => html,
        getText: () => 'Typed',
        on: vi.fn(),
        off: vi.fn(),
      }
      const { result, unmount } = renderHook(() =>
        useAutoSave({
          taskId: 'test-task',
          editor: editor as any,
          initiallyClean: true,
          initialVersion: 4,
          enabled: false,
        }),
      )

      html = '<p>Replaced</p>'
      expect(await result.current.save('replace', '<p>Typed</p>')).toBe(true)
      unmount()
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('marks generated saves with their pre-replacement snapshot', async () => {
      vi.useRealTimers()
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, version: 5, saved_at: '2024-01-01T00:00:00Z' }),
      })
      let html = '<p>Saved</p>'
      const editor = {
        getHTML: () => html,
        getText: () => 'Saved',
        on: vi.fn(),
        off: vi.fn(),
      }
      const { result } = renderHook(() =>
        useAutoSave({ taskId: 'test-task', editor: editor as any, initiallyClean: true, initialVersion: 4 }),
      )

      html = '<p>Generated</p>'
      expect(await result.current.save('generate', '<p>Typed</p>')).toBe(true)

      expect(mockFetch).toHaveBeenCalledTimes(1)
      const body = JSON.parse(mockFetch.mock.calls[0][1].body as string)
      expect(body).toEqual({
        content: 'Generated',
        version: 4,
        source: 'generate',
        before_replace_content: 'Typed',
      })
      expect(mockFetch.mock.calls[0][1].keepalive).toBe(true)
      vi.useFakeTimers()
    })

    it('reports the markdown saved by the request and skips the callback when the next save fails', async () => {
      vi.useRealTimers()
      let finishFirst!: (response: unknown) => void
      let finishSecond!: (response: unknown) => void
      mockFetch
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishFirst = resolve
            }),
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishSecond = resolve
            }),
        )
      let html = '<p>Saved</p>'
      const editor = {
        getHTML: () => html,
        getText: () => '',
        on: vi.fn(),
        off: vi.fn(),
      }
      const onSaveComplete = vi.fn()
      const { result } = renderHook(() =>
        useAutoSave({
          taskId: 'test-task',
          editor: editor as any,
          initiallyClean: true,
          initialVersion: 4,
          onSaveComplete,
        }),
      )

      html = '<p>B</p>'
      let saving!: Promise<boolean>
      act(() => {
        saving = result.current.save()
      })
      html = '<p>C</p>'
      await act(async () => {
        finishFirst({
          ok: true,
          json: async () => ({ success: true, version: 5, saved_at: '2024-01-01T00:00:00Z' }),
        })
        for (let index = 0; index < 8; index += 1) await Promise.resolve()
      })
      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(onSaveComplete).toHaveBeenCalledTimes(1)
      expect(onSaveComplete).toHaveBeenLastCalledWith(5, 'B')
      expect(JSON.parse(mockFetch.mock.calls[1][1].body as string)).toEqual({ content: 'C', version: 5 })

      await act(async () => {
        finishSecond({ ok: false, status: 500, json: async () => ({ detail: 'Internal server error' }) })
        expect(await saving).toBe(false)
      })
      expect(onSaveComplete).toHaveBeenCalledTimes(1)
      html = '<p>B</p>'
      vi.useFakeTimers()
    })

    it('sends one replace save when the pre-replacement snapshot is already saved', async () => {
      vi.useRealTimers()
      mockFetch.mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, version: 4, saved_at: '2024-01-01T00:00:00Z' }),
      })
      let html = '<p>Before</p>'
      const editor = {
        getHTML: () => html,
        getText: () => 'Before',
        on: vi.fn(),
        off: vi.fn(),
      }
      const { result } = renderHook(() =>
        useAutoSave({ taskId: 'test-task', editor: editor as any, initiallyClean: true, initialVersion: 3 }),
      )

      html = '<p>Replaced</p>'
      expect(await result.current.save('replace', '<p>Before</p>')).toBe(true)

      expect(mockFetch).toHaveBeenCalledTimes(1)
      const body = JSON.parse(mockFetch.mock.calls[0][1].body as string)
      expect(body).toEqual({ content: 'Replaced', version: 3, source: 'replace' })
      vi.useFakeTimers()
    })

    it('clears a pending replace source after reloading the server version', async () => {
      vi.useRealTimers()
      mockFetch
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ detail: 'Version conflict' }), {
            status: 409,
            headers: { 'X-Server-Version': '5' },
          }),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({ task_id: 'test-task', format: 'markdown', content: 'Server text', version: 5 }),
            { status: 200 },
          ),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ success: true, version: 6, saved_at: '2024-01-01T00:00:00Z' }), {
            status: 200,
          }),
        )
      let html = '<p>Local replacement</p>'
      const editor = {
        getHTML: () => html,
        getText: () => 'Local replacement',
        commands: { setContent: vi.fn() },
        on: vi.fn(),
        off: vi.fn(),
      }
      const onSaveComplete = vi.fn()
      const { result } = renderHook(() =>
        useAutoSave({ taskId: 'test-task', editor: editor as any, initialVersion: 4, onSaveComplete }),
      )

      expect(await result.current.save('replace')).toBe(false)
      await waitFor(() => expect(result.current.conflictInfo?.serverVersion).toBe(5))
      await act(async () => {
        await result.current.resolveConflict('theirs')
      })
      expect(onSaveComplete).toHaveBeenLastCalledWith(5, 'Server text')
      html = '<p>Typed after reload</p>'
      expect(await result.current.save()).toBe(true)
      expect(onSaveComplete).toHaveBeenLastCalledWith(6, 'Typed after reload')

      const body = JSON.parse(mockFetch.mock.calls[2][1].body as string)
      expect(body.content).toBe('Typed after reload')
      expect(body.source).toBeUndefined()
      vi.useFakeTimers()
    })
  })

  describe('Save Status', () => {
    it('should update status to saving during save', async () => {
      let resolvePromise: () => void
      const promise = new Promise<void>((resolve) => {
        resolvePromise = resolve
      })

      mockFetch.mockImplementationOnce(async () => {
        await promise
        return {
          ok: true,
          json: async () => ({ success: true, version: 2, saved_at: '2024-01-01T00:00:00Z' }),
        }
      })

      const { result } = renderHook(() =>
        useAutoSave({
          taskId: 'test-task',
          editor: {
            getHTML: () => '<p>Content</p>',
            getText: () => 'Content',
            on: vi.fn(),
            off: vi.fn(),
          } as any,
          debounceMs: 10,
        }),
      )

      act(() => {
        result.current.triggerSave()
      })

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10)
      })

      // Status should be 'saving' while waiting
      expect(result.current.saveStatus).toBe('saving')

      // Resolve and complete
      await act(async () => {
        resolvePromise!()
        await promise
      })

      expect(result.current.saveStatus).toBe('saved')
    })

    it('should update status to saved after successful save', async () => {
      vi.useRealTimers()

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, version: 2, saved_at: '2024-01-01T00:00:00Z' }),
      })

      const { result } = renderHook(() =>
        useAutoSave({
          taskId: 'test-task',
          editor: {
            getHTML: () => '<p>Content</p>',
            getText: () => 'Content',
            on: vi.fn(),
            off: vi.fn(),
          } as any,
          debounceMs: 10,
        }),
      )

      act(() => {
        result.current.triggerSave()
      })

      await waitFor(
        () => {
          expect(result.current.saveStatus).toBe('saved')
        },
        { timeout: 1000 },
      )

      vi.useFakeTimers()
    })

    it('should update status to error on save failure', async () => {
      vi.useRealTimers()

      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: async () => ({ detail: 'Internal server error' }),
      })

      const { result } = renderHook(() =>
        useAutoSave({
          taskId: 'test-task',
          editor: {
            getHTML: () => '<p>Content</p>',
            getText: () => 'Content',
            on: vi.fn(),
            off: vi.fn(),
          } as any,
          debounceMs: 10,
        }),
      )

      act(() => {
        result.current.triggerSave()
      })

      await waitFor(
        () => {
          expect(result.current.saveStatus).toBe('error')
          expect(result.current.error).not.toBeNull()
        },
        { timeout: 1000 },
      )

      vi.useFakeTimers()
    })

    it('should update lastSaved timestamp after successful save', async () => {
      vi.useRealTimers()

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, version: 2, saved_at: '2024-01-01T12:00:00Z' }),
      })

      const { result } = renderHook(() =>
        useAutoSave({
          taskId: 'test-task',
          editor: {
            getHTML: () => '<p>Content</p>',
            getText: () => 'Content',
            on: vi.fn(),
            off: vi.fn(),
          } as any,
          debounceMs: 10,
        }),
      )

      expect(result.current.lastSaved).toBeNull()

      act(() => {
        result.current.triggerSave()
      })

      await waitFor(
        () => {
          expect(result.current.lastSaved).not.toBeNull()
        },
        { timeout: 1000 },
      )

      vi.useFakeTimers()
    })
  })

  describe('Conflict Detection', () => {
    it('should detect version conflict (409 status)', async () => {
      vi.useRealTimers()

      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 409,
        json: async () => ({
          detail: 'Version conflict: your version 1 does not match server version 5',
          server_version: 5,
        }),
      })

      const { result } = renderHook(() =>
        useAutoSave({
          taskId: 'test-task',
          editor: {
            getHTML: () => '<p>Content</p>',
            getText: () => 'Content',
            on: vi.fn(),
            off: vi.fn(),
          } as any,
          debounceMs: 10,
        }),
      )

      act(() => {
        result.current.triggerSave()
      })

      await waitFor(
        () => {
          expect(result.current.saveStatus).toBe('conflict')
        },
        { timeout: 1000 },
      )

      vi.useFakeTimers()
    })

    it('should store server version on conflict', async () => {
      vi.useRealTimers()

      mockFetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ detail: 'Version conflict' }), {
          status: 409,
          headers: { 'X-Server-Version': '10' },
        }),
      )

      const { result } = renderHook(() =>
        useAutoSave({
          taskId: 'test-task',
          editor: {
            getHTML: () => '<p>Content</p>',
            getText: () => 'Content',
            on: vi.fn(),
            off: vi.fn(),
          } as any,
          debounceMs: 10,
        }),
      )

      act(() => {
        result.current.triggerSave()
      })

      await waitFor(
        () => {
          expect(result.current.conflictInfo?.serverVersion).toBe(10)
        },
        { timeout: 1000 },
      )

      vi.useFakeTimers()
    })

    it('should provide resolveConflict method', async () => {
      const { result } = renderHook(() =>
        useAutoSave({
          taskId: 'test-task',
          editor: null,
        }),
      )

      expect(result.current.resolveConflict).toBeDefined()
      expect(typeof result.current.resolveConflict).toBe('function')
    })
  })

  describe('Manual Save', () => {
    it('should provide immediate save method', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, version: 2, saved_at: '2024-01-01T00:00:00Z' }),
      })

      const { result } = renderHook(() =>
        useAutoSave({
          taskId: 'test-task',
          editor: {
            getHTML: () => '<p>Content</p>',
            getText: () => 'Content',
            on: vi.fn(),
            off: vi.fn(),
          } as any,
          debounceMs: 5000, // Long debounce
        }),
      )

      // Call save immediately
      await act(async () => {
        await result.current.save()
      })

      // Should save without waiting for debounce
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })
  })

  describe('Leaving the editor', () => {
    const saved = { ok: true, json: async () => ({ success: true, version: 2, saved_at: '2024-01-01T00:00:00Z' }) }

    function setup(initialHtml = '<p>Content</p>') {
      let html = initialHtml
      const editor = { getHTML: () => html, getText: () => '', on: vi.fn(), off: vi.fn() } as any
      const hook = renderHook(() =>
        useAutoSave({ taskId: 'test-task', editor, debounceMs: 1000, initialVersion: 1 }),
      )
      return { ...hook, edit: (next: string) => (html = next) }
    }

    function sentSaves() {
      return mockFetch.mock.calls.map(([url, init]) => ({
        url: String(url),
        init: init as RequestInit,
        body: JSON.parse(String((init as RequestInit).body)),
      }))
    }

    it('flushes the pending edit on unmount with one keepalive save of the latest content', async () => {
      mockFetch.mockResolvedValue(saved)
      const { result, unmount, edit } = setup()

      act(() => {
        result.current.triggerSave()
      })
      edit('<p>Latest edit</p>')
      unmount()

      const [save, ...rest] = sentSaves()
      expect(rest).toHaveLength(0)
      expect(save.url).toMatch(/\/html_notes\/task\/test-task\/note$/)
      expect(save.init).toMatchObject({ method: 'PUT', keepalive: true })
      expect(save.body).toEqual({ content: 'Latest edit', version: 1 })

      await act(async () => {
        vi.advanceTimersByTime(1000)
      })
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('flushes the pending edit when the page is hidden, and not again on unmount', async () => {
      mockFetch.mockResolvedValue(saved)
      const { result, unmount, edit } = setup()

      act(() => {
        result.current.triggerSave()
      })
      edit('<p>Closing the tab</p>')
      act(() => {
        window.dispatchEvent(new Event('pagehide'))
      })

      expect(sentSaves()).toHaveLength(1)
      expect(sentSaves()[0].init.keepalive).toBe(true)
      expect(sentSaves()[0].body.content).toBe('Closing the tab')
      unmount()
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('sends nothing on unmount or pagehide when no edit is pending', () => {
      const { unmount } = setup()

      act(() => {
        window.dispatchEvent(new Event('pagehide'))
      })
      unmount()

      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('stops listening for pagehide after unmount', () => {
      const { unmount, result } = setup()
      unmount()
      act(() => {
        result.current.triggerSave()
      })

      window.dispatchEvent(new Event('pagehide'))

      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('Error Handling', () => {
    it('should handle network errors gracefully', async () => {
      vi.useRealTimers()

      mockFetch.mockRejectedValueOnce(new Error('Network error'))

      const { result } = renderHook(() =>
        useAutoSave({
          taskId: 'test-task',
          editor: {
            getHTML: () => '<p>Content</p>',
            getText: () => 'Content',
            on: vi.fn(),
            off: vi.fn(),
          } as any,
          debounceMs: 10,
        }),
      )

      act(() => {
        result.current.triggerSave()
      })

      await waitFor(
        () => {
          expect(result.current.saveStatus).toBe('error')
          expect(result.current.error?.message).toBe('Network error')
        },
        { timeout: 1000 },
      )

      vi.useFakeTimers()
    })

    it('should handle null editor gracefully', () => {
      const { result } = renderHook(() =>
        useAutoSave({
          taskId: 'test-task',
          editor: null,
        }),
      )

      // Should not throw
      act(() => {
        result.current.triggerSave()
      })

      expect(result.current.saveStatus).toBe('idle')
    })
  })

  describe('Saved Markdown', () => {
    function markdownEditor(initialHtml: string) {
      let html = initialHtml
      let doc = { id: 1 }
      const getHTML = vi.fn(() => html)
      const editor = {
        get state() {
          return { doc }
        },
        getHTML,
        getText: () => '',
        on: vi.fn(),
        off: vi.fn(),
      }
      return {
        editor: editor as any,
        getHTML,
        edit(nextHtml: string) {
          html = nextHtml
          doc = { id: doc.id + 1 }
        },
      }
    }

    const saveResponse = {
      ok: true,
      json: async () => ({ success: true, version: 2, saved_at: '2024-01-01T00:00:00Z' }),
    }

    it('returns the initial Markdown while the loaded document is saved', () => {
      const { editor } = markdownEditor('<p>Original</p>')
      const { result } = renderHook(() =>
        useAutoSave({ taskId: 'test-task', editor, initiallyClean: true, initialMarkdown: 'Original' }),
      )

      expect(result.current.savedMarkdown()).toBe('Original')
    })

    it('returns null after an edit and the original Markdown when undone', () => {
      const { editor, edit } = markdownEditor('<p>Original</p>')
      const { result } = renderHook(() =>
        useAutoSave({ taskId: 'test-task', editor, initiallyClean: true, initialMarkdown: 'Original' }),
      )

      edit('<p>Changed</p>')
      expect(result.current.savedMarkdown()).toBeNull()
      edit('<p>Original</p>')
      expect(result.current.savedMarkdown()).toBe('Original')
    })

    it('returns the Markdown sent by the save once it completes', async () => {
      vi.useRealTimers()
      mockFetch.mockResolvedValue(saveResponse)
      const { editor, edit } = markdownEditor('<p>Original</p>')
      const { result } = renderHook(() =>
        useAutoSave({ taskId: 'test-task', editor, initiallyClean: true, initialMarkdown: 'Original' }),
      )

      edit('<p>Saved body</p>')
      expect(result.current.savedMarkdown()).toBeNull()
      expect(await result.current.save()).toBe(true)
      const sent = JSON.parse(mockFetch.mock.calls[0][1].body as string).content
      expect(result.current.savedMarkdown()).toBe(sent)
      vi.useFakeTimers()
    })

    it('stays null after an edit made during a save until the next save finishes', async () => {
      vi.useRealTimers()
      let finishFirst!: (response: unknown) => void
      let finishNext!: (response: unknown) => void
      mockFetch
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishFirst = resolve
            }),
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishNext = resolve
            }),
        )
      const { editor, edit } = markdownEditor('<p>Original</p>')
      const { result } = renderHook(() =>
        useAutoSave({ taskId: 'test-task', editor, initiallyClean: true, initialMarkdown: 'Original' }),
      )

      edit('<p>Second</p>')
      let saving!: Promise<boolean>
      act(() => {
        saving = result.current.save()
      })
      edit('<p>Third</p>')
      await act(async () => {
        finishFirst(saveResponse)
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(finishNext).toBeDefined()
      expect(result.current.savedMarkdown()).toBeNull()

      await act(async () => {
        finishNext(saveResponse)
        expect(await saving).toBe(true)
      })
      expect(result.current.savedMarkdown()).toBe('Third')
      vi.useFakeTimers()
    })

    it('returns null after a save fails', async () => {
      vi.useRealTimers()
      mockFetch.mockRejectedValueOnce(new Error('network down'))
      const { editor, edit } = markdownEditor('<p>Original</p>')
      const { result } = renderHook(() =>
        useAutoSave({ taskId: 'test-task', editor, initiallyClean: true, initialMarkdown: 'Original' }),
      )

      edit('<p>Unsaved</p>')
      let saved = true
      await act(async () => {
        saved = await result.current.save()
      })
      expect(saved).toBe(false)
      expect(result.current.saveStatus).toBe('error')
      expect(result.current.savedMarkdown()).toBeNull()
      vi.useFakeTimers()
    })

    it('returns null after the pagehide flush fails', async () => {
      vi.useRealTimers()
      mockFetch.mockRejectedValueOnce(new Error('network down'))
      const { editor, edit } = markdownEditor('<p>Original</p>')
      const { result } = renderHook(() =>
        useAutoSave({ taskId: 'test-task', editor, initiallyClean: true, initialMarkdown: 'Original' }),
      )

      act(() => {
        result.current.triggerSave()
      })
      edit('<p>Unsaved</p>')
      act(() => {
        window.dispatchEvent(new Event('pagehide'))
      })
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      expect(result.current.savedMarkdown()).toBeNull()
      vi.useFakeTimers()
    })

    it('does not call getHTML again while the document is unchanged', () => {
      const { editor, getHTML } = markdownEditor('<p>Original</p>')
      const { result } = renderHook(() =>
        useAutoSave({ taskId: 'test-task', editor, initiallyClean: true, initialMarkdown: 'Original' }),
      )

      getHTML.mockClear()
      expect(result.current.savedMarkdown()).toBe('Original')
      expect(result.current.savedMarkdown()).toBe('Original')
      expect(getHTML).not.toHaveBeenCalled()
    })
  })
})
