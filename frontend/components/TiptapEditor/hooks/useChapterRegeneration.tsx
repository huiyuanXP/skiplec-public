import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import type { Editor } from '@tiptap/core'
import type { Node as PMNode } from '@tiptap/pm/model'
import { closeHistory } from '@tiptap/pm/history'
import { X } from 'lucide-react'
import { ChapterCard } from '@/components/ChapterCard'
import { controlButton, controlPrimaryButton } from '@/components/ui/controls'
import { useInterfaceLanguage } from '@/lib/interfaceLanguage'
import { cn } from '@/lib/utils'
import { explainError } from '@/lib/providerErrors'
import type { NoteSaveSource } from './useAutoSave'
import type { ChapterStreamChapter } from '../../../types'
import type { ChapterRegenerateMessage, ChapterRegenerateRequest } from '../../../services/api/types'
import {
  addChapterPanel,
  chapterContentEquals,
  chapterPanelPosition,
  chapterSection,
  removeChapterPanel,
  replaceChapterSection,
  setChapterRegenerateHandler,
  type ChapterRegenerateRequest as HeadingRequest,
} from '../extensions/ChapterRegenerate'

/** Streams one chapter; resolves after the `done` message, rejects with the failure message. */
export type RegenerateChapter = (
  request: ChapterRegenerateRequest,
  onMessage: (msg: ChapterRegenerateMessage) => void,
  signal: AbortSignal,
) => Promise<void>

interface Session {
  id: string
  dom: HTMLElement
  chapter: ChapterStreamChapter
  running: boolean
  collapsed: boolean
  /** Generated section markdown waiting for the user to replace their edited chapter with it. */
  review?: string
  error?: string
}

export interface UseChapterRegenerationOptions {
  /** Unset hides the H2 buttons. */
  regenerate?: RegenerateChapter
  /** Converts the returned section markdown to sanitized editor HTML. */
  toEditorHtml: (markdown: string) => string
  /** Saves the editor; called before a request and after a replacement with the HTML from before it. */
  save: (source?: NoteSaveSource, beforeSnapshot?: string) => Promise<boolean>
  /**
   * Whether the editor holds content the server does not have yet or a save in flight; the same
   * state `savedMarkdown()` reports as null. The rewrite saves first so the server judges renamed
   * headings against the text on screen.
   */
  hasUnsavedChanges: () => boolean
}

let sessionSeq = 0

/** 1-based H2 index at `pos` and every top-level H2 title in `doc`, or null when `pos` is not a top-level H2. */
function chapterHeadingsAt(doc: PMNode, pos: number): { index: number; headings: string[] } | null {
  const node = doc.nodeAt(pos)
  if (node?.type.name !== 'heading' || node.attrs.level !== 2 || doc.resolve(pos).depth !== 0) return null
  const headings: string[] = []
  let index = 0
  doc.forEach((child, offset) => {
    if (child.type.name !== 'heading' || child.attrs.level !== 2) return
    headings.push(child.textContent.trim())
    if (offset <= pos) index = headings.length
  })
  return { index, headings }
}

/**
 * Per-chapter regeneration in the note editor: the H2 buttons of `ChapterRegenerate`, a live
 * `ChapterCard` under the heading while the chapter streams, then the section replaced in place
 * (the editor's autosave persists it). Unsaved edits are saved before the request, and the
 * chapter's headings are read again from the document once that save finishes. Returns the panels
 * as portals to render inside the editor.
 */
