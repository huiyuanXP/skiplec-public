import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { apiService } from '../../services/api'
import type {
  KnowledgeKind,
  KnowledgePointListItem,
  KnowledgePointQuery,
  KnowledgePointSort,
} from '../../services/api/knowledgeApi'
import { captureError } from '../../lib/errors'

export const PAGE_SIZE = 25
const SEARCH_DEBOUNCE_MS = 250

/** State key on page-written history entries: the view memory records these as the reader's choice. */
export const PAGE_VIEW_STATE_KEY = 'knowledgeView'

const KINDS: readonly KnowledgeKind[] = ['memory', 'concept', 'procedure', 'design']
const SORTS: readonly KnowledgePointSort[] = ['term', 'mastery', 'next_review', 'last_answered']

export type MasteryBand = 'all' | 'new' | 'learning' | 'mastered'

export interface PointFilters {
  q: string
  kind: KnowledgeKind | 'all'
  band: MasteryBand
  due: boolean
  /** 'all', 'none' (points without a course) or a course id. */
  course: string
}

export const DEFAULT_FILTERS: PointFilters = { q: '', kind: 'all', band: 'all', due: false, course: 'all' }

export interface PointSorting {
  key: KnowledgePointSort
  descending: boolean
}

export interface PointView {
  filters: PointFilters
  sorting: PointSorting
  /** Zero-based page; the address carries it from 1. */
  page: number
}

const BAND_RANGE: Record<MasteryBand, Pick<KnowledgePointQuery, 'minMastery' | 'maxMastery'>> = {
  all: {},
  new: { maxMastery: 0 },
  learning: { minMastery: 1, maxMastery: 99 },
  mastered: { minMastery: 100 },
}

/** The view named by the address; missing or invalid values fall back to their defaults. */
export function readView(params: URLSearchParams): PointView {
  const kind = params.get('kind')
  const mastery = params.get('mastery')
  const sort = params.get('sort')
  const page = Number(params.get('page'))
  return {
    filters: {
      q: params.get('q') ?? '',
      kind: KINDS.includes(kind as KnowledgeKind) ? (kind as KnowledgeKind) : 'all',
      band: mastery === 'new' || mastery === 'learning' || mastery === 'mastered' ? mastery : 'all',
      due: params.get('due') === '1',
      course: params.get('course') || 'all',
    },
    sorting: {
      key: SORTS.includes(sort as KnowledgePointSort) ? (sort as KnowledgePointSort) : 'term',
      descending: params.get('desc') === '1',
    },
    page: Number.isInteger(page) && page > 1 ? page - 1 : 0,
  }
}

function setOrDelete(params: URLSearchParams, key: string, value: string): void {
  if (value) params.set(key, value)
  else params.delete(key)
}

/** The address for the given view, keeping any other parameter such as `point`. */
export function writeView(params: URLSearchParams, view: PointView): URLSearchParams {
  const next = new URLSearchParams(params)
  const { filters, sorting, page } = view
  setOrDelete(next, 'q', filters.q)
  setOrDelete(next, 'kind', filters.kind === 'all' ? '' : filters.kind)
  setOrDelete(next, 'mastery', filters.band === 'all' ? '' : filters.band)
  setOrDelete(next, 'due', filters.due ? '1' : '')
  setOrDelete(next, 'course', filters.course === 'all' ? '' : filters.course)
  setOrDelete(next, 'sort', sorting.key === 'term' ? '' : sorting.key)
  setOrDelete(next, 'desc', sorting.descending ? '1' : '')
  setOrDelete(next, 'page', page > 0 ? String(page + 1) : '')
  return next
}

/** The request for one page of the table under the given filters and ordering. */
export function pointQuery(
  filters: PointFilters,
  sorting: PointSorting,
  page: number,
  q: string = filters.q,
): KnowledgePointQuery {
  return {
    q: q.trim() || undefined,
    kind: filters.kind === 'all' ? undefined : filters.kind,
    ...BAND_RANGE[filters.band],
    due: filters.due || undefined,
    courseId: filters.course === 'all' ? undefined : filters.course,
    sort: sorting.key,
    descending: sorting.descending || undefined,
    limit: PAGE_SIZE,
    offset: page * PAGE_SIZE,
  }
}

/** Whether the request carries any filter condition, judged from the conditions that sent it. */
function isFilteredRequest(query: KnowledgePointQuery, filters: PointFilters): boolean {
  return Boolean(
    query.q ||
      query.kind ||
      query.due ||
      filters.band !== 'all' ||
      filters.course !== 'all',
  )
}

interface PointList {
  items: KnowledgePointListItem[]
  total: number
  filtered: boolean
  loading: boolean
  error: string | null
}

interface LocationSnapshot {
  pathname: string
  search: string
  hash: string
  state: unknown
}

