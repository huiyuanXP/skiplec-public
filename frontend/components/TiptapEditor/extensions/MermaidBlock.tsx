import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { InputRule, Node } from '@tiptap/core'
import { NodeSelection, Plugin, PluginKey, Selection, TextSelection } from '@tiptap/pm/state'
import type { Node as ProseMirrorNode, NodeType } from '@tiptap/pm/model'
import type { EditorView } from '@tiptap/pm/view'
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react'
import { Code2 } from 'lucide-react'
import { Tooltip } from '@/components/ui/Tooltip'
import { MermaidDiagram } from '../../MermaidDiagram'
import { isMermaidLanguage } from '@/lib/mermaid'
import { useInterfaceLanguage } from '@/lib/interfaceLanguage'

const MERMAID_INPUT = /^(?:```|~~~)([a-zA-Z]+)\s$/
const autoOpenKey = new PluginKey<number | null>('mermaidBlockAutoOpen')

function readVSCodeMermaid(event: ClipboardEvent): { source: string; language: string } | null {
  const data = event.clipboardData
  if (!data) return null
  const text = data.getData('text/plain')
  const raw = data.getData('vscode-editor-data')
  if (!text || !raw) return null
  const metadata = JSON.parse(raw) as { mode?: unknown }
  if (!isMermaidLanguage(metadata.mode)) return null
  return { source: text.replace(/\r\n?/g, '\n'), language: metadata.mode as string }
}

function mermaidBlockAt(view: EditorView, target: Element, nodeType: NodeType) {
  const block = target.closest('.mermaid-block')
  if (!block || !view.dom.contains(block)) return null
  const pos = view.posAtDOM(block, 0)
  const { doc } = view.state
  return doc.nodeAt(pos)?.type === nodeType ? NodeSelection.create(doc, pos) : null
}

function selectionOverNode(selection: Selection, target: NodeSelection): Selection {
  if (!(selection instanceof TextSelection)) return target
  const { $anchor, anchor } = selection
  const forward = anchor <= target.from
  const near = forward ? target.$from : target.$to
  const far = forward ? target.$to : target.$from
  const direction = forward ? 1 : -1

  // A contiguous text range would also delete any intervening block atom.
  let crossesAtom = false
  $anchor.doc.nodesBetween(Math.min(anchor, near.pos), Math.max(anchor, near.pos), (node) => {
    if (node.isBlock && node.isAtom) crossesAtom = true
    return !crossesAtom && !node.isTextblock
  })
  if (crossesAtom) return target

  // Let findFrom stop at the next atom, including inside lists and tables.
  const outside = Selection.findFrom(far, direction)
  if (outside instanceof TextSelection) return new TextSelection($anchor, outside.$head)
  const inside = Selection.findFrom(near, -direction)
  if (inside instanceof TextSelection && inside.head !== anchor) return new TextSelection($anchor, inside.$head)
  return target
}

function MermaidBlockView({ node, editor, getPos, updateAttributes }: NodeViewProps) {
  const { t } = useTranslation()
  const interfaceLanguage = useInterfaceLanguage()
  const editable = useSyncExternalStore(
    (notify) => {
      editor.on('update', notify)
      return () => editor.off('update', notify)
    },
    () => editor.isEditable,
  )
  const [showSource, setShowSource] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const focusOnOpen = useRef(false)
  const source = (node.attrs.source as string) ?? ''
  const sourceLabel = showSource ? t('Hide Mermaid source') : t('Show Mermaid source')

  useEffect(() => {
    if (showSource) return
    const pos = getPos()
    if (typeof pos !== 'number' || autoOpenKey.getState(editor.state) !== pos) return
    editor.view.dispatch(editor.state.tr.setMeta(autoOpenKey, null))
    focusOnOpen.current = true
    setShowSource(true)
  }, [editor, getPos, showSource])

  useEffect(() => {
    if (!showSource || !focusOnOpen.current) return
    focusOnOpen.current = false
    textareaRef.current?.focus()
    textareaRef.current?.setSelectionRange(0, 0)
  }, [showSource])

  useEffect(() => {
    const textarea = textareaRef.current
    if (textarea && textarea.value !== source) textarea.value = source
  }, [source, showSource])

  return (
    <NodeViewWrapper className="mermaid-block" data-mermaid-block="" data-mermaid-source={source}>
      <div
        className="mermaid-block-preview"
        contentEditable={false}
        onMouseDown={(event) => {
          const target = event.target as Element
          const fallback = target.closest<HTMLElement>('.mermaid-diagram-fallback')
          if (fallback) {
            // Give fallback text its own focus during a drag so ProseMirror leaves its native range intact.
            if (event.shiftKey) fallback.removeAttribute('tabindex')
            else fallback.tabIndex = -1
          } else if (editor.isEditable && event.button === 0 && (!event.shiftKey || target.closest('button'))) {
            // Keep the browser from placing a native caret or selection inside the diagram preview.
            event.preventDefault()
            event.stopPropagation()
          }
        }}
      >
        <MermaidDiagram source={source} />
        {editable && (
          <Tooltip>
            <button
              {...interfaceLanguage}
              type="button"
              className="mermaid-block-toggle"
              onClick={(event) => {
                // WebKit leaves focus in the editor when a button is clicked.
                event.currentTarget.focus()
                // Native editing commands can still target the editor's DOM range after focus moves.
                const selection = window.getSelection()
                if (selection && editor.view.dom.contains(selection.anchorNode)) selection.removeAllRanges()
                setShowSource((value) => !value)
              }}
              aria-pressed={showSource}
              aria-label={sourceLabel}
            >
              <Code2 className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </Tooltip>
        )}
      </div>
      {showSource && (
        <pre className="code-block" contentEditable={false}>
          <textarea
            ref={textareaRef}
            className="mermaid-block-source language-mermaid"
            aria-label={t('Mermaid source')}
            readOnly={!editable}
            spellCheck={false}
            rows={Math.max(1, source.split('\n').length)}
            defaultValue={source}
            onMouseDown={(event) => event.currentTarget.focus()}
            onChange={(event) => updateAttributes({ source: event.currentTarget.value })}
            onKeyDown={(event) => {
              if (!editable || !(event.metaKey || event.ctrlKey) || event.altKey) return
              const key = event.key.toLowerCase()
              const redo = (key === 'z' && event.shiftKey) || (key === 'y' && !event.shiftKey)
              const undo = key === 'z' && !event.shiftKey
              if (!undo && !redo) return
              event.preventDefault()
              const target = event.currentTarget
              if (redo) editor.commands.redo()
              else editor.commands.undo()
              target.focus()
            }}
          />
        </pre>
      )}
    </NodeViewWrapper>
  )
}

/**
 * Block-level atom for a Mermaid diagram. The diagram source lives in the
 * `source` attribute and edits through a textarea, so there is no hidden code
 * text to enter with the caret or selection.
 */
export const MermaidBlock = Node.create({
  name: 'mermaidBlock',
  // Runs before CodeBlock for HTML parsing and input rules so fenced mermaid becomes this node.
  priority: 200,
  group: 'block',
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      source: { default: '' },
      language: { default: 'mermaid' },
    }
  },

  parseHTML() {
    return [
      {
        tag: 'pre',
        preserveWhitespace: 'full',
        getAttrs: (element) => {
          const code = (element as HTMLElement).querySelector(':scope > code')
          const language = code?.className.match(/(?:^|\s)language-(\S+)/)?.[1]
          if (!code || !isMermaidLanguage(language)) return false
          return { source: code.textContent ?? '', language }
        },
      },
    ]
  },

  renderHTML({ node }) {
    return [
      'pre',
      { class: 'code-block' },
      ['code', { class: `language-${node.attrs.language as string}` }, node.attrs.source as string],
    ]
  },

  // Link's paste handler reads textContent to recognize a lone URL, so a diagram must count as text.
  extendNodeSchema: (extension) =>
    extension.name === 'mermaidBlock' ? { leafText: (node: ProseMirrorNode) => node.attrs.source as string } : {},

  renderText({ node }) {
    return (node.attrs.source as string) ?? ''
  },

  addInputRules() {
    return [
      new InputRule({
        find: MERMAID_INPUT,
        handler: ({ state, range, match }) => {
          const language = match[1]
          if (!isMermaidLanguage(language)) return null
          const $start = state.doc.resolve(range.from)
          if ($start.parentOffset !== 0) return null
          if (!$start.node(-1).canReplaceWith($start.index(-1), $start.indexAfter(-1), this.type)) return null
          const pos = $start.before()
          const source = state.doc.textBetween(range.to, $start.end(), '', (node) =>
            node.type.name === 'hardBreak' ? '\n' : '',
          )
          const node = this.type.create({ source, language })
          state.tr.replaceWith(pos, $start.after(), node)
          state.tr.setSelection(NodeSelection.create(state.tr.doc, pos))
          state.tr.setMeta(autoOpenKey, pos)
          return undefined
        },
      }),
    ]
  },

  addNodeView() {
    return ReactNodeViewRenderer(MermaidBlockView, { selectedOnTextSelection: true })
  },

  addProseMirrorPlugins() {
    const nodeType = this.type
    return [
      new Plugin<number | null>({
        key: autoOpenKey,
        state: {
          init: () => null,
          apply(tr, previous) {
            const requested = tr.getMeta(autoOpenKey) as number | null | undefined
            if (requested !== undefined) return requested
            if (previous === null) return null
            const mapped = tr.mapping.mapResult(previous, 1)
            if (mapped.deleted) return null
            const node = tr.doc.nodeAt(mapped.pos)
            return node && node.type === nodeType ? mapped.pos : null
          },
        },
        props: {
          handlePaste(view, event) {
            if (view.state.selection.$from.parent.type.spec.code) return false
            const pasted = readVSCodeMermaid(event)
            if (!pasted) return false
            view.dispatch(view.state.tr.replaceSelectionWith(nodeType.create(pasted)).setMeta('paste', true))
            return true
          },
          handleDOMEvents: {
            click: (view, event) => {
              const target = event.target
              if (!(target instanceof Element) || target.closest('button, textarea')) return false
              const preview = target.closest('.mermaid-block-preview')
              if (!preview || !view.editable || event.shiftKey) return false
              // A drag over fallback code can also end in a click.
              const domSelection = window.getSelection()
              if (
                event.detail === 1 &&
                domSelection &&
                !domSelection.isCollapsed &&
                preview.contains(domSelection.anchorNode)
              ) {
                return false
              }
              const found = mermaidBlockAt(view, target, nodeType)
              if (!found) return false
              view.focus()
              view.dispatch(view.state.tr.setSelection(found))
              return false
            },
            mousedown: (view, event) => {
              if (!event.shiftKey || event.button !== 0 || !view.editable) return false
              const target = event.target
              if (!(target instanceof Element) || target.closest('button, textarea')) return false
              const found = mermaidBlockAt(view, target, nodeType)
              if (!found) return false
              const selection = selectionOverNode(view.state.selection, found)
              event.preventDefault()
              view.focus()
              view.dispatch(view.state.tr.setSelection(selection).scrollIntoView())
              return true
            },
          },
        },
      }),
    ]
  },
})
