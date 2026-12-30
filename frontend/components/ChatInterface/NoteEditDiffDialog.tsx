import { useEffect, useMemo, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { diffNoteTextDetailed, diffWords } from '../../utils/textDiff'
import { citationsToLabels } from './noteWriteback'

interface NoteEditDiffDialogProps {
  /** Markdown of the paragraph as it is in the note. */
  original: string
  /** Markdown Chat suggests in its place. */
  suggestion: string
  /** True while the accepted edit is being applied and saved. */
  busy: boolean
  /** Why the last accept did not apply, shown above the buttons. */
  message: string | null
  /** False once the paragraph is known to differ from `original`; the dialog then only closes. */
  acceptable?: boolean
  /** `note` diffs whole notes line by line; `paragraph` keeps word-level diff for one paragraph. */
  variant?: 'paragraph' | 'note'
  title?: string
  description?: string
  acceptLabel?: string
  rejectLabel?: string
  busyLabel?: string
  onAccept: () => void
  onReject: () => void
}

/** Review of a suggested paragraph edit: accepting writes it to the note, rejecting changes nothing. */
export function NoteEditDiffDialog({
  original,
  suggestion,
  busy,
  message,
  acceptable = true,
  variant = 'paragraph',
  title,
  description,
  acceptLabel,
  rejectLabel,
  busyLabel,
  onAccept,
  onReject,
}: NoteEditDiffDialogProps): JSX.Element {
  const { t } = useTranslation()
  const panel = useRef<HTMLDivElement>(null)
  const { runs, wholeNote } = useMemo(
    () => {
      const before = citationsToLabels(original)
      const after = citationsToLabels(suggestion)
      return variant === 'note'
        ? diffNoteTextDetailed(before, after)
        : { runs: diffWords(before, after), wholeNote: false }
    },
    [original, suggestion, variant],
  )

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    panel.current?.focus()
    return () => previous?.focus?.()
  }, [])

  useEffect(() => {
    if (busy) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onReject()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [busy, onReject])

  // Portaled to the body so the mobile drawer's transform does not become the dialog's containing block.
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div role="presentation" data-testid="note-edit-backdrop" className="absolute inset-0 bg-black/50" onClick={busy ? undefined : onReject} />
      <Card
        ref={panel}
        variant="outline"
        role="dialog"
        aria-modal="true"
        aria-labelledby="note-edit-title"
        tabIndex={-1}
        className="relative mx-4 flex max-h-[85vh] w-full max-w-2xl flex-col p-6 shadow-lg focus:outline-none"
        onKeyDown={(event) => {
          if (event.key !== 'Tab') return
          const controls = Array.from(panel.current?.querySelectorAll<HTMLElement>('button:not(:disabled)') || [])
          const first = controls[0]
          const last = controls[controls.length - 1]
          if (!first) {
            event.preventDefault()
            panel.current?.focus()
            return
          }
          if (event.shiftKey && (document.activeElement === first || document.activeElement === panel.current)) {
            event.preventDefault()
            last.focus()
          } else if (!event.shiftKey && (document.activeElement === last || document.activeElement === panel.current)) {
            event.preventDefault()
            first.focus()
          }
        }}
      >
        <h3 id="note-edit-title" className="font-serif text-lg font-medium text-foreground">
          {title ?? t('Review suggested edit')}
        </h3>
        <p className="mt-2 text-sm text-muted-foreground">
          {description ??
            t('Accepting replaces this paragraph in your note and saves it. Rejecting leaves the note unchanged.')}
        </p>
        {wholeNote && (
          <p role="status" className="mt-3 text-sm text-muted-foreground">
            {t('The diff is too large; showing the whole note as removed and added.')}
          </p>
        )}
        <div className="mt-4 min-h-0 overflow-y-auto whitespace-pre-wrap rounded-lg bg-foreground/[0.04] p-3 text-sm leading-6 text-foreground ring-1 ring-inset ring-border">
          {/* A run is a fragment of a sentence, so all of them share the glyph forms of the interface language. */}
          {runs.map((run, index) =>
            run.kind === 'remove' ? (
              <del key={index} className="bg-destructive/15 text-destructive">
                {run.text}
              </del>
            ) : run.kind === 'add' ? (
              <ins key={index} className="bg-accent text-accent-foreground no-underline">
                {run.text}
              </ins>
            ) : (
              <span key={index}>{run.text}</span>
            ),
          )}
        </div>
        {message && (
          <p role="alert" className="mt-3 text-sm text-destructive">
            {message}
          </p>
        )}
        <div className="mt-6 flex justify-end gap-3">
          <Button variant="outline" onClick={onReject} disabled={busy}>
            {rejectLabel ?? (acceptable ? t('Reject') : t('Close'))}
          </Button>
          <Button onClick={onAccept} disabled={busy || !acceptable}>
            {busy && busyLabel ? busyLabel : (acceptLabel ?? t('Accept'))}
          </Button>
        </div>
      </Card>
    </div>,
    document.body,
  )
}
