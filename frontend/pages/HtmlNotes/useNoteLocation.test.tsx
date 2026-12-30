import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, renderHook, screen, waitFor } from '@testing-library/react'
import { BrowserRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import { lazy, Suspense, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useNoteLocation, type NoteLocation } from './useNoteLocation'
import type { HtmlNoteView } from './types'
import {
  loadReadingPosition,
  readHistoryLinkAppliedTask,
  restoreReloadedEntry,
  saveReadingPosition,
  writeHistoryLinkApplied,
  writeHistoryReadingPosition,
} from './noteReadingPosition'
import { TEST_URL_PANELS } from '../../test/workbenchFixture'

const wrapper = ({ children }: { children: ReactNode }) => <BrowserRouter>{children}</BrowserRouter>

const COMMIT_DELAY = 500

const noteFor = (taskId: string) => ({ id: `${taskId}-note.md`, taskId, fileName: 'note.md' }) as HtmlNoteView
const NOTES = ['task-a', 'task-b', 'task-c'].map(noteFor)

function useLocationWith(selectedTaskId: string | null) {
  return useNoteLocation({ notes: NOTES, loadingNotes: false, selectedTaskId, urlPanels: TEST_URL_PANELS, selectNote: vi.fn() })
}

function setup(initialUrl: string, selectedTaskId: string | null) {
  window.history.replaceState({}, '', initialUrl)
  return renderHook(({ taskId }: { taskId: string | null }) => useLocationWith(taskId), {
    wrapper,
    initialProps: { taskId: selectedTaskId },
  })
}

describe('useNoteLocation reading position', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    window.sessionStorage.clear()
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('keeps the scroll position out of React state and exposes the coarse position', () => {
    const { result } = setup('/html-notes?note=task-a', 'task-a')
    act(() =>
      result.current.reportReadingPosition('task-a', { scrollTop: 500, headingId: 'method', page: 3, hash: 'h' }),
    )
    expect(result.current.readingPosition).toEqual({ headingId: 'method', page: 3, hash: 'h' })
  })

  it('ignores reports for a note that is not selected', () => {
    const { result } = setup('/html-notes?note=task-a', 'task-a')
    act(() => result.current.reportReadingPosition('task-b', { page: 9, hash: 'x' }))
    expect(result.current.readingPosition).toEqual({})
  })

  it('writes sec, pdf and p into the URL with replace and records the position in history.state', () => {
    const { result } = setup('/html-notes?note=task-a&importedTaskId=keep', 'task-a')
    writeHistoryLinkApplied('task-a')
    const entries = window.history.length
    act(() =>
      result.current.reportReadingPosition('task-a', { scrollTop: 500, headingId: 'method', page: 3, hash: 'h' }),
    )
    expect(window.location.search).not.toContain('sec=')

    act(() => {
      vi.advanceTimersByTime(COMMIT_DELAY)
    })

    const params = new URLSearchParams(window.location.search)
    expect(Object.fromEntries(params)).toEqual({
      note: 'task-a',
      importedTaskId: 'keep',
      sec: 'method',
      pdf: 'h',
      p: '3',
    })
    expect(window.history.length).toBe(entries)
    expect(window.history.state.usr.noteReadingPosition).toEqual({
      taskId: 'task-a',
      scrollTop: 500,
      headingId: 'method',
      page: 3,
      hash: 'h',
    })
    expect(loadReadingPosition('task-a')).toEqual({ scrollTop: 500, headingId: 'method', page: 3, hash: 'h' })
  })

  it('writes a zero or changed video time into t and history, then restores it after reload', () => {
    const { result, unmount } = setup('/html-notes?note=task-a', 'task-a')
    writeHistoryLinkApplied('task-a')
    act(() => result.current.reportReadingPosition('task-a', { scrollTop: 200, videoTime: 0 }))
    act(() => {
      vi.advanceTimersByTime(COMMIT_DELAY)
    })
    expect(new URLSearchParams(window.location.search).get('t')).toBe('0')
    expect(window.history.state.usr.noteReadingPosition).toMatchObject({ taskId: 'task-a', videoTime: 0 })

    act(() => result.current.reportReadingPosition('task-a', { videoTime: 90 }))
    act(() => {
      vi.advanceTimersByTime(COMMIT_DELAY)
    })
    expect(new URLSearchParams(window.location.search).get('t')).toBe('90')
    expect(result.current.readingPosition).toEqual({})
    unmount()

    const reloaded = setup('/html-notes?note=task-a&t=90', 'task-a')
    expect(reloaded.result.current.restoreRequest).toMatchObject({
      taskId: 'task-a',
      position: { videoTime: 90 },
    })
  })

  it('keeps link-named pdf, p and t values in the URL until the entry link is applied', () => {
    const { result } = setup('/html-notes?note=task-a&pdf=linkHash&p=2&t=5', 'task-a')
    const read = { scrollTop: 500, headingId: 'method', page: 3, hash: 'readHash', videoTime: 0 }
    act(() => result.current.reportReadingPosition('task-a', read))
    act(() => {
      vi.advanceTimersByTime(COMMIT_DELAY)
    })

    expect(Object.fromEntries(new URLSearchParams(window.location.search))).toEqual({
      note: 'task-a',
      pdf: 'linkHash',
      p: '2',
      t: '5',
      sec: 'method',
    })
    expect(window.history.state.usr.noteReadingPosition).toEqual({ taskId: 'task-a', ...read })
    expect(loadReadingPosition('task-a')).toEqual(read)

    act(() => result.current.markLinkApplied('task-a'))
    act(() => result.current.reportReadingPosition('task-a', { scrollTop: 501 }))
    act(() => {
      vi.advanceTimersByTime(COMMIT_DELAY)
    })
    expect(Object.fromEntries(new URLSearchParams(window.location.search))).toEqual({
      note: 'task-a',
      pdf: 'readHash',
      p: '3',
      t: '0',
      sec: 'method',
    })
  })

  it('does not write a read PDF position into an unapplied panel link URL', () => {
    const { result } = setup('/html-notes?note=task-a&panel=vibe', 'task-a')
    act(() =>
      result.current.reportReadingPosition('task-a', {
        scrollTop: 500,
        headingId: 'method',
        page: 3,
        hash: 'readHash',
      }),
    )
    act(() => {
      vi.advanceTimersByTime(COMMIT_DELAY)
    })

    expect(Object.fromEntries(new URLSearchParams(window.location.search))).toEqual({
      note: 'task-a',
      panel: 'vibe',
      sec: 'method',
    })
    expect(window.history.state.usr.noteReadingPosition).toMatchObject({
      taskId: 'task-a',
      scrollTop: 500,
      headingId: 'method',
      page: 3,
      hash: 'readHash',
    })

    act(() => result.current.markLinkApplied('task-a'))
    act(() => result.current.reportReadingPosition('task-a', { scrollTop: 501 }))
    act(() => {
      vi.advanceTimersByTime(COMMIT_DELAY)
    })
    expect(Object.fromEntries(new URLSearchParams(window.location.search))).toEqual({
      note: 'task-a',
      panel: 'vibe',
      sec: 'method',
      pdf: 'readHash',
      p: '3',
    })
  })

  it('keeps video playback time out of the coarse reading state', () => {
    const { result } = setup('/html-notes?note=task-a', 'task-a')
    const initial = result.current.readingPosition
    act(() => result.current.reportReadingPosition('task-a', { videoTime: 12 }))
    expect(result.current.readingPosition).toBe(initial)
    expect(result.current.readingPosition).toEqual({})
    act(() => result.current.reportReadingPosition('task-a', { videoTime: 13 }))
    expect(result.current.readingPosition).toBe(initial)
  })

  it('keeps the history position when a panel toggle replaces the entry', () => {
    const { result } = setup('/html-notes?note=task-a', 'task-a')
    act(() => result.current.reportReadingPosition('task-a', { scrollTop: 500, headingId: 'method' }))
    act(() => {
      vi.advanceTimersByTime(COMMIT_DELAY)
    })

    act(() => result.current.setPanel('chat'))

    expect(new URLSearchParams(window.location.search).get('panel')).toBe('chat')
    expect(window.history.state.usr.noteReadingPosition).toMatchObject({ taskId: 'task-a', scrollTop: 500 })
  })

  it('keeps the applied-link marker when a URL replace names a panel', () => {
    const { result } = setup('/html-notes?note=task-a', 'task-a')
    writeHistoryLinkApplied('task-a')

    act(() => result.current.setPanel('chat'))

    expect(new URLSearchParams(window.location.search).get('panel')).toBe('chat')
    expect(readHistoryLinkAppliedTask()).toBe('task-a')
  })

  it('writes the applied-link marker together with a panel URL in one replace', () => {
    const { result } = setup('/html-notes?note=task-a', 'task-a')
    act(() => result.current.markLinkApplied('task-a'))
    const replace = vi.spyOn(window.history, 'replaceState')
    const push = vi.spyOn(window.history, 'pushState')

    act(() => result.current.setPanel('chat'))

    expect(push).not.toHaveBeenCalled()
    expect(replace).toHaveBeenCalledTimes(1)
    const [state, , url] = replace.mock.calls[0]
    const params = new URL(String(url), 'http://localhost').searchParams
    expect(params.get('note')).toBe('task-a')
    expect(params.get('panel')).toBe('chat')
    expect((state as { usr?: Record<string, unknown> }).usr).toMatchObject({ noteLinkAppliedTask: 'task-a' })
    replace.mockRestore()
    push.mockRestore()
  })

  it('writes the reading position and the marker together in one replace', () => {
    const { result } = setup('/html-notes?note=task-a', 'task-a')
    act(() => result.current.markLinkApplied('task-a'))
    const replace = vi.spyOn(window.history, 'replaceState')

    act(() =>
      result.current.reportReadingPosition('task-a', { scrollTop: 500, headingId: 'method', page: 3, hash: 'h' }),
    )
    act(() => {
      vi.advanceTimersByTime(COMMIT_DELAY)
    })

    expect(replace).toHaveBeenCalledTimes(1)
    const [state, , url] = replace.mock.calls[0]
    const params = new URL(String(url), 'http://localhost').searchParams
    expect(Object.fromEntries(params)).toMatchObject({
      note: 'task-a',
      sec: 'method',
      pdf: 'h',
      p: '3',
    })
    expect((state as { usr?: Record<string, unknown> }).usr).toMatchObject({
      noteLinkAppliedTask: 'task-a',
      noteReadingPosition: { taskId: 'task-a', scrollTop: 500, headingId: 'method', page: 3, hash: 'h' },
    })
    replace.mockRestore()
  })

  it('restores a lost entry before applying its PDF link and uses the position reached during reload', async () => {
    vi.stubGlobal('navigation', { currentEntry: { key: 'k1' } })
    const url = '/html-notes?note=task-a&pdf=h&p=2&panel=vibe'
    const { result, unmount } = setup(url, 'task-a')
    act(() => result.current.markLinkApplied('task-a'))
    writeHistoryReadingPosition('task-a', { hash: 'h', page: 2 })
    act(() => result.current.reportReadingPosition('task-a', { headingId: 'intro' }))
    act(() => {
      window.dispatchEvent(new Event('beforeunload'))
    })
    expect(window.location.pathname + window.location.search).toBe(url)
    const latest = { hash: 'h', page: 3, headingId: 'results', scrollTop: 420 }
    act(() => {
      result.current.reportReadingPosition('task-a', latest)
      window.dispatchEvent(new PageTransitionEvent('pagehide'))
    })
    unmount()

    window.history.replaceState({ idx: 0, usr: { noteReadingPosition: { taskId: 'task-a', page: 2 } } }, '', url)
    vi.stubGlobal('performance', { getEntriesByType: () => [{ type: 'reload' }] })
    vi.resetModules()
    // Both module instances share the same window, which already has the document listeners.
    const registration = vi.spyOn(window, 'addEventListener').mockImplementation(() => {})
    const { useNoteLocation: useReloadedLocation } = await import('./useNoteLocation').finally(() => registration.mockRestore())
    const reloaded = renderHook(
      () => useReloadedLocation({ notes: NOTES, loadingNotes: false, selectedTaskId: 'task-a', selectNote: vi.fn() }),
      { wrapper },
    )
    expect(readHistoryLinkAppliedTask()).toBe('task-a')
    expect(reloaded.result.current.restoreRequest).toMatchObject({ urlPdf: false, position: latest })
  })

  it('remembers the entry even if the note page unmounts before pagehide', () => {
    const url = '/html-notes?note=task-a&panel=vibe'
    vi.stubGlobal('navigation', { currentEntry: { key: 'k1' } })
    const { result, unmount } = setup(url, 'task-a')
    act(() => result.current.markLinkApplied('task-a'))
    window.dispatchEvent(new Event('beforeunload'))
    window.history.pushState({}, '', '/paper-reader')
    vi.stubGlobal('navigation', { currentEntry: { key: 'k2' } })
    unmount()
    window.dispatchEvent(new PageTransitionEvent('pagehide'))

    window.history.replaceState({}, '', url)
    vi.stubGlobal('performance', { getEntriesByType: () => [{ type: 'reload' }] })
    restoreReloadedEntry()
    expect(readHistoryLinkAppliedTask()).toBe('task-a')
  })

  it('keeps node, panel and scroll updates live when the document stays after beforeunload', () => {
    const { result } = setup('/html-notes?note=task-a&panel=map', 'task-a')
    window.dispatchEvent(new Event('beforeunload'))
    act(() => result.current.setNode('p1'))
    expect(new URLSearchParams(window.location.search).get('node')).toBe('p1')
    act(() => result.current.setPanel('vibe'))
    act(() => {
      result.current.reportReadingPosition('task-a', { headingId: 'results' })
      vi.advanceTimersByTime(COMMIT_DELAY)
    })
    expect(Object.fromEntries(new URLSearchParams(window.location.search))).toEqual({
      note: 'task-a',
      panel: 'vibe',
      sec: 'results',
    })
  })

  it('flushes the position to storage when the page is hidden', () => {
    const { result } = setup('/html-notes?note=task-a', 'task-a')
    act(() => result.current.reportReadingPosition('task-a', { scrollTop: 321 }))
    act(() => {
      window.dispatchEvent(new Event('pagehide'))
    })
    expect(loadReadingPosition('task-a')).toEqual({ scrollTop: 321 })
  })

  describe('restore request', () => {
    it('comes from the history entry first', () => {
      window.history.replaceState({}, '', '/html-notes?note=task-a&sec=url-heading')
      writeHistoryReadingPosition('task-a', { scrollTop: 700, headingId: 'state-heading' })
      saveReadingPosition('task-a', { scrollTop: 10 })
      const { result } = renderHook(() => useLocationWith('task-a'), { wrapper })
      expect(result.current.restoreRequest).toMatchObject({
        taskId: 'task-a',
        position: { scrollTop: 700, headingId: 'state-heading' },
      })
    })

    it('uses the video time of a shared link when there is no history entry', () => {
      const { result } = setup('/html-notes?note=task-a&t=90', 'task-a')
      expect(result.current.restoreRequest).toMatchObject({
        taskId: 'task-a',
        position: { videoTime: 90 },
      })
    })

    it('uses the section, PDF and page of a shared link when there is no history entry', () => {
      const { result } = setup('/html-notes?note=task-a&sec=method&pdf=h1&p=4', 'task-a')
      expect(result.current.restoreRequest).toMatchObject({
        taskId: 'task-a',
        position: { headingId: 'method', hash: 'h1', page: 4 },
        urlPdf: true,
        urlVideo: false,
      })
    })

    it('records that the URL named a video position', () => {
      const { result } = setup('/html-notes?note=task-a&t=42', 'task-a')
      expect(result.current.restoreRequest).toMatchObject({
        taskId: 'task-a',
        position: { videoTime: 42 },
        urlPdf: false,
        urlVideo: true,
      })
    })

    it('does not treat a remembered position or another note URL as a URL-named PDF', () => {
      saveReadingPosition('task-b', { page: 7, hash: 'h1' })
      const { result } = setup('/html-notes?note=task-a&pdf=h1&p=7', 'task-a')
      expect(result.current.restoreRequest).toMatchObject({
        taskId: 'task-a',
        position: { page: 7, hash: 'h1' },
        urlPdf: true,
      })
      result.current // keep the first request
      const switched = renderHook(
        ({ taskId }: { taskId: string }) => useLocationWith(taskId),
        { wrapper, initialProps: { taskId: 'task-b' } },
      )
      expect(switched.result.current.restoreRequest).toMatchObject({
        taskId: 'task-b',
        position: { page: 7, hash: 'h1' },
        urlPdf: false,
        urlVideo: false,
      })
    })

    it('does not record URL PDF or video flags when the entry already applied its link', () => {
      window.history.replaceState({}, '', '/html-notes?note=task-a&pdf=h1&p=4&t=30')
      writeHistoryLinkApplied('task-a')
      const { result } = renderHook(() => useLocationWith('task-a'), { wrapper })
      expect(result.current.restoreRequest).toMatchObject({
        taskId: 'task-a',
        position: { hash: 'h1', page: 4, videoTime: 30 },
        urlPdf: false,
        urlVideo: false,
      })
    })

    it('falls back to the position remembered for the task in sessionStorage', () => {
      saveReadingPosition('task-b', { scrollTop: 900, headingId: 'results' })
      const { result } = setup('/html-notes?note=task-b', 'task-b')
      expect(result.current.restoreRequest).toMatchObject({
        taskId: 'task-b',
        position: { scrollTop: 900, headingId: 'results' },
        urlPdf: false,
        urlVideo: false,
      })
    })

    it('asks a note that was never read to open at the top', () => {
      const { result } = setup('/html-notes?note=task-c', 'task-c')
      expect(result.current.restoreRequest).toMatchObject({ taskId: 'task-c', position: {} })
    })

    it('does not carry the previous note position over to a note that was never read', () => {
      const { result, rerender } = setup('/html-notes?note=task-a', 'task-a')
      act(() =>
        result.current.reportReadingPosition('task-a', { scrollTop: 8000, headingId: 'method', page: 15, hash: 'h' }),
      )
      rerender({ taskId: 'task-c' })
      expect(result.current.restoreRequest).toMatchObject({ taskId: 'task-c', position: {} })
      expect(result.current.restoreRequest?.position).toEqual({})
      expect(result.current.readingPosition).toEqual({})
    })

    it('is renewed with a new token when another note is selected', () => {
      saveReadingPosition('task-a', { scrollTop: 100 })
      saveReadingPosition('task-b', { scrollTop: 200 })
      const { result, rerender } = setup('/html-notes?note=task-a', 'task-a')
      const first = result.current.restoreRequest
      rerender({ taskId: 'task-b' })
      expect(result.current.restoreRequest).toMatchObject({ taskId: 'task-b', position: { scrollTop: 200 } })
      expect(result.current.restoreRequest?.token).not.toBe(first?.token)
    })

    it('records the leaving note position in sessionStorage when another note is selected', () => {
      const { result, rerender } = setup('/html-notes?note=task-a', 'task-a')
      act(() => result.current.reportReadingPosition('task-a', { scrollTop: 640, headingId: 'method' }))
      rerender({ taskId: 'task-b' })
      expect(loadReadingPosition('task-a')).toEqual({ scrollTop: 640, headingId: 'method' })
    })
  })
})

