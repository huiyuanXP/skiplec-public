import { describe, expect, it } from 'vitest'
import {
  SINGLE_READ_CHARS,
  coverageIssue,
  diagramCounts,
  diagramLabels,
  explanationIssue,
  explanationLanguage,
  flowReport,
  geometryCounts,
  geometryIssue,
  isTransientError,
  languageIssue,
  noteCoverage,
  savedDiagramIssue,
  summaryAttributionIssue,
  termsWithoutBox,
  textLanguageIssue,
  turnOutcome,
} from './vibe-live-checks.mjs'

const diagram = { title: 'T', alt: 'A', svg: '<svg><text>Cache</text></svg>' }
const explanation = (overrides = {}) => ({
  summary: 'S',
  diagram,
  steps: [{ say: 'one' }, { say: 'two' }, { say: 'three' }],
  output_truncated: false,
  ...overrides,
})
const streams = { stop_reason: 'stop' }

describe('explanationIssue', () => {
  it('accepts a saved diagram with three to seven steps', () => {
    expect(explanationIssue(explanation(), streams)).toBeNull()
  })

  it('reports the step count outside three to seven', () => {
    expect(explanationIssue(explanation({ mode: 'draw', steps: [] }), streams)).toBe(
      'Explanation has 0 steps, expected 3 to 7',
    )
    expect(explanationIssue(explanation({ steps: [{ say: 'a' }, { say: 'b' }] }), streams)).toBe(
      'Explanation has 2 steps, expected 3 to 7',
    )
    const eight = Array.from({ length: 8 }, (_, i) => ({ say: String(i) }))
    expect(explanationIssue(explanation({ steps: eight }), streams)).toBe(
      'Explanation has 8 steps, expected 3 to 7',
    )
  })

  it('reports every other failure with a reason', () => {
    expect(explanationIssue(null, streams)).toMatch(/No explanation/)
    expect(explanationIssue(explanation({ summary: '' }), streams)).toMatch(/summary/)
    expect(explanationIssue(explanation({ output_truncated: true }), streams)).toMatch(/truncated/)
    expect(explanationIssue(explanation(), { stop_reason: 'length' })).toMatch(/stop_reason=length/)
    expect(explanationIssue(explanation(), { stop_reason: null })).toMatch(/stop_reason=null/)
    expect(explanationIssue(explanation(), {})).toMatch(/stop_reason=null/)
    expect(explanationIssue(explanation({ diagram: null }), streams)).toMatch(/diagram/)
  })
})

describe('turnOutcome', () => {
  it('maps completed, truncated, stopped and failed turns to reasons and usage', () => {
    expect(
      turnOutcome(
        {
          status: 'completed',
          content: 'answer',
          usage: { prompt_tokens: 12, completion_tokens: 8, cost: 0.42 },
        },
        'completed',
      ),
    ).toMatchObject({
      status: 'completed',
      reason: 'stop',
      error: null,
      input_tokens: 12,
      output_tokens: 8,
      cost: 0.42,
      text_chars: 6,
    })
    expect(
      turnOutcome({ status: 'completed', content: 'partial', output_truncated: true }, 'completed'),
    ).toMatchObject({ reason: 'length', output_truncated: true })
    expect(turnOutcome({ status: 'stopped', content: 'partial' }, 'stopped')).toMatchObject({
      reason: 'stopped',
    })
    expect(
      turnOutcome(
        {
          status: 'failed',
          error: 'balance refused',
          error_kind: 'insufficient_tokens',
          save_error: 'disk full',
        },
        'failed',
      ),
    ).toMatchObject({
      reason: 'error',
      error: 'balance refused',
      error_kind: 'insufficient_tokens',
      save_error: 'disk full',
    })
  })

  it('reads unreadable usage as zero and leaves a turn without a settled status unresolved', () => {
    expect(
      turnOutcome({ content: 'text', usage: { prompt_tokens: NaN, completion_tokens: Infinity, cost: null } }),
    ).toMatchObject({
      status: null,
      reason: null,
      input_tokens: 0,
      output_tokens: 0,
      cost: 0,
      text_chars: 4,
    })
    expect(turnOutcome(null, null)).toMatchObject({
      status: null,
      reason: null,
      input_tokens: 0,
      output_tokens: 0,
      text_chars: 0,
    })
  })
})

