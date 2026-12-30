import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { AdminNoteViewer } from './AdminNoteViewer'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

describe('AdminNoteViewer', () => {
  it('keeps video citations non-interactive in the read-only viewer', async () => {
    render(
      <AdminNoteViewer
        username="user"
        taskId="task-1"
        loading={false}
        content={{
          format: 'markdown',
          content:
            'Watch <span data-video-citation="" data-time="90" data-label="Intro" data-video="lecture.mp4"></span> now',
        }}
      />,
    )

    expect(await screen.findByText('Intro')).toBeInTheDocument()
    expect(screen.queryAllByRole('button', { name: /Jump to .* in video/ })).toHaveLength(0)
  })
})