/** A hook host with real selection state, the way HtmlNotes drives it. */
function useHost(options: { initial: string | null; notes?: HtmlNoteView[]; loadingNotes?: boolean; cardOpen?: boolean }) {
  const notes = options.notes ?? NOTES
  const [selected, setSelected] = useState<string | null>(options.initial)
  const [cardOpen, setCardOpen] = useState(options.cardOpen ?? false)
  const selectNote = useMemo(
    () => vi.fn((noteId: string) => setSelected(notes.find((note) => note.id === noteId)?.taskId ?? null)),
    [notes],
  )
  const location = useNoteLocation({
    notes,
    loadingNotes: options.loadingNotes ?? false,
    selectedTaskId: selected,
    cardOpen,
    urlPanels: TEST_URL_PANELS,
    selectNote,
  })
  return { ...location, selected, setSelected, setCardOpen, selectNote }
}

function host(initialUrl: string, options: Parameters<typeof useHost>[0]) {
  window.history.replaceState({}, '', initialUrl)
  window.sessionStorage.clear()
  return renderHook(() => useHost(options), { wrapper })
}

describe('useNoteLocation off-page writes', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    window.sessionStorage.clear()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  const LoadingPage = lazy(() => new Promise<never>(() => {}))

  interface AppHandles {
    view: { current: NoteLocation | null }
    navigate: { current: ReturnType<typeof useNavigate> | null }
  }

  // Navigates away in a layout effect as soon as the position commit lands in the URL:
  // after the commit, before the note page's passive effects read location.
  function RaceProbe({ handles }: { handles: AppHandles }) {
    const location = useLocation()
    const navigate = useNavigate()
    const firedRef = useRef(false)
    handles.navigate.current = navigate
    useLayoutEffect(() => {
      if (firedRef.current) return
      if (!new URLSearchParams(location.search).has('sec')) return
      firedRef.current = true
      navigate('/paper-reader')
    }, [location.search, navigate])
    return null
  }

  function NotesRoute({ view }: { view: AppHandles['view'] }) {
    const location = useNoteLocation({
      notes: NOTES,
      loadingNotes: false,
      selectedTaskId: 'task-a',
      urlPanels: TEST_URL_PANELS,
      selectNote: vi.fn(),
    })
    view.current = location
    return <p>Notes page</p>
  }

  // Like the app: a page whose code is still loading hides the notes page and keeps it mounted.
  function renderApp(initialUrl: string) {
    window.history.replaceState({}, '', initialUrl)
    const handles: AppHandles = { view: { current: null }, navigate: { current: null } }
    render(
      <BrowserRouter>
        <RaceProbe handles={handles} />
        <Suspense fallback={<p>Loading page</p>}>
          <Routes>
            <Route path="/html-notes" element={<NotesRoute view={handles.view} />} />
            <Route path="/paper-reader" element={<LoadingPage />} />
          </Routes>
        </Suspense>
      </BrowserRouter>,
    )
    return handles
  }

  const commitSection = (handles: AppHandles) => {
    act(() => handles.view.current!.reportReadingPosition('task-a', { headingId: 'method' }))
    act(() => {
      vi.advanceTimersByTime(COMMIT_DELAY)
    })
  }

  const currentUrl = () => `${window.location.pathname}${window.location.search}`

  it('keeps the new page when navigation starts before the position commit effects read location', async () => {
    const handles = renderApp('/html-notes?note=task-a')
    commitSection(handles)

    expect(currentUrl()).toBe('/paper-reader')
    expect(screen.getByText('Loading page')).toBeInTheDocument()
  })

  it('writes the note back into the URL when returning to the notes page', async () => {
    const handles = renderApp('/html-notes?note=task-a')
    commitSection(handles)
    expect(currentUrl()).toBe('/paper-reader')

    await act(async () => handles.navigate.current!('/html-notes'))

    expect(currentUrl()).toBe('/html-notes?note=task-a')
    expect(screen.queryByText('Loading page')).not.toBeInTheDocument()
  })

  it('names the note after an address with a trailing slash moves to the plain path', async () => {
    const handles = renderApp('/html-notes/?note=task-a')
    await act(async () => handles.navigate.current!('/html-notes'))

    expect(currentUrl()).toBe('/html-notes?note=task-a')
  })

  it('ignores panel writes while another page is shown', () => {
    const handles = renderApp('/html-notes?note=task-a')
    commitSection(handles)
    expect(currentUrl()).toBe('/paper-reader')

    act(() => handles.view.current!.setPanel('vibe'))

    expect(currentUrl()).toBe('/paper-reader')
  })
})

