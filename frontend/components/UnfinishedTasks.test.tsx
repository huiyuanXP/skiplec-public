import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { GeneratingNote } from '../types'
import { UnfinishedTasks } from './UnfinishedTasks'

describe('UnfinishedTasks', () => {
  it('shows why a file stopped uploading while the card waits for Retry', () => {
    const task: GeneratingNote = {
      id: 'card',
      taskId: '',
      taskFolder: 'folder',
      title: 'Linear algebra',
      content: '',
      status: 'generating',
      createdAt: new Date(),
      stages: [
        {
          name: 'slides',
          label: 'Slides',
          status: 'uploading',
          progress: 40,
          fileUploads: [
            { fileName: 'a.pdf', status: 'completed', progress: 100 },
            { fileName: 'b.pdf', status: 'error', progress: 0, errorMessage: 'File size exceeds maximum allowed (5 GB)' },
          ],
        },
      ],
    }

    render(<UnfinishedTasks tasks={[task]} />)

    expect(screen.getByRole('button', { name: /Linear algebra.*File size exceeds maximum allowed/ })).toBeInTheDocument()
  })

  it('shows a pending enrichment card as ready to continue enriching', () => {
    const task: GeneratingNote = {
      id: 'card',
      taskId: '',
      taskFolder: 'folder',
      title: 'Linear algebra',
      content: '',
      status: 'pending',
      createdAt: new Date(),
      enrichment: true,
      canGenerateNote: false,
      stages: [
        { name: 'recording', label: 'Recording', status: 'completed', progress: 100, taskId: 'recording-1' },
        { name: 'note', label: 'Enrich note', status: 'pending', progress: 0 },
      ],
    }

    render(<UnfinishedTasks tasks={[task]} />)

    expect(screen.getByText('Recording transcribed. Ready to enrich the note.')).toBeInTheDocument()
    expect(screen.queryByText('Awaiting note')).not.toBeInTheDocument()
  })
})
