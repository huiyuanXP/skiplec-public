import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { autoUpdate, computePosition, flip, offset, shift, size } from '@floating-ui/dom'
import { createPortal } from 'react-dom'
import { Pencil } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { ContentText } from '@/components/ContentText'
import { contentLabel } from '@/lib/contentLabel'
import { DeleteConfirmDialog } from '../../components/DeleteConfirmDialog'
import { PointEvidence } from '../../components/KnowledgePoint/PointEvidence'
import { PointStudy } from '../../components/KnowledgePoint/PointStudy'
import { usePointDetail } from '../../components/KnowledgePoint/usePointDetail'
import { KnowledgePointFormDialog } from '../../components/KnowledgePointFormDialog'
import { useTaskNotifications } from '../../components/NotificationSystem'
import { controlIconButton, controlPrimaryButton, controlQuietButton, focusRing } from '../../components/ui/controls'
import { OverflowMenu } from '../../components/ui/OverflowMenu'
import { Tooltip } from '../../components/ui/Tooltip'
import { explainError } from '../../lib/providerErrors'
import { accountSession } from '../../lib/accountSession'
import { apiService } from '../../services/api'
import { ApiError } from '../../services/api/client'
import type { KnowledgePoint, KnowledgeSuggestion, SuggestionDecisionResult } from '../../services/api/knowledgeApi'
import type { SlotRender } from '../../platform/slots'
import type { ActiveKnowledgeTerm } from './useKnowledgeHighlights'

