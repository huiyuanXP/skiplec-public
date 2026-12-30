import type { RegenerateStepwiseMessage, StreamingNoteMessage } from '../../services/api'
import type { ChapterStreamState } from '../../types'

type ChapterStreamMessage = StreamingNoteMessage | RegenerateStepwiseMessage

/** Message types that carry chaptered-mode state. */
export function isChapterStreamMessage(msg: { type: string }): boolean {
  return msg.type === 'outline' || msg.type === 'chapter_text' || msg.type === 'chapter_done' || msg.type === 'stage'
}

/**
 * Apply one chaptered-mode SSE message to the chapter state.
 * `outline` creates the state; `chapter_text` replaces that chapter's draft
 * with the full snapshot (drafts may shrink after a rewrite); `chapter_done`
 * sets the final status and count; `stage` records merge/repair.
 * Messages for unknown chapters, or before an outline, leave the state unchanged.
 */
export function applyChapterStreamMessage(
  state: ChapterStreamState | undefined,
  msg: ChapterStreamMessage,
): ChapterStreamState | undefined {
  if (msg.type === 'outline') {
    return {
      lectureTitle: msg.lecture_title ?? '',
      stage: null,
      chapters: (msg.chapters ?? []).map((c) => ({
        id: c.id,
        title: c.title,
        summary: c.summary,
        maxChars: c.max_chars,
        text: '',
        chars: 0,
        status: 'generating',
        rewriteRounds: 0,
      })),
    }
  }
  if (!state) return state
  if (msg.type === 'stage' && msg.stage) {
    return { ...state, stage: msg.stage }
  }
  if (msg.type !== 'chapter_text' && msg.type !== 'chapter_done') return state
  if (!state.chapters.some((c) => c.id === msg.chapter_id)) return state
  return {
    ...state,
    chapters: state.chapters.map((c) => {
      if (c.id !== msg.chapter_id) return c
      if (msg.type === 'chapter_text') {
        const text = msg.text ?? ''
        return { ...c, text, chars: msg.chars ?? text.length }
      }
      return {
        ...c,
        status: msg.status === 'fallback' ? 'fallback' : 'done',
        chars: msg.chars ?? c.chars,
        rewriteRounds: msg.rewrite_rounds ?? c.rewriteRounds,
      }
    }),
  }
}

export function chapterStreamTotalChars(state: ChapterStreamState): number {
  return state.chapters.reduce((sum, c) => sum + c.chars, 0)
}