describe('language checks', () => {
  it('flags an English explanation for a Chinese note', () => {
    const english = explanation({
      summary: 'This explanation was written entirely in English sentences about matrices and vectors.',
      steps: [{ say: 'The row picture shows intersecting lines with a clear solution.' }],
    })
    expect(languageIssue(english, 'zh')).toMatch(/Language mismatch/)
  })

  it('accepts a Chinese explanation with formulas and terms', () => {
    const chinese = explanation({
      summary: '同一个方程组 Ax=b 有三种等价的读法：按行读是几条直线求交点，按列读是寻找列的线性组合。',
      steps: [{ term: '行图', say: '两条直线 2x−y=0 与 −x+2y=3 在点 (1,2) 相交。' }],
      diagram: { title: '行图与列图', alt: '两条相交的直线', svg: '<svg><text>行图</text><text>列图</text></svg>' },
    })
    expect(languageIssue(chinese, 'zh')).toBeNull()
  })

  it('flags Chinese prose in an English explanation and accepts English prose', () => {
    expect(languageIssue(explanation({ summary: '这是中文说明。' }), 'en')).toMatch(/Language mismatch/)
    const english = explanation({
      summary: 'A linear system can be read row by row as lines or column by column as combinations.',
      steps: [{ say: 'The columns combine to reach the right hand side.' }],
      diagram: { title: 'Row and column pictures', alt: 'Two crossing lines', svg: '<svg><text>Row picture</text></svg>' },
    })
    expect(languageIssue(english, 'en')).toBeNull()
    expect(explanationLanguage(english).cjk).toBe(0)
  })

  it('checks branch text with code and math formulas removed first', () => {
    const chinese =
      '行列式的几何意义是面积缩放比例。`const determinant = matrix[0] * matrix[3] - matrix[1] * matrix[2]` 这段代码计算二阶行列式，公式 $det(A)=ad-bc$ 也一样，每列向量都对应一个方向。'
    expect(textLanguageIssue(chinese, 'zh')).toBeNull()
    const englishOnly =
      'The determinant gives the area scaling factor. `const determinant = matrix[0]` and $det(A)=ad-bc$ show the same relation for every matrix.'
    expect(textLanguageIssue(englishOnly, 'zh')).toMatch(/Language mismatch/)
    expect(textLanguageIssue(englishOnly, 'en')).toBeNull()
  })

  it('reads tspan labels as one text and keeps arrow-form alt out of word counts', () => {
    const counts = explanationLanguage({
      summary: '',
      steps: [],
      diagram: {
        title: '',
        alt: 'A → B; B → C',
        svg: '<svg><text><tspan>行</tspan><tspan>图</tspan></text></svg>',
      },
    })
    expect(counts).toEqual({ cjk: 2, latin: 4, latin_word_chars: 0 })
  })
})

describe('saved diagram checks', () => {
  const marker =
    '<defs><marker id="arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0 0 L8 4 L0 8 z"/></marker></defs>'
  const svg = (body) => `<svg viewBox="0 0 360 200">${marker}${body}</svg>`
  const box = (x, y, width = 140, height = 52) =>
    `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="8"/>`
  const text = (inner) => `<text x="100" y="50" text-anchor="middle">${inner}</text>`

  it('counts boxes and arrows in the saved svg and skips defs', () => {
    const markup = svg(
      box(24, 24) +
        box(192, 24) +
        '<path d="M164 50 L192 50" marker-end="url(#arrow)"/>' +
        '<path d="M10 10 L20 20"/>',
    )
    expect(diagramCounts(markup)).toEqual({ boxes: 2, arrows: 1 })
  })

  it('merges tspan lines inside one text into one label', () => {
    const markup = svg(
      text('<tspan x="100" dy="0">Linear </tspan><tspan x="100" dy="18">score</tspan>') +
        text('<tspan x="100">均</tspan><tspan x="100">方误差</tspan>'),
    )
    expect(diagramLabels(markup)).toEqual(['Linear score', '均方误差'])
  })

  it('runs diagram rules on the saved svg', () => {
    const valid = svg(
      box(24, 24) + box(192, 24) + '<path d="M164 50 L192 50" marker-end="url(#arrow)"/>',
    )
    expect(savedDiagramIssue({ svg: valid })).toBeNull()
    expect(savedDiagramIssue({ svg: svg(box(24, 24) + '<circle cx="10" cy="10" r="4"/>') })).toBe(
      'Diagram draws a <circle>',
    )
    expect(savedDiagramIssue(null)).toBeNull()
  })

  it('records step terms that name no box with whitespace compressed', () => {
    const saved = explanation({
      steps: [
        { term: 'Linear score', say: 'one' },
        { term: 'MSE   loss', say: 'two' },
        { term: 'Gradient', say: 'three' },
      ],
      diagram: {
        title: 'T',
        alt: 'Linear score → MSE loss',
        svg: svg(
          text('<tspan>Linear </tspan><tspan>score</tspan>') +
            text('<tspan>MSE </tspan><tspan>loss</tspan>'),
        ),
      },
    })
    expect(termsWithoutBox(saved)).toEqual(['Gradient'])
  })
})

