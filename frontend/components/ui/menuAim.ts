export interface Point {
  x: number
  y: number
}

export interface Box {
  left: number
  top: number
  right: number
  bottom: number
}

export const MENU_AIM_SLACK_PX = 8

/**
 * Whether the pointer's last movement is heading toward the submenu on the side it sits.
 * The pointer keeps the open submenu while its ray reaches the submenu's near edge between
 * the vertically widened corners.
 */
export function isAimingAtSubmenu(previous: Point | null, current: Point, submenu: Box): boolean {
  if (!previous) return false
  const deltaX = current.x - previous.x
  if (deltaX === 0) return false
  const nearEdgeX = submenu.left >= current.x ? submenu.left : submenu.right
  const toEdgeX = nearEdgeX - current.x
  if (toEdgeX === 0 || Math.sign(toEdgeX) !== Math.sign(deltaX)) return false
  const scale = toEdgeX / deltaX
  if (scale <= 0) return false
  const aimY = current.y + (current.y - previous.y) * scale
  return aimY >= submenu.top - MENU_AIM_SLACK_PX && aimY <= submenu.bottom + MENU_AIM_SLACK_PX
}
