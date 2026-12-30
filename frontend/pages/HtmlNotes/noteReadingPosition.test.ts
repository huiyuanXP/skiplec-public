import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  coarseReadingPosition,
  loadReadingPosition,
  mergeReadingPosition,
  readHistoryReadingPosition,
  readHistoryLinkAppliedTask,
  readNoteReadingPosition,
  rememberEntryForReload,
  restoreReadingPosition,
  restoreReloadedEntry,
  saveReadingPosition,
  trackReadingPosition,
  writeHistoryReadingPosition,
  writeHistoryLinkApplied,
  type ReadingSurface,
} from './noteReadingPosition'

function surfaceWith(html: string, clientHeight = 300): ReadingSurface {
  const scroller = document.createElement('div')
  scroller.innerHTML = html
  document.body.appendChild(scroller)
  Object.defineProperty(scroller, 'clientHeight', { value: clientHeight, configurable: true })
  return { root: scroller, scroller, events: scroller }
}

/** Give every element of `root` a viewport top in document order, as a laid-out page would. */
function layOut(root: HTMLElement, tops: number[]): void {
  Array.from(root.children).forEach((child, index) => {
    child.getBoundingClientRect = () => ({ top: tops[index] ?? 9999 }) as DOMRect
  })
}

/** A scroller whose scrollTop clamps like a browser to the current content height. */
function clampedScroller(surface: ReadingSurface, contentHeight: { value: number }, viewport = 300): void {
  let top = 0
  Object.defineProperty(surface.scroller, 'scrollHeight', { get: () => contentHeight.value, configurable: true })
  Object.defineProperty(surface.scroller, 'scrollTop', {
    get: () => top,
    set: (value: number) => {
      top = Math.max(0, Math.min(value, contentHeight.value - viewport))
    },
    configurable: true,
  })
}

afterEach(() => {
  document.body.innerHTML = ''
  window.sessionStorage.clear()
  vi.useRealTimers()
})

describe('readNoteReadingPosition', () => {
  it('reports scrollTop, the heading above the reading line, and the source page', () => {
    const surface = surfaceWith(`
      <h2>Intro</h2>
      <span data-citation-page="3" data-citation-hash="h1"></span>
      <h2>Method</h2>
      <h2>Results</h2>
      <span data-citation-page="9" data-citation-hash="h1"></span>
    `)
    layOut(surface.root, [-400, -350, -100, 150, 600])
    surface.scroller.scrollTop = 420
    expect(readNoteReadingPosition(surface)).toEqual({
      scrollTop: 420,
      anchor: { index: 1, key: 'Method', offset: 100 },
      headingId: 'method',
      page: 3,
      hash: 'h1',
    })
  })

  it('passes over a heading inside a card', () => {
    const surface = surfaceWith(
      '<h2>Intro</h2><note-chapter-end data-note-overlay><h2>Card heading</h2></note-chapter-end>',
    )
    layOut(surface.root, [-200, -50])
    surface.root.querySelector<HTMLElement>('note-chapter-end h2')!.getBoundingClientRect = () =>
      ({ top: -20 }) as DOMRect

    expect(readNoteReadingPosition(surface)).toMatchObject({ headingId: 'intro', anchor: { index: 0, key: 'Intro' } })
  })

  it('names a list item by its own text, with an overlay inside it', () => {
    const surface = surfaceWith('<ul><li>Item<span data-note-overlay>条目</span></li></ul>')
    surface.root.querySelector('li')!.getBoundingClientRect = () => ({ top: -10 }) as DOMRect

    expect(readNoteReadingPosition(surface).anchor).toEqual({ index: 0, key: 'Item', offset: 10 })
  })

  it('has no headingId before the first heading', () => {
    const surface = surfaceWith('<h2>Intro</h2>')
    layOut(surface.root, [250])
    expect(readNoteReadingPosition(surface).headingId).toBeUndefined()
  })

  it('reads the video moment from the last frame image above the line', () => {
    const surface = surfaceWith('<img src="frames/frame_01_30.jpg" /><img src="frames/frame_02_00.jpg" />')
    layOut(surface.root, [-50, 700])
    expect(readNoteReadingPosition(surface).time).toBe(90)
  })
})

