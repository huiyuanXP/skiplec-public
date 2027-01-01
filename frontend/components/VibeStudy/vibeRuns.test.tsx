import { setTestLanguage } from '@/test/localeI18n'
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { BrowserRouter } from 'react-router-dom'
import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import type { HtmlNoteView } from '../../pages/HtmlNotes/types'
import { useNoteLocation } from '../../pages/HtmlNotes/useNoteLocation'
import type { ModelCatalogSource } from '../../services/api'
import type { VibeBranchNode, VibeExplanation, VibeRetellJudgeResponse } from '../../services/api/vibeStudyApi'
import { TEST_URL_PANELS } from '../../test/workbenchFixture'
import { NotificationContainer, NotificationProvider } from '../NotificationSystem'
import { useNoteExplanation } from './useNoteExplanation'
import { noteScoped } from './vibeSessions'
import { VibeStudyPanel, type DeepLearnRequest } from './VibeStudyPanel'
import { createVibeRuntime, VibeRuntimeContext, type VibeRuntime } from './vibeRuntime'
import {
  createVibeTestServer,
  type SettleOptions,
  type StartTurnBody,
  type VibeTestServer,
} from './vibeTestServer'

vi.mock('@panzoom/panzoom', () => vi.importActual('@panzoom/panzoom/dist/panzoom.es.js'))
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true
  }
  HTMLDialogElement.prototype.close = function () {
    this.open = false
  }
})

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { resolvedLanguage: 'en', language: 'en' },
    t: (key: string, options?: Record<string, unknown>) =>
      Object.entries(options ?? {}).reduce((text, [name, value]) => text.replace(`{{${name}}}`, String(value)), key),
  }),
}))

vi.mock('../../contexts/ModelCatalogContext', () => ({
  useModelCatalog: () => catalog,
  useOptionalModelCatalog: () => catalog,
}))
const catalog = {
  sources: [
    {
      source: 'p1',
      provider_id: 'pi',
      endpoint_id: 'p1',
      label: 'Endpoint One',
      kind: 'endpoint',
      driver: 'openai_chat',
      is_default: true,
      usable: true,
      code: '',
      reason: '',
      models: [{ id: 'model-a', label: 'model-a', thinking_options: [], blocked: {} }],
    },
    {
      source: 'openrouter',
      provider_id: 'pi',
      endpoint_id: 'openrouter',
      label: 'OpenRouter',
      kind: 'endpoint',
      driver: 'openai_chat',
      is_default: false,
      usable: true,
      code: '',
      reason: '',
      models: [{ id: 'default-model', label: 'Default Model', thinking_options: [], blocked: {} }],
    },
    {
      source: 'agent:claude',
      provider_id: 'claude',
      endpoint_id: '',
      label: 'Claude Code',
      kind: 'agent',
      driver: '',
      is_default: false,
      usable: true,
      code: '',
      reason: '',
      models: [
        {
          id: 'claude-model',
          label: 'Claude Opus',
          thinking_options: [
            { id: 'low', label: 'Low' },
            { id: 'high', label: 'High' },
          ],
          blocked: {},
        },
      ],
    },
    {
      source: 'agent:plain',
      provider_id: 'plain',
      endpoint_id: '',
      label: 'Plain Agent',
      kind: 'agent',
      driver: '',
      is_default: false,
      usable: true,
      code: '',
      reason: '',
      models: [
        {
          id: 'plain-model',
          label: 'Plain Model',
          thinking_options: [
            { id: 'low', label: 'Low' },
            { id: 'high', label: 'High' },
          ],
          blocked: {},
        },
      ],
    },
  ] as ModelCatalogSource[],
  status: 'ready' as const,
  error: null,
  refresh: vi.fn(),
}
vi.mock('../../contexts/ModelDefaultsContext', () => ({
  useOptionalModelDefaults: () => null,
  useModelDefaults: () => null,
}))
vi.mock('../MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <p>{content}</p> }))
vi.mock('../ChatInterface/AgentStepTrail', () => ({
  AgentStepTrail: ({ steps }: { steps: readonly { id: string }[] }) => (
    <ul>
      {steps.map((step) => (
        <li key={step.id}>{step.id}</li>
      ))}
    </ul>
  ),
}))

const selection = { model: 'model-a', provider: 'p1', thinking: '', select: vi.fn() }
const noteScope = (taskId: string) => ({ task_id: taskId, kind: 'html_note' }) as never
const answer = (text: string) => ({ answer: text, diagram: null })
const explanationBody = (summary: string) => ({ mode: 'draw' as const, summary, diagram: null, steps: [], model: 'model-a' })
const stored = (summary: string, extra: Partial<VibeExplanation> = {}): VibeExplanation => ({
  ...explanationBody(summary),
  created_at: '2026-01-01T00:00:00Z',
  stale: false,
  ...extra,
})
const node = (id: string, parent: string | null, anchor: string, text: string): VibeBranchNode => ({
  id,
  parent_id: parent,
  anchor_text: anchor,
  answer: text,
  diagram: null,
  model: 'model-a',
  created_at: '2026-01-01T00:00:00Z',
})
const judged = (feedback: string): VibeRetellJudgeResponse => ({
  entry: {
    id: 'entry-1',
    created_at: '2026-01-01T00:00:00Z',
    mode: 'retell',
    retelling: 'My words',
    stem: '',
    reference: 'The TLB is a translation cache.',
    verdict: { correct: true, error_cause: null, feedback, comparison: null },
  },
  recording: { kind: 'recorded', count: 1 },
})

let server: VibeTestServer
let runtime: VibeRuntime

interface PanelProps {
  noteId?: string
  model?: string
  provider?: string
  thinking?: string
  deepLearn?: DeepLearnRequest | null
  onTrashed?: (id: string) => void
  onNoteBranches?: (taskId: string, nodes: VibeBranchNode[]) => void
  activeNodeId?: string
  onSelectNode?: (id?: string) => void
}

const panel = (props: PanelProps = {}) => {
  const noteId = props.noteId ?? 'task-a'
  return (
    <NotificationProvider>
      <VibeStudyPanel
        scope={noteScope(noteId)}
        noteTitle={noteId}
        selection={{
          ...selection,
          model: props.model ?? selection.model,
          provider: props.provider ?? selection.provider,
          thinking: props.thinking ?? selection.thinking,
        }}
        unavailableReason={null}
        deepLearn={props.deepLearn ?? null}
        studySelection={null}
        onTrashed={props.onTrashed}
        onNoteBranches={props.onNoteBranches}
        activeNodeId={props.activeNodeId}
        onSelectNode={props.onSelectNode}
      />
      <NotificationContainer />
    </NotificationProvider>
  )
}

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <VibeRuntimeContext.Provider value={runtime}>{children}</VibeRuntimeContext.Provider>
)

const open = (props: PanelProps = {}) => render(panel(props), { wrapper })

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const explain = async () => fireEvent.click(await screen.findByRole('button', { name: 'Explain this note' }))
const deepDive = () => fireEvent.click(screen.getByRole('tab', { name: 'Deep dive' }))
const ask = async (question: string) => {
  const input = await screen.findByRole('textbox', { name: 'Ask about this note' })
  await waitFor(() => expect(input).toBeEnabled())
  fireEvent.change(input, { target: { value: question } })
  fireEvent.keyDown(input, { key: 'Enter' })
}

type TurnKind = 'explain' | 'branch' | 'follow' | 'retell'
const running = (kind: TurnKind, taskId = 'task-a') =>
  [...server.turns.values()].filter(
    (turn) => turn.status === 'running' && turn.input.kind === kind && turn.task_id === taskId,
  )
const latest = async (kind: TurnKind, taskId?: string) => {
  await waitFor(() => expect(running(kind, taskId)).toHaveLength(1))
  return running(kind, taskId)[0]
}
const turnsOf = (kind: TurnKind, taskId?: string) =>
  [...server.turns.values()].filter(
    (turn) => turn.input.kind === kind && (taskId === undefined || turn.task_id === taskId),
  )
const starts = (taskId = 'task-a') => server.calls('POST', new RegExp(`/notes/${taskId}/turns$`)).length

const deferred = <T,>() => {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** Holds the next matching request until the test answers it. */
const holdNext = (method: string, pattern: RegExp) => {
  const gate = deferred<Response>()
  let armed = true
  server.override(method, pattern, () => {
    if (!armed) return undefined
    armed = false
    return gate.promise
  })
  return gate
}

const treeBody = (kind: 'note' | 'point', id: string) => {
  const tree = (kind === 'note' ? server.noteTrees : server.pointTrees).get(id) ?? { version: 0, nodes: [] }
  return {
    ...(kind === 'note' ? { task_id: id } : { point_id: id }),
    version: tree.version,
    nodes: tree.nodes,
    ...(tree.hidden_count !== undefined ? { hidden_count: tree.hidden_count } : {}),
    ...(tree.root_trashed !== undefined ? { root_trashed: tree.root_trashed } : {}),
  }
}

const settle = (turnId: string, options: SettleOptions = {}) => {
  act(() => {
    server.settle(turnId, options)
  })
}

const flush = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

const goOnline = () =>
  act(() => {
    window.dispatchEvent(new Event('online'))
  })

const returnToTab = () =>
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'))
  })

const submitted = (taskId = 'task-a'): StartTurnBody[] =>
  server.calls('POST', new RegExp(`/notes/${taskId}/turns$`)).map((request) => request.body as StartTurnBody)

const eventsOf = (turnId: string) => server.calls('GET', new RegExp(`/agent/turns/${turnId}/events$`))
const stopOf = (turnId: string) => server.calls('DELETE', new RegExp(`/turns/${turnId}$`))

beforeEach(() => {
  vi.clearAllMocks()
  setTestLanguage('en')
  server = createVibeTestServer()
  vi.stubGlobal('fetch', server.fetch)
  runtime = createVibeRuntime()
})

