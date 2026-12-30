import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { NotebookPen, Pin, Trash2, X } from 'lucide-react'
import { controlButton, controlField, controlIconButton, controlPrimaryButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { cn } from '@/lib/utils'
import { contentLabel } from '@/lib/contentLabel'

interface PaperReaderSelectionNotePopoverProps {
  top: number
  left: number
  selectedText: string
  noteText: string
  onNoteTextChange: (text: string) => void
  onClose: () => void
  onSave: () => void
  onPin: () => void
  onDelete?: () => void
  /** Deletion removes the highlight painted for this selection as well. */
  deleteRemovesHighlight?: boolean
}

function noteRows(text: string): number {
  const rows = text.split('\n').reduce((total, line) => total + Math.max(1, Math.ceil(line.length / 72)), 0)
  return Math.min(Math.max(rows, 1), 3)
}

export function PaperReaderSelectionNotePopover({
  top,
  left,
  selectedText,
  noteText,
  onNoteTextChange,
  onClose,
  onSave,
  onPin,
  onDelete,
  deleteRemovesHighlight = false,
}: PaperReaderSelectionNotePopoverProps): JSX.Element {
  const { t } = useTranslation()
  const [position, setPosition] = useState({ top, left })
  const dragRef = useRef<{ offsetX: number; offsetY: number } | null>(null)

  useEffect(() => setPosition({ top, left }), [left, top])

  useEffect(() => {
    const moveTo = (clientX: number, clientY: number) => {
      const drag = dragRef.current
      if (!drag || !Number.isFinite(clientX) || !Number.isFinite(clientY)) return
      setPosition({
        left: Math.min(Math.max(clientX - drag.offsetX, 12), Math.max(window.innerWidth - 332, 12)),
        top: Math.min(Math.max(clientY - drag.offsetY, 12), Math.max(window.innerHeight - 120, 12)),
      })
    }
    const handlePointerMove = (event: PointerEvent) => moveTo(event.clientX, event.clientY)
    const handleMouseMove = (event: MouseEvent) => moveTo(event.clientX, event.clientY)
    const handlePointerUp = () => {
      dragRef.current = null
    }
    document.addEventListener('pointermove', handlePointerMove)
    document.addEventListener('pointerup', handlePointerUp)
    document.addEventListener('mousemove', handleMouseMove)
    document.addEventListener('mouseup', handlePointerUp)
    return () => {
      document.removeEventListener('pointermove', handlePointerMove)
      document.removeEventListener('pointerup', handlePointerUp)
      document.removeEventListener('mousemove', handleMouseMove)
      document.removeEventListener('mouseup', handlePointerUp)
    }
  }, [])

  return (
    <div
      data-testid="paper-reader-selection-note-popover"
      className="fixed z-[70] w-80 rounded-lg bg-popover p-3 text-popover-foreground shadow-lg ring-1 ring-border"
      style={position}
    >
      <div
        aria-label={t('Drag selection note')}
        className="mb-2 flex cursor-move touch-none items-start justify-between gap-2"
        onPointerDown={(event) => {
          if (!Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return
          dragRef.current = {
            offsetX: event.clientX - position.left,
            offsetY: event.clientY - position.top,
          }
          event.preventDefault()
        }}
        onMouseDown={(event) => {
          dragRef.current = {
            offsetX: event.clientX - position.left,
            offsetY: event.clientY - position.top,
          }
          event.preventDefault()
        }}
      >
        <div className="flex min-w-0 items-center gap-2 text-xs font-medium">
          <NotebookPen className="size-3.5 shrink-0 text-muted-foreground" />
          <span {...contentLabel(selectedText)} className="truncate">
            {selectedText}
          </span>
        </div>
        <Tooltip>
          <button
            type="button"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={onClose}
            aria-label={t('Close selection note')}
            className={cn(controlIconButton, '-mr-1 -mt-1 size-6')}
          >
            <X className="size-3.5" />
          </button>
        </Tooltip>
      </div>
      <textarea
        {...contentLabel(noteText)}
        name="selection-note"
        aria-label={t('Selection note')}
        value={noteText}
        onChange={(event) => onNoteTextChange(event.target.value)}
        rows={noteRows(noteText)}
        className={cn(controlField, 'resize-y py-1.5 text-xs')}
        autoFocus
      />
      <div className="mt-2 flex items-center gap-2">
        {onDelete && (
          <Tooltip>
            <button
              type="button"
              onClick={onDelete}
              aria-label={deleteRemovesHighlight ? t('Delete annotation and highlight') : t('Delete annotation')}
              className={cn(controlIconButton, 'hover:text-destructive')}
            >
              <Trash2 />
            </button>
          </Tooltip>
        )}
        <div className="ml-auto flex gap-2">
          <button type="button" onClick={onSave} disabled={!noteText.trim()} className={controlPrimaryButton}>
            {t('Save')}
          </button>
          <button type="button" onClick={onPin} disabled={!noteText.trim()} className={controlButton}>
            <Pin />
            {t('Pin')}
          </button>
        </div>
      </div>
    </div>
  )
}
