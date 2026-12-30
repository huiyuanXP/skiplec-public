import type { MineruLayoutBlock } from '../services/api/types'

interface MineruMatchCandidate {
  block: MineruLayoutBlock
  text: string
  key: string
}

export interface MineruMatcher {
  exact: Map<string, MineruLayoutBlock>
  candidates: MineruMatchCandidate[]
  byId: Map<string, MineruLayoutBlock>
}

const MIN_EXACT_MINERU_MATCH_LENGTH = 3
const MIN_FUZZY_MINERU_MATCH_LENGTH = 10

function normalizeMineruText(text: string): string {
  return text
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .trim()
}

/** Comparison key for exact and containment matching: Markdown list markers and markup do not carry source text. */
function mineruComparisonKey(text: string): string {
  return normalizeMineruText(
    text
      .replace(/<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^>]*)?>/g, '')
      .replace(/^\s*(?:\d+[.)]|[-*+])\s+/, '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&nbsp;/g, ' ')
      .replace(/(?:\.\s*){3,}/g, '\\ldots'),
  ).replace(/\s+/g, '')
}

export function createMineruMatcher(blocks: MineruLayoutBlock[] = []): MineruMatcher {
  const exact = new Map<string, MineruLayoutBlock>()
  const candidates: MineruMatchCandidate[] = []
  const byId = new Map<string, MineruLayoutBlock>()
  for (const block of blocks) {
    byId.set(block.id, block)
    const text = normalizeMineruText(block.text)
    const key = mineruComparisonKey(block.text)
    if (text.length < MIN_EXACT_MINERU_MATCH_LENGTH || !key) continue
    if (!exact.has(key)) exact.set(key, block)
    if (text.length >= MIN_FUZZY_MINERU_MATCH_LENGTH) candidates.push({ block, text, key })
  }
  return { exact, candidates, byId }
}

export function findMatchingMineruBlock(text: string, matcher: MineruMatcher): MineruLayoutBlock | null {
  const normalized = normalizeMineruText(text)
  const key = mineruComparisonKey(text)
  if (normalized.length < MIN_EXACT_MINERU_MATCH_LENGTH || !key) return null

  const exactMatch = matcher.exact.get(key)
  if (exactMatch) return exactMatch

  let best: MineruLayoutBlock | null = null
  let bestScore = 0

  for (const { block, text: blockText, key: blockKey } of matcher.candidates) {
    if (blockText.length < 10 || !blockKey) continue
    // A block belongs only to a paragraph that contains the block's own source text.
    if (!key.includes(blockKey)) continue
    const score =
      Math.min(normalized.length, blockText.length) / Math.max(normalized.length, blockText.length)
    if (score > bestScore) {
      best = block
      bestScore = score
    }
  }

  return bestScore >= 0.25 ? best : null
}

function matchesMineruTokens(normalizedText: string, normalizedBlockText: string): boolean {
  if (!normalizedBlockText) return false
  if (normalizedText === normalizedBlockText || normalizedText.includes(normalizedBlockText)) return true
  const tokens = normalizedBlockText.split(' ').filter(Boolean)
  const strongTokens = tokens.filter((token) => token.length >= 4)
  if (strongTokens.length < 4) return false

  const containsTokenSequence = (sequence: string[]): boolean => {
    let searchFrom = 0
    for (const token of sequence) {
      const nextIndex = normalizedText.indexOf(token, searchFrom)
      if (nextIndex === -1) return false
      searchFrom = nextIndex + token.length
    }
    return true
  }

  const edgeSize = Math.min(2, strongTokens.length)
  if (containsTokenSequence(strongTokens.slice(0, edgeSize)) && containsTokenSequence(strongTokens.slice(-edgeSize))) {
    return true
  }

  let searchFrom = 0
  let matched = 0
  for (const token of tokens) {
    const nextIndex = normalizedText.indexOf(token, searchFrom)
    if (nextIndex === -1) continue
    matched += 1
    searchFrom = nextIndex + token.length
  }

  return matched / tokens.length >= 0.7
}

/**
 * The `list` blocks that span several items of one rendered list, so its items carry the block id.
 */
export function findListMineruBlocks(itemTexts: string[], matcher: MineruMatcher): MineruLayoutBlock[] {
  const items = itemTexts
    .map((itemText) => ({
      text: normalizeMineruText(itemText),
      key: mineruComparisonKey(itemText),
    }))
    .filter((item) => item.text.length >= MIN_EXACT_MINERU_MATCH_LENGTH)
  return matcher.candidates
    .filter(({ block, text, key }) => {
      if (block.type !== 'list') return false
      const held = items.filter(
        (item) =>
          Boolean(key) &&
          Boolean(item.key) &&
          (key.includes(item.key) || matchesMineruTokens(text, item.text)),
      )
      // Most of the block has to come from these items: a few short words found in a long list are chance.
      return held.length > 1 && held.map((item) => item.text).join(' ').length >= text.length / 2
    })
    .map(({ block }) => block)
}

/** For each rendered list item, the id of the list block holding it. Items and blocks share a reading order. */
export function assignListItemBlocks(itemTexts: string[], blocks: MineruLayoutBlock[]): (string | null)[] {
  const texts = blocks.map((block) => normalizeMineruText(block.text))
  const keys = blocks.map((block) => mineruComparisonKey(block.text))
  let current = 0
  return itemTexts.map((itemText) => {
    const item = normalizeMineruText(itemText)
    const itemKey = mineruComparisonKey(itemText)
    const index = item
      ? keys.findIndex(
          (key, i) =>
            i >= current &&
            Boolean(key) &&
            Boolean(itemKey) &&
            (key.includes(itemKey) || matchesMineruTokens(texts[i], item)),
        )
      : -1
    if (index < 0) return null
    current = index
    return blocks[index].id
  })
}

export function excludeMineruBlocks(matcher: MineruMatcher, excluded: MineruLayoutBlock[]): MineruMatcher {
  return createMineruMatcher([...matcher.byId.values()].filter((block) => !excluded.includes(block)))
}