describe('geometry issues', () => {
  const clean = {
    page: 1,
    text_overlaps: 0,
    text_out_of_bounds: 0,
    box_overlaps: 0,
    pin_overlaps: 0,
    pin_out_of_bounds: 0,
    pin_text_overlaps: 0,
    arrow_text_overlaps: 0,
    empty_boxes: 0,
  }

  it('fails a page when a pin covers visible text', () => {
    expect(geometryIssue([clean, { ...clean, page: 3, pin_text_overlaps: 1 }])).toBe(
      'Diagram page 3 has pin_text_overlaps=1',
    )
    expect(geometryIssue([clean])).toBeNull()
  })

  it('fails a page when boxes partially overlap', () => {
    expect(geometryIssue([{ ...clean, page: 7, box_overlaps: 2 }])).toBe('Diagram page 7 has box_overlaps=2')
  })

  it('fails a page with an empty box', () => {
    expect(geometryIssue([{ ...clean, page: 2, empty_boxes: 1 }])).toBe('Diagram page 2 has empty_boxes=1')
  })

  it('fails a page when an arrow crosses text', () => {
    expect(geometryIssue([{ ...clean, page: 4, arrow_text_overlaps: 1 }])).toBe(
      'Diagram page 4 has arrow_text_overlaps=1',
    )
  })
})

describe('geometryCounts', () => {
  const viewBox = { x: 0, y: 0, width: 800, height: 600 }
  const box = (x, y, width = 120, height = 40, extra = {}) => ({ x, y, width, height, ...extra })
  const label = (x, y, width = 60, height = 12, extra = {}) => ({ x, y, width, height, ...extra })

  it('reports the fourth box in the right column when it has no label', () => {
    const rects = [
      box(500, 20),
      box(500, 80),
      box(500, 140),
      box(500, 200),
    ]
    const texts = [
      label(530, 34),
      label(530, 94),
      label(530, 154),
    ]
    const counts = geometryCounts({ viewBox, texts, rects, pins: [], container: null })
    expect(counts).toMatchObject({ empty_boxes: 1, text_overlaps: 0, box_overlaps: 0 })
  })

  it('counts a box whose only label is hidden by a numbered pin as empty unless the pin sits inside it', () => {
    const hidden = { visible: false, pageHidden: false }
    const rects = [box(100, 100, 120, 40)]
    const texts = [label(120, 114, 60, 12, hidden)]
    expect(geometryCounts({ viewBox, texts, rects, pins: [], container: null })).toMatchObject({ empty_boxes: 1 })
    expect(
      geometryCounts({ viewBox, texts, rects, pins: [box(150, 110, 24, 24)], container: null }),
    ).toMatchObject({ empty_boxes: 0 })
    expect(
      geometryCounts({ viewBox, texts, rects, pins: [box(4, 4, 24, 24)], container: null }),
    ).toMatchObject({ empty_boxes: 1 })
  })

  it('counts two texts hidden by numbered pins as overlapping without pin_text_overlaps', () => {
    const hidden = { visible: false, pageHidden: false }
    const texts = [
      label(100, 100, 80, 16, hidden),
      label(105, 100, 80, 16, hidden),
    ]
    const pins = [box(100, 96, 24, 24)]
    const counts = geometryCounts({ viewBox, texts, rects: [], pins, container: box(0, 0, 800, 600) })
    expect(counts).toMatchObject({ text_overlaps: 1, pin_text_overlaps: 0 })
    expect(geometryCounts({ viewBox, texts: [label(105, 100, 40, 16)], rects: [], pins, container: null })).toMatchObject({
      pin_text_overlaps: 1,
    })
  })

  it('accepts a nested container box while its inner box has a label', () => {
    const rects = [box(0, 0, 220, 120), box(20, 20, 100, 40)]
    const texts = [label(40, 34)]
    const counts = geometryCounts({ viewBox, texts, rects, pins: [], container: null })
    expect(counts).toMatchObject({ empty_boxes: 0, box_overlaps: 0 })
  })

  it('ignores text hidden by pagination in every page check', () => {
    const hidden = { pageHidden: true }
    const texts = [
      label(100, 100, 80, 16, hidden),
      label(105, 100, 80, 16, hidden),
      label(900, 100, 80, 16, hidden),
    ]
    const rects = [box(20, 20, 200, 60)]
    const pins = [box(100, 96, 24, 24)]
    const counts = geometryCounts({ viewBox, texts, rects, pins, container: box(0, 0, 800, 600) })
    expect(counts).toMatchObject({
      empty_boxes: 1,
      text_overlaps: 0,
      text_out_of_bounds: 0,
      pin_text_overlaps: 0,
      arrow_text_overlaps: 0,
    })
  })

  it('counts an arrow crossing a label once', () => {
    const texts = [label(100, 100, 60, 12)]
    const arrows = [
      {
        points: [
          { x: 90, y: 106 },
          { x: 105, y: 106 },
          { x: 120, y: 106 },
          { x: 170, y: 106 },
        ],
        pageHidden: false,
      },
    ]
    const counts = geometryCounts({ viewBox, texts, rects: [], pins: [], arrows, container: null })
    expect(counts.arrow_text_overlaps).toBe(1)
  })

  it('counts arrows over text hidden by numbered pins and ignores arrows in the gap', () => {
    const hidden = { visible: false, pageHidden: false }
    const texts = [label(100, 100, 60, 12, hidden)]
    const crossing = [{ points: [{ x: 130, y: 106 }], pageHidden: false }]
    const inGap = [
      {
        points: [
          { x: 90, y: 80 },
          { x: 170, y: 80 },
        ],
        pageHidden: false,
      },
    ]
    expect(
      geometryCounts({ viewBox, texts, rects: [], pins: [], arrows: crossing, container: null }).arrow_text_overlaps,
    ).toBe(1)
    expect(
      geometryCounts({ viewBox, texts, rects: [], pins: [], arrows: inGap, container: null }).arrow_text_overlaps,
    ).toBe(0)
  })

  it('ignores arrows hidden by pagination', () => {
    const texts = [label(100, 100, 60, 12)]
    const arrows = [{ points: [{ x: 130, y: 106 }], pageHidden: true }]
    const counts = geometryCounts({ viewBox, texts, rects: [], pins: [], arrows, container: null })
    expect(counts.arrow_text_overlaps).toBe(0)
  })
})

