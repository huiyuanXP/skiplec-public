import { ContentText } from '@/components/ContentText'
import { StudyConversation } from './StudyConversation'
import { DeleteConfirmDialog } from '../DeleteConfirmDialog'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { useMissingDefaults, type PurposeModelSelection } from '../../hooks/usePurposeModelSelection'
import { explainError } from '@/lib/providerErrors'
import { ArrowLeft, CornerUpLeft, Expand, GitBranch, RefreshCw, Trash2, X } from 'lucide-react'
import { controlBandButton, controlButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { cn } from '@/lib/utils'
import type { VibeRunContext } from '../../agents/vibeStudy/runVibeAgent'
import type { VibeBranchNode } from '../../services/api/vibeStudyApi'
import { QuestionTickRail } from '../QuestionTickRail'
import { StudyComposer } from './StudyComposer'
import { StudySelectionToolbar } from './StudySelectionToolbar'
import { walkTree } from './studyTree'
import { findCard, useStudyTree, type BranchAnchor, type PendingBranch, type StudyTarget } from './useStudyTree'
import { contentLabel } from '@/lib/contentLabel'

export interface StudyRequest extends BranchAnchor {
  id: string
  taskId: string
  /** The selection ran past the quote limit and `text` is its leading part. */
  truncated?: boolean
}

interface DeepDiveViewProps {
  target: StudyTarget
  context: VibeRunContext | null
  request?: StudyRequest | null
  activeId?: string
  studyRevision?: number
  readAttempt?: number
  deferCards?: boolean
  onNoteBranches?: (taskId: string, nodes: VibeBranchNode[]) => void
  onTrashed?: (id: string) => void
  onSelect: (id?: string) => void
  onRevealPassage?: (text: string, start?: number) => void
  testRequest?: number
  /** The chosen model identity, for retelling. */
  selection: Pick<PurposeModelSelection, 'model' | 'provider'>
  /** The Vibe Study model selector shown in the bottom row or the open draft. */
  modelSlot?: ReactNode
  /** The thinking effort selector that belongs with the model selector. */
  effortSlot?: ReactNode
  /** Why the selected model cannot serve Vibe Study; null when it can. */
  unavailableReason?: string | null
}

function branchCards(nodes: VibeBranchNode[], pending: PendingBranch[]) {
  const cards = [
    ...nodes.map((node) => ({ id: node.id, parent_id: node.parent_id, anchor: node.anchor_text, node, pending: null })),
    ...pending.flatMap((p) =>
      p.kind === 'branch' ? [{ id: p.id, parent_id: p.parentId, anchor: p.anchor.text, node: null, pending: p }] : [],
    ),
  ]
  return walkTree(cards).map(({ node, depth }) => ({ ...node, depth }))
}
type Card = ReturnType<typeof branchCards>[number]

export function DeepDiveView({
  target,
  context,
  request,
  activeId,
  onSelect,
  onRevealPassage,
  testRequest,
  onTrashed,
  studyRevision,
  readAttempt,
  onNoteBranches,
  deferCards,
  selection,
  modelSlot,
  effortSlot,
  unavailableReason,
}: DeepDiveViewProps) {
  const { t } = useTranslation()
  const missingDefaults = useMissingDefaults()
  const tree = useStudyTree(target, context, readAttempt)
  useEffect(() => {
    if (!tree.loading && !tree.unsaved && onNoteBranches) onNoteBranches(target.id, tree.nodes)
  }, [tree.loading, tree.unsaved, tree.nodes, target.id, onNoteBranches])
  const [dialogSlot, setDialogSlot] = useState<HTMLDivElement | null>(null)
  const [deletion, setDeletion] = useState<Card | null>(null)
  const lastRevision = useRef(studyRevision)
  useEffect(() => {
    if (lastRevision.current === studyRevision || tree.unsaved || tree.pending.length || tree.deleting) return
    lastRevision.current = studyRevision
    tree.reload()
  }, [studyRevision, tree])
  const [expandedId, setExpanded] = useState<string | null>(null)
  const [draft, setDraft] = useState<StudyRequest | null>(null)
  const [active, setActive] = useState<string>()
  const [showMap, setShowMap] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const dialog = useRef<HTMLDialogElement | null>(null)
  const consumed = useRef<string>()
  const consumedTest = useRef<number>()
  const cards = useMemo(() => branchCards(tree.nodes, tree.pending), [tree.nodes, tree.pending])
  const expanded = cards.find((c) => c.id === expandedId)
  const ticks = useMemo(
    () =>
      cards.flatMap((c) => [
        { id: c.id, text: c.node?.question || c.anchor },
        ...(c.node?.follow_ups ?? []).map((turn) => ({ id: c.id + '-' + turn.id, text: turn.question })),
      ]),
    [cards],
  )

  async function confirmDeletion() {
    if (!deletion) return
    const trashId = await tree.removeBranch(deletion.id)
    setDeletion(null)
    if (!trashId) return
    setActive(undefined)
    setExpanded(null)
    onSelect()
    onTrashed?.(trashId)
  }

  const focusCard = (id: string, full = false) => {
    setShowMap(false)
    setActive(id)
    setExpanded(full ? id : null)
    if (tree.nodes.some((n) => n.id === id)) onSelect(id)
  }

  const existingCard = (parentId: string | null, anchor: BranchAnchor) =>
    findCard(tree.nodes, tree.pending, parentId, anchor)

  function add(parentId: string | null, anchor: BranchAnchor, question?: string) {
    const id = (!question && existingCard(parentId, anchor)) || tree.branchFrom(parentId, anchor, question)
    if (id) focusCard(id, !!expandedId)
    return id
  }

  function openDraft(next: StudyRequest) {
    setShowMap(false)
    setExpanded(null)
    setDraft(next)
    scrollRef.current?.scrollTo?.({ top: 0 })
  }

  function openCard(id: string) {
    setDraft(null)
    focusCard(id)
    scrollTo(id)
  }

  useEffect(() => {
    if (tree.loading || tree.asked.length === 0) return
    const { cardId, refused } = tree.carryOut()
    if (cardId) openCard(cardId)
    if (!refused || draft) return
    tree.drop(refused)
    openDraft({ ...refused.anchor, id: refused.id, taskId: target.taskId })
  })

  useEffect(() => {
    if (!request || tree.loading || consumed.current === request.id || tree.error) return
    consumed.current = request.id
    const existing = existingCard(null, request)
    if (existing) openCard(existing)
    else openDraft(request)
  })

  useEffect(() => {
    if (!testRequest || consumedTest.current === testRequest || !tree.nodes[0]) return
    consumedTest.current = testRequest
    setShowMap(false)
    setActive(tree.nodes[0].id)
  }, [testRequest, tree.nodes])

  useEffect(() => {
    if (activeId && !tree.loading) {
      setActive(activeId)
      scrollTo(activeId)
    }
  }, [activeId, tree.loading])

  useEffect(() => {
    if (!active || expandedId) return
    scrollTo(active)
  }, [active, expandedId])

  // Only completed cards become reloadable links.
  const savedActive = tree.nodes.some((n) => n.id === active) && !tree.unsaved ? active : undefined
  const publish = useRef(onSelect)
  publish.current = onSelect
  useEffect(() => {
    if (savedActive) publish.current(savedActive)
  }, [savedActive])

  function scrollTo(id: string) {
    const el = Array.from(scrollRef.current?.querySelectorAll<HTMLElement>('[data-question-id]') ?? []).find(
      (e) => e.dataset.questionId === id,
    )
    el?.scrollIntoView?.({ block: 'start', behavior: 'smooth' })
  }

  function branchOnSelection(passage: BranchAnchor, body: HTMLElement) {
    const id = body.dataset.branchBody
    if (id) add(id, { ...passage, turnId: body.dataset.turn })
  }

  if (deferCards) return <></>
  const standaloneModelRow =
    modelSlot != null && !showMap && !draft && (target.kind === 'point' || tree.initialLoad) ? (
      <div data-vibe-model-row className="shrink-0 border-t border-border p-3">
        <div className="flex min-w-0 items-center gap-1 px-1.5">
          {modelSlot}
          {effortSlot}
        </div>
      </div>
    ) : null
  const waiting = tree.asked.map((request) => (
    <div key={request.id} className="space-y-2 rounded-xl bg-foreground/[0.05] p-3 text-sm">
      <p {...contentLabel(request.question ?? request.anchor.text)} className="break-words font-medium">
        <ContentText text={request.question ?? request.anchor.text} />
      </p>
      {tree.error && !tree.unsaved && !tree.loading && (
        <p role="status" className="text-muted-foreground">
          {t('Reload to send this question.')}
        </p>
      )}
      <button type="button" className={controlButton} onClick={() => tree.drop(request)}>
        {t('Dismiss')}
      </button>
    </div>
  ))
  if (tree.initialLoad)
    return (
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
          <p role="status" className="text-sm text-muted-foreground">
            {t('Loading...')}
          </p>
          {waiting}
        </div>
        {standaloneModelRow}
      </div>
    )

  const error = tree.error && (
    <div role="alert" className="space-y-2 rounded-xl bg-destructive/10 p-3 text-sm">
      <p className="break-words text-destructive">{explainError(tree.error, t)}</p>
      <div className="flex flex-wrap gap-1">
        {tree.unsaved && (
          <button type="button" className={controlButton} onClick={tree.retrySave}>
            {t('Retry save')}
          </button>
        )}
        <button type="button" className={controlButton} onClick={tree.reload}>
          <RefreshCw />
          {t('Reload')}
        </button>
      </div>
    </div>
  )

  const ancestors: Card[] = []
  for (let id = expanded?.parent_id; id; ) {
    const parent = cards.find((c) => c.id === id)
    if (!parent) break
    ancestors.unshift(parent)
    id = parent.parent_id
  }
  const children = expanded ? cards.filter((c) => c.parent_id === expanded.id) : []

  const selectionProps = { selector: '[data-branch-body]', onAsk: branchOnSelection }
  const canAdd = tree.canBranchFrom(null)
  return (
    <div ref={panelRef} className="relative flex min-h-0 flex-1 flex-col">
      {deletion && (
        <DeleteConfirmDialog
          isOpen
          noteTitle={deletion.anchor}
          titleMaxLength={100}
          dialogTitle="Delete branch"
          recovery="trash"
          description="Its replies and sub-branches are deleted with it."
          isDeleting={tree.deleting}
          onCancel={() => setDeletion(null)}
          onConfirm={() => void confirmDeletion()}
        />
      )}
      {cards.length > 0 && (
        <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-1.5">
          <span className="min-w-0 truncate text-xs text-muted-foreground">
            {t('Study branches ({{count}})', { count: cards.length })}
          </span>
          <button
            type="button"
            aria-pressed={showMap}
            onClick={() => {
              setShowMap(!showMap)
              scrollRef.current?.scrollTo?.({ top: 0 })
            }}
            className={cn(controlBandButton, 'h-7 w-auto gap-1 px-2 text-xs')}
          >
            <GitBranch aria-hidden="true" />
            {showMap ? t('Back to branches') : t('Branch map')}
          </button>
        </div>
      )}
      <div ref={scrollRef} className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3 pr-6">
        {error}
        {waiting}
        {tree.orphaned.map((request) => (
          <div key={request.id} className="space-y-2 rounded-xl bg-destructive/10 p-3 text-sm">
            <p
              {...contentLabel(request.kind === 'follow' ? request.question : request.anchor.text)}
              className="break-words font-medium"
            >
              <ContentText text={request.kind === 'follow' ? request.question : request.anchor.text} />
            </p>
            <p role="alert" className="text-destructive">
              {t('The card this request belongs to was deleted.')}
            </p>
            <button type="button" className={controlButton} onClick={() => tree.dismiss(request)}>
              {t('Dismiss')}
            </button>
          </div>
        ))}
        {draft && (
          <div hidden={showMap} className="space-y-3 rounded-xl bg-card p-3 ring-2 ring-foreground/60">
            <div className="flex items-start justify-between gap-2">
              <blockquote
                {...contentLabel(draft.text)}
                className="line-clamp-4 border-l-2 border-foreground/30 pl-2 text-sm"
              >
                <ContentText text={draft.text} />
              </blockquote>
              <Tooltip>
                <button
                  type="button"
                  className={controlBandButton}
                  onClick={() => setDraft(null)}
                  aria-label={t('Cancel')}
                >
                  <X />
                </button>
              </Tooltip>
            </div>
            {draft.truncated && (
              <p role="status" className="text-xs text-muted-foreground">
                {t('Only the first 2000 characters are quoted')}
              </p>
            )}
            <StudyComposer
              key={draft.id}
              autoFocus
              label={t('Ask about the selection')}
              placeholder={t('What would you like to ask?')}
              disabled={!context || !canAdd}
              model={modelSlot}
              effort={effortSlot}
              onCancel={() => setDraft(null)}
              onSend={(q) => {
                if (add(null, draft, q)) setDraft(null)
              }}
            />
            <button
              type="button"
              className={controlButton}
              disabled={!context || !canAdd}
              onClick={() => {
                if (add(null, draft)) setDraft(null)
              }}
            >
              {t('Explain this passage')}
            </button>
            {!canAdd && !tree.error && (
              <p role="status" className="text-xs">
                {t('This note has reached its branch limit.')}
              </p>
            )}
          </div>
        )}
        {unavailableReason ? (
          <p role="status" className="text-xs text-destructive">
            {unavailableReason}
          </p>
        ) : (
          !context &&
          !missingDefaults && (
            <p className="text-xs text-muted-foreground">{t('Choose a model for Vibe Study first.')}</p>
          )
        )}
        {tree.rootTrashed && (
          <p role="status" className="p-4 text-sm text-muted-foreground">
            {t('Restore this branch from Trash to continue.')}
          </p>
        )}
        {cards.length === 0 && !draft && waiting.length === 0 && !tree.error && !tree.rootTrashed && (
          <div className="space-y-3 px-4 py-6 text-center text-sm text-muted-foreground">
            <GitBranch className="mx-auto size-5" aria-hidden="true" />
            {target.kind === 'point' && target.title ? (
              <button
                type="button"
                className={controlButton}
                disabled={!context || tree.loading}
                onClick={tree.startPoint}
              >
                {t('Study this concept')}
              </button>
            ) : (
              <p>{t('Select a passage in the note, click a diagram concept or ask a question here.')}</p>
            )}
          </div>
        )}
        {cards.length > 0 && (
          <nav
            aria-label={t('Branches')}
            className={cn(
              'rounded-xl bg-foreground/[0.04] p-2',
              !showMap && 'max-h-32 overflow-y-auto',
              !showMap && cards.length < 2 && 'hidden',
            )}
          >
            {cards.map((c) => (
              <div
                key={c.id}
                className={cn(c.depth > 1 && 'border-l border-border pl-2')}
                style={{ marginLeft: Math.min(6, c.depth - 1) * 10 }}
              >
                <button
                  {...contentLabel(c.anchor)}
                  type="button"
                  className={cn(
                    'font-sans block w-full rounded-lg px-2 py-1.5 text-left text-[13px] transition-colors hover:bg-foreground/10',
                    !showMap && 'truncate',
                    active === c.id && 'bg-foreground/[0.09] font-medium',
                    showMap && 'my-2 space-y-1 bg-card p-3 ring-1 ring-border',
                  )}
                  aria-current={active === c.id ? 'location' : undefined}
                  onClick={() => focusCard(c.id, showMap)}
                >
                  {showMap ? <ContentText text={c.anchor} /> : c.anchor}
                  {showMap &&
                    [c.node?.question, ...(c.node?.follow_ups ?? []).map((turn) => turn.question)].map(
                      (q, i) =>
                        q &&
                        q !== c.anchor && (
                          <span {...contentLabel(q)} key={i} className="block truncate text-xs text-muted-foreground">
                            <ContentText text={q} />
                          </span>
                        ),
                    )}
                </button>
              </div>
            ))}
          </nav>
        )}
        {cards.map((c) => (
          <article
            hidden={showMap}
            key={c.id}
            data-question-id={c.id}
            aria-label={c.anchor}
            style={{ marginLeft: Math.min(c.depth - 1, 4) * 7 }}
            className={cn(
              'scroll-mt-3 space-y-2 rounded-xl bg-card p-3 ring-1 ring-inset ring-border',
              c.id === active && 'ring-foreground/40',
              c.node && 'cursor-pointer',
            )}
            onClick={(e) => {
              if (
                !c.node ||
                (e.target as HTMLElement).closest('button,textarea,input,a,select,dialog,details,.vibe-diagram') ||
                !window.getSelection()?.isCollapsed
              )
                return
              focusCard(c.id, true)
            }}
          >
            <div className="flex items-start gap-2">
              <h3
                {...contentLabel(c.anchor)}
                className={cn(
                  'min-w-0 flex-1 break-words text-sm font-medium',
                  c.parent_id || c.node?.anchor_source === 'note'
                    ? 'line-clamp-4 border-l-2 border-foreground/25 pl-2 text-muted-foreground'
                    : 'font-serif text-base',
                )}
              >
                <ContentText text={c.anchor} />
              </h3>
              {c.node && (
                <Tooltip>
                  <button
                    type="button"
                    className={controlBandButton}
                    aria-label={t('Delete branch')}
                    disabled={tree.loading || tree.deleting || tree.unsaved || tree.pending.length > 0}
                    onClick={() => setDeletion(c)}
                  >
                    <Trash2 aria-hidden="true" />
                  </button>
                </Tooltip>
              )}
              {c.node && (
                <Tooltip>
                  <button
                    type="button"
                    className={controlBandButton}
                    aria-label={t('Expand branch')}
                    onClick={() => focusCard(c.id, true)}
                  >
                    <Expand aria-hidden="true" />
                  </button>
                </Tooltip>
              )}
            </div>
            {c.node?.anchor_source === 'note' && onRevealPassage && (
              <button
                type="button"
                className={cn(controlBandButton, 'h-6 w-auto gap-1 text-xs')}
                onClick={() => onRevealPassage(c.anchor, c.node?.anchor_start ?? undefined)}
              >
                <CornerUpLeft />
                {t('Back to passage')}
              </button>
            )}
            <StudyConversation
              destination={expandedId === c.id ? dialogSlot : null}
              node={c.node}
              pending={c.pending}
              target={target}
              context={context}
              selection={selection}
              tree={tree}
              onExpand={setExpanded}
              onBranch={add}
              onFocus={() => focusCard(c.id, expandedId === c.id)}
              testRequest={c.parent_id === null ? testRequest : undefined}
            />
          </article>
        ))}
        {!showMap && cards.length === 1 && cards[0].node && (
          <p className="text-xs text-muted-foreground">{t('Select any passage in a card to branch into it.')}</p>
        )}
      </div>
      {!showMap && (
        <>
          <QuestionTickRail className="top-14" questions={ticks} scrollRef={scrollRef} scopeRef={panelRef} />
          <StudySelectionToolbar root={scrollRef} {...selectionProps} />
        </>
      )}
      {target.kind === 'note' && (
        <div hidden={showMap || !!draft} className="shrink-0 border-t border-border p-3">
          <StudyComposer
            label={t('Ask about this note')}
            placeholder={t('New question about this note…')}
            disabled={!context || !canAdd}
            model={modelSlot}
            effort={effortSlot}
            onSend={(question) => add(null, { text: question, source: 'question' }, question)}
          />
        </div>
      )}
      {standaloneModelRow}
      {expanded && (
        <dialog
          ref={(el) => {
            dialog.current = el
            if (el && !el.open) el.showModal()
          }}
          aria-label={expanded.anchor}
          className="m-auto h-dvh max-h-none w-screen max-w-none overflow-hidden bg-background text-foreground"
          onKeyDown={(event) => {
            if (event.key === 'Escape' && !event.defaultPrevented) {
              event.stopPropagation()
              event.preventDefault()
              focusCard(expanded.id)
            }
          }}
          onCancel={() => focusCard(expanded.id)}
        >
          <div className="flex h-full flex-col">
            <div className="flex shrink-0 items-center gap-3 border-b border-border bg-card px-4 py-2">
              <button type="button" className={controlButton} onClick={() => focusCard(expanded.id)}>
                <ArrowLeft aria-hidden="true" />
                {t('Back to branches')}
              </button>
              <span {...contentLabel(target.title)} className="min-w-0 truncate text-sm text-muted-foreground">
                {target.title}
              </span>
            </div>
            <div key={expanded.id} className="min-h-0 flex-1 overflow-y-auto">
              <article className="mx-auto max-w-3xl space-y-5 px-5 py-8 sm:px-10 sm:py-12">
                {error}
                {ancestors.length > 0 && (
                  <nav aria-label={t('Branch path')} className="space-y-1 border-l-2 border-border pl-3">
                    {ancestors.map((a) => (
                      <button
                        {...contentLabel(a.anchor)}
                        key={a.id}
                        type="button"
                        className="font-sans block max-w-full truncate text-sm text-muted-foreground hover:underline"
                        onClick={() => focusCard(a.id, true)}
                      >
                        {a.anchor}
                      </button>
                    ))}
                  </nav>
                )}
                <h2 {...contentLabel(expanded.anchor)} className="break-words font-serif text-2xl font-semibold">
                  <ContentText text={expanded.anchor} />
                </h2>
                {expanded.node?.anchor_source === 'note' && onRevealPassage && (
                  <button
                    type="button"
                    className={controlButton}
                    onClick={() => {
                      setExpanded(null)
                      onRevealPassage(expanded.anchor, expanded.node?.anchor_start ?? undefined)
                    }}
                  >
                    <CornerUpLeft />
                    {t('Back to passage')}
                  </button>
                )}
                <div ref={setDialogSlot} />
                {children.length > 0 && (
                  <nav aria-label={t('Branches')} className="space-y-2 border-t border-border pt-4">
                    {children.map((c) => (
                      <button
                        type="button"
                        key={c.id}
                        className="flex w-full items-center gap-2 rounded-lg bg-card px-3 py-2 text-left text-sm ring-1 ring-border hover:bg-foreground/[0.06]"
                        onClick={() => focusCard(c.id, true)}
                      >
                        <GitBranch aria-hidden="true" className="size-4 shrink-0" />
                        <span {...contentLabel(c.anchor)} className="truncate">
                          {c.anchor}
                        </span>
                      </button>
                    ))}
                  </nav>
                )}
              </article>
            </div>
          </div>
          <StudySelectionToolbar root={dialog} {...selectionProps} />
        </dialog>
      )}
    </div>
  )
}
