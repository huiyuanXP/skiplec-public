import { Node } from '@tiptap/core'
import CodeBlock from '@tiptap/extension-code-block'
import StarterKit from '@tiptap/starter-kit'
import Image from '@tiptap/extension-image'
import { ListItem } from '@tiptap/extension-list'
import Underline from '@tiptap/extension-underline'
import Link from '@tiptap/extension-link'
import { TableOfContents, type TableOfContentData } from '@tiptap/extension-table-of-contents'
import { DomSelectionSync } from './DomSelectionSync'
import { SelectionInput } from './SelectionInput'
import { MathNode } from './MathNode'
import { EscapedDollar, MathSource } from './DollarMarks'
import { LazyImage } from './LazyImage'
import { CitationNode } from './CitationNode'
import { VideoCitationNode } from './VideoCitationNode'
import { createVideoCitationVisibility, type VideoCitationVisibility } from './videoCitationVisibility'
import { HeadingAnchorLinks } from './HeadingAnchorLinks'
import { MermaidBlock } from './MermaidBlock'
import { MineruBlocks } from './MineruBlocks'
import { ChapterRegenerate } from './ChapterRegenerate'
import { ChapterEnds } from './ChapterEnds'
import { ChatInsert } from './ChatInsert'
import { noteTableExtensions, sharedPlaceholderExtensions } from './NoteStructure'
import type { ImagePreviewSource } from '../../ImagePreviewDialog'

// The task state is separate from the prose used for block translations.
const TaskCheckbox = Node.create({
  name: 'taskCheckbox',
  group: 'inline',
  inline: true,
  addAttributes: () => ({
    checked: { default: false, parseHTML: (el) => el.hasAttribute('checked') },
  }),
  parseHTML: () => [{ tag: 'li input[type="checkbox"]' }],
  renderHTML: ({ node }) => ['input', { type: 'checkbox', disabled: '', checked: node.attrs.checked ? '' : null }],
})

export interface ExtensionOptions {
  /** Use lazy loading for images (default: false) */
  lazyImages?: boolean
  /** Base path for citation image previews (e.g., /api/html_notes/task/{id}/file/) */
  citationBasePath?: string
  /** Ordered PDF entries for mapping hash+local page to global slide image page */
  citationPdfEntries?: Array<{ hash: string; pages: number }>
  /** Render clickable video citation capsules (default: false) */
  enableVideoCitations?: boolean
  /** Live switch shared with node views; defaults to a store initialized from enableVideoCitations */
  videoCitationVisibility?: VideoCitationVisibility
  /** Lets the note page own image previews opened from editor images. */
  onPreviewImage?: (image: ImagePreviewSource) => void
  /** Receives heading outline and active-heading updates from the table of contents extension */
  onHeadingsUpdate?: (headings: TableOfContentData) => void
  /** Scroll container the table of contents extension measures the active heading against */
  headingScrollParent?: () => HTMLElement | Window
  /** Draw an empty container at the end of each chapter (default: false) */
  chapterEnds?: boolean
}

/**
 * Default extensions configuration for TiptapEditor.
 * Pass { lazyImages: true } to enable IntersectionObserver-based lazy loading.
 */
export const getDefaultExtensions = (options: ExtensionOptions = {}) => {
  const {
    lazyImages = false,
    citationBasePath = '',
    citationPdfEntries = [],
    enableVideoCitations = false,
    videoCitationVisibility = createVideoCitationVisibility(enableVideoCitations),
    onPreviewImage,
    onHeadingsUpdate,
    headingScrollParent,
    chapterEnds = false,
  } = options

  const imageExtension = lazyImages
    ? LazyImage.configure({ videoCitationVisibility, onPreviewImage })
    : Image.configure({
        HTMLAttributes: {
          class: 'note-image',
        },
        allowBase64: true,
      })

  return [
    StarterKit.configure({
      heading: {
        levels: [1, 2, 3, 4, 5, 6],
      },
      codeBlock: false,
      listItem: false,
      link: false,
      underline: false,
    }),
    DomSelectionSync,
    SelectionInput,
    ListItem.extend({ content: 'block+' }),
    TaskCheckbox,
    MermaidBlock,
    CodeBlock.configure({
      HTMLAttributes: {
        class: 'code-block',
      },
    }),
    imageExtension,
    MineruBlocks,
    ...noteTableExtensions,
    ...sharedPlaceholderExtensions,
    Underline,
    MathNode.configure({
      katexOptions: {
        throwOnError: false,
      },
    }),
    EscapedDollar,
    MathSource,
    Link.configure({
      openOnClick: false,
      HTMLAttributes: {
        class: 'text-primary underline',
      },
    }),
    HeadingAnchorLinks,
    CitationNode.configure({
      basePath: citationBasePath,
      pdfEntries: citationPdfEntries,
    }),
    VideoCitationNode.configure({
      basePath: citationBasePath,
      videoCitationVisibility,
    }),
    TableOfContents.configure({
      onUpdate: onHeadingsUpdate,
      ...(headingScrollParent && { scrollParent: headingScrollParent }),
    }),
    ChapterRegenerate,
    ChatInsert,
    ...(chapterEnds ? [ChapterEnds] : []),
  ]
}
