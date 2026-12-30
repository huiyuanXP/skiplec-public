import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import {
  BookOpen,
  CornerDownLeft,
  FileText,
  FolderOpen,
  History,
  Loader2,
  MessageSquare,
  ScrollText,
  Search,
  Sparkles,
  type LucideIcon,
} from 'lucide-react'
import { accountSession } from '../../lib/accountSession'
import { cn } from '@/lib/utils'
import { noteDetails, noteLabel } from '@/components/sidebarNotes'
import { controlFieldInner } from '@/components/ui/controls'
import { useCommandEntries } from '../../platform/commandContext'
import { apiService } from '../../services/api'
import type { Course, NoteFolder, PaperFolder } from '../../services/api/types'
import type { UnifiedSearchGroup, UnifiedSearchItem } from '../../services/api/htmlNotesApi'
import { MatchText } from '../../pages/HtmlNotes/MatchText'
import { fuzzyMatchNotes, fuzzyScore, loadRecentNotes, loadRecentSearches, recordRecentSearch } from '../../pages/HtmlNotes/noteRecents'
import type { HtmlNoteView } from '../../pages/HtmlNotes/types'
import { contentLabel } from '@/lib/contentLabel'
import { closeDocumentFindBars } from '../DocumentFind/DocumentFind'
import { findMatches, isPaperUiRange, type FindHitContext } from '../DocumentFind/documentSearch'

interface Item {
  key: string
  title: string
  interfaceTitle?: boolean
  icon: LucideIcon
  detail?: string
  snippet?: string
  context?: FindHitContext
  section?: string
  meta?: { text: string; hasName: boolean }
  /** Stays in the panel when chosen instead of closing it (a recent search refills the input). */
  stayOpen?: boolean
  open: () => void
}

export type GlobalSearchResult =
  | { kind: 'note'; note: HtmlNoteView; query: string }
  | { kind: 'item'; item: UnifiedSearchItem; query: string }
  | { kind: 'navigate'; path: string }

/** Router state that carries a chosen result to the page able to show it. */
export interface HandedSearchResult {
  searchResult: { item: UnifiedSearchItem; query: string }
}

export interface GlobalSearchDocument {
  kind: 'note' | 'paper'
  /** Paper list metadata uses epoch seconds for the modified time. */
  paper?: { courseId: string | null; mtime: number }
  /** Root of the rendered document body, or null while it is unavailable. */
  root: () => HTMLElement | null
  /** Opens the find bar for the query; start lands on one exact occurrence, omitted starts at the first. */
  reveal: (query: string, start?: number) => void
}

interface Section {
  label: string
  renderedLabel?: string
  items: Item[]
  more?: () => void
  pageFailed?: boolean
  skipped?: boolean
}

function sectionTitle(root: HTMLElement, range: Range): string | undefined {
  let title: string | undefined
  for (const heading of root.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6')) {
    const text = heading.textContent?.trim()
    if (!text) continue
    if (heading.contains(range.startContainer)) return text
    const position = heading.compareDocumentPosition(range.startContainer)
    if (position & Node.DOCUMENT_POSITION_FOLLOWING) title = text
    else if (position & Node.DOCUMENT_POSITION_PRECEDING) break
  }
  return title
}

/** The result types behind the filter chips, in panel order. */
const GROUP_TYPES = ['note', 'folder', 'knowledge', 'conversation', 'paper', 'course'] as const
type GroupType = (typeof GROUP_TYPES)[number]

const GROUP_META: Record<GroupType, { label: string; icon: LucideIcon }> = {
  note: { label: 'Full-text results', icon: FileText },
  folder: { label: 'Folders', icon: FolderOpen },
  knowledge: { label: 'Knowledge points', icon: Sparkles },
  conversation: { label: 'Conversations', icon: MessageSquare },
  paper: { label: 'Papers', icon: ScrollText },
  course: { label: 'Courses', icon: BookOpen },
}

const DATE_PRESETS: readonly { value: string; label: string; days: number }[] = [
  { value: 'all', label: 'Any time', days: 0 },
  { value: 'day', label: 'Past day', days: 1 },
  { value: 'week', label: 'Past 7 days', days: 7 },
  { value: 'month', label: 'Past 30 days', days: 30 },
  { value: 'year', label: 'Past year', days: 365 },
]

const SCOPES = { file: 'Current file', folder: 'Current folder', all: 'All notes' } as const
const UNCATEGORIZED = '__none__'

const searchDebounceMs = 250
const groupLimit = 5
const indexPollInitialMs = 1000
const indexPollMaxMs = 30000

/** The date preset as one stable ISO lower bound; recomputed only when the preset changes. */
function useModifiedAfter(datePreset: string): string | undefined {
  return useMemo(() => {
    const days = DATE_PRESETS.find((entry) => entry.value === datePreset)?.days ?? 0
    return days ? new Date(Date.now() - days * 86_400_000).toISOString() : undefined
  }, [datePreset])
}