describe('mergeReadingPosition', () => {
  it('replaces the body location and keeps the source location it did not report', () => {
    const merged = mergeReadingPosition(
      { scrollTop: 10, headingId: 'a', page: 2, hash: 'h' },
      { scrollTop: 40, headingId: undefined },
    )
    expect(merged).toEqual({ scrollTop: 40, headingId: undefined, page: 2, hash: 'h' })
  })

  it('keeps the heading when only the source page is reported', () => {
    expect(mergeReadingPosition({ scrollTop: 10, headingId: 'a' }, { page: 5, hash: 'h' })).toEqual({
      scrollTop: 10,
      headingId: 'a',
      page: 5,
      hash: 'h',
    })
  })

  it('returns the same object when nothing moved', () => {
    const current = { scrollTop: 10, headingId: 'a', page: 2 }
    expect(mergeReadingPosition(current, { scrollTop: 10, headingId: 'a' })).toBe(current)
  })
})

/**
 * A laid-out body: block `i` is `heights[i]` tall, stacked from the top of the content, and
 * reports its viewport top from the scroller's current scrollTop (heights can change later).
 */
function stackedBody(heights: number[], html?: string) {
  const surface = surfaceWith(html ?? heights.map((_, index) => `<p>Block ${index}</p>`).join(''))
  const state = { heights }
  const contentTop = (index: number) => state.heights.slice(0, index).reduce((sum, height) => sum + height, 0)
  Array.from(surface.root.children).forEach((child, index) => {
    child.getBoundingClientRect = () => ({ top: contentTop(index) - surface.scroller.scrollTop }) as DOMRect
  })
  const holder = { get value() { return state.heights.reduce((sum, height) => sum + height, 0) } }
  clampedScroller(surface, holder)
  return { surface, state }
}

describe('reading anchor', () => {
  it('names the block at the top of the viewport and how far inside it the viewport starts', () => {
    const { surface } = stackedBody([300, 300, 300, 300])
    surface.scroller.scrollTop = 780
    expect(readNoteReadingPosition(surface).anchor).toEqual({ index: 2, key: 'Block 2', offset: 180 })
  })

  it('has no anchor above the first block', () => {
    const surface = surfaceWith('<p>Only</p>')
    layOut(surface.root, [40])
    expect(readNoteReadingPosition(surface).anchor).toBeUndefined()
  })

  it('fingerprints an image paragraph by its source', () => {
    const { surface } = stackedBody([300, 600], '<p>Intro</p><p><img data-auth-image-src="http://h/file/slides_img/page_07.png"></p>')
    surface.scroller.scrollTop = 350
    expect(readNoteReadingPosition(surface).anchor).toEqual({
      index: 1,
      key: 'http://h/file/slides_img/page_07.png',
      offset: 50,
    })
  })

  it('ignores an image load failure alert when fingerprinting the image paragraph', () => {
    const { surface } = stackedBody(
      [300, 600],
      '<p>Intro</p><p><img data-auth-image-src="http://h/file/slides_img/page_07.png"><span role="alert" data-image-load-failure>Failed to load image</span></p>',
    )
    surface.scroller.scrollTop = 350
    expect(readNoteReadingPosition(surface).anchor).toEqual({
      index: 1,
      key: 'http://h/file/slides_img/page_07.png',
      offset: 50,
    })
  })

  it('is remembered with the position and dropped from the coarse position', () => {
    const anchor = { index: 4, key: 'Block 4', offset: 12 }
    saveReadingPosition('task-a', { scrollTop: 5, anchor })
    expect(loadReadingPosition('task-a')).toEqual({ scrollTop: 5, anchor })
    expect(coarseReadingPosition({ scrollTop: 5, anchor, headingId: 'x', videoTime: 42 })).toEqual({ headingId: 'x' })
    window.sessionStorage.setItem('skiplec:note-reading-position:task-b', JSON.stringify({ anchor: { index: 'x' } }))
    expect(loadReadingPosition('task-b')).toBeNull()
  })

  it('merges by value, and a report without an anchor clears it', () => {
    const anchor = { index: 4, key: 'Block 4', offset: 12 }
    const current = { scrollTop: 5, anchor }
    expect(mergeReadingPosition(current, { scrollTop: 5, anchor: { ...anchor } })).toBe(current)
    expect(mergeReadingPosition(current, { scrollTop: 0, anchor: undefined })).toEqual({ scrollTop: 0 })
    expect(mergeReadingPosition(current, { page: 2 })).toEqual({ scrollTop: 5, anchor, page: 2 })
  })
})

