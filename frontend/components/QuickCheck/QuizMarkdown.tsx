import { memo } from 'react'
import { MarkdownRenderer } from '@/components/MarkdownRenderer'
import { API_BASE_URL } from '@/services/api'
import { quizMarkdownSource } from './quizMarkdownSource'

interface QuizMarkdownProps {
  content: string
  taskId: string
  /** Show links as their text, for Markdown placed inside a control's label. */
  plainLinks?: boolean
}

/** Model-written text, rendered like the note: sanitized, with math. */
export const QuizMarkdown = memo(function QuizMarkdown({ content, taskId, plainLinks = false }: QuizMarkdownProps) {
  return (
    <MarkdownRenderer
      content={quizMarkdownSource(content, plainLinks)}
      baseImagePath={`${API_BASE_URL}/html_notes/task/${taskId}/file/`}
      className="quiz-markdown min-w-0"
    />
  )
})
