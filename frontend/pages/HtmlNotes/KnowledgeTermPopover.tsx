import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { autoUpdate, computePosition, flip, offset, shift, size } from '@floating-ui/dom'
import { createPortal } from 'react-dom'
import { Pencil } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { contentLabel } from '@/lib/contentLabel'
import { DeleteConfirmDialog } from '../../components/DeleteConfirmDialog'
import { PointDefinition } from '../../components/KnowledgePoint/PointDefinition'
import { LastMistake, PointEvidence, ReviewDue } from '../../components/KnowledgePoint/PointEvidence'
import { StudyActions, StudyExplanation, usePointStudy, type LoadedPointDetail } from '../../components/KnowledgePoint/PointStudy'
import { SuggestionActions } from '../../components/KnowledgePoint/SuggestionActions'
import { usePointDetail } from '../../components/KnowledgePoint/usePointDetail'
import { KnowledgePointFormDialog } from '../../components/KnowledgePointFormDialog'
import { controlIconButton, controlQuietButton } from '../../components/ui/controls'
import { OverflowMenu } from '../../components/ui/OverflowMenu'
import { Tooltip } from '../../components/ui/Tooltip'
import { explainError } from '../../lib/providerErrors'
import type { SuggestionDecisionResult } from '../../services/api/knowledgeApi'
import type { SlotRender, TermActionOwner } from '../../platform/slots'
import type { ActiveKnowledgeTerm } from './useKnowledgeHighlights'

interface KnowledgeTermPopoverProps {
  active: ActiveKnowledgeTerm
  pin: () => void
  cardHover: { onPointerOver: () => void; onPointerLeave: () => void }
  saveNote: () => Promise<boolean>
  editable: boolean
  onClose: () => void
  onChanged: (decision?: SuggestionDecisionResult) => void
  renderSlot?: SlotRender
  openPanel?: (panelId: string) => void
  isPanelVisible?: (panelId: string) => boolean
  setUrlNode?: (node: string | undefined, panelId?: string) => void
  mobilePanel?: string | null
  taskId: string
}

function positionCard(card: HTMLElement, range: Range, close: () => void) {
  // A live Range moves to the parent when its original text node disappears.
  const { startContainer, endContainer } = range
  const reference = {
    contextElement: startContainer.parentElement ?? undefined,
    getBoundingClientRect: () => range.getBoundingClientRect(),
  }
  const detached = () => !startContainer.isConnected || !endContainer.isConnected || range.collapsed
  if (detached()) return close()
  const observer = new MutationObserver(() => {
    if (detached()) close()
  })
  observer.observe(document.body, { childList: true, subtree: true })
  const padding = 12
  const maxHeight = 460
  const stop = autoUpdate(reference, card, () => {
    void computePosition(reference, card, {
      placement: 'bottom-start',
      strategy: 'fixed',
      middleware: [
        offset(8),
        // Reserve room for the expanded card so opening sections keeps it on the same side.
        flip(({ rects }) => ({
          padding: padding + maxHeight - rects.floating.height,
          crossAxis: false,
          flipAlignment: false,
        })),
        size({
          padding,
          apply({ availableHeight }) {
            card.style.maxHeight = `${Math.min(maxHeight, Math.max(200, availableHeight))}px`
          },
        }),
        shift({ padding, crossAxis: true }),
      ],
    }).then(({ x, y }) => {
      card.style.left = `${Math.round(x)}px`
      card.style.top = `${Math.round(y)}px`
    })
  })
  return () => {
    observer.disconnect()
    stop()
  }
}

function readingPosition() {
  const element = document.activeElement
  const selection = document.getSelection()
  const initial = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : null
  // A backward selection keeps its direction when restored.
  const backward =
    initial !== null && selection?.anchorNode === initial.endContainer && selection.anchorOffset === initial.endOffset
  function apply(target: Range | null) {
    if (element instanceof HTMLElement) element.focus({ preventScroll: true })
    selection?.removeAllRanges()
    if (!target) return
    if (backward) selection?.setBaseAndExtent(target.endContainer, target.endOffset, target.startContainer, target.startOffset)
    else selection?.addRange(target)
  }
  return {
    restore(anchor: Range, editable: boolean) {
      // Editing returns the caret to where it was; reading continues from the term just shown.
      if (editable || (initial && !initial.collapsed)) {
        apply(initial)
        return
      }
      if (element instanceof HTMLElement) element.focus({ preventScroll: true })
      selection?.removeAllRanges()
      const doc = anchor.endContainer.ownerDocument ?? document
      const caret = doc.createRange()
      caret.setStart(anchor.endContainer, anchor.endOffset)
      caret.collapse(true)
      selection?.addRange(caret)
    },
  }
}

export function KnowledgeTermPopover(props: KnowledgeTermPopoverProps) {
  // Alt+K replaces the card for each point while keeping the same return position.
  const [opener] = useState(readingPosition)
  const restoreFocus = useCallback(
    (range: Range) => opener.restore(range, props.editable),
    [opener, props.editable],
  )
  return <TermCard key={props.active.pointId} {...props} restoreFocus={restoreFocus} />
}

