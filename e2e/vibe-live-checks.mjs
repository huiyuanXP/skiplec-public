/** Pure checks shared by the live Vibe Study acceptance script and its tests. */

import { diagramIssue } from '../agents/vibeStudy/diagramRules.ts'

export { diagramIssue }

const IGNORED_SVG_BLOCK = /<(defs|marker|clipPath)\b(?:"[^"]*"|'[^']*'|[^>"'])*>[\s\S]*?<\/\1\s*>/gi
const IGNORED_SVG_SELF_CLOSING = /<(defs|marker|clipPath)\b(?:"[^"]*"|'[^']*'|[^>"'])*\/>/gi
const SVG_TAG = /<([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g
const SVG_TEXT = /<text\b(?:"[^"]*"|'[^']*'|[^>"'])*>([\s\S]*?)<\/text\s*>/gi
const XML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

function decodeSvgText(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (entity, name) => {
    if (name.startsWith('#')) {
      const code = name[1]?.toLowerCase() === 'x' ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10)
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity
    }
    return XML_ENTITIES[name.toLowerCase()] ?? entity
  })
}

function visibleSvg(svg) {
  return String(svg ?? '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(IGNORED_SVG_SELF_CLOSING, ' ')
    .replace(IGNORED_SVG_BLOCK, ' ')
}

function compactText(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
}

/** One label per `<text>`; `<tspan>` lines inside it merge into that label. */
export function diagramLabels(svg) {
  const labels = []
  for (const match of visibleSvg(svg).matchAll(SVG_TEXT)) {
    const label = compactText(decodeSvgText(match[1].replace(/<[^>]*>/g, '')))
    if (label) labels.push(label)
  }
  return labels
}

/** Boxes are visible `<rect>` elements; arrows are visible `<path>` elements with `marker-end`. */
export function diagramCounts(svg) {
  let boxes = 0
  let arrows = 0
  for (const match of visibleSvg(svg).matchAll(SVG_TAG)) {
    const name = match[1].toLowerCase()
    if (name === 'rect') boxes += 1
    else if (name === 'path' && /(?:^|[\s/])marker-end\s*=/i.test(match[2])) arrows += 1
  }
  return { boxes, arrows }
}

/** The rule failure in a saved diagram's SVG, or null when it passes or there is no diagram. */
export function savedDiagramIssue(diagram) {
  return diagram?.svg ? diagramIssue(diagram.svg) : null
}

/** Step terms that do not name any box label of the saved diagram. */
export function termsWithoutBox(explanation) {
  const labels = new Set(diagramLabels(explanation?.diagram?.svg))
  return (explanation?.steps || [])
    .map((step) => compactText(step?.term))
    .filter((term) => term && !labels.has(term))
}

/** Provider errors worth retrying with backoff; format or language failures are not. */
export function isTransientError(message) {
  return /429|rate.?limit|too many|upstream request failed|timeout|temporar|overload|busy|error occurred|internal server error|bad gateway|service unavailable|connection reset|fetch failed/i.test(
    String(message || ''),
  )
}

/** Branch errors the panel offers Try again for: provider errors and replies that miss the answer format. */
export function isRetryableBranchError(message) {
  return (
    isTransientError(message) ||
    /did not match the requested answer format|回答不符合要求的格式/i.test(String(message || ''))
  )
}

function finiteNumber(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number : 0
}

/**
 * One Vibe Study turn's observable outcome from the settled frame of
 * GET /api/agent/turns/{id}/events. The settled result carries no stop_reason;
 * the turn status and output_truncated flag decide it.
 */
export function turnOutcome(result, status = null) {
  const value = result && typeof result === 'object' ? result : {}
  const turnStatus = status ?? value.status ?? null
  const truncated = Boolean(value.output_truncated)
  let reason = null
  if (value.error || turnStatus === 'failed') reason = 'error'
  else if (truncated) reason = 'length'
  else if (turnStatus === 'stopped') reason = 'stopped'
  else if (turnStatus === 'completed') reason = 'stop'
  const content = typeof value.content === 'string' ? value.content : ''
  const usage = value.usage && typeof value.usage === 'object' ? value.usage : {}
  return {
    status: turnStatus,
    reason,
    error: typeof value.error === 'string' ? value.error : null,
    error_kind: typeof value.error_kind === 'string' ? value.error_kind : null,
    save_error: typeof value.save_error === 'string' ? value.save_error : null,
    output_truncated: truncated,
    input_tokens: finiteNumber(usage.prompt_tokens),
    output_tokens: finiteNumber(usage.completion_tokens),
    cache_read_tokens: 0,
    cost: finiteNumber(usage.cost),
    text_chars: content.length,
    text: content,
  }
}

export function explanationIssue(explanation, streams) {
  if (!explanation) return 'No explanation was saved'
  if (!explanation.summary) return 'Explanation has no summary'
  if (explanation.output_truncated) return 'Explanation output was truncated'
  if (!explanation.diagram) return 'Explanation has no diagram'
  if (streams?.stop_reason !== 'stop') {
    return `Explanation stopped with stop_reason=${streams?.stop_reason ?? 'null'}, expected stop`
  }
  const steps = explanation.steps?.length ?? 0
  if (steps < 3 || steps > 7) return `Explanation has ${steps} steps, expected 3 to 7`
  return null
}

const GEOMETRY_KEYS = [
  'text_overlaps',
  'text_out_of_bounds',
  'box_overlaps',
  'pin_overlaps',
  'pin_out_of_bounds',
  'pin_text_overlaps',
  'arrow_text_overlaps',
  'empty_boxes',
]

export function geometryIssue(pages) {
  for (const page of pages || []) {
    for (const key of GEOMETRY_KEYS) {
      if ((page[key] ?? 0) > 0) return `Diagram page ${page.page} has ${key}=${page[key]}`
    }
  }
  return null
}

function overlapX(a, b) {
  return Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
}

function overlapY(a, b) {
  return Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
}

function containsBox(outer, inner) {
  return (
    outer.x <= inner.x + 1 &&
    outer.y <= inner.y + 1 &&
    outer.x + outer.width >= inner.x + inner.width - 1 &&
    outer.y + outer.height >= inner.y + inner.height - 1
  )
}

/**
 * Geometry numbers for one displayed diagram, all coordinates in SVG user units.
 * Texts hidden by pagination are excluded; texts hidden only because numbered pins replaced them
 * still take part in page checks, while pin_text_overlaps looks at truly visible text and a box
 * needs a truly visible text center or a pin center to count as labelled.
 * Arrows hidden by pagination are excluded; arrows are polylines of sampled points.
 */
export function geometryCounts({ viewBox, texts = [], rects = [], pins = [], arrows = [], container = null } = {}) {
  const pageTexts = texts.filter((text) => !text.pageHidden && text.width > 0 && text.height > 0)
  const trulyVisibleTexts = pageTexts.filter((text) => text.visible !== false)
  let textOut = 0
  if (viewBox && viewBox.width > 0 && viewBox.height > 0) {
    for (const text of pageTexts) {
      if (
        text.x < viewBox.x - 1 ||
        text.y < viewBox.y - 1 ||
        text.x + text.width > viewBox.x + viewBox.width + 1 ||
        text.y + text.height > viewBox.y + viewBox.height + 1
      ) {
        textOut += 1
      }
    }
  }
  let textOverlaps = 0
  for (let i = 0; i < pageTexts.length; i += 1) {
    for (let j = i + 1; j < pageTexts.length; j += 1) {
      if (overlapX(pageTexts[i], pageTexts[j]) > 2 && overlapY(pageTexts[i], pageTexts[j]) > 2) {
        textOverlaps += 1
      }
    }
  }
  const pageRects = rects.filter((rect) => !rect.pageHidden && rect.width > 0 && rect.height > 0)
  let boxOverlaps = 0
  for (let i = 0; i < pageRects.length; i += 1) {
    for (let j = i + 1; j < pageRects.length; j += 1) {
      const a = pageRects[i]
      const b = pageRects[j]
      if (overlapX(a, b) > 2 && overlapY(a, b) > 2 && !containsBox(a, b) && !containsBox(b, a)) {
        boxOverlaps += 1
      }
    }
  }
  let emptyBoxes = 0
  for (const box of pageRects.filter((rect) => rect.width >= 30 && rect.height >= 20)) {
    const labelled =
      trulyVisibleTexts.some((text) => {
        const centerX = text.x + text.width / 2
        const centerY = text.y + text.height / 2
        return (
          centerX >= box.x &&
          centerX <= box.x + box.width &&
          centerY >= box.y &&
          centerY <= box.y + box.height
        )
      }) ||
      pins.some((pin) => {
        const centerX = pin.x + pin.width / 2
        const centerY = pin.y + pin.height / 2
        return (
          centerX >= box.x &&
          centerX <= box.x + box.width &&
          centerY >= box.y &&
          centerY <= box.y + box.height
        )
      })
    if (!labelled) emptyBoxes += 1
  }
  let pinOverlaps = 0
  for (let i = 0; i < pins.length; i += 1) {
    for (let j = i + 1; j < pins.length; j += 1) {
      if (overlapX(pins[i], pins[j]) > 2 && overlapY(pins[i], pins[j]) > 2) pinOverlaps += 1
    }
  }
  let pinOut = 0
  if (container) {
    for (const pin of pins) {
      if (
        pin.x < container.x - 1 ||
        pin.y < container.y - 1 ||
        pin.x + pin.width > container.x + container.width + 1 ||
        pin.y + pin.height > container.y + container.height + 1
      ) {
        pinOut += 1
      }
    }
  }
  let pinTextOverlaps = 0
  for (const pin of pins) {
    for (const text of trulyVisibleTexts) {
      if (overlapX(pin, text) > 2 && overlapY(pin, text) > 2) pinTextOverlaps += 1
    }
  }
  let arrowTextOverlaps = 0
  for (const arrow of arrows.filter((entry) => !entry.pageHidden)) {
    for (const text of pageTexts) {
      const points = arrow.points || []
      if (
        points.some(
          (point) =>
            point.x >= text.x + 2 &&
            point.x <= text.x + text.width - 2 &&
            point.y >= text.y + 2 &&
            point.y <= text.y + text.height - 2,
        )
      ) {
        arrowTextOverlaps += 1
      }
    }
  }
  return {
    text_overlaps: textOverlaps,
    text_out_of_bounds: textOut,
    box_overlaps: boxOverlaps,
    pin_overlaps: pinOverlaps,
    pin_out_of_bounds: pinOut,
    pin_text_overlaps: pinTextOverlaps,
    arrow_text_overlaps: arrowTextOverlaps,
    empty_boxes: emptyBoxes,
  }
}

function languageCounts(text) {
  const value = String(text ?? '')
  const cjk = (value.match(/[\u4e00-\u9fff]/g) || []).length
  const latin = (value.match(/[A-Za-z]/g) || []).length
  const latinWordChars = (value.match(/[A-Za-z]{3,}/g) || []).reduce((sum, word) => sum + word.length, 0)
  return { cjk, latin, latin_word_chars: latinWordChars }
}

function explanationText(explanation) {
  return [
    explanation?.summary || '',
    ...(explanation?.steps || []).flatMap((step) => [step.term || '', step.say || '']),
    explanation?.diagram?.title || '',
    explanation?.diagram?.alt || '',
    ...diagramLabels(explanation?.diagram?.svg),
  ].join('\n')
}

function proseForLanguage(text) {
  return String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/\$\$[\s\S]*?\$\$/g, ' ')
    .replace(/\$[^$\n]*\$/g, ' ')
}