describe('useNoteLocation note selection and URL', () => {
  it('selects the note named in the URL once the list has it', () => {
    const { result } = host('/html-notes?note=task-b', { initial: null })
    expect(result.current.selectNote).toHaveBeenCalledWith('task-b-note.md')
    expect(result.current.selected).toBe('task-b')
  })

  it('waits while the note list is loading', () => {
    const { result } = host('/html-notes?note=task-b', { initial: null, loadingNotes: true })
    expect(result.current.selectNote).not.toHaveBeenCalled()
  })

  it('writes the default selection into the URL without adding a history entry', () => {
    const entries = window.history.length
    host('/html-notes', { initial: 'task-a' })
    expect(window.location.search).toBe('?note=task-a')
    expect(window.history.length).toBe(entries)
  })

  it('pushes a history entry when another note is selected, and Back returns to the previous note', async () => {
    const { result } = host('/html-notes?note=task-a', { initial: 'task-a' })
    const entries = window.history.length

    act(() => result.current.setSelected('task-b'))
    expect(window.location.search).toBe('?note=task-b')
    expect(window.history.length).toBe(entries + 1)

    act(() => window.history.back())
    await waitFor(() => expect(result.current.selected).toBe('task-a'))
    expect(window.location.search).toBe('?note=task-a')

    act(() => window.history.forward())
    await waitFor(() => expect(result.current.selected).toBe('task-b'))
    expect(window.location.search).toBe('?note=task-b')
  })

  it('marks a pushed note entry for the target note when the leaving entry applied its link', () => {
    const { result } = host('/html-notes?note=task-a&panel=map', { initial: 'task-a' })
    act(() => writeHistoryLinkApplied('task-a'))
    const push = vi.spyOn(window.history, 'pushState')

    act(() => result.current.setSelected('task-b'))

    const last = push.mock.calls.at(-1)
    expect(last).toBeDefined()
    if (!last) throw new Error('expected a pushed history entry')
    const [state, , url] = last
    expect(Object.fromEntries(new URL(String(url), 'http://localhost').searchParams)).toEqual({
      note: 'task-b',
      panel: 'map',
    })
    expect((state as { usr?: Record<string, unknown> }).usr).toMatchObject({ noteLinkAppliedTask: 'task-b' })
    expect(readHistoryLinkAppliedTask()).toBe('task-b')
    push.mockRestore()
  })

  it('leaves a pushed entry unmarked while the leaving entry still has an unapplied panel link', () => {
    const { result } = host('/html-notes?note=task-a&panel=vibe', { initial: 'task-a' })
    const push = vi.spyOn(window.history, 'pushState')

    act(() => result.current.setSelected('task-b'))

    const last = push.mock.calls.at(-1)
    expect(last).toBeDefined()
    if (!last) throw new Error('expected a pushed history entry')
    const [state, , url] = last
    expect(Object.fromEntries(new URL(String(url), 'http://localhost').searchParams)).toEqual({
      note: 'task-b',
      panel: 'vibe',
    })
    expect((state as { usr?: Record<string, unknown> }).usr?.noteLinkAppliedTask).toBeUndefined()
    expect(readHistoryLinkAppliedTask()).toBeNull()
    push.mockRestore()
  })

  it('restores a legacy entry on Back and writes its marker and position into usr', async () => {
    const base = { key: 'legacy', idx: 1 }
    const noteReadingPosition = { taskId: 'task-a', scrollTop: 840, hash: 'h', page: 1 }
    window.history.replaceState(
      { ...base, usr: { keep: true }, noteReadingPosition, noteLinkAppliedTask: 'task-a' },
      '',
      '/html-notes?note=task-a&pdf=h&p=1',
    )
    window.history.pushState({ key: 'next', idx: 2 }, '', '/html-notes?note=task-b')
    const { result } = renderHook(() => useHost({ initial: 'task-b' }), { wrapper })

    act(() => window.history.back())
    await waitFor(() =>
      expect(result.current.restoreRequest).toMatchObject({
        taskId: 'task-a',
        urlPdf: false,
        position: { scrollTop: 840, hash: 'h', page: 1 },
      }),
    )
    expect(readHistoryLinkAppliedTask()).toBe('task-a')
    act(() => window.dispatchEvent(new PageTransitionEvent('pagehide')))
    expect(window.history.state).toEqual({
      ...base,
      usr: { keep: true, noteReadingPosition, noteLinkAppliedTask: 'task-a' },
    })
  })

  it('goes Back to the previous note at the position it was left at', async () => {
    const { result } = host('/html-notes?note=task-a', { initial: 'task-a' })
    act(() => result.current.reportReadingPosition('task-a', { scrollTop: 840, headingId: 'method' }))

    act(() => result.current.setSelected('task-b'))
    act(() => window.history.back())

    await waitFor(() => expect(result.current.selected).toBe('task-a'))
    await waitFor(() =>
      expect(result.current.restoreRequest).toMatchObject({
        taskId: 'task-a',
        position: { scrollTop: 840, headingId: 'method' },
      }),
    )
  })

  it('restores a note opened again from the list at its remembered position', () => {
    const { result } = host('/html-notes?note=task-a', { initial: 'task-a' })
    act(() => result.current.reportReadingPosition('task-a', { scrollTop: 420 }))
    act(() => result.current.setSelected('task-b'))
    expect(result.current.restoreRequest).toMatchObject({ taskId: 'task-b', position: {} })

    act(() => result.current.setSelected('task-a'))
    expect(result.current.restoreRequest).toMatchObject({ taskId: 'task-a', position: { scrollTop: 420 } })
  })

  it('writes the open note back when a navigation drops it from the URL', async () => {
    const { result } = host('/html-notes?note=task-a', { initial: 'task-a' })
    act(() => window.history.pushState({}, '', '/html-notes'))
    act(() => window.dispatchEvent(new PopStateEvent('popstate')))
    await waitFor(() => expect(window.location.search).toBe('?note=task-a'))
    expect(result.current.selected).toBe('task-a')
  })

  it('replaces an unknown note in the URL with the open note', () => {
    const entries = window.history.length
    const { result } = host('/html-notes?note=gone&sec=x', { initial: 'task-a' })
    expect(window.location.search).toBe('?note=task-a')
    expect(window.history.length).toBe(entries)
    expect(result.current.selectNote).not.toHaveBeenCalled()
  })

  it('keeps unrelated parameters and the panel when switching notes, and drops the node', () => {
    const { result } = host('/html-notes?note=task-a&panel=map&node=n1&importedTaskId=x', { initial: 'task-a' })
    act(() => result.current.setSelected('task-b'))
    expect(Object.fromEntries(new URLSearchParams(window.location.search))).toEqual({
      note: 'task-b',
      panel: 'map',
      importedTaskId: 'x',
    })
  })

  it('names and clears a node with replace, keeping the section and panel', () => {
    const entries = window.history.length
    const { result } = host('/html-notes?note=task-a&sec=methods&panel=map', { initial: 'task-a' })

    act(() => result.current.setNode('p1'))
    expect(Object.fromEntries(new URLSearchParams(window.location.search))).toEqual({
      note: 'task-a',
      sec: 'methods',
      panel: 'map',
      node: 'p1',
    })
    act(() => result.current.setNode(undefined))

    expect(new URLSearchParams(window.location.search).has('node')).toBe(false)
    expect(window.history.length).toBe(entries)
  })

  describe('jumpTo', () => {
    it('pushes a same-note jump with section, panel and node and asks for that section', () => {
      const { result } = host('/html-notes?note=task-a&importedTaskId=x', { initial: 'task-a' })
      const entries = window.history.length

      act(() => result.current.jumpTo({ note: 'task-a', sec: 'methods', panel: 'map', node: 'p1' }))

      expect(Object.fromEntries(new URLSearchParams(window.location.search))).toEqual({
        note: 'task-a',
        sec: 'methods',
        panel: 'map',
        node: 'p1',
        importedTaskId: 'x',
      })
      expect(window.history.length).toBe(entries + 1)
      expect(result.current.restoreRequest).toMatchObject({ taskId: 'task-a', position: { headingId: 'methods' } })
      expect(result.current.urlState).toMatchObject({ sec: 'methods', node: 'p1' })
    })

    it('restores page and video time without reopening panels when Back reaches an applied same-note entry', async () => {
      const { result } = host('/html-notes?note=task-a&pdf=h1&p=4&t=30', { initial: 'task-a' })
      act(() => writeHistoryLinkApplied('task-a'))

      act(() => result.current.jumpTo({ note: 'task-a', sec: 'intro' }))
      expect(result.current.restoreRequest).toMatchObject({ urlPdf: false, urlVideo: false })

      act(() => window.history.back())
      await waitFor(() =>
        expect(result.current.restoreRequest).toMatchObject({
          taskId: 'task-a',
          position: { hash: 'h1', page: 4, videoTime: 30 },
          urlPdf: false,
          urlVideo: false,
        }),
      )
    })

    it('goes Back from a same-note jump to the exact position it left', async () => {
      const { result } = host('/html-notes?note=task-a', { initial: 'task-a' })
      act(() => result.current.reportReadingPosition('task-a', { scrollTop: 840, headingId: 'intro' }))

      act(() => result.current.jumpTo({ note: 'task-a', sec: 'results', panel: 'map', node: 'p1' }))
      const jumped = result.current.restoreRequest
      act(() => window.history.back())

      await waitFor(() => expect(result.current.restoreRequest?.token).not.toBe(jumped?.token))
      expect(result.current.restoreRequest).toMatchObject({
        taskId: 'task-a',
        position: { scrollTop: 840, headingId: 'intro' },
      })
      expect(new URLSearchParams(window.location.search).get('node')).toBeNull()

      act(() => window.history.forward())
      await waitFor(() => expect(result.current.restoreRequest).toMatchObject({ position: { headingId: 'results' } }))
      expect(new URLSearchParams(window.location.search).get('node')).toBe('p1')
    })

    it('selects another note for a cross-note jump and Back returns to the original note and position', async () => {
      const { result } = host('/html-notes?note=task-a&panel=map', { initial: 'task-a' })
      act(() => result.current.reportReadingPosition('task-a', { scrollTop: 420, headingId: 'intro' }))
      const entries = window.history.length

      act(() => result.current.jumpTo({ note: 'task-b', sec: 'lecture-one', panel: 'map', node: 'p2' }))

      await waitFor(() => expect(result.current.selected).toBe('task-b'))
      expect(window.history.length).toBe(entries + 1)
      expect(Object.fromEntries(new URLSearchParams(window.location.search))).toEqual({
        note: 'task-b',
        sec: 'lecture-one',
        panel: 'map',
        node: 'p2',
      })
      expect(result.current.restoreRequest).toMatchObject({ taskId: 'task-b', position: { headingId: 'lecture-one' } })

      act(() => window.history.back())
      await waitFor(() => expect(result.current.selected).toBe('task-a'))
      await waitFor(() =>
        expect(result.current.restoreRequest).toMatchObject({
          taskId: 'task-a',
          position: { scrollTop: 420, headingId: 'intro' },
        }),
      )
      expect(window.location.search).toContain('note=task-a')
    })

    it('adds no history entry when the jump names the current location', () => {
      const { result } = host('/html-notes?note=task-a&sec=methods&panel=map&node=p1', { initial: 'task-a' })
      const entries = window.history.length

      act(() => result.current.jumpTo({ note: 'task-a', sec: 'methods', panel: 'map', node: 'p1' }))

      expect(window.history.length).toBe(entries)
    })
  })

  it('exposes the parsed URL state, including panel and node', () => {
    const { result } = host('/html-notes?note=task-a&panel=vibe&node=c1', { initial: 'task-a' })
    expect(result.current.urlState).toMatchObject({ note: 'task-a', panel: 'vibe', node: 'c1' })
  })

  it('gives a node only while the note the URL names is the selected one', async () => {
    window.history.replaceState({}, '', '/html-notes?note=task-a&panel=vibe&node=c1')
    window.sessionStorage.clear()
    const seen: string[] = []
    const { result } = renderHook(
      () => {
        const value = useHost({ initial: 'task-a' })
        if (value.urlState.node) seen.push(`${value.selected}:${value.urlState.node}`)
        return value
      },
      { wrapper },
    )
    act(() => result.current.setSelected('task-b'))
    act(() => window.history.back())
    await waitFor(() => expect(result.current.selected).toBe('task-a'))

    expect(result.current.urlState.node).toBe('c1')
    expect(new Set(seen)).toEqual(new Set(['task-a:c1']))
  })

  it('links a study card without disturbing the open page and section', () => {
    const { result } = host('/html-notes?note=task-a&sec=ch2&panel=map&node=x', { initial: 'task-a' })
    act(() => result.current.setNode('note.abc123', 'vibe'))
    expect(result.current.urlState).toMatchObject({ note: 'task-a', sec: 'ch2', panel: 'vibe', node: 'note.abc123' })
  })

  it('names the open panel with replace, switches it, and clears it', () => {
    const entries = window.history.length
    const { result } = host('/html-notes?note=task-a', { initial: 'task-a' })
    act(() => result.current.setPanel('chat'))
    expect(new URLSearchParams(window.location.search).get('panel')).toBe('chat')
    act(() => result.current.setPanel('vibe'))
    expect(new URLSearchParams(window.location.search).get('panel')).toBe('vibe')
    act(() => result.current.setPanel(undefined))
    expect(new URLSearchParams(window.location.search).has('panel')).toBe(false)
    expect(window.history.length).toBe(entries)
  })

  it('drops the node of the previous panel when another panel opens and keeps other parameters', () => {
    const { result } = host('/html-notes?note=task-a&panel=map&node=n1&importedTaskId=x', { initial: 'task-a' })
    act(() => result.current.setPanel('map'))
    expect(new URLSearchParams(window.location.search).get('node')).toBe('n1')
    act(() => result.current.setPanel('chat'))
    expect(Object.fromEntries(new URLSearchParams(window.location.search))).toEqual({
      note: 'task-a',
      panel: 'chat',
      importedTaskId: 'x',
    })
  })
})