describe('trackReadingPosition', () => {
  it('reports once per animation frame while scrolling and stops after cleanup', () => {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())
    const surface = surfaceWith('<h2>Intro</h2>')
    layOut(surface.root, [0])
    const onChange = vi.fn()
    const stop = trackReadingPosition(surface, onChange)

    surface.scroller.scrollTop = 30
    surface.scroller.dispatchEvent(new Event('scroll'))
    surface.scroller.scrollTop = 60
    surface.scroller.dispatchEvent(new Event('scroll'))
    expect(frames).toHaveLength(1)
    frames[0](0)
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ scrollTop: 60, headingId: 'intro' }))

    stop()
    surface.scroller.dispatchEvent(new Event('scroll'))
    expect(frames).toHaveLength(1)
    vi.unstubAllGlobals()
  })
})

describe('restoreReadingPosition', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  it('applies scrollTop at once and settles when the position holds', () => {
    const surface = surfaceWith('<h2>A</h2>')
    const height = { value: 2000 }
    clampedScroller(surface, height)
    const onSettled = vi.fn()
    restoreReadingPosition(surface, { scrollTop: 640 }, onSettled)
    expect(surface.scroller.scrollTop).toBe(640)
    expect(onSettled).not.toHaveBeenCalled()
    vi.advanceTimersByTime(500)
    expect(onSettled).toHaveBeenCalledTimes(1)
  })

  it('waits for the content to grow tall enough instead of restoring to 0', async () => {
    const surface = surfaceWith('<h2>A</h2>')
    const height = { value: 400 }
    clampedScroller(surface, height)
    const onSettled = vi.fn()
    restoreReadingPosition(surface, { scrollTop: 900 }, onSettled)
    vi.advanceTimersByTime(1000)
    expect(onSettled).not.toHaveBeenCalled()

    height.value = 3000
    surface.root.appendChild(document.createElement('p'))
    await vi.advanceTimersByTimeAsync(0)
    expect(surface.scroller.scrollTop).toBe(900)
    vi.advanceTimersByTime(500)
    expect(onSettled).toHaveBeenCalledTimes(1)
  })

  it('scrolls a section target to the top of the viewport', () => {
    const surface = surfaceWith('<h2>Intro</h2><h2>Method</h2>')
    clampedScroller(surface, { value: 5000 })
    surface.root.children[1].getBoundingClientRect = () => ({ top: 700 }) as DOMRect
    surface.root.getBoundingClientRect = () => ({ top: 100 }) as DOMRect
    restoreReadingPosition(surface, { headingId: 'method' }, vi.fn())
    expect(surface.scroller.scrollTop).toBe(600)
  })

  it('stops and settles when the user takes over scrolling', () => {
    const surface = surfaceWith('<h2>A</h2>')
    const height = { value: 400 }
    clampedScroller(surface, height)
    const onSettled = vi.fn()
    restoreReadingPosition(surface, { scrollTop: 900 }, onSettled)
    surface.events.dispatchEvent(new Event('wheel'))
    expect(onSettled).toHaveBeenCalledTimes(1)

    height.value = 3000
    surface.root.appendChild(document.createElement('p'))
    vi.advanceTimersByTime(1000)
    expect(surface.scroller.scrollTop).toBe(100)
    expect(onSettled).toHaveBeenCalledTimes(1)
  })

  it('gives up after the timeout and settles', () => {
    const surface = surfaceWith('<h2>A</h2>')
    clampedScroller(surface, { value: 400 })
    const onSettled = vi.fn()
    restoreReadingPosition(surface, { scrollTop: 900 }, onSettled)
    vi.advanceTimersByTime(10_000)
    expect(onSettled).toHaveBeenCalledTimes(1)
    expect(onSettled).toHaveBeenCalledWith('gave-up')
  })

  it('tells how the restore ended', () => {
    const held = surfaceWith('<h2>A</h2>')
    clampedScroller(held, { value: 2000 })
    const onHeld = vi.fn()
    restoreReadingPosition(held, { scrollTop: 100 }, onHeld)
    vi.advanceTimersByTime(500)
    expect(onHeld).toHaveBeenCalledWith('held')

    const touched = surfaceWith('<h2>A</h2>')
    clampedScroller(touched, { value: 2000 })
    const onTouched = vi.fn()
    restoreReadingPosition(touched, { scrollTop: 100 }, onTouched)
    touched.events.dispatchEvent(new Event('wheel'))
    expect(onTouched).toHaveBeenCalledWith('user')
  })

  it('cancel stops all work without settling', () => {
    const surface = surfaceWith('<h2>A</h2>')
    clampedScroller(surface, { value: 2000 })
    const onSettled = vi.fn()
    const cancel = restoreReadingPosition(surface, { scrollTop: 100 }, onSettled)
    cancel()
    vi.advanceTimersByTime(10_000)
    expect(onSettled).not.toHaveBeenCalled()
  })
})