/** The filter state a select holds, mapped onto the API's "empty means uncategorized". */
function containerFilter(value: string | null): string | undefined {
  if (value === null) return undefined
  return value === UNCATEGORIZED ? '' : value
}

export function GlobalSearch({
  open,
  initialQuery,
  notes,
  courses,
  folders,
  selectedNote,
  revision,
  thisDocument,
  onOpen,
  onClose,
  onOpenResult,
}: {
  open: boolean
  initialQuery?: string
  notes: HtmlNoteView[]
  courses: Course[]
  folders: NoteFolder[]
  /** The open note; enables the file and folder search scopes. */
  selectedNote: HtmlNoteView | null
  /** Changes whenever the open note is saved or document rendering changes. */
  revision?: unknown
  /** Supplies the current document's body for the first result group. */
  thisDocument?: GlobalSearchDocument
  onOpen: (query?: string) => void
  onClose: () => void
  /** Opens a result at its destination. */
  onOpenResult: (result: GlobalSearchResult) => void
}): JSX.Element | null {
  const { t, i18n } = useTranslation()
  const commandEntries = useCommandEntries()
  const [query, setQuery] = useState(initialQuery ?? '')
  const [inputValue, setInputValue] = useState(initialQuery ?? '')
  const composingRef = useRef(false)
  const pendingSelectRef = useRef(false)
  const initialQueryRef = useRef(initialQuery)
  initialQueryRef.current = initialQuery
  const onOpenRef = useRef(onOpen)
  onOpenRef.current = onOpen
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  // Full-text results can arrive above a destination the user has already highlighted.
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const [viewportHeight, setViewportHeight] = useState<number>()
  const [groups, setGroups] = useState<UnifiedSearchGroup[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const [scope, setScope] = useState<keyof typeof SCOPES>('all')
  // `null` leaves the filter off; the empty string means uncategorized.
  const [courseFilter, setCourseFilter] = useState<string | null>(null)
  const [folderFilter, setFolderFilter] = useState<string | null>(null)
  // Paper folders load with the panel; a failed load leaves the rest of the panel usable.
  const [paperFolders, setPaperFolders] = useState<PaperFolder[]>([])
  const [datePreset, setDatePreset] = useState('all')
  const [disabledTypes, setDisabledTypes] = useState<Set<GroupType>>(new Set())
  const [pageErrors, setPageErrors] = useState<Record<string, boolean>>({})
  const [building, setBuilding] = useState(false)
  const [retry, setRetry] = useState(0)
  const indexPollMs = useRef(indexPollInitialMs)
  // One number per query round: it moves only when the query or a filter truly changes, so a
  // building poll or a group retry can never invalidate another group's in-flight request.
  const roundSeq = useRef(0)
  // Monotonic tokens for per-group page loads and retries; `groupTokens` holds the live token
  // of each group, and a search-round change clears it so late answers belong to the past.
  const groupTokenSeq = useRef(0)
  const groupTokens = useRef(new Map<GroupType, number>())
  // One page request per group at a time, tagged with the token it was started under.
  const loadingMoreRef = useRef<Map<GroupType, number>>(new Map())
  // Set just before a backoff poll re-runs the query, so the effect re-queries only the note group.
  const pollOnlyRef = useRef(false)
  const lastSearchKeyRef = useRef<string | null>(null)
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const q = query.trim()
  const after = useModifiedAfter(datePreset)
  const requestedTypes = useMemo(() => GROUP_TYPES.filter((type) => !disabledTypes.has(type)), [disabledTypes])
  const needsNote = scope !== 'all' && !selectedNote
  // The file scope narrows the search to one note; the folder scope to its container.
  const scopedNoteId = scope === 'file' && selectedNote ? selectedNote.taskId : undefined
  const scopedFolderId = scope === 'folder' ? (selectedNote?.folderId ?? '') : undefined
  const effectiveFolderId = scopedFolderId ?? containerFilter(folderFilter)
  // Title matches and recents are client-side; they show only when the server filters stay off.
  const clientSideNotes =
    !disabledTypes.has('note') && courseFilter === null && folderFilter === null && !after && scope === 'all'
  const searchKey = JSON.stringify([q, requestedTypes, courseFilter, effectiveFolderId, scopedNoteId, after, needsNote, revision])

  useEffect(() => {
    indexPollMs.current = indexPollInitialMs
  }, [searchKey])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setPaperFolders([])
    void Promise.resolve()
      .then(() => apiService.listPaperFolders())
      .then((result) => {
        if (!cancelled) setPaperFolders(result)
      })
      .catch(() => {
        // The folder filter keeps the note folders and the panel stays fully usable.
      })
    return () => {
      cancelled = true
    }
  }, [open])

  useEffect(() => {
    if (!open) {
      composingRef.current = false
      setQuery('')
      setInputValue('')
      return
    }
    const previous = window.document.activeElement as HTMLElement | null
    const start = initialQueryRef.current ?? ''
    closeDocumentFindBars()
    setQuery(start)
    setInputValue(start)
    setActiveKey(null)
    setScope('all')
    setCourseFilter(null)
    setFolderFilter(null)
    setDatePreset('all')
    setDisabledTypes(new Set())
    setBuilding(false)
    // Mobile keyboards can shrink the visual viewport while dvh stays unchanged.
    const viewport = window.visualViewport
    const resize = () => setViewportHeight(viewport?.height)
    resize()
    viewport?.addEventListener('resize', resize)
    pendingSelectRef.current = true
    input.current?.focus()
    return () => {
      viewport?.removeEventListener('resize', resize)
      previous?.focus?.()
    }
  }, [open])

  useEffect(() => {
    if (!open || !pendingSelectRef.current) return
    if (inputValue !== (initialQueryRef.current ?? '')) return
    pendingSelectRef.current = false
    input.current?.focus()
    input.current?.select()
  }, [open, inputValue, query])

  useEffect(() => {
    const onShortcut = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        composingRef.current ||
        !(event.ctrlKey || event.metaKey) ||
        event.altKey ||
        event.shiftKey ||
        event.key.toLowerCase() !== 'k'
      )
        return
      event.preventDefault()
      if (window.document.querySelectorAll('dialog[open], [role=dialog][aria-modal=true]').length)
        onCloseRef.current()
      else onOpenRef.current()
    }
    window.document.addEventListener('keydown', onShortcut)
    return () => {
      window.document.removeEventListener('keydown', onShortcut)
    }
  }, [])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setBuilding(false)
    setError(false)
    setLoading(!!q && !needsNote && requestedTypes.length > 0)
    const searchChanged = searchKey !== lastSearchKeyRef.current
    lastSearchKeyRef.current = searchKey
    if (searchChanged) {
      // A new query, filter set or revision invalidates every in-flight request of the
      // previous round; polls and group retries below keep the round untouched.
      roundSeq.current += 1
      groupTokens.current.clear()
      loadingMoreRef.current.clear()
    }
    const round = roundSeq.current
    if (!q || needsNote || requestedTypes.length === 0) {
      // A pending building poll must not turn the next typed query into a note-only repeat.
      pollOnlyRef.current = false
      setGroups([])
      return
    }
    // A backoff poll repeats the same query; keep the current page on screen until it answers.
    const isPoll = pollOnlyRef.current
    pollOnlyRef.current = false
    if (!isPoll && searchChanged) {
      // A new query also forgets the previous query's failed pages and their Retry buttons.
      setGroups([])
      setPageErrors({})
    }
    const applyBuilding = (noteGroup: UnifiedSearchGroup | undefined) => {
      const isBuilding = noteGroup?.index_status === 'building'
      setBuilding(isBuilding)
      if (isBuilding) {
        // The projection reports building without a next page; re-query the note group with backoff.
        pollTimerRef.current = setTimeout(() => {
          pollOnlyRef.current = true
          setRetry((value) => value + 1)
        }, indexPollMs.current)
        indexPollMs.current = Math.min(indexPollMs.current * 2, indexPollMaxMs)
      }
    }
    const timer = setTimeout(
      () => {
        apiService
          .searchAll({
            q,
            // The building poll re-checks only the note index; every other group keeps its state.
            types: isPoll ? 'note' : requestedTypes.length === GROUP_TYPES.length ? undefined : requestedTypes.join(','),
            course_id: containerFilter(courseFilter),
            folder_id: effectiveFolderId,
            note_id: scopedNoteId,
            modified_after: after,
            limit: groupLimit,
          })
          .then((response) => {
            if (cancelled || round !== roundSeq.current) return
            if (isPoll) {
              const noteGroup = response.groups.find((entry) => entry.type === 'note')
              if (noteGroup) {
                setGroups((current) =>
                  current.some((entry) => entry.type === 'note')
                    ? current.map((entry) => (entry.type === 'note' ? noteGroup : entry))
                    : [...current, noteGroup],
                )
              }
              applyBuilding(noteGroup)
            } else {
              setGroups(response.groups)
              applyBuilding(response.groups.find((entry) => entry.type === 'note'))
            }
          })
          .catch(() => {
            if (!cancelled && round === roundSeq.current) setError(true)
          })
          .finally(() => {
            if (!cancelled && round === roundSeq.current) setLoading(false)
          })
      },
      isPoll || !searchChanged ? 0 : searchDebounceMs,
    )
    return () => {
      cancelled = true
      clearTimeout(timer)
      if (pollTimerRef.current) clearTimeout(pollTimerRef.current)
    }
  }, [open, q, requestedTypes, courseFilter, effectiveFolderId, scopedNoteId, after, needsNote, retry, revision, searchKey])

  const loadMore = (group: UnifiedSearchGroup) => {
    if (group.next_cursor === null || loadingMoreRef.current.has(group.type)) return
    // While the note index is building its group has no next page to resume from; every other
    // group keeps paginating independently of the poll.
    if (building && group.type === 'note') return
    const cursor = group.next_cursor
    // The token belongs to this group alone: a poll or another group's retry cannot void it,
    // and only a new query round (which clears `groupTokens`) can.
    const token = ++groupTokenSeq.current
    groupTokens.current.set(group.type, token)
    loadingMoreRef.current.set(group.type, token)
    apiService
      .searchAll({
        q,
        types: group.type,
        course_id: containerFilter(courseFilter),
        folder_id: effectiveFolderId,
        note_id: scopedNoteId,
        modified_after: after,
        limit: groupLimit,
        cursors: { [group.type]: cursor },
      })
      .then((response) => {
        // The query or a filter moved on while this page travelled; it belongs to the past.
        if (groupTokens.current.get(group.type) !== token) return
        const next = response.groups.find((entry) => entry.type === group.type)
        if (!next) return
        setGroups((current) =>
          current.map((entry) => (entry.type === group.type ? { ...next, items: [...entry.items, ...next.items] } : entry)),
        )
        setPageErrors((current) => {
          if (!(group.type in current)) return current
          const rest = { ...current }
          delete rest[group.type]
          return rest
        })
      })
      .catch(() => {
        if (groupTokens.current.get(group.type) === token) setPageErrors((current) => ({ ...current, [group.type]: true }))
      })
      .finally(() => {
        if (loadingMoreRef.current.get(group.type) === token) loadingMoreRef.current.delete(group.type)
      })
  }

  /** Re-runs one group's query from its first page; a failed group carries no cursor to resume from. */
  const retryGroup = (type: GroupType) => {
    if (loadingMoreRef.current.has(type)) return
    const token = ++groupTokenSeq.current
    groupTokens.current.set(type, token)
    loadingMoreRef.current.set(type, token)
    apiService
      .searchAll({
        q,
        types: type,
        course_id: containerFilter(courseFilter),
        folder_id: effectiveFolderId,
        note_id: scopedNoteId,
        modified_after: after,
        limit: groupLimit,
      })
      .then((response) => {
        if (groupTokens.current.get(type) !== token) return
        const next = response.groups.find((entry) => entry.type === type)
        if (!next) return
        setGroups((current) =>
          current.some((entry) => entry.type === type)
            ? current.map((entry) => (entry.type === type ? next : entry))
            : [...current, next],
        )
        if (type === 'note' && next.index_status === 'building') {
          // The retry met a rebuilding index: hand the backoff poll back to the main query loop.
          setBuilding(true)
          pollTimerRef.current = setTimeout(() => {
            pollOnlyRef.current = true
            setRetry((value) => value + 1)
          }, indexPollMs.current)
          indexPollMs.current = Math.min(indexPollMs.current * 2, indexPollMaxMs)
        }
        setPageErrors((current) => {
          if (!(type in current)) return current
          const rest = { ...current }
          delete rest[type]
          return rest
        })
      })
      .catch(() => {
        if (groupTokens.current.get(type) === token) setPageErrors((current) => ({ ...current, [type]: true }))
      })
      .finally(() => {
        if (loadingMoreRef.current.get(type) === token) loadingMoreRef.current.delete(type)
      })
  }

  const byTask = useMemo(() => new Map(notes.map((note) => [note.taskId, note])), [notes])
  const details = useMemo(() => (open ? noteDetails(notes, i18n?.language) : null), [open, notes, i18n?.language])
  const account = useSyncExternalStore(accountSession.subscribe, accountSession.getSnapshot)
  const [history, setHistory] = useState<{ account: string; queries: string[] }>()
  useEffect(() => {
    if (account) setHistory({ account, queries: loadRecentSearches(account) })
    else setHistory(undefined)
  }, [account, open])
  const recentSearches = history && history.account === account ? history.queries : []

  const documentSection = useMemo<Section | undefined>(() => {
    if (!open || !q || !thisDocument || disabledTypes.has(thisDocument.kind)) return undefined
    const paper = thisDocument.kind === 'paper'
    const metadata = paper ? thisDocument.paper : selectedNote
    if (courseFilter !== null && (!metadata || containerFilter(courseFilter) !== (metadata.courseId ?? ''))) {
      return undefined
    }
    if (effectiveFolderId !== undefined && (paper || effectiveFolderId !== (selectedNote?.folderId ?? ''))) {
      return undefined
    }
    if (after) {
      const modified = paper
        ? (thisDocument.paper?.mtime ?? 0) * 1000
        : (selectedNote?.modifiedAt ?? selectedNote?.createdAt)?.getTime()
      if (!modified || modified < Date.parse(after)) return undefined
    }
    const root = thisDocument.root()
    if (!root) return undefined
    const found = findMatches(root, q, undefined, {
      ignore: thisDocument.kind === 'paper' ? isPaperUiRange : undefined,
      context: true,
    })
    if (!found.hits.length) return undefined
    const total = `${found.hits.length}${found.truncated ? '+' : ''}`
    const items: Item[] = found.hits.slice(0, groupLimit).map((foundHit, index) => {
      const section = thisDocument.kind === 'note' ? sectionTitle(root, foundHit.range) : undefined
      return {
        key: `document:${foundHit.start}:${index}`,
        title: foundHit.context ? [foundHit.context.before, foundHit.context.text, foundHit.context.after].join('') : foundHit.text,
        icon: thisDocument.kind === 'paper' ? ScrollText : FileText,
        context: foundHit.context,
        section,
        open: () => thisDocument.reveal(q, foundHit.start),
      }
    })
    items.push({
      key: 'document:all',
      title: t('View all in this document'),
      interfaceTitle: true,
      icon: Search,
      open: () => thisDocument.reveal(q),
    })
    return {
      label: 'This document',
      renderedLabel: t('This document ({{total}} matches)', { total }),
      items,
    }
  }, [open, q, thisDocument, revision, disabledTypes, selectedNote, courseFilter, effectiveFolderId, after, t])

  const sections = useMemo<Section[]>(() => {
    if (!open) return []
    const byType = new Map(groups.map((group) => [group.type, group]))
    // Match either name while keeping the original note for navigation and recent history.
    const titleMatches =
      q && clientSideNotes
        ? fuzzyMatchNotes(
            notes.map((note) => {
              const title = noteLabel(note)
              return title !== note.title && fuzzyScore(q, title) !== null ? { ...note, title } : note
            }),
            q,
          )
        : []
    const matched = new Set(titleMatches.map((note) => `${note.taskId}/${note.fileName}`))
    const itemMeta = (item: UnifiedSearchItem) => {
      const names = [item.course_name, item.folder_name].filter(Boolean).join(' · ')
      const kind = item.type === 'folder' && item.folder_kind === 'paper' ? t('Paper folder') : null
      const count = item.message_count !== undefined ? t('{{count}} messages', { count: item.message_count }) : null
      const text = [names, kind, count].filter(Boolean).join(' · ')
      return text ? { text, hasName: Boolean(names) } : undefined
    }
    const unified: Section[] = []
    for (const type of GROUP_TYPES) {
      const group = byType.get(type)
      if (!group) continue
      const items =
        type === 'note'
          ? group.items
              .filter((result) => !matched.has(`${result.task_id}/${result.file_name}`))
              .map((result) => {
                const note = result.task_id ? byTask.get(result.task_id) : undefined
                return {
                  key: `result:${result.task_id}/${result.file_name}`,
                  title: noteLabel(note ?? result),
                  detail: note && details?.get(note.id),
                  snippet: result.snippet,
                  meta: itemMeta(result),
                  icon: GROUP_META[type].icon,
                  open: () => onOpenResult({ kind: 'item', item: result, query: q }),
                }
              })
          : group.items.map((item) => ({
              key: `${type}:${item.id}`,
              title: item.title,
              snippet: item.snippet,
              meta: itemMeta(item),
              icon: GROUP_META[type].icon,
              open: () => onOpenResult({ kind: 'item', item, query: q }),
            }))
      // A group whose whole page is deduplicated keeps its next page reachable;
      // failed and skipped groups keep their hint or retry reachable even without a cursor.
      if (
        !items.length &&
        group.next_cursor === null &&
        group.status !== 'failed' &&
        group.status !== 'skipped' &&
        !pageErrors[type]
      )
        continue
      unified.push({
        label: GROUP_META[type].label,
        items,
        more: group.next_cursor !== null ? () => loadMore(group) : undefined,
        pageFailed: Boolean(pageErrors[type]) || group.status === 'failed',
        skipped: group.status === 'skipped',
      })
    }
    const clientSections: Section[] = []
    if (clientSideNotes) {
      clientSections.push({
        label: q ? 'Notes' : 'Recent notes',
        items: (q ? titleMatches : loadRecentNotes(notes)).map((note) => ({
          key: `note:${note.id}`,
          title: noteLabel(note),
          detail: details?.get(note.id),
          icon: FileText,
          open: () => onOpenResult({ kind: 'note', note: byTask.get(note.taskId) ?? note, query: q }),
        })),
      })
    }
    if (!q && recentSearches.length) {
      clientSections.push({
        label: 'Recent searches',
        // Choosing a recent search refills the input in place and fires the query;
        // closing the panel would throw the choice away on reopen.
        items: recentSearches.map((recent) => ({
          key: `recent:${recent}`,
          title: recent,
          icon: History,
          stayOpen: true,
          open: () => {
            setQuery(recent)
            setInputValue(recent)
            setActiveKey(null)
            input.current?.focus()
            input.current?.select()
          },
        })),
      })
    }
    return [
      ...(documentSection ? [documentSection] : []),
      ...clientSections,
      ...unified,
      {
        label: 'Jump to',
        items: [...commandEntries]
          .sort((a, b) => a.order - b.order)
          .filter((entry) => entry.path !== window.location.pathname)
          .map((entry) => ({
            key: entry.path,
            title: t(entry.labelKey),
            interfaceTitle: true,
            icon: entry.icon,
            open: () => onOpenResult({ kind: 'navigate', path: entry.path }),
          }))
          .filter((item) => !q || fuzzyScore(q, item.title) !== null),
      },
    ]
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    open,
    q,
    notes,
    byTask,
    details,
    groups,
    courses,
    folders,
    clientSideNotes,
    recentSearches,
    pageErrors,
    documentSection,
    onOpenResult,
    t,
  ])

  const items = sections.flatMap((section) => section.items)
  const activeIndex = Math.max(
    0,
    items.findIndex((item) => item.key === activeKey),
  )

  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' })
  }, [activeIndex, items.length])

  if (!open) return null

  const choose = (item: Item | undefined) => {
    if (!item) return
    if (item.stayOpen) {
      item.open()
      return
    }
    if (account && q) recordRecentSearch(account, q)
    onClose()
    item.open()
  }
  const optionId = (index: number) => `quick-switcher-option-${index}`
  let offset = 0
  const toggleType = (type: GroupType) =>
    setDisabledTypes((current) => {
      const next = new Set(current)
      if (next.has(type)) next.delete(type)
      else next.add(type)
      return next
    })
  const selectClass = cn(controlFieldInner, 'font-sans h-7 w-auto max-w-[9rem] rounded-lg py-0 text-xs')
  // Same-named folders in one kind get their course appended so the pick is unambiguous.
  const folderOptionsOf = (list: { id: string; name: string; course_id?: string | null }[]) => {
    const nameCounts = new Map<string, number>()
    for (const folder of list) nameCounts.set(folder.name, (nameCounts.get(folder.name) ?? 0) + 1)
    return list.map((folder) => {
      const shared = (nameCounts.get(folder.name) ?? 0) > 1
      const course = shared ? courses.find((entry) => entry.id === folder.course_id) : undefined
      return { id: folder.id, label: course ? `${folder.name} · ${course.name}` : folder.name }
    })
  }
  const noteFolderOptions = folderOptionsOf(folders)
  const paperFolderOptions = folderOptionsOf(paperFolders)
  const folderOptions = [...noteFolderOptions, ...paperFolderOptions]
  const groupedFolderOptions = noteFolderOptions.length > 0 && paperFolderOptions.length > 0
  const folderOptionElement = ({ id, label }: { id: string; label: string }) => (
    <option {...contentLabel(label)} key={id} value={id}>
      {label}
    </option>
  )
  const sectionType = (label: string): GroupType =>
    (Object.keys(GROUP_META) as GroupType[]).find((type) => GROUP_META[type].label === label) ?? 'note'

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 p-3 sm:pt-[12dvh]"
      style={{ height: viewportHeight }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('Quick switcher')}
        className="flex max-h-[min(70dvh,100%)] w-full max-w-[40rem] flex-col overflow-hidden rounded-2xl bg-popover shadow-2xl ring-1 ring-border"
        onKeyDown={(event) => {
          if (composingRef.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            onClose()
          } else if (event.key === 'Tab') {
            // Cycle focus inside the panel so the filters stay keyboard-reachable.
            event.preventDefault()
            const focusables = Array.from(
              event.currentTarget.querySelectorAll<HTMLElement>('input, select:not([disabled]), button:not([disabled])'),
            ).filter((element) => element.offsetParent !== null)
            if (!focusables.length) return
            const index = focusables.indexOf(document.activeElement as HTMLElement)
            const next = (index + (event.shiftKey ? -1 : 1) + focusables.length) % focusables.length
            focusables[next].focus()
          } else if (event.target !== input.current) {
            // Chips and selects keep their native Enter and arrow-key behavior.
            return
          } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault()
            const step = event.key === 'ArrowDown' ? 1 : -1
            if (items.length) setActiveKey(items[(activeIndex + step + items.length) % items.length].key)
          } else if (event.key === 'Enter') {
            event.preventDefault()
            choose(items[activeIndex])
          }
        }}
      >
        <div className="flex h-[52px] shrink-0 items-center gap-2 border-b border-border px-4">
          <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <input
            {...contentLabel(query)}
            ref={input}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls="quick-switcher-list"
            aria-activedescendant={items.length ? optionId(activeIndex) : undefined}
            aria-label={t('Quick switcher')}
            placeholder={t('Search or jump to…')}
            maxLength={200}
            autoComplete="off"
            value={inputValue}
            onChange={(event) => {
              const value = event.target.value
              setInputValue(value)
              if (composingRef.current || (event.nativeEvent as InputEvent).isComposing === true) return
              setQuery(value)
              setActiveKey(null)
            }}
            onCompositionStart={() => {
              composingRef.current = true
            }}
            onCompositionEnd={(event) => {
              composingRef.current = false
              const value = event.currentTarget.value
              setInputValue(value)
              setQuery(value)
              setActiveKey(null)
            }}
            className={cn(controlFieldInner, 'max-sm:text-base')}
          />
        </div>
        <div
          role="group"
          aria-label={t('Search filters')}
          className="flex shrink-0 flex-wrap items-center gap-1.5 gap-y-1 border-b border-border px-3 py-1.5"
        >
          {GROUP_TYPES.map((type) => (
            <button
              key={type}
              type="button"
              aria-pressed={!disabledTypes.has(type)}
              onClick={() => toggleType(type)}
              className={cn(
                'shrink-0 rounded-full px-2.5 py-1 text-xs transition-colors',
                disabledTypes.has(type)
                  ? 'text-muted-foreground ring-1 ring-border hover:bg-foreground/[0.04]'
                  : 'bg-foreground/[0.07] hover:bg-foreground/[0.1]',
              )}
            >
              {t(GROUP_META[type].label)}
            </button>
          ))}
          {selectedNote && (
            <select
              aria-label={t('Search scope')}
              value={scope}
              onChange={(event) => setScope(event.target.value as keyof typeof SCOPES)}
              className={selectClass}
            >
              {(Object.entries(SCOPES) as [keyof typeof SCOPES, string][]).map(([value, label]) => (
                <option key={value} value={value}>
                  {t(label)}
                </option>
              ))}
            </select>
          )}
          <select
            {...contentLabel(courses.find((course) => course.id === courseFilter)?.name)}
            aria-label={t('Course')}
            value={courseFilter ?? ''}
            onChange={(event) => setCourseFilter(event.target.value === '' ? null : event.target.value)}
            className={selectClass}
          >
            <option value="">{t('All courses')}</option>
            <option value={UNCATEGORIZED}>{t('Uncategorized')}</option>
            {courses.map((course) => (
              <option {...contentLabel(course.name)} key={course.id} value={course.id}>
                {course.name}
              </option>
            ))}
          </select>
          <select
            {...contentLabel(folderOptions.find((folder) => folder.id === folderFilter)?.label)}
            aria-label={t('Folder')}
            value={folderFilter ?? ''}
            onChange={(event) => setFolderFilter(event.target.value === '' ? null : event.target.value)}
            disabled={scope === 'folder'}
            className={cn(selectClass, scope === 'folder' && 'opacity-50')}
          >
            <option value="">{t('All folders')}</option>
            <option value={UNCATEGORIZED}>{t('Uncategorized')}</option>
            {groupedFolderOptions ? (
              <>
                <optgroup label={t('Note folders')}>{noteFolderOptions.map(folderOptionElement)}</optgroup>
                <optgroup label={t('Paper folders')}>{paperFolderOptions.map(folderOptionElement)}</optgroup>
              </>
            ) : (
              folderOptions.map(folderOptionElement)
            )}
          </select>
          <select
            aria-label={t('Modified')}
            value={datePreset}
            onChange={(event) => setDatePreset(event.target.value)}
            className={selectClass}
          >
            {DATE_PRESETS.map((preset) => (
              <option key={preset.value} value={preset.value}>
                {t(preset.label)}
              </option>
            ))}
          </select>
        </div>
        <div className="min-h-0 overflow-y-auto overscroll-contain px-1.5 pb-1.5 pt-1">
          <ul id="quick-switcher-list" ref={list} role="listbox" aria-label={t('Quick switcher')}>
            {sections.map((section) => {
              if (!section.items.length && !section.more && !section.pageFailed && !section.skipped) return null
              const start = offset
              offset += section.items.length
              return (
                <li key={section.label} role="presentation">
                  {section.items.length > 0 && (
                    <p className="px-3 pb-1 pt-2 text-[11px] font-medium text-muted-foreground">
                      {section.renderedLabel ?? t(section.label)}
                    </p>
                  )}
                  <ul role="presentation">
                    {section.items.map((item, index) => {
                      const flat = start + index
                      const selected = flat === activeIndex
                      const Icon = item.icon
                      return (
                        <li
                          key={item.key}
                          id={optionId(flat)}
                          role="option"
                          aria-selected={selected}
                          onMouseMove={() => setActiveKey(item.key)}
                          onClick={() => choose(item)}
                          className={cn(
                            'cursor-pointer rounded-md px-3 py-2',
                            selected ? 'bg-foreground/[0.07]' : 'hover:bg-foreground/[0.04]',
                          )}
                        >
                          <span className="flex items-center gap-3 text-sm">
                            <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                            {item.context ? (
                              <span
                                {...contentLabel(item.title)}
                                className="min-w-0 flex-1 truncate text-sm"
                                data-document-context=""
                              >
                                {item.context.before}
                                <mark className="rounded-sm bg-amber-200/50 text-inherit">{item.context.text}</mark>
                                {item.context.after}
                              </span>
                            ) : (
                              <span {...contentLabel(item.interfaceTitle ? undefined : item.title)} className="truncate">
                                <MatchText text={item.title} query={q} />
                              </span>
                            )}
                            {item.meta && (
                              <span
                                {...contentLabel(item.meta.hasName ? item.meta.text : undefined)}
                                className="ml-auto shrink-0 pl-2 text-[11px] text-muted-foreground"
                              >
                                {item.meta.text}
                              </span>
                            )}
                            {selected && !item.meta && (
                              <CornerDownLeft
                                aria-hidden="true"
                                className="ml-auto size-3.5 shrink-0 text-muted-foreground"
                              />
                            )}
                          </span>
                          {item.section && (
                            <span {...contentLabel(item.section)} className="block truncate pl-7 text-xs text-muted-foreground">
                              {item.section}
                            </span>
                          )}
                          {item.detail && (
                            <span {...contentLabel(item.detail)} className="block truncate pl-7 text-xs text-muted-foreground">
                              {item.detail}
                            </span>
                          )}
                          {item.snippet && (
                            <span
                              {...contentLabel(item.snippet)}
                              className="mt-1 line-clamp-2 break-words pl-7 text-xs leading-relaxed text-muted-foreground"
                            >
                              <MatchText text={item.snippet} query={q} />
                            </span>
                          )}
                        </li>
                      )
                    })}
                  </ul>
                  {section.skipped && (
                    <p role="status" className="px-3 pb-1 pt-1 text-xs text-muted-foreground">
                      {t('{{label}} does not support the current filters.', { label: t(section.label) })}
                    </p>
                  )}
                  {section.pageFailed ? (
                    <button
                      type="button"
                      onClick={() => {
                        const group = groups.find((entry) => entry.type === sectionType(section.label))
                        if (!group) return
                        if (group.next_cursor !== null) loadMore(group)
                        else retryGroup(group.type)
                      }}
                      className="mb-1 ml-7 rounded-md px-2 py-1 text-xs text-muted-foreground underline hover:text-foreground"
                    >
                      {t('Retry search')}
                    </button>
                  ) : (
                    section.more && (
                      <button
                        type="button"
                        onClick={section.more}
                        className="mb-1 ml-7 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-foreground/[0.04] hover:text-foreground"
                      >
                        {t('Load more')}
                      </button>
                    )
                  )}
                </li>
              )
            })}
          </ul>
          {!q && !items.length && (
            <p className="p-4 text-xs text-muted-foreground">{t('No recent notes yet. Type to search all notes.')}</p>
          )}
          {q && needsNote && (
            <p role="status" className="p-4 text-xs text-muted-foreground">
              {t('Select a note or search all notes')}
            </p>
          )}
          {q && !needsNote && requestedTypes.length === 0 && (
            <p role="status" className="p-4 text-xs text-muted-foreground">
              {t('Turn a result type back on to search again.')}
            </p>
          )}
          {q && !needsNote && requestedTypes.length > 0 && loading && (
            <p role="status" className="flex items-center gap-2 px-3 py-2 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
              {t('Searching notes…')}
            </p>
          )}
          {q && !needsNote && !loading && error && (
            <div role="alert" className="px-3 py-2 text-xs">
              <p>{t('Search failed. Try again.')}</p>
              <button type="button" onClick={() => setRetry((value) => value + 1)} className="mt-2 underline">
                {t('Retry search')}
              </button>
            </div>
          )}
          {q && !needsNote && !loading && !error && building && (
            <p role="status" className="px-3 py-2 text-xs text-muted-foreground">
              {t('Building search index… Results will update automatically.')}
            </p>
          )}
          {q &&
            !needsNote &&
            !loading &&
            !error &&
            !building &&
            groups.some((group) => group.status === 'failed') && (
              <p role="status" className="px-3 py-2 text-xs text-muted-foreground">
                {t('Some result types are unavailable right now.')}
              </p>
            )}
          {q &&
            !needsNote &&
            !loading &&
            !error &&
            !building &&
            !items.length &&
            !groups.some((group) => group.status === 'failed' || group.status === 'skipped') && (
              <p role="status" className="p-4 text-xs text-muted-foreground">
                {t('No matching notes')}
              </p>
            )}
        </div>
        <footer className="flex shrink-0 items-center gap-4 border-t border-border px-4 py-2 text-[11px] text-muted-foreground [&_kbd]:rounded [&_kbd]:bg-foreground/[0.06] [&_kbd]:px-1 [&_kbd]:py-0.5">
          <span>
            <kbd>↑</kbd> <kbd>↓</kbd> {t('Select')}
          </span>
          <span>
            <kbd>Enter</kbd> {t('Open')}
          </span>
          <span>
            <kbd>Esc</kbd> {t('Close')}
          </span>
        </footer>
      </div>
    </div>,
    document.body,
  )
}
