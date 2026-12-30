import { markdownToHtml } from '../utils/markdownConverter'

export function offlineSearchText(content: string): string {
  const document = new DOMParser().parseFromString(markdownToHtml(content), 'text/html')
  document.querySelectorAll('script, style, [hidden], annotation, .katex-html').forEach((node) => node.remove())
  document.querySelectorAll('p, h1, h2, h3, h4, h5, h6, li, br, tr').forEach((node) => node.after(' '))
  return (document.body.textContent ?? '').replace(/\s+/g, ' ').trim()
}
