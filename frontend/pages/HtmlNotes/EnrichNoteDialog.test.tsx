import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'
import { EnrichNoteDialog } from './EnrichNoteDialog'

vi.mock('react-i18next', () => import('@/test/localeI18n'))
const auth = vi.hoisted(() => ({ local: true }))
const mockGetTranscriptionSettings = vi.hoisted(() => vi.fn())
vi.mock('../../contexts/AuthContext', () => ({
  get IS_LOCAL_AUTH_MODE() {
    return auth.local
  },
}))
vi.mock('../../services/api', () => ({
  apiService: { getTranscriptionSettings: () => mockGetTranscriptionSettings() },
}))
vi.mock('../../components/UserModelSelector', () => ({
  UserModelSelector: () => <button type="button">Model</button>,
}))
const defaults = vi.hoisted(() => vi.fn())
vi.mock('../../contexts/ModelDefaultsContext', () => ({ useOptionalModelDefaults: defaults }))
const catalog = vi.hoisted(() => ({
  status: 'ready' as const,
  error: null,
  refresh: async () => undefined,
  sources: [
    {
      source: 'lecture-endpoint',
      provider_id: 'pi',
      endpoint_id: 'lecture-endpoint',
      label: 'Lecture Endpoint',
      kind: 'endpoint' as 'endpoint' | 'agent',
      driver: 'openai_chat',
      is_default: true,
      usable: true,
      code: '',
      reason: '',
      models: [{ id: 'lecture-model', label: 'Lecture Model', thinking_options: [], blocked: {} }],
    },
  ],
}))
vi.mock('../../contexts/ModelCatalogContext', () => ({
  useModelCatalog: () => catalog,
  useOptionalModelCatalog: () => catalog,
}))

beforeEach(() => {
  auth.local = true
  mockGetTranscriptionSettings.mockReset().mockResolvedValue({ settings: null, issue: null })
  defaults.mockReturnValue({
    defaults: { note_generation: { model: 'lecture-model', endpoint_id: 'lecture-endpoint' } },
  })
})

it('validates dropped recordings and submits the selected file and model', async () => {
  const user = userEvent.setup()
  const onConfirm = vi.fn()
  render(<EnrichNoteDialog isOpen onClose={vi.fn()} onConfirm={onConfirm} />)
  const input = screen.getByLabelText('Lecture recording')
  const submit = screen.getByRole('button', { name: 'Enrich note' })
  expect(submit).toBeDisabled()
  fireEvent.drop(input, { dataTransfer: { files: [new File(['bad'], 'slides.pdf')] } })
  expect(screen.getByRole('alert')).toHaveTextContent('Choose an audio or video file')
  expect(submit).toBeDisabled()
  const recording = new File(['audio'], 'lecture.MP3')
  fireEvent.drop(input, { dataTransfer: { files: [recording] } })
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByText('lecture.MP3')).toBeVisible()
  await user.click(submit)
  expect(onConfirm).toHaveBeenCalledWith(recording, 'lecture-model', 'lecture-endpoint')
})

it('accepts a recording from the file picker and allows dismissal without submitting', async () => {
  const user = userEvent.setup()
  const onConfirm = vi.fn()
  const onClose = vi.fn()
  render(<EnrichNoteDialog isOpen onClose={onClose} onConfirm={onConfirm} />)
  await user.upload(screen.getByLabelText('Lecture recording'), new File(['audio'], 'lecture.wav'))
  expect(screen.getByText('lecture.wav')).toBeVisible()
  await user.keyboard('{Escape}')
  expect(onClose).toHaveBeenCalledOnce()
  expect(onConfirm).not.toHaveBeenCalled()
})

it('explains a failed default model read and blocks submission even with a recording', async () => {
  const user = userEvent.setup()
  const refreshDefaults = vi.fn()
  defaults.mockReturnValue({ defaults: null, loading: false, error: 'defaults unavailable', refreshDefaults })
  render(<EnrichNoteDialog isOpen onClose={vi.fn()} onConfirm={vi.fn()} />)
  await user.upload(screen.getByLabelText('Lecture recording'), new File(['audio'], 'lecture.wav'))
  expect(screen.getByText('lecture.wav')).toBeVisible()
  expect(screen.getByRole('alert')).toHaveTextContent('Choose a model or retry.')
  expect(screen.getByRole('button', { name: 'Enrich note' })).toBeDisabled()
  await user.click(screen.getByRole('button', { name: 'Retry' }))
  expect(refreshDefaults).toHaveBeenCalledOnce()
})

