import { useEffect, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { X } from 'lucide-react'
import { controlButton, controlIconButton } from '../../components/ui/controls'
import { Tooltip } from '../../components/ui/Tooltip'
import { KnowledgePointFormDialog } from '../../components/KnowledgePointFormDialog'
import { ModelSetupLink } from '../../components/ModelSetupLink'
import { useNoteSuggestions } from '../../hooks/useNoteSuggestions'
import { explainError } from '../../lib/providerErrors'
import { cn } from '../../lib/utils'
import { KnowledgeTermPopover } from './KnowledgeTermPopover'
import { useKnowledgeHighlights } from './useKnowledgeHighlights'
import type { SlotRender } from '../../platform/slots'

interface KnowledgeLayerProps {
  /** The scroll container that holds the rendered note. */
  scrollerRef: RefObject<HTMLElement>
  /** The rendered note itself (view mode); the editor mounts its own `.tiptap` root. */
  rootRef?: RefObject<HTMLElement>
  taskId: string
  noteVersion?: number
  saveNote: () => Promise<boolean>
  editable: boolean
  /** Term popover action slot renderer and host navigation callbacks. */
  renderSlot?: SlotRender
  openPanel?: (panelId: string) => void
  isPanelVisible?: (panelId: string) => boolean
  setUrlNode?: (node: string | undefined, panelId?: string) => void
  mobilePanel?: string | null
  /** A text selection the user wants to turn into a knowledge point; the dialog opens prefilled with it. */
  addTerm?: string | null
  /** The add dialog was dismissed or finished. */
  onAddClose?: () => void
}

/** Knowledge-point highlights for a note body, the active term card, and the add-point dialog. */
export function KnowledgeLayer({
  scrollerRef,
  rootRef,
  taskId,
  noteVersion,
  saveNote,
  editable,
  renderSlot,
  openPanel,
  isPanelVisible,
  setUrlNode,
  mobilePanel,
  addTerm = null,
  onAddClose,
}: KnowledgeLayerProps): JSX.Element | null {
  const { t } = useTranslation()
  const { active, close, refresh, pin, cardHover, hasHighlights, openNext } = useKnowledgeHighlights(scrollerRef, {
    taskId, editable, rootRef,
  })
  const { refresh: refreshNote, failure } = useNoteSuggestions(taskId, noteVersion, refresh)
  const failureKey = failure === null ? null : `${taskId}\n${failure}`
  const [dismissedFailure, setDismissedFailure] = useState<string | null>(null)
  const visibleFailure = failureKey !== null && failureKey !== dismissedFailure ? failure : null
  useEffect(() => {
    setDismissedFailure(null)
  }, [failureKey])

  return (
    <>
      {visibleFailure !== null && (
        <div className="mx-auto max-w-4xl px-2 pb-2 pt-2 sm:px-8">
          <section
            aria-label={t('Knowledge suggestions')}
            className="flex items-start gap-row rounded-md bg-foreground/[0.06] px-row py-2 text-sm"
          >
            <p className="min-w-0 flex-1 text-foreground">
              {t('No new knowledge suggestions: {{reason}}', { reason: explainError(visibleFailure, t) })}
              <ModelSetupLink className="ml-1" />
            </p>
            <Tooltip>
              <button
                type="button"
                aria-label={t('Close')}
                className={cn(controlIconButton, 'size-7')}
                onClick={() => setDismissedFailure(failureKey)}
              >
                <X aria-hidden="true" />
              </button>
            </Tooltip>
          </section>
        </div>
      )}
      {hasHighlights && (
        <button
          type="button"
          aria-keyshortcuts="Alt+K"
          className={`sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 ${controlButton}`}
          onClick={openNext}
        >
          {t('Highlighted terms')} (Alt+K)
        </button>
      )}
      {active && createPortal(
        <KnowledgeTermPopover
          active={active}
          pin={pin}
          cardHover={cardHover}
          saveNote={saveNote}
          editable={editable}
          onClose={close}
          onChanged={refreshNote}
          renderSlot={renderSlot}
          openPanel={openPanel}
          isPanelVisible={isPanelVisible}
          setUrlNode={setUrlNode}
          mobilePanel={mobilePanel}
          taskId={taskId}
        />,
        document.body,
      )}
      {addTerm !== null && createPortal(
        <KnowledgePointFormDialog
          initialTerm={addTerm}
          sourceTaskId={taskId}
          onChanged={refreshNote}
          onClose={() => onAddClose?.()}
        />,
        document.body,
      )}
    </>
  )
}
