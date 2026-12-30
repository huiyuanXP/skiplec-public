import { useState, type KeyboardEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { controlIconButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import type { VibeDiagram } from '../../services/api/vibeStudyApi'
import { DiagramView } from './DiagramView'
import { plainSourceMarkers } from './sourceMarkers'
import { drawingNarrates } from './stepVisibility'
import { contentLabel } from '@/lib/contentLabel'
import { ContentText } from '@/components/ContentText'

interface WhiteboardProps {
  diagram: VibeDiagram
  steps: Array<{ say: string; term?: string | null }>
  onExplore?: (term: string) => void
}

export function Whiteboard(props: WhiteboardProps): JSX.Element {
  return <PagedDrawing key={props.diagram.svg} {...props} />
}

function PagedDrawing({ diagram, steps, onExplore }: WhiteboardProps): JSX.Element {
  const { t } = useTranslation()
  const [current, setPage] = useState(1)
  const last = steps.length
  const page = Math.min(current, last)
  const explanation = plainSourceMarkers(steps[page - 1]?.say ?? '')

  const go = (next: number, source: EventTarget) => {
    const target = Math.min(Math.max(next, 1), last)
    // At the first and last pages a disabled arrow loses keyboard focus.
    if (source instanceof Element) {
      source
        .closest('dialog, [data-whiteboard]')
        ?.querySelector<HTMLButtonElement>(`[data-page="${target}"]`)
        ?.focus({ preventScroll: true })
    }
    setPage(target)
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'ArrowRight') go(page + 1, event.target)
    else if (event.key === 'ArrowLeft') go(page - 1, event.target)
    else return
    event.preventDefault()
  }

  return (
    <div className="space-y-2" data-whiteboard onKeyDown={onKeyDown}>
      <DiagramView
        diagram={diagram}
        page={page}
        currentTerm={steps[page - 1]?.term ?? undefined}
        currentExplanation={explanation}
        onExplore={onExplore}
      >
        {(onExplore || !drawingNarrates(diagram.svg)) && (
          <p
            {...contentLabel(explanation)}
            key={page}
            data-study-summary
            aria-live="polite"
            className="max-h-[20dvh] overflow-auto break-words px-0.5 text-sm leading-relaxed text-foreground/90"
          >
            <ContentText text={explanation} />
          </p>
        )}
        <div className="flex items-center justify-between gap-2">
          <Tooltip>
            <button
              type="button"
              className={controlIconButton}
              onClick={(event) => go(page - 1, event.currentTarget)}
              disabled={page <= 1}
              aria-label={t('Previous page')}
            >
              <ChevronLeft />
            </button>
          </Tooltip>
          <div className="flex min-w-0 flex-1 flex-col items-center">
            <div className="flex w-full flex-wrap items-center justify-center">
              {steps.map((_, index) => (
                <Tooltip key={index}>
                  <button
                    type="button"
                    data-page={index + 1}
                    className="group flex h-6 min-w-4 max-w-6 flex-1 items-center justify-center rounded-md hover:bg-foreground/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground/40"
                    aria-label={t('Go to page {{page}}', { page: index + 1 })}
                    aria-current={page === index + 1 ? 'step' : undefined}
                    onClick={() => setPage(index + 1)}
                  >
                    <span className="size-2 rounded-full bg-foreground/20 group-hover:bg-foreground/60 group-aria-[current=step]:bg-foreground" />
                  </button>
                </Tooltip>
              ))}
            </div>
            <span className="text-xs tabular-nums text-muted-foreground" aria-live="polite">
              {t('Page {{page}} of {{total}}', { page, total: last })}
            </span>
          </div>
          <Tooltip>
            <button
              type="button"
              className={controlIconButton}
              onClick={(event) => go(page + 1, event.currentTarget)}
              disabled={page >= last}
              aria-label={t('Next page')}
            >
              <ChevronRight />
            </button>
          </Tooltip>
        </div>
      </DiagramView>
    </div>
  )
}
