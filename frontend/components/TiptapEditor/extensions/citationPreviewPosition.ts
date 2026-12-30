export interface CursorPoint {
  x: number
  y: number
}

export interface BoxSize {
  width: number
  height: number
}

export interface ViewportSize {
  width: number
  height: number
}

const EDGE_PADDING = 12
const CURSOR_OFFSET = 14

/**
 * Compute a floating preview position near the cursor while keeping the box
 * fully inside the viewport.
 */
export function computeCitationPreviewPosition(
  cursor: CursorPoint,
  previewSize: BoxSize,
  viewport: ViewportSize,
): CursorPoint {
  const maxWidth = Math.max(0, viewport.width - EDGE_PADDING * 2)
  const maxHeight = Math.max(0, viewport.height - EDGE_PADDING * 2)
  const width = Math.min(previewSize.width, maxWidth)
  const height = Math.min(previewSize.height, maxHeight)

  let x = cursor.x + CURSOR_OFFSET
  let y = cursor.y + CURSOR_OFFSET

  // Prefer the lower-right side of cursor; flip when overflowing.
  if (x + width > viewport.width - EDGE_PADDING) {
    x = cursor.x - width - CURSOR_OFFSET
  }
  if (y + height > viewport.height - EDGE_PADDING) {
    y = cursor.y - height - CURSOR_OFFSET
  }

  // Clamp to viewport bounds.
  x = Math.max(EDGE_PADDING, Math.min(x, viewport.width - width - EDGE_PADDING))
  y = Math.max(EDGE_PADDING, Math.min(y, viewport.height - height - EDGE_PADDING))

  return { x, y }
}
