import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it, vi } from 'vitest'
import { OperationError, type PluginClient } from '@skiplec/plugin'
import { createLocaleI18n } from '@/test/localeI18n'
import { createSyncSlotsContext } from '@/test/slotHarness'
import { ExamplePanel } from '../../plugins/example/ExamplePanel'
import type { PanelContribution } from './workbenchPanels'

const i18n = createLocaleI18n('en')

const questionSummary = {
  id: 'q1',
  plugin_id: 'example',
  collection: 'questions',
  key: 'note-1',
  title: 'Forces',
  links: ['note:note-1'],
  version: 1,
  size: 24,
  created_at: '2027-01-01T00:00:00Z',
  updated_at: '2027-01-01T00:00:00Z',
}

const questionContent = {
  ...questionSummary,
  markdown: '1. What is a rhombus?',
  data: { questions: ['What is a rhombus?'] },
}

const answerSummary = {
  ...questionSummary,
  id: 'a1',
  collection: 'answers',
  key: 'turn-1',
  title: 'What is a rhombus?',
}

type Summary = typeof questionSummary

type MockClient = {
  call: ReturnType<typeof vi.fn>
  documents: {
    list: ReturnType<typeof vi.fn>
    get: ReturnType<typeof vi.fn>
  }
  agent: {
    follow: ReturnType<typeof vi.fn>
    cancel: ReturnType<typeof vi.fn>
  }
}

interface ClientFixture {
  client: MockClient
  questions: Summary[]
  answers: Summary[]
  contents: Map<string, unknown>
}

function createClient(): ClientFixture {
  const questions: Summary[] = []
  const answers: Summary[] = []
  const contents = new Map<string, unknown>()
  const client: MockClient = {
    call: vi.fn(),
    documents: {
      list: vi.fn(async (input: { collection?: string; limit?: number }) => {
        const all = input.collection === 'questions' ? questions : answers
        return {
          documents: input.limit === undefined ? [...all] : all.slice(0, input.limit),
          total: all.length,
        }
      }),
      get: vi.fn(async (id: string) => contents.get(id)),
    },
    agent: { follow: vi.fn(), cancel: vi.fn() },
  }
  return { client, questions, answers, contents }
}

function panel(client: MockClient, taskId: string, title = 'Forces') {
  const resourceScope = { kind: 'html_note' as const, task_id: taskId, file_name: `${title} (copy).md` }
  return (
    <I18nextProvider i18n={i18n}>
      <ExamplePanel skiplec={client as unknown as PluginClient} note={{ taskId, title, resourceScope }} />
    </I18nextProvider>
  )
}