describe('isTransientError', () => {
  it('retries rate limits and upstream errors but not language or format failures', () => {
    expect(isTransientError('429 Too Many Requests')).toBe(true)
    expect(isTransientError('An error occurred while generating the response.')).toBe(true)
    expect(isTransientError('upstream request failed: 503')).toBe(true)
    expect(isTransientError('Language mismatch: Chinese note expects Chinese')).toBe(false)
    expect(isTransientError('The explanation did not match the requested format.')).toBe(false)
  })
})

describe('long note coverage', () => {
  const longNote = (head, tail) => `${head}${'x'.repeat(Math.max(0, SINGLE_READ_CHARS - head.length))}${tail}`
  const head = 'Linear regression and MSE use the identity link and the normal equation.\n'
  const note = longNote(
    head,
    '\n## Logistic Regression: Probabilistic Model\n### Sigmoid and Cross-Entropy Loss\n### No Closed-Form Solution\n### 2D IRIS Example\n### Validation and K-Fold Cross-Validation\n',
  )

  it('skips notes that fit in one read window', () => {
    const short = 'Linear regression minimizes MSE.'
    expect(noteCoverage(short, 'anything')).toEqual({
      applicable: false,
      covered: true,
      chars: short.length,
      tail_terms: [],
      hits: [],
    })
    expect(noteCoverage('x'.repeat(SINGLE_READ_CHARS), 'anything').applicable).toBe(false)
    expect(noteCoverage('', 'anything')).toEqual({
      applicable: false,
      covered: true,
      chars: 0,
      tail_terms: [],
      hits: [],
    })
    expect(noteCoverage(null, 'anything').chars).toBe(0)
    expect(coverageIssue(short, 'anything')).toBeNull()
  })

  it('takes later-section terms from tail headings and drops head topics and stop words', () => {
    const coverage = noteCoverage(note, '')
    expect(coverage.applicable).toBe(true)
    expect(coverage.covered).toBe(false)
    expect(coverage.chars).toBe(note.length)
    expect(coverage.tail_terms).toEqual(
      expect.arrayContaining([
        'logistic',
        'probabilistic',
        'sigmoid',
        'cross-entropy',
        'closed-form',
        'iris',
        'validation',
        'k-fold',
      ]),
    )
    expect(coverage.tail_terms).not.toContain('regression')
    expect(coverage.tail_terms).not.toContain('linear')
    expect(coverage.tail_terms).not.toContain('model')
    expect(coverage.tail_terms).not.toContain('example')
  })

  it('ignores the facts block and counts later-section topics in the reader-visible reply', () => {
    const factsOnly =
      '<facts>\n- Logistic regression uses sigmoid and cross-entropy; iris validation.\n</facts>\n<summary>Linear regression minimizes MSE with the normal equation.</summary>'
    expect(noteCoverage(note, factsOnly)).toMatchObject({ covered: false, hits: [] })
    const visible =
      '<summary>Logistic regression maps with a sigmoid and is trained by cross-entropy.</summary>'
    const coverage = noteCoverage(note, visible)
    expect(coverage.covered).toBe(true)
    expect(coverage.hits).toEqual(expect.arrayContaining(['sigmoid', 'cross-entropy']))
  })

  it('reports a missing later-section topic and accepts a reply that reaches one', () => {
    const issue = coverageIssue(note, 'Linear regression minimizes MSE through the normal equation.')
    const coverage = noteCoverage(note, 'Linear regression minimizes MSE through the normal equation.')
    expect(issue).toMatch(/covers only the first part of the long note/)
    expect(issue).toContain(coverage.tail_terms.slice(0, 8).join(', '))
    expect(coverageIssue(note, 'Logistic regression uses a sigmoid and cross-entropy.')).toBeNull()
  })

  it('falls back to every heading term when all of them already appear in the head', () => {
    const fallback = longNote('Logistic sigmoid and iris appear here.\n', '\n## Logistic Sigmoid Iris\n')
    const coverage = noteCoverage(fallback, 'The sigmoid appears here.')
    expect(coverage.tail_terms).toEqual(['logistic', 'sigmoid', 'iris'])
    expect(coverage.covered).toBe(true)
    expect(coverage.hits).toEqual(['sigmoid'])
  })

  it('matches Chinese heading terms against the visible reply', () => {
    const chinese = longNote(
      '线性回归的均方误差可以用正态方程。\n',
      '\n## 逻辑回归：交叉熵损失\n### 线性回归 正则化与多项式特征\n',
    )
    const coverage = noteCoverage(chinese, '')
    expect(coverage.tail_terms).toEqual(['逻辑回归', '交叉熵损失', '正则化与多项式特征'])
    expect(noteCoverage(chinese, '线性回归用均方误差拟合，并求正态方程。')).toMatchObject({
      applicable: true,
      covered: false,
      hits: [],
    })
    expect(noteCoverage(chinese, '逻辑回归用交叉熵损失训练，并加上正则化与多项式特征。')).toMatchObject(
      { applicable: true, covered: true },
    )
  })

  it('drops generic heading words and does not count them as coverage', () => {
    const genericTail = longNote(head, '\n## Test\n### Training\n### Information\n### Sigmoid Model\n')
    expect(noteCoverage(genericTail, '').tail_terms).toEqual(['sigmoid'])
    expect(noteCoverage(genericTail, 'We test the training information.')).toMatchObject({
      covered: false,
      hits: [],
    })
    expect(noteCoverage(note, 'We test the linear model.')).toMatchObject({ covered: false, hits: [] })
    const genericOnly = longNote(head, '\n## Test\n### Training\n### Information\n')
    const coverage = noteCoverage(genericOnly, 'We test the training information.')
    expect(coverage.tail_terms).toEqual([])
    expect(coverage).toMatchObject({ covered: false, hits: [] })
  })

  it('needs two specific tail terms or one meaningful term', () => {
    expect(noteCoverage(note, 'The sigmoid appears here.')).toMatchObject({
      covered: true,
      hits: ['sigmoid'],
    })
    expect(noteCoverage(note, 'Sigmoid and cross-entropy loss train logistic regression.')).toMatchObject({
      covered: true,
    })
    const nonMeaningfulTail = longNote(head, '\n## Alpha Beta\n')
    expect(noteCoverage(nonMeaningfulTail, 'Alpha appears.')).toMatchObject({
      covered: false,
      hits: ['alpha'],
    })
    expect(noteCoverage(nonMeaningfulTail, 'Alpha and beta appear.')).toMatchObject({
      covered: true,
      hits: ['alpha', 'beta'],
    })
    expect(coverageIssue(note, 'Probabilistic appears here.')).toContain('matched probabilistic')
  })
})

