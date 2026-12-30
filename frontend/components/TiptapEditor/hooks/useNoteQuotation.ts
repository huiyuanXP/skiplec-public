import { useCallback, useEffect, useState } from 'react'
import { Editor } from '@tiptap/react'
import {
  ImageDescriptions,
  QuotedContext,
  noteSelectionHtml,
  noteSelectionMarkdown,
  noteSelectionRange,
  processSelectionWithImages,
} from '../../../utils/selectionUtils'

export interface UseNoteQuotationOptions {
  /** Tiptap editor instance */
  editor: Editor | null
  /** Image descriptions for enriching text output */
  imageDescriptions?: ImageDescriptions
  /** Whether quotation is enabled */
  enabled?: boolean
}

export interface UseNoteQuotationReturn {
  /** Current quoted context from text selection */
  quotedContext: QuotedContext | null
  /** Clear the current quoted context */
  clearQuotedContext: () => void
  /** Confirm the quoted context (no-op, keeps it in state for ChatInterface) */
  confirmQuotedContext: () => void
}

/**
 * useNoteQuotation - Hook for capturing text selection from TiptapEditor
 * and creating QuotedContext objects compatible with QuotedContextPopup.
 *
 * Listens for mouseup events on the editor's DOM and extracts the
 * selected HTML + plain text, enriching with image descriptions.
 */
export function useNoteQuotation(options: UseNoteQuotationOptions): UseNoteQuotationReturn {
  const { editor, imageDescriptions = { slides: null, frames: null }, enabled = true } = options
  const [quotedContext, setQuotedContext] = useState<QuotedContext | null>(null)

  useEffect(() => {
    if (!editor || !enabled) return

    const editorElement = editor.view.dom

    const handleMouseUp = () => {
      const range = noteSelectionRange(editorElement)
      if (!range) return
      // The selection's own text keeps block breaks and leaves out hints that are not selectable.
      const plainText = window.getSelection()?.toString().trim()
      if (!plainText) return

      const html = noteSelectionHtml(range)
      if (html) setQuotedContext(processSelectionWithImages(html, plainText, imageDescriptions))
    }

    const selectedMarkdown = () => {
      const range = noteSelectionRange(editorElement)
      return range ? noteSelectionMarkdown(range, imageDescriptions) : ''
    }

    const handleCopy = (event: ClipboardEvent) => {
      const markdown = selectedMarkdown()
      if (!markdown || !event.clipboardData) return
      event.clipboardData.setData('text/plain', markdown)
      event.preventDefault()
    }

    // ProseMirror writes its HTML slice and deletes the selection between these two listeners.
    let cutMarkdown = ''
    const captureCut = () => {
      cutMarkdown = selectedMarkdown()
    }
    const handleCut = (event: ClipboardEvent) => {
      if (event.defaultPrevented && cutMarkdown) event.clipboardData?.setData('text/plain', cutMarkdown)
      cutMarkdown = ''
    }

    editorElement.addEventListener('mouseup', handleMouseUp)
    editorElement.addEventListener('copy', handleCopy)
    editorElement.addEventListener('cut', captureCut, true)
    editorElement.addEventListener('cut', handleCut)
    return () => {
      editorElement.removeEventListener('mouseup', handleMouseUp)
      editorElement.removeEventListener('copy', handleCopy)
      editorElement.removeEventListener('cut', captureCut, true)
      editorElement.removeEventListener('cut', handleCut)
    }
  }, [editor, imageDescriptions, enabled])

  const clearQuotedContext = useCallback(() => {
    setQuotedContext(null)
  }, [])

  const confirmQuotedContext = useCallback(() => {
    // Context is confirmed - ChatInterface handles it
  }, [])

  return {
    quotedContext,
    clearQuotedContext,
    confirmQuotedContext,
  }
}
