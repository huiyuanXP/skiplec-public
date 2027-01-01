import type { VibeDiagram, VibeExplanationBody } from '../../../agents/vibeStudy/format.ts'
import type { TurnStatus } from '../agentTurns'
import { API_BASE_URL, ApiError, authFetch, type ApiClient } from './client'
import type { ChatResourceScope, ProviderName } from './types'

export type { VibeDiagram, VibeExplanationBody }

export interface VibeExplanationVersion extends VibeExplanationBody {
  created_at: string
  /** The note changed after this version was written; null when the note version it used is unknown. */
  stale: boolean | null
}

export interface VibeExplanation extends VibeExplanationBody {
  created_at: string
  /** The note changed after this explanation was written; null when the note version it used is unknown. */
  stale: boolean | null
  /** The explanation replaced by the last save, so the reader can switch back to it. */
  previous?: VibeExplanationVersion | null
}

export type VibeRetellMode = 'retell' | 'self-test'
export type VibeRetellErrorCause = 'structural_gap' | 'misunderstanding' | 'application_error' | 'metacognitive_error'

export interface VibeRetellComparison {
  title: string
  items: Array<{
    status: 'correct' | 'wrong' | 'missing'
    said?: string | null
    expected: string
    why?: string | null
    link?: string | null
  }>
}

export interface VibeRetellVerdict {
  correct: boolean
  error_cause: VibeRetellErrorCause | null
  feedback: string
  comparison?: VibeRetellComparison | null
}

export interface VibeRetellEntry {
  id: string
  created_at: string
  mode: VibeRetellMode
  retelling: string
  stem: string
  reference: string
  verdict: VibeRetellVerdict
}

/** The stored content a retelling is about; the server takes the question and reference from it. */
export type VibeRetellTarget =
  | { kind: 'explanation'; created_at: string }
  | { kind: 'note_branch'; reply_id: string }
  | { kind: 'point_branch'; point_id: string; reply_id: string }

/** What the server did on the learner's knowledge points; `count` answers were written. */
export interface VibeRetellRecording {
  kind: 'recorded' | 'already' | 'none' | 'failed'
  count: number
}

export type VibeAnchorSource = 'note' | 'explanation' | 'diagram' | 'question'

export interface VibeReply {
  id: string
  /** Markdown. */
  answer: string
  diagram: VibeDiagram | null
  model: string
  created_at: string
  /** The reply was cut by the output limit; the saved content is incomplete. */
  output_truncated?: boolean
}

export interface VibeFollowUp extends VibeReply {
  question: string
}

export interface VibeBranchNode extends VibeReply {
  parent_id: string | null
  anchor_text: string
  anchor_source?: VibeAnchorSource | null
  anchor_start?: number | null
  anchor_turn_id?: string | null
  question?: string | null
  follow_ups?: VibeFollowUp[]
}

interface StudySnapshot {
  version: number
  nodes: VibeBranchNode[]
  hidden_count?: number
  root_trashed?: boolean
}

export interface VibeNoteTree extends StudySnapshot {
  task_id: string
}

export interface VibeTree extends StudySnapshot {
  point_id: string
}

export type StudyInput =
  | { kind: 'explain' }
  | {
      kind: 'branch'
      point_id: string | null
      reply_id: string
      parent_id: string | null
      anchor: {
        text: string
        source: VibeAnchorSource | null
        start: number | null
        turn_id: string | null
        reference: string | null
      }
      question: string | null
    }
  | { kind: 'follow'; point_id: string | null; reply_id: string; card_id: string; question: string }
  | {
      kind: 'retell'
      mode: VibeRetellMode
      target: VibeRetellTarget
      retelling: string
      language: 'zh' | 'en'
    }

export interface BranchResult {
  answer: string
  diagram: VibeDiagram | null
  output_truncated?: boolean
}

export interface StudyTurn {
  id: string
  task_id: string
  status: TurnStatus
  lost: boolean
  scope: ChatResourceScope
  model: string
  provider: ProviderName | null
  thinking: string | null
  input: StudyInput
  error: string | null
  error_kind: string | null
  save_error: string | null
  output: VibeExplanationBody | BranchResult | { entry: VibeRetellEntry; recording: VibeRetellRecording | null } | null
}

interface StartStudyTurn {
  turn_id: string
  scope: ChatResourceScope
  provider: ProviderName | null
  model: string
  thinking: string | null
  input: StudyInput
}

const TURNS = '/vibe-study/turns'

export function registerVibeStudyApi(api: ApiClient) {
  return {
    listVibeTurns(): Promise<{ turns: StudyTurn[] }> {
      return api.get(TURNS)
    },

    startVibeTurn(taskId: string, body: StartStudyTurn, options: { signal?: AbortSignal } = {}): Promise<StudyTurn> {
      return api.post(`/vibe-study/notes/${encodeURIComponent(taskId)}/turns`, body, options)
    },

    saveVibeTurn(id: string): Promise<StudyTurn> {
      return api.post(`${TURNS}/${encodeURIComponent(id)}/save`)
    },

    async dropVibeTurn(id: string): Promise<void> {
      await authFetch(`${API_BASE_URL}${TURNS}/${encodeURIComponent(id)}`, { method: 'DELETE', keepalive: true })
    },

    async stopVibeTurns(): Promise<void> {
      await authFetch(`${API_BASE_URL}${TURNS}`, { method: 'DELETE', keepalive: true })
    },

    /** The stored explanation of a note, or null when the note has no stored explanation. */
    async getVibeExplanation(taskId: string): Promise<VibeExplanation | null> {
      try {
        return await api.get<VibeExplanation>(`/vibe-study/notes/${encodeURIComponent(taskId)}/explanation`)
      } catch (error) {
        if (
          error instanceof ApiError &&
          error.statusCode === 404 &&
          error.detail === 'No explanation stored for this note'
        ) {
          return null
        }
        throw error
      }
    },

    /** Moves the explanation to Trash; `delete_id` addresses it for a restore. */
    deleteVibeExplanation(taskId: string): Promise<{ success: boolean; delete_id: string }> {
      return api.deleteRequest(`/vibe-study/notes/${encodeURIComponent(taskId)}/explanation`)
    },

    /** Saved retellings, newest first; with a target, those judged against its current text. */
    listVibeRetells(
      taskId: string,
      mode?: VibeRetellMode,
      target?: VibeRetellTarget,
    ): Promise<{ task_id: string; entries: VibeRetellEntry[] }> {
      const params = new URLSearchParams({ ...(mode && { mode }), ...target }).toString()
      return api.get(`/vibe-study/notes/${encodeURIComponent(taskId)}/retell${params ? `?${params}` : ''}`)
    },

    deleteStudyBranch(
      kind: 'point' | 'note',
      ownerId: string,
      nodeId: string,
      version: number,
    ): Promise<StudySnapshot & { trash_id: string }> {
      const path = '/vibe-study/' + (kind === 'note' ? 'notes' : 'points')
      return api.deleteRequest(
        path + '/' + encodeURIComponent(ownerId) + '/tree/' + encodeURIComponent(nodeId) + '?base_version=' + version,
      )
    },

    getVibeNoteTree(taskId: string): Promise<VibeNoteTree> {
      return api.get(`/vibe-study/notes/${encodeURIComponent(taskId)}/tree`)
    },

    getVibeTree(pointId: string): Promise<VibeTree> {
      return api.get(`/vibe-study/points/${encodeURIComponent(pointId)}/tree`)
    },
  }
}
