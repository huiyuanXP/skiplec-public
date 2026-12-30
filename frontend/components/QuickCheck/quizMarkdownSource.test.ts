import { describe, expect, it } from 'vitest'
import { quizMarkdownSource } from './quizMarkdownSource'

describe('quizMarkdownSource', () => {
  it('keeps a blank literal in prose and draws it inside math', () => {
    expect(quizMarkdownSource('0.1 × ____。')).toBe('0.1 × \\_\\_\\_\\_。')
    expect(quizMarkdownSource('____')).toBe('\\_\\_\\_\\_')
    expect(quizMarkdownSource('$x = ____$')).toBe('$x = \\underline{\\qquad}$')
  })

  it('leaves code and subscripts as written', () => {
    expect(quizMarkdownSource('`a ____ b` and $x_i$')).toBe('`a ____ b` and $x_i$')
  })

  it('shows links as text where asked', () => {
    expect(quizMarkdownSource('see [the TLB](https://example.com)', true)).toBe('see the TLB')
  })
})
