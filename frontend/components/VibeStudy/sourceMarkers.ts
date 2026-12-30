import { replaceSourceMarkers } from '../ChatInterface/markdownComponents'

/**
 * The course-material tools make the model cite sources as `*slides-[hash_NNN]*` and
 * `*frames-[mm:ss]*`. Vibe Study's cards show them as plain page and time labels.
 */
export function plainSourceMarkers(content: string): string {
  return replaceSourceMarkers(content, {
    slide: (_hash, page) => `(p.${page})`,
    frame: (time) => `(${time})`,
  })
}
