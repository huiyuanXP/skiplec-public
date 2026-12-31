import { ContentText } from '@/components/ContentText'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { explainError } from '@/lib/providerErrors'
import { Loader2, MessageSquareQuote, RefreshCw, Square } from 'lucide-react'
import { controlBandButton, controlButton } from '@/components/ui/controls'
import { cn } from '@/lib/utils'
import type { BranchDraft } from '../../agents/vibeStudy/format'
import type { VibeRunContext } from '../../agents/vibeStudy/runVibeAgent'
import type { ChatAgentStep } from '../../services/api'
import type { VibeBranchNode, VibeReply } from '../../services/api/vibeStudyApi'
import type { PurposeModelSelection } from '../../hooks/usePurposeModelSelection'
import { AgentStepTrail } from '../ChatInterface/AgentStepTrail'
import { MarkdownRenderer } from '../MarkdownRenderer'
import { DiagramView } from './DiagramView'
import { plainSourceMarkers } from './sourceMarkers'
import { RetellBox, UnsavedRetellHint } from './RetellBox'
import { StudyComposer } from './StudyComposer'
import {
  MAX_FOLLOW_UPS,
  type useStudyTree,
  type BranchAnchor,
  type PendingBranch,
  type StudyTarget,
} from './useStudyTree'
import { noteScoped } from './vibeDocuments'
import { useOpenRetell, useVibeRuntime } from './vibeRuntime'
import { contentLabel } from '@/lib/contentLabel'

interface Props {
  destination: HTMLElement | null
  node: VibeBranchNode | null
  pending: PendingBranch | null
  target: StudyTarget
  tree: ReturnType<typeof useStudyTree>
  context: VibeRunContext | null
  selection: Pick<PurposeModelSelection, 'model' | 'provider'>
  testRequest?: number
  onExpand: (id: string | null) => void
  onFocus: () => void
  onBranch: (id: string, anchor: BranchAnchor) => void
}

/** Moving the same DOM host keeps the composer, whiteboard and in-flight retelling in one session. */
function CardContent({ destination, children }: { destination: HTMLElement | null; children: ReactNode }) {
  const [host] = useState(() => document.createElement('div'))
  const inline = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const parent = destination ?? inline.current
    if (!parent) return
    host.className = destination ? 'space-y-5' : 'space-y-3'
    parent.appendChild(host)
    return () => host.remove()
  }, [host, destination])
  return (
    <>
      <div ref={inline} />
      {createPortal(children, host)}
    </>
  )
}

