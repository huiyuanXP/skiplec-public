import { describe, expect, it } from 'vitest'
import { newNodeId, parseBranch, parseExplanation, storableDiagram, toExplanationBody } from './format.ts'

const DIAGRAM =
  '<diagram><box id="a">Linear score</box><box id="b">MSE loss</box><arrow from="a" to="b"/></diagram>'
const INVALID_DIAGRAM = '<diagram><box id="a">Only one</box></diagram>'

describe('parseExplanation', () => {
  it('reads a single diagram with its summary, title and generated alt text', () => {
    const draft = parseExplanation(
      `<summary>A TLB caches translations.</summary><diagram_title>How a hit works</diagram_title>${DIAGRAM}`,
    )

    expect(draft.summary).toBe('A TLB caches translations.')
    expect(draft.diagram?.title).toBe('How a hit works')
    expect(draft.diagram?.alt).toBe('Linear score → MSE loss')
    expect(draft.diagram?.svg.startsWith('<svg viewBox="0 0 360 ')).toBe(true)
    expect(draft.steps).toEqual([])
    expect(draft.drawing).toBe(false)
  })

  it('keeps the model working notes out of the explanation', () => {
    const draft = parseExplanation(
      `<facts>Logistic regression: gradient descent; no closed form.</facts><summary>S</summary><step term="Linear score">One.</step><step term="MSE loss">Two.</step>${DIAGRAM}`,
    )

    expect(draft.summary).toBe('S')
    expect(JSON.stringify(toExplanationBody(draft, 'm'))).not.toContain('no closed form')
  })

  it('does not read a box name as the diagram title', () => {
    const draft = parseExplanation(
      '<summary>S</summary><diagram><box id="a">First box</box><box id="b">Second box</box><arrow from="a" to="b"/></diagram>',
    )

    expect(draft.diagram?.title).toBe('')
  })

  it('persists a clickable term with each progressive page, even when the slide uses an older plain step', () => {
    const draft = parseExplanation(
      `<summary>S</summary><step term="Cache">Read locally.</step><step>On a miss.</step>${DIAGRAM}`,
    )
    expect(toExplanationBody(draft, 'm')?.steps).toEqual([
      { term: 'Cache', say: 'Read locally.' },
      { say: 'On a miss.' },
    ])
  })

  it('reads whiteboard steps in order', () => {
    const draft = parseExplanation(
      `<summary>S</summary><step>The CPU issues an address.</step><step>The TLB answers.</step><step>On a miss the page table is read.</step>${DIAGRAM}`,
    )

    expect(draft.steps.map((step) => step.say)).toEqual([
      'The CPU issues an address.',
      'The TLB answers.',
      'On a miss the page table is read.',
    ])
  })

  it('shows what has arrived while the answer streams', () => {
    const early = parseExplanation('<summary>A TLB caches')
    expect(early.summary).toBe('')

    const summaryDone = parseExplanation('<summary>A TLB caches translations.</summary><diagram_title>Hit')
    expect(summaryDone.summary).toBe('A TLB caches translations.')
    expect(summaryDone.diagram).toBeNull()
    expect(summaryDone.drawing).toBe(false)

    const drawing = parseExplanation('<summary>S</summary><diagram><box id="a">First')
    expect(drawing.drawing).toBe(true)
    expect(drawing.diagram).toBeNull()
  })

  it('strips leaked chat-template control tokens around a tagged reply', () => {
    const draft = parseExplanation(
      `<|start|>assistant<|channel|>final <|constrain|>summary>S</summary><step>one</step><step>two</step>${DIAGRAM}<|return|>`,
    )
    expect(draft.summary).toBe('S')
    expect(draft.steps.map((step) => step.say)).toEqual(['one', 'two'])
    expect(draft.diagram?.alt).toBe('Linear score → MSE loss')
  })

  it('keeps literal pipe-angle text and only strips known control tokens outside content tags', () => {
    const draft = parseExplanation(
      `<|start|>assistant<summary>GPT-2 ends a document with <|endoftext|>; a <| b |> c</summary><step term="Bayes' rule">Use it.</step>${DIAGRAM}`,
    )
    expect(draft.summary).toBe('GPT-2 ends a document with <|endoftext|>; a <| b |> c')
    expect(draft.steps).toEqual([{ term: "Bayes' rule", say: 'Use it.' }])
  })

  it('decodes escaped entities in tags, steps and box names, and escapes them in the SVG', () => {
    const draft = parseExplanation(
      '<summary>Input &amp; task &lt;x&gt;.</summary><step term="Input &amp; task">A &quot;quoted&quot; step.</step>' +
        '<diagram><box id="a">A &amp; B</box><box id="b">C &lt; D</box><arrow from="a" to="b"/></diagram>',
    )
    expect(draft.summary).toBe('Input & task <x>.')
    expect(draft.steps).toEqual([{ term: 'Input & task', say: 'A "quoted" step.' }])
    expect(draft.diagram?.alt).toBe('A & B → C < D')
    expect(draft.diagram?.svg).toContain('A &amp; B')
    expect(draft.diagram?.svg).toContain('C &lt; D')
  })

  it('ignores code fences and prose around the tags', () => {
    const draft = parseExplanation(`Here you go:
\`\`\`xml
<summary>S</summary>
${DIAGRAM}
\`\`\``)

    expect(draft.summary).toBe('S')
    expect(draft.diagram?.alt).toBe('Linear score → MSE loss')
  })

  it('keeps the summary and steps but drops a diagram that breaks the concept map rules', () => {
    const draft = parseExplanation(
      `<summary>S</summary><step term="A">one</step><step term="B">two</step><diagram_title>T</diagram_title>${INVALID_DIAGRAM}`,
    )
    expect(draft.summary).toBe('S')
    expect(draft.steps).toEqual([{ term: 'A', say: 'one' }, { term: 'B', say: 'two' }])
    expect(draft.diagram).toBeNull()
    expect(draft.diagramIssue).toContain('at least 2 boxes')
    expect(toExplanationBody(draft, 'm')).toMatchObject({
      mode: 'steps',
      summary: 'S',
      diagram: null,
      steps: [{ term: 'A', say: 'one' }, { term: 'B', say: 'two' }],
    })
  })

  it('keeps a compliant concept map', () => {
    const draft = parseExplanation(
      `<summary>S</summary><diagram_title>T</diagram_title>${DIAGRAM}`,
    )
    expect(draft.diagram?.title).toBe('T')
    expect(draft.diagram?.alt).toBe('Linear score → MSE loss')
    expect(draft.diagram?.svg).toContain('<svg viewBox="0 0 360 ')
    expect(draft.diagramIssue).toBeNull()
  })

  it('clamps box pages to the whiteboard page count so the last page shows everything', () => {
    const draft = parseExplanation(
      '<summary>S</summary><step term="A">one</step><step term="B">two</step>' +
        '<diagram><box id="a" page="1">A</box><box id="b" page="9">B</box><box id="c" page="2">C</box>' +
        '<arrow from="a" to="b"/><arrow from="b" to="c"/></diagram>',
    )
    const svg = draft.diagram?.svg ?? ''

    expect(svg.match(/<g data-step="1"><rect/g)).toHaveLength(1)
    expect(svg.match(/<g data-step="2"><rect/g)).toHaveLength(2)
    expect(svg).not.toContain('data-step="9"')
  })

  it('shows every box on the page whose step names it', () => {
    const names = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta']
    const boxes = names
      .map((name, index) => `<box id="b${index}" page="${(index % 3) + 1}">${name}</box>`)
      .join('')
    const arrows = names
      .slice(1)
      .map((_, index) => `<arrow from="b${index}" to="b${index + 1}"/>`)
      .join('')
    const steps = names.map((name, index) => `<step term="${name}">Page ${index + 1}.</step>`).join('')
    const draft = parseExplanation(`<summary>S</summary>${steps}<diagram>${boxes}${arrows}</diagram>`)
    const svg = draft.diagram?.svg ?? ''

    expect(draft.steps.map((step) => step.term)).toEqual(names)
    names.forEach((_, index) => {
      expect(svg.match(new RegExp(`<g data-step="${index + 1}"><rect `, 'g'))).toHaveLength(1)
    })
  })

  it('uses the box label for a step term that matches the box only after normalization', () => {
    const draft = parseExplanation(
      '<summary>S</summary><step term="  normal equation ">One.</step><step term="Other">Two.</step>' +
        '<diagram><box id="a" page="3">Normal equation θ = X†y</box><box id="b">Gradient descent</box>' +
        '<arrow from="a" to="b"/></diagram>',
    )

    expect(draft.steps).toEqual([
      { term: 'Normal equation θ = X†y', say: 'One.' },
      { term: 'Other', say: 'Two.' },
    ])
  })

  it('puts every box and arrow on page 1 when the explanation falls back to a single diagram', () => {
    const draft = parseExplanation(
      '<summary>S</summary><step>Only one step.</step>' +
        '<diagram><box id="a" page="1">A</box><box id="b" page="3">B</box><arrow from="a" to="b"/></diagram>',
    )
    const svg = draft.diagram?.svg ?? ''

    expect(svg.match(/<g data-step="1">/g)).toHaveLength(3)
    expect(svg).not.toContain('data-step="3"')
    expect(toExplanationBody(draft, 'm')?.mode).toBe('draw')
  })
})