const headerClass = 'flex shrink-0 items-start gap-tight px-3 pt-3'
const titleClass = 'max-h-16 min-w-0 flex-1 overflow-y-auto overscroll-contain font-serif text-base'
const bodyClass = 'min-h-0 space-y-row overflow-y-auto overscroll-contain scroll-p-3 p-3'
const footerClass = 'shrink-0 border-t border-border px-3 py-2'
/** Rapid Alt+K steps through terms; waiting keeps passing terms from being paid for. */
const AUTO_EXPLAIN_KEYBOARD_DELAY_MS = 600
type PointDialog = 'edit' | 'delete' | null

function TermCard(props: KnowledgeTermPopoverProps & { restoreFocus: (range: Range) => void }) {
  const { active: { range, via, suggestion }, pin, cardHover, onClose, restoreFocus } = props
  const titleId = useId()
  const cardRef = useRef<HTMLDivElement>(null)
  const [dialog, setDialog] = useState<PointDialog>(null)
  const isSuggestion = !!suggestion
  // A card opened from a suggestion belongs to a term the reader has not kept yet.
  const [openedAsSuggestion] = useState(() => !!suggestion)

  useLayoutEffect(() => {
    if (cardRef.current) return positionCard(cardRef.current, range, onClose)
  }, [range, onClose])

  useLayoutEffect(() => {
    if (via !== 'hover' || (openedAsSuggestion && !isSuggestion)) cardRef.current?.focus({ preventScroll: true })
  }, [via, isSuggestion, openedAsSuggestion])

  useEffect(() => {
    if (dialog) return
    const handleKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
      event.preventDefault()
      onClose()
      restoreFocus(range)
    }
    const handlePointerDown = (event: PointerEvent) => {
      if (!cardRef.current?.contains(event.target as Node)) onClose()
    }
    document.addEventListener('keydown', handleKey)
    document.addEventListener('pointerdown', handlePointerDown)
    return () => {
      document.removeEventListener('keydown', handleKey)
      document.removeEventListener('pointerdown', handlePointerDown)
    }
  }, [dialog, onClose, restoreFocus, range])

  return (
    <div
      ref={cardRef}
      role="dialog"
      tabIndex={-1}
      aria-labelledby={titleId}
      {...cardHover}
      onPointerDownCapture={pin}
      onFocus={pin}
      className="fixed z-50 flex w-[360px] max-w-[calc(100vw-24px)] flex-col rounded-lg bg-popover text-sm text-popover-foreground shadow-lg ring-1 ring-border [overflow-wrap:anywhere]"
    >
      {suggestion ? (
        <>
          <div className={headerClass}>
            <p id={titleId} {...contentLabel(suggestion.term)} className={titleClass}>{suggestion.term}</p>
          </div>
          <div className={bodyClass}>
            <PointDefinition item={suggestion} />
            <SuggestionActions
              suggestion={suggestion}
              onChanged={props.onChanged}
              dismiss={() => {
                if (!cardRef.current) return
                onClose()
                restoreFocus(range)
              }}
            />
          </div>
        </>
      ) : (
        <PointContent
          {...props}
          openedAsSuggestion={openedAsSuggestion}
          titleId={titleId}
          cardRef={cardRef}
          dialog={dialog}
          setDialog={setDialog}
        />
      )}
    </div>
  )
}

interface PointContentProps extends KnowledgeTermPopoverProps {
  openedAsSuggestion: boolean
  titleId: string
  cardRef: RefObject<HTMLDivElement>
  dialog: PointDialog
  setDialog: (dialog: PointDialog) => void
}