describe('ExamplePanel', () => {
  it('suggests questions and shows the saved document', async () => {
    const { client, questions, contents } = createClient()
    client.call.mockImplementation(async () => {
      questions.push(questionSummary)
      contents.set('q1', questionContent)
      return questionSummary
    })

    render(panel(client, 'note-1'))
    expect(await screen.findByText('No questions yet')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Suggest questions' }))

    expect(await screen.findByText(/What is a rhombus\?/)).toBeInTheDocument()
    expect(client.call).toHaveBeenCalledWith(
      'suggest_questions',
      { note_id: 'note-1', note_title: 'Forces', note_file: 'Forces (copy).md' },
      { signal: expect.any(AbortSignal) },
    )
    expect(client.documents.list).toHaveBeenCalledWith({ link: 'note:note-1', collection: 'questions', limit: 1 })
    expect(client.documents.list).toHaveBeenCalledWith({ link: 'note:note-1', collection: 'answers' })
    expect(client.documents.get).toHaveBeenCalledWith('q1')
    expect(screen.getByRole('button', { name: 'Regenerate questions' })).toBeInTheDocument()
  })

  it('streams answer text in order and lists the saved answer when the turn ends', async () => {
    const { client, answers, contents } = createClient()
    contents.set('a1', { ...answerSummary, markdown: 'Saved answer body.', data: null })
    client.call.mockImplementation(async (name: string) => {
      if (name === 'ask') answers.push(answerSummary)
      return { turn_id: 'turn-1', session_id: 's1', status: 'queued' }
    })
    let emit: ((events: unknown[]) => void) | undefined
    let finish: ((result: unknown) => void) | undefined
    client.agent.follow.mockImplementation((_turnId: string, options: { onEvents: (events: unknown[]) => void }) => {
      emit = options.onEvents
      return new Promise((resolve) => {
        finish = resolve
      })
    })

    render(panel(client, 'note-1'))
    await screen.findByText('No questions yet')
    fireEvent.change(screen.getByRole('textbox', { name: 'Ask a question about this note' }), {
      target: { value: 'What is a rhombus?' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }))
    await waitFor(() => expect(client.agent.follow).toHaveBeenCalled())
    expect(client.call).toHaveBeenCalledWith(
      'ask',
      { note_id: 'note-1', note_title: 'Forces', note_file: 'Forces (copy).md', question: 'What is a rhombus?' },
      { signal: expect.any(AbortSignal) },
    )

    act(() => emit?.([{ seq: 1, event: { type: 'text', delta: 'A ' } }]))
    expect(await screen.findByText('A')).toBeInTheDocument()
    act(() => emit?.([{ seq: 2, event: { type: 'text', delta: 'short answer.' } }]))
    expect(await screen.findByText('A short answer.')).toBeInTheDocument()

    act(() =>
      finish?.({
        status: 'completed',
        content: 'A short answer.',
        output_truncated: false,
        error: null,
        error_kind: null,
        events: [],
        next: 2,
      }),
    )
    const saved = await screen.findByRole('button', { name: /What is a rhombus\?/ })
    const answerListCalls = client.documents.list.mock.calls.filter(([input]) => input.collection === 'answers')
    expect(answerListCalls).toHaveLength(2)
    fireEvent.click(saved)
    expect(await screen.findByText('Saved answer body.')).toBeInTheDocument()
    expect(client.documents.get).toHaveBeenCalledWith('a1')
  })

  it('stops a running turn through agent.cancel', async () => {
    const { client } = createClient()
    client.call.mockResolvedValue({ turn_id: 'turn-1', session_id: 's1', status: 'queued' })
    let finish: ((result: unknown) => void) | undefined
    client.agent.follow.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    client.agent.cancel.mockResolvedValue({ turn_id: 'turn-1', session_id: 's1', status: 'stopped' })

    render(panel(client, 'note-1'))
    await screen.findByText('No questions yet')
    fireEvent.change(screen.getByRole('textbox', { name: 'Ask a question about this note' }), {
      target: { value: 'Explain the note' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }))
    await waitFor(() => expect(client.agent.follow).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))

    await waitFor(() => expect(client.agent.cancel).toHaveBeenCalledWith('turn-1'))
    act(() =>
      finish?.({
        status: 'stopped',
        content: '',
        output_truncated: false,
        error: null,
        error_kind: null,
        events: [],
        next: 0,
      }),
    )
  })

  it('keeps Stop disabled until ask returns a turn id', async () => {
    const { client } = createClient()
    let resolveAsk!: (turn: unknown) => void
    client.call.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveAsk = resolve
        }),
    )
    let finish: ((result: unknown) => void) | undefined
    client.agent.follow.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )

    render(panel(client, 'note-1'))
    await screen.findByText('No questions yet')
    fireEvent.change(screen.getByRole('textbox', { name: 'Ask a question about this note' }), {
      target: { value: 'Explain the note' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }))
    const stop = await screen.findByRole('button', { name: 'Stop' })
    expect(stop).toBeDisabled()

    await act(async () => {
      resolveAsk({ turn_id: 'turn-1', session_id: 's1', status: 'queued' })
    })
    await waitFor(() => expect(client.agent.follow).toHaveBeenCalled())
    expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled()

    // Retry after a failed stop leaves the one follow that is still running alone.
    client.agent.cancel.mockRejectedValueOnce(new Error('stop failed'))
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(client.agent.follow).toHaveBeenCalledTimes(1)

    await act(async () => {
      finish?.({
        status: 'stopped',
        content: '',
        output_truncated: false,
        error: null,
        error_kind: null,
        events: [],
        next: 0,
      })
    })
    expect(await screen.findByRole('button', { name: 'Ask' })).toBeInTheDocument()
  })

  it('discards results that arrive after switching notes', async () => {
    const { client } = createClient()
    client.call.mockResolvedValue({ turn_id: 'turn-1', session_id: 's1', status: 'queued' })
    let emit: ((events: unknown[]) => void) | undefined
    let finish: ((result: unknown) => void) | undefined
    let signal: AbortSignal | undefined
    client.agent.follow.mockImplementation(
      (_turnId: string, options: { onEvents: (events: unknown[]) => void; signal?: AbortSignal }) => {
        emit = options.onEvents
        signal = options.signal
        return new Promise((resolve) => {
          finish = resolve
        })
      },
    )

    const view = render(panel(client, 'note-1'))
    await screen.findByText('No questions yet')
    fireEvent.change(screen.getByRole('textbox', { name: 'Ask a question about this note' }), {
      target: { value: 'Old question' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }))
    await waitFor(() => expect(client.agent.follow).toHaveBeenCalled())
    act(() => emit?.([{ seq: 1, event: { type: 'text', delta: 'Old partial' } }]))
    expect(await screen.findByText('Old partial')).toBeInTheDocument()

    view.rerender(panel(client, 'note-2', 'Other note'))
    expect(await screen.findByText('No questions yet')).toBeInTheDocument()
    expect(client.documents.list).toHaveBeenCalledWith({ link: 'note:note-2', collection: 'questions', limit: 1 })
    expect(client.documents.list).toHaveBeenCalledWith({ link: 'note:note-2', collection: 'answers' })
    expect(signal?.aborted).toBe(true)

    act(() => {
      emit?.([{ seq: 2, event: { type: 'text', delta: ' stale' } }])
      finish?.({
        status: 'completed',
        content: 'stale answer',
        output_truncated: false,
        error: null,
        error_kind: null,
        events: [],
        next: 2,
      })
    })
    await waitFor(() => expect(screen.queryByText(/stale/)).not.toBeInTheDocument())
    expect(screen.queryByText('Old partial')).not.toBeInTheDocument()
  })

  it('shows the failure reason and retries the call', async () => {
    const { client, questions, contents } = createClient()
    client.call
      .mockRejectedValueOnce(
        new OperationError('example.suggest_questions', {
          code: 'plugin_error',
          status: 502,
          detail: 'This note has no text yet',
        }),
      )
      .mockImplementation(async () => {
        questions.push(questionSummary)
        contents.set('q1', questionContent)
        return questionSummary
      })

    render(panel(client, 'note-1'))
    await screen.findByText('No questions yet')
    fireEvent.click(screen.getByRole('button', { name: 'Suggest questions' }))
    expect(await screen.findByText('This note has no text yet')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText(/What is a rhombus\?/)).toBeInTheDocument()
    expect(client.call).toHaveBeenCalledTimes(2)
  })

  it('retries following the same turn after a read error and asks again for a failed turn', async () => {
    const { client, answers, contents } = createClient()
    const complete = (content: string) => ({
      status: 'completed',
      content,
      output_truncated: false,
      error: null,
      error_kind: null,
      events: [],
      next: 1,
    })
    let askCount = 0
    client.call.mockImplementation(async (name: string) => {
      expect(name).toBe('ask')
      askCount += 1
      return { turn_id: `turn-${askCount}`, session_id: 's1', status: 'queued' }
    })
    let followCount = 0
    client.agent.follow.mockImplementation(async () => {
      followCount += 1
      if (followCount === 1) throw new Error('stream closed')
      if (followCount === 2) {
        answers.push(answerSummary)
        contents.set('a1', { ...answerSummary, markdown: 'Recovered answer.', data: null })
        return complete('Recovered answer.')
      }
      if (followCount === 3) {
        return {
          status: 'failed',
          content: '',
          output_truncated: false,
          error: 'Model unavailable',
          error_kind: 'provider',
          events: [],
          next: 0,
        }
      }
      return complete('Second answer.')
    })

    render(panel(client, 'note-1'))
    await screen.findByText('No questions yet')
    const input = screen.getByRole('textbox', { name: 'Ask a question about this note' })
    fireEvent.change(input, { target: { value: 'What is a rhombus?' } })
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }))

    expect(await screen.findByText('stream closed')).toBeInTheDocument()
    expect(client.call).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByRole('button', { name: /What is a rhombus\?/ })).toBeInTheDocument()
    expect(client.call).toHaveBeenCalledTimes(1)
    expect(client.agent.follow.mock.calls.map(([turnId]) => turnId)).toEqual(['turn-1', 'turn-1'])
    expect(client.documents.list.mock.calls.filter(([params]) => params.collection === 'answers')).toHaveLength(2)
    expect(screen.getByText('Recovered answer.')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Ask' })).toBeInTheDocument())

    fireEvent.change(input, { target: { value: 'Second question' } })
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }))
    expect(await screen.findByText('Model unavailable')).toBeInTheDocument()
    expect(client.call).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByText('Second answer.')).toBeInTheDocument()
    expect(client.call).toHaveBeenCalledTimes(3)
    expect(client.agent.follow.mock.calls.map(([turnId]) => turnId)).toEqual([
      'turn-1',
      'turn-1',
      'turn-2',
      'turn-3',
    ])
  })

  it('keeps a question edited while the answer was running and clears an unchanged one', async () => {
    const { client } = createClient()
    client.call.mockResolvedValue({ turn_id: 'turn-1', session_id: 's1', status: 'queued' })
    const finishes: Array<(result: unknown) => void> = []
    client.agent.follow.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishes.push(resolve)
        }),
    )
    const complete = (content: string) => ({
      status: 'completed',
      content,
      output_truncated: false,
      error: null,
      error_kind: null,
      events: [],
      next: 1,
    })

    render(panel(client, 'note-1'))
    await screen.findByText('No questions yet')
    const input = screen.getByRole('textbox', { name: 'Ask a question about this note' })

    fireEvent.change(input, { target: { value: 'Question A' } })
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }))
    await waitFor(() => expect(finishes).toHaveLength(1))
    await act(async () => {
      finishes[0]?.(complete('First answer.'))
    })
    expect(await screen.findByText('First answer.')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Ask' })).toBeInTheDocument())
    expect(input).toHaveValue('')

    fireEvent.change(input, { target: { value: 'Question A' } })
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }))
    await waitFor(() => expect(finishes).toHaveLength(2))
    fireEvent.change(input, { target: { value: 'Question B' } })
    await act(async () => {
      finishes[1]?.(complete('Second answer.'))
    })
    expect(await screen.findByText('Second answer.')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Ask' })).toBeInTheDocument())
    expect(input).toHaveValue('Question B')
  })

  it('registers the right-slot panel disabled without an open note', () => {
    const ctx = createSyncSlotsContext(() => null, { disabledPlugins: [] })
    const entry = ctx.slots.entriesOfSlot('workbench.panel').find((item) => item.options.id === 'example')
    expect(entry).toBeDefined()
    if (!entry) throw new Error('example panel is not registered')
    const contribution = entry.options.meta as PanelContribution
    expect(contribution.labelKey).toBe('Example plugin')
    expect(contribution.defaultSlot).toBe('right')
    expect(contribution.order).toBeGreaterThan(1)
    expect(contribution.priority).toBeUndefined()
    expect(typeof contribution.inject).toBe('function')
    const owner = (taskId: string | null) =>
      ({ note: { taskId }, t: (key: string) => key }) as unknown as Parameters<
        NonNullable<PanelContribution['disabled']>
      >[0]
    expect(contribution.disabled?.(owner(null))).toBe(true)
    expect(contribution.disabledReason?.(owner(null))).toBe('Open a note to use the example plugin')
    expect(contribution.disabled?.(owner('note-1'))).toBe(false)
  })
})