describe('toExplanationBody', () => {
  it('stores long model captions within the backend limits without splitting Unicode characters', () => {
    const boxes = Array.from({ length: 12 }, (_, index) => `<box id="b${index}">${'x'.repeat(60)}</box>`).join('')
    const arrows = Array.from({ length: 11 }, (_, index) => `<arrow from="b${index}" to="b${index + 1}"/>`).join('')
    const prompt =
      '<summary>A</summary><diagram_title>' +
      '🎓'.repeat(209) +
      '</diagram_title>' +
      `<diagram>${boxes}${arrows}</diagram>`
    const diagram = toExplanationBody(parseExplanation(prompt), 'test')?.diagram
    expect(diagram?.title).toBe('🎓'.repeat(200))
    expect(diagram?.alt).toHaveLength(500)
  })

  it('stores a whiteboard when there are at least two steps and a diagram', () => {
    const body = toExplanationBody(parseExplanation(`<summary>S</summary><step>a</step><step>b</step>${DIAGRAM}`), 'm1')

    expect(body).toMatchObject({ mode: 'steps', summary: 'S', model: 'm1', steps: [{ say: 'a' }, { say: 'b' }] })
  })

  it('uses steps whenever there are two steps, even without a diagram', () => {
    expect(toExplanationBody(parseExplanation(`<summary>S</summary><step>only</step>${DIAGRAM}`), 'm')).toMatchObject({
      mode: 'draw',
      steps: [],
    })
    expect(toExplanationBody(parseExplanation('<summary>S</summary><step>a</step><step>b</step>'), 'm')).toMatchObject({
      mode: 'steps',
      diagram: null,
      steps: [{ say: 'a' }, { say: 'b' }],
    })
  })

  it('keeps a summary-only explanation and refuses an empty one', () => {
    expect(toExplanationBody(parseExplanation('<summary>S</summary>'), 'm')).toMatchObject({ diagram: null })
    expect(toExplanationBody(parseExplanation('no tags at all'), 'm')).toBeNull()
  })

  it('keeps finished steps from a truncated reply even when the diagram is still open', () => {
    const draft = parseExplanation(
      '<summary>S</summary><step>The first page.</step><step>The second page.</step><diagram><box id="a">A</box>',
    )
    expect(draft.drawing).toBe(true)
    expect(draft.diagram).toBeNull()
    expect(toExplanationBody(draft, 'm', { truncated: true })).toEqual({
      mode: 'steps',
      summary: 'S',
      diagram: null,
      steps: [{ say: 'The first page.' }, { say: 'The second page.' }],
      model: 'm',
      output_truncated: true,
    })
  })

  it('drops a diagram too large to store and caps the step count', () => {
    const many = Array.from({ length: 15 }, (_, i) => `<step>s${i}</step>`).join('')

    expect(storableDiagram({ title: '', alt: '', svg: `<svg>${' '.repeat(24_000)}</svg>` })).toBeNull()
    expect(toExplanationBody(parseExplanation(`<summary>S</summary>${many}${DIAGRAM}`), 'm')?.steps).toHaveLength(7)
  })
})

