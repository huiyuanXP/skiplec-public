import { Node } from '@tiptap/core'
import DOMPurify from 'dompurify'

// Keep generated table cells editable with the document's existing HTML structure.
export const noteTableExtensions = [
  { name: 'noteTable', tag: 'table', content: '(noteTableHead | noteTableBody | noteTableRow)+', group: 'block' },
  { name: 'noteTableHead', tag: 'thead', content: 'noteTableRow+' },
  { name: 'noteTableBody', tag: 'tbody', content: 'noteTableRow+' },
  { name: 'noteTableRow', tag: 'tr', content: '(noteTableHeader | noteTableCell)+' },
  { name: 'noteTableHeader', tag: 'th', content: 'block+' },
  { name: 'noteTableCell', tag: 'td', content: 'block+' },
].map(({ name, tag, content, group }) =>
  Node.create({
    name,
    group,
    content,
    isolating: true,
    parseHTML: () => [{ tag }],
    renderHTML: () => [tag, 0],
    ...(name === 'noteTable'
      ? {
          addNodeView: () => () => {
            const dom = document.createElement('div')
            dom.className = 'note-table-scroll'
            const contentDOM = dom.appendChild(document.createElement('table'))
            return { dom, contentDOM }
          },
        }
      : {}),
  }),
)

// Shared media metadata remains intact while users edit the surrounding note.
export const sharedPlaceholderExtensions = [
  { name: 'sharedMediaPlaceholder', tag: 'div', attribute: 'data-shared-media-placeholder', inline: false },
  { name: 'sharedCitationPlaceholder', tag: 'span', attribute: 'data-shared-citation-placeholder', inline: true },
].map(({ name, tag, attribute, inline }) =>
  Node.create({
    name,
    group: inline ? 'inline' : 'block',
    inline,
    atom: true,
    addAttributes: () => ({ html: { default: '', rendered: false } }),
    parseHTML: () => [{ tag: `${tag}[${attribute}]`, getAttrs: (element) => ({ html: element.outerHTML }) }],
    renderHTML: ({ node }) => {
      const document = new DOMParser().parseFromString(DOMPurify.sanitize(node.attrs.html), 'text/html')
      return document.body.firstElementChild || document.createElement(tag)
    },
  }),
)
