import { useEffect, useState } from 'react'
import { type Editor, useEditorState } from '@tiptap/react'
import { useTranslation } from 'react-i18next'
import {
  Bold,
  Italic,
  Strikethrough,
  Underline,
  Code,
  Heading1,
  Heading2,
  Heading3,
  List,
  ListOrdered,
  Quote,
  CodeSquare,
  Minus,
  Link,
  Undo2,
  Redo2,
  ChevronDown,
} from 'lucide-react'
import { controlBandButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { cn } from '@/lib/utils'
import { sanitizeLinkUrl } from './utils/linkSecurity'

interface ToolbarButtonProps {
  onClick: () => void
  isActive?: boolean
  disabled?: boolean
  title: string
  children: React.ReactNode
}

function ToolbarButton({ onClick, isActive, disabled, title, children }: ToolbarButtonProps) {
  const { t } = useTranslation()
  return (
    <Tooltip>
      <button
        type="button"
        onClick={onClick}
        disabled={disabled}
        aria-label={t(title)}
        aria-pressed={isActive}
        className={controlBandButton}
      >
        {children}
      </button>
    </Tooltip>
  )
}

function ToolbarDivider() {
  return <div className="mx-1 h-4 w-px bg-border" aria-hidden="true" />
}

interface EditorToolbarProps {
  editor: Editor
  manual: boolean
  onDismiss?: () => void
}

const buttonRow = 'flex flex-wrap items-center justify-between gap-0.5'

export function EditorToolbar({ editor, manual, onDismiss }: EditorToolbarProps) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(manual)
  useEditorState({ editor, selector: ({ transactionNumber }) => transactionNumber })

  useEffect(() => {
    if (manual) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      onDismiss?.()
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [manual, onDismiss])

  function insertMath(block: boolean) {
    const latex = (
      block
        ? window.prompt(t('Block LaTeX (without $$ delimiters)'), '\\sum_{i=1}^{n} i')
        : window.prompt(t('Inline LaTeX (without $ delimiters)'), 'x^2')
    )?.trim()
    if (!latex) return
    editor
      .chain()
      .focus()
      .insertContent({
        type: 'inlineMath',
        attrs: { latex, evaluate: 'no', display: block ? 'yes' : 'no' },
      })
      .run()
  }

  function setLink() {
    const previousUrl = editor.getAttributes('link').href as string | undefined
    const url = window.prompt('URL', previousUrl)
    if (url === null) return
    if (url === '') {
      editor.chain().focus().extendMarkRange('link').unsetLink().run()
      return
    }
    const sanitized = sanitizeLinkUrl(url)
    if (sanitized.valid) editor.chain().focus().extendMarkRange('link').setLink({ href: sanitized.url }).run()
  }

  return (
    <div
      role="toolbar"
      aria-label={t('Formatting')}
      className="flex max-w-full flex-col gap-1"
      onClick={(event) => {
        if (manual && (event.target as HTMLElement).closest('button')) onDismiss?.()
      }}
      onKeyDown={(event) => {
        if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return
        event.preventDefault()
        const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'))
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
        const next =
          event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? buttons.length - 1
              : (index + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length
        buttons[next]?.focus()
      }}
    >
      <div className={buttonRow}>
        <ToolbarButton
          onClick={() => editor.chain().focus().toggleBold().run()}
          isActive={editor.isActive('bold')}
          title="Bold (Ctrl+B)"
        >
          <Bold />
        </ToolbarButton>
        <ToolbarButton
          onClick={() => editor.chain().focus().toggleItalic().run()}
          isActive={editor.isActive('italic')}
          title="Italic (Ctrl+I)"
        >
          <Italic />
        </ToolbarButton>
        <ToolbarButton
          onClick={() => editor.chain().focus().toggleStrike().run()}
          isActive={editor.isActive('strike')}
          title="Strikethrough"
        >
          <Strikethrough />
        </ToolbarButton>
        <ToolbarButton
          onClick={() => editor.chain().focus().toggleUnderline().run()}
          isActive={editor.isActive('underline')}
          title="Underline (Ctrl+U)"
        >
          <Underline />
        </ToolbarButton>
        <ToolbarButton
          onClick={() => editor.chain().focus().toggleCode().run()}
          isActive={editor.isActive('code')}
          title="Inline Code"
        >
          <Code />
        </ToolbarButton>
        <ToolbarButton onClick={setLink} isActive={editor.isActive('link')} title="Link">
          <Link />
        </ToolbarButton>
        {!manual && (
          <Tooltip>
            <button
              type="button"
              aria-label={t('More formatting options')}
              aria-expanded={expanded}
              className={controlBandButton}
              onClick={() => setExpanded(!expanded)}
            >
              <ChevronDown className={expanded ? 'rotate-180' : undefined} />
            </button>
          </Tooltip>
        )}
      </div>
      {expanded && (
        <>
          <div className={cn(buttonRow, 'border-t border-border pt-1')}>
            <ToolbarButton
              onClick={() => editor.chain().focus().toggleHeading({ level: 1 }).run()}
              isActive={editor.isActive('heading', { level: 1 })}
              title="Heading 1"
            >
              <Heading1 />
            </ToolbarButton>
            <ToolbarButton
              onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}
              isActive={editor.isActive('heading', { level: 2 })}
              title="Heading 2"
            >
              <Heading2 />
            </ToolbarButton>
            <ToolbarButton
              onClick={() => editor.chain().focus().toggleHeading({ level: 3 }).run()}
              isActive={editor.isActive('heading', { level: 3 })}
              title="Heading 3"
            >
              <Heading3 />
            </ToolbarButton>
            <ToolbarDivider />
            <ToolbarButton
              onClick={() => editor.chain().focus().toggleBulletList().run()}
              isActive={editor.isActive('bulletList')}
              title="Bullet List"
            >
              <List />
            </ToolbarButton>
            <ToolbarButton
              onClick={() => editor.chain().focus().toggleOrderedList().run()}
              isActive={editor.isActive('orderedList')}
              title="Ordered List"
            >
              <ListOrdered />
            </ToolbarButton>
            <ToolbarButton
              onClick={() => editor.chain().focus().toggleBlockquote().run()}
              isActive={editor.isActive('blockquote')}
              title="Blockquote"
            >
              <Quote />
            </ToolbarButton>
            <ToolbarButton
              onClick={() => editor.chain().focus().toggleCodeBlock().run()}
              isActive={editor.isActive('codeBlock')}
              title="Code Block"
            >
              <CodeSquare />
            </ToolbarButton>
          </div>
          <div className={cn(buttonRow, 'border-t border-border pt-1')}>
            <ToolbarButton onClick={() => editor.chain().focus().setHorizontalRule().run()} title="Horizontal Rule">
              <Minus />
            </ToolbarButton>
            <ToolbarButton
              onClick={() => insertMath(false)}
              isActive={editor.isActive('inlineMath', { display: 'no' })}
              title="Inline formula"
            >
              <span className="text-xs font-medium">fx</span>
            </ToolbarButton>
            <ToolbarButton
              onClick={() => insertMath(true)}
              isActive={editor.isActive('inlineMath', { display: 'yes' })}
              title="Block formula"
            >
              <span className="text-xs font-medium">Fx</span>
            </ToolbarButton>
            <ToolbarDivider />
            <ToolbarButton
              onClick={() => editor.chain().focus().undo().run()}
              disabled={!editor.can().undo()}
              title="Undo (Ctrl+Z)"
            >
              <Undo2 />
            </ToolbarButton>
            <ToolbarButton
              onClick={() => editor.chain().focus().redo().run()}
              disabled={!editor.can().redo()}
              title="Redo (Ctrl+Shift+Z)"
            >
              <Redo2 />
            </ToolbarButton>
          </div>
        </>
      )}
    </div>
  )
}