export function explanationLanguage(explanation) {
  return languageCounts(explanationText(explanation))
}

/** Han characters against English word letters after dropping code and $...$ formulas. */
export function textLanguageIssue(text, language) {
  if (!language) return null
  const counts = languageCounts(proseForLanguage(text))
  if (language === 'zh' && (counts.cjk < 20 || counts.cjk < counts.latin_word_chars)) {
    return `Language mismatch: Chinese note expects Chinese, got cjk=${counts.cjk} latin_word_chars=${counts.latin_word_chars}`
  }
  if (language === 'en' && counts.cjk > 5) {
    return `Language mismatch: English note expects English, got cjk=${counts.cjk} latin_word_chars=${counts.latin_word_chars}`
  }
  return null
}

export function languageIssue(explanation, language) {
  if (!explanation || !language) return null
  return textLanguageIssue(explanationText(explanation), language)
}

/** The largest note prefix a single `read_current_document` call returns. */
export const SINGLE_READ_CHARS = 19500

const TAIL_STOP_WORDS = new Set(
  `model models loss losses function functions method methods problem problems note notes example examples
  practice introduction summary overview section sections setting basic with from that this their when where
  what why how using used more than into each every also only over under between through about other such
  then there these those which while will would should could onto upon without within because before after
  above below again further once here both most some same very just been being have has had does did doing
  done make made take takes taken give gives given part parts first second third last next new old one two
  three four five six seven eight nine ten
  test tests testing train training information data evaluation evaluate evaluating dataset datasets
  solution solutions case cases result results concept concepts detail details application applications
  definition definitions property properties
  测试 训练 信息 数据 评估 评价 结果 概念 细节 应用 定义 性质 条件 案例 例子 示例 总结 介绍 概述
  模型 问题 方法 章节 部分`.split(/\s+/),
)
const TAIL_HEADING = /^#{2,4}\s+(.+)$/gm
const LATIN_HEADING_WORD = /[A-Za-z][A-Za-z-]{3,}/g
const HAN_HEADING_RUN = /[\u4e00-\u9fff]{2,}/g
const FACTS_BLOCK = /<facts\b[^>]*>[\s\S]*?<\/facts\s*>/gi
const MEANINGFUL_SINGLE_TERMS = new Set(
  `logistic sigmoid softmax cross-entropy closed-form k-fold cross-validation iris validation regularization
  polynomial convexity leakage mse ridge lasso gradient descent pseudo-inverse pseudoinverse eigenvector
  eigenvectors eigenvalue eigenvalues overfitting underfitting hyperparameter normalization standardization
  likelihood derivative hessian jacobian momentum perceptron kernel clustering boosting bagging multiclass
  one-hot svd pca roc auc precision recall`.split(/\s+/),
)

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function headingTerms(tail) {
  const terms = []
  for (const match of String(tail).matchAll(TAIL_HEADING)) {
    for (const raw of match[1].match(LATIN_HEADING_WORD) || []) {
      const term = raw.toLowerCase().replace(/^-+|-+$/g, '')
      if (term) terms.push({ term, latin: true })
    }
    for (const run of match[1].match(HAN_HEADING_RUN) || []) terms.push({ term: run, latin: false })
  }
  const seen = new Set()
  return terms.filter((entry) => {
    const key = `${entry.latin ? 'l' : 'c'}:${entry.term}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function inHead(entry, head) {
  return entry.latin
    ? new RegExp(`\\b${escapeRegExp(entry.term)}\\b`, 'i').test(head)
    : head.includes(entry.term)
}

function termInText(entry, text) {
  return entry.latin
    ? new RegExp(`\\b${escapeRegExp(entry.term)}\\b`, 'i').test(text)
    : text.includes(entry.term)
}

function isMeaningfulSingleTerm(entry) {
  if (!entry.term) return false
  if (entry.latin) return MEANINGFUL_SINGLE_TERMS.has(entry.term) || entry.term.includes('-')
  return entry.term.length >= 3
}

/**
 * Whether a reply reaches the sections that start after the first single-read window of a long note.
 * Reader-visible text is the reply without its `<facts>` block. A reply covers the tail when it
 * hits at least two distinct specific tail terms, or one meaningful proper or technical term.
 */
export function noteCoverage(noteText, reply) {
  const text = String(noteText ?? '')
  const chars = text.length
  if (chars <= SINGLE_READ_CHARS) {
    return { applicable: false, covered: true, chars, tail_terms: [], hits: [] }
  }
  const head = text.slice(0, SINGLE_READ_CHARS)
  const tail = text.slice(SINGLE_READ_CHARS)
  const visible = String(reply ?? '').replace(FACTS_BLOCK, ' ')
  const all = headingTerms(tail)
  const useful = all.filter((entry) => !TAIL_STOP_WORDS.has(entry.term))
  let candidates = useful.filter((entry) => !inHead(entry, head))
  if (candidates.length === 0) candidates = useful
  const hitEntries = candidates.filter((entry) => termInText(entry, visible))
  const hits = hitEntries.map((entry) => entry.term)
  const covered =
    hits.length >= 2 || (hits.length === 1 && isMeaningfulSingleTerm(hitEntries[0]))
  return {
    applicable: true,
    covered,
    chars,
    tail_terms: candidates.map((entry) => entry.term),
    hits,
  }
}

/** A reply that does not reach the topics after the single-read window fails the coverage check. */
export function coverageIssue(noteText, reply) {
  const coverage = noteCoverage(noteText, reply)
  if (coverage.applicable && !coverage.covered) {
    const matched = coverage.hits.length
      ? `matched ${coverage.hits.join(', ')}`
      : 'no later-section topic matched'
    return `The explanation covers only the first part of the long note; too few of its later-section topics appear (${coverage.tail_terms.slice(0, 8).join(', ')}); ${matched}`
  }
  return null
}

const NO_CLOSED_FORM = /(no\s+closed[- ]form|no\s+analytic|没有闭式解|无闭式解|不存在闭式解|没有解析解|无解析解)/i
const SOLVING_METHOD =
  /normal[- ]?equation|pseudo[- ]?inverse|closed[- ]?form|closed\s+form|analytic(?:ally)?|one[- ]shot|in one shot|X†|正规方程|伪逆|闭式解|解析解|一步求|直接求/i
const MODEL_SCOPE =
  /linear regression|logistic regression|logistic|sigmoid|MSE|mean squared|squared error|cross[- ]entropy|classification|identity|quadratic|L2|ridge|polynomial|regulariz|least squares|linear only|线性回归|逻辑回归|回归|分类|交叉熵|S\s*型|多项式|正则化|最小二乘|均方误差|恒等|二次/i
const METHOD_QUALIFIER =
  /when f is|when\b(?:(?!non[- ]).){0,40}\b(?:quadratic|linear|squared|MSE|identity)\b|except|no closed|not for|linear only|gradient\s+descent\s+only|only\s+(?:by|via|with|using)\s+gradient\s+descent|when[^.,;:，；：]{0,24}closed|closed[- ]form exists|仅|只有|只能|只在|只对|只适用于|只限|除外|没有闭式解|无闭式解/i
const METHOD_GENERALIZER =
  /either\b|both\b|every model|all models|any model|each model|every linear|all linear|any linear|every method|all methods|any method|所有模型|每个模型|任何模型|任何线性模型|全部模型|要么|或者|均可|都可/i
const GENERALIZER_QUALIFIER =
  /\bonly\s+(?:when|if|for|linear|logistic|MSE|mean\s+squared|squared|quadratic|identity|the\s+linear|the\s+quadratic|the\s+identity|by\s+gradient|via\s+gradient|with\s+gradient)\b|\b(?:linear\s+regression|linear|MSE|mean\s+squared|squared\s+error|quadratic|identity|gradient\s+descent|normal\s+equation)\s+only\b|\bwhen\s+f\s+is\b|\bwhen\b(?:(?!non[- ]).){0,40}\b(?:quadratic|linear|squared|MSE|identity)\b|\bwhether\b|\bno\s+closed[- ]?form\b|没有闭式解|无闭式解|(?:仅|只)(?:在|当)[^，,。;；]{0,12}(?:恒等|二次|线性)|当[^，,。;；]{0,20}(?:恒等|二次|线性)|仅\s*(?:适用于|对|限|针对|为)?\s*(?:线性回归|线性模型|线性|二次|恒等|梯度下降|正规方程)|只\s*(?:有|能|可|用|适用于|对|限|针对)?\s*用?\s*(?:线性回归|线性模型|线性|二次|恒等|梯度下降|正规方程)/i
const LOGISTIC_SCOPE = /logistic|sigmoid|cross[- ]?entropy|classification|逻辑回归|分类|交叉熵|S\s*型/i
const NEGATED_CLOSED_FORM =
  /\b(?:no|without)\s+(?:a\s+|any\s+)?(?:closed[- ]?form|analytic(?:ally)?)(?:\s+(?:solution|form))?|(?:没有|无|不存在)(?:闭式解|闭式形式|解析解)/gi
const CLAUSE_SPLIT =
  /\s*(?:[;；]|\bwhile\b|\bwhereas\b|\bbut\b|(?<![从然])而|(?<!不)但)\s*/i

/** Normalize spaces and hyphens and remove math formulas so sentence and clause checks see prose. */
function attributionProse(text) {
  return String(text)
    .replace(/[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/g, ' ')
    .replace(/\u2060/g, '')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\$\$[\s\S]*?\$\$/g, ' ')
    .replace(/\\\[[\s\S]*?\\\]/g, ' ')
    .replace(/\\\([\s\S]*?\\\)/g, ' ')
    .replace(/\$[^$\n]*\$/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Naming a solving method in a note with a no-closed-form statement requires saying which model
 * it applies to. A clause that names a method and neither a model nor a restriction fails the
 * first check; one that offers the method to every model without a restriction fails the second;
 * one that attributes a closed-form method to the logistic/sigmoid/classification scope after
 * removing negated closed-form statements fails the third.
 */
export function summaryAttributionIssue(summary, noteText) {
  if (!summary) return null
  if (!NO_CLOSED_FORM.test(String(noteText ?? ''))) return null
  const sentences = attributionProse(summary)
    .split(/[.!?。！？]\s*/)
    .map((sentence) => sentence.trim())
    .filter(Boolean)
  for (const sentence of sentences) {
    const clauses = sentence
      .split(CLAUSE_SPLIT)
      .map((clause) => clause.trim())
      .filter(Boolean)
    const generalized = METHOD_GENERALIZER.test(sentence)
    let inheritedScope = false
    for (const clause of clauses) {
      if (!SOLVING_METHOD.test(clause)) {
        if (MODEL_SCOPE.test(clause)) inheritedScope = true
        continue
      }
      const hasScope = MODEL_SCOPE.test(clause) || (!generalized && inheritedScope)
      const hasQualifier = METHOD_QUALIFIER.test(clause)
      if (!hasScope && !hasQualifier) {
        return `Summary names a solving method without the model it applies to: "${clause}"`
      }
      const linearOnly = /linear regression/i.test(clause) && !LOGISTIC_SCOPE.test(clause)
      if (METHOD_GENERALIZER.test(clause) && !GENERALIZER_QUALIFIER.test(clause) && !linearOnly) {
        return `Summary offers a solving method to every model although the note says some model has no closed form: "${clause}"`
      }
      const positiveClause = clause.replace(NEGATED_CLOSED_FORM, ' ')
      if (
        SOLVING_METHOD.test(positiveClause) &&
        LOGISTIC_SCOPE.test(positiveClause) &&
        !hasQualifier &&
        !/\bwhether\b/i.test(clause)
      ) {
        return `Summary attributes a closed-form solving method to logistic regression: "${clause}"`
      }
      if (MODEL_SCOPE.test(clause)) inheritedScope = true
    }
  }
  return null
}

/** A flow report always records the completed steps and, on failure, the error that stopped it. */
export function flowReport({ baseUrl, pdf, note, resumedNote, steps, error, finishedAt = new Date().toISOString() }) {
  return {
    baseUrl,
    pdf,
    note: note ?? null,
    ...(resumedNote ? { resumed_note: resumedNote } : {}),
    steps,
    ...(error ? { error } : {}),
    finished_at: finishedAt,
  }
}