function PointContent({
  active: { pointId, term, via }, openedAsSuggestion, titleId, cardRef, dialog, setDialog,
  saveNote, onClose, onChanged, renderSlot,
  openPanel = () => undefined, isPanelVisible = () => false, setUrlNode = () => undefined,
  mobilePanel = null, taskId,
}: PointContentProps) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const point = usePointDetail(pointId, { taskId, onChanged })
  const { detail, busy, loadError, reload } = point
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [masteryTarget, setMasteryTarget] = useState<0 | 100 | null>(null)
  const mastered = detail?.mastery_level === 'mastered'

  useEffect(() => {
    if (masteryTarget === null || busy) return
    if (detail?.mastery === masteryTarget) onClose()
    setMasteryTarget(null)
  }, [busy, detail, masteryTarget, onClose])

  async function leaveTo(path: string) {
    setSaving(true)
    setSaveError(null)
    try {
      if (await saveNote()) {
        if (cardRef.current) navigate(path)
      } else {
        setSaveError(t('Could not save the open note. Save it, then try again.'))
      }
    } catch (failure) {
      setSaveError(explainError(failure, t))
    } finally {
      setSaving(false)
    }
  }

  const edit = () => setDialog('edit')
  const errors = (
    <>
      {loadError && (
        <div role="alert" className="text-destructive">
          {explainError(loadError, t)}
          <Tooltip>
            <button type="button" className={controlQuietButton} onClick={reload}>{t('Retry')}</button>
          </Tooltip>
        </div>
      )}
      {saveError && <p role="alert" className="text-destructive">{saveError}</p>}
    </>
  )
  return (
    <>
      <div className={headerClass}>
        <p id={titleId} {...contentLabel(detail?.term ?? term)} className={titleClass}>{detail?.term ?? term}</p>
        {detail && (
          <>
            <Tooltip>
              <button
                type="button"
                className={controlIconButton}
                aria-label={t('Edit knowledge point')}
                disabled={busy}
                onClick={edit}
              >
                <Pencil aria-hidden="true" />
              </button>
            </Tooltip>
            <OverflowMenu
              items={[
                {
                  id: 'open',
                  label: t('Open in Knowledge points'),
                  disabled: saving,
                  onSelect: () => void leaveTo('/knowledge?point=' + encodeURIComponent(pointId)),
                },
                {
                  id: 'mastery',
                  label: mastered ? t('Reset to not mastered') : t('Mark as mastered'),
                  disabled: busy,
                  onSelect: () => {
                    setMasteryTarget(mastered ? 0 : 100)
                    void point.setMastery(mastered ? 'reset' : 'mark_mastered')
                  },
                },
                { id: 'delete', label: t('Delete'), danger: true, disabled: busy, onSelect: () => setDialog('delete') },
              ]}
            />
          </>
        )}
      </div>
      {detail ? (
        <PointContentBody
          point={{ ...point, detail }}
          via={via}
          // Resetting mastery makes the point low just before the card closes.
          autoExplain={!openedAsSuggestion && via !== 'hover' && masteryTarget === null}
          errors={errors}
          edit={edit}
          onReview={() => void leaveTo('/review')}
          saving={saving}
          renderSlot={renderSlot}
          host={{ close: onClose, openPanel, isPanelVisible, setUrlNode, mobilePanel, taskId }}
        />
      ) : (
        <div className={bodyClass}>
          {errors}
          {!loadError && <p className="text-muted-foreground">{t('Loading...')}</p>}
        </div>
      )}
      {dialog === 'edit' && detail && createPortal(
        <KnowledgePointFormDialog
          point={detail}
          onChanged={() => {
            void reload()
            onChanged()
          }}
          onClose={() => setDialog(null)}
        />,
        document.body,
      )}
      {dialog === 'delete' && detail && createPortal(
        <DeleteConfirmDialog
          isOpen
          dialogTitle="Delete knowledge point"
          recovery="trash"
          noteTitle={detail.term}
          isDeleting={busy}
          onCancel={() => setDialog(null)}
          onConfirm={async () => {
            if (await point.remove()) onClose()
            else setDialog(null)
          }}
        />,
        document.body,
      )}
    </>
  )
}

type TermHost = Omit<TermActionOwner, 't' | 'pointId' | 'term' | 'explain'>

interface PointContentBodyProps {
  point: LoadedPointDetail
  via: ActiveKnowledgeTerm['via']
  autoExplain: boolean
  errors: ReactNode
  edit: () => void
  onReview: () => void
  saving: boolean
  renderSlot?: SlotRender
  host: TermHost
}

function PointContentBody({
  point, via, autoExplain, errors, edit, onReview, saving, renderSlot, host,
}: PointContentBodyProps) {
  const { detail } = point
  const study = usePointStudy({
    point,
    renderSlot,
    host,
    defaultOpen: detail.mastery_level === 'low',
  })
  const { explain, explainStatus, explanation, fresh } = point
  const explainRef = useRef(explain)
  explainRef.current = explain

  useEffect(() => {
    if (!autoExplain || !fresh) return
    if (detail.mastery_level !== 'low' || explanation || detail.explanation_unavailable) return
    if (explainStatus !== 'idle') return
    if (via === 'keyboard') {
      const timer = setTimeout(() => explainRef.current(null), AUTO_EXPLAIN_KEYBOARD_DELAY_MS)
      return () => clearTimeout(timer)
    }
    explainRef.current(null)
  }, [autoExplain, via, fresh, detail, explanation, explainStatus])

  const summary = study.open || (study.status === 'running' && !explanation)
    ? ''
    : explanation && !explanation.stale
      ? explanation.summary
      : undefined

  return (
    <>
      <div className={bodyClass}>
        {errors}
        <ReviewDue detail={detail} onReview={onReview} disabled={saving} />
        <PointDefinition
          key={detail.version}
          item={detail}
          full={detail.mastery_level === 'low'}
          summary={summary}
          taskId={host.taskId ?? undefined}
          edit={edit}
        />
        {detail.mastery_level === 'partial' && <LastMistake detail={detail} />}
        <StudyExplanation study={study} />
        <PointEvidence detail={detail} />
      </div>
      <div className={footerClass}>
        <StudyActions study={study} />
      </div>
    </>
  )
}
