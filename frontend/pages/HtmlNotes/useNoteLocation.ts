import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate, useNavigationType } from 'react-router-dom'
import {
  coarseReadingPosition,
  loadReadingPosition,
  mergeReadingPosition,
  readHistoryLinkAppliedTask,
  readHistoryReadingPosition,
  readHistoryState,
  rememberEntryForReload,
  restoreReloadedEntry,
  routePath,
  saveReadingPosition,
  withHistoryLinkApplied,
  withHistoryReadingPosition,
  writeHistoryLinkApplied,
  writeHistoryReadingPosition,
  type NoteReadingPosition,
  type ReadingRestoreRequest,
} from './noteReadingPosition'
import { parseNoteUrlState, writeNoteUrlState, type NotePanel, type NoteUrlState } from './noteUrlState'
import type { HtmlNoteView } from './types'

// Run once per document, before note selection and panel effects read the entry.
restoreReloadedEntry()
// A route change can unmount the note page while the reload is pending.
window.addEventListener('beforeunload', rememberEntryForReload)
window.addEventListener('pagehide', rememberEntryForReload)

/** Trailing delay for URL and history writes while the reader scrolls (browsers rate-limit history writes). */
const COMMIT_DELAY_MS = 400
const NO_URL_PANELS: readonly string[] = []

interface Options {
  notes: HtmlNoteView[]
  loadingNotes: boolean
  selectedTaskId: string | null
  /** The screen shows a generating card rather than a note, so content is still open. */
  cardOpen?: boolean
  /** Panel ids the URL `panel=` may name, in takeover order. */
  urlPanels?: readonly string[]
  /** Select the note with this id (the page's own selection flow); resolves false when the note stays open. */
  selectNote: (noteId: string) => void | Promise<boolean>
}

interface HistoryWriteOptions {
  /** Marker a pushed entry carries for its note; a replace always keeps the current entry's marker. */
  appliedTask?: string
  /** Reading position to store in the same history write. */
  position?: { taskId: string; position: NoteReadingPosition }
}

export interface NoteLocation {
  /** Workbench state in the current URL; `node` is given only while the URL names the selected note. */
  urlState: NoteUrlState
  /** Coarse reading position (section, source page, frame moment) for the chat Agent; excludes scrollTop, anchor and videoTime. */
  readingPosition: NoteReadingPosition
  /** Where to bring the selected note's body to (an empty position means the top); null while no note is selected. */
  restoreRequest: ReadingRestoreRequest | null
  reportReadingPosition: (taskId: string, position: NoteReadingPosition) => void
  /** Record that the current history entry's URL link has been applied for this note. */
  markLinkApplied: (taskId: string) => void
  /** Name the open workbench panel in `panel=` (replace); `undefined` clears it. Another panel drops `node`. */
  setPanel: (panel: NotePanel | undefined) => void
  /**
   * Name a node of the open panel in `node=` (replace, no new history entry); `undefined` clears it.
   * It writes only while the URL names the selected note.
   */
  setNode: (node: string | undefined, panel?: NotePanel) => void
  /**
   * Go to a place in a note: `sec` brings that section into view, `panel` and `node` name what the
   * workbench shows. It pushes one history entry (nothing when the URL already names this place), so
   * Back returns to the note and position the jump started from. Another note is selected through the URL.
   */
  jumpTo: (target: JumpTarget) => void
}

/** A place to go: the note, optionally a section of it, and the panel and node to show. */
export interface JumpTarget {
  note: string
  sec?: string
  panel?: NotePanel
  node?: string
}

const liveUrlState = (urlPanels: readonly string[]): NoteUrlState =>
  parseNoteUrlState(new URLSearchParams(window.location.search), urlPanels)

/**
 * Keeps the notes workbench and the URL in step, and owns the reader's position.
 *
 * - The selected note is `?note=<taskId>`: a user switch pushes a history entry,
 *   the default selection and corrections replace, and Back/Forward select the
 *   note the URL names.
 * - When no note and no generating card is open, the URL drops `note` and its
 *   position (`sec`, `pdf`, `p`, `t`, `node`) while keeping `panel` and unrelated
 *   parameters. It pushes when the note still exists so Back can return to it,
 *   and replaces when the note is gone.
 * - The position is remembered in sessionStorage (per note), in `history.state`
 *   (per history entry) and in the URL (`sec`, `pdf`, `p`, `t`). When a note is
 *   selected, the content panel gets a restore request built from the history
 *   entry, else the URL, else sessionStorage.
 */
