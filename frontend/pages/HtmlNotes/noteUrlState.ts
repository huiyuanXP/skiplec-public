/**
 * The notes workbench state that lives in the URL query of `/html-notes`.
 * One pure module owns parsing and serializing; callers decide push vs replace.
 */
import { MAX_VIDEO_TIME_SECONDS } from '@/lib/videoCitations'

export type NotePanel = string

export interface NoteUrlState {
  /** Task id of the open note. */
  note?: string
  /** Heading slug the reader is at. */
  sec?: string
  /** Source PDF hash. */
  pdf?: string
  /** 1-based page of the source PDF. */
  p?: number
  /** Video player position in whole seconds. */
  t?: number
  panel?: NotePanel
  /** Concept or graph node id inside the active panel. */
  node?: string
  /** A searched conversation to open in the chat panel; dropped once another document is opened. */
  conversation?: string
}

const MAX_VALUE_LENGTH = 200
const MAX_PAGE = 100_000
const OWNED_KEYS = ['note', 'sec', 'pdf', 'p', 't', 'panel', 'node', 'conversation'] as const

function cleanText(value: string | null | undefined): string | undefined {
  if (!value || value.length > MAX_VALUE_LENGTH) return undefined
  return value
}

function cleanPage(value: string | number | null | undefined): number | undefined {
  const text = String(value ?? '')
  if (!/^\d+$/.test(text)) return undefined
  const page = Number(text)
  return page >= 1 && page <= MAX_PAGE ? page : undefined
}

function cleanVideoTime(value: string | number | null | undefined): number | undefined {
  const text = String(value ?? '')
  if (!/^\d+$/.test(text)) return undefined
  const time = Number(text)
  return Number.isSafeInteger(time) && time >= 0 && time <= MAX_VIDEO_TIME_SECONDS ? time : undefined
}

function cleanPanel(value: string | null | undefined, urlPanels?: readonly string[]): NotePanel | undefined {
  if (typeof value !== 'string' || !value) return undefined
  if (urlPanels === undefined) return value
  return urlPanels.includes(value) ? value : undefined
}

/** Keep only valid values; every field of the result is either valid or absent. */
function sanitize(state: NoteUrlState, urlPanels?: readonly string[]): NoteUrlState {
  const clean: NoteUrlState = {}
  const note = cleanText(state.note)
  const sec = cleanText(state.sec)
  const pdf = cleanText(state.pdf)
  const p = cleanPage(state.p)
  const t = cleanVideoTime(state.t)
  const panel = cleanPanel(state.panel, urlPanels)
  const node = cleanText(state.node)
  const conversation = cleanText(state.conversation)
  if (note) clean.note = note
  if (sec) clean.sec = sec
  if (pdf) clean.pdf = pdf
  if (p) clean.p = p
  if (t !== undefined) clean.t = t
  if (panel) clean.panel = panel
  if (node) clean.node = node
  if (conversation) clean.conversation = conversation
  return clean
}

export function parseNoteUrlState(params: URLSearchParams, urlPanels: readonly string[] = []): NoteUrlState {
  return sanitize(
    {
      note: params.get('note') ?? undefined,
      sec: params.get('sec') ?? undefined,
      pdf: params.get('pdf') ?? undefined,
      p: params.has('p') ? (cleanPage(params.get('p')) ?? 0) : undefined,
      t: params.has('t') ? cleanVideoTime(params.get('t')) : undefined,
      panel: (params.get('panel') ?? undefined) as NotePanel | undefined,
      node: params.get('node') ?? undefined,
      conversation: params.get('conversation') ?? undefined,
    },
    urlPanels,
  )
}

/** Copy `base`, replacing the workbench-owned parameters by `state`; other parameters stay. */
export function writeNoteUrlState(
  base: URLSearchParams,
  state: NoteUrlState,
  urlPanels?: readonly string[],
): URLSearchParams {
  const params = new URLSearchParams(base)
  for (const key of OWNED_KEYS) params.delete(key)
  for (const [key, value] of Object.entries(sanitize(state, urlPanels))) params.set(key, String(value))
  return params
}
