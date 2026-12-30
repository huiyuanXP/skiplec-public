import { closeHistory } from '@tiptap/pm/history'
import { forwardRef, useImperativeHandle, useCallback, useEffect, useRef, useState } from 'react'
import { useEditor, EditorContent, JSONContent, type Editor } from '@tiptap/react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { Check, CircleAlert, Loader2, RefreshCw, Save } from 'lucide-react'
import DOMPurify from 'dompurify'
import { controlBandButton, controlButton, controlPrimaryButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { useInterfaceLanguage } from '@/lib/interfaceLanguage'
import { cn } from '@/lib/utils'
import 'katex/dist/katex.min.css'
import { getDefaultExtensions } from './extensions'
import { EditorLanguage } from './extensions/EditorLanguage'
import { createVideoCitationVisibility, type VideoCitationVisibility } from './extensions/videoCitationVisibility'
import { useAutoSave, SaveStatus, ConflictInfo, type NoteSaveSource } from './hooks/useAutoSave'
import { useMineruEditorLinking } from './hooks/useMineruEditorLinking'
import type { MineruEditorOptions } from './extensions/MineruBlocks'
import { useNoteQuotation } from './hooks/useNoteQuotation'
import { useNoteEdits, type NoteEdits } from './hooks/useNoteEdits'
import { useChapterRegeneration, type RegenerateChapter } from './hooks/useChapterRegeneration'
import { markdownToEditorHtml } from '../../utils/markdownConverter'
import { EditorFormattingToolbar } from './EditorFormattingToolbar'
import { EditorHeadingRail, createHeadingStore, findScrollParent, type ChapterProgress } from './HeadingRail'
import type { ImageDescriptions, QuotedContext } from '../../utils/selectionUtils'
import type { ImagePreviewSource } from '../ImagePreviewDialog'

export interface TiptapEditorProps extends MineruEditorOptions {
  /** Initial content to display */
  content?: string | JSONContent
  /** Content type of the initial content */
  contentType?: 'html' | 'json' | 'markdown'
  /** Whether the editor is editable */
  editable?: boolean
  /** Callback when content changes */
  onChange?: (content: { html: string; json: JSONContent }) => void
  /** Additional CSS class names */
  className?: string
  /** CSS class names for the content column */
  contentClassName?: string
  /** Placeholder text when empty */
  placeholder?: string
  /** Auto focus on mount */
  autoFocus?: boolean
  /** Accessibility label */
  ariaLabel?: string
  /** Task ID for auto-save functionality */
  taskId?: string
  /** Enable auto-save (default: true when taskId is provided) */
  autoSaveEnabled?: boolean
  /** Initial version for optimistic locking */
  initialVersion?: number
  /** Debounce time for auto-save in ms (default: 2000) */
  autoSaveDebounceMs?: number
  /** Callback when save completes */
  onSaveComplete?: (version: number, markdown: string) => void
  /** Callback when conflict detected */
  onConflict?: (info: ConflictInfo) => void
  /** Show save status indicator (default: true) */
  showSaveStatus?: boolean
  /** Enable lazy loading for images (default: false) */
  lazyImages?: boolean
  /** Base URL for images - stripped during save to restore relative paths */
  imageBaseUrl?: string
  /** The Markdown the loaded document was made from. */
  initialMarkdown?: string
  /** Callback when user selects text in the editor (for quotation feature) */
  onTextSelect?: (context: QuotedContext) => void
  /** Image descriptions for enriching quoted text with image alt descriptions */
  imageDescriptions?: ImageDescriptions
  /** Host for the note header's save and formatting controls. */
  editorControlsHost?: HTMLElement | null
  /** Show the manual formatting trigger (default: true when editable) */
  showToolbar?: boolean
  /** Base path for citation node image previews */
  citationBasePath?: string
  /** Render clickable video citation capsules (workbench note view with a video) */
  enableVideoCitations?: boolean
  /** Ordered PDF entries used to resolve citation preview image page and alias hashes */
  citationPdfEntries?: Array<{ hash: string; pages: number; aliases?: string[] }>
  /** Lets the note page own image previews opened from editor images. */
  onPreviewImage?: (image: ImagePreviewSource) => void
  /** Streams one chapter of a chaptered note; enables the regenerate button on H2 headings while editable */
  regenerateChapter?: RegenerateChapter
  /** Reading progress of the note's chapters, shown in the chapter outline with its quiz state */
  chapterProgress?: ChapterProgress
  /** Draw an empty container at the end of each chapter for per-chapter cards; fixed at mount */
  chapterEnds?: boolean
}

export interface TiptapEditorRef extends NoteEdits {
  getEditor: () => Editor | null
  replaceMatches(hits: { range: Range; text: string }[], replacement: string, all?: boolean): boolean
  getHTML: () => string
  getJSON: () => JSONContent
  getText: () => string
  setContent: (content: string | JSONContent) => void
  focus: () => void
  /** Manually trigger a save; `replace` marks a programmatic replacement. */
  save: (source?: NoteSaveSource, beforeSnapshot?: string) => Promise<boolean>
  /** Get current save status */
  getSaveStatus: () => SaveStatus
  /** The Markdown behind the current document while it matches the saved one with no save in flight. */
  savedMarkdown: () => string | null
  /** Markdown of the current document; blocks unedited since the last load or save keep their exact source. */
  markdown: () => string
}

const saveStates = {
  idle: { icon: Save, label: 'Save now (Ctrl+S)' },
  saving: { icon: Loader2, label: 'Saving' },
  saved: { icon: Check, label: 'Saved' },
  error: { icon: RefreshCw, label: 'Save failed' },
  conflict: { icon: CircleAlert, label: 'Conflict detected' },
}

function SaveButton({ status, lastSaved, onSave }: { status: SaveStatus; lastSaved: Date | null; onSave: () => void }) {
  const { t } = useTranslation()
  const { icon: Icon, label } = saveStates[status]
  const action = status === 'error' ? t('Retry') : t('Save')
  const title =
    status === 'saved' && lastSaved
      ? t(label) + ' · ' + lastSaved.toLocaleTimeString()
      : status === 'error'
        ? t(label) + ' · ' + action
        : t(label)

  return (
    <>
      <Tooltip hint={title}>
        <button
          type="button"
          className={cn(
            controlBandButton,
            (status === 'error' || status === 'conflict') &&
              'bg-destructive text-destructive-foreground hover:bg-destructive/90 hover:text-destructive-foreground disabled:opacity-100',
            status === 'error' && 'w-auto gap-1 whitespace-nowrap px-1.5 text-xs',
          )}
          aria-label={action}
          disabled={status === 'saving' || status === 'conflict'}
          onClick={onSave}
        >
          <Icon aria-hidden="true" className={status === 'saving' ? 'animate-spin' : undefined} />
          {status === 'error' && t(label)}
        </button>
      </Tooltip>
      <span className="sr-only" role="status">
        {status === 'idle' ? '' : t(label)}
      </span>
    </>
  )
}

/**
 * ConflictBanner - Displays when a version conflict is detected
 */
function ConflictBanner({ info, onResolve }: { info: ConflictInfo; onResolve: (strategy: 'mine' | 'theirs') => void }) {
  const { t } = useTranslation()
  const interfaceLanguage = useInterfaceLanguage()
  return (
    <div
      {...interfaceLanguage}
      role="alert"
      className="mb-3 flex items-start gap-2 rounded-[var(--radius)] border border-destructive/30 bg-card p-3 text-destructive"
    >
      <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium">{t('This note changed in another place')}</p>
        <p className="mt-1 text-xs text-muted-foreground">
          {t(
            'Your copy is based on version {{client}}, and the saved version is now {{server}}. Choose which one to keep.',
            { client: info.clientVersion, server: info.serverVersion },
          )}
        </p>
        <div className="mt-2 flex gap-2">
          <button
            onClick={() => onResolve('mine')}
            className={cn(controlPrimaryButton, 'h-7 px-3 text-xs')}
            type="button"
          >
            {t('Keep my version')}
          </button>
          <button onClick={() => onResolve('theirs')} className={cn(controlButton, 'h-7 px-3 text-xs')} type="button">
            {t('Load the saved version')}
          </button>
        </div>
      </div>
    </div>
  )
}

/**
 * TiptapEditor - Rich text editor component based on Tiptap/ProseMirror
 *
 * Supports Markdown and JSON content, XSS protection via DOMPurify,
 * auto-save with optimistic locking, and can be controlled via ref.
 */
export const TiptapEditor = forwardRef<TiptapEditorRef, TiptapEditorProps>(
  (
    {
      content,
      contentType = 'html',
      editable = true,
      onChange,
      className = '',
      contentClassName = '',
      // placeholder is reserved for future Placeholder extension
      autoFocus = false,
      ariaLabel,
      chapterProgress,
      taskId,
      autoSaveEnabled,
      initialVersion = 0,
      autoSaveDebounceMs = 2000,
      onSaveComplete,
      onConflict,
      showSaveStatus = true,
      lazyImages = false,
      imageBaseUrl,
      initialMarkdown,
      onTextSelect,
      imageDescriptions,
      editorControlsHost,
      showToolbar = true,
      citationBasePath,
      citationPdfEntries,
      enableVideoCitations = false,
      onPreviewImage,
      regenerateChapter,
      chapterEnds,
      mineruBlocks,
      onMineruBlockHover,
      onMineruBlockClick,
    },
    ref,
  ) => {
    // Check feature flag - default to enabled
    const isNoteEditEnabled = import.meta.env.VITE_ENABLE_NOTE_EDIT !== 'false'

    // Determine if auto-save should be enabled
    const shouldAutoSave = autoSaveEnabled ?? (!!taskId && isNoteEditEnabled && editable)

    // Parse and sanitize initial content
    const parseContent = useCallback((): string | JSONContent => {
      if (!content) return ''

      if (contentType === 'json' && typeof content === 'object') {
        return content
      }

      if (typeof content === 'string') {
        // Always sanitize string content for XSS protection
        return DOMPurify.sanitize(content)
      }

      return content
    }, [content, contentType])

    const containerRef = useRef<HTMLDivElement>(null)
    const [headingStore] = useState(createHeadingStore)
    const onPreviewImageRef = useRef(onPreviewImage)
    onPreviewImageRef.current = onPreviewImage
    const videoCitationVisibilityRef = useRef<VideoCitationVisibility | null>(null)
    if (videoCitationVisibilityRef.current === null) {
      videoCitationVisibilityRef.current = createVideoCitationVisibility(enableVideoCitations)
    }
    const videoCitationVisibility = videoCitationVisibilityRef.current
    useEffect(() => {
      videoCitationVisibility.set(enableVideoCitations)
    }, [enableVideoCitations, videoCitationVisibility])

    // Initialize editor
    const editor = useEditor({
      extensions: [
        ...getDefaultExtensions({
          lazyImages,
          citationBasePath,
          citationPdfEntries,
          enableVideoCitations,
          videoCitationVisibility,
          onPreviewImage: onPreviewImage ? (image) => onPreviewImageRef.current?.(image) : undefined,
          onHeadingsUpdate: headingStore.set,
          headingScrollParent: () => findScrollParent(containerRef.current),
          chapterEnds,
        }),
        EditorLanguage,
      ],
      content: parseContent(),
      editable: isNoteEditEnabled ? editable : false,
      autofocus: autoFocus,
      // ProseMirror prevents every Escape it sees, and the find bar, selection toolbar and reading
      // tools skip prevented keys. The editor binds nothing to Escape, so it declines the event.
      editorProps: {
        handleDOMEvents: { keydown: (_view, event) => event.key === 'Escape' && !event.isComposing },
      },
      onUpdate: ({ editor }) => {
        if (onChange) {
          onChange({
            html: editor.getHTML(),
            json: editor.getJSON(),
          })
        }
      },
    })

    useMineruEditorLinking(editor, { mineruBlocks, onMineruBlockHover, onMineruBlockClick })

    // Chat write-back reads this after a save to tell a version conflict from another failure.
    const conflictSeenRef = useRef(false)
    const handleConflict = useCallback(
      (info: ConflictInfo) => {
        conflictSeenRef.current = true
        onConflict?.(info)
      },
      [onConflict],
    )

    // Auto-save hook
    const { saveStatus, lastSaved, conflictInfo, triggerSave, save, resolveConflict, savedMarkdown, markdown, clearError } =
      useAutoSave({
        taskId: taskId || '',
        editor,
        enabled: shouldAutoSave,
        debounceMs: autoSaveDebounceMs,
        initialVersion,
        initiallyClean: true,
        initialMarkdown,
        imageBaseUrl,
        onSaveComplete,
        onConflict: handleConflict,
      })

    const chapterPanels = useChapterRegeneration(editor, {
      regenerate: isNoteEditEnabled && editable ? regenerateChapter : undefined,
      toEditorHtml: (markdown) => DOMPurify.sanitize(markdownToEditorHtml(markdown, imageBaseUrl)),
      save,
      hasUnsavedChanges: () => savedMarkdown() === null,
    })

    const noteEdits = useNoteEdits({
      editor,
      enabled: shouldAutoSave,
      save,
      hasConflict: conflictInfo !== null,
      conflictSeenRef,
      imageBaseUrl,
      pdfEntries: citationPdfEntries,
    })

    // Text selection quotation support
    const { quotedContext: editorQuotedContext } = useNoteQuotation({
      editor,
      imageDescriptions,
      enabled: !!onTextSelect,
    })

    // Notify parent when text is selected
    useEffect(() => {
      if (editorQuotedContext && onTextSelect) {
        onTextSelect(editorQuotedContext)
      }
    }, [editorQuotedContext, onTextSelect])

    // Trigger auto-save on content changes
    useEffect(() => {
      if (!editor || !shouldAutoSave) return

      const handleUpdate = () => {
        triggerSave()
      }

      editor.on('update', handleUpdate)

      return () => {
        editor.off('update', handleUpdate)
      }
    }, [editor, shouldAutoSave, triggerSave])

    // Ctrl+S / Cmd+S keyboard shortcut to save
    useEffect(() => {
      if (!taskId || !isNoteEditEnabled || !editable) return

      const handleKeyDown = (e: KeyboardEvent) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 's') {
          e.preventDefault()
          save()
        }
      }

      document.addEventListener('keydown', handleKeyDown)
      return () => document.removeEventListener('keydown', handleKeyDown)
    }, [taskId, isNoteEditEnabled, editable, save])

    // Expose editor methods via ref
    useImperativeHandle(
      ref,
      () => ({
        getEditor: () => editor ?? null,
        getHTML: () => editor?.getHTML() ?? '',
        getJSON: () => editor?.getJSON() ?? { type: 'doc', content: [] },
        getText: () => editor?.getText() ?? '',
        setContent: (newContent: string | JSONContent) => {
          if (!editor) return

          let sanitizedContent = newContent
          if (typeof newContent === 'string') {
            sanitizedContent = DOMPurify.sanitize(newContent)
          }

          editor.commands.setContent(sanitizedContent)
        },
        focus: () => editor?.commands.focus(),
        save,
        getSaveStatus: () => saveStatus,
        savedMarkdown,
        markdown,
        replaceMatches(hits, replacement, all = false) {
          if (!editor || editor.isDestroyed || !editor.isEditable || !hits.length) return false
          const { view, state } = editor
          const tr = closeHistory(state.tr)
          // Reverse order keeps earlier positions stable. Only plain text spans can be rewritten safely.
          for (const { range, text } of [...hits].reverse()) {
            if (!view.dom.contains(range.commonAncestorContainer)) return false
            const from = view.posAtDOM(range.startContainer, range.startOffset)
            const to = view.posAtDOM(range.endContainer, range.endOffset)
            if (from < 0 || to - from !== text.length || state.doc.textBetween(from, to) !== text) return false
            tr.insertText(replacement, from, to)
          }
          const beforeSnapshot = all ? editor.getHTML() : undefined
          view.dispatch(tr)
          view.dispatch(closeHistory(view.state.tr))
          if (all) void save('replace', beforeSnapshot)
          else void save('edit')
          return true
        },
        ...noteEdits,
      }),
      [editor, save, saveStatus, savedMarkdown, markdown, noteEdits],
    )

    // Handle retry
    const handleRetry = useCallback(() => {
      clearError()
      save()
    }, [clearError, save])

    const controls = isNoteEditEnabled && editable && editor && (
      <>
        {taskId && (
          <SaveButton
            status={showSaveStatus ? saveStatus : 'idle'}
            lastSaved={lastSaved}
            onSave={saveStatus === 'error' ? handleRetry : save}
          />
        )}
        {showToolbar && <EditorFormattingToolbar editor={editor} />}
      </>
    )

    return (
      <div
        ref={containerRef}
        data-testid="tiptap-editor"
        className={`tiptap-editor-container relative ${className}`}
        aria-label={ariaLabel}
      >
        <EditorHeadingRail store={headingStore} progress={chapterProgress} />

        <div className={contentClassName}>
          {/* Conflict banner */}
          {conflictInfo && <ConflictBanner info={conflictInfo} onResolve={resolveConflict} />}

          {/* Editor content */}
          <div className="prose prose-sm max-w-none">
            <EditorContent editor={editor} />
            {chapterPanels}
          </div>

          {!isNoteEditEnabled && <div className="text-xs text-muted-foreground">Note editing is disabled</div>}
          {editorControlsHost
            ? createPortal(controls, editorControlsHost)
            : controls && <div className="flex items-center gap-1">{controls}</div>}
        </div>
      </div>
    )
  },
)

TiptapEditor.displayName = 'TiptapEditor'

export type { RegenerateChapter } from './hooks/useChapterRegeneration'