export function useNoteLocation({
  notes,
  loadingNotes,
  selectedTaskId,
  cardOpen = false,
  urlPanels = NO_URL_PANELS,
  selectNote,
}: Options): NoteLocation {
  const navigate = useNavigate()
  const { pathname, search, key: locationKey } = useLocation()
  // This hook's own route: a hidden page stays mounted while another path is shown, and its
  // callbacks must not write URLs there.
  const ownPathnameRef = useRef(routePath(pathname))
  const navigationType = useNavigationType()
  // While the selection and the URL catch up with each other they name different notes, and a node
  // belongs to the note in the URL. `setNode` writes under the same condition.
  const urlState = useMemo(() => {
    const state = parseNoteUrlState(new URLSearchParams(search), urlPanels)
    return state.note === selectedTaskId ? state : { ...state, node: undefined }
  }, [search, urlPanels, selectedTaskId])
  const [readingPosition, setReadingPosition] = useState<NoteReadingPosition>({})
  const [restoreRequest, setRestoreRequest] = useState<ReadingRestoreRequest | null>(null)
  const notesRef = useRef(notes)
  notesRef.current = notes
  const selectNoteRef = useRef(selectNote)
  selectNoteRef.current = selectNote
  // The note the URL and the selection last agreed on; keeps the two directions from undoing each other.
  const agreedTaskIdRef = useRef<string | null>(null)
  const positionRef = useRef<{ taskId: string; position: NoteReadingPosition } | null>(null)
  const selectedTaskIdRef = useRef(selectedTaskId)
  const previousTaskIdRef = useRef<string | null>(null)
  const contentOpen = selectedTaskId !== null || cardOpen
  const contentOpenRef = useRef(contentOpen)
  const commitTimerRef = useRef<ReturnType<typeof setTimeout>>()
  const tokenRef = useRef(0)

  const writeUrl = useCallback(
    (state: NoteUrlState, mode: 'push' | 'replace', options: HistoryWriteOptions = {}) => {
      // The page can stay mounted while hidden under another route; writing a relative search there
      // would navigate back to this route.
      if (routePath(window.location.pathname) !== ownPathnameRef.current) return
      const next = writeNoteUrlState(new URLSearchParams(window.location.search), state, urlPanels).toString()
      let nextState: Record<string, unknown>
      if (mode === 'replace') {
        // A router replace resets the entry's state; carry the marker, other router state and position.
        nextState = readHistoryState()
        const current = positionRef.current
        const position =
          options.position ??
          (current && state.note === current.taskId ? { taskId: current.taskId, position: current.position } : undefined)
        if (position) nextState = withHistoryReadingPosition(nextState, position.taskId, position.position)
      } else {
        nextState = options.appliedTask ? withHistoryLinkApplied({}, options.appliedTask) : {}
        if (options.position) {
          nextState = withHistoryReadingPosition(nextState, options.position.taskId, options.position.position)
        }
      }
      navigate({ search: next ? `?${next}` : '' }, { replace: mode === 'replace', state: nextState })
    },
    [navigate, urlPanels],
  )

  const markLinkApplied = useCallback(
    (taskId: string) => {
      if (!taskId || liveUrlState(urlPanels).note !== taskId) return
      if (readHistoryLinkAppliedTask() === taskId) return
      writeHistoryLinkApplied(taskId)
    },
    [urlPanels],
  )

  // Persist the position of the selected note: storage now, URL and history entry without a new entry.
  const commitPosition = useCallback(() => {
    clearTimeout(commitTimerRef.current)
    const current = positionRef.current
    if (!current || current.taskId !== selectedTaskIdRef.current) return
    saveReadingPosition(current.taskId, current.position)
    const url = liveUrlState(urlPanels)
    if (url.note !== current.taskId) return
    const { headingId } = current.position
    // Until the entry's link is applied, `pdf`/`p`/`t` name only what the link itself names, so a reload
    // can still tell the link apart from the position read so far.
    const { hash, page, videoTime } =
      readHistoryLinkAppliedTask() === current.taskId
        ? current.position
        : { hash: url.pdf, page: url.p, videoTime: url.t }
    if (url.sec !== headingId || url.pdf !== hash || url.p !== page || url.t !== videoTime) {
      writeUrl(
        { ...url, sec: headingId, pdf: hash, p: page, t: videoTime },
        'replace',
        { position: { taskId: current.taskId, position: current.position } },
      )
    } else {
      writeHistoryReadingPosition(current.taskId, current.position)
    }
  }, [writeUrl, urlPanels])

  const reportReadingPosition = useCallback(
    (taskId: string, position: NoteReadingPosition) => {
      if (taskId !== selectedTaskIdRef.current) return
      const known = positionRef.current?.taskId === taskId ? positionRef.current.position : {}
      positionRef.current = { taskId, position: mergeReadingPosition(known, position) }
      setReadingPosition((current) => mergeReadingPosition(current, coarseReadingPosition(position)))
      clearTimeout(commitTimerRef.current)
      commitTimerRef.current = setTimeout(commitPosition, COMMIT_DELAY_MS)
    },
    [commitPosition],
  )

  // The selection changed: leave the old note, name the new one in the URL, ask for its position to be restored.
  useEffect(() => {
    const previous = previousTaskIdRef.current
    previousTaskIdRef.current = selectedTaskId
    selectedTaskIdRef.current = selectedTaskId
    clearTimeout(commitTimerRef.current)

    // The history entry only belongs to the leaving note while the URL still names it (not after Back/Forward).
    const leaving = positionRef.current
    if (previous && leaving?.taskId === previous) {
      saveReadingPosition(previous, leaving.position)
      if (liveUrlState(urlPanels).note === previous) writeHistoryReadingPosition(previous, leaving.position)
    }
    positionRef.current = null

    if (!selectedTaskId) {
      setReadingPosition({})
      setRestoreRequest(null)
      return
    }

    const named = liveUrlState(urlPanels)
    if (named.note !== selectedTaskId) {
      const namesKnownNote = !!named.note && notesRef.current.some((note) => note.taskId === named.note)
      if (namesKnownNote) {
        const leavingApplied = readHistoryLinkAppliedTask() === named.note
        writeUrl(
          { note: selectedTaskId, panel: named.panel },
          'push',
          { appliedTask: leavingApplied ? selectedTaskId : undefined },
        )
      } else {
        writeUrl({ note: selectedTaskId, panel: named.panel }, 'replace')
      }
    }
    agreedTaskIdRef.current = selectedTaskId

    const url = liveUrlState(urlPanels)
    const urlNamesNote = url.note === selectedTaskId
    const linkApplied = readHistoryLinkAppliedTask() === selectedTaskId
    const fromUrl: NoteReadingPosition | null =
      urlNamesNote && (url.sec || url.pdf || url.p || url.t !== undefined)
        ? { headingId: url.sec, hash: url.pdf, page: url.p, videoTime: url.t }
        : null
    const position = readHistoryReadingPosition(selectedTaskId) ?? fromUrl ?? loadReadingPosition(selectedTaskId)
    if (position) positionRef.current = { taskId: selectedTaskId, position }
    setReadingPosition(coarseReadingPosition(position ?? {}))
    // A note without a remembered position still gets a request: it opens at the top, and the
    // reader's scroll offset from the previous note does not carry over. Whether the URL itself
    // names a PDF or video is captured here, so a restored link opens its panel even if the URL
    // later changes while the position is restored.
    setRestoreRequest({
      taskId: selectedTaskId,
      token: ++tokenRef.current,
      position: position ?? {},
      urlPdf: !linkApplied && urlNamesNote && (url.pdf !== undefined || url.p !== undefined),
      urlVideo: !linkApplied && urlNamesNote && url.t !== undefined,
    })
  }, [selectedTaskId, writeUrl, urlPanels])

  // Nothing is open any more: the URL stops naming a note and its position, keeping the panel.
  // The initial render counts as nothing having been open, so a linked note survives until the list arrives.
  useEffect(() => {
    const wasOpen = contentOpenRef.current
    contentOpenRef.current = contentOpen
    if (contentOpen || !wasOpen) return
    agreedTaskIdRef.current = null
    const url = liveUrlState(urlPanels)
    if (!url.note) return
    const noteExists = notesRef.current.some((note) => note.taskId === url.note)
    writeUrl({ panel: url.panel }, noteExists ? 'push' : 'replace')
  }, [contentOpen, writeUrl, urlPanels])

  // Back/Forward (or a typed link) names another note: select it. It reads the live URL because the
  // selection effect above may have just written it, before this render's `search` caught up.
  useEffect(() => {
    const url = liveUrlState(urlPanels)
    const urlTaskId = url.note
    if (!urlTaskId) {
      // A navigation to the bare route: the open note stays open and the URL names it again.
      if (selectedTaskId) writeUrl({ ...url, note: selectedTaskId }, 'replace')
      return
    }
    if (urlTaskId === agreedTaskIdRef.current || loadingNotes) return
    const match = notes.find((note) => note.taskId === urlTaskId)
    if (match) {
      agreedTaskIdRef.current = urlTaskId
      if (match.taskId !== selectedTaskId) {
        void Promise.resolve(selectNoteRef.current(match.id)).then((selected) => {
          // The note stayed open (e.g. its edits could not be saved): the URL names it again.
          if (selected !== false || !selectedTaskId || selectedTaskIdRef.current !== selectedTaskId) return
          if (liveUrlState(urlPanels).note !== match.taskId) return
          agreedTaskIdRef.current = selectedTaskId
          writeUrl(
            {
              ...liveUrlState(urlPanels),
              note: selectedTaskId,
              sec: undefined,
              pdf: undefined,
              p: undefined,
              t: undefined,
              node: undefined,
            },
            'replace',
          )
        })
      }
    } else if (notes.length > 0 && selectedTaskId) {
      // A note that is not in the list (deleted, foreign): keep the open note and correct the URL.
      agreedTaskIdRef.current = selectedTaskId
      writeUrl(
        { ...url, note: selectedTaskId, sec: undefined, pdf: undefined, p: undefined, t: undefined, node: undefined },
        'replace',
      )
    }
  }, [search, notes, loadingNotes, selectedTaskId, writeUrl, urlPanels])

  const setPanel = useCallback(
    (panel: NotePanel | undefined) => {
      const url = liveUrlState(urlPanels)
      if (url.panel === panel) return
      writeUrl({ ...url, panel, node: undefined }, 'replace')
    },
    [writeUrl, urlPanels],
  )

  const setNode = useCallback(
    (node: string | undefined, target?: NotePanel) => {
      const url = liveUrlState(urlPanels)
      if (url.note !== selectedTaskId) return
      const panel = target ?? url.panel
      if (url.node === node && url.panel === panel) return
      writeUrl({ ...url, panel, node }, 'replace')
    },
    [writeUrl, urlPanels, selectedTaskId],
  )

  const jumpTo = useCallback(
    (target: JumpTarget) => {
      const current = liveUrlState(urlPanels)
      if (
        current.note === target.note &&
        current.sec === target.sec &&
        current.panel === target.panel &&
        current.node === target.node
      ) {
        return
      }
      // The entry being left keeps the exact position the reader was at.
      commitPosition()
      const sameNote = target.note === selectedTaskIdRef.current
      const position: NoteReadingPosition = target.sec ? { headingId: target.sec } : {}
      writeUrl(
        { note: target.note, sec: target.sec, panel: target.panel, node: target.node },
        'push',
        { appliedTask: target.note, position: sameNote ? { taskId: target.note, position } : undefined },
      )
      if (!sameNote) return
      // The same note stays open: ask its body for the section, and remember it for this entry.
      positionRef.current = { taskId: target.note, position }
      setReadingPosition(coarseReadingPosition(position))
      setRestoreRequest({
        taskId: target.note,
        token: ++tokenRef.current,
        position,
        urlPdf: false,
        urlVideo: false,
      })
    },
    [commitPosition, writeUrl, urlPanels],
  )

  // Back/Forward within the open note (a same-note jump): bring the position of that history entry back.
  // Other notes are selected by the effects above and restore themselves.
  const handledLocationRef = useRef(locationKey)
  useEffect(() => {
    if (handledLocationRef.current === locationKey) return
    handledLocationRef.current = locationKey
    if (navigationType !== 'POP') return
    const taskId = selectedTaskIdRef.current
    const url = liveUrlState(urlPanels)
    if (!taskId || url.note !== taskId) return
    const fromUrl: NoteReadingPosition | null =
      url.sec || url.pdf || url.p || url.t !== undefined
        ? { headingId: url.sec, hash: url.pdf, page: url.p, videoTime: url.t }
        : null
    const position = readHistoryReadingPosition(taskId) ?? fromUrl ?? {}
    const linkApplied = readHistoryLinkAppliedTask() === taskId
    positionRef.current = { taskId, position }
    setReadingPosition(coarseReadingPosition(position))
    setRestoreRequest({
      taskId,
      token: ++tokenRef.current,
      position,
      urlPdf: !linkApplied && (url.pdf !== undefined || url.p !== undefined),
      urlVideo: !linkApplied && url.t !== undefined,
    })
  }, [locationKey, navigationType, urlPanels])

  // Reload and tab close skip React cleanup; pagehide still sees the latest position.
  useEffect(() => {
    window.addEventListener('pagehide', commitPosition)
    return () => {
      window.removeEventListener('pagehide', commitPosition)
      commitPosition()
    }
  }, [commitPosition])

  return { urlState, readingPosition, restoreRequest, reportReadingPosition, markLinkApplied, setPanel, setNode, jumpTo }
}