describe('restoreReadingPosition by anchor', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  it('lands on the same content after the layout above it changed', () => {
    const { surface } = stackedBody([500, 500, 500, 500, 500, 500])
    surface.scroller.scrollTop = 1700 // 200px into Block 3
    const anchor = readNoteReadingPosition(surface).anchor!

    // The same six blocks, the first two now shorter.
    const shorter = stackedBody([200, 200, 500, 500, 500, 500])
    restoreReadingPosition(shorter.surface, { anchor, scrollTop: 1700 }, vi.fn())

    // Block 3 now starts at 900: 200px into it is 1100, not the remembered 1700.
    expect(shorter.surface.scroller.scrollTop).toBe(1100)
  })

  it('keeps following layout shifts after the position held, until the user scrolls', async () => {
    const { surface, state } = stackedBody([500, 500, 500, 500, 500, 500, 500, 500])
    const onSettled = vi.fn()
    restoreReadingPosition(surface, { anchor: { index: 3, key: 'Block 3', offset: 200 } }, onSettled)
    expect(surface.scroller.scrollTop).toBe(1700)
    await vi.advanceTimersByTimeAsync(500)
    expect(onSettled).toHaveBeenCalledWith('held')

    // An image above finishes loading late and shifts everything below it.
    state.heights[1] = 800
    surface.root.dispatchEvent(new Event('load'))
    expect(surface.scroller.scrollTop).toBe(2000)

    surface.events.dispatchEvent(new Event('wheel'))
    state.heights[1] = 300
    surface.root.dispatchEvent(new Event('load'))
    expect(surface.scroller.scrollTop).toBe(2000)
    expect(onSettled).toHaveBeenCalledTimes(1)
  })

  it('stops following layout shifts when the user acts elsewhere on the page', async () => {
    const { surface, state } = stackedBody([500, 500, 500, 500, 500, 500, 500, 500])
    restoreReadingPosition(surface, { anchor: { index: 3, key: 'Block 3', offset: 200 } }, vi.fn())
    await vi.advanceTimersByTimeAsync(500)

    // A click on the heading rail or a PDF citation scrolls the note by itself.
    document.body.dispatchEvent(new Event('pointerdown'))
    surface.scroller.scrollTop = 4000 - 300
    state.heights[1] = 800
    surface.root.dispatchEvent(new Event('load'))
    expect(surface.scroller.scrollTop).toBe(3700)
  })

  it('re-anchors while images keep loading and settles only after the layout is quiet', async () => {
    const { surface, state } = stackedBody([500, 500, 500, 500, 500, 500, 500, 500])
    const onSettled = vi.fn()
    restoreReadingPosition(surface, { anchor: { index: 4, key: 'Block 4', offset: 0 } }, onSettled)
    for (let load = 0; load < 5; load++) {
      await vi.advanceTimersByTimeAsync(300)
      state.heights[0] += 100
      surface.root.dispatchEvent(new Event('load'))
      expect(surface.scroller.scrollTop).toBe(2000 + (load + 1) * 100)
    }
    expect(onSettled).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(500)
    expect(onSettled).toHaveBeenCalledWith('held')
  })

  it('finds the block by its fingerprint when the index no longer matches', () => {
    const { surface } = stackedBody([500, 500, 500, 500, 500, 500])
    restoreReadingPosition(surface, { anchor: { index: 1, key: 'Block 4', offset: 20 } }, vi.fn())
    expect(surface.scroller.scrollTop).toBe(2020)
  })

  it('falls back to scrollTop when the anchored content is gone', () => {
    const { surface } = stackedBody([500, 500, 500, 500, 500, 500])
    restoreReadingPosition(surface, { anchor: { index: 9, key: 'Deleted paragraph', offset: 0 }, scrollTop: 900 }, vi.fn())
    expect(surface.scroller.scrollTop).toBe(900)
  })

  it('opens at the top when the target names no location', () => {
    const { surface } = stackedBody([500, 500, 500, 500, 500, 500])
    surface.scroller.scrollTop = 1500
    const onSettled = vi.fn()
    restoreReadingPosition(surface, {}, onSettled)
    expect(surface.scroller.scrollTop).toBe(0)
    vi.advanceTimersByTime(500)
    expect(onSettled).toHaveBeenCalledWith('held')
  })
})