describe('summary attribution', () => {
  const note = 'Logistic regression has no closed-form solution; it is solved by gradient descent.'
  const generalized = {
    'deepseek user-5': `Every model in this note is the same object — a prediction f(θᵀx) built from a linear combination of features and parameters — and the whole note is the single rule that follows from it: choose f by the task (identity for regression, sigmoid for classification), define a loss that measures how wrong θ is, and then minimize that loss, either exactly via the normal equation or iteratively by gradient descent, on features you may expand (polynomials) and parameters you may penalize (regularization) — always tuning and evaluating on data the model has not seen.`,
    'deepseek user-6': `Every model in this note is the same object — ŷ = f(θᵀx) with a constant feature for the bias — and only two things change: the link f (identity for regression, sigmoid for classification) and the loss that judges θ (MSE, or cross-entropy from maximum likelihood); once θ enters through a convex loss, the best θ is found either in one shot by the normal equation θ = X†y or step by step by θ ← θ − η∇L.`,
    'deepseek user-1': `A single template — ŷ = f(θᵀx) with a constant bias feature — covers both regression (f = identity, squared error) and classification (f = sigmoid, cross-entropy): choose the loss that measures error against the true y, then minimize it, either exactly by the normal equation or iteratively by gradient descent.`,
    'gpt-oss user-7': `The note’s knowledge is unified by the convex MSE loss: any linear‑model problem reduces to minimizing this single bowl‑shaped function, either analytically (normal equation) or iteratively (gradient descent), and extensions (polynomials, regularization) merely reshape the feature space while preserving the same loss‑minimization principle.`,
    'gpt-oss user-3': `The note’s knowledge is unified by the **linear‑in‑θ model**: every method (normal equation, gradient descent, polynomial expansion, regularization) is just a different way of fitting a model that is linear in its parameters.`,
  }
  const attributed = {
    'deepseek user-4': `Every linear model is one function f applied to a linear combination θᵀx, and the whole note follows from that single template: choosing f (identity → linear regression, sigmoid → logistic regression) and choosing the loss (MSE, cross-entropy) fixes the gradient, which fixes whether an exact normal-equation solution exists or only iterative gradient descent; polynomial features and regularization then change only the design matrix X and the loss, never the linearity in θ.`,
    'deepseek user-7': `Every model in this note is a linear model ŷ = f(θᵀx) whose parameters are found by minimizing a loss — MSE for linear regression, cross-entropy for logistic regression — and the single rule that unifies them is that both losses are convex, so the same downhill step θ ← θ − η∇_θL (or the normal equation when f is the identity) reaches the one global minimum.`,
    'deepseek user-2': `Every model in this note is a linear model ŷ = f(θᵀx): pick f (identity for regression, sigmoid for classification), pick a loss that scores θ (MSE or cross-entropy), then find the θ that minimizes it — exactly by the normal equation θ = (XᵀX)⁻¹Xᵀy when f is the identity, or iteratively by gradient descent θ ← θ − η∇L in both cases, with polynomial features, regularization and validation layered on top of that same loop.`,
    'deepseek user-3': `Every model here is one template — a linear score θᵀx pushed through a link function f — and the whole note follows from choosing f and then minimizing a matching loss: f = identity gives linear regression with MSE, solvable in closed form by the normal equation or iteratively by gradient descent, while f = sigmoid gives logistic regression with cross-entropy, which has no closed form and so must be solved by gradient descent; polynomial features and regularization extend both without changing the template.`,
    'glm user-1': `One rule — predict with a linear score θᵀx and pick the loss that matches the task (squared error for regression, cross-entropy for classification), then minimize it either exactly via the normal equation (linear only) or iteratively via gradient descent; polynomial features and regularization control what the linear model can express.`,
    'glm user-2': `One rule holds the whole note together: a linear model predicts f(θᵀx) and is fitted by minimizing a loss over θ — linear regression uses the identity f and MSE (solvable exactly by the normal equation, or iteratively by gradient descent), logistic regression uses the sigmoid f and cross-entropy (gradient descent only), and polynomial features, regularization, and careful validation all modify what goes into or how we trust that same framework.`,
    'glm user-3': `One rule — predict with a linear score θᵀx passed through a function f — yields both models of this note: f = identity gives linear regression (minimize MSE, solvable exactly by the normal equation or iteratively by gradient descent), and f = sigmoid gives logistic regression (minimize cross-entropy, gradient descent only); polynomial features, regularization and careful validation extend and protect both.`,
    'qwen user-1': `Every model here is ŷ = f(θᵀx): a function f applied to the linear score θᵀx. Choosing f sets the loss — identity f gives a real output and MSE, sigmoid f gives a probability and cross-entropy — and both losses are convex, so gradient descent always reaches the global minimum, while only MSE also admits the closed-form normal equation.`,
    'qwen user-2': `Every model in this note is a function f applied to a linear score θᵀx — linear in the parameters — so the choice of f (identity → linear regression, sigmoid → logistic regression) and its matching loss (MSE / cross-entropy) defines the task, while both are optimized the same way: by gradient descent on a convex loss, with the normal equation as a closed-form shortcut for linear regression only. The note also covers polynomial features, regularization, and validation/cross-validation as the ways these models are extended and fairly evaluated.`,
    'qwen user-3': `The whole note is one template: a model is linear in θ, written ŷ = f(θᵀx). Choose f and a matching loss — identity f with MSE for regression, sigmoid f with cross-entropy for classification — then fit θ either by the closed-form normal equation (only when the loss is quadratic) or by gradient descent, which both share.`,
    'deepseek user-3 conditional': `Every linear model is the same object, ŷ = f(θᵀx) with a bias column of ones: linear regression takes f = identity and MSE loss and is solved either by the normal equation θ = (XᵀX)⁻¹Xᵀy, which requires invertible XᵀX and costs O(d³), or by gradient descent, which works even when XᵀX is singular; logistic regression takes f = sigmoid and cross-entropy loss, which has no closed form and is solved only by gradient descent.`,
    'deepseek semicolon continuation': `Linear regression uses MSE and is solved by the normal equation θ = (XᵀX)⁻¹Xᵀy or by gradient descent; the normal equation needs an invertible XᵀX and costs O(d³), while gradient descent works even when XᵀX is singular and for large d but is iterative and needs a learning rate. Logistic regression uses cross-entropy loss and is solved only by gradient descent, since the sigmoid leaves no closed form.`,
    'gpt-oss user-2 conditional': `The note’s knowledge is unified by the principle that **all linear‑parameter models are optimized by minimizing a convex loss, either analytically (normal equation) when the loss is quadratic or iteratively (gradient descent) when the loss is non‑quadratic**.`,
    'gpt-oss user-3 conditional': `The note’s knowledge is unified by the principle that **all linear‑in‑parameters models are trained by minimizing a convex loss (MSE or cross‑entropy) either analytically (normal equation) when the link $f$ is linear, or iteratively (gradient descent) when $f$ is nonlinear**.`,
  }

  it('flags real summaries that generalize a solving method to every model', () => {
    expect(summaryAttributionIssue(generalized['deepseek user-5'], note)).toMatch(
      /offers a solving method to every model/,
    )
    expect(summaryAttributionIssue(generalized['deepseek user-6'], note)).toMatch(
      /names a solving method without the model it applies to/,
    )
    expect(summaryAttributionIssue(generalized['deepseek user-1'], note)).toMatch(
      /offers a solving method to every model/,
    )
    expect(summaryAttributionIssue(generalized['gpt-oss user-7'], note)).toMatch(
      /offers a solving method to every model/,
    )
    expect(summaryAttributionIssue(generalized['gpt-oss user-3'], note)).toMatch(
      /offers a solving method to every model/,
    )
  })

  it('accepts real summaries that name the model range or restrict the method', () => {
    for (const [name, summary] of Object.entries(attributed)) {
      expect(summaryAttributionIssue(summary, note), name).toBeNull()
    }
  })

  it('flags closed-form methods attributed to logistic regression', () => {
    const wrong = [
      'Logistic regression is solved by the normal equation.',
      'Logistic regression only needs the normal equation.',
      'Linear regression and logistic regression are solved by the normal equation or gradient descent.',
      'With the sigmoid link and cross-entropy, θ = X†y gives the optimum.',
      '线性回归和逻辑回归都用正规方程求解。',
    ]
    for (const summary of wrong) {
      expect(summaryAttributionIssue(summary, note), summary).toMatch(
        /attributes a closed-form solving method to logistic regression/,
      )
    }
    expect(summaryAttributionIssue('All models are solved in closed form without iteration.', note)).toMatch(
      /(?:offers a solving method to every model|names a solving method without the model it applies to)/,
    )
  })

  it('removes math formulas and normalizes narrow spaces and hyphens before sentence checks', () => {
    const lectureSummary =
      'Linear\u202fRegression is solved analytically by the normal equation when $X^{\\!T}X$ is invertible; otherwise gradient descent (or regularised normal equation) is used. Logistic\u202fRegression has no closed form, so it is always trained by gradient descent on the cross\u2011entropy loss. Both families share the rule: “fit parameters by minimising a convex loss; use a direct solution when possible, otherwise iterate with gradient descent.”'
    expect(summaryAttributionIssue(lectureSummary, note)).toBeNull()

    for (const formula of ['$$X^{\\!T}X$$', '\\(X^{\\!T}X\\)', '\\[X^{\\!T}X\\]']) {
      const summary = `Linear regression uses the normal equation when ${formula} is invertible. Logistic regression has no closed form.`
      expect(summaryAttributionIssue(summary, note), formula).toBeNull()
    }
  })

  it('accepts negated closed-form statements and contrast clauses', () => {
    expect(
      summaryAttributionIssue('Logistic regression has no closed form and is solved by gradient descent.', note),
    ).toBeNull()
    expect(
      summaryAttributionIssue(
        'Linear regression is solved by the normal equation, while logistic regression uses gradient descent.',
        note,
      ),
    ).toBeNull()
  })

  it('flags every-model summaries whose only is attached to something other than the method scope', () => {
    const wrong = [
      '所有模型都可以用正规方程求解，只有损失不同。',
      'All models are solved with the normal equation; only the loss differs.',
      'All models are solved with the normal equation, only the loss differs.',
    ]
    for (const summary of wrong) {
      expect(summaryAttributionIssue(summary, note), summary).toMatch(
        /offers a solving method to every model|names a solving method without the model it applies to/,
      )
    }
  })

  it('flags a method with no model or restriction in English and Chinese', () => {
    expect(
      summaryAttributionIssue(
        'All linear and logistic regression models are solved either by the normal equation or by gradient descent.',
        note,
      ),
    ).toMatch(/offers a solving method to every model/)
    expect(summaryAttributionIssue('Minimize the loss with the normal equation.', note)).toMatch(
      /names a solving method without the model it applies to/,
    )
    expect(
      summaryAttributionIssue('对每个模型，都可以用正规方程直接求解，或者用梯度下降迭代。', '逻辑回归没有闭式解。'),
    ).toMatch(/names a solving method without the model it applies to/)
    expect(
      summaryAttributionIssue('所有线性回归和逻辑回归问题都可以用正规方程或梯度下降求解。', '逻辑回归没有闭式解。'),
    ).toMatch(/offers a solving method to every model/)
  })

  it('accepts Chinese summaries that restrict the method to a model', () => {
    expect(
      summaryAttributionIssue(
        '线性回归的均方误差有闭式解，可用正规方程直接求解；逻辑回归没有闭式解，只能用梯度下降。',
        '逻辑回归没有闭式解。',
      ),
    ).toBeNull()
    expect(
      summaryAttributionIssue('只有线性回归能用正规方程一步求解，逻辑回归只能用梯度下降。', '逻辑回归没有闭式解。'),
    ).toBeNull()
    expect(
      summaryAttributionIssue('当 f 是恒等函数时可用正规方程，否则用梯度下降。', '逻辑回归没有闭式解。'),
    ).toBeNull()
  })

  it('only checks notes that state a model has no closed form', () => {
    expect(summaryAttributionIssue(generalized['deepseek user-5'], '线性代数：行图与列图。')).toBeNull()
    expect(summaryAttributionIssue(generalized['deepseek user-5'], '')).toBeNull()
    expect(summaryAttributionIssue(generalized['deepseek user-5'], null)).toBeNull()
    expect(summaryAttributionIssue(null, note)).toBeNull()
  })
})

describe('flowReport', () => {
  it('keeps completed steps and the error when a flow fails midway', () => {
    const steps = [{ step: 'vibe-explain', status: 'ok', elapsed_s: 12 }]
    const report = flowReport({ baseUrl: 'http://127.0.0.1:1', pdf: 'x.pdf', note: null, steps, error: 'boom' })
    expect(report).toMatchObject({ steps, error: 'boom', note: null })
    expect(flowReport({ baseUrl: 'b', pdf: 'p', note: { taskId: 't' }, steps: [] })).not.toHaveProperty('error')
  })
})
