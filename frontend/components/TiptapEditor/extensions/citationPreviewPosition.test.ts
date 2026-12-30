import { describe, expect, it } from 'vitest'
import { computeCitationPreviewPosition } from './citationPreviewPosition'

describe('computeCitationPreviewPosition', () => {
  it('places preview to the lower-right when there is enough room', () => {
    const pos = computeCitationPreviewPosition(
      { x: 200, y: 200 },
      { width: 280, height: 220 },
      { width: 1200, height: 800 },
    )

    expect(pos).toEqual({ x: 214, y: 214 })
  })

  it('flips preview to the left and up when near bottom-right edge', () => {
    const pos = computeCitationPreviewPosition(
      { x: 1180, y: 780 },
      { width: 280, height: 220 },
      { width: 1200, height: 800 },
    )

    expect(pos).toEqual({ x: 886, y: 546 })
  })

  it('clamps preview inside viewport for oversized previews', () => {
    const pos = computeCitationPreviewPosition(
      { x: 8, y: 8 },
      { width: 2000, height: 2000 },
      { width: 1000, height: 700 },
    )

    expect(pos).toEqual({ x: 12, y: 12 })
  })
})
