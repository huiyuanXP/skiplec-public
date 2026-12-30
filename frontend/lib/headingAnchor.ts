import { queryNoteElements } from './noteOverlay'

const HEADING_SELECTOR = 'h1, h2, h3, h4, h5, h6'

/** Reduce heading text or a slug to lowercase letters and digits so `#人类引导学习一对齐目标rlhf-与-ppo` matches `人类引导学习（一）：对齐目标、RLHF 与 PPO`. */
function normalizeHeadingAnchor(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
}

function decodeFragment(fragment: string): string {
  try {
    return decodeURIComponent(fragment)
  } catch {
    return fragment
  }
}

/**
 * Find the heading inside `root` that an in-note `#slug` link points to.
 *
 * Matches an element id first, then heading text by normalized letters and
 * digits. A GitHub-style duplicate suffix (`#slug-2`) selects the matching
 * heading at that occurrence index.
 */
export function findHeadingForAnchor(root: ParentNode, href: string | null | undefined): HTMLElement | null {
  if (!href || !href.startsWith('#')) return null
  const fragment = decodeFragment(href.slice(1))
  if (!fragment) return null

  const headings = queryNoteElements(root, HEADING_SELECTOR)
  const byId = headings.find((heading) => heading.id === fragment)
  if (byId) return byId

  const headingKeys = headings.map((heading) => normalizeHeadingAnchor(heading.textContent ?? ''))
  const key = normalizeHeadingAnchor(fragment)
  if (!key) return null
  const exactIndex = headingKeys.indexOf(key)
  if (exactIndex >= 0) return headings[exactIndex]

  const duplicate = /^(.*)-(\d+)$/.exec(fragment)
  if (!duplicate) return null
  const baseKey = normalizeHeadingAnchor(duplicate[1])
  const occurrence = Number(duplicate[2])
  const matches = headings.filter((_, index) => headingKeys[index] === baseKey)
  return matches[occurrence] ?? null
}

/** Scroll to the heading targeted by `href`; returns whether a heading was found. */
export function scrollToHeadingAnchor(root: ParentNode, href: string | null | undefined): boolean {
  const heading = findHeadingForAnchor(root, href)
  if (!heading) return false
  heading.scrollIntoView({ behavior: 'smooth', block: 'start' })
  return true
}

/**
 * Slug that identifies `heading` inside `root` and resolves back to it through
 * `findHeadingForAnchor`: lowercase text joined by hyphens, with the occurrence
 * index appended for repeated headings. An empty heading has no slug.
 */
export function headingAnchorSlug(root: ParentNode, heading: HTMLElement): string {
  const text = (heading.textContent ?? '').trim()
  const key = normalizeHeadingAnchor(text)
  if (!key) return ''
  const earlier = queryNoteElements(root, HEADING_SELECTOR)
  const occurrence = earlier
    .slice(0, earlier.indexOf(heading))
    .filter((other) => normalizeHeadingAnchor(other.textContent ?? '') === key).length
  const slug = text.toLowerCase().replace(/\s+/g, '-')
  return occurrence > 0 ? `${slug}-${occurrence}` : slug
}