describe('useNoteLocation empty course URL', () => {
  function hostAtEnd(initialUrl: string, options: Parameters<typeof useHost>[0]) {
    window.history.pushState({}, '', '/')
    return host(initialUrl, options)
  }

  it('drops the note and position when the selection clears, and Back returns to it at its position', async () => {
    const { result } = hostAtEnd('/html-notes?note=task-a&sec=method&pdf=h1&p=2&t=5&panel=map&node=n1&importedTaskId=x', {
      initial: 'task-a',
    })
    act(() => result.current.reportReadingPosition('task-a', { scrollTop: 640, headingId: 'method' }))
    const entries = window.history.length

    act(() => result.current.setSelected(null))

    expect(Object.fromEntries(new URLSearchParams(window.location.search))).toEqual({
      panel: 'map',
      importedTaskId: 'x',
    })
    expect(window.history.length).toBe(entries + 1)

    act(() => window.history.back())
    await waitFor(() => expect(result.current.selected).toBe('task-a'))
    await waitFor(() =>
      expect(result.current.restoreRequest).toMatchObject({
        taskId: 'task-a',
        position: { scrollTop: 640, headingId: 'method' },
      }),
    )
    expect(window.location.search).toBe(
      '?note=task-a&sec=method&pdf=h1&p=2&t=5&panel=map&node=n1&importedTaskId=x',
    )
  })

  it('replaces the URL without adding history when the note is no longer in the list', () => {
    const { result } = hostAtEnd('/html-notes?note=task-gone&panel=map', { initial: 'task-gone' })
    const entries = window.history.length

    act(() => result.current.setSelected(null))

    expect(Object.fromEntries(new URLSearchParams(window.location.search))).toEqual({ panel: 'map' })
    expect(window.history.length).toBe(entries)
    expect(result.current.selected).toBeNull()
    expect(result.current.selectNote).not.toHaveBeenCalledWith('task-gone-note.md')
  })

  it('fills the cleared entry with a later selected note without adding history, and Back returns to the first note', async () => {
    const { result } = hostAtEnd('/html-notes?note=task-a', { initial: 'task-a' })
    act(() => result.current.setSelected(null))
    const entries = window.history.length
    expect(window.location.search).toBe('')

    act(() => result.current.setSelected('task-b'))

    expect(window.location.search).toBe('?note=task-b')
    expect(window.history.length).toBe(entries)

    act(() => window.history.back())
    await waitFor(() => expect(result.current.selected).toBe('task-a'))
    expect(window.location.search).toBe('?note=task-a')
  })

  it('keeps the URL while a generating card is open and drops the note when the card closes with no note', async () => {
    const { result } = hostAtEnd('/html-notes?note=task-a&panel=map', { initial: 'task-a' })
    act(() => {
      result.current.setCardOpen(true)
      result.current.setSelected(null)
    })
    expect(Object.fromEntries(new URLSearchParams(window.location.search))).toEqual({
      note: 'task-a',
      panel: 'map',
    })

    const entries = window.history.length
    act(() => result.current.setCardOpen(false))

    expect(Object.fromEntries(new URLSearchParams(window.location.search))).toEqual({ panel: 'map' })
    expect(window.history.length).toBe(entries + 1)

    act(() => window.history.back())
    await waitFor(() => expect(result.current.selected).toBe('task-a'))
    expect(new URLSearchParams(window.location.search).get('note')).toBe('task-a')
  })

  it('keeps a linked note on the first mount while the note list is loading', () => {
    host('/html-notes?note=task-b&sec=method', { initial: null, loadingNotes: true })
    expect(window.location.search).toBe('?note=task-b&sec=method')
  })
})