export function StudyConversation({
  destination,
  node,
  pending,
  target,
  tree,
  context,
  selection,
  testRequest,
  onExpand,
  onFocus,
  onBranch,
}: Props) {
  const { t } = useTranslation()
  const [draft, setDraft] = useState('')
  const { documents } = useVibeRuntime()
  const retellIdOf = (replyId: string) => noteScoped(target.taskId, replyId)
  const retellIds = node ? [node.id, ...(node.follow_ups ?? []).map((turn) => turn.id)].map(retellIdOf) : []
  const retell = useOpenRetell(retellIds)
  /** A card has one retelling box at a time. */
  const openRetell = (replyId: string, mode: 'retell' | 'self-test', focus = true) => {
    const retellId = retellIdOf(replyId)
    for (const id of retellIds) if (id !== retellId) documents.closeRetell(id)
    if (focus) documents.startRetell(retellId, mode)
    else documents.openRetell(retellId, mode)
  }
  const lastTest = useRef<number>()
  const full = !!destination
  useEffect(() => {
    if (testRequest && lastTest.current !== testRequest && node) {
      lastTest.current = testRequest
      const key = noteScoped(target.taskId, target.id)
      openRetell(node.id, 'self-test', !!documents.selfTests.get(key)?.focus)
      documents.selfTests.delete(key)
    }
  }, [node, testRequest, openRetell, documents, target.taskId, target.id])
  function pendingAnswer(p: PendingBranch) {
    return (
      <PendingBody
        branch={p}
        onRetry={() => tree.retry(p)}
        onDismiss={() => {
          tree.dismiss(p)
          if (p.kind === 'follow') setDraft(p.question)
          if (p.kind === 'branch' && full) onExpand(p.parentId)
        }}
      />
    )
  }

  function renderReply(card: VibeBranchNode, reply: VibeReply, question: string, full: boolean) {
    const turnId = reply.id === card.id ? undefined : reply.id
    const canBranch = tree.canBranchFrom(card.id)
    const explore = canBranch
      ? (text: string) => onBranch(card.id, { text, turnId, reference: reply.answer.slice(0, 2200) })
      : undefined
    const original = (
      <div className="space-y-2">
        <div
          data-branch-body={card.id}
          data-turn={turnId}
          className={cn('prose max-w-none break-words', !full && 'prose-sm text-sm')}
        >
          <MarkdownRenderer content={plainSourceMarkers(reply.answer)} baseImagePath="" />
        </div>
        {reply.diagram && <DiagramView diagram={reply.diagram} onExplore={explore} />}
        {reply.output_truncated && (
          <p role="status" className="text-xs text-muted-foreground">
            {t('The output reached its limit, so this answer is incomplete.')}
          </p>
        )}
      </div>
    )
    const retellId = retellIdOf(reply.id)
    const testing = retell?.id === retellId && retell.mode === 'self-test'
    return (
      <section key={reply.id} data-question-id={turnId ? card.id + '-' + turnId : undefined} className="space-y-2">
        {question && (
          <h4 {...contentLabel(question)} className="whitespace-pre-wrap break-words text-sm font-semibold">
            <ContentText text={question} />
          </h4>
        )}
        {retell?.id === retellId && context ? (
          <RetellBox
            retellId={retellId}
            taskId={context.scope.task_id}
            mode={testing ? 'self-test' : undefined}
            target={
              target.kind === 'point'
                ? { kind: 'point_branch', point_id: target.id, reply_id: reply.id }
                : { kind: 'note_branch', reply_id: reply.id }
            }
            original={original}
            stem={
              testing
                ? t('Explain “{{term}}” in your own words and give an example.', { term: card.anchor_text })
                : t('Explain "{{anchor}}" (part of {{term}}) in your own words.', {
                    anchor: question || card.anchor_text,
                    term: target.title || card.anchor_text,
                  })
            }
            selection={selection}
            unsaved={tree.unsaved}
            onExplore={explore}

          />
        ) : (
          <>
            {original}
            <UnsavedRetellHint unsaved={tree.unsaved}>
              <button
                type="button"
                className={cn(controlBandButton, 'h-7 w-auto gap-1 px-2 text-xs')}
                disabled={!context || tree.unsaved}
                onClick={() => openRetell(reply.id, 'retell')}
              >
                <MessageSquareQuote aria-hidden="true" />
                {t('Retell')}
              </button>
            </UnsavedRetellHint>
          </>
        )}
      </section>
    )
  }

  function conversation() {
    if (!node) return pending && pendingAnswer(pending)
    const turns = node.follow_ups ?? []
    const sending = tree.pending.find((p) => p.kind === 'follow' && p.cardId === node.id)
    return (
      <>
        {renderReply(node, node, node.question === node.anchor_text ? '' : (node.question ?? ''), full)}
        {turns.map((turn) => renderReply(node, turn, turn.question, full))}
        {sending && (
          <div className="space-y-2 border-t border-border pt-3">
            <p {...contentLabel(sending.question)} className="break-words text-sm font-semibold">
              <ContentText text={sending.question ?? ''} />
            </p>
            {pendingAnswer(sending)}
          </div>
        )}
        {!sending &&
          (turns.length >= MAX_FOLLOW_UPS ? (
            <p className="text-xs text-muted-foreground">{t('This card is full. Select text to branch.')}</p>
          ) : (
            <StudyComposer
              label={t('Follow up')}
              placeholder={t('Follow up…')}
              disabled={!context || tree.deleting || tree.loading}
              draft={draft}
              onDraft={setDraft}
              onSend={(question) => {
                onFocus()
                tree.follow(node, question)
              }}
            />
          ))}
      </>
    )
  }

  return <CardContent destination={destination}>{conversation()}</CardContent>
}

function PendingBody({
  branch,
  onRetry,
  onDismiss,
}: {
  branch: PendingBranch
  onRetry: () => void
  onDismiss: () => void
}): JSX.Element {
  const { t } = useTranslation()
  if (branch.error) {
    return (
      <div className="space-y-2">
        <p role="alert" className="text-sm text-destructive">
          {explainError(branch.error, t)}
        </p>
        <div className="flex gap-2">
          <button type="button" className={controlButton} onClick={onRetry}>
            <RefreshCw aria-hidden="true" />
            {t('Try again')}
          </button>
          <button type="button" className={controlButton} onClick={onDismiss}>
            {t('Dismiss')}
          </button>
        </div>
      </div>
    )
  }
  const draft: BranchDraft | null = branch.draft
  const steps: ReadonlyArray<ChatAgentStep> = branch.steps
  return (
    <div className="space-y-2">
      <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
        <Loader2 aria-hidden="true" className="size-4 animate-spin" />
        {draft?.drawing ? t('Drawing...') : t('Reading your lecture materials...')}
      </p>
      <button type="button" className={controlButton} onClick={onDismiss}>
        <Square aria-hidden="true" />
        {t('Stop')}
      </button>
      <AgentStepTrail steps={steps} live />
      {draft?.answer && (
        <div className="prose prose-sm text-sm">
          <MarkdownRenderer content={plainSourceMarkers(draft.answer)} baseImagePath="" />
        </div>
      )}
      {draft?.diagram && <DiagramView diagram={draft.diagram} />}
    </div>
  )
}