describe('parseBranch', () => {
  it('reads the answer and an optional diagram without page steps', () => {
    const draft = parseBranch(`<answer>It is **memoryless**.</answer><diagram_title>t</diagram_title>${DIAGRAM}`)

    expect(draft.answer).toBe('It is **memoryless**.')
    expect(draft.diagram?.title).toBe('t')
    expect(draft.diagram?.alt).toBe('Linear score → MSE loss')
    expect(draft.diagram?.svg).toContain('<svg viewBox="0 0 480 ')
    expect(draft.diagram?.svg).not.toContain('data-step')
  })

  it('keeps the answer but drops a diagram that breaks the concept map rules', () => {
    const draft = parseBranch(
      `<answer>It is **memoryless**.</answer><diagram_title>T</diagram_title>${INVALID_DIAGRAM}`,
    )
    expect(draft.answer).toBe('It is **memoryless**.')
    expect(draft.diagram).toBeNull()
    expect(draft.diagramIssue).toContain('at least 2 boxes')
  })

  it('keeps a compliant branch diagram', () => {
    const draft = parseBranch(`<answer>Short.</answer>${DIAGRAM}`)
    expect(draft.diagram?.alt).toBe('Linear score → MSE loss')
    expect(draft.diagram?.svg).toContain('<svg viewBox="0 0 480 ')
    expect(draft.diagramIssue).toBeNull()
  })

  it('takes the whole reply as the answer when the tags are missing', () => {
    expect(parseBranch('Just a plain reply.').answer).toBe('Just a plain reply.')
  })

  it('keeps the partial answer inside an unclosed tag only when the reply was truncated', () => {
    expect(parseBranch('<answer>Half an answer', { truncated: true }).answer).toBe('Half an answer')
    expect(parseBranch('<answer>Half an answer').answer).toBe('')
  })

  it('keeps literal less-than text and everything after it in an answer', () => {
    expect(parseBranch('When x<y and y>z we stop.').answer).toBe('When x<y and y>z we stop.')
    expect(parseBranch('若 i<n，则继续循环。\n\n第二段很重要。').answer).toBe('若 i<n，则继续循环。\n\n第二段很重要。')
    expect(parseBranch('<answer>If a<b the loop runs on.</answer>').answer).toBe('If a<b the loop runs on.')
  })

  it('keeps markdown entities undecoded in answers and feedback for the renderer', () => {
    expect(parseBranch('<answer>The &lt;script&gt; element and more.</answer>').answer).toBe(
      'The &lt;script&gt; element and more.',
    )
    expect(parseExplanation('<summary>Input &amp; task.</summary>').summary).toBe('Input & task.')
  })

  it('drops a half-written tag at the truncated end of an answer without decoding its markdown', () => {
    expect(parseBranch('<answer>Input &amp; task<answ', { truncated: true }).answer).toBe('Input &amp; task')
    expect(parseBranch('<answer>If a<b the loop runs', { truncated: true }).answer).toBe('If a<b the loop runs')
  })

  it('keeps a complete answer that ends with a possible partial tag prefix', () => {
    expect(parseBranch('The model ends with a<s').answer).toBe('The model ends with a<s')
    expect(parseBranch('Use a <b tag').answer).toBe('Use a <b tag')
  })

  it('keeps a snippet with < inside the truncated answer', () => {
    expect(parseBranch('<answer>If a<b the loop runs', { truncated: true }).answer).toBe('If a<b the loop runs')
  })

  it('reads step attributes that contain > without losing the step', () => {
    const draft = parseExplanation(
      `<summary>S</summary><step term="x > 0">When x is positive.</step><step term="p->next">Follow the pointer.</step>${DIAGRAM}`,
    )
    expect(draft.steps).toEqual([
      { term: 'x > 0', say: 'When x is positive.' },
      { term: 'p->next', say: 'Follow the pointer.' },
    ])
  })

  it('keeps an out-of-range numeric entity as literal text instead of throwing', () => {
    const draft = parseExplanation('<summary>Value &#9999999; stays.</summary>')
    expect(draft.summary).toBe('Value &#9999999; stays.')
  })

  it('reads literal less-than and entities in plain-text fields only', () => {
    const draft = parseExplanation('<summary>i<n &amp;&gt; 0 &#x3c; ok</summary>')
    expect(draft.summary).toBe('i<n &> 0 < ok')
  })
})


describe('newNodeId', () => {
  it('makes ids the server accepts', () => {
    expect(newNodeId()).toMatch(/^[a-z0-9]{6,32}$/)
    expect(newNodeId()).not.toBe(newNodeId())
  })
})