describe('reading position storage', () => {
  it('keeps a position per task in sessionStorage', () => {
    saveReadingPosition('task-a', { scrollTop: 120, headingId: 'intro', page: 4, hash: 'h' })
    saveReadingPosition('task-b', { scrollTop: 9 })
    expect(loadReadingPosition('task-a')).toEqual({ scrollTop: 120, headingId: 'intro', page: 4, hash: 'h' })
    expect(loadReadingPosition('task-b')).toEqual({ scrollTop: 9 })
    expect(loadReadingPosition('task-c')).toBeNull()
  })

  it('persists the Video panel position separately from the scrolled frame moment', () => {
    saveReadingPosition('task-a', { scrollTop: 5, time: 77, videoTime: 42 })
    expect(loadReadingPosition('task-a')).toEqual({ scrollTop: 5, videoTime: 42 })
  })

  it('keeps the frame moment out of remembered positions', () => {
    saveReadingPosition('task-a', { scrollTop: 5, time: 77 })
    expect(loadReadingPosition('task-a')).toEqual({ scrollTop: 5 })
  })

  it('ignores corrupt stored values', () => {
    window.sessionStorage.setItem('skiplec:note-reading-position:task-a', '{not json')
    expect(loadReadingPosition('task-a')).toBeNull()
    window.sessionStorage.setItem('skiplec:note-reading-position:task-b', JSON.stringify({ scrollTop: 'far' }))
    expect(loadReadingPosition('task-b')).toBeNull()
  })

  it('stores a position in the router state usr, keeping other usr fields, key and idx', () => {
    window.history.replaceState({ key: 'k1', idx: 3, usr: { fromLink: true } }, '')
    writeHistoryReadingPosition('task-a', { scrollTop: 300, headingId: 'x' })
    expect(window.history.state).toMatchObject({ key: 'k1', idx: 3 })
    expect(window.history.state.usr).toEqual({
      fromLink: true,
      noteReadingPosition: { taskId: 'task-a', scrollTop: 300, headingId: 'x' },
    })
    expect(readHistoryReadingPosition('task-a')).toEqual({ scrollTop: 300, headingId: 'x' })
  })

  it('returns a history position only for the task it was stored for', () => {
    window.history.replaceState({}, '')
    writeHistoryReadingPosition('task-a', { scrollTop: 300 })
    expect(readHistoryReadingPosition('task-b')).toBeNull()
  })

  it('stores the applied-link task in the router state next to the reading position', () => {
    window.history.replaceState({ key: 'k1', idx: 3, usr: { keep: 'me' } }, '')
    writeHistoryReadingPosition('task-a', { scrollTop: 300 })
    writeHistoryLinkApplied('task-a')
    expect(window.history.state).toMatchObject({ key: 'k1', idx: 3 })
    expect(window.history.state.usr).toEqual({
      keep: 'me',
      noteReadingPosition: { taskId: 'task-a', scrollTop: 300 },
      noteLinkAppliedTask: 'task-a',
    })
    expect(readHistoryReadingPosition('task-a')).toEqual({ scrollTop: 300 })
    expect(readHistoryLinkAppliedTask()).toBe('task-a')
  })
})

