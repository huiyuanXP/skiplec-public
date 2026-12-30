import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { controlButton } from '@/components/ui/controls'
import { QuizMarkdown } from './QuizMarkdown'
import { showSourceInNote } from './showSourceInNote'
import { contentLabel } from '@/lib/contentLabel'

interface SourceQuoteProps {
  sentence: string
  taskId: string
  chapterEnd: HTMLElement
  scrollerRef: RefObject<HTMLElement | null>
}

/** The sentence of the note a question rests on, with a jump to it. */
export function SourceQuote({ sentence, taskId, chapterEnd, scrollerRef }: SourceQuoteProps) {
  const { t } = useTranslation()
  const [missing, setMissing] = useState(false)
  const removeRef = useRef<(() => void) | null>(null)

  const clear = useCallback(() => {
    removeRef.current?.()
    removeRef.current = null
  }, [])
  useEffect(() => clear, [clear])

  const show = () => {
    clear()
    const scroller = scrollerRef.current
    if (!scroller) return
    const remove = showSourceInNote(chapterEnd, scroller, sentence)
    setMissing(!remove)
    if (!remove) return
    // The highlight lasts until the reader presses into the note or Escape.
    const dismiss = (event: Event) => {
      if (event instanceof KeyboardEvent && event.key !== 'Escape') return
      clear()
    }
    scroller.addEventListener('pointerdown', dismiss)
    document.addEventListener('keydown', dismiss)
    removeRef.current = () => {
      remove()
      scroller.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('keydown', dismiss)
    }
  }

  return (
    <div className="flex flex-col items-start gap-1.5">
      <blockquote {...contentLabel(sentence)} className="border-l-2 border-border pl-3 text-muted-foreground">
        <QuizMarkdown content={sentence} taskId={taskId} />
      </blockquote>
      <button type="button" className={controlButton} onClick={show}>
        {t('View in the note')}
      </button>
      <div role="status" className={missing ? 'text-xs text-muted-foreground' : 'sr-only'}>
        {missing ? t('This sentence is not in the current text') : ''}
      </div>
    </div>
  )
}
