import { createPortal } from 'react-dom'
import type { SelectionBox } from './noteBlockSelection'
import type { NoteBlockMarqueeState } from './useNoteToolGesture'

// Keeps the outline clear of the block's first and last glyphs.
const BLOCK_OUTSET = 4

function place(box: SelectionBox, frame: SelectionBox) {
  return {
    left: box.left - frame.left,
    top: box.top - frame.top,
    width: box.right - box.left,
    height: box.bottom - box.top,
  }
}

/** The box being drawn and the blocks it reaches, painted over the note without touching its DOM. */
export function NoteBlockMarquee({ marquee }: { marquee: NoteBlockMarqueeState | null }): JSX.Element | null {
  if (!marquee) return null
  const { frame, box, blocks } = marquee
  return createPortal(
    <div
      aria-hidden="true"
      data-testid="note-block-marquee"
      className="pointer-events-none fixed z-[84] overflow-hidden"
      style={{ left: frame.left, top: frame.top, width: frame.right - frame.left, height: frame.bottom - frame.top }}
    >
      {blocks.map((block, index) => (
        <div
          key={index}
          data-marquee-block
          className="absolute rounded-md bg-foreground/[0.06] ring-1 ring-foreground/40"
          style={place(
            {
              left: block.left - BLOCK_OUTSET,
              right: block.right + BLOCK_OUTSET,
              top: block.top,
              bottom: block.bottom,
            },
            frame,
          )}
        />
      ))}
      <div className="absolute rounded-sm border border-dashed border-foreground/60" style={place(box, frame)} />
    </div>,
    document.body,
  )
}
