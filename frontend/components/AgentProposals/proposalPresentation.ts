import { createContext, useContext, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { outcomeIsUncertain } from '@/lib/outcomeIsUncertain'
import { apiService, type Proposal, type ProposalStatus } from '@/services/api'
import { readBatchError } from '@/services/noteBatch'

// Focusing the page checks at once, so polling only serves a browser left open beside the agent.
export const PROPOSAL_POLL_INTERVAL_MS = 60_000

export const PAID_MODEL_OPERATIONS: ReadonlySet<string> = new Set([
  'artifact.score',
  'job.retry_images',
  'knowledge.explain',
  'note.enrich',
  'note.plan_outline',
  'note.repair_block',
  'note.write_chapter',
  'paper.parse_layout',
  'paper.translate_blocks',
  'recording.describe_frames',
  'recording.transcribe',
  'slides.describe_pages',
])

export const KNOWN_OPERATION_LABELS: Readonly<Record<string, string>> = {
  'artifact.diff': 'Compare artifact versions',
  'artifact.get': 'Read artifact',
  'artifact.history': 'Read artifact history',
  'artifact.list': 'List artifacts',
  'artifact.score': 'Score artifact',
  'artifact.submit': 'Submit artifact',
  'artifact.validate': 'Validate artifact',
  'checkpoint.list': 'List checkpoints',
  'checkpoint.rewind': 'Restore checkpoint',
  'job.cancel': 'Cancel job',
  'job.get': 'Read job status',
  'job.retry_images': 'Retry failed images',
  'job.start': 'Start job',
  'knowledge.bulk_update': 'Change knowledge points',
  'knowledge.create': 'Create knowledge point',
  'knowledge.delete': 'Delete knowledge points',
  'knowledge.explain': 'Explain in detail',
  'knowledge.export': 'Export knowledge points',
  'knowledge.restore_explanation': 'Use previous version',
  'knowledge.get': 'Read knowledge point',
  'knowledge.list': 'List knowledge points',
  'knowledge.list_answers': 'List answers',
  'knowledge.match': 'Match knowledge points',
  'knowledge.merge': 'Merge knowledge points',
  'knowledge.record_answer': 'Record answer',
  'knowledge.restore': 'Restore knowledge points',
  'knowledge.undo': 'Undo knowledge change',
  'knowledge.update': 'Update knowledge point',
  'knowledge.void_answer': 'Void answer',
  'note.apply_edit': 'Edit note',
  'note.build_source_index': 'Build note source index',
  'note.chapter_skeleton': 'Build chapter skeleton',
  'note.enrich': 'Enrich note',
  'note.merge': 'Merge note',
  'note.outline_skeleton': 'Build outline skeleton',
  'note.plan_outline': 'Plan note outline',
  'note.propose_edit': 'Preview note edit',
  'note.render_check': 'Check note rendering',
  'note.repair_block': 'Repair note blocks',
  'note.write_chapter': 'Write note chapter',
  'paper.parse_layout': 'Parse paper layout',
  'paper.translate_blocks': 'Translate paper blocks',
  'progress.get': 'Read progress',
  'proposal.get': 'Get proposal',
  'proposal.list': 'List proposals',
  'recording.dedup_frames': 'Deduplicate recording frames',
  'recording.describe_frames': 'Describe recording frames',
  'recording.extract_audio': 'Extract recording audio',
  'recording.extract_frames': 'Extract recording frames',
  'recording.import_subtitles': 'Import subtitles',
  'recording.transcribe': 'Transcribe recording',
  'slides.describe_pages': 'Describe slide pages',
  'slides.extract_text': 'Extract slide text',
  'slides.render_pages': 'Render slide pages',
  'source.document_context': 'Read document context',
  'source.list': 'List source materials',
  'source.page_images': 'Read page images',
  'source.page_text': 'Read page text',
  'source.read': 'Read source material',
  'source.transcript': 'Read transcript',
  'source.video_frames': 'Read video frames',
}

export const STATUS_LABELS: Readonly<Record<ProposalStatus, string>> = {
  pending: 'Pending',
  applying: 'Applying',
  applied: 'Applied',
  rejected: 'Rejected',
  failed: 'Failed',
}

/** Locale key explaining why confirming a knowledge proposal changes nothing. */
export const PROPOSAL_NOTICE_MESSAGES: Readonly<Record<NonNullable<Proposal['notice']>, string>> = {
  term_exists: 'You already have this knowledge point; the difference is shown below and applying changes nothing.',
  term_in_trash: 'This term is in the trash; restore it instead of creating it.',
}

type Decision = 'apply' | 'reject'
interface ActionFailure {
  action: Decision
  cause: unknown
  running: boolean
}

type DecisionFailures = Record<string, ActionFailure>

// The settings list keeps the dialog's errors available after it closes and on the next review.
export const ProposalFailuresContext = createContext<{
  failures: DecisionFailures
  setFailures: Dispatch<SetStateAction<DecisionFailures>>
} | null>(null)

async function applyAndCheckOutcome(id: string): Promise<Proposal> {
  try {
    return await apiService.applyProposal(id)
  } catch (cause) {
    if (!outcomeIsUncertain(cause)) throw cause
    // The original error explains the action the user can retry if the lookup is inconclusive.
    const items = await apiService.listProposals().catch(() => [])
    const latest = items.find((item) => item.id === id)
    if (!latest || latest.status === 'pending') throw cause
    return latest
  }
}

export function useProposalDecisions(onDecision: (id: string, result: Proposal | null) => void) {
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set())
  const [localFailures, setLocalFailures] = useState<DecisionFailures>({})
  const { failures, setFailures } = useContext(ProposalFailuresContext) ?? {
    failures: localFailures, setFailures: setLocalFailures,
  }
  const busyRef = useRef(new Set<string>())

  async function decide({ id, status }: Proposal, action: Decision): Promise<void> {
    if (busyRef.current.has(id)) return
    busyRef.current.add(id)
    setBusyIds(new Set(busyRef.current))
    setFailures((current) => {
      if (!(id in current)) return current
      const next = { ...current }
      delete next[id]
      return next
    })
    let result: Proposal | null
    try {
      result = action === 'apply' ? await applyAndCheckOutcome(id) : await apiService.rejectProposal(id)
    } catch (cause) {
      const conflict = readBatchError(cause).status === 409
      if (status === 'pending' && conflict) {
        result = null
      } else {
        setFailures((current) => ({ ...current, [id]: { action, cause, running: conflict } }))
        return
      }
    } finally {
      busyRef.current.delete(id)
      setBusyIds(new Set(busyRef.current))
    }
    onDecision(id, result)
  }

  return { busyIds, busyRef, failures, setFailures, decide }
}

export function operationName(proposal: Pick<Proposal, 'operation' | 'input'>): string {
  if (proposal.operation === 'job.start') {
    const target = proposal.input.operation
    if (typeof target === 'string' && target) return target
  }
  return proposal.operation
}

export function operationLabelKey(proposal: Pick<Proposal, 'operation' | 'input'>): string | null {
  return KNOWN_OPERATION_LABELS[operationName(proposal)] ?? null
}

export function usesPaidModel(proposal: Pick<Proposal, 'operation' | 'input'>): boolean {
  return PAID_MODEL_OPERATIONS.has(operationName(proposal))
}

export function appliedNoteTaskId(proposal: Pick<Proposal, 'operation' | 'input'>): string | null {
  if (proposal.operation !== 'note.apply_edit') return null
  const taskId = proposal.input.task_id
  return typeof taskId === 'string' && taskId ? taskId : null
}

export function proposalTime(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

export function proposalInputValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null) return 'null'
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value)
    } catch {
      return String(value)
    }
  }
  return String(value)
}
