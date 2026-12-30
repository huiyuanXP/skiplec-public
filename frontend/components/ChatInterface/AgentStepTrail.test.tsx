import { testChineseErrors, testLocale } from '@/test/localeI18n'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { AgentStepTrail } from './AgentStepTrail'

vi.mock('react-i18next', () => ({
  useTranslation: () => testLocale ?? ({
    t: (key: string, options?: Record<string, unknown>) => key.replace('N', String(options?.count ?? 'N')),
  }),
}))

describe('AgentStepTrail', () => {
  it('collapses a finished trail and expands it into labelled steps with their findings', () => {
    render(
      <AgentStepTrail
        steps={[
          { kind: 'note', id: 'note-1', text: 'Let me check the transcript.' },
          {
            kind: 'tool',
            id: 'call-1',
            tool: 'read_current_document',
            status: 'done',
            query: 'entropy',
            sources: ['markdown', 'transcript'],
            found: { count: 3, labels: ['p.4', 'p.7'], truncated: true },
          },
          {
            kind: 'tool',
            id: 'call-2',
            tool: 'read_current_document',
            status: 'error',
            query: 'missing',
            error: 'Document not found',
          },
        ]}
      />,
    )

    const toggle = screen.getByRole('button', { name: /3 agent steps/ })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Read current document')).not.toBeInTheDocument()

    fireEvent.click(toggle)

    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('Let me check the transcript.')).toBeInTheDocument()
    expect(screen.getAllByText('Read current document')).toHaveLength(2)
    expect(screen.getByText('“entropy” — Note text · Transcript')).toBeInTheDocument()
    expect(screen.getByText(/Found 3 passages/)).toHaveTextContent('Found 3 passages · p.4, p.7 (truncated)')
    expect(screen.getByText('Document not found')).toBeInTheDocument()
  })

  testChineseErrors('shows the tool failure', (error, expected) => {
    render(
      <AgentStepTrail live steps={[{ kind: 'tool', id: 'call', tool: 'get_page_text', status: 'error', error }]} />,
    )
    expect(screen.getByText(expected)).toBeVisible()
  })

  it('starts open while the reply is live', () => {
    render(
      <AgentStepTrail
        live
        steps={[{ kind: 'tool', id: 'call-1', tool: 'read_current_document', status: 'running', query: 'entropy' }]}
      />,
    )

    expect(screen.getByRole('button', { name: /1 agent steps/ })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('Read current document')).toBeInTheDocument()
  })
})
