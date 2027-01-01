import { setTestLanguage, testChineseErrors, testLocale } from '@/test/localeI18n'
import { StrictMode, useState } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ModelCatalogSource } from '../../services/api'
import type { VibeBranchNode, VibeExplanation } from '../../services/api/vibeStudyApi'
import type { WorkbenchPanelOwner } from '../../platform/slots'
import { NotificationContainer, NotificationProvider } from '../NotificationSystem'
import { VibeStudyPanel, type DeepLearnRequest } from './VibeStudyPanel'
import { usePurposeModelSelection } from '../../hooks/usePurposeModelSelection'
import { PurposeCatalogProvider } from '../../platform/PurposeCatalogProvider'
import { VibePanel } from './vibeComponents'
import { createVibeStore } from './vibeStore'
import { createVibeRuntime, useObservable, VibeRuntimeContext, type VibeRuntime } from './vibeRuntime'
import { createVibeTestServer, type VibeTestServer } from './vibeTestServer'
import type { StudyRequest } from './DeepDiveView'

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
  useTranslation: () => testLocale ?? ({
    i18n: { language: 'en', resolvedLanguage: 'en' },
    t: (key: string, options?: Record<string, unknown>) =>
      Object.entries(options ?? {}).reduce((text, [name, value]) => text.replace(`{{${name}}}`, String(value)), key),
  }),
}))

const modelDefaultsState = vi.hoisted(() => ({
  current: null as {
    defaults: Record<string, { endpoint_id: string; model: string; thinking: string; source: string; invalidated: null }> | null
    loading?: boolean
    error?: string | null
    savingPurpose?: null
    refreshDefaults?: () => Promise<void>
    saveDefault: ReturnType<typeof vi.fn>
  } | null,
}))

const catalogState = vi.hoisted(() => ({
  current: {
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
        models: [
          { id: 'qwen3.8:27b', label: 'qwen3.8:27b', thinking_options: [], blocked: {} },
          { id: 'model-a', label: 'model-a', thinking_options: [], blocked: {} },
        ],
      },
    ] as ModelCatalogSource[],
    status: 'ready' as 'loading' | 'ready' | 'failed',
    error: null as string | null,
    refresh: vi.fn(),
  },
}))

