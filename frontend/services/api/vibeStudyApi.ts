import { ApiError, type ApiClient } from './client'

export type VibeExplanationMode = 'draw' | 'steps'

export interface VibeDiagram {
  title: string
  alt: string
  /** Model output: untrusted until `sanitizeSvg` has run. */
  svg: string
}

/** An explanation sent to the API or read back; generated writes carry at most seven steps. */
export interface VibeExplanationBody {
  mode: VibeExplanationMode
  summary: string
  diagram: VibeDiagram | null
  steps: Array<{ say: string; term?: string | null }>
  model: string
  /** The reply was cut by the output limit; the saved content is incomplete. */
  output_truncated?: boolean
  /** SHA-256 of the note text read at generation start; the server compares it with the saved note. */
  note_sha256?: string
  /** The browser generation attempt that produced this body. */
  generation_id?: string
  /** Creation time of the explanation this save replaces, when known. */
  base_created_at?: string | null
}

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

export interface VibeRetellRequest {
  mode: VibeRetellMode
  target: VibeRetellTarget
  retelling: string
  /** The language of the question the learner was shown. */
  language: 'zh' | 'en'
  provider: string | null
  model: string
}

/** What the server did on the learner's knowledge points; `count` answers were written. */
export interface VibeRetellRecording {
  kind: 'recorded' | 'already' | 'none' | 'failed'
  count: number
}

export interface VibeRetellResult {
  entry: VibeRetellEntry
  recording: VibeRetellRecording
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
  /** A write includes the version the learner saw. */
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

export function registerVibeStudyApi(api: ApiClient) {
  return {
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

    putVibeExplanation(taskId: string, body: VibeExplanationBody): Promise<VibeExplanation> {
      return api.put(`/vibe-study/notes/${encodeURIComponent(taskId)}/explanation`, body)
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

    /** The server judges the retelling, saves it and records it; a 409 means the target changed. */
    judgeVibeRetell(taskId: string, body: VibeRetellRequest, options: RequestInit = {}): Promise<VibeRetellResult> {
      return api.post(`/vibe-study/notes/${encodeURIComponent(taskId)}/retell`, body, options)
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

    putVibeNoteTree(taskId: string, baseVersion: number, nodes: VibeBranchNode[]): Promise<VibeNoteTree> {
      return api.put(`/vibe-study/notes/${encodeURIComponent(taskId)}/tree`, { base_version: baseVersion, nodes })
    },

    getVibeTree(pointId: string): Promise<VibeTree> {
      return api.get(`/vibe-study/points/${encodeURIComponent(pointId)}/tree`)
    },

    /** Saves the whole tree; a 409 means another tab saved after `baseVersion`. */
    putVibeTree(pointId: string, baseVersion: number, nodes: VibeBranchNode[]): Promise<VibeTree> {
      return api.put(`/vibe-study/points/${encodeURIComponent(pointId)}/tree`, { base_version: baseVersion, nodes })
    },
  }
}