interface KnowledgeTermPopoverProps {
  active: ActiveKnowledgeTerm
  pin: () => void
  cardHover: { onPointerOver: () => void; onPointerLeave: () => void }
  saveNote: () => Promise<boolean>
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

function DefinitionSource({ item }: { item: Pick<KnowledgePoint, 'definition_source' | 'source_url'> }) {
  const { t } = useTranslation()
  const { definition_source: source, source_url: url } = item
  if (!source || source === 'user') return null
  const attribution = 'Wikipedia · CC BY-SA 4.0'
  return (
    <p className="text-xs text-muted-foreground">
      {source === 'note' && t('Definition from your notes')}
      {source === 'note' && url && ' · '}
      {url ? (
        <Tooltip>
          <a href={url} target="_blank" rel="noopener noreferrer" className={`underline underline-offset-2 ${focusRing}`}>
            {source === 'note' ? t('Wikipedia article') : attribution}
          </a>
        </Tooltip>
      ) : source === 'wikipedia' && attribution}
    </p>
  )
}

function Definition({ item, edit }: { item: KnowledgePoint | KnowledgeSuggestion; edit?: () => void }) {
  const { t } = useTranslation()
  const text = item.definition
  const paragraph = useRef<HTMLParagraphElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [truncated, setTruncated] = useState(false)

  useLayoutEffect(() => {
    const node = paragraph.current
    if (!node || expanded) return
    const measure = () => setTruncated(node.scrollHeight > node.clientHeight)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [text, expanded])

  return (
    <div>
      {!!item.aliases?.length && (
        <p {...contentLabel(item.aliases.join(' · '))} className="mb-tight text-xs text-muted-foreground">
          {t('Also called {{names}}', { names: item.aliases.join(' · ') })}
        </p>
      )}
      <p ref={paragraph} {...contentLabel(text)} className={expanded ? undefined : 'line-clamp-2'}>
        {text ? <ContentText text={text} /> : t('No definition yet.')}
      </p>
      {((!text && edit) || (truncated && !expanded)) && (
        <Tooltip>
          <button type="button" className={`${controlQuietButton} -ml-2`} onClick={text ? () => setExpanded(true) : edit}>
            {text ? t('Show full definition') : t('Write a definition')}
          </button>
        </Tooltip>
      )}
      <DefinitionSource item={item} />
    </div>
  )
}

function SuggestionActions({ suggestion, onChanged, dismiss }: {
  suggestion: KnowledgeSuggestion
  onChanged: KnowledgeTermPopoverProps['onChanged']
  dismiss: () => void
}) {
  const { t } = useTranslation()
  const { notifySuccess, notifyError, notifyInfo } = useTaskNotifications()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const account = accountSession.getSnapshot()

  async function decide(decision: 'accept' | 'ignore' | 'restore') {
    if (account !== accountSession.getSnapshot()) return
    setBusy(true)
    setError(null)
    const undo = { label: t('Undo'), onClick: () => decide('restore') }
    try {
      const result = await apiService.decideKnowledgeSuggestion(suggestion.id, decision)
      if (account !== accountSession.getSnapshot()) return
      if (decision === 'ignore') {
        dismiss()
        notifySuccess(t('Ignored'), suggestion.term, true, undo)
      }
      onChanged(result)
    } catch (failure) {
      if (account !== accountSession.getSnapshot()) return
      if (failure instanceof ApiError && [404, 409].includes(failure.statusCode)) {
        if (decision !== 'restore') dismiss()
        notifyInfo(t('This suggestion was already handled elsewhere.'), suggestion.term)
        onChanged()
      } else if (decision === 'restore') {
        notifyError(t('Could not undo'), explainError(failure, t), false, undo)
      } else {
        setError(explainError(failure, t))
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-tight">
      {error && <p role="alert" className="text-destructive">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <Tooltip>
          <button type="button" className={controlPrimaryButton} disabled={busy} onClick={() => void decide('accept')}>
            {t('Add to knowledge points')}
          </button>
        </Tooltip>
        <Tooltip>
          <button type="button" className={controlQuietButton} disabled={busy} onClick={() => void decide('ignore')}>
            {t('Ignore')}
          </button>
        </Tooltip>
      </div>
    </div>
  )
}

function readingPosition() {
  const element = document.activeElement
  const selection = document.getSelection()
  const range = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : null
  const backward = range && selection?.anchorNode === range.endContainer && selection.anchorOffset === range.endOffset
  return {
    restore() {
      if (element instanceof HTMLElement) element.focus({ preventScroll: true })
      selection?.removeAllRanges()
      if (!range) return
      if (backward) selection?.setBaseAndExtent(range.endContainer, range.endOffset, range.startContainer, range.startOffset)
      else selection?.addRange(range)
    },
  }
}

export function KnowledgeTermPopover(props: KnowledgeTermPopoverProps) {
  // Alt+K replaces the card for each point while keeping the same return position.
  const [opener] = useState(readingPosition)
  return <TermCard key={props.active.pointId} {...props} restoreFocus={opener.restore} />
}

const headerClass = 'flex shrink-0 items-start gap-tight px-3 pt-3'
const titleClass = 'max-h-16 min-w-0 flex-1 overflow-y-auto overscroll-contain font-serif text-base'
const bodyClass = 'min-h-0 space-y-row overflow-y-auto overscroll-contain scroll-p-3 p-3'
type PointDialog = 'edit' | 'delete' | null

function TermCard(props: KnowledgeTermPopoverProps & { restoreFocus: () => void }) {
  const { active: { range, via, suggestion }, pin, cardHover, onClose, restoreFocus } = props
  const titleId = useId()
  const cardRef = useRef<HTMLDivElement>(null)
  const [dialog, setDialog] = useState<PointDialog>(null)
  const isSuggestion = !!suggestion
  const wasSuggestion = useRef(false)

  useLayoutEffect(() => {
    if (cardRef.current) return positionCard(cardRef.current, range, onClose)
  }, [range, onClose])

  useLayoutEffect(() => {
    if (via !== 'hover' || (wasSuggestion.current && !isSuggestion)) cardRef.current?.focus({ preventScroll: true })
    wasSuggestion.current = isSuggestion
  }, [via, isSuggestion])

  useEffect(() => {
    if (dialog) return
    const handleKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
      event.preventDefault()
      onClose()
      restoreFocus()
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
  }, [dialog, onClose, restoreFocus])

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
            <Definition item={suggestion} />
            <SuggestionActions
              suggestion={suggestion}
              onChanged={props.onChanged}
              dismiss={() => {
                if (!cardRef.current) return
                onClose()
                restoreFocus()
              }}
            />
          </div>
        </>
      ) : (
        <PointContent {...props} titleId={titleId} cardRef={cardRef} dialog={dialog} setDialog={setDialog} />
      )}
    </div>
  )
}

function PointContent({
  active: { pointId, term }, titleId, cardRef, dialog, setDialog,
  saveNote, onClose, onChanged, renderSlot,
  openPanel = () => undefined, isPanelVisible = () => false, setUrlNode = () => undefined,
  mobilePanel = null, taskId,
}: KnowledgeTermPopoverProps & {
  titleId: string
  cardRef: RefObject<HTMLDivElement>
  dialog: PointDialog
  setDialog: (dialog: PointDialog) => void
}) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const point = usePointDetail(pointId, { taskId, onChanged })
  const { detail, busy, loadError, reload } = point
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [masteryTarget, setMasteryTarget] = useState<0 | 100 | null>(null)
  const mastered = detail?.mastery === 100

  useEffect(() => {
    if (masteryTarget === null || busy) return
    if (detail?.mastery === masteryTarget) onClose()
    setMasteryTarget(null)
  }, [busy, detail, masteryTarget, onClose])

  async function openPoint() {
    setSaving(true)
    setSaveError(null)
    try {
      if (await saveNote()) {
        if (cardRef.current) navigate('/knowledge?point=' + encodeURIComponent(pointId))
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
                { id: 'open', label: t('Open in Knowledge points'), disabled: saving, onSelect: openPoint },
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
      <div className={bodyClass}>
        {loadError && (
          <div role="alert" className="text-destructive">
            {explainError(loadError, t)}
            <Tooltip>
              <button type="button" className={controlQuietButton} onClick={reload}>{t('Retry')}</button>
            </Tooltip>
          </div>
        )}
        {saveError && <p role="alert" className="text-destructive">{saveError}</p>}
        {!detail && !loadError && <p className="text-muted-foreground">{t('Loading...')}</p>}
        {detail && (
          <>
            <Definition key={detail.version} item={detail} edit={edit} />
            <PointStudy
              detail={detail}
              explanation={point.explanation}
              explaining={point.explaining}
              error={point.error}
              onExplain={point.explain}
              onRestore={point.restoreExplanation}
              renderSlot={renderSlot}
              host={{ close: onClose, openPanel, isPanelVisible, setUrlNode, mobilePanel, taskId }}
            />
            <PointEvidence detail={detail} />
          </>
        )}
      </div>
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
