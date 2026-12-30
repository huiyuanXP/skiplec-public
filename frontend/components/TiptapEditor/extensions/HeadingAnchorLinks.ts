import { Extension } from '@tiptap/core'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { scrollToHeadingAnchor } from '@/lib/headingAnchor'

const headingAnchorLinksKey = new PluginKey('headingAnchorLinks')

/**
 * Makes in-note `#slug` links (generated tables of contents and cross-section
 * references) scroll to the matching heading when clicked, in both editable
 * and read-only editors.
 */
export const HeadingAnchorLinks = Extension.create({
  name: 'headingAnchorLinks',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: headingAnchorLinksKey,
        props: {
          handleDOMEvents: {
            click(view, event) {
              if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false
              const target = event.target instanceof Element ? event.target : null
              const link = target?.closest<HTMLAnchorElement>('a[href^="#"]')
              if (!link || !view.dom.contains(link)) return false
              if (!scrollToHeadingAnchor(view.dom, link.getAttribute('href'))) return false
              event.preventDefault()
              return true
            },
          },
        },
      }),
    ]
  },
})
