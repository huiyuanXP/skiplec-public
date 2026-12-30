import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { autoUpdate, computePosition, flip, offset, shift } from '@floating-ui/dom'
import { type Editor } from '@tiptap/react'
import { Minus, Plus, Type } from 'lucide-react'
import { controlBandButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { EditorToolbar } from './EditorToolbar'

const NOTE_FONT_SIZE_STORAGE_KEY = 'skiplec.note.fontSize'
const DEFAULT_NOTE_FONT_SIZE = 15
const MIN_NOTE_FONT_SIZE = 12
const MAX_NOTE_FONT_SIZE = 22

function clampNoteFontSize(size: number): number {
  return Math.min(MAX_NOTE_FONT_SIZE, Math.max(MIN_NOTE_FONT_SIZE, Math.round(size)))
}

function loadNoteFontSize(): number {
  try {
    const raw = window.localStorage.getItem(NOTE_FONT_SIZE_STORAGE_KEY)
    const parsed = raw === null ? Number.NaN : Number(raw)
    return Number.isFinite(parsed) ? clampNoteFontSize(parsed) : DEFAULT_NOTE_FONT_SIZE
  } catch {
    return DEFAULT_NOTE_FONT_SIZE
  }
}

function saveNoteFontSize(size: number): void {
  try {
    window.localStorage.setItem(NOTE_FONT_SIZE_STORAGE_KEY, String(size))
  } catch {
    // The size still applies for this session when browser storage is unavailable.
  }
}

interface EditorFormattingToolbarProps {
  editor: Editor
}

/** Header trigger and cursor-positioned popover for manual formatting commands. */
export function EditorFormattingToolbar({ editor }: EditorFormattingToolbarProps): JSX.Element {
  const { t } = useTranslation()
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const opener = useRef<HTMLElement | null>(null)
  const [open, setOpen] = useState(false)
  const [fontSize, setFontSize] = useState(loadNoteFontSize)

  useLayoutEffect(() => {
    const dom = editor.view.dom
    const previous = dom.style.fontSize
    dom.style.fontSize = `${fontSize}px`
    return () => {
      dom.style.fontSize = previous
    }
  }, [editor, fontSize])

  const changeFontSize = (direction: -1 | 1) => {
    setFontSize((current) => {
      const next = clampNoteFontSize(current + direction)
      if (next !== current) saveNoteFontSize(next)
      return next
    })
  }

  useLayoutEffect(() => {
    const panel = menu.current
    if (!panel || !open) return
    const own = trigger.current
    const active = document.activeElement
    const inMenu = Boolean(own?.closest('[data-note-format-in-menu]'))
    const anchor =
      !inMenu
        ? own
        : active instanceof HTMLElement && active !== document.body && active !== document.documentElement
          ? active
          : own
    if (!anchor) return
    opener.current = anchor
    const position = () => {
      void computePosition(anchor, panel, {
        strategy: 'fixed',
        placement: 'bottom-end',
        middleware: [offset(8), flip({ padding: 6 }), shift({ padding: 6 })],
      }).then(({ x, y }) => {
        panel.style.left = `${x}px`
        panel.style.top = `${y}px`
      })
    }
    const stop = autoUpdate(anchor, panel, position)
    panel.querySelector('button')?.focus({ preventScroll: true })
    return () => stop()
  }, [open])

  useEffect(() => {
    if (!open) return
    const dismiss = (event: Event) => {
      const target = event.target as Node
      if (menu.current?.contains(target) || trigger.current?.contains(target)) return
      setOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setOpen(false)
      opener.current?.focus()
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('pointerdown', dismiss)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('pointerdown', dismiss)
    }
  }, [open])

  return (
    <>
      <Tooltip>
        <button
          ref={trigger}
          type="button"
          className={controlBandButton}
          aria-label={t('Formatting')}
          aria-expanded={open}
          data-note-format-trigger=""
          onClick={() => setOpen((visible) => !visible)}
        >
          <Type aria-hidden="true" />
        </button>
      </Tooltip>
      {open &&
        createPortal(
          <div
            ref={menu}
            className="bubble-menu-bar z-50 w-max max-w-[calc(100vw-1rem)] rounded-xl bg-popover p-1 shadow-lg ring-1 ring-border"
            style={{ position: 'fixed' }}
            onMouseDown={(event) => event.preventDefault()}
          >
            <div
              role="group"
              aria-label={t('Font size')}
              className="mb-1 flex items-center gap-1 border-b border-border px-1 pb-1"
            >
              <span className="px-1 text-xs text-muted-foreground" aria-live="polite">
                {t('Font size {{size}}px', { size: fontSize })}
              </span>
              <span className="flex-1" />
              <Tooltip>
                <button
                  type="button"
                  className={controlBandButton}
                  aria-label={t('Decrease font size')}
                  disabled={fontSize <= MIN_NOTE_FONT_SIZE}
                  onClick={() => changeFontSize(-1)}
                >
                  <Minus aria-hidden="true" />
                </button>
              </Tooltip>
              <Tooltip>
                <button
                  type="button"
                  className={controlBandButton}
                  aria-label={t('Increase font size')}
                  disabled={fontSize >= MAX_NOTE_FONT_SIZE}
                  onClick={() => changeFontSize(1)}
                >
                  <Plus aria-hidden="true" />
                </button>
              </Tooltip>
            </div>
            <EditorToolbar editor={editor} manual onDismiss={() => setOpen(false)} />
          </div>,
          document.body,
        )}
    </>
  )
}