/** The paged, filtered, sorted point table; the address is the single source of the view. */
export function useKnowledgePoints() {
  const [searchParams] = useSearchParams()
  const location = useLocation()
  const navigate = useNavigate()
  const view = useMemo(() => readView(searchParams), [searchParams])
  // The request follows the view alone, so opening a point or touching other parameters keeps the table.
  const viewKey = useMemo(() => writeView(new URLSearchParams(), view).toString(), [view])
  const requestView = useMemo(() => readView(new URLSearchParams(viewKey)), [viewKey])
  const [qInput, setQInput] = useState(view.filters.q)
  const [reloadToken, setReloadToken] = useState(0)
  const [list, setList] = useState<PointList>({ items: [], total: 0, filtered: false, loading: true, error: null })
  const pendingQ = useRef<string | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const locationRef = useRef<LocationSnapshot>(location)
  locationRef.current = location

  const commit = useCallback(
    (update: (current: PointView) => PointView, replace = false) => {
      const current = locationRef.current
      const params = new URLSearchParams(current.search)
      const next = writeView(params, update(readView(params)))
      const state = replace && current.state && typeof current.state === 'object' ? current.state : {}
      // The snapshot moves at once so two writes in one tick chain on each other.
      locationRef.current = { ...current, search: `?${next.toString()}` }
      navigate({ pathname: current.pathname, search: next.toString(), hash: current.hash }, {
        replace,
        state: { ...state, [PAGE_VIEW_STATE_KEY]: true },
      })
    },
    [navigate],
  )

  // The search box follows the address (back, links) while keeping text the reader is still typing.
  useEffect(() => {
    if (pendingQ.current === null) setQInput(view.filters.q)
  }, [view.filters.q])

  useEffect(() => {
    return () => {
      if (timer.current) clearTimeout(timer.current)
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    setList((previous) => ({ ...previous, loading: true, error: null }))
    const query = pointQuery(requestView.filters, requestView.sorting, requestView.page)
    const filtered = isFilteredRequest(query, requestView.filters)
    apiService
      .listKnowledgePoints(query, { signal: controller.signal })
      .then((loaded) => {
        if (controller.signal.aborted) return
        const lastPage = Math.max(0, Math.ceil(loaded.total / PAGE_SIZE) - 1)
        // Deleting or merging the last rows of a page leaves it empty; step back to the last page with rows.
        if (loaded.items.length === 0 && requestView.page > lastPage) {
          commit((current) => ({ ...current, page: lastPage }), true)
          return
        }
        setList({ items: loaded.items, total: loaded.total, filtered, loading: false, error: null })
      })
      .catch((failure: unknown) => {
        if (controller.signal.aborted) return
        setList((previous) => ({
          ...previous,
          filtered,
          loading: false,
          error: captureError(failure, 'knowledge-point-list'),
        }))
      })
    return () => controller.abort()
  }, [requestView, reloadToken, commit])

  const updateFilters = useCallback(
    (changes: Partial<PointFilters>) => {
      const { q, ...rest } = changes
      const restChanges = Object.keys(rest).length > 0 ? rest : null
      if (q !== undefined) {
        setQInput(q)
        if (timer.current) {
          clearTimeout(timer.current)
          timer.current = null
        }
        if (q === '') {
          pendingQ.current = null
          commit((current) => ({ ...current, filters: { ...current.filters, ...changes }, page: 0 }), !restChanges)
          return
        }
        pendingQ.current = q
        if (restChanges) {
          commit((current) => ({ ...current, filters: { ...current.filters, ...restChanges }, page: 0 }))
        }
        timer.current = setTimeout(() => {
          timer.current = null
          pendingQ.current = null
          commit((current) => ({ ...current, filters: { ...current.filters, q }, page: 0 }), true)
        }, SEARCH_DEBOUNCE_MS)
        return
      }
      if (restChanges) {
        commit((current) => ({ ...current, filters: { ...current.filters, ...restChanges }, page: 0 }))
      }
    },
    [commit],
  )

  const sortBy = useCallback(
    (key: KnowledgePointSort) => {
      commit((current) => ({
        ...current,
        sorting: {
          key,
          descending: current.sorting.key === key ? !current.sorting.descending : false,
        },
        page: 0,
      }))
    },
    [commit],
  )

  const setPage = useCallback(
    (next: number) => {
      commit((current) => ({ ...current, page: Math.max(0, next) }))
    },
    [commit],
  )

  const reload = useCallback(() => setReloadToken((token) => token + 1), [])

  const filters = useMemo<PointFilters>(() => ({ ...view.filters, q: qInput }), [view.filters, qInput])

  return {
    ...list,
    filters,
    sorting: view.sorting,
    page: view.page,
    updateFilters,
    sortBy,
    setPage,
    reload,
  }
}