vi.mock('../../contexts/ModelCatalogContext', () => ({
  useModelCatalog: () => catalogState.current,
  useOptionalModelCatalog: () => catalogState.current,
}))
vi.mock('../../contexts/ModelDefaultsContext', () => ({
  useOptionalModelDefaults: () => modelDefaultsState.current,
  useModelDefaults: () => modelDefaultsState.current,
}))
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => vi.fn(),
}))
vi.mock('../MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <p>{content}</p> }))
vi.mock('../ChatInterface/AgentStepTrail', () => ({ AgentStepTrail: () => null }))

const scope = { task_id: 'task-1', kind: 'html_note' } as never
const SVG = '<svg viewBox="0 0 10 10"><rect width="5" height="5"/></svg>'
const passage = {
  id: 'select01',
  taskId: 'task-1',
  source: 'note' as const,
  text: 'A translation cache',
  start: 48,
  reference: 'The TLB is a translation cache.',
}
const selectionOf = (model = 'qwen3.8:27b', provider = 'p1', thinking = '') => ({
  model,
  provider,
  thinking,
  select: vi.fn(),
})
function endpointSource(
  source: string,
  label: string,
  models: string[],
  extra: Partial<ModelCatalogSource> = {},
): ModelCatalogSource {
  return {
    source,
    provider_id: 'pi',
    endpoint_id: source,
    label,
    kind: 'endpoint',
    driver: 'openai_chat',
    is_default: false,
    usable: true,
    code: '',
    reason: '',
    models: models.map((id) => ({
      id,
      label: id === 'vibe-default' ? 'Vibe Default' : id === 'vibe-other' ? 'Vibe Other' : id,
      thinking_options: [],
      blocked: {},
    })),
    ...extra,
  }
}
const stored = (overrides: Partial<VibeExplanation> = {}): VibeExplanation => ({
  mode: 'draw',
  summary: 'The TLB caches page translations.',
  diagram: { title: 'TLB path', alt: 'CPU asks the TLB', svg: SVG },
  steps: [],
  model: 'qwen3.8:27b',
  created_at: '2026-01-01T00:00:00Z',
  stale: false,
  ...overrides,
})
const body = (summary: string) => ({
  mode: 'draw',
  summary,
  diagram: null,
  steps: [],
  model: 'qwen3.8:27b',
})
const node = (
  id: string,
  parent: string | null,
  anchor: string,
  answer: string,
  extra: Partial<VibeBranchNode> = {},
): VibeBranchNode => ({
  id,
  parent_id: parent,
  anchor_text: anchor,
  answer,
  diagram: null,
  model: 'qwen3.8:27b',
  created_at: '2026-01-01T00:00:00Z',
  ...extra,
})

let server: VibeTestServer
let runtime: VibeRuntime

function withNotifications(element: JSX.Element) {
  return (
    <VibeRuntimeContext.Provider value={runtime}>
      <NotificationProvider>
        {element}
        <NotificationContainer />
      </NotificationProvider>
    </VibeRuntimeContext.Provider>
  )
}

function panel(
  props: {
    taskId?: string
    deepLearn?: DeepLearnRequest | null
    model?: string
    selection?: ReturnType<typeof selectionOf>
    unavailableReason?: string | null
    readAttempt?: number
    noteMarkdown?: string
    studySelection?: StudyRequest | null
    activeNodeId?: string
    studyRevision?: number
    onNoteBranches?: (taskId: string, nodes: VibeBranchNode[]) => void
    onRevealPassage?: (text: string, start?: number) => void
    onSelectNode?: (id?: string) => void
    onTrashed?: (id: string) => void
  } = {},
) {
  return withNotifications(
    <VibeStudyPanel
      scope={props.taskId ? ({ task_id: props.taskId, kind: 'html_note' } as never) : scope}
      noteTitle="QA-Memory"
      noteMarkdown={props.noteMarkdown}
      selection={props.selection ?? selectionOf(props.model)}
      unavailableReason={props.unavailableReason ?? null}
      deepLearn={props.deepLearn ?? null}
      studySelection={props.studySelection ?? null}
      activeNodeId={props.activeNodeId}
      studyRevision={props.studyRevision}
      onNoteBranches={props.onNoteBranches}
      onRevealPassage={props.onRevealPassage}
      onSelectNode={props.onSelectNode}
      onTrashed={props.onTrashed}
      readAttempt={props.readAttempt}
    />,
  )
}

const open = (props: Parameters<typeof panel>[0] = {}) => render(panel(props))
const workspace = (props: Parameters<typeof panel>[0] = {}) => panel(props)
const deepLearnRequest = (requestId = 1, extra: Partial<DeepLearnRequest> = {}): DeepLearnRequest => ({
  pointId: 'p1',
  term: 'QA-TLB',
  requestId,
  ...extra,
})

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const explain = async () => fireEvent.click(await screen.findByRole('button', { name: 'Explain this note' }))
const running = (kind: string) =>
  [...server.turns.values()].filter((turn) => turn.status === 'running' && turn.input.kind === kind)
const postCount = () => server.calls('POST', /\/notes\/task-1\/turns$/).length
const answer = (text: string) => ({ answer: text, diagram: null })

async function settleLatest(
  kind: 'explain' | 'branch' | 'follow' | 'retell',
  options: Record<string, unknown>,
  output: unknown,
) {
  await waitFor(() => expect(running(kind)).toHaveLength(1))
  const turn = running(kind)[0]
  server.settle(turn.id, { output: output as never, ...options })
  return turn
}

function createWorkbench() {
  const { source, actions } = createVibeStore()
  function useVibe<T>(select: (state: ReturnType<typeof source.getSnapshot>) => T) {
    return select(useObservable(source))
  }
  function workbench(
    taskId: string | null,
    visible = true,
    readRetries = 0,
    content: WorkbenchPanelOwner['note']['content'] = null,
  ) {
    const owner = {
      note: {
        selectedNoteId: null,
        selectedNote: null,
        content,
        taskId,
        resourceScope: taskId ? { task_id: taskId, kind: 'html_note', file_name: 'note.md' } : undefined,
        title: 'Memory',
      },
      isMobile: false,
      isPanelVisible: () => visible,
      setUrlNode: () => undefined,
      requestNoteSearch: vi.fn(),
      trashRestored: 0,
      readRetries,
    } as PropsRuntime<'workbench.panel'>
    return withNotifications(
      <VibePanel {...owner} vibeRuntime={runtime} vibeActions={actions} useVibe={useVibe} />,
    )
  }
  return { workbench, actions, source }
}

beforeEach(() => {
  vi.clearAllMocks()
  server = createVibeTestServer()
  vi.stubGlobal('fetch', server.fetch)
  runtime = createVibeRuntime()
  modelDefaultsState.current = null
  catalogState.current = {
    sources: [
      endpointSource('p1', 'Endpoint One', ['qwen3.8:27b', 'vibe-default', 'vibe-other', 'test', 'm'], {
        is_default: true,
      }),
    ],
    status: 'ready',
    error: null,
    refresh: vi.fn(),
  }
})

afterEach(() => {
  runtime.reset()
  server.reset()
  vi.unstubAllGlobals()
})

describe('Vibe Study panel', () => {
  it('invites the learner to open a note', () => {
    render(
      <VibeRuntimeContext.Provider value={runtime}>
        <NotificationProvider>
          <VibeStudyPanel
            scope={null}
            noteTitle=""
            selection={selectionOf()}
            unavailableReason={null}
            deepLearn={null}
          />
        </NotificationProvider>
      </VibeRuntimeContext.Provider>,
    )
    expect(screen.getByText('Open a note to study it here.')).toBeInTheDocument()
    expect(server.calls('POST', /\/turns$/)).toHaveLength(0)
  })

  it('previews the current note’s sections and counts the rest in Chinese', async () => {
    setTestLanguage('zh')
    const sections = ['存储器', '缓存', '页表', '地址', '映射', '缺页', '替换', '写回']
    open({ noteMarkdown: sections.map((title) => '## ' + title).join('\n') })

    const outline = await screen.findByRole('list', { name: '把这 8 节串成一条主线' })
    expect(within(outline).getAllByRole('listitem').map((item) => item.textContent)).toEqual(sections.slice(0, 6))
    expect(screen.getByText('还有 2 节')).toBeVisible()
    expect(screen.getByText('会读取课件，并用所选模型生成一次，计入用量。')).toBeVisible()
  })

  it('shows a stored explanation without calling the model and switches to its previous version', async () => {
    server.setExplanation(
      'task-1',
      stored({
        stale: true,
        previous: {
          mode: 'draw',
          summary: 'Old explanation.',
          diagram: null,
          steps: [],
          model: 'old-model',
          created_at: '2025-12-01T00:00:00Z',
          stale: true,
        },
      }),
    )
    open()

    expect(await screen.findByText('The TLB caches page translations.')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'CPU asks the TLB' })).toBeInTheDocument()
    expect(screen.getByText('The note changed after this explanation was written.')).toBeVisible()
    expect(postCount()).toBe(0)
    const versions = screen.getByRole('group', { name: 'Explanation version' })
    expect(within(versions).getByRole('button', { name: 'Current version' })).toHaveAttribute('aria-pressed', 'true')

    fireEvent.click(within(versions).getByRole('button', { name: 'Previous version' }))

    expect(await screen.findByText('Old explanation.')).toBeInTheDocument()
    expect(screen.getByText(/^Showing the previous version from /)).toBeInTheDocument()
    expect(screen.getByText('The note changed after this version was written.')).toBeVisible()
    expect(screen.queryByText('The TLB caches page translations.')).toBeNull()

    fireEvent.click(within(versions).getByRole('button', { name: 'Current version' }))
    expect(await screen.findByText('The TLB caches page translations.')).toBeInTheDocument()
  })

  it('shows the steps and a missing-diagram notice for an explanation without a diagram', async () => {
    server.setExplanation(
      'task-1',
      stored({
        mode: 'steps',
        diagram: null,
        steps: [{ term: 'TLB', say: 'Caches page translations.' }, { say: 'A miss walks the table.' }],
      }),
    )
    open()

    const steps = await screen.findByTestId('explanation-steps')
    expect(steps.textContent).toContain('TLB: Caches page translations.')
    expect(steps.textContent).toContain('A miss walks the table.')
    expect(screen.getByText('The model drew no diagram this time. Regenerate to try again.')).toBeVisible()
  })

  it('marks a truncated explanation as incomplete with its finished steps', async () => {
    server.setExplanation(
      'task-1',
      stored({
        mode: 'steps',
        diagram: null,
        output_truncated: true,
        steps: [{ say: 'Caches page translations.' }],
      }),
    )
    open()

    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent(
        'The output reached its limit, so this explanation is incomplete.',
      ),
    )
    expect(screen.getByTestId('explanation-steps').textContent).toContain('Caches page translations.')
    expect(screen.queryByText('The model drew no diagram this time. Regenerate to try again.')).toBeNull()
  })

  it('marks an explanation written for an unknown note version', async () => {
    server.setExplanation('task-1', stored({ stale: null }))
    open()
    expect(
      await screen.findByText('It is unclear which version of the note this explanation was written for.'),
    ).toBeInTheDocument()
  })

  it('retries a failed explanation read instead of offering generation over it', async () => {
    server.setExplanation('task-1', stored())
    server.failNext('GET', /\/notes\/task-1\/explanation$/, 'offline')
    open()

    expect(await screen.findByRole('alert')).toHaveTextContent('The explanation could not be loaded. offline')
    expect(screen.queryByRole('button', { name: 'Explain this note' })).toBeNull()

    click('Retry')

    expect(await screen.findByText('The TLB caches page translations.')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(postCount()).toBe(0)
  })

  it('reads a failed explanation again when readAttempt changes', async () => {
    server.setExplanation('task-1', stored())
    server.failNext('GET', /\/notes\/task-1\/explanation$/, 'offline')
    const { rerender } = open({ readAttempt: 0 })
    expect(await screen.findByRole('alert')).toHaveTextContent('The explanation could not be loaded. offline')

    rerender(panel({ readAttempt: 1 }))

    expect(await screen.findByText('The TLB caches page translations.')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(server.calls('GET', /\/notes\/task-1\/explanation$/)).toHaveLength(2)
  })

  it('streams an explanation draft and stores the finished result', async () => {
    open()
    await explain()
    await waitFor(() => expect(running('explain')).toHaveLength(1))

    act(() => server.emit(running('explain')[0].id, { type: 'text', delta: '<summary>Streaming summary</summary>' }))
    expect(await screen.findByText('Streaming summary')).toBeInTheDocument()

    act(() => server.settle(running('explain')[0].id, { output: body('Fresh summary.') as never }))

    expect(await screen.findByText('Fresh summary.')).toBeInTheDocument()
    expect(screen.queryByText('Streaming summary')).toBeNull()
    expect(server.explanations.get('task-1')?.summary).toBe('Fresh summary.')
    expect(postCount()).toBe(1)
  })

  it('keeps a save error with the answer and clears it after saving again', async () => {
    open()
    await explain()
    await settleLatest('explain', { save_error: 'disk full' }, body('Unsaved one.'))

    expect(await screen.findByText('Unsaved one.')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('Explained, but it could not be saved: disk full')
    expect(screen.getByRole('button', { name: 'Retell' })).toBeDisabled()

    click('Save again')

    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(screen.getByText('Unsaved one.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retell' })).toBeEnabled()
    expect(server.explanations.get('task-1')?.summary).toBe('Unsaved one.')
    expect(server.calls('POST', /\/turns\/[^/]+\/save$/)).toHaveLength(1)
    expect(postCount()).toBe(1)
  })

  it('shows a failed generation and runs again on request', async () => {
    server.failNext('POST', /\/notes\/task-1\/turns$/, { status: 503, detail: 'provider down' })
    open()
    await explain()

    expect(await screen.findByRole('alert')).toHaveTextContent('provider down')
    expect(screen.getByRole('button', { name: 'Explain this note' })).toBeEnabled()

    await explain()
    await settleLatest('explain', {}, body('Second try'))

    expect(await screen.findByText('Second try')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(postCount()).toBe(2)
  })

  it('waits for a model before generating and explains a failed default model read', async () => {
    const first = open({ model: '' })
    expect(await screen.findByRole('button', { name: 'Explain this note' })).toBeDisabled()
    expect(screen.getByText('Choose a model for Vibe Study first.')).toBeInTheDocument()
    expect(postCount()).toBe(0)
    first.unmount()

    modelDefaultsState.current = {
      defaults: null,
      loading: false,
      error: 'defaults unavailable',
      savingPurpose: null,
      refreshDefaults: vi.fn(),
      saveDefault: vi.fn(),
    }
    open({ model: '' })
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load your default model.')
    expect(screen.queryByText('Choose a model for Vibe Study first.')).toBeNull()
  })

  it('shows why the selected model cannot run and does not start a turn', async () => {
    open({ unavailableReason: 'Agent Provider is unavailable.' })
    expect(await screen.findByText('Agent Provider is unavailable.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Explain this note' })).toBeDisabled()
    expect(postCount()).toBe(0)
  })

  it('moves the explanation to Trash after confirmation and restores it with Undo', async () => {
    server.setExplanation('task-1', stored())
    open()
    await screen.findByText('The TLB caches page translations.')

    click('Delete explanation')
    expect(screen.getByRole('heading', { name: 'Delete explanation' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))

    await waitFor(() => expect(server.calls('DELETE', /\/notes\/task-1\/explanation$/)).toHaveLength(1))
    expect(await screen.findByRole('button', { name: 'Explain this note' })).toBeInTheDocument()
    expect(screen.queryByText('The TLB caches page translations.')).toBeNull()
    expect(await screen.findByText('Moved to Trash')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))

    await waitFor(() => expect(server.calls('POST', /\/html_notes\/trash\/explanation\//)).toHaveLength(1))
    expect(await screen.findByText('The TLB caches page translations.')).toBeInTheDocument()
  })

  it('discards an unsaved explanation on Delete with nothing to undo', async () => {
    open()
    await explain()
    await settleLatest('explain', { save_error: 'disk full' }, body('Never stored.'))
    expect(await screen.findByText('Never stored.')).toBeInTheDocument()

    click('Delete explanation')
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))

    expect(await screen.findByRole('button', { name: 'Explain this note' })).toBeInTheDocument()
    await waitFor(() => expect(server.calls('DELETE', /\/turns\/[^/]+$/)).toHaveLength(1))
    expect(server.calls('DELETE', /\/notes\/task-1\/explanation$/)).toHaveLength(0)
    expect(screen.queryByText('Undo')).toBeNull()
    expect(server.explanations.get('task-1')).toBeUndefined()
  })
})

describe('Deep dive', () => {
  const request = (requestId = 1): DeepLearnRequest => ({ pointId: 'p1', term: 'QA-TLB', requestId })

  it('starts a concept turn and shows its stored answer under Deep dive', async () => {
    open({ deepLearn: request() })
    await waitFor(() => expect(running('branch')).toHaveLength(1))
    expect(running('branch')[0].input).toMatchObject({ point_id: 'p1', anchor: { text: 'QA-TLB' } })

    act(() => {
      const turn = running('branch')[0]
      server.settle(turn.id, { output: answer('The TLB is a translation cache.') as never })
    })

    expect(await screen.findByText('The TLB is a translation cache.')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Deep dive' })).toHaveAttribute('aria-selected', 'true')
    expect(server.pointTrees.get('p1')?.nodes).toEqual([
      expect.objectContaining({ parent_id: null, anchor_text: 'QA-TLB', answer: 'The TLB is a translation cache.' }),
    ])
    expect(postCount()).toBe(1)
  })

  it('reloads a persisted note tree without calling the model', async () => {
    server.setTree('note', 'task-1', {
      version: 3,
      nodes: [node('root', null, 'QA-TLB', 'The TLB is a translation cache.'), node('child', 'root', 'translation cache', 'It stores recent page mappings.')],
    })
    open()
    await screen.findByRole('button', { name: 'Explain this note' })
    fireEvent.click(screen.getByRole('tab', { name: 'Deep dive' }))

    expect(await screen.findByText('It stores recent page mappings.')).toBeInTheDocument()
    const toc = screen.getByRole('navigation', { name: 'Branches' })
    expect(within(toc).getAllByRole('button').map((button) => button.textContent)).toEqual([
      'QA-TLB',
      'translation cache',
    ])
    expect(postCount()).toBe(0)
  })

  it('opens a draft from a selection, explains the passage once, and shows the card', async () => {
    open({
      studySelection: {
        id: 'select01',
        taskId: 'task-1',
        source: 'note',
        text: 'A translation cache',
        start: 48,
        reference: 'The TLB is a translation cache.',
      },
    })
    expect(await screen.findByRole('textbox', { name: 'Ask about the selection' })).toBeInTheDocument()
    expect(screen.getByText('A translation cache')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Explain this passage' }))
    await waitFor(() => expect(running('branch')).toHaveLength(1))
    expect(running('branch')[0].input).toMatchObject({ anchor: { text: 'A translation cache', source: 'note' } })

    act(() => {
      const turn = running('branch')[0]
      server.settle(turn.id, { output: answer('A cache keeps recent results.') as never })
    })

    expect(await screen.findByText('A cache keeps recent results.')).toBeInTheDocument()
    expect(screen.getByRole('article', { name: 'A translation cache' })).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Ask about the selection' })).toBeNull()
  })

  it('honors the card limit including hidden subtrees before using the provider', async () => {
    server.setTree('note', 'task-1', { version: 18, nodes: [], hidden_count: 200 })
    open({
      studySelection: {
        id: 'select01',
        taskId: 'task-1',
        source: 'note',
        text: 'A translation cache',
        start: 48,
      },
    })
    const button = await screen.findByRole('button', { name: 'Explain this passage' })
    expect(button).toBeDisabled()
    expect(screen.getByText('This note has reached its branch limit.')).toBeVisible()
    expect(postCount()).toBe(0)
  })

  it('reports a failed branch deletion, then deletes with the loaded version and reloads after Trash restores it', async () => {
    const card = node('select01', null, 'Cache', 'Stored result')
    server.setTree('note', 'task-1', { version: 4, nodes: [card] })
    server.failNext('DELETE', /\/notes\/task-1\/tree\/select01$/, { status: 409, detail: 'Please reload' })
    const trashed = vi.fn()
    const app = (revision: number) =>
      panel({ onTrashed: trashed, studyRevision: revision, activeNodeId: 'note.select01' })
    const { rerender } = open({ onTrashed: trashed, studyRevision: 0, activeNodeId: 'note.select01' })
    await screen.findByText('Stored result')

    click('Delete branch')
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(await screen.findByText('Please reload')).toBeVisible()
    expect(screen.getByText('Stored result')).toBeInTheDocument()
    expect(trashed).not.toHaveBeenCalled()

    click('Delete branch')
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(trashed).toHaveBeenCalledWith(expect.any(String)))
    const deletion = server.calls('DELETE', /\/notes\/task-1\/tree\/select01$/)[1]
    expect(deletion.search.get('base_version')).toBe('4')
    expect(screen.queryByText('Stored result')).toBeNull()
    expect(server.calls('GET', /\/notes\/task-1\/tree$/)).toHaveLength(1)

    server.setTree('note', 'task-1', { version: 5, nodes: [card] })
    rerender(app(1))
    expect(await screen.findByText('Stored result')).toBeInTheDocument()
  })

  it('never starts a new answer when the root is in Trash', async () => {
    server.setTree('point', 'p1', { version: 3, nodes: [], root_trashed: true })
    open({ deepLearn: request(4) })
    expect(await screen.findByText('Restore this branch from Trash to continue.')).toBeVisible()
    expect(postCount()).toBe(0)
  })
})

describe('Restored Vibe Study panel behaviors', () => {
  it('places the Vibe model beside Explain before an explanation exists and in the bottom composer once an explanation exists', async () => {
    open({ selection: selectionOf('vibe-default', 'p1') })

    const explainButton = await screen.findByRole('button', { name: 'Explain this note' })
    const modelBefore = await screen.findByRole('button', { name: /Vibe Default/ })
    expect(modelBefore.closest('[data-composer]')).toBeNull()
    expect(explainButton.parentElement).toContainElement(modelBefore)
    expect(
      screen
        .getByRole('textbox', { name: 'Ask about this note' })
        .closest('[data-composer]')
        ?.querySelector('[data-composer-slot="model"]'),
    ).toBeNull()

    await explain()
    await settleLatest('explain', {}, body('Fresh summary.'))
    expect(await screen.findByText('Fresh summary.')).toBeVisible()

    const modelAfter = await screen.findByRole('button', { name: /Vibe Default/ })
    expect(modelAfter.closest('[data-composer-slot="model"]')).not.toBeNull()
    expect(
      screen
        .getByRole('textbox', { name: 'Ask about this note' })
        .closest('[data-composer]')
        ?.querySelector('[data-composer-slot="model"]'),
    ).not.toBeNull()
  })

  it('opens Vibe Study with its purpose default and saves only through Set as default', async () => {
    const saveDefault = vi.fn().mockResolvedValue(true)
    modelDefaultsState.current = {
      defaults: {
        vibe_study: {
          endpoint_id: 'p1',
          model: 'vibe-default',
          thinking: '',
          source: 'saved',
          invalidated: null,
        },
      },
      saveDefault,
    }
    function Harness() {
      const selection = usePurposeModelSelection('vibe_study')
      return (
        <VibeStudyPanel
          scope={scope}
          noteTitle="QA-Memory"
          selection={selection}
          unavailableReason={null}
          deepLearn={null}
        />
      )
    }
    const user = userEvent.setup()
    render(
      withNotifications(
        <PurposeCatalogProvider
          snapshot={{
            items: [
              {
                id: 'vibe_study',
                labelKey: 'Vibe Study',
                order: 3,
                defaultable: true,
                modelSource: 'chat',
              },
            ],
          }}
        >
          <Harness />
        </PurposeCatalogProvider>,
      ),
    )

    const selector = await screen.findByRole('button', { name: /Vibe Default/ })
    await waitFor(() => expect(selector).toHaveTextContent('Vibe Default'))
    await user.click(selector)
    await user.click(screen.getByRole('option', { name: /Vibe Other/ }))

    expect(saveDefault).not.toHaveBeenCalled()
    expect(selector).toHaveTextContent('Vibe Other')

    await user.click(selector)
    await user.click(screen.getByRole('button', { name: /Set as the default model for Vibe Study/ }))

    await waitFor(() => expect(saveDefault).toHaveBeenCalledWith('vibe_study', 'p1', 'vibe-other', ''))
  })

  it('shows and switches the model while a knowledge point tree is loading', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    server.override('GET', /\/points\/p1\/tree$/, async () => {
      await gate
      return undefined
    })
    server.setTree('point', 'p1', {
      version: 0,
      nodes: [node('root', null, 'QA-TLB', 'Stored concept.')],
    })
    function Harness() {
      const [selection, setSelection] = useState(() => selectionOf('vibe-default', 'p1'))
      const current = {
        ...selection,
        select: (model: string, provider: string, thinking = '') =>
          setSelection({ model, provider, thinking, select: vi.fn() }),
      }
      return (
        <VibeStudyPanel
          scope={scope}
          noteTitle="Memory"
          selection={current}
          unavailableReason={null}
          deepLearn={{ pointId: 'p1', term: 'QA-TLB', requestId: 1 }}
        />
      )
    }
    const user = userEvent.setup()
    render(withNotifications(<Harness />))

    const before = await screen.findByRole('button', { name: /Vibe Default/ })
    expect(before).toBeVisible()
    await user.click(before)
    await user.click(screen.getByRole('option', { name: /Vibe Other/ }))
    expect(await screen.findByRole('button', { name: /Vibe Other/ })).toBeVisible()
    expect(screen.getAllByRole('button', { name: /Vibe (Default|Other)/ })).toHaveLength(1)
    await act(async () => {
      release()
    })
    expect(await screen.findByText('Stored concept.')).toBeVisible()
  })

  it('shows the model button on a knowledge point tab without a selected model', async () => {
    server.setTree('point', 'p1', {
      version: 0,
      nodes: [node('root', null, 'QA-TLB', 'Stored concept.')],
    })
    modelDefaultsState.current = {
      defaults: {},
      loading: false,
      error: null,
      savingPurpose: null,
      refreshDefaults: vi.fn(),
      saveDefault: vi.fn(),
    }
    open({ selection: selectionOf('', ''), deepLearn: deepLearnRequest() })

    expect(await screen.findByText('Stored concept.')).toBeVisible()
    const selector = await screen.findByRole('button', { name: /Select Model/ })
    expect(selector).toBeVisible()
    expect(selector.closest('[role="tabpanel"]')).not.toHaveAttribute('hidden')
  })

  it('shows a single model button in the open draft composer', async () => {
    server.setExplanation('task-1', stored())
    open({ selection: selectionOf('vibe-default', 'p1'), studySelection: passage })

    const draft = await screen.findByRole('textbox', { name: 'Ask about the selection' })
    const buttons = screen.getAllByRole('button', { name: /Vibe Default/ })
    expect(buttons).toHaveLength(1)
    expect(buttons[0]).toBeVisible()
    expect(
      draft.closest('[data-composer]')?.querySelector('[data-composer-slot="model"]'),
    ).toContainElement(buttons[0])
  })

  it('sends the name-identical model on the second Endpoint with the chosen thinking effort', async () => {
    modelDefaultsState.current = {
      defaults: {
        vibe_study: {
          endpoint_id: 'ep1',
          model: 'shared',
          thinking: '',
          source: 'saved',
          invalidated: null,
        },
      },
      saveDefault: vi.fn(),
    }
    const model = {
      id: 'shared',
      label: 'Shared Model',
      thinking_options: [
        { id: 'low', label: 'low' },
        { id: 'high', label: 'high' },
      ],
      blocked: {},
    }
    catalogState.current = {
      sources: [
        endpointSource('ep1', 'Endpoint One', [], { is_default: true, models: [model] }),
        endpointSource('ep2', 'Endpoint Two', [], {
          driver: 'openai_responses',
          models: [model],
        }),
      ],
      status: 'ready',
      error: null,
      refresh: vi.fn(),
    }
    function Harness() {
      const selection = usePurposeModelSelection('vibe_study')
      return (
        <VibeStudyPanel
          scope={scope}
          noteTitle="QA-Memory"
          selection={selection}
          unavailableReason={null}
          deepLearn={null}
        />
      )
    }
    const user = userEvent.setup()
    render(withNotifications(<Harness />))

    await user.click(await screen.findByRole('button', { name: /Shared Model · Endpoint One/ }))
    await user.click(
      within(screen.getByRole('group', { name: 'Endpoint Two' })).getByRole('option', {
        name: 'Shared Model',
      }),
    )
    await user.click(screen.getByRole('button', { name: 'Thinking: Default' }))
    await user.click(screen.getByRole('menuitemradio', { name: 'High' }))

    await user.click(await screen.findByRole('button', { name: 'Explain this note' }))

    await waitFor(() => expect(server.calls('POST', /\/notes\/task-1\/turns$/)).toHaveLength(1))
    expect(server.calls('POST', /\/notes\/task-1\/turns$/)[0].body).toMatchObject({
      provider: 'ep2',
      model: 'shared',
      thinking: 'high',
      input: { kind: 'explain' },
    })
  })

  it('reads the saved explanation on retry after the note becomes visible again', async () => {
    setTestLanguage('zh')
    server.setExplanation('task-1', stored())
    server.failNext('GET', /\/notes\/task-1\/explanation$/, { status: 404, detail: 'Note not found' })

    const { rerender } = open({ readAttempt: 0 })
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('讲解没有加载成功。未找到笔记')
    expect(within(alert).getByRole('button', { name: '重试' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: '讲解这篇笔记' })).toBeNull()

    rerender(panel({ readAttempt: 1 }))
    expect(await screen.findByText(stored().summary)).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(server.calls('GET', /\/notes\/task-1\/explanation$/)).toHaveLength(2)
    expect(postCount()).toBe(0)
  })

  it('keeps the explanation on screen and offers Retry when reading it again fails', async () => {
    server.setExplanation('task-1', stored())
    const { rerender } = open({ taskId: 'task-1' })
    expect(await screen.findByText(stored().summary)).toBeInTheDocument()
    rerender(panel({ taskId: 'task-2' }))
    expect(await screen.findByRole('button', { name: 'Explain this note' })).toBeInTheDocument()

    server.failNext('GET', /\/notes\/task-1\/explanation$/, 'offline')
    rerender(panel({ taskId: 'task-1' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('The explanation could not be loaded. offline')
    expect(screen.getByText(stored().summary)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Regenerate' })).toBeEnabled()
  })

  it('says in Chinese that the note version is unclear', async () => {
    setTestLanguage('zh')
    server.setExplanation('task-1', stored({ stale: null }))

    open()

    expect(await screen.findByText('无法确认这版讲解依据的是哪一版笔记。')).toBeInTheDocument()
  })

  it('restores each of two consecutive explanation deletions with its own Trash id', async () => {
    server.setExplanation('task-1', stored())
    open()
    await screen.findByText(stored().summary)

    click('Delete explanation')
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(server.calls('DELETE', /\/notes\/task-1\/explanation$/)).toHaveLength(1))
    expect(await screen.findByRole('button', { name: 'Explain this note' })).toBeInTheDocument()

    await explain()
    await settleLatest('explain', {}, body('Second explanation.'))
    expect(await screen.findByText('Second explanation.')).toBeInTheDocument()
    click('Delete explanation')
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(server.calls('DELETE', /\/notes\/task-1\/explanation$/)).toHaveLength(2))

    expect(await screen.findAllByRole('button', { name: 'Undo' })).toHaveLength(2)
    fireEvent.click(screen.getAllByRole('button', { name: 'Undo' })[0])
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Undo' })).toHaveLength(1))
    fireEvent.click(screen.getAllByRole('button', { name: 'Undo' })[0])

    await waitFor(() => expect(server.calls('POST', /\/html_notes\/trash\/explanation\//)).toHaveLength(2))
    expect(
      server
        .calls('POST', /\/html_notes\/trash\/explanation\//)
        .map((request) => request.segments[3])
        .sort(),
    ).toEqual(['task-1.000000000001', 'task-1.000000000002'])
  })

  it('pages a steps explanation on a whiteboard', async () => {
    const board =
      '<svg viewBox="0 0 10 10"><rect data-step="1" width="2" height="2"/><rect data-step="2" width="2" height="2"/></svg>'
    server.setExplanation(
      'task-1',
      stored({
        mode: 'steps',
        diagram: { title: 'Walk', alt: 'Walk through', svg: board },
        steps: [{ say: 'First the CPU asks.' }, { say: 'Then the TLB answers.' }],
      }),
    )

    open()

    expect(await screen.findByText('First the CPU asks.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    expect(await screen.findByText('Then the TLB answers.')).toBeInTheDocument()
  })

  it('shows every page of a stored explanation with more than seven steps', async () => {
    const rects = Array.from(
      { length: 10 },
      (_, index) => `<rect data-step="${index + 1}" width="2" height="2"/>`,
    ).join('')
    const board = `<svg viewBox="0 0 10 10">${rects}</svg>`
    const steps = Array.from({ length: 10 }, (_, index) => ({ say: `Legacy step ${index + 1}.` }))
    server.setExplanation(
      'task-1',
      stored({
        mode: 'steps',
        diagram: { title: 'Legacy walk', alt: 'Legacy walk through', svg: board },
        steps,
      }),
    )

    open()

    expect(await screen.findByText('Legacy step 1.')).toBeInTheDocument()
    expect(screen.getByText('Page 1 of 10')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Go to page 10' }))
    expect(await screen.findByText('Legacy step 10.')).toBeInTheDocument()
    expect(screen.getByText('Page 10 of 10')).toBeInTheDocument()
  })

  it('tags the Chinese paragraph in a mixed-language whiteboard explanation', async () => {
    const text = '请解释这个标题里的骨字。\n人体の骨格構造と関節運動について'
    const board = '<svg viewBox="0 0 10 10"><rect data-step="1" width="2" height="2"/></svg>'
    server.setExplanation(
      'task-1',
      stored({
        mode: 'steps',
        diagram: { title: 'Walk', alt: 'Walk through', svg: board },
        steps: [{ say: text }],
      }),
    )

    open()

    const chinese = await screen.findByText('请解释这个标题里的骨字。')
    const paragraph = chinese.closest('p')
    expect(paragraph).toHaveAttribute('lang', 'ja')
    expect(chinese).toHaveAttribute('lang', 'zh-CN')
    expect(paragraph?.textContent).toBe(text)
  })

  it('waits until an explanation is stored before it can be retold', async () => {
    open()
    await explain()
    await settleLatest('explain', { save_error: 'disk full' }, body('Unsaved one.'))

    const retell = await screen.findByRole('button', { name: 'Retell' })
    expect(retell).toBeDisabled()
    expect(retell).toHaveAccessibleDescription('Retelling is available once this is saved.')

    click('Save again')
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(screen.getByRole('button', { name: 'Retell' })).toBeEnabled()
  })

  testChineseErrors('explains a loading failure', async (message, expected) => {
    server.override('GET', /\/notes\/task-1\/explanation$/, () => {
      throw new Error(message)
    })
    open()
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(`讲解没有加载成功。${expected}`)
    expect(within(alert).getByRole('button', { name: '重试' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: '讲解这篇笔记' })).toBeNull()
  })

  testChineseErrors('keeps the save context', async (message, expected) => {
    open()
    fireEvent.click(await screen.findByRole('button', { name: '讲解这篇笔记' }))
    await settleLatest('explain', { save_error: message }, body('Summary'))
    expect(await screen.findByRole('alert')).toHaveTextContent(`已讲解完成，但未能保存：${expected}`)
  })
})

describe('Restored Vibe Study deep dive behaviors', () => {
  testChineseErrors('explains a tree loading failure', async (message, expected) => {
    server.override('GET', /\/points\/p1\/tree$/, () => {
      throw new Error(message)
    })
    open({ deepLearn: deepLearnRequest() })
    expect(await screen.findByRole('alert')).toHaveTextContent(expected)
    expect(postCount()).toBe(0)
  })

  testChineseErrors('explains a branch failure', async (message, expected) => {
    server.override('POST', /\/notes\/task-1\/turns$/, () => {
      throw new Error(message)
    })
    open({ deepLearn: deepLearnRequest() })
    expect(await screen.findByRole('alert')).toHaveTextContent(expected)
    expect(screen.getByRole('button', { name: '重试' })).toBeEnabled()
  })
})

describe('Restored Vibe Study deep dive cases', () => {
  it('retries a failed concept read before starting a deep learn request', async () => {
    server.setTree('point', 'p1', {
      version: 1,
      nodes: [node('root', null, 'QA-TLB', 'Stored concept.')],
    })
    server.failNext('GET', /\/points\/p1\/tree$/, 'offline')
    const deepLearn = deepLearnRequest()
    const { rerender } = open({ deepLearn, readAttempt: 0 })

    expect(await screen.findByRole('alert')).toHaveTextContent('offline')
    expect(screen.queryByText('Study this concept')).toBeNull()
    expect(postCount()).toBe(0)

    rerender(panel({ deepLearn, readAttempt: 1 }))
    expect(await screen.findByText('Stored concept.')).toBeVisible()
    expect(server.calls('GET', /\/points\/p1\/tree$/)).toHaveLength(2)
    expect(postCount()).toBe(0)
  })

  it.each([
    ['point_branch', { kind: 'point_branch', point_id: 'p1', reply_id: 'root' }],
    ['note_branch', { kind: 'note_branch', reply_id: 'root' }],
  ])('sends the %s target of the card being retold', async (kind, target) => {
    const nodes = [node('root', null, 'QA-TLB', 'The TLB is a translation cache.')]
    if (kind === 'point_branch') server.setTree('point', 'p1', { version: 3, nodes })
    else server.setTree('note', 'task-1', { version: 3, nodes })
    open(kind === 'point_branch' ? { deepLearn: deepLearnRequest() } : {})
    if (kind === 'note_branch') fireEvent.click(await screen.findByRole('tab', { name: 'Deep dive' }))
    const card = await screen.findByRole('article', { name: 'QA-TLB' })

    fireEvent.click(within(card).getByRole('button', { name: 'Retell' }))
    fireEvent.change(within(card).getByRole('textbox', { name: 'Your retelling' }), {
      target: { value: 'It caches translations.' },
    })
    fireEvent.click(within(card).getByRole('button', { name: 'Check my retelling' }))

    await waitFor(() => expect(running('retell')).toHaveLength(1))
    expect(running('retell')[0].input).toMatchObject({
      kind: 'retell',
      mode: 'retell',
      target,
      retelling: 'It caches translations.',
      language: 'en',
    })
  })

  it('hides the answer while retelling a branch, and returns to its parent from focused reading', async () => {
    server.setTree('point', 'p1', {
      version: 3,
      nodes: [
        node('root', null, 'QA-TLB', 'The TLB is a translation cache.'),
        node('child', 'root', 'translation cache', 'It stores recent page mappings.'),
      ],
    })
    open({ deepLearn: deepLearnRequest() })
    const child = await screen.findByRole('article', { name: 'translation cache' })
    expect(await within(child).findByText('It stores recent page mappings.')).toBeVisible()

    fireEvent.click(within(child).getByRole('button', { name: 'Retell' }))
    expect(within(child).queryByText('It stores recent page mappings.')).toBeNull()
    fireEvent.click(within(child).getByRole('button', { name: 'Cancel' }))
    expect(await within(child).findByText('It stores recent page mappings.')).toBeVisible()

    fireEvent.click(within(child).getByRole('button', { name: 'Expand branch' }))
    const focus = await screen.findByRole('dialog', { name: 'translation cache' })
    expect(within(focus).getByText('It stores recent page mappings.')).toBeVisible()
    fireEvent.click(within(focus).getByRole('button', { name: 'QA-TLB' }))
    const parent = await screen.findByRole('dialog', { name: 'QA-TLB' })
    expect(within(parent).getByText('The TLB is a translation cache.')).toBeVisible()
    fireEvent.click(within(parent).getByRole('button', { name: 'Back to branches' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(postCount()).toBe(0)
  })

  it('brings the Deep dive tab forward for each new request', async () => {
    server.setExplanation('task-1', stored())
    const { rerender } = open()
    expect(await screen.findByRole('tab', { name: 'Explain', selected: true })).toBeInTheDocument()

    rerender(panel({ deepLearn: deepLearnRequest(1) }))
    expect(await screen.findByRole('tab', { name: 'Deep dive', selected: true })).toBeInTheDocument()
    await settleLatest('branch', {}, answer('Root answer.'))
    expect(await screen.findByText('Root answer.')).toBeVisible()

    fireEvent.click(screen.getByRole('tab', { name: 'Explain' }))
    rerender(panel({ deepLearn: deepLearnRequest(2) }))
    expect(await screen.findByRole('tab', { name: 'Deep dive', selected: true })).toBeInTheDocument()
  })

  it('waits until a branch is stored before it can be retold', async () => {
    open({ deepLearn: deepLearnRequest(1, { test: true }) })
    await settleLatest('branch', { save_error: 'disk full' }, answer('A translation cache.'))

    expect(await screen.findByText('A translation cache.')).toBeVisible()
    expect(screen.getByRole('alert')).toHaveTextContent('disk full')
    expect(screen.queryByRole('textbox', { name: 'Your answer' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Check my answer' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Retell' })).toBeNull()
    expect(server.pointTrees.get('p1')?.nodes ?? []).toHaveLength(0)

    click('Try again')
    const answerField = await screen.findByRole('textbox', { name: 'Your answer' })
    expect(server.pointTrees.get('p1')?.nodes).toHaveLength(1)
    fireEvent.change(answerField, { target: { value: 'A cache' } })
    expect(screen.getByRole('button', { name: 'Check my answer' })).toBeEnabled()
  })

  it('tags the Chinese paragraph of a branch map follow-up question', async () => {
    const text = '请解释这个标题里的骨字。\n人体の骨格構造と関節運動について'
    server.setTree('note', 'task-1', {
      version: 2,
      nodes: [
        {
          ...node('select01', null, 'Cache', 'Stored result'),
          follow_ups: [
            {
              id: 'f1',
              answer: 'Reply.',
              diagram: null,
              model: 'qwen3.8:27b',
              created_at: '2026-01-01T00:00:00Z',
              question: text,
            },
          ],
        },
      ],
    })
    open()
    fireEvent.click(screen.getByRole('tab', { name: 'Deep dive' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Branch map' }))
    const map = screen.getByRole('navigation', { name: 'Branches' })
    const chinese = within(map).getByText('请解释这个标题里的骨字。')
    expect(chinese.parentElement).toHaveAttribute('lang', 'ja')
    expect(chinese).toHaveAttribute('lang', 'zh-CN')
    expect(chinese.parentElement?.textContent).toBe(text)
  })
})

describe('Restored Vibe Study workspace cases', () => {
  it('starts the term once when the requested note finishes loading in StrictMode', async () => {
    modelDefaultsState.current = {
      defaults: {
        vibe_study: {
          endpoint_id: 'p1',
          model: 'vibe-default',
          thinking: '',
          source: 'saved',
          invalidated: null,
        },
      },
      saveDefault: vi.fn(),
    }
    const { workbench, actions, source } = createWorkbench()
    actions.openDeepLearn('p1', 'QA-TLB', false, 'task-1')
    const { rerender } = render(<StrictMode>{workbench(null)}</StrictMode>)
    expect(source.getSnapshot().deepLearn?.pointId).toBe('p1')
    expect(postCount()).toBe(0)

    rerender(<StrictMode>{workbench('task-1')}</StrictMode>)
    await settleLatest('branch', {}, answer('A translation cache.'))
    expect(await screen.findByText('A translation cache.')).toBeVisible()
    expect(source.getSnapshot().deepLearn).toBeNull()

    rerender(<StrictMode>{workbench('task-2')}</StrictMode>)
    expect(await screen.findByRole('button', { name: 'Explain this note' })).toBeVisible()
    expect(screen.queryByText('QA-TLB')).toBeNull()
    expect(server.calls('POST', /\/notes\/task-1\/turns$/)).toHaveLength(1)
    expect(server.calls('POST', /\/notes\/task-2\/turns$/)).toHaveLength(0)
  })

  it('discards the pending term if another note opens instead', async () => {
    const { workbench, actions, source } = createWorkbench()
    actions.openDeepLearn('p1', 'QA-TLB', false, 'task-1')
    const { rerender } = render(workbench(null))
    rerender(workbench('task-2'))
    await waitFor(() => expect(source.getSnapshot().deepLearn).toBeNull())

    rerender(workbench('task-1'))
    expect(await screen.findByRole('button', { name: 'Explain this note' })).toBeVisible()
    expect(server.calls('GET', /\/points\/p1\/tree$/)).toHaveLength(0)
    expect(postCount()).toBe(0)
  })

  it('previews only the current note’s sections in reading order as its content arrives', async () => {
    const { workbench } = createWorkbench()
    const content = {
      task_id: 'previous-note',
      format: 'markdown',
      content: '# Memory\n## 1. **Cache**\n## 2. Page tables',
      version: 1,
      updated_at: null,
    }
    const { rerender } = render(workbench('task-1', true, 0, content))
    expect(await screen.findByRole('heading', { name: 'Map out the main idea of this note' })).toBeVisible()
    expect(screen.queryByText('Cache')).toBeNull()

    rerender(workbench('task-1', true, 0, { ...content, task_id: 'task-1' }))
    const outline = screen.getByRole('list', { name: 'See how these 2 sections fit together' })
    expect(within(outline).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Cache', 'Page tables'])
    expect(postCount()).toBe(0)
  })
})

describe('Restored Vibe Study workspace flows', () => {
  it('retries failed explanation and note tree reads once and leaves successful reads alone', async () => {
    server.setExplanation('task-1', stored())
    server.setTree('note', 'task-1', {
      task_id: 'task-1',
      version: 3,
      nodes: [node('root', null, 'TLB', 'Saved note answer.')],
    })
    server.failNext('GET', /\/notes\/task-1\/explanation$/, 'offline')
    server.failNext('GET', /\/notes\/task-1\/tree$/, 'offline')
    const { rerender } = open({ readAttempt: 0 })
    expect(await screen.findByRole('alert')).toHaveTextContent('offline')
    fireEvent.click(screen.getByRole('tab', { name: 'Deep dive' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('offline')
    expect(screen.queryByText('Study this concept')).toBeNull()

    rerender(panel({ readAttempt: 1 }))
    expect(await screen.findByText('Saved note answer.')).toBeVisible()
    fireEvent.click(screen.getByRole('tab', { name: 'Explain' }))
    expect(await screen.findByText(stored().summary)).toBeVisible()
    await act(async () => rerender(panel({ readAttempt: 2 })))
    expect(server.calls('GET', /\/notes\/task-1\/explanation$/)).toHaveLength(2)
    expect(server.calls('GET', /\/notes\/task-1\/tree$/)).toHaveLength(2)
    expect(postCount()).toBe(0)
  })

  it('makes stored anchors available in the note without switching away from the explanation', async () => {
    const roots = [
      { ...node('select01', null, 'Review', 'Keep a gap.'), anchor_source: 'note' as const, anchor_start: 17 },
    ]
    server.setTree('note', 'task-1', { version: 4, nodes: roots })
    const onNoteBranches = vi.fn()
    open({ onNoteBranches })
    await waitFor(() => expect(onNoteBranches).toHaveBeenCalledWith('task-1', roots))
    expect(screen.getByRole('tab', { name: 'Explain' })).toHaveAttribute('aria-selected', 'true')
    expect(postCount()).toBe(0)
  })

  it('keeps draft questions through retelling, the map and a passive restore of another card', async () => {
    server.setExplanation('task-1', stored())
    const first = node('root01', null, 'Cache', 'First note.')
    server.setTree('note', 'task-1', { version: 1, nodes: [first] })
    const { rerender } = render(workspace({ studyRevision: 0 }))
    const noteDraft = () => screen.getByRole('textbox', { name: 'Ask about this note' })
    await screen.findByRole('button', { name: 'Retell' })
    fireEvent.change(noteDraft(), { target: { value: 'Pending question' } })
    fireEvent.click(screen.getByRole('button', { name: 'Retell' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(noteDraft()).toHaveValue('Pending question')

    fireEvent.click(screen.getByRole('tab', { name: 'Deep dive' }))
    const original = await screen.findByRole('article', { name: 'Cache' })
    fireEvent.change(noteDraft(), { target: { value: 'One more topic' } })
    fireEvent.change(within(original).getByRole('textbox', { name: 'Follow up' }), {
      target: { value: 'Keep this draft' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Branch map' }))
    fireEvent.click(screen.getByRole('button', { name: 'Back to branches' }))
    expect(noteDraft()).toHaveValue('One more topic')

    server.setTree('note', 'task-1', {
      version: 2,
      nodes: [first, node('root02', null, 'Memory', 'Restored!')],
    })
    rerender(workspace({ studyRevision: 1 }))
    await screen.findByText('Restored!')
    expect(
      within(screen.getByRole('article', { name: 'Cache' })).getByRole('textbox', { name: 'Follow up' }),
    ).toHaveValue('Keep this draft')
  })

  it('does not restart a stopped model request when another card is restored', async () => {
    const deepLearn = deepLearnRequest(2, { term: 'TLB' })
    const { rerender } = open({ deepLearn, studyRevision: 0 })
    const stop = await screen.findByRole('button', { name: 'Stop' })
    expect(running('branch')).toHaveLength(1)
    fireEvent.click(stop)
    await waitFor(() => expect(running('branch')).toHaveLength(0))
    expect(server.calls('DELETE', /\/vibe-study\/turns\/[^/]+$/)).toHaveLength(1)

    rerender(panel({ deepLearn, studyRevision: 1 }))
    await waitFor(() => expect(server.calls('GET', /\/points\/p1\/tree$/)).toHaveLength(2))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Study this concept' })).toBeEnabled())
    await act(async () => {})
    expect(postCount()).toBe(1)
    expect(running('branch')).toHaveLength(0)
  })

  it('reopens a generating diagram card without a second model run', async () => {
    server.setExplanation('task-1', stored())
    open()
    const launch = async () =>
      fireEvent.click(await screen.findByRole('button', { name: 'Ask about this diagram' }))
    await launch()
    await screen.findByRole('button', { name: 'Stop' })
    fireEvent.click(screen.getByRole('tab', { name: 'Explain' }))
    await launch()
    await waitFor(() => expect(postCount()).toBe(1))
    await act(async () => {})
    expect(screen.getAllByRole('article')).toHaveLength(1)
    expect(postCount()).toBe(1)
  })

  it('says that a draft quotes only the start of a longer selection', async () => {
    const { rerender } = render(workspace({ studySelection: { ...passage, truncated: true } }))
    expect(await screen.findByText('Only the first 2000 characters are quoted')).toBeInTheDocument()

    rerender(workspace({ studySelection: { ...passage, id: 'whole-selection' } }))
    await waitFor(() =>
      expect(screen.queryByText('Only the first 2000 characters are quoted')).not.toBeInTheDocument(),
    )
  })

  it('opens an anchored draft, then keeps multiple exchanges on the same card and same versioned tree', async () => {
    const onRevealPassage = vi.fn()
    open({ studySelection: passage, onRevealPassage })
    const start = await screen.findByRole('textbox', { name: 'Ask about the selection' })
    expect(start).toHaveFocus()
    expect(postCount()).toBe(0)
    fireEvent.change(start, { target: { value: 'What does it do?' } })
    fireEvent.keyDown(start, { key: 'Enter', isComposing: true })
    expect(postCount()).toBe(0)
    fireEvent.keyDown(start, { key: 'Enter' })

    const branchTurn = await settleLatest('branch', {}, answer('A local lookup.'))
    expect(await screen.findByText('A local lookup.')).toBeVisible()
    const card = await screen.findByRole('article', { name: passage.text })
    const follow = within(card).getByRole('textbox', { name: 'Follow up' })
    fireEvent.change(follow, { target: { value: 'And on a miss?' } })
    fireEvent.keyDown(follow, { key: 'Enter', shiftKey: true })
    expect(postCount()).toBe(1)
    fireEvent.keyDown(follow, { key: 'Enter' })

    const followTurn = await settleLatest('follow', {}, answer('Consult memory.'))
    expect(await screen.findByText('Consult memory.')).toBeVisible()
    expect(screen.getAllByRole('article')).toHaveLength(1)
    const branchInput = branchTurn.input
    const followInput = followTurn.input
    if (branchInput.kind !== 'branch' || followInput.kind !== 'follow') throw new Error('Unexpected turn input')
    expect(branchInput).toMatchObject({
      kind: 'branch',
      point_id: null,
      parent_id: null,
      question: 'What does it do?',
      anchor: { text: passage.text, source: 'note', start: 48, turn_id: null },
    })
    expect(followInput).toMatchObject({ kind: 'follow', point_id: null, question: 'And on a miss?' })
    expect(followInput.card_id).toBe(branchInput.reply_id)
    await waitFor(() => expect(server.noteTrees.get('task-1')?.nodes).toHaveLength(1))
    const tree = server.noteTrees.get('task-1')
    expect(tree?.version).toBe(2)
    expect(tree?.nodes[0]).toMatchObject({
      anchor_text: passage.text,
      anchor_source: 'note',
      anchor_start: 48,
      question: 'What does it do?',
      follow_ups: [expect.objectContaining({ question: 'And on a miss?', answer: 'Consult memory.' })],
    })
    expect(server.calls('GET', /\/points\//)).toHaveLength(0)
    fireEvent.click(within(card).getByRole('button', { name: 'Back to passage' }))
    expect(onRevealPassage).toHaveBeenCalledWith(passage.text, 48)
  })

  it('opens a saved note branch on reload without starting a new model run, and branches from a specific follow-up', async () => {
    const root = {
      ...node('select01', null, 'TLB', 'Lookup.'),
      follow_ups: [
        {
          id: 'follow01',
          question: 'Why?',
          ...answer('A faster answer.'),
          created_at: '2026-12-14',
          model: 'm',
        },
      ],
    }
    server.setTree('note', 'task-1', { version: 3, nodes: [root] })
    open({ activeNodeId: 'note.select01' })
    const previous = await screen.findByText('A faster answer.')
    expect(postCount()).toBe(0)

    const range = document.createRange()
    range.selectNodeContents(previous)
    window.getSelection()?.removeAllRanges()
    window.getSelection()?.addRange(range)
    fireEvent.mouseUp(previous)
    fireEvent.click(await screen.findByRole('button', { name: 'Ask Vibe' }))

    const turn = await settleLatest('branch', {}, answer('Lower latency.'))
    expect(await screen.findByText('Lower latency.')).toBeVisible()
    expect(turn.input).toMatchObject({
      kind: 'branch',
      parent_id: 'select01',
      anchor: { text: 'A faster answer.', turn_id: 'follow01' },
    })
    await waitFor(() =>
      expect(server.noteTrees.get('task-1')?.nodes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            parent_id: 'select01',
            anchor_turn_id: 'follow01',
            anchor_text: 'A faster answer.',
            answer: 'Lower latency.',
          }),
        ]),
      ),
    )
    expect(server.noteTrees.get('task-1')?.version).toBe(4)
  })

  it('does not replay a previous note’s term request on a new note', async () => {
    open({ deepLearn: deepLearnRequest(1, { term: 'Previous', taskId: 'task-0' }) })
    expect(await screen.findByRole('button', { name: 'Explain this note' })).toBeVisible()
    expect(server.calls('GET', /\/points\/p1\/tree$/)).toHaveLength(0)
    expect(postCount()).toBe(0)
  })

  it('does not open the parent card when the diagram is clicked', async () => {
    const graphic = {
      title: 'Timeline',
      alt: 'Steps',
      svg: '<svg viewBox="0 0 100 40"><rect width="80" height="40"/></svg>',
    }
    server.setTree('note', 'task-1', {
      version: 1,
      nodes: [{ ...node('select01', null, 'Cache', 'First'), diagram: graphic }],
    })
    open({ activeNodeId: 'note.select01' })
    const drawing = await screen.findByRole('img', { name: 'Steps' })
    fireEvent.click(drawing)
    expect(screen.queryByRole('dialog', { name: 'Cache' })).toBeNull()
    expect(await screen.findByRole('dialog', { name: 'Timeline' })).toBeVisible()
  })

  it('keeps the same retelling through the map and expanded card without resubmitting', async () => {
    server.setTree('note', 'task-1', {
      version: 2,
      nodes: [node('select01', null, 'Cache', 'Stored result')],
    })
    open({ activeNodeId: 'note.select01' })
    fireEvent.click(await screen.findByRole('button', { name: 'Retell' }))
    const retelling = screen.getByRole('textbox', { name: 'Your retelling' })
    fireEvent.change(retelling, { target: { value: 'My draft' } })
    fireEvent.click(screen.getByRole('button', { name: 'Branch map' }))
    fireEvent.click(screen.getByRole('button', { name: 'Back to branches' }))
    expect(screen.getByRole('textbox', { name: 'Your retelling' })).toHaveValue('My draft')

    fireEvent.click(screen.getByRole('button', { name: 'Expand branch' }))
    const full = await screen.findByRole('dialog', { name: 'Cache' })
    expect(within(full).getByRole('textbox', { name: 'Your retelling' })).toHaveValue('My draft')
    expect(screen.getAllByLabelText('Your retelling')).toHaveLength(1)
    fireEvent.click(within(full).getByRole('button', { name: 'Back to branches' }))
    expect(screen.getByRole('textbox', { name: 'Your retelling' })).toHaveValue('My draft')
    expect(postCount()).toBe(0)
  })

  it('does not take the learner back to the tree when a delayed save finishes after switching to Explain', async () => {
    let release!: () => void
    const delayed = new Promise<void>((resolve) => {
      release = resolve
    })
    let reads = 0
    server.override('GET', /\/notes\/task-1\/tree$/, async () => {
      reads += 1
      if (reads === 2) await delayed
      return undefined
    })
    const select = vi.fn()
    open({ onSelectNode: select })
    fireEvent.click(screen.getByRole('tab', { name: 'Deep dive' }))
    const input = await screen.findByRole('textbox', { name: 'Ask about this note' })
    fireEvent.change(input, { target: { value: 'What is cached?' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await settleLatest('branch', {}, answer('One reply.'))
    await waitFor(() => expect(server.calls('GET', /\/notes\/task-1\/tree$/)).toHaveLength(2))

    fireEvent.click(screen.getByRole('tab', { name: 'Explain' }))
    select.mockClear()
    await act(async () => {
      release()
    })
    await waitFor(() =>
      expect(runtime.documents.tree('note', 'task-1').getSnapshot().nodes).toHaveLength(1),
    )
    await act(async () => {})
    expect(screen.getByRole('tab', { name: 'Explain' })).toHaveAttribute('aria-selected', 'true')
    expect(select).not.toHaveBeenCalled()
  })

  it('asks directly from the explanation, retries only a failed follow-up and keeps previous answers', async () => {
    server.setExplanation('task-1', stored())
    open()
    const input = await screen.findByRole('textbox', { name: 'Ask about this note' })
    fireEvent.change(input, { target: { value: 'How is memory organized?' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send question' }))
    await settleLatest('branch', {}, answer('The original.'))
    expect(await screen.findByText('The original.')).toBeVisible()

    const follow = await screen.findByRole('textbox', { name: 'Follow up' })
    expect(follow.closest('[data-composer]')?.querySelector('[data-composer-slot="model"]')).toBeNull()
    server.failNext('POST', /\/notes\/task-1\/turns$/, { status: 503, detail: 'offline' })
    fireEvent.change(follow, { target: { value: 'Can you give an example?' } })
    fireEvent.keyDown(follow, { key: 'Enter' })
    expect(await screen.findByRole('alert')).toHaveTextContent('offline')
    expect(screen.getByText('The original.')).toBeVisible()
    expect(server.noteTrees.get('task-1')?.version).toBe(1)
    expect(
      server
        .calls('POST', /\/notes\/task-1\/turns$/)
        .map((request) => (request.body as { input?: { kind?: string } }).input?.kind),
    ).toEqual(['branch', 'follow'])

    click('Try again')
    await settleLatest('follow', {}, answer('Now available.'))
    expect(await screen.findByText('Now available.')).toBeVisible()
    expect(screen.getByText('The original.')).toBeVisible()
    expect(server.noteTrees.get('task-1')?.version).toBe(2)
    expect(server.noteTrees.get('task-1')?.nodes[0].follow_ups).toEqual([
      expect.objectContaining({ question: 'Can you give an example?', answer: 'Now available.' }),
    ])
    expect(
      server
        .calls('POST', /\/notes\/task-1\/turns$/)
        .map((request) => (request.body as { input?: { kind?: string } }).input?.kind),
    ).toEqual(['branch', 'follow', 'follow'])
  })
})