describe('history entry recovery on reload', () => {
  const url = '/html-notes?note=task-a&panel=vibe'
  const reloadKey = 'skiplec:note-reload-entry'

  function entry(key: string) {
    vi.stubGlobal('navigation', { currentEntry: { key } })
  }

  function navigation(type = 'reload') {
    vi.stubGlobal('performance', { getEntriesByType: () => [{ type, name: window.location.href }] })
  }

  function leave(path: string) {
    window.history.replaceState({ usr: { noteLinkAppliedTask: 'task-a', keep: true } }, '', path)
    rememberEntryForReload(new Event('beforeunload'))
    rememberEntryForReload(new Event('pagehide'))
  }

  beforeEach(() => {
    window.sessionStorage.clear()
    entry('k1')
    leave(url)
    window.history.replaceState({ idx: 1 }, '', url)
    navigation()
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('keeps a new link to the same note unapplied when reloaded before startup', () => {
    entry('k2')
    restoreReloadedEntry()
    expect(readHistoryLinkAppliedTask()).toBeNull()
    expect(window.sessionStorage.getItem(reloadKey)).toBeNull()
  })

  it('restores only the applied task once and keeps the new router index', () => {
    restoreReloadedEntry()
    expect(window.history.state).toEqual({ idx: 1, usr: { noteLinkAppliedTask: 'task-a' } })
    window.history.replaceState({}, '')
    restoreReloadedEntry()
    expect(readHistoryLinkAppliedTask()).toBeNull()
  })

  it.each([
    [url + '&sec=intro', url + '&sec=results'],
    [url + '&sec=results', url + '&sec=intro'],
    [url, '/html-notes?note=task-a&panel=map'],
    [url, '/html-notes/?note=task-a&pdf=h&p=2&t=3&node=p1'],
  ])('restores the marker when leaving %s and reloading %s', (leaving, current) => {
    leave(leaving)
    window.history.replaceState({}, '', current)
    restoreReloadedEntry()
    expect(readHistoryLinkAppliedTask()).toBe('task-a')
  })

  it('restores the marker when only a reading position survived', () => {
    const position = { taskId: 'task-a', scrollTop: 42 }
    window.history.replaceState({ usr: { noteReadingPosition: position } }, '')
    restoreReloadedEntry()
    expect(window.history.state.usr).toEqual({ noteLinkAppliedTask: 'task-a', noteReadingPosition: position })
  })

  it('updates a stale position and keeps unrelated current fields', () => {
    window.history.replaceState({ usr: { keep: 'current', noteReadingPosition: { taskId: 'task-a', scrollTop: 10 } } }, '')
    saveReadingPosition('task-a', { scrollTop: 99 })
    restoreReloadedEntry()
    expect(window.history.state.usr).toEqual({
      keep: 'current',
      noteLinkAppliedTask: 'task-a',
      noteReadingPosition: { taskId: 'task-a', scrollTop: 99 },
    })
  })

  it('keeps the position of an already marked entry', () => {
    writeHistoryLinkApplied('task-a')
    writeHistoryReadingPosition('task-a', { scrollTop: 42 })
    saveReadingPosition('task-a', { scrollTop: 99 })
    restoreReloadedEntry()
    expect(readHistoryReadingPosition('task-a')).toEqual({ scrollTop: 42 })
  })

  it('treats navigation to the same address as a fresh link', () => {
    navigation('navigate')
    restoreReloadedEntry()
    expect(readHistoryLinkAppliedTask()).toBeNull()
  })

  it('consumes the marker without applying it when the current address names another note', () => {
    window.history.replaceState({}, '', '/html-notes?note=task-b')
    restoreReloadedEntry()
    expect(readHistoryLinkAppliedTask()).toBeNull()
    window.history.replaceState({}, '', url)
    restoreReloadedEntry()
    expect(readHistoryLinkAppliedTask()).toBeNull()
  })

  it.each([
    ['/html-notes?note=task-b', { noteLinkAppliedTask: 'task-b' }],
    ['/paper-reader', {}],
  ] as const)('recovers the requested note on the entry pushed to %s during reload', (path, usr) => {
    writeHistoryLinkApplied('task-a')
    rememberEntryForReload(new Event('beforeunload'))
    window.history.pushState({ usr }, '', path)
    entry('k2')
    rememberEntryForReload(new Event('pagehide'))

    window.history.replaceState({}, '', url)
    restoreReloadedEntry()
    expect(readHistoryLinkAppliedTask()).toBe('task-a')
  })

  it('recognizes the entry by its note without the Navigation API', () => {
    vi.stubGlobal('navigation', undefined)
    leave(url)
    window.history.replaceState({}, '')
    restoreReloadedEntry()
    expect(readHistoryLinkAppliedTask()).toBe('task-a')
  })

  it('restores the marker from the bare note ID a tab recorded before the update', () => {
    window.sessionStorage.setItem(reloadKey, 'task-a')
    restoreReloadedEntry()
    expect(readHistoryLinkAppliedTask()).toBe('task-a')
    expect(window.sessionStorage.getItem(reloadKey)).toBeNull()
  })

  it('clears the previous marker when leaving an unmarked entry with a position', () => {
    writeHistoryReadingPosition('task-a', { scrollTop: 30 })
    rememberEntryForReload(new Event('beforeunload'))
    rememberEntryForReload(new Event('pagehide'))
    expect(window.sessionStorage.getItem(reloadKey)).toBeNull()
    window.history.replaceState({}, '')
    restoreReloadedEntry()
    expect(readHistoryLinkAppliedTask()).toBeNull()
  })

  it('reads a reloaded legacy entry and moves both fields into usr on write', () => {
    const noteReadingPosition = { taskId: 'task-a', scrollTop: 90 }
    const base = { idx: 3, key: 'k1', extra: true }
    window.history.replaceState({ ...base, usr: null, noteLinkAppliedTask: 'task-a', noteReadingPosition }, '')
    saveReadingPosition('task-a', { scrollTop: 120 })
    restoreReloadedEntry()
    expect(readHistoryLinkAppliedTask()).toBe('task-a')
    expect(readHistoryReadingPosition('task-a')).toEqual({ scrollTop: 90 })
    writeHistoryReadingPosition('task-a', { scrollTop: 95 })
    expect(window.history.state).toEqual({
      ...base,
      usr: { noteLinkAppliedTask: 'task-a', noteReadingPosition: { taskId: 'task-a', scrollTop: 95 } },
    })
  })

  it('prefers both router values over legacy fields', () => {
    const usr = { noteLinkAppliedTask: 'task-a', noteReadingPosition: { taskId: 'task-a', page: 4 }, keep: true }
    window.history.replaceState({ usr, noteLinkAppliedTask: 'task-b', noteReadingPosition: { taskId: 'task-a', page: 1 } }, '')
    expect(readHistoryLinkAppliedTask()).toBe('task-a')
    expect(readHistoryReadingPosition('task-a')).toEqual({ page: 4 })
    writeHistoryLinkApplied('task-a')
    expect(window.history.state).toEqual({ usr })
  })
})
