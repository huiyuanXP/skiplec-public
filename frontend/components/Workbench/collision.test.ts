import { describe, expect, it } from 'vitest'
import type { CollisionDetection, UniqueIdentifier } from '@dnd-kit/core'
import { dropCollision } from './collision'

type Box = { top: number; left: number; width: number; height: number; right: number; bottom: number }

const box = (top: number, left: number, width: number, height: number): Box => ({
  top,
  left,
  width,
  height,
  right: left + width,
  bottom: top + height,
})

/** Every target sits on top of the dragged tile, as the halves of a panel do under a pointer. */
const overlapping = box(0, 0, 200, 200)

const args = (ids: string[], pointer: { x: number; y: number } | null): Parameters<CollisionDetection>[0] => {
  const rects = new Map<string, Box>(ids.map((id) => [id, overlapping]))
  return {
    active: { id: 'icon:notes', data: { current: {} }, rect: { current: box(0, 0, 40, 40) } },
    collisionRect: box(0, 0, 40, 40),
    droppableRects: rects,
    droppableContainers: ids.map((id) => ({
      id: id as UniqueIdentifier,
      data: { current: {} },
      disabled: false,
      node: { current: null },
    })),
    pointerCoordinates: pointer,
  } as unknown as Parameters<CollisionDetection>[0]
}

const idsOf = (hits: ReturnType<CollisionDetection>) => hits.map((hit) => String(hit.id))

describe('dropCollision', () => {
  it('prefers the panel half under the pointer', () => {
    const hits = dropCollision(args(['slot:right', 'icon:chat', 'half:vibe:first'], { x: 50, y: 20 }))
    expect(idsOf(hits)).toEqual(['half:vibe:first', 'icon:chat', 'slot:right'])
  })

  it('leaves a half out of the rectangle fallback', () => {
    const hits = dropCollision(args(['slot:right', 'icon:chat', 'half:vibe:first'], null))
    expect(idsOf(hits)).toEqual(['icon:chat', 'slot:right'])
  })

  it('keeps a rail as the target when it is the only one under the pointer', () => {
    const hits = dropCollision(args(['slot:top'], { x: 50, y: 20 }))
    expect(idsOf(hits)).toEqual(['slot:top'])
  })

  it('ranks a panel title target with an icon below a panel half', () => {
    const hits = dropCollision(args(['slot:right', 'panel:chat', 'half:vibe:first'], { x: 50, y: 20 }))
    expect(idsOf(hits)).toEqual(['half:vibe:first', 'panel:chat', 'slot:right'])
  })
})