afterEach(() => {
  vi.restoreAllMocks()
  runtime.dispose()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('Vibe Study runs outside the panel', () => {
  it('keeps streaming an explanation while the panel is away and shows it on return', async () => {
    const first = open()
    await explain()
    const turn = await latest('explain')
    act(() => {
      server.emit(turn.id, { type: 'step', step: { id: 'read-slides', kind: 'read' } })
    })
    first.unmount()
    act(() => {
      server.emit(turn.id, { type: 'step', step: { id: 'read-pages', kind: 'read' } })
      server.emit(turn.id, { type: 'text', delta: '<summary>Half written</summary>' })
    })
    open()
    expect(await screen.findByText('Half written')).toBeTruthy()
    expect(screen.getByText('read-slides')).toBeTruthy()
    expect(screen.getByText('read-pages')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy()
    expect(server.calls('DELETE', /\/turns\//)).toHaveLength(0)
    expect(starts()).toBe(1)
  })

  it('stores a finished answer on the note that started it while another note is open', async () => {
    const first = open()
    await explain()
    const turn = await latest('explain')
    first.unmount()
    const second = open({ noteId: 'task-b' })
    expect(await screen.findByRole('button', { name: 'Explain this note' })).toBeTruthy()
    act(() => {
      server.settle(turn.id, { output: { summary: 'Answer for A', mode: 'draw', diagram: null, steps: [], model: 'model-a' } })
    })
    await waitFor(() => expect(server.explanations.get('task-a')?.summary).toBe('Answer for A'))
    expect(screen.queryByText('Answer for A')).toBeNull()
    second.unmount()
    open()
    expect(await screen.findByText('Answer for A')).toBeTruthy()
  })

  it('keeps a save error from an answer finished away and clears it after Save again', async () => {
    const first = open()
    await explain()
    const turn = await latest('explain')
    first.unmount()
    act(() => {
      server.settle(turn.id, {
        output: { summary: 'Kept in memory', mode: 'draw', diagram: null, steps: [], model: 'model-a' },
        save_error: 'disk full',
      })
    })
    open()
    expect(await screen.findByText('Kept in memory')).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toContain('disk full')
    expect(screen.getByRole('button', { name: 'Retell' }).hasAttribute('disabled')).toBe(true)
    click('Save again')
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(screen.getByRole('button', { name: 'Retell' }).hasAttribute('disabled')).toBe(false)
    expect(server.explanations.get('task-a')?.summary).toBe('Kept in memory')
    expect(server.calls('POST', /\/turns\/.*\/save$/)).toHaveLength(1)
  })

  it('shows a failure from a run that failed away and lets the reader run it again', async () => {
    const first = open()
    await explain()
    const turn = await latest('explain')
    first.unmount()
    act(() => {
      server.settle(turn.id, { status: 'failed', error: 'provider down' })
    })
    open()
    expect((await screen.findByRole('alert')).textContent).toContain('provider down')
    await explain()
    const retry = await latest('explain')
    expect(retry.id).not.toBe(turn.id)
    act(() => {
      server.settle(retry.id, { output: { summary: 'Second try', mode: 'draw', diagram: null, steps: [], model: 'model-a' } })
    })
    expect(await screen.findByText('Second try')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(starts()).toBe(2)
  })

  it('stops only the explanation turn while a branch keeps running', async () => {
    open()
    fireEvent.click(screen.getByRole('tab', { name: 'Deep dive' }))
    await ask('Why does a miss hurt?')
    const branch = await latest('branch')
    fireEvent.click(screen.getByRole('tab', { name: 'Explain' }))
    await explain()
    const explanation = await latest('explain')
    click('Stop')
    await waitFor(() => expect(server.turns.get(explanation.id)?.status).toBe('stopped'))
    expect(server.calls('DELETE', new RegExp(`/turns/${explanation.id}$`))).toHaveLength(1)
    expect(server.turns.get(branch.id)?.status).toBe('running')
    expect(await screen.findByRole('button', { name: 'Explain this note' })).toBeTruthy()
    expect(server.explanations.get('task-a')).toBeUndefined()
    act(() => {
      server.settle(branch.id, { output: answer('A miss walks the page table.') })
    })
    fireEvent.click(screen.getByRole('tab', { name: 'Deep dive' }))
    expect(await screen.findByText('A miss walks the page table.')).toBeTruthy()
    expect(starts()).toBe(2)
  })

  it('keeps a concept run alive while away and returns to its stored answer', async () => {
    const request: DeepLearnRequest = { pointId: 'p1', term: 'QA-TLB', requestId: 1 }
    const first = open({ deepLearn: request })
    const turn = await latest('branch')
    first.unmount()
    act(() => {
      server.emit(turn.id, { type: 'text', delta: 'So far' })
    })
    const away = open()
    expect(await screen.findByText('So far')).toBeTruthy()
    away.unmount()
    act(() => {
      server.settle(turn.id, { output: answer('A translation cache.') })
    })
    open()
    expect(await screen.findByText('A translation cache.')).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Deep dive' }).getAttribute('aria-selected')).toBe('true')
    expect(starts()).toBe(1)
  })

  it('keeps a generating draft while the stored explanation is still being read on return', async () => {
    const first = open()
    await explain()
    const turn = await latest('explain')
    act(() => {
      server.emit(turn.id, { type: 'text', delta: '<summary>Half written</summary>' })
    })
    first.unmount()
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    server.override('GET', /\/notes\/task-a\/explanation$/, async () => {
      await gate
      return undefined
    })
    open()
    expect(await screen.findByText('Half written')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy()
    await act(async () => {
      release()
      await Promise.resolve()
    })
  })

  it('gives focus to a requested self-test after its concept finishes', async () => {
    open({ deepLearn: { pointId: 'p1', term: 'QA-TLB', requestId: 1, test: true } })
    const turn = await latest('branch')
    act(() => {
      server.settle(turn.id, { output: answer('A translation cache.') })
    })
    expect(await screen.findByRole('textbox', { name: 'Your answer' })).toHaveFocus()
  })

  it('answers follow-up questions on a card in order', async () => {
    open()
    fireEvent.click(screen.getByRole('tab', { name: 'Deep dive' }))
    await ask('Why does a miss hurt?')
    const first = await latest('branch')
    act(() => {
      server.settle(first.id, { output: answer('A miss walks the page table.') })
    })
    expect(await screen.findByText('A miss walks the page table.')).toBeTruthy()
    const followUp = await screen.findByRole('textbox', { name: 'Follow up' })
    fireEvent.change(followUp, { target: { value: 'How long does it take?' } })
    fireEvent.keyDown(followUp, { key: 'Enter' })
    const follow = await latest('follow')
    expect(follow.input).toMatchObject({ kind: 'follow', question: 'How long does it take?' })
    act(() => {
      server.settle(follow.id, { output: answer('A few memory accesses.') })
    })
    expect(await screen.findByText('A few memory accesses.')).toBeTruthy()
    expect(screen.getByText('How long does it take?')).toBeTruthy()
    const kinds = server.calls('POST', /\/notes\/task-a\/turns$/).map((request) => (request.body as { input: { kind: string } }).input.kind)
    expect(kinds).toEqual(['branch', 'follow'])
  })

  it('shows a failed branch and runs it again after Try again', async () => {
    open()
    fireEvent.click(screen.getByRole('tab', { name: 'Deep dive' }))
    await ask('Why?')
    const first = await latest('branch')
    act(() => {
      server.settle(first.id, { status: 'failed', error: 'model overloaded' })
    })
    expect((await screen.findByRole('alert')).textContent).toContain('model overloaded')
    click('Try again')
    const retry = await latest('branch')
    expect(retry.id).not.toBe(first.id)
    act(() => {
      server.settle(retry.id, { output: answer('Second try works.') })
    })
    expect(await screen.findByText('Second try works.')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(starts()).toBe(2)
  })

  it('dismisses a failed branch and discards its server turn', async () => {
    open()
    fireEvent.click(screen.getByRole('tab', { name: 'Deep dive' }))
    await ask('Why?')
    const turn = await latest('branch')
    act(() => {
      server.settle(turn.id, { status: 'failed', error: 'model overloaded' })
    })
    expect((await screen.findByRole('alert')).textContent).toContain('model overloaded')
    click('Dismiss')
    await waitFor(() => expect(server.turns.get(turn.id)?.discarded).toBe(true))
    expect(server.calls('DELETE', new RegExp(`/turns/${turn.id}$`))).toHaveLength(1)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull()
    expect(starts()).toBe(1)
  })

  it('shows an unsaved branch answer and saves it after Try again', async () => {
    open()
    fireEvent.click(screen.getByRole('tab', { name: 'Deep dive' }))
    await ask('What is cached?')
    const turn = await latest('branch')
    act(() => {
      server.settle(turn.id, { output: answer('Kept branch.'), save_error: 'disk full' })
    })
    expect(await screen.findByText('Kept branch.')).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toContain('disk full')
    click('Try again')
    await waitFor(() => expect(server.calls('POST', /\/turns\/.*\/save$/)).toHaveLength(1))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(screen.getByText('Kept branch.')).toBeTruthy()
    expect(server.noteTrees.get('task-a')?.nodes.some((item) => item.answer === 'Kept branch.')).toBe(true)
    expect(starts()).toBe(1)
  })

  it('keeps a retelling with its note on a shared concept and shows its result after returning', async () => {
    server.setTree('point', 'p1', {
      version: 1,
      nodes: [node('root01', null, 'QA-TLB', 'The TLB is a translation cache.')],
    })
    const first = open({ deepLearn: { pointId: 'p1', term: 'QA-TLB', requestId: 1 } })
    const card = await screen.findByRole('article', { name: 'QA-TLB' })
    fireEvent.click(within(card).getByRole('button', { name: 'Retell' }))
    fireEvent.change(await screen.findByRole('textbox', { name: 'Your retelling' }), { target: { value: 'My words' } })
    first.unmount()

    const other = open({ noteId: 'task-b', deepLearn: { pointId: 'p1', term: 'QA-TLB', requestId: 2 } })
    await screen.findByRole('article', { name: 'QA-TLB' })
    expect(screen.queryByRole('textbox', { name: 'Your retelling' })).toBeNull()
    other.unmount()

    const back = open({ deepLearn: { pointId: 'p1', term: 'QA-TLB', requestId: 3 } })
    const box = (await screen.findByRole('textbox', { name: 'Your retelling' })) as HTMLTextAreaElement
    expect(box.value).toBe('My words')
    click('Check my retelling')
    const turn = await latest('retell')
    back.unmount()
    act(() => {
      server.settle(turn.id, { output: judged('Well put.') as never })
    })
    open({ deepLearn: { pointId: 'p1', term: 'QA-TLB', requestId: 4 } })
    expect(await screen.findByText('Well put.')).toBeTruthy()
    expect(screen.getByText('Recorded as an answer on 1 knowledge points.')).toBeTruthy()
    expect(starts()).toBe(1)
    expect(starts('task-b')).toBe(0)
  })
})

describe('explanation and concept runs while the reader is elsewhere', () => {
  const request: DeepLearnRequest = { pointId: 'p1', term: 'QA-TLB', requestId: 1 }

  const park = async () => {
    const view = open({ noteId: 'task-b', deepLearn: request })
    const stop = await screen.findByRole('button', { name: 'Stop' })
    fireEvent.click(stop)
    await waitFor(() => expect(turnsOf('branch').filter((turn) => turn.status === 'running')).toHaveLength(0))
    view.unmount()
  }

  it('offers Trash recovery when deleting a saved explanation', async () => {
    server.setExplanation('task-a', stored('Saved'))
    open()
    await screen.findByText('Saved')

    click('Delete explanation')

    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveTextContent('Moves to Trash and can be restored for 7 days.')
    expect(dialog).not.toHaveTextContent('This cannot be undone.')
  })

  it('is not replaced by an older read that arrives after it', async () => {
    const hook = renderHook(
      () => useNoteExplanation('task-a', { model: 'model-a', scope: { task_id: 'task-a' } } as never),
      { wrapper },
    )
    act(() => runtime.sync())
    await waitFor(() => expect(hook.result.current.loading).toBe(false))
    const slow = holdNext('GET', /\/notes\/task-a\/explanation$/)
    act(() => {
      void hook.result.current.reload()
    })
    act(() => hook.result.current.generate())
    const turn = await latest('explain')
    await act(async () => {
      server.settle(turn.id, { output: explanationBody('Newer') })
    })
    await waitFor(() => expect(hook.result.current.explanation?.summary).toBe('Newer'))

    await act(async () => {
      slow.resolve(Response.json(stored('Older', { created_at: '2025-01-01T00:00:00Z' })))
    })

    await waitFor(() => expect(hook.result.current.explanation?.summary).toBe('Newer'))
    expect(hook.result.current.loading).toBe(false)
  })

  it('stops on Stop without touching another run, and a late reply is dropped', async () => {
    open()
    deepDive()
    await ask('Why?')
    const branch = await latest('branch')
    fireEvent.click(screen.getByRole('tab', { name: 'Explain' }))
    await explain()
    const turn = await latest('explain')

    click('Stop')

    await waitFor(() => expect(server.turns.get(turn.id)?.status).toBe('stopped'))
    expect(server.calls('DELETE', new RegExp(`/turns/${turn.id}$`))).toHaveLength(1)
    expect(server.turns.get(branch.id)?.status).toBe('running')
    act(() => {
      server.emit(turn.id, { type: 'text', delta: 'Too late' })
    })
    expect(screen.queryByText('Too late')).toBeNull()
    expect(server.explanations.get('task-a')).toBeUndefined()
    expect(await screen.findByRole('button', { name: 'Explain this note' })).toBeEnabled()

    settle(branch.id, { output: answer('A miss walks the page table.') })
    fireEvent.click(screen.getByRole('tab', { name: 'Deep dive' }))
    expect(await screen.findByText('A miss walks the page table.')).toBeTruthy()
    expect(starts()).toBe(2)
  })

  it.each(['while it is generating', 'after it was stopped'])(
    'owes no run once stopped, having been asked for again %s',
    async (when) => {
      const view = open({ deepLearn: request })
      const turn = await latest('branch')
      const stop = await screen.findByRole('button', { name: 'Stop' })
      const again = () => view.rerender(panel({ deepLearn: { ...request, requestId: 2 } }))
      if (when === 'while it is generating') again()
      fireEvent.click(stop)
      await waitFor(() => expect(server.turns.get(turn.id)?.status).toBe('stopped'))
      if (when === 'after it was stopped') again()
      await waitFor(() => expect(runtime.documents.unstarted.size).toBe(0))
      view.unmount()

      open()

      expect(await screen.findByRole('button', { name: 'Study this concept' })).toBeVisible()
      expect(turnsOf('branch')).toHaveLength(1)
    },
  )

  it('opens the self-test that was asked for, though the concept finished while away', async () => {
    const first = open({ deepLearn: { ...request, test: true } })
    const turn = await latest('branch')
    first.unmount()
    settle(turn.id, { output: answer('A translation cache.') })
    await waitFor(() => expect(server.calls('GET', /\/points\/p1\/tree$/)).toHaveLength(2))

    const slow = holdNext('GET', /\/points\/p1\/tree$/)
    const back = open()
    const elsewhere = document.body.appendChild(document.createElement('textarea'))
    elsewhere.focus()
    await act(async () => {
      slow.resolve(Response.json(treeBody('point', 'p1')))
    })

    expect(await screen.findByRole('region', { name: 'Self-test' })).toBeVisible()
    expect(elsewhere).toHaveFocus()
    elsewhere.remove()
    click('Cancel')
    back.unmount()
    open()
    await screen.findByText('A translation cache.')
    expect(screen.queryByRole('region', { name: 'Self-test' })).toBeNull()
  })

  it('returns the reader to the explanation when the concept they were on is gone', async () => {
    server.setTree('point', 'p1', { version: 1, nodes: [node('root01', null, 'QA-TLB', 'Stored.')] })
    const first = open({ deepLearn: request })
    await screen.findByText('Stored.')
    first.unmount()

    server.failNext('GET', /\/points\/p1\/tree$/, { status: 404, detail: 'Knowledge point not found' })
    const back = open()
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Explain' })).toHaveAttribute('aria-selected', 'true'))
    expect(screen.queryByText('Knowledge point not found')).toBeNull()
    expect(screen.queryByRole('button', { name: 'QA-TLB' })).toBeNull()
    back.unmount()

    const reads = server.calls('GET', /\/points\/p1\/tree$/).length
    open()
    await screen.findByRole('button', { name: 'Explain this note' })
    expect(server.calls('GET', /\/points\/p1\/tree$/)).toHaveLength(reads)
  })

  it('keeps the reader on a concept that could not be read, to reload it', async () => {
    server.setTree('point', 'p1', { version: 1, nodes: [node('root01', null, 'QA-TLB', 'Stored.')] })
    const first = open({ deepLearn: request })
    await screen.findByText('Stored.')
    first.unmount()

    server.failNext('GET', /\/points\/p1\/tree$/, { status: 400, detail: 'offline' })
    open()
    expect(await screen.findByRole('button', { name: 'Reload' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Deep dive' })).toHaveAttribute('aria-selected', 'true')
  })

  it('starts the asked-for run though the reader left before the tree was read', async () => {
    const slow = holdNext('GET', /\/points\/p1\/tree$/)
    const view = open({ deepLearn: request })
    await waitFor(() => expect(server.calls('GET', /\/points\/p1\/tree$/)).toHaveLength(1))
    view.unmount()

    await act(async () => {
      slow.resolve(Response.json({ point_id: 'p1', version: 0, nodes: [] }))
    })
    const turn = await latest('branch')
    expect(turn.model).toBe('model-a')
    open({ model: 'model-b' })

    expect(await screen.findByRole('button', { name: 'Stop' })).toBeVisible()
    expect(turnsOf('branch')).toHaveLength(1)
  })

  it('leaves a run still owed to one note alone when another shows the concept', async () => {
    await park()
    server.failNext('GET', /\/points\/p1\/tree$/, { status: 400, detail: 'offline' })
    const view = open({ deepLearn: { ...request, requestId: 2 } })
    await screen.findByRole('button', { name: 'Reload' })
    view.unmount()

    const other = open({ noteId: 'task-b' })
    expect(await screen.findByRole('button', { name: 'Study this concept' })).toBeVisible()
    expect(turnsOf('branch')).toHaveLength(1)
    other.unmount()

    open()
    await waitFor(() => expect(turnsOf('branch')).toHaveLength(2))
    const started = turnsOf('branch').find((turn) => turn.task_id === 'task-a')
    expect(started?.model).toBe('model-a')
  })

  it('starts an owed run for its own note though another note reads the tree meanwhile', async () => {
    await park()
    const slow = holdNext('GET', /\/points\/p1\/tree$/)
    const view = open({ deepLearn: { ...request, requestId: 2 } })
    await waitFor(() => expect(server.calls('GET', /\/points\/p1\/tree$/)).toHaveLength(2))
    view.unmount()

    const other = open({ noteId: 'task-b' })
    await act(async () => {
      slow.resolve(Response.json({ point_id: 'p1', version: 0, nodes: [] }))
    })

    await waitFor(() => expect(turnsOf('branch')).toHaveLength(2))
    expect(turnsOf('branch').find((turn) => turn.task_id === 'task-a')?.model).toBe('model-a')
    expect(other).toBeTruthy()
  })

  it.each(['arrives', 'fails'])('stays stopped when an overtaken first read late %s', async (outcome) => {
    const slow = holdNext('GET', /\/points\/p1\/tree$/)
    const view = open({ deepLearn: request })
    await waitFor(() => expect(server.calls('GET', /\/points\/p1\/tree$/)).toHaveLength(1))
    view.unmount()
    open()
    const turn = await latest('branch')
    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }))
    await waitFor(() => expect(server.turns.get(turn.id)?.status).toBe('stopped'))

    await act(async () => {
      if (outcome === 'arrives') slow.resolve(Response.json({ point_id: 'p1', version: 0, nodes: [] }))
      else slow.reject(new Error('timeout'))
    })

    expect(await screen.findByRole('button', { name: 'Study this concept' })).toBeVisible()
    expect(turnsOf('branch')).toHaveLength(1)
  })

  it('stays stopped for the note that asked, after another note stopped the run', async () => {
    const slow = holdNext('GET', /\/points\/p1\/tree$/)
    const view = open({ deepLearn: request })
    await waitFor(() => expect(server.calls('GET', /\/points\/p1\/tree$/)).toHaveLength(1))
    view.unmount()
    await act(async () => {
      slow.resolve(Response.json({ point_id: 'p1', version: 0, nodes: [] }))
    })
    const turn = await latest('branch')
    expect(turn.task_id).toBe('task-a')

    await park()
    open()

    expect(await screen.findByRole('button', { name: 'Study this concept' })).toBeVisible()
    expect(server.turns.get(turn.id)?.status).toBe('stopped')
    expect(turnsOf('branch')).toHaveLength(1)
  })

  it('counts a run started by another note as the one still owed after a failed read', async () => {
    server.failNext('GET', /\/points\/p1\/tree$/, { status: 400, detail: 'offline' })
    const view = open({ deepLearn: request })
    await screen.findByRole('button', { name: 'Reload' })
    view.unmount()

    await park()
    open()

    expect(await screen.findByRole('button', { name: 'Study this concept' })).toBeVisible()
    expect(turnsOf('branch')).toHaveLength(1)
  })

  it('owes nothing once the tree was read with branches, even with the reader away', async () => {
    const slow = holdNext('GET', /\/points\/p1\/tree$/)
    const view = open({ deepLearn: request })
    await waitFor(() => expect(server.calls('GET', /\/points\/p1\/tree$/)).toHaveLength(1))
    view.unmount()
    await act(async () => {
      slow.resolve(Response.json({ point_id: 'p1', version: 1, nodes: [node('n1', null, 'QA-TLB', 'Cached.')] }))
    })

    open()

    expect(await screen.findByRole('button', { name: 'Study this concept' })).toBeVisible()
    expect(turnsOf('branch')).toHaveLength(0)
  })

  it('keeps the model a concept was asked with while its tree is read', async () => {
    const slow = holdNext('GET', /\/points\/p1\/tree$/)
    const view = open({ deepLearn: request })
    await waitFor(() => expect(server.calls('GET', /\/points\/p1\/tree$/)).toHaveLength(1))
    view.rerender(panel({ deepLearn: request, model: 'model-b' }))

    await act(async () => {
      slow.resolve(Response.json({ point_id: 'p1', version: 0, nodes: [] }))
    })

    const turn = await latest('branch')
    expect(turn.model).toBe('model-a')
    expect(turnsOf('branch')).toHaveLength(1)
  })

  it.each(['after leaving and returning', 'on Reload'])(
    'starts a concept that could not be read %s, with the model it was asked with',
    async (when) => {
      server.failNext('GET', /\/points\/p1\/tree$/, { status: 400, detail: 'offline' })
      const view = open({ deepLearn: request })
      await screen.findByRole('button', { name: 'Reload' })
      if (when === 'on Reload') {
        view.rerender(panel({ deepLearn: request, model: 'model-b' }))
        click('Reload')
      } else {
        view.unmount()
        open({ model: 'model-b' })
      }

      const turn = await latest('branch')
      expect(turn.model).toBe('model-a')
      expect(await screen.findByRole('button', { name: 'Stop' })).toBeVisible()
      expect(turnsOf('branch')).toHaveLength(1)
    },
  )
})

describe('requests on a note before its tree is read', () => {
  const RELOAD_HINT = 'Reload to send this question.'
  const diagram = { title: 'TLB path', alt: 'CPU asks the TLB', svg: '<svg viewBox="0 0 10 10"></svg>' }
  const noteTree = () => server.calls('GET', /\/notes\/task-a\/tree$/)

  const clickDiagram = async () =>
    fireEvent.click(await screen.findByRole('button', { name: 'Ask about this diagram' }))
  const backToExplain = () => fireEvent.click(screen.getByRole('tab', { name: 'Explain' }))
  const questionOf = (turn: { input: { kind: string; question?: string | null } }) =>
    turn.input.kind === 'branch' ? turn.input.question : null

  it('takes a question while the tree is read, shows it, and answers it once', async () => {
    const slow = holdNext('GET', /\/notes\/task-a\/tree$/)
    open()
    await ask('Why slow?')
    expect(screen.getByRole('tab', { name: 'Deep dive' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('Why slow?')).toBeVisible()
    expect(screen.queryByText(RELOAD_HINT)).toBeNull()
    await waitFor(() => expect(noteTree()).toHaveLength(1))
    expect(turnsOf('branch')).toHaveLength(0)

    await act(async () => {
      slow.resolve(Response.json({ task_id: 'task-a', version: 0, nodes: [] }))
    })

    const turn = await latest('branch')
    expect(turn.input).toMatchObject({ kind: 'branch', question: 'Why slow?' })
    expect(await screen.findByRole('article', { name: 'Why slow?' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull()
  })

  it('keeps a question the tree could not be read for until the reader is back', async () => {
    server.failNext('GET', /\/notes\/task-a\/tree$/, { status: 400, detail: 'offline' })
    const view = open()
    await ask('Why slow?')
    expect(await screen.findByText(RELOAD_HINT)).toBeVisible()
    expect(screen.getByText('Why slow?')).toBeVisible()
    view.unmount()
    expect(turnsOf('branch')).toHaveLength(0)

    open({ model: 'model-b' })

    const turn = await latest('branch')
    expect(turn.model).toBe('model-a')
    expect(turnsOf('branch')).toHaveLength(1)
    expect(await screen.findByRole('article', { name: 'Why slow?' })).toBeVisible()
    expect(screen.queryByText(RELOAD_HINT)).toBeNull()
  })

  it('sends the question once on Reload', async () => {
    server.failNext('GET', /\/notes\/task-a\/tree$/, { status: 400, detail: 'offline' })
    const view = open()
    await ask('Why slow?')
    await screen.findByText(RELOAD_HINT)
    view.rerender(panel({ model: 'model-b' }))

    click('Reload')

    const turn = await latest('branch')
    expect(turn.model).toBe('model-a')
    settle(turn.id, { output: answer('Sorting.') })
    expect(await screen.findByText('Sorting.')).toBeVisible()
    expect(turnsOf('branch').map(questionOf)).toEqual(['Why slow?'])
    expect(starts()).toBe(1)
  })

  it('drops a dismissed question', async () => {
    server.failNext('GET', /\/notes\/task-a\/tree$/, { status: 400, detail: 'offline' })
    open()
    await ask('Why slow?')
    await screen.findByText(RELOAD_HINT)

    click('Dismiss')
    expect(screen.queryByText('Why slow?')).toBeNull()
    click('Reload')

    expect(await screen.findByText(/^Select a passage in the note/)).toBeVisible()
    expect(turnsOf('branch')).toHaveLength(0)
  })

  it('carries out a diagram click once though the reader left before the tree was read', async () => {
    server.setExplanation('task-a', stored('Summary', { diagram }))
    const slow = holdNext('GET', /\/notes\/task-a\/tree$/)
    const view = open()
    await clickDiagram()
    expect(screen.getByRole('tab', { name: 'Deep dive' })).toHaveAttribute('aria-selected', 'true')
    await waitFor(() => expect(noteTree()).toHaveLength(1))
    view.unmount()

    await act(async () => {
      slow.resolve(Response.json({ task_id: 'task-a', version: 0, nodes: [] }))
    })
    const turn = await latest('branch')
    expect(turn.input).toMatchObject({ kind: 'branch', anchor: { text: 'TLB path', source: 'diagram' } })
    open()

    expect(await screen.findByRole('article', { name: 'TLB path' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Stop' })).toBeVisible()
    expect(turnsOf('branch')).toHaveLength(1)
  })

  it('answers questions in the order they were asked, each once', async () => {
    const slow = holdNext('GET', /\/notes\/task-a\/tree$/)
    open()
    await ask('First?')
    backToExplain()
    await ask('Second?')
    await waitFor(() => expect(noteTree()).toHaveLength(1))

    await act(async () => {
      slow.resolve(Response.json({ task_id: 'task-a', version: 0, nodes: [] }))
    })

    await waitFor(() => expect(turnsOf('branch')).toHaveLength(2))
    expect(turnsOf('branch').map(questionOf)).toEqual(['First?', 'Second?'])
    expect(runtime.documents.asked('task-a').getSnapshot()).toEqual([])
  })

  it('opens the card a diagram click already has instead of asking again', async () => {
    server.setExplanation('task-a', stored('Summary', { diagram }))
    const slow = holdNext('GET', /\/notes\/task-a\/tree$/)
    open()
    await clickDiagram()
    const cards = [
      node('root01', null, 'Cache', 'Stored.'),
      { ...node('root02', null, 'TLB path', 'Known.'), anchor_source: 'diagram' as const, anchor_start: null },
    ]

    await act(async () => {
      slow.resolve(Response.json({ task_id: 'task-a', version: 1, nodes: cards }))
    })

    expect(await screen.findByText('Known.')).toBeVisible()
    expect(screen.getByRole('button', { name: 'TLB path' })).toHaveAttribute('aria-current', 'location')
    expect(turnsOf('branch')).toHaveLength(0)
  })

  it.each(['after the read', 'before the read'])(
    'opens a diagram card the reader left before the read, returning %s',
    async (when) => {
      server.setExplanation('task-a', stored('Summary', { diagram }))
      const cards = [
        node('root01', null, 'Cache', 'Stored.'),
        { ...node('root02', null, 'TLB path', 'Known.'), anchor_source: 'diagram' as const, anchor_start: null },
      ]
      server.setTree('note', 'task-a', { version: 1, nodes: cards })
      const slow = holdNext('GET', /\/notes\/task-a\/tree$/)
      const view = open()
      await clickDiagram()
      await waitFor(() => expect(noteTree()).toHaveLength(1))
      view.unmount()
      const landing = when === 'before the read' ? holdNext('GET', /\/notes\/task-a\/tree$/) : null
      if (landing) open()
      await act(async () => {
        slow.resolve(Response.json({ task_id: 'task-a', version: 1, nodes: cards }))
        landing?.resolve(Response.json({ task_id: 'task-a', version: 1, nodes: cards }))
      })
      if (when === 'after the read') {
        await waitFor(() => expect(runtime.documents.asked('task-a').getSnapshot()).toHaveLength(1))
        open()
      }

      await waitFor(() => expect(runtime.documents.asked('task-a').getSnapshot()).toEqual([]))
      expect(await screen.findByText('Known.')).toBeVisible()
      expect(screen.getByRole('button', { name: 'TLB path' })).toHaveAttribute('aria-current', 'location')
      expect(turnsOf('branch')).toHaveLength(0)
    },
  )

  it('opens a new question asked before the read when the reader returns before it lands', async () => {
    const slow = holdNext('GET', /\/notes\/task-a\/tree$/)
    const view = open()
    await ask('Why slow?')
    await waitFor(() => expect(noteTree()).toHaveLength(1))
    view.unmount()
    const landing = holdNext('GET', /\/notes\/task-a\/tree$/)
    open({ model: 'model-b' })
    await waitFor(() => expect(noteTree()).toHaveLength(2))

    await act(async () => {
      slow.resolve(Response.json({ task_id: 'task-a', version: 0, nodes: [] }))
      landing.resolve(Response.json({ task_id: 'task-a', version: 0, nodes: [] }))
    })

    const turn = await latest('branch')
    expect(turn.model).toBe('model-a')
    expect(screen.getByRole('button', { name: 'Why slow?' })).toHaveAttribute('aria-current', 'location')
    expect(turnsOf('branch')).toHaveLength(1)
  })

  it('opens a draft that names the limit when the tree turns out to be full', async () => {
    const slow = holdNext('GET', /\/notes\/task-a\/tree$/)
    const view = open()
    await ask('One more?')
    await waitFor(() => expect(noteTree()).toHaveLength(1))
    view.unmount()
    server.setTree('note', 'task-a', { version: 1, nodes: [], hidden_count: 200 })
    await act(async () => {
      slow.resolve(Response.json(treeBody('note', 'task-a')))
    })

    open()

    expect(await screen.findByText('This note has reached its branch limit.')).toBeVisible()
    expect(screen.getByText('One more?')).toBeVisible()
    expect(turnsOf('branch')).toHaveLength(0)
  })

  it('stays quiet for a note deleted meanwhile', async () => {
    const note = holdNext('GET', /\/notes\/task-a\/tree$/)
    const concept = holdNext('GET', /\/points\/p1\/tree$/)
    const view = open({ deepLearn: { pointId: 'p1', term: 'QA-TLB', requestId: 1 } })
    await waitFor(() => expect(server.calls('GET', /\/points\/p1\/tree$/)).toHaveLength(1))
    backToExplain()
    await ask('Why slow?')
    await waitFor(() => expect(noteTree()).toHaveLength(1))
    view.unmount()
    act(() => runtime.forgetNote('task-a'))

    await act(async () => {
      note.resolve(Response.json({ task_id: 'task-a', version: 0, nodes: [] }))
      concept.resolve(Response.json({ point_id: 'p1', version: 0, nodes: [] }))
    })
    open()

    expect(await screen.findByText(/^Select a passage in the note/)).toBeVisible()
    expect(turnsOf('branch')).toHaveLength(0)
  })
})

describe('questions and follow-ups on a read tree', () => {
  const questionOf = (turn: { input: { kind: string; question?: string | null } }) =>
    turn.input.kind === 'branch' ? turn.input.question : null

  it('runs a question once while it is being answered', async () => {
    const view = open()
    deepDive()
    await ask('Same?')
    await latest('branch')
    view.unmount()

    open()
    await ask('Same?')
    await ask('Another?')

    await waitFor(() => expect(turnsOf('branch')).toHaveLength(2))
    expect(turnsOf('branch').map(questionOf)).toEqual(['Same?', 'Another?'])
    expect(starts()).toBe(2)
  })

  it('lets go of a failed request whose card was deleted elsewhere', async () => {
    const cards = [node('root01', null, 'Cache', 'Stored.'), node('root02', null, 'TLB', 'Also stored.')]
    server.setTree('note', 'task-a', { version: 3, nodes: cards })
    const view = open()
    deepDive()
    const card = await screen.findByRole('article', { name: 'Cache' })
    const follow = within(card).getByRole('textbox', { name: 'Follow up' })
    await waitFor(() => expect(follow).toBeEnabled())
    fireEvent.change(follow, { target: { value: 'And on a miss?' } })
    fireEvent.keyDown(follow, { key: 'Enter' })
    const turn = await latest('follow')
    view.unmount()
    settle(turn.id, { status: 'failed', error: 'offline' })
    server.setTree('note', 'task-a', { version: 4, nodes: [cards[1]] })

    open()

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('The card this request belongs to was deleted.'),
    )
    expect(screen.getByText('And on a miss?')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Delete branch' })).toBeEnabled()
    click('Dismiss')
    await waitFor(() => expect(server.calls('DELETE', new RegExp(`/turns/${turn.id}$`))).toHaveLength(1))
    expect(screen.queryByText('And on a miss?')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shows a follow-up that failed while away, and retries it', async () => {
    server.setTree('note', 'task-a', { version: 3, nodes: [node('root01', null, 'Cache', 'Stored.')] })
    const view = open()
    deepDive()
    const follow = await screen.findByRole('textbox', { name: 'Follow up' })
    await waitFor(() => expect(follow).toBeEnabled())
    fireEvent.change(follow, { target: { value: 'And on a miss?' } })
    fireEvent.keyDown(follow, { key: 'Enter' })
    const turn = await latest('follow')
    view.unmount()
    settle(turn.id, { status: 'failed', error: 'offline' })

    open()

    expect(await screen.findByRole('alert')).toHaveTextContent('offline')
    click('Try again')
    const retry = await latest('follow')
    expect(retry.id).not.toBe(turn.id)
    settle(retry.id, { output: answer('Walk the table.') })
    expect(await screen.findByText('Walk the table.')).toBeVisible()
  })

  it('leaves a stopped concept run stopped on return', async () => {
    const view = open({ deepLearn: { pointId: 'p1', term: 'QA-TLB', requestId: 1 } })
    const turn = await latest('branch')
    click('Stop')
    await waitFor(() => expect(server.turns.get(turn.id)?.status).toBe('stopped'))
    view.unmount()

    open()

    expect(await screen.findByRole('button', { name: 'Study this concept' })).toBeVisible()
    expect(turnsOf('branch')).toHaveLength(1)
    expect(server.turns.get(turn.id)?.status).toBe('stopped')
  })

  it('finishes a follow-up asked before leaving, with the model it was asked with', async () => {
    server.setTree('note', 'task-a', { version: 3, nodes: [node('root01', null, 'Cache', 'Stored.')] })
    const view = open()
    deepDive()
    const follow = await screen.findByRole('textbox', { name: 'Follow up' })
    await waitFor(() => expect(follow).toBeEnabled())
    fireEvent.change(follow, { target: { value: 'And on a miss?' } })
    fireEvent.keyDown(follow, { key: 'Enter' })
    view.rerender(panel({ model: 'model-b' }))
    const turn = await latest('follow')
    expect(turn.model).toBe('model-a')
    view.unmount()

    settle(turn.id, { output: answer('Walk the table.') })

    const card = server.noteTrees.get('task-a')?.nodes.find((item) => item.id === 'root01')
    expect(card?.follow_ups).toEqual([expect.objectContaining({ answer: 'Walk the table.', model: 'model-a' })])
  })
})

describe('a linked branch and the note it belongs to', () => {
  const POINT = '11111111-1111-4111-8111-111111111111'
  const POINT_LINK = `point.${POINT}.tlb001`
  const NOTES = ['task-a', 'task-b'].map(
    (taskId) => ({ id: `${taskId}-note.md`, taskId, fileName: 'note.md' }) as HtmlNoteView,
  )

  /** The panel wired to the location hook the way the notes page wires it. */
  function Host({ initial, saving }: { initial: string; saving?: Promise<unknown> }) {
    const [selected, setSelected] = useState(initial)
    const location = useNoteLocation({
      notes: NOTES,
      loadingNotes: false,
      selectedTaskId: selected,
      urlPanels: TEST_URL_PANELS,
      selectNote: async (id) => {
        await saving
        setSelected(NOTES.find((note) => note.id === id)?.taskId ?? selected)
        return true
      },
    })
    return (
      <>
        {NOTES.map(({ taskId }) => (
          <button key={taskId} type="button" onClick={() => setSelected(taskId)}>
            {`Open ${taskId}`}
          </button>
        ))}
        <button type="button" onClick={() => location.setNode('note.sel001', 'vibe')}>
          Branch in the note text
        </button>
        <NotificationProvider>
          <VibeStudyPanel
            scope={{ task_id: selected, kind: 'html_note', file_name: 'note.md' } as never}
            noteTitle={selected}
            selection={{ model: 'model-a', provider: 'p1', thinking: '', select: vi.fn() }}
            unavailableReason={null}
            deepLearn={null}
            activeNodeId={location.urlState.panel === 'vibe' ? location.urlState.node : undefined}
            onSelectNode={(id) => location.setNode(id, 'vibe')}
          />
        </NotificationProvider>
      </>
    )
  }
  const visit = (note: string, branch?: string, saving?: Promise<unknown>) => {
    window.history.replaceState({}, '', `/html-notes?note=${note}&panel=vibe${branch ? `&node=${branch}` : ''}`)
    return render(
      <BrowserRouter>
        <Host initial={note} saving={saving} />
      </BrowserRouter>,
      { wrapper },
    )
  }
  const linked = () => new URLSearchParams(window.location.search).get('node')
  const selectedTab = (name: string) =>
    expect(screen.getByRole('tab', { name })).toHaveAttribute('aria-selected', 'true')
  const explaining = async () => {
    expect(await screen.findByText('Draft for B')).toBeVisible()
    selectedTab('Explain')
    expect(screen.getByRole('button', { name: 'Stop' })).toBeVisible()
    expect(screen.queryByText('TLB answer')).toBeNull()
  }

  beforeEach(() => {
    window.sessionStorage.clear()
    server.setTree('point', POINT, { version: 1, nodes: [node('tlb001', null, 'TLB', 'TLB answer')] })
    server.setTree('note', 'task-a', { version: 1, nodes: [node('sel001', null, 'Paging', 'Paging answer')] })
  })

  it('leaves the other note on its explanation, at once and after returning to the page', async () => {
    const view = visit('task-b')
    await explain()
    const turn = await latest('explain', 'task-b')
    act(() => {
      server.emit(turn.id, { type: 'text', delta: '<summary>Draft for B</summary>' })
    })
    view.unmount()

    const reading = visit('task-a', POINT_LINK)
    expect(await screen.findByText('TLB answer')).toBeVisible()
    click('Open task-b')
    await explaining()
    expect(linked()).toBeNull()
    reading.unmount()

    visit('task-b')
    await explaining()
    expect(server.calls('POST', /\/notes\/task-b\/turns$/)).toHaveLength(1)
  })

  it('opens from a link, from the note text and from a diagram', async () => {
    const diagram = { title: 'TLB path', alt: 'CPU asks the TLB', svg: '<svg viewBox="0 0 10 10"></svg>' }
    server.setExplanation('task-a', stored('Summary', { diagram }))
    visit('task-a', POINT_LINK)
    expect(await screen.findByText('TLB answer')).toBeVisible()
    selectedTab('Deep dive')

    fireEvent.click(screen.getByRole('tab', { name: 'Explain' }))
    expect(linked()).toBeNull()
    click('Branch in the note text')
    expect(await screen.findByText('Paging answer')).toBeVisible()
    expect(linked()).toBe('note.sel001')

    fireEvent.click(screen.getByRole('tab', { name: 'Explain' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Ask about this diagram' }))
    const turn = await latest('branch')
    settle(turn.id, { output: answer('Diagram answer') })
    expect(await screen.findByText('Diagram answer')).toBeVisible()
    await waitFor(() => expect(linked()).toMatch(/^note\.(?!sel001)/))
  })

  it.each([
    ['knowledge point', POINT_LINK],
    ['note', 'note.sel001'],
  ])('stays on Explain chosen just as the linked branch of a %s opens', async (_, link) => {
    // React yields to clicks once 5 ms have passed, as on a slow device: here between every two steps of its work.
    let now = performance.now()
    vi.spyOn(performance, 'now').mockImplementation(() => (now += 6))
    visit('task-a', link)
    // This runs right after the branch is marked on screen, before the effects that name it in the URL.
    await waitFor(() => {
      expect(document.querySelector('[aria-current="location"]')).not.toBeNull()
      screen.getByRole('tab', { name: 'Explain' }).click()
    })
    await flush()

    selectedTab('Explain')
    expect(linked()).toBeNull()
  })

  it('comes back with Back, and Forward leaves the other note where it was', async () => {
    visit('task-a', POINT_LINK)
    expect(await screen.findByText('TLB answer')).toBeVisible()
    click('Open task-b')
    expect(await screen.findByRole('button', { name: 'Explain this note' })).toBeVisible()

    act(() => window.history.back())
    expect(await screen.findByText('TLB answer')).toBeVisible()
    expect(linked()).toBe(POINT_LINK)

    act(() => window.history.forward())
    expect(await screen.findByRole('button', { name: 'Explain this note' })).toBeVisible()
    selectedTab('Explain')
    expect(runtime.documents.positions.get('task-b')).toEqual({ tab: 'explain', point: null })
  })

  it('stays out of the note Back names while the open one is still being saved', async () => {
    const saving = deferred<void>()
    visit('task-b', undefined, saving.promise)
    click('Open task-a')
    await waitFor(() => expect(window.location.search).toContain('note=task-a'))
    act(() => window.history.back())
    await waitFor(() => expect(window.location.search).toContain('note=task-b'))

    click('Branch in the note text')
    await act(async () => saving.resolve())

    expect(await screen.findByRole('button', { name: 'Explain this note' })).toBeVisible()
    expect(linked()).toBeNull()
    expect(runtime.documents.positions.get('task-b')).toEqual({ tab: 'explain', point: null })
  })
})

describe('retelling across the panel', () => {
  const box = () => screen.findByRole('textbox', { name: 'Your retelling' })

  it('closes the retelling box of a deleted branch', async () => {
    server.setTree('note', 'task-a', { version: 1, nodes: [node('root01', null, 'Cache', 'Stored.')] })
    open()
    deepDive()
    const card = await screen.findByRole('article', { name: 'Cache' })
    fireEvent.click(within(card).getByRole('button', { name: 'Retell' }))
    expect(runtime.documents.openModeOf(noteScoped('task-a', 'root01'))).toBe('retell')
    act(() => runtime.documents.startRetell(noteScoped('task-b', 'root01'), 'retell'))

    click('Delete branch')
    click('Delete')

    await waitFor(() => expect(runtime.documents.openModeOf(noteScoped('task-a', 'root01'))).toBeNull())
    expect(runtime.documents.openModeOf(noteScoped('task-b', 'root01'))).toBeNull()
  })

  it('takes the focus when the learner opens it, and leaves it alone when the panel returns', async () => {
    server.setExplanation('task-a', stored('The idea.'))
    const view = open()
    fireEvent.click(await screen.findByRole('button', { name: 'Retell' }))
    expect(await box()).toHaveFocus()
    view.unmount()

    const elsewhere = document.body.appendChild(document.createElement('textarea'))
    elsewhere.focus()
    open()
    await box()
    expect(elsewhere).toHaveFocus()
    elsewhere.remove()

    fireEvent.change(await box(), { target: { value: 'My words' } })
    click('Check my retelling')
    const turn = await latest('retell')
    settle(turn.id, { output: judged('') as never })
    fireEvent.click(await screen.findByRole('button', { name: 'Retell again' }))
    expect(await box()).toHaveFocus()
  })

  it('is judged against the version it retells, also on a retry after returning', async () => {
    const previous = stored('Previous idea.', { created_at: '2025-12-31T00:00:00Z' })
    server.setExplanation('task-a', stored('Current idea.', { previous }))
    const view = open()
    await screen.findByText('Current idea.')
    click('Previous version')
    click('Retell')
    fireEvent.change(await box(), { target: { value: 'My words' } })
    click('Check my retelling')
    const turn = await latest('retell')
    expect(turn.input).toMatchObject({
      kind: 'retell',
      target: { kind: 'explanation', created_at: previous.created_at },
    })
    view.unmount()
    settle(turn.id, { status: 'failed', error: 'no verdict' })

    open()

    expect(await box()).toHaveValue('My words')
    expect(screen.getByRole('button', { name: 'Previous version' })).toHaveAttribute('aria-pressed', 'true')
    click('Check my retelling')
    const retry = await latest('retell')
    expect(retry.input).toMatchObject({ target: { kind: 'explanation', created_at: previous.created_at } })
    settle(retry.id, { status: 'failed', error: 'no verdict' })

    click('Current version')
    click('Check my retelling')
    const current = await latest('retell')
    expect(current.input).toMatchObject({
      target: { kind: 'explanation', created_at: '2026-01-01T00:00:00Z' },
    })
  })

  it('keeps words that were not yet checked', async () => {
    server.setExplanation('task-a', stored('The idea.'))
    const view = open()
    fireEvent.click(await screen.findByRole('button', { name: 'Retell' }))
    fireEvent.change(await box(), { target: { value: 'My words' } })
    view.unmount()

    open()

    expect(await box()).toHaveValue('My words')
    expect(turnsOf('retell')).toHaveLength(0)
  })
})

describe('failed submissions across synchronization', () => {
  const retellBox = () => screen.findByRole('textbox', { name: 'Your retelling' })

  it('keeps a follow-up whose submission was rejected through online and visibilitychange', async () => {
    server.setTree('note', 'task-a', { version: 3, nodes: [node('root01', null, 'Cache', 'Stored.')] })
    open()
    deepDive()
    const follow = await screen.findByRole('textbox', { name: 'Follow up' })
    await waitFor(() => expect(follow).toBeEnabled())
    fireEvent.change(follow, { target: { value: 'And on a miss?' } })
    server.failNext('POST', /\/notes\/task-a\/turns$/, { status: 422, detail: 'The question could not be sent' })
    fireEvent.keyDown(follow, { key: 'Enter' })

    expect(await screen.findByRole('alert')).toHaveTextContent('The question could not be sent')
    expect(screen.getByText('And on a miss?')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeVisible()
    await flush()
    const [start] = submitted()
    const reads = server.calls('GET', /\/vibe-study\/turns$/).length

    goOnline()
    await waitFor(() => expect(server.calls('GET', /\/vibe-study\/turns$/)).toHaveLength(reads + 1))
    await flush()

    expect(screen.getByRole('alert')).toHaveTextContent('The question could not be sent')
    expect(screen.getByText('And on a miss?')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeVisible()
    await waitFor(() => expect(eventsOf(start.turn_id)).toHaveLength(1))

    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    returnToTab()
    await waitFor(() => expect(server.calls('GET', /\/vibe-study\/turns$/)).toHaveLength(reads + 2))
    await flush()

    expect(screen.getByRole('alert')).toHaveTextContent('The question could not be sent')
    expect(screen.getByText('And on a miss?')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeVisible()
  })

  it('keeps a 402-rejected explanation with its stored explanation after going online', async () => {
    server.setExplanation('task-a', stored('Stored idea.'))
    open()
    expect(await screen.findByText('Stored idea.')).toBeVisible()
    server.failNext('POST', /\/notes\/task-a\/turns$/, { status: 402, detail: 'Payment Required' })
    click('Regenerate')

    expect(await screen.findByRole('alert')).toHaveTextContent('Insufficient token balance for this request')
    expect(screen.getByText('Stored idea.')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Regenerate' })).toBeEnabled()
    await flush()
    const [start] = submitted()
    const reads = server.calls('GET', /\/vibe-study\/turns$/).length

    goOnline()
    await waitFor(() => expect(server.calls('GET', /\/vibe-study\/turns$/)).toHaveLength(reads + 1))
    await flush()

    expect(screen.getByRole('alert')).toHaveTextContent('Insufficient token balance for this request')
    expect(screen.getByText('Stored idea.')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Regenerate' })).toBeEnabled()
    await waitFor(() => expect(eventsOf(start.turn_id)).toHaveLength(1))
  })

  it('checks the events of a lost submission on going online and keeps the failure until they answer', async () => {
    open()
    expect(await screen.findByRole('button', { name: 'Explain this note' })).toBeEnabled()
    server.override('POST', /\/notes\/task-a\/turns$/, async (request) => {
      const start = request.body as StartTurnBody
      const turn = server.addTurn({
        id: start.turn_id,
        task_id: 'task-a',
        input: start.input,
        model: start.model,
        provider: start.provider,
      })
      server.settle(turn.id, { output: explanationBody('Answered while away.') })
      return Response.json({ detail: 'Bad Gateway' }, { status: 502 })
    })
    await explain()

    expect(await screen.findByRole('alert')).toHaveTextContent('Bad Gateway')
    expect(screen.queryByText('Answered while away.')).toBeNull()
    await flush()
    const [start] = submitted()
    const release = deferred<void>()
    server.override('GET', new RegExp(`/agent/turns/${start.turn_id}/events$`), async () => {
      await release.promise
      return undefined
    })
    const reads = server.calls('GET', /\/vibe-study\/turns$/).length

    goOnline()
    await waitFor(() => expect(server.calls('GET', /\/vibe-study\/turns$/)).toHaveLength(reads + 1))
    await flush()

    await waitFor(() => expect(eventsOf(start.turn_id)).toHaveLength(1))
    expect(screen.getByRole('alert')).toHaveTextContent('Bad Gateway')
    expect(screen.queryByText('Answered while away.')).toBeNull()

    await act(async () => {
      release.resolve()
    })

    expect(await screen.findByText('Answered while away.')).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('keeps retelling words typed into a box with history after going online', async () => {
    server.setExplanation('task-a', stored('The idea.'))
    server.addRetell(
      'task-a',
      'retell',
      { kind: 'explanation', created_at: '2026-01-01T00:00:00Z' },
      judged('Old feedback').entry,
    )
    open()
    expect(await screen.findByText('The idea.')).toBeVisible()
    click('Retell')
    expect(await screen.findByText('Old feedback')).toBeVisible()
    click('Retell again')
    fireEvent.change(await retellBox(), { target: { value: 'New words' } })
    server.failNext('POST', /\/notes\/task-a\/turns$/, { status: 402, detail: 'Payment Required' })
    click('Check my retelling')

    expect(await screen.findByRole('alert')).toHaveTextContent('Your balance is too low to check this')
    expect(await retellBox()).toHaveValue('New words')
    await flush()
    const [start] = submitted()
    const reads = server.calls('GET', /\/vibe-study\/turns$/).length

    goOnline()
    await waitFor(() => expect(server.calls('GET', /\/vibe-study\/turns$/)).toHaveLength(reads + 1))
    await flush()

    expect(screen.getByRole('alert')).toHaveTextContent('Your balance is too low to check this')
    expect(await retellBox()).toHaveValue('New words')
    expect(screen.queryByRole('button', { name: 'Retell again' })).toBeNull()
    await waitFor(() => expect(eventsOf(start.turn_id)).toHaveLength(1))
  })
})

describe('stops that have not reached the server', () => {
  it('retries an undelivered stop on going online and keeps the run hidden', async () => {
    open()
    await explain()
    const turn = await latest('explain')
    const restore = server.failWhile('DELETE', /\/vibe-study\/turns\//, 'offline')
    click('Stop')

    await waitFor(() => expect(stopOf(turn.id)).toHaveLength(1))
    expect(await screen.findByRole('button', { name: 'Explain this note' })).toBeVisible()
    await flush()
    const reads = server.calls('GET', /\/vibe-study\/turns$/).length

    goOnline()
    await waitFor(() => expect(server.calls('GET', /\/vibe-study\/turns$/)).toHaveLength(reads + 1))
    await flush()

    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Explain this note' })).toBeVisible()
    await waitFor(() => expect(stopOf(turn.id).length).toBeGreaterThan(1))
    expect(server.turns.get(turn.id)?.status).toBe('running')

    restore()
    goOnline()

    await waitFor(() => expect(server.turns.get(turn.id)?.status).toBe('stopped'))
    await flush()
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Explain this note' })).toBeVisible()
    expect(turnsOf('explain')).toHaveLength(1)
    expect(server.explanations.get('task-a')).toBeUndefined()
  })

  it('delivers the stop before starting a new explanation asked for meanwhile', async () => {
    open()
    await explain()
    const first = await latest('explain')
    const restore = server.failWhile('DELETE', /\/vibe-study\/turns\//, 'offline')
    click('Stop')
    await waitFor(() => expect(stopOf(first.id)).toHaveLength(1))
    expect(await screen.findByRole('button', { name: 'Explain this note' })).toBeVisible()
    click('Explain this note')
    await flush()

    expect(starts()).toBe(1)

    restore()
    goOnline()

    await waitFor(() => expect(server.turns.get(first.id)?.status).toBe('stopped'))
    await waitFor(() => expect(starts()).toBe(2))
    const second = await latest('explain')
    expect(second.id).not.toBe(first.id)
    const stopOrder = server.requests.findIndex(
      (request) => request.method === 'DELETE' && request.path.endsWith(`/turns/${first.id}`),
    )
    const createOrder = server.requests.findIndex(
      (request) =>
        request.method === 'POST' &&
        request.path.endsWith('/notes/task-a/turns') &&
        (request.body as StartTurnBody).turn_id === second.id,
    )
    expect(stopOrder).toBeGreaterThanOrEqual(0)
    expect(stopOrder).toBeLessThan(createOrder)
    expect(submitted()[1].turn_id).toBe(second.id)
    expect(second.status).toBe('running')
    expect(await screen.findByRole('button', { name: 'Stop' })).toBeVisible()
  })
})

describe('a regenerated explanation with an unsaved original', () => {
  const firstUnsaved = async () => {
    open()
    server.setSaveFailure('disk full')
    await explain()
    const first = await latest('explain')
    settle(first.id, { output: explanationBody('First idea.'), save_error: 'disk full' })
    expect(await screen.findByText('First idea.')).toBeVisible()
    expect(screen.getByRole('alert')).toHaveTextContent('disk full')
    expect(screen.getByRole('button', { name: 'Save again' })).toBeVisible()
    return first
  }

  it('shows the original explanation after a regeneration is stopped', async () => {
    const first = await firstUnsaved()
    server.setSaveFailure(null)
    click('Regenerate')
    const second = await latest('explain')
    expect(second.id).not.toBe(first.id)
    expect(server.explanations.get('task-a')?.summary).toBe('First idea.')

    click('Stop')

    await waitFor(() => expect(server.turns.get(second.id)?.status).toBe('stopped'))
    expect(await screen.findByText('First idea.')).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('button', { name: 'Regenerate' })).toBeEnabled()
  })

  it('returns to the original explanation and Save again when the server refuses to store it', async () => {
    const first = await firstUnsaved()
    click('Regenerate')

    expect(await screen.findByRole('alert')).toHaveTextContent('disk full')
    expect(screen.getByText('First idea.')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Save again' })).toBeVisible()
    expect(submitted()).toHaveLength(2)
    expect(turnsOf('explain')).toHaveLength(1)
    expect(server.turns.get(first.id)?.save_error).toBe('disk full')
  })
})

describe('retrying a failed turn with its saved source', () => {
  const claude = { model: 'claude-model', provider: 'agent:claude', thinking: 'high' }
  const defaultSource = { model: 'default-model', provider: 'openrouter', thinking: '' }

  function restart() {
    runtime.dispose()
    runtime = createVibeRuntime()
  }

  function openLive(initial: { model: string; provider: string; thinking: string }, props: PanelProps = {}) {
    const noteId = props.noteId ?? 'task-a'
    function Harness() {
      const [choice, setChoice] = useState(initial)
      return (
        <NotificationProvider>
          <VibeStudyPanel
            scope={noteScope(noteId)}
            noteTitle={noteId}
            selection={{
              ...choice,
              select: (model, provider, thinking = '') => setChoice({ model, provider, thinking }),
            }}
            unavailableReason={null}
            deepLearn={props.deepLearn ?? null}
            studySelection={null}
          />
          <NotificationContainer />
        </NotificationProvider>
      )
    }
    return render(
      <BrowserRouter>
        <Harness />
      </BrowserRouter>,
      { wrapper },
    )
  }

  const submittedFrom = (provider: string) => submitted().filter((body) => body.provider === provider)
  const visiblePanel = () => document.querySelector<HTMLElement>('[role="tabpanel"]:not([hidden])')!

  it('retries a failed branch with its saved source, model and thinking after a refresh', async () => {
    const view = open(claude)
    deepDive()
    await ask('Why?')
    const first = await latest('branch')
    expect(first).toMatchObject({ provider: 'agent:claude', model: 'claude-model', thinking: 'high' })
    settle(first.id, { status: 'failed', error: 'provider down' })
    expect(await screen.findByRole('alert')).toHaveTextContent('provider down')
    view.unmount()
    restart()

    open(defaultSource)
    deepDive()
    expect(await screen.findByRole('alert')).toHaveTextContent('provider down')
    expect(screen.getByText('Retry uses Claude Opus from Claude Code.')).toBeVisible()
    click('Try again')

    const retry = await latest('branch')
    expect(retry).toMatchObject({ provider: 'agent:claude', model: 'claude-model', thinking: 'high' })
    expect(submittedFrom('openrouter')).toHaveLength(0)
  })

  it('retries a failed follow-up with its saved source, model and thinking after a refresh', async () => {
    server.setTree('note', 'task-a', { version: 3, nodes: [node('root01', null, 'Cache', 'Stored.')] })
    const view = open(claude)
    deepDive()
    const follow = await screen.findByRole('textbox', { name: 'Follow up' })
    await waitFor(() => expect(follow).toBeEnabled())
    fireEvent.change(follow, { target: { value: 'And on a miss?' } })
    fireEvent.keyDown(follow, { key: 'Enter' })
    const first = await latest('follow')
    expect(first).toMatchObject({ provider: 'agent:claude', model: 'claude-model', thinking: 'high' })
    settle(first.id, { status: 'failed', error: 'provider down' })
    expect(await screen.findByRole('alert')).toHaveTextContent('provider down')
    view.unmount()
    restart()

    open(defaultSource)
    deepDive()
    const card = await screen.findByRole('article', { name: 'Cache' })
    expect(await within(card).findByRole('alert')).toHaveTextContent('provider down')
    expect(within(card).getByText('Retry uses Claude Opus from Claude Code.')).toBeVisible()
    click('Try again')

    const retry = await latest('follow')
    expect(retry).toMatchObject({ provider: 'agent:claude', model: 'claude-model', thinking: 'high' })
    expect(submittedFrom('openrouter')).toHaveLength(0)
  })

  it('retries a failed explanation with its saved source, model and thinking after a refresh', async () => {
    const view = open(claude)
    await explain()
    const first = await latest('explain')
    expect(first).toMatchObject({ provider: 'agent:claude', model: 'claude-model', thinking: 'high' })
    settle(first.id, { status: 'failed', error: 'provider down' })
    expect(await screen.findByRole('alert')).toHaveTextContent('provider down')
    view.unmount()
    restart()

    open(defaultSource)
    expect(await screen.findByRole('alert')).toHaveTextContent('provider down')
    expect(screen.getByText('Retry uses Claude Opus from Claude Code.')).toBeVisible()
    await explain()

    const retry = await latest('explain')
    expect(retry).toMatchObject({ provider: 'agent:claude', model: 'claude-model', thinking: 'high' })
    expect(submittedFrom('openrouter')).toHaveLength(0)
  })

  it('retries a failed retelling with its saved source, model and thinking after a refresh', async () => {
    server.setExplanation('task-a', stored('The idea.'))
    const view = open(claude)
    fireEvent.click(await screen.findByRole('button', { name: 'Retell' }))
    fireEvent.change(await screen.findByRole('textbox', { name: 'Your retelling' }), {
      target: { value: 'My words' },
    })
    click('Check my retelling')
    const first = await latest('retell')
    expect(first).toMatchObject({ provider: 'agent:claude', model: 'claude-model', thinking: 'high' })
    settle(first.id, { status: 'failed', error: 'no verdict' })
    expect(await screen.findByRole('alert')).toHaveTextContent('no verdict')
    view.unmount()
    restart()

    open(defaultSource)
    expect(await screen.findByRole('alert')).toHaveTextContent('no verdict')
    expect(await screen.findByRole('textbox', { name: 'Your retelling' })).toHaveValue('My words')
    expect(screen.getByText('Retry uses Claude Opus from Claude Code.')).toBeVisible()
    click('Check my retelling')

    const retry = await latest('retell')
    expect(retry).toMatchObject({ provider: 'agent:claude', model: 'claude-model', thinking: 'high' })
    expect(submittedFrom('openrouter')).toHaveLength(0)
  })

  it('uses the source picked in the panel after a refresh and keeps it through syncs', async () => {
    const view = open(claude)
    deepDive()
    await ask('Why?')
    const first = await latest('branch')
    settle(first.id, { status: 'failed', error: 'provider down' })
    expect(await screen.findByRole('alert')).toHaveTextContent('provider down')
    view.unmount()
    restart()

    openLive(defaultSource)
    deepDive()
    expect(await screen.findByRole('alert')).toHaveTextContent('provider down')
    const user = userEvent.setup()
    await user.click(within(visiblePanel()).getByRole('button', { name: /Default Model/ }))
    await user.click(screen.getByRole('option', { name: 'Plain Model' }))
    await user.click(within(visiblePanel()).getByRole('button', { name: 'Thinking: Default' }))
    await user.click(screen.getByRole('menuitemradio', { name: 'High' }))
    expect(within(visiblePanel()).getByRole('button', { name: /Plain Model/ })).toBeVisible()

    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    const reads = server.calls('GET', /\/vibe-study\/turns$/).length
    returnToTab()
    await waitFor(() => expect(server.calls('GET', /\/vibe-study\/turns$/)).toHaveLength(reads + 1))
    await flush()

    click('Try again')
    const retry = await latest('branch')
    expect(retry).toMatchObject({ provider: 'agent:plain', model: 'plain-model', thinking: 'high' })

    settle(retry.id, { status: 'failed', error: 'still down' })
    expect(await screen.findByRole('alert')).toHaveTextContent('still down')
    const again = server.calls('GET', /\/vibe-study\/turns$/).length
    returnToTab()
    await waitFor(() => expect(server.calls('GET', /\/vibe-study\/turns$/)).toHaveLength(again + 1))
    await flush()

    click('Try again')
    const second = await latest('branch')
    expect(second).toMatchObject({ provider: 'agent:plain', model: 'plain-model', thinking: 'high' })
    expect(submitted().map((body) => [body.provider, body.model, body.thinking])).toEqual([
      ['agent:claude', 'claude-model', 'high'],
      ['agent:plain', 'plain-model', 'high'],
      ['agent:plain', 'plain-model', 'high'],
    ])
    expect(submittedFrom('openrouter')).toHaveLength(0)
  })

  it('keeps showing why the saved source is unavailable and retries it again without using the default Endpoint', async () => {
    const view = open(claude)
    deepDive()
    await ask('Why?')
    const first = await latest('branch')
    settle(first.id, { status: 'failed', error: 'provider down' })
    expect(await screen.findByRole('alert')).toHaveTextContent('provider down')
    view.unmount()
    restart()

    open(defaultSource)
    deepDive()
    expect(await screen.findByRole('alert')).toHaveTextContent('provider down')
    let attempts = 0
    server.override('POST', /\/notes\/task-a\/turns$/, () => {
      if (attempts++ > 0) return undefined
      return Response.json(
        { error: { code: 'not_signed_in', message: 'Claude Code is not signed in. Run `claude login`.' } },
        { status: 503 },
      )
    })
    click('Try again')

    expect(await screen.findByRole('alert')).toHaveTextContent('Claude Code is not signed in')
    expect(screen.getByRole('article', { name: 'Why?' })).toBeVisible()
    expect(submitted().slice(-1)[0]).toMatchObject({
      provider: 'agent:claude',
      model: 'claude-model',
      thinking: 'high',
    })
    expect(submittedFrom('openrouter')).toHaveLength(0)

    click('Try again')
    const retry = await latest('branch')
    expect(retry).toMatchObject({ provider: 'agent:claude', model: 'claude-model', thinking: 'high' })
    expect(submittedFrom('openrouter')).toHaveLength(0)
  })

  it('shows the retry source only when it differs from the current selection', async () => {
    const first = open(claude)
    deepDive()
    await ask('Why?')
    const turn = await latest('branch')
    settle(turn.id, { status: 'failed', error: 'provider down' })
    expect(await screen.findByRole('alert')).toHaveTextContent('provider down')
    first.unmount()
    restart()

    const same = open(claude)
    deepDive()
    expect(await screen.findByRole('alert')).toHaveTextContent('provider down')
    expect(screen.queryByText('Retry uses Claude Opus from Claude Code.')).toBeNull()
    same.unmount()
    restart()

    open(defaultSource)
    deepDive()
    expect(await screen.findByRole('alert')).toHaveTextContent('provider down')
    expect(screen.getByText('Retry uses Claude Opus from Claude Code.')).toBeVisible()
  })

  it('retries a failed explanation with its saved source when no model is currently selected', async () => {
    const first = open(claude)
    await explain()
    const turn = await latest('explain')
    settle(turn.id, { status: 'failed', error: 'provider down' })
    expect(await screen.findByRole('alert')).toHaveTextContent('provider down')
    first.unmount()
    restart()

    open({ model: '', provider: '', thinking: '' })
    expect(await screen.findByRole('alert')).toHaveTextContent('provider down')
    const button = screen.getByRole('button', { name: 'Explain this note' })
    expect(button).toBeEnabled()
    fireEvent.click(button)

    const retry = await latest('explain')
    expect(retry).toMatchObject({ provider: 'agent:claude', model: 'claude-model', thinking: 'high' })
    expect(submittedFrom('openrouter')).toHaveLength(0)
  })
})
