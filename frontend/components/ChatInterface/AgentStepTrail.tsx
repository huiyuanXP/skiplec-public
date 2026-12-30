import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { explainError } from '@/lib/providerErrors'
import { AlertCircle, Check, ChevronRight, ListChecks, Loader2, MessageSquareText } from 'lucide-react'
import { controlChip } from '@/components/ui/controls'
import { cn } from '@/lib/utils'
import type { ChatAgentStep, ChatAgentToolStep } from '../../services/api'
import { contentLabel } from '@/lib/contentLabel'

/** Agent tool names shown as the step the user recognizes. Unknown tools fall back to their name. */
const TOOL_LABELS: Record<string, string> = {
  read_current_document: 'Read current document',
  get_page_image: 'View original page',
  get_page_text: 'Read page text',
  get_video_frames: 'View video frames',
  get_transcript: 'Read transcript',
}

const SCOPE_LABELS: Record<string, string> = {
  current: 'Reading position',
  neighbors: 'Neighbours of reading position',
  lecture: 'Whole lecture',
}

/** Source tools search the reading position unless the agent widens the scope. */
const SCOPED_TOOLS = new Set(['get_page_image', 'get_page_text', 'get_video_frames', 'get_transcript'])

const SOURCE_LABELS: Record<string, string> = {
  markdown: 'Note text',
  document_json: 'Paper blocks',
  transcript: 'Transcript',
  image_analysis: 'Image analysis',
}

type Translate = (key: string, options?: Record<string, unknown>) => string

function ToolStepIcon({ status }: { status: ChatAgentToolStep['status'] }) {
  if (status === 'running') return <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
  if (status === 'error') return <AlertCircle aria-hidden="true" className="size-3.5 text-destructive" />
  return <Check aria-hidden="true" className="size-3.5" />
}

function ToolStepDetail({ step, t }: { step: ChatAgentToolStep; t: Translate }) {
  const foundLabels = step.found?.labels.join(', ')
  const scope = [
    step.pages?.length
      ? step.pages.map((page) => `p.${page}`).join(', ')
      : step.scope || SCOPED_TOOLS.has(step.tool)
        ? t(SCOPE_LABELS[step.scope ?? 'current'] ?? step.scope ?? '')
        : null,
    step.query ? `“${step.query}”` : null,
    step.sources?.length ? step.sources.map((source) => t(SOURCE_LABELS[source] ?? source)).join(' · ') : null,
  ].filter(Boolean)

  return (
    <>
      {scope.length > 0 && <p className="break-words">{scope.join(' — ')}</p>}
      {step.status === 'error' && step.error && (
        <p className="break-words text-destructive">{explainError(step.error, t)}</p>
      )}
      {step.found && (
        <p className="break-words">
          {step.found.count > 0 ? t('Found N passages', { count: step.found.count }) : t('No matching content')}
          {foundLabels && (
            <span {...contentLabel(foundLabels)} className="text-foreground/70">
              {' '}
              · {foundLabels}
            </span>
          )}
          {step.found.truncated && <span> {t('(truncated)')}</span>}
        </p>
      )}
    </>
  )
}

export interface AgentStepTrailProps {
  steps: ReadonlyArray<ChatAgentStep>
  /** The reply is still running: the trail starts open and the header shows activity. */
  live?: boolean
}

/** What the agent did before answering: tool calls and its narration, in order. */
export function AgentStepTrail({ steps, live = false }: AgentStepTrailProps): JSX.Element | null {
  const { t } = useTranslation()
  const [open, setOpen] = useState(live)
  if (steps.length === 0) return null

  const working = live && steps.some((step) => step.kind === 'tool' && step.status === 'running')

  return (
    <div className="flex min-w-0 flex-col gap-1.5 text-xs text-muted-foreground">
      <button
        type="button"
        className={cn(controlChip, 'self-start')}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        {working ? (
          <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
        ) : (
          <ListChecks aria-hidden="true" className="size-3.5" />
        )}
        <span>{t('N agent steps', { count: steps.length })}</span>
        <ChevronRight aria-hidden="true" className={cn('size-3.5 transition-transform', open && 'rotate-90')} />
      </button>

      {open && (
        <ol className="ml-2 flex min-w-0 flex-col gap-2 border-l border-border pl-3">
          {steps.map((step) =>
            step.kind === 'tool' ? (
              <li key={step.id} className="min-w-0" data-status={step.status}>
                <div className="flex items-center gap-1.5 font-medium text-foreground/85">
                  <ToolStepIcon status={step.status} />
                  <span>{t(TOOL_LABELS[step.tool] ?? step.tool)}</span>
                </div>
                <div className="ml-5 mt-0.5 space-y-0.5">
                  <ToolStepDetail step={step} t={t} />
                </div>
              </li>
            ) : (
              <li key={step.id} className="flex min-w-0 gap-1.5">
                <MessageSquareText aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                <p className="line-clamp-3 break-words italic">{step.text}</p>
              </li>
            ),
          )}
        </ol>
      )}
    </div>
  )
}
