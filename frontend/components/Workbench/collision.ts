import { pointerWithin, rectIntersection, type CollisionDetection } from '@dnd-kit/core'

const isHalf = (id: string | number): boolean => String(id).startsWith('half:')
const isIcon = (id: string | number): boolean => String(id).startsWith('icon:')

/** Order of the drop targets under a drag: a panel half first, then an icon, then a whole rail. */
const rank = (id: string | number): number =>
  isHalf(id) ? 0 : isIcon(id) || String(id).startsWith('panel:') ? 1 : 2

/**
 * The targets a drag lands on, in order.
 *
 * A half asks the reader to aim at one of two halves of a panel, so it only takes part while the
 * pointer is inside it. The rectangle fallback, used when the pointer sits outside every target,
 * leaves halves out: overlapping a panel is not the same as aiming at one of its halves.
 */
export const dropCollision: CollisionDetection = (args) => {
  const within = pointerWithin(args)
  const hits = within.length > 0 ? within : rectIntersection(args).filter((hit) => !isHalf(hit.id))
  return [...hits].sort((a, b) => rank(a.id) - rank(b.id))
}