export function useChapterRegeneration(
  editor: Editor | null,
  { regenerate, toEditorHtml, save, hasUnsavedChanges }: UseChapterRegenerationOptions,
): ReactNode {
  const { t } = useTranslation()
  const interfaceLanguage = useInterfaceLanguage()
  const [sessions, setSessions] = useState<Session[]>([])
  const controllers = useRef(new Map<string, AbortController>())
  const toEditorHtmlRef = useRef(toEditorHtml)
  toEditorHtmlRef.current = toEditorHtml
  const saveRef = useRef(save)
  saveRef.current = save
  const hasUnsavedChangesRef = useRef(hasUnsavedChanges)
  hasUnsavedChangesRef.current = hasUnsavedChanges
  const tRef = useRef(t)
  tRef.current = t

  const update = useCallback((id: string, change: (session: Session) => Session) => {
    setSessions((prev) => prev.map((s) => (s.id === id ? change(s) : s)))
  }, [])

  const close = useCallback(
    (id: string) => {
      controllers.current.get(id)?.abort()
      controllers.current.delete(id)
      if (editor) removeChapterPanel(editor, id)
      setSessions((prev) => prev.filter((s) => s.id !== id))
    },
    [editor],
  )

  const fail = useCallback(
    (id: string, error: string) => {
      controllers.current.delete(id)
      update(id, (s) => ({ ...s, running: false, error }))
    },
    [update],
  )

  const applySection = useCallback(
    (id: string, at: number, markdown: string): boolean => {
      if (!editor || editor.isDestroyed) return false
      const beforeSnapshot = editor.getHTML()
      const { view } = editor
      // Close the preceding typing group so one undo restores the chapter before this replacement.
      view.dispatch(closeHistory(view.state.tr))
      if (!replaceChapterSection(editor, at, toEditorHtmlRef.current(markdown))) return false
      view.dispatch(closeHistory(view.state.tr))
      void saveRef.current('generate', beforeSnapshot)
      close(id)
      return true
    },
    [editor, close],
  )

  const applyReview = useCallback(
    (id: string, markdown: string) => {
      if (!editor || editor.isDestroyed) return
      const at = chapterPanelPosition(editor, id)
      if (at === null || !applySection(id, at, markdown)) {
        update(id, (s) => ({ ...s, error: tRef.current('The chapter heading was removed, so nothing was replaced.') }))
      }
    },
    [editor, applySection, update],
  )

  const start = useCallback(
    ({ pos, title, index, headings }: HeadingRequest) => {
      if (!editor || !regenerate) return
      sessionSeq += 1
      const id = `chapter-regenerate-${sessionSeq}`
      const dom = document.createElement('div')
      const controller = new AbortController()
      controllers.current.set(id, controller)
      const initialSection = chapterSection(editor.state.doc, pos)?.content ?? null
      const chapter: ChapterStreamChapter = {
        id: index,
        title,
        summary: '',
        maxChars: 0,
        text: '',
        chars: 0,
        status: 'generating',
        rewriteRounds: 0,
      }
      setSessions((prev) => [...prev, { id, dom, chapter, running: true, collapsed: false }])
      addChapterPanel(editor, id, pos, dom)

      const requestRewrite = (chapterIndex: number, chapterHeadings: string[]) => {
        let markdown: string | undefined
        const onMessage = (msg: ChapterRegenerateMessage) => {
          if (controller.signal.aborted) return
          if (msg.type === 'done') {
            const final = msg.markdown
            markdown = final
            if (final) {
              update(id, (s) => ({ ...s, chapter: { ...s.chapter, status: 'done', text: final } }))
            }
            return
          }
          update(id, (s) => {
            const c = s.chapter
            if (msg.type === 'start') return { ...s, chapter: { ...c, maxChars: msg.max_chars ?? c.maxChars } }
            if (msg.type === 'chapter_text') {
              const text = msg.text ?? ''
              return { ...s, chapter: { ...c, text, chars: msg.chars ?? text.length } }
            }
            if (msg.type === 'chapter_done') {
              const status = msg.status === 'fallback' ? 'fallback' : 'done'
              return { ...s, chapter: { ...c, status, chars: msg.chars ?? c.chars } }
            }
            return s
          })
        }

        regenerate({ chapterTitle: title, chapterIndex, headings: chapterHeadings }, onMessage, controller.signal)
          .then(() => {
            if (controller.signal.aborted || editor.isDestroyed) return
            if (!markdown) return fail(id, tRef.current('No chapter content was returned.'))
            const generated = markdown
            const at = chapterPanelPosition(editor, id)
            if (at === null) {
              update(id, (s) => ({ ...s, running: false, chapter: { ...s.chapter, status: 'done', text: generated } }))
              return fail(id, tRef.current('The chapter heading was removed, so nothing was replaced.'))
            }
            const current = chapterSection(editor.state.doc, at)
            if (!initialSection || !current || !chapterContentEquals(initialSection, current.content)) {
              update(id, (s) => ({
                ...s,
                running: false,
                collapsed: false,
                review: generated,
                chapter: { ...s.chapter, status: 'done', text: generated },
              }))
              return
            }
            if (!applySection(id, at, generated)) {
              fail(id, tRef.current('The chapter heading was removed, so nothing was replaced.'))
            }
          })
          .catch((error: unknown) => {
            if (controller.signal.aborted) return
            fail(id, error instanceof Error ? error.message : String(error))
          })
      }

      const requestAtCurrentHeading = () => {
        const at = chapterPanelPosition(editor, id)
        const current = at === null ? null : chapterHeadingsAt(editor.state.doc, at)
        if (!current) {
          fail(id, tRef.current('The chapter heading was removed, so nothing was replaced.'))
          return
        }
        requestRewrite(current.index, current.headings)
      }

      if (!hasUnsavedChangesRef.current()) {
        requestRewrite(index, headings)
        return
      }
      void saveRef.current('edit').then((saved) => {
        if (controller.signal.aborted || editor.isDestroyed) return
        if (!saved) {
          fail(id, tRef.current('Could not save the open note. Save it, then try again.'))
          return
        }
        requestAtCurrentHeading()
      })
    },
    [editor, regenerate, update, fail, applySection],
  )

  const label = t('Regenerate chapter')
  useEffect(() => {
    if (!editor) return
    setChapterRegenerateHandler(editor, regenerate ? start : null, label)
    return () => {
      if (!editor.isDestroyed) setChapterRegenerateHandler(editor, null, label)
    }
  }, [editor, regenerate, start, label])

  // Leaving the note stops its running chapters.
  useEffect(() => {
    const running = controllers.current
    return () => running.forEach((controller) => controller.abort())
  }, [])

  return sessions.map((session) =>
    createPortal(
      <div {...interfaceLanguage} className="not-prose my-3 space-y-2 font-sans text-sm">
        <ChapterCard
          chapter={session.chapter}
          active={session.running}
          collapsed={session.collapsed}
          onToggle={() => update(session.id, (s) => ({ ...s, collapsed: !s.collapsed }))}
          actions={
            session.running && (
              <button
                type="button"
                onClick={() => close(session.id)}
                className={cn(controlButton, 'h-7 shrink-0 px-2 text-xs')}
              >
                <X aria-hidden="true" />
                {t('Cancel')}
              </button>
            )
          }
        />
        {session.review && (
          <div className="flex flex-wrap items-center gap-2 rounded-[var(--radius)] border border-border bg-card px-3 py-2 text-xs">
            <span className="min-w-0 flex-1">
              {t(
                'You edited this chapter while it was being rewritten, so your text stays. Review the new version above, then replace your text or dismiss it.',
              )}
            </span>
            <button
              type="button"
              onClick={() => applyReview(session.id, session.review!)}
              className={cn(controlPrimaryButton, 'h-7 shrink-0 px-2 text-xs')}
            >
              {t('Replace my text')}
            </button>
            <button
              type="button"
              onClick={() => close(session.id)}
              className={cn(controlButton, 'h-7 shrink-0 px-2 text-xs')}
            >
              {t('Dismiss')}
            </button>
          </div>
        )}
        {session.error && (
          <div
            role="alert"
            className="flex items-center gap-2 rounded-[var(--radius)] border border-destructive/30 bg-card px-3 py-2 text-xs text-destructive"
          >
            <span className="min-w-0 flex-1">{explainError(session.error, t)}</span>
            <button
              type="button"
              onClick={() => close(session.id)}
              className={cn(controlButton, 'h-7 shrink-0 px-2 text-xs')}
            >
              {t('Dismiss')}
            </button>
          </div>
        )}
      </div>,
      session.dom,
      session.id,
    ),
  )
}