it('shows the transcription setup issue and disables enrichment until it is fixed', async () => {
  mockGetTranscriptionSettings.mockResolvedValue({
    settings: null,
    issue: {
      code: 'not_configured',
      message: 'Transcription is not set up. Choose a connection and model in Settings → Models → Transcription.',
    },
  })
  const user = userEvent.setup()
  const onConfirm = vi.fn()
  render(<EnrichNoteDialog isOpen onClose={vi.fn()} onConfirm={onConfirm} />)

  const notice = await screen.findByRole('alert')
  expect(notice).toHaveTextContent('Transcription is not set up. Choose a connection and model in Settings → Models → Transcription.')
  const link = screen.getByRole('link', { name: 'Set up transcription' })
  expect(link).toHaveAttribute('href', '/setting?section=models#transcription')
  expect(link).toHaveAttribute('target', '_blank')

  await user.upload(screen.getByLabelText('Lecture recording'), new File(['audio'], 'lecture.wav'))
  expect(screen.getByText('lecture.wav')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Enrich note' })).toBeDisabled()
  expect(onConfirm).not.toHaveBeenCalled()
})

it('blocks enrichment while the transcription check is pending', async () => {
  const pending = Promise.withResolvers<{ settings: null; issue: null }>()
  mockGetTranscriptionSettings.mockReturnValueOnce(pending.promise)
  const user = userEvent.setup()
  const onConfirm = vi.fn()
  render(<EnrichNoteDialog isOpen onClose={vi.fn()} onConfirm={onConfirm} />)
  await user.upload(screen.getByLabelText('Lecture recording'), new File(['audio'], 'lecture.wav'))
  const submit = screen.getByRole('button', { name: 'Enrich note' })
  expect(submit).toBeDisabled()
  expect(screen.getByRole('status')).toHaveTextContent('Checking the transcription settings.')
  fireEvent.click(submit)
  expect(onConfirm).not.toHaveBeenCalled()

  await act(async () => {
    pending.resolve({ settings: null, issue: null })
  })
  await waitFor(() => expect(submit).toBeEnabled())
})

it('blocks enrichment when the transcription check fails, keeps the file and recovers on Retry', async () => {
  mockGetTranscriptionSettings.mockRejectedValueOnce(new Error('offline'))
  const user = userEvent.setup()
  const onConfirm = vi.fn()
  render(<EnrichNoteDialog isOpen onClose={vi.fn()} onConfirm={onConfirm} />)
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not check the transcription settings.')
  await user.upload(screen.getByLabelText('Lecture recording'), new File(['audio'], 'lecture.wav'))
  expect(screen.getByText('lecture.wav')).toBeVisible()
  const submit = screen.getByRole('button', { name: 'Enrich note' })
  expect(submit).toBeDisabled()
  fireEvent.click(submit)
  expect(onConfirm).not.toHaveBeenCalled()

  await user.click(screen.getByRole('button', { name: 'Retry' }))
  await waitFor(() => expect(submit).toBeEnabled())
  expect(screen.queryByText('Could not check the transcription settings.')).not.toBeInTheDocument()
  expect(screen.getByText('lecture.wav')).toBeVisible()
  await user.click(submit)
  expect(onConfirm).toHaveBeenCalledWith(
    expect.objectContaining({ name: 'lecture.wav' }),
    'lecture-model',
    'lecture-endpoint',
  )
})

it('keeps the last transcription conclusion when a focus refresh fails', async () => {
  const user = userEvent.setup()
  const onConfirm = vi.fn()
  render(<EnrichNoteDialog isOpen onClose={vi.fn()} onConfirm={onConfirm} />)
  await user.upload(screen.getByLabelText('Lecture recording'), new File(['audio'], 'lecture.wav'))
  const submit = screen.getByRole('button', { name: 'Enrich note' })
  await waitFor(() => expect(submit).toBeEnabled())

  mockGetTranscriptionSettings.mockRejectedValueOnce(new Error('offline'))
  act(() => {
    window.dispatchEvent(new Event('focus'))
  })
  await waitFor(() => expect(mockGetTranscriptionSettings).toHaveBeenCalledTimes(2))
  await act(async () => {})
  expect(submit).toBeEnabled()
  expect(screen.queryByText('Could not check the transcription settings.')).not.toBeInTheDocument()
})

it('disables Enrich note while onConfirm waits', async () => {
  const pending = Promise.withResolvers<void>()
  const onConfirm = vi.fn(() => pending.promise)
  const user = userEvent.setup()
  render(<EnrichNoteDialog isOpen onClose={vi.fn()} onConfirm={onConfirm} />)
  await user.upload(screen.getByLabelText('Lecture recording'), new File(['audio'], 'lecture.wav'))
  const submit = screen.getByRole('button', { name: 'Enrich note' })
  await waitFor(() => expect(submit).toBeEnabled())

  await user.click(submit)
  expect(onConfirm).toHaveBeenCalledOnce()
  expect(submit).toBeDisabled()

  await act(async () => {
    pending.resolve()
    await Promise.resolve()
  })
  await waitFor(() => expect(submit).toBeDisabled())
})

it('keeps the chosen recording and shows the error when onConfirm rejects', async () => {
  const error = 'Could not save the open note. Save it, then try again.'
  const onConfirm = vi
    .fn()
    .mockRejectedValueOnce(new Error(error))
    .mockResolvedValueOnce(undefined)
  const user = userEvent.setup()
  render(<EnrichNoteDialog isOpen onClose={vi.fn()} onConfirm={onConfirm} />)
  await user.upload(screen.getByLabelText('Lecture recording'), new File(['audio'], 'lecture.wav'))
  const submit = screen.getByRole('button', { name: 'Enrich note' })
  await waitFor(() => expect(submit).toBeEnabled())

  await user.click(submit)
  expect(await screen.findByRole('alert')).toHaveTextContent(error)
  expect(screen.getByText('lecture.wav')).toBeVisible()
  expect(submit).toBeEnabled()
  expect(onConfirm).toHaveBeenCalledTimes(1)

  await user.click(submit)
  expect(onConfirm).toHaveBeenCalledTimes(2)
})

it('locks closing while onConfirm waits, then keeps the recording and allows cancel or retry after it fails', async () => {
  const pending = Promise.withResolvers<void>()
  const error = 'Could not save the open note. Save it, then try again.'
  const onClose = vi.fn()
  const onConfirm = vi
    .fn()
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(undefined)
  const user = userEvent.setup()
  render(<EnrichNoteDialog isOpen onClose={onClose} onConfirm={onConfirm} />)
  await user.upload(screen.getByLabelText('Lecture recording'), new File(['audio'], 'lecture.wav'))
  const submit = screen.getByRole('button', { name: 'Enrich note' })
  await waitFor(() => expect(submit).toBeEnabled())

  await user.click(submit)
  expect(onConfirm).toHaveBeenCalledOnce()

  const closeButton = screen.getByRole('button', { name: 'Close' })
  const cancelButton = screen.getByRole('button', { name: 'Cancel' })
  expect(closeButton).toBeDisabled()
  expect(cancelButton).toBeDisabled()
  fireEvent.click(closeButton)
  fireEvent.click(screen.getByRole('presentation'))
  await user.keyboard('{Escape}')
  fireEvent.click(cancelButton)
  expect(onClose).not.toHaveBeenCalled()

  await act(async () => {
    pending.reject(new Error(error))
    await Promise.resolve()
  })
  expect(await screen.findByRole('alert')).toHaveTextContent(error)
  expect(screen.getByText('lecture.wav')).toBeVisible()
  expect(closeButton).toBeEnabled()
  expect(cancelButton).toBeEnabled()

  await user.click(cancelButton)
  expect(onClose).toHaveBeenCalledOnce()

  await user.click(submit)
  expect(onConfirm).toHaveBeenCalledTimes(2)
  await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
})

it('does not check transcription setup in the hosted edition', () => {
  auth.local = false
  render(<EnrichNoteDialog isOpen onClose={vi.fn()} onConfirm={vi.fn()} />)
  expect(mockGetTranscriptionSettings).not.toHaveBeenCalled()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})

it('hides the knowledge suggestion notice when the note turns suggestions off', () => {
  const view = render(<EnrichNoteDialog isOpen onClose={vi.fn()} onConfirm={vi.fn()} />)
  expect(screen.getByTestId('knowledge-suggestion-note')).toBeVisible()
  expect(screen.getByRole('button', { name: 'Model' })).toBeEnabled()
  view.unmount()

  render(<EnrichNoteDialog isOpen suggestPoints={false} onClose={vi.fn()} onConfirm={vi.fn()} />)
  expect(screen.queryByTestId('knowledge-suggestion-note')).toBeNull()
  expect(screen.getByRole('button', { name: 'Model' })).toBeEnabled()
})

it('says which model organizes knowledge suggestions when an external Agent writes the note', () => {
  defaults.mockReturnValue({
    defaults: {
      note_generation: {
        model: 'gpt-5-codex',
        endpoint_id: 'agent:codex',
        source: 'saved',
        invalidated: null,
      },
    },
  })
  const previousSources = catalog.sources
  catalog.sources = [
    ...previousSources,
    {
      source: 'agent:codex',
      provider_id: 'codex',
      endpoint_id: '',
      label: 'Codex',
      kind: 'agent',
      driver: '',
      is_default: false,
      usable: true,
      code: '',
      reason: '',
      models: [{ id: 'gpt-5-codex', label: 'gpt-5-codex', thinking_options: [], blocked: {} }],
    },
  ]
  try {
    render(<EnrichNoteDialog isOpen onClose={vi.fn()} onConfirm={vi.fn()} />)
    expect(screen.getByTestId('knowledge-suggestion-note')).toHaveTextContent(
      'After generation, knowledge suggestions are organized automatically with gpt-5-codex (Codex, Uses login quota).',
    )
  } finally {
    catalog.sources = previousSources
  }
})
