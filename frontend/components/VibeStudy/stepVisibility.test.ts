import { describe, expect, it } from 'vitest'
import { applyStepVisibility, parseStepRange, sayOpacity } from './stepVisibility'

describe('parseStepRange', () => {
  it('reads a single page and a range', () => {
    expect(parseStepRange('2')).toEqual({ from: 2, to: Infinity })
    expect(parseStepRange('2-3')).toEqual({ from: 2, to: 3 })
    expect(parseStepRange(' 4 - 4 ')).toEqual({ from: 4, to: 4 })
  })

  it('rejects anything else', () => {
    expect(parseStepRange('')).toBeNull()
    expect(parseStepRange('two')).toBeNull()
    expect(parseStepRange('3-')).toBeNull()
  })
})

describe('sayOpacity', () => {
  it('shows the narration on its page, fades it afterwards and hides it before', () => {
    expect(sayOpacity(3, 2)).toBe(0)
    expect(sayOpacity(3, 3)).toBe(1)
    expect(sayOpacity(3, 4)).toBeLessThan(1)
    expect(sayOpacity(3, 4)).toBeGreaterThan(0)
  })
})

describe('applyStepVisibility', () => {
  function opacities(page: number) {
    const root = document.createElement('div')
    root.innerHTML = `<svg>
      <g id="always"></g><g id="from2" data-step="2"></g><g id="ring" data-step="3-3"></g>
      <g id="say1" data-say="1"></g><g id="say3" data-say="3"></g></svg>`
    applyStepVisibility(root, page)
    const read = (id: string) => (root.querySelector(`#${id}`) as SVGElement).style.opacity
    return { from2: read('from2'), ring: read('ring'), say1: read('say1'), say3: read('say3'), always: read('always') }
  }

  it('reveals things from their page and drops a one-page highlight afterwards', () => {
    expect(opacities(1)).toMatchObject({ always: '', from2: '0', ring: '0', say1: '1', say3: '0' })
    expect(opacities(2)).toMatchObject({ from2: '1', ring: '0' })
    expect(opacities(3)).toMatchObject({ from2: '1', ring: '1', say3: '1' })
    expect(opacities(4)).toMatchObject({ from2: '1', ring: '0' })
  })

  it('fades the narration of earlier pages', () => {
    const page3 = opacities(3)

    expect(Number(page3.say1)).toBeGreaterThan(0)
    expect(Number(page3.say1)).toBeLessThan(1)
  })

  it('keeps the intersection of narration and reveal ranges out of reach until it is shown', () => {
    const root = document.createElement('div')
    root.innerHTML = '<svg><g data-step="3-4" data-say="2"><text>Result</text></g></svg>'
    const item = root.querySelector('g')
    applyStepVisibility(root, 2)
    expect(item).toHaveAttribute('aria-hidden', 'true')
    expect(item).toHaveStyle({ visibility: 'hidden' })
    applyStepVisibility(root, 3)
    expect(item).not.toHaveAttribute('aria-hidden')
    expect(item?.style.opacity).toBe('0.28')
    applyStepVisibility(root, 5)
    expect(item).toHaveAttribute('aria-hidden', 'true')
  })
})
