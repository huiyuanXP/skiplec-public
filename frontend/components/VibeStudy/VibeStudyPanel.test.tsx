import { setTestLanguage, testChineseErrors, testLocale } from '@/test/localeI18n'
import { StrictMode, useState } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { toApiError } from '../../services/api/client'
import { registerVibeStudyApi, type VibeBranchNode, type VibeExplanation, type VibeTree } from '../../services/api/vibeStudyApi'
import { ApiError, type ModelCatalogSource } from '../../services/api'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { WorkbenchPanelOwner } from '../../platform/slots'
import { VibePanel } from './vibeComponents'
import { createVibeStore } from './vibeStore'
import { NotificationContainer, NotificationProvider } from '../NotificationSystem'
import { VibeStudyPanel, type DeepLearnRequest } from './VibeStudyPanel'
import { usePurposeModelSelection } from '../../hooks/usePurposeModelSelection'
import { PurposeCatalogProvider } from '../../platform/PurposeCatalogProvider'
import { createVibeRuntime, useObservable, VibeRuntimeContext, type VibeRuntime } from './vibeRuntime'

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
    i18n: { language: 'en' },
    t: (key: string, options?: Record<string, unknown>) =>
      Object.entries(options ?? {}).reduce((text, [name, value]) => text.replace(`{{${name}}}`, String(value)), key),
  }),
}))

const api = vi.hoisted(() => ({
  getVibeExplanation: vi.fn(),
  putVibeExplanation: vi.fn(),
  deleteVibeExplanation: vi.fn(),
  listVibeRetells: vi.fn(),
  judgeVibeRetell: vi.fn(),
  restoreTrashItem: vi.fn(),
  getVibeTree: vi.fn(),
  getVibeNoteTree: vi.fn(),
  deleteStudyBranch: vi.fn(),
  putVibeNoteTree: vi.fn(),
  putVibeTree: vi.fn(),
}))
const agent = vi.hoisted(() => ({ explainNote: vi.fn(), exploreBranch: vi.fn() }))
const modelDefaultsState = vi.hoisted(() => ({
  current: null as {
    defaults: Record<
      string,
      { endpoint_id: string; model: string; thinking?: string; source: string; invalidated: null }
    > | null
    loading?: boolean
    error?: string | null
    savingPurpose?: null
    refreshDefaults?: () => Promise<void>
    saveDefault: ReturnType<typeof vi.fn>
  } | null,
}))

const catalogState = vi.hoisted(() => ({
  current: {
    sources: [] as ModelCatalogSource[],
    status: 'ready' as 'loading' | 'ready' | 'failed',
    error: null as string | null,
    refresh: vi.fn(),
  },
}))

vi.mock('../../services/api', () => {
  class ApiError extends Error {
    statusCode: number
    constructor(message: string, statusCode: number) {
      super(message)
      this.statusCode = statusCode
    }
  }
  return { apiService: api, ApiError }
})
vi.mock('../../agents/vibeStudy/runVibeAgent', () => agent)
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => vi.fn(),
}))
vi.mock('../MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <p>{content}</p> }))
vi.mock('../ChatInterface/AgentStepTrail', () => ({ AgentStepTrail: () => null }))
vi.mock('../../contexts/ModelCatalogContext', () => ({
  useModelCatalog: () => catalogState.current,
  useOptionalModelCatalog: () => catalogState.current,
}))

vi.mock('../../contexts/ModelDefaultsContext', () => ({
  useOptionalModelDefaults: () => modelDefaultsState.current,
  useModelDefaults: () => modelDefaultsState.current,
}))


const scope = { task_id: 'task-1', kind: 'html_note' } as never
const SVG = '<svg viewBox="0 0 10 10"><rect width="5" height="5"/></svg>'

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

const node = (id: string, parent: string | null, anchor: string, answer: string): VibeBranchNode => ({
  id,
  parent_id: parent,
  anchor_text: anchor,
  answer,
  diagram: null,
  model: 'qwen3.8:27b',
  created_at: '2026-01-01T00:00:00Z',
})

let runtime: VibeRuntime

function withNotifications(node: JSX.Element) {
  return (
    <VibeRuntimeContext.Provider value={runtime}>
      <NotificationProvider>
        {node}
        <NotificationContainer />
      </NotificationProvider>
    </VibeRuntimeContext.Provider>
  )
}

function panel(props: {
  deepLearn?: DeepLearnRequest | null
  model?: string
  selection?: ReturnType<typeof selectionOf>
  unavailableReason?: string | null
  readAttempt?: number
  noteMarkdown?: string
} = {}) {
  return withNotifications(
    <VibeStudyPanel
      scope={scope}
      noteTitle="QA-Memory"
      noteMarkdown={props.noteMarkdown}
      selection={props.selection ?? selectionOf(props.model)}
      unavailableReason={props.unavailableReason ?? null}
      deepLearn={props.deepLearn ?? null}
      readAttempt={props.readAttempt}
    />,
  )
}

function panelFor(taskId: string) {
  return withNotifications(
    <VibeStudyPanel
      scope={{ task_id: taskId, kind: 'html_note' } as never}
      noteTitle="QA-Memory"
      selection={selectionOf()}
      unavailableReason={null}
      deepLearn={null}
    />,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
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
  api.getVibeExplanation.mockResolvedValue(null)
  api.deleteVibeExplanation.mockResolvedValue({ success: true, delete_id: 'task-1.0123456789ab' })
  api.listVibeRetells.mockResolvedValue({ task_id: 'task-1', entries: [] })
  api.restoreTrashItem.mockResolvedValue({ success: true })
  api.getVibeNoteTree.mockResolvedValue({ task_id: 'task-1', version: 0, nodes: [] })
  api.putVibeNoteTree.mockImplementation(async (id, version, nodes) => ({ task_id: id, version: version + 1, nodes }))
  api.getVibeTree.mockResolvedValue({ point_id: 'p1', version: 0, nodes: [] } satisfies VibeTree)
  api.putVibeTree.mockImplementation(async (_id: string, version: number, nodes: VibeBranchNode[]) => ({
    point_id: 'p1',
    version: version + 1,
    nodes,
  }))
})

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
      trashRestored: 0,
      readRetries,
    } as PropsRuntime<'workbench.panel'>
    return withNotifications(
      <VibePanel {...owner} vibeRuntime={runtime} vibeActions={actions} useVibe={useVibe} />,
    )
  }
  return { workbench, actions, source }
}

describe('Vibe Study requests from Knowledge points', () => {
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
    agent.exploreBranch.mockResolvedValue({ answer: 'A translation cache.', diagram: null })
    const { workbench, actions, source } = createWorkbench()
    actions.openDeepLearn('p1', 'QA-TLB', false, 'task-1')
    const { rerender } = render(<StrictMode>{workbench(null)}</StrictMode>)
    expect(source.getSnapshot().deepLearn?.pointId).toBe('p1')
    expect(agent.exploreBranch).not.toHaveBeenCalled()

    rerender(<StrictMode>{workbench('task-1')}</StrictMode>)
    expect(await screen.findByText('A translation cache.')).toBeVisible()
    expect(source.getSnapshot().deepLearn).toBeNull()
    rerender(<StrictMode>{workbench('task-2')}</StrictMode>)
    expect(await screen.findByRole('button', { name: 'Explain this note' })).toBeVisible()
    expect(screen.queryByText('QA-TLB')).toBeNull()
    expect(agent.exploreBranch).toHaveBeenCalledTimes(1)
  })

  it('discards the pending term if another note opens instead', async () => {
    const { workbench, actions, source } = createWorkbench()
    actions.openDeepLearn('p1', 'QA-TLB', false, 'task-1')
    const { rerender } = render(workbench(null))
    rerender(workbench('task-2'))
    expect(source.getSnapshot().deepLearn).toBeNull()
    rerender(workbench('task-1'))
    expect(await screen.findByRole('button', { name: 'Explain this note' })).toBeVisible()
    expect(api.getVibeTree).not.toHaveBeenCalled()
  })
})

describe('VibeStudyPanel without a note', () => {
  it('invites the learner to open a note', () => {
    render(
      withNotifications(
        <VibeStudyPanel
          scope={null}
          noteTitle=""
          selection={selectionOf('m')}
          unavailableReason={null}
          deepLearn={null}
        />,
      ),
    )
    expect(screen.getByText('Open a note to study it here.')).toBeInTheDocument()
    expect(api.getVibeExplanation).not.toHaveBeenCalled()
  })
})

describe('Explain', () => {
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
    expect(agent.explainNote).not.toHaveBeenCalled()
  })

  it('shows the first six sections and counts the rest in Chinese', async () => {
    setTestLanguage('zh')
    const sections = ['存储器', '缓存', '页表', '地址', '映射', '缺页', '替换', '写回']
    render(panel({ noteMarkdown: sections.map((title) => '## ' + title).join('\n') }))

    const outline = await screen.findByRole('list', { name: '把这 8 节串成一条主线' })
    expect(within(outline).getAllByRole('listitem').map((item) => item.textContent)).toEqual(sections.slice(0, 6))
    expect(screen.getByText('还有 2 节')).toBeVisible()
    expect(screen.getByText('会读取课件，并用所选模型生成一次，计入用量。')).toBeVisible()
  })

  it.each(['reopen', 'body retry'])('retries a failed read in the mounted VibePanel on %s', async (action) => {
    api.getVibeExplanation.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(stored())
    const { workbench } = createWorkbench()
    const { rerender } = render(workbench('task-1'))
    expect(await screen.findByRole('alert')).toHaveTextContent('offline')
    if (action === 'reopen') {
      rerender(workbench('task-1', false))
      expect(api.getVibeExplanation).toHaveBeenCalledTimes(1)
      rerender(workbench('task-1'))
    } else rerender(workbench('task-1', true, 1))
    expect(await screen.findByText(stored().summary)).toBeVisible()
    expect(api.getVibeExplanation).toHaveBeenCalledTimes(2)
    expect(api.getVibeNoteTree).toHaveBeenCalledTimes(1)
    expect(agent.explainNote).not.toHaveBeenCalled()
  })

  testChineseErrors('explains a loading failure', async (message, expected) => {
    api.getVibeExplanation.mockRejectedValueOnce(new Error(message))
    render(panel())
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(`讲解没有加载成功。${expected}`)
    expect(within(alert).getByRole('button', { name: '重试' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: '讲解这篇笔记' })).toBeNull()
  })

  it('reads the saved explanation on retry after the note becomes visible again', async () => {
    setTestLanguage('zh')
    const error = await toApiError(Response.json({ detail: 'Note not found' }, { status: 404 }))
    const get = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce(stored())
    api.getVibeExplanation.mockImplementation(registerVibeStudyApi({ get } as never).getVibeExplanation)

    const { rerender } = render(panel({ readAttempt: 0 }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('讲解没有加载成功。未找到笔记')
    expect(within(alert).getByRole('button', { name: '重试' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: '讲解这篇笔记' })).toBeNull()

    rerender(panel({ readAttempt: 1 }))
    expect(await screen.findByText(stored().summary)).toBeVisible()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(get).toHaveBeenCalledTimes(2)
    expect(agent.explainNote).not.toHaveBeenCalled()
    expect(api.putVibeExplanation).not.toHaveBeenCalled()
  })

  it('keeps a read failure retryable without offering to generate over it', async () => {
    api.getVibeExplanation
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('still offline'))
      .mockResolvedValueOnce(stored())
    render(panel())
    expect(await screen.findByRole('alert')).toHaveTextContent('The explanation could not be loaded. offline')
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Explain this note' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(api.getVibeExplanation).toHaveBeenCalledTimes(2))
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('The explanation could not be loaded. still offline'),
    )
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Explain this note' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('The TLB caches page translations.')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(agent.explainNote).not.toHaveBeenCalled()
    expect(api.putVibeExplanation).not.toHaveBeenCalled()
  })

  it('reads the stored explanation again when the learner comes back after a failed read', async () => {
    api.getVibeExplanation
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(stored())
    const { rerender } = render(panelFor('task-1'))
    expect(await screen.findByRole('alert')).toHaveTextContent('The explanation could not be loaded. offline')
    rerender(panelFor('task-2'))
    await waitFor(() => expect(api.getVibeExplanation).toHaveBeenCalledTimes(2))
    rerender(panelFor('task-1'))
    expect(await screen.findByText('The TLB caches page translations.')).toBeInTheDocument()
    expect(api.getVibeExplanation).toHaveBeenCalledTimes(3)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(agent.explainNote).not.toHaveBeenCalled()
    expect(api.putVibeExplanation).not.toHaveBeenCalled()
  })

  it('keeps the explanation on screen and offers Retry when reading it again fails', async () => {
    api.getVibeExplanation
      .mockResolvedValueOnce(stored())
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('temporary'))
    const { rerender } = render(panelFor('task-1'))
    expect(await screen.findByText('The TLB caches page translations.')).toBeInTheDocument()
    rerender(panelFor('task-2'))
    await waitFor(() => expect(api.getVibeExplanation).toHaveBeenCalledTimes(2))
    rerender(panelFor('task-1'))
    expect(await screen.findByRole('alert')).toHaveTextContent('The explanation could not be loaded. temporary')
    expect(screen.getByText('The TLB caches page translations.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Regenerate' })).toBeEnabled()
  })

  testChineseErrors(
    'explains a generation failure',
    async (message, expected) => {
      agent.explainNote.mockRejectedValueOnce(new Error(message))
      render(panel())
      fireEvent.click(await screen.findByRole('button', { name: '讲解这篇笔记' }))
      expect(await screen.findByRole('alert')).toHaveTextContent(expected)
    },
    ['An error occurred while generating the response.', '生成回复时出错。请重试或选择其他模型。'],
  )

  testChineseErrors('keeps the save context', async (message, expected) => {
    agent.explainNote.mockResolvedValueOnce({ mode: 'draw', summary: 'Summary', diagram: null, steps: [], model: 'm' })
    api.putVibeExplanation.mockRejectedValueOnce(new Error(message))
    render(panel())
    fireEvent.click(await screen.findByRole('button', { name: '讲解这篇笔记' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(`已讲解完成，但未能保存：${expected}`)
  })

  it('shows the stored explanation without calling the model', async () => {
    api.getVibeExplanation.mockResolvedValue(stored())

    render(panel())

    expect(await screen.findByText('The TLB caches page translations.')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'CPU asks the TLB' })).toBeInTheDocument()
    expect(agent.explainNote).not.toHaveBeenCalled()
  })

  it('offers to explain when nothing is stored, streams the draft, and stores the result', async () => {
    const body = { mode: 'draw', summary: 'Fresh summary.', diagram: null, steps: [], model: 'qwen3.8:27b' }
    let finish: (value: typeof body) => void = () => undefined
    agent.explainNote.mockImplementation(async (_context, handlers) => {
      handlers.onDraft({ summary: 'Streaming summary', diagram: null, drawing: false })
      return new Promise((resolve) => (finish = resolve))
    })
    api.putVibeExplanation.mockResolvedValue(stored({ summary: 'Fresh summary.', diagram: null }))

    render(panel({ noteMarkdown: '# Memory\n\nNo headings here.' }))
    expect(await screen.findByRole('heading', { name: 'Map out the main idea of this note' })).toBeVisible()
    expect(screen.queryByRole('list')).toBeNull()
    expect(screen.getByText(/counts toward usage/)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Explain this note' }))

    expect(await screen.findByText('Streaming summary')).toBeInTheDocument()
    await act(async () => finish(body))

    expect(await screen.findByText('Fresh summary.')).toBeInTheDocument()
    expect(api.putVibeExplanation).toHaveBeenCalledWith(
      'task-1',
      expect.objectContaining({ ...body, generation_id: expect.any(String) }),
    )
    expect(agent.explainNote).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'qwen3.8:27b', scope }),
      expect.anything(),
      expect.any(AbortSignal),
    )
  })

  it('keeps the explanation on screen and says so when it could not be stored', async () => {
    agent.explainNote.mockResolvedValue({ mode: 'draw', summary: 'Unsaved one.', diagram: null, steps: [], model: 'm' })
    api.putVibeExplanation.mockRejectedValue(new Error('disk full'))

    render(panel())
    fireEvent.click(await screen.findByRole('button', { name: 'Explain this note' }))

    expect(await screen.findByText('Unsaved one.')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('Explained, but it could not be saved: disk full')
  })

  it('retries only the save for an unsaved explanation, then lets the learner retell it', async () => {
    const unsaved = { mode: 'draw', summary: 'Kept summary.', diagram: null, steps: [], model: 'm' }
    agent.explainNote.mockResolvedValue(unsaved)
    let finish = (_stored: VibeExplanation) => undefined
    api.putVibeExplanation
      .mockRejectedValueOnce(new Error('disk full'))
      .mockImplementationOnce(() => new Promise<VibeExplanation>((resolve) => (finish = resolve)))
    const saved = stored({ summary: 'Kept summary.', diagram: null })
    render(panel())
    fireEvent.click(await screen.findByRole('button', { name: 'Explain this note' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Explained, but it could not be saved: disk full')
    expect(screen.getByRole('button', { name: 'Retell' })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Save again' }))

    const again = await screen.findByRole('button', { name: 'Save again' })
    expect(again).toBeDisabled()
    await waitFor(() => expect(api.putVibeExplanation).toHaveBeenCalledTimes(2))
    fireEvent.click(again)
    expect(api.putVibeExplanation).toHaveBeenCalledTimes(2)
    const [first, second] = api.putVibeExplanation.mock.calls
    expect(first[0]).toBe('task-1')
    expect(first[1]).toMatchObject(unsaved)
    expect(first[1].generation_id).toEqual(expect.any(String))
    expect(first[1]).not.toHaveProperty('base_created_at')
    expect(second[1]).toMatchObject({ ...unsaved, generation_id: first[1].generation_id, base_created_at: null })

    await act(async () => finish(saved))

    expect(await screen.findByText('Kept summary.')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(screen.getByRole('button', { name: 'Retell' })).toBeEnabled()
    expect(agent.explainNote).toHaveBeenCalledTimes(1)
  })

  it('saves again on the newer version after another window saved the explanation', async () => {
    agent.explainNote.mockResolvedValue({ mode: 'draw', summary: 'Mine.', diagram: null, steps: [], model: 'm' })
    const conflict = Object.assign(new ApiError('Explanation changed', 409), {
      detail: { code: 'EXPLANATION_CHANGED', created_at: '2026-02-02T00:00:00Z' },
    })
    api.putVibeExplanation
      .mockRejectedValueOnce(new Error('disk full'))
      .mockRejectedValueOnce(conflict)
      .mockResolvedValueOnce(stored({ summary: 'Mine.', diagram: null }))
    render(panel())
    fireEvent.click(await screen.findByRole('button', { name: 'Explain this note' }))
    await screen.findByRole('alert')
    fireEvent.click(screen.getByRole('button', { name: 'Save again' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Another window saved a newer explanation. Save again to make this one current; the other one stays as the previous version.',
    )
    expect(screen.getByText('Mine.')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Save again' }))

    await waitFor(() => expect(api.putVibeExplanation).toHaveBeenCalledTimes(3))
    const [first, second, third] = api.putVibeExplanation.mock.calls
    expect(second[1]).toMatchObject({
      generation_id: first[1].generation_id,
      base_created_at: null,
    })
    expect(third[1]).toMatchObject({
      generation_id: first[1].generation_id,
      base_created_at: '2026-02-02T00:00:00Z',
    })
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(screen.getByRole('button', { name: 'Retell' })).toBeEnabled()
    expect(agent.explainNote).toHaveBeenCalledTimes(1)
  })

  it('saves again against the stored explanation it replaces', async () => {
    api.getVibeExplanation.mockResolvedValue(stored())
    agent.explainNote.mockResolvedValue({ mode: 'draw', summary: 'New one.', diagram: null, steps: [], model: 'm' })
    api.putVibeExplanation
      .mockRejectedValueOnce(new Error('disk full'))
      .mockResolvedValueOnce(stored({ summary: 'New one.', diagram: null }))
    render(panel())
    await screen.findByText('The TLB caches page translations.')
    fireEvent.click(screen.getByRole('button', { name: 'Regenerate' }))
    await screen.findByRole('alert')
    fireEvent.click(screen.getByRole('button', { name: 'Save again' }))

    await waitFor(() => expect(api.putVibeExplanation).toHaveBeenCalledTimes(2))
    expect(api.putVibeExplanation.mock.calls[1][1]).toMatchObject({
      base_created_at: '2026-01-01T00:00:00Z',
    })
  })

  it('says the note version is unclear when the server cannot tell how stale the explanation is', async () => {
    api.getVibeExplanation.mockResolvedValue(stored({ stale: null }))

    render(panel())

    expect(
      await screen.findByText('It is unclear which version of the note this explanation was written for.'),
    ).toBeInTheDocument()
  })

  it('says in Chinese that the note version is unclear', async () => {
    setTestLanguage('zh')
    api.getVibeExplanation.mockResolvedValue(stored({ stale: null }))

    render(panel())

    expect(await screen.findByText('无法确认这版讲解依据的是哪一版笔记。')).toBeInTheDocument()
  })

  it('shows the save again button and conflict advice in Chinese', async () => {
    setTestLanguage('zh')
    agent.explainNote.mockResolvedValue({ mode: 'draw', summary: '中文讲解。', diagram: null, steps: [], model: 'm' })
    const conflict = Object.assign(new ApiError('Explanation changed', 409), {
      detail: { code: 'EXPLANATION_CHANGED', created_at: '2026-02-02T00:00:00Z' },
    })
    api.putVibeExplanation.mockRejectedValueOnce(new Error('disk full')).mockRejectedValueOnce(conflict)
    render(panel())
    fireEvent.click(await screen.findByRole('button', { name: '讲解这篇笔记' }))

    const alert = await screen.findByRole('alert')
    fireEvent.click(within(alert).getByRole('button', { name: '重试保存' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      '另一个窗口保存了更新的讲解。再次保存会把这一版设为当前版本，另一版保留为上一版本。',
    )
    expect(screen.getByText('中文讲解。')).toBeInTheDocument()
  })

  it('shows the failure and lets the learner try again', async () => {
    agent.explainNote.mockRejectedValue(new Error('provider down'))

    render(panel())
    fireEvent.click(await screen.findByRole('button', { name: 'Explain this note' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('provider down')
    expect(screen.getByRole('button', { name: 'Explain this note' })).toBeEnabled()
    expect(api.putVibeExplanation).not.toHaveBeenCalled()
  })

  it('waits for a model before generating', async () => {
    render(panel({ model: '' }))

    expect(await screen.findByRole('button', { name: 'Explain this note' })).toBeDisabled()
    expect(screen.getByText('Choose a model for Vibe Study first.')).toBeInTheDocument()
    expect(screen.queryByText(/counts toward usage/)).toBeNull()
    expect(agent.explainNote).not.toHaveBeenCalled()
  })

  it('explains a failed default model read instead of asking for a Vibe Study model again', async () => {
    modelDefaultsState.current = {
      defaults: null,
      loading: false,
      error: 'defaults unavailable',
      savingPurpose: null,
      refreshDefaults: vi.fn(),
      saveDefault: vi.fn(),
    }
    render(panel({ model: '' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load your default model.')
    expect(screen.queryByText('Choose a model for Vibe Study first.')).toBeNull()
  })

  it('flags an explanation written for an earlier version of the note', async () => {
    api.getVibeExplanation.mockResolvedValue(stored({ stale: true }))

    render(panel())

    expect(await screen.findByText('The note changed after this explanation was written.')).toBeInTheDocument()
  })

  it('switches between the current explanation and the previous version', async () => {
    api.getVibeExplanation.mockResolvedValue(
      stored({
        previous: {
          mode: 'draw',
          summary: 'Old explanation.',
          diagram: { title: 'Old path', alt: 'Old alt', svg: SVG },
          steps: [],
          model: 'old-model',
          created_at: '2025-12-01T00:00:00Z',
          stale: true,
        },
      }),
    )

    render(panel())
    expect(await screen.findByText('The TLB caches page translations.')).toBeInTheDocument()
    const versions = screen.getByRole('group', { name: 'Explanation version' })
    expect(within(versions).getByRole('button', { name: 'Current version' })).toHaveAttribute('aria-pressed', 'true')

    fireEvent.click(within(versions).getByRole('button', { name: 'Previous version' }))

    expect(await screen.findByText('Old explanation.')).toBeInTheDocument()
    expect(screen.getByText(/^Showing the previous version from /)).toBeInTheDocument()
    expect(screen.getByText('The note changed after this version was written.')).toBeInTheDocument()
    expect(screen.queryByText('The TLB caches page translations.')).toBeNull()

    fireEvent.click(within(versions).getByRole('button', { name: 'Current version' }))
    expect(await screen.findByText('The TLB caches page translations.')).toBeInTheDocument()
    expect(screen.queryByText('Old explanation.')).toBeNull()
  })

  it('shows a truncated explanation with its summary and finished steps', async () => {
    api.getVibeExplanation.mockResolvedValue(
      stored({
        mode: 'steps',
        summary: 'A truncated explanation.',
        diagram: null,
        steps: [{ term: 'TLB', say: 'The CPU asks the TLB first.' }, { say: 'A miss walks the page table.' }],
        output_truncated: true,
      }),
    )

    render(panel())

    expect(await screen.findByText('A truncated explanation.')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent(
      'The output reached its limit, so this explanation is incomplete.',
    )
    expect(screen.getByTestId('explanation-steps')).toHaveTextContent('The CPU asks the TLB first.')
    expect(screen.getByTestId('explanation-steps')).toHaveTextContent('A miss walks the page table.')
  })

  it('shows the missing-diagram notice with the steps when an explanation has no diagram', async () => {
    api.getVibeExplanation.mockResolvedValue(
      stored({
        mode: 'steps',
        summary: 'Steps without a picture.',
        diagram: null,
        steps: [{ term: 'TLB', say: 'The CPU asks the TLB first.' }, { say: 'A miss walks the page table.' }],
      }),
    )

    render(panel())

    expect(await screen.findByText('Steps without a picture.')).toBeInTheDocument()
    expect(screen.getByText('The model drew no diagram this time. Regenerate to try again.')).toBeInTheDocument()
    expect(screen.getByTestId('explanation-steps')).toHaveTextContent('The CPU asks the TLB first.')
    expect(screen.getByTestId('explanation-steps')).toHaveTextContent('A miss walks the page table.')
  })

  it('moves the explanation to Trash after confirmation and restores it with Undo', async () => {
    api.getVibeExplanation.mockResolvedValue(stored())
    render(panel())
    await screen.findByText('The TLB caches page translations.')

    fireEvent.click(screen.getByRole('button', { name: 'Delete explanation' }))
    expect(screen.getByRole('heading', { name: 'Delete explanation' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))

    await waitFor(() => expect(api.deleteVibeExplanation).toHaveBeenCalledWith('task-1'))
    expect(await screen.findByRole('button', { name: 'Explain this note' })).toBeInTheDocument()
    expect(screen.queryByText('The TLB caches page translations.')).toBeNull()
    expect(await screen.findByText('Moved to Trash')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))

    await waitFor(() => expect(api.restoreTrashItem).toHaveBeenCalledWith('explanation', 'task-1.0123456789ab'))
    expect(await screen.findByText('The TLB caches page translations.')).toBeInTheDocument()
  })

  it('offers Retry instead of generating when an undo restores an explanation that cannot be read', async () => {
    api.getVibeExplanation.mockResolvedValueOnce(stored()).mockRejectedValueOnce(new Error('offline'))
    render(panel())
    await screen.findByText('The TLB caches page translations.')

    fireEvent.click(screen.getByRole('button', { name: 'Delete explanation' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(api.deleteVibeExplanation).toHaveBeenCalledWith('task-1'))
    expect(await screen.findByRole('button', { name: 'Explain this note' })).toBeInTheDocument()
    expect(await screen.findByText('Moved to Trash')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))

    await waitFor(() => expect(api.restoreTrashItem).toHaveBeenCalledWith('explanation', 'task-1.0123456789ab'))
    expect(await screen.findByRole('alert')).toHaveTextContent('The explanation could not be loaded. offline')
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: 'Explain this note' })).toBeNull()
  })

  it('restores each of two consecutive explanation deletions with its own Trash id', async () => {
    api.getVibeExplanation.mockResolvedValueOnce(stored())
    api.deleteVibeExplanation
      .mockResolvedValueOnce({ success: true, delete_id: 'task-1.aaaaaaaaaaaa' })
      .mockResolvedValueOnce({ success: true, delete_id: 'task-1.bbbbbbbbbbbb' })
    agent.explainNote.mockResolvedValueOnce({
      mode: 'draw',
      summary: 'Second explanation.',
      diagram: null,
      steps: [],
      model: 'm',
    })
    api.putVibeExplanation.mockResolvedValueOnce(stored({ summary: 'Second explanation.', diagram: null }))
    render(panel())
    await screen.findByText('The TLB caches page translations.')

    fireEvent.click(screen.getByRole('button', { name: 'Delete explanation' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(api.deleteVibeExplanation).toHaveBeenCalledTimes(1))
    expect(await screen.findByRole('button', { name: 'Explain this note' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Explain this note' }))
    expect(await screen.findByText('Second explanation.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Delete explanation' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(api.deleteVibeExplanation).toHaveBeenCalledTimes(2))

    expect(await screen.findAllByRole('button', { name: 'Undo' })).toHaveLength(2)
    fireEvent.click(screen.getAllByRole('button', { name: 'Undo' })[0])
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Undo' })).toHaveLength(1))
    fireEvent.click(screen.getAllByRole('button', { name: 'Undo' })[0])

    await waitFor(() => expect(api.restoreTrashItem).toHaveBeenCalledTimes(2))
    expect(api.restoreTrashItem.mock.calls.map(([, id]) => id).sort()).toEqual([
      'task-1.aaaaaaaaaaaa',
      'task-1.bbbbbbbbbbbb',
    ])
  })

  it('pages a steps explanation on a whiteboard', async () => {
    const board = `<svg viewBox="0 0 10 10"><rect data-step="1" width="2" height="2"/><rect data-step="2" width="2" height="2"/></svg>`
    api.getVibeExplanation.mockResolvedValue(
      stored({
        mode: 'steps',
        diagram: { title: 'Walk', alt: 'Walk through', svg: board },
        steps: [{ say: 'First the CPU asks.' }, { say: 'Then the TLB answers.' }],
      }),
    )

    render(panel())

    expect(await screen.findByText('First the CPU asks.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /next/i }))
    expect(await screen.findByText('Then the TLB answers.')).toBeInTheDocument()
  })

  it('shows every page of a stored explanation with more than seven steps', async () => {
    const rects = Array.from({ length: 10 }, (_, index) => `<rect data-step="${index + 1}" width="2" height="2"/>`).join('')
    const board = `<svg viewBox="0 0 10 10">${rects}</svg>`
    const steps = Array.from({ length: 10 }, (_, index) => ({ say: `Legacy step ${index + 1}.` }))
    api.getVibeExplanation.mockResolvedValue(
      stored({
        mode: 'steps',
        summary: 'A stored explanation from the older step limit.',
        diagram: { title: 'Legacy walk', alt: 'Legacy walk through', svg: board },
        steps,
      }),
    )

    render(panel())

    expect(await screen.findByText('Legacy step 1.')).toBeInTheDocument()
    expect(screen.getByText('Page 1 of 10')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Go to page 10' }))
    expect(await screen.findByText('Legacy step 10.')).toBeInTheDocument()
    expect(screen.getByText('Page 10 of 10')).toBeInTheDocument()
  })

  it('tags the Chinese paragraph in a mixed-language whiteboard explanation', async () => {
    const text = '请解释这个标题里的骨字。\n人体の骨格構造と関節運動について'
    const board = '<svg viewBox="0 0 10 10"><rect data-step="1" width="2" height="2"/></svg>'
    api.getVibeExplanation.mockResolvedValue(
      stored({
        mode: 'steps',
        diagram: { title: 'Walk', alt: 'Walk through', svg: board },
        steps: [{ say: text }],
      }),
    )

    render(panel())

    const chinese = await screen.findByText('请解释这个标题里的骨字。')
    const paragraph = chinese.closest('p')
    expect(paragraph).toHaveAttribute('lang', 'ja')
    expect(chinese).toHaveAttribute('lang', 'zh-CN')
    expect(paragraph?.textContent).toBe(text)
  })
})

describe('Retell', () => {
  const failWith = async (message: string, status: number) => {
    const { ApiError } = await import('../../services/api')
    api.judgeVibeRetell.mockRejectedValue(
      new (ApiError as never as new (m: string, s: number) => Error)(message, status),
    )
  }
  const judged = (correct: boolean, recording: { kind: string; count: number }) => ({
    entry: {
      id: 'e1',
      created_at: '2026-12-15T10:00:00Z',
      mode: 'retell',
      retelling: 'The TLB remembers recent translations.',
      stem: 'Retell it',
      reference: 'The TLB caches page translations.',
      verdict: { correct, error_cause: null, feedback: 'Server feedback.', comparison: null },
    },
    recording,
  })
  async function submit() {
    api.getVibeExplanation.mockResolvedValue(stored())
    render(panel())
    fireEvent.click(await screen.findByRole('button', { name: 'Retell' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Your retelling' }), {
      target: { value: 'The TLB remembers recent translations.' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Check my retelling' }))
  }

  it('can consult the original without losing a retelling or regenerating it', async () => {
    api.getVibeExplanation.mockResolvedValue(stored())
    render(panel())
    fireEvent.click(await screen.findByRole('button', { name: 'Retell' }))
    const draft = screen.getByRole('textbox', { name: 'Your retelling' })
    fireEvent.change(draft, { target: { value: 'What I remember' } })
    expect(screen.queryByRole('button', { name: 'Regenerate' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'View original' }))
    expect(screen.getByText(stored().summary)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Hide original' }))
    expect(draft).toHaveValue('What I remember')
    expect(api.judgeVibeRetell).not.toHaveBeenCalled()
  })

  it('sends the version on screen to be judged and reports what was recorded', async () => {
    api.judgeVibeRetell.mockResolvedValue(judged(false, { kind: 'recorded', count: 2 }))

    await submit()

    expect(await screen.findByText('Not quite yet.')).toBeInTheDocument()
    expect(screen.getByText('Server feedback.')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Recorded as an answer on 2 knowledge points.')
    expect(api.judgeVibeRetell).toHaveBeenCalledWith(
      'task-1',
      {
        mode: 'retell',
        target: { kind: 'explanation', created_at: '2026-01-01T00:00:00Z' },
        retelling: 'The TLB remembers recent translations.',
        language: 'en',
        provider: 'p1',
        model: 'qwen3.8:27b',
      },
      { signal: expect.any(AbortSignal) },
    )
  })

  it.each([
    ['already', 'already answered correctly'],
    ['none', 'nothing was recorded'],
    ['failed', 'could not be recorded on your knowledge points'],
  ])('keeps the verdict visible when the recording is %s', async (kind, text) => {
    api.judgeVibeRetell.mockResolvedValue(judged(true, { kind, count: 0 }))

    await submit()

    expect(await screen.findByText('You got the idea.')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent(text)
  })

  it.each([
    [402, 'Your balance is too low to check this.'],
    [409, 'This content changed or was removed.'],
    [502, 'The model could not judge this.'],
    [504, 'The model took too long to answer.'],
    [503, 'Failed to store the Vibe Study file'],
  ])('explains a %i answer and keeps the retelling', async (status, message) => {
    await failWith('Failed to store the Vibe Study file', status)

    await submit()

    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    expect(screen.getByRole('textbox', { name: 'Your retelling' })).toHaveValue(
      'The TLB remembers recent translations.',
    )
    expect(screen.getByRole('button', { name: 'Check my retelling' })).toBeEnabled()
  })

  it('waits until an explanation is stored before it can be retold', async () => {
    agent.explainNote.mockResolvedValue({ mode: 'draw', summary: 'Unsaved one.', diagram: null, steps: [], model: 'm' })
    api.putVibeExplanation.mockRejectedValue(new Error('disk full'))
    render(panel())
    fireEvent.click(await screen.findByRole('button', { name: 'Explain this note' }))

    const retell = await screen.findByRole('button', { name: 'Retell' })

    expect(retell).toBeDisabled()
    expect(retell).toHaveAccessibleDescription('Retelling is available once this is saved.')
  })

  it('waits until a branch is stored before it can be retold', async () => {
    agent.exploreBranch.mockResolvedValue({ answer: 'A translation cache.', diagram: null })
    api.putVibeTree.mockRejectedValue(new Error('disk full'))
    render(panel({ deepLearn: { pointId: 'p1', term: 'QA-TLB', requestId: 1, test: true } }))

    const card = await screen.findByRole('article', { name: 'QA-TLB' })
    const answer = await within(card).findByRole('textbox', { name: 'Your answer' })
    fireEvent.change(answer, { target: { value: 'A cache' } })
    fireEvent.keyDown(answer, { key: 'Enter' })

    expect(within(card).getByRole('button', { name: 'Check my answer' })).toBeDisabled()
    expect(within(card).getByText('Retelling is available once this is saved.')).toBeInTheDocument()
    expect(api.judgeVibeRetell).not.toHaveBeenCalled()
  })
})

describe('Deep dive', () => {
  const request = (requestId = 1): DeepLearnRequest => ({ pointId: 'p1', term: 'QA-TLB', requestId })

  it('retries a failed concept read before starting a deep learn request', async () => {
    api.getVibeTree.mockRejectedValueOnce(new Error('concept offline')).mockResolvedValue({
      point_id: 'p1',
      version: 1,
      nodes: [node('root', null, 'QA-TLB', 'Stored concept.')],
    })
    const deepLearn = request()
    const { rerender } = render(panel({ deepLearn, readAttempt: 0 }))
    expect(await screen.findByRole('alert')).toHaveTextContent('concept offline')
    expect(screen.queryByText('Study this concept')).toBeNull()
    expect(agent.exploreBranch).not.toHaveBeenCalled()
    rerender(panel({ deepLearn, readAttempt: 1 }))
    expect(await screen.findByText('Stored concept.')).toBeVisible()
    expect(api.getVibeTree).toHaveBeenCalledTimes(2)
    expect(agent.exploreBranch).not.toHaveBeenCalled()
  })

  it('preserves a failed request across read attempts and merges its retry with the stored root', async () => {
    agent.exploreBranch.mockRejectedValueOnce(new Error('model overloaded'))
    const view = render(panel({ deepLearn: request() }))
    await screen.findByText('model overloaded')
    view.unmount()

    api.getVibeTree.mockRejectedValueOnce(new Error('concept offline'))
    const { rerender } = render(panel({ readAttempt: 0 }))
    await screen.findByText('concept offline')
    await act(async () => rerender(panel({ readAttempt: 1 })))
    expect(api.getVibeTree).toHaveBeenCalledTimes(2)
    expect(agent.exploreBranch).toHaveBeenCalledTimes(1)
    expect(screen.getByText('model overloaded')).toBeVisible()

    const root = node('root', null, 'QA-TLB', 'Other tab answer.')
    api.putVibeTree.mockRejectedValueOnce(new ApiError('Tree changed in another tab', 409, 'Conflict'))
    api.getVibeTree.mockResolvedValueOnce({ point_id: 'p1', version: 3, nodes: [root] })
    agent.exploreBranch.mockResolvedValueOnce({ answer: 'My answer.', diagram: null })
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Other tab answer.')).toBeVisible()
    expect(screen.getByText('My answer.')).toBeVisible()
    expect(api.putVibeTree).toHaveBeenCalledTimes(2)
    expect(api.putVibeTree).toHaveBeenLastCalledWith('p1', 3, [
      root,
      expect.objectContaining({ parent_id: 'root', answer: 'My answer.' }),
    ])
  })

  it('opens the term branch from "Vibe Study" and generates the root when no tree exists', async () => {
    agent.exploreBranch.mockResolvedValue({ answer: 'The TLB is a translation cache.', diagram: null })

    render(panel({ deepLearn: request() }))

    expect(await screen.findByText('The TLB is a translation cache.')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'QA-TLB' })).toBeInTheDocument()
    expect(agent.exploreBranch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ term: 'QA-TLB', thread: [], anchor: 'QA-TLB' }),
      expect.anything(),
      expect.any(AbortSignal),
    )
    await waitFor(() =>
      expect(api.putVibeTree).toHaveBeenCalledWith(
        'p1',
        0,
        expect.arrayContaining([expect.objectContaining({ parent_id: null, anchor_text: 'QA-TLB' })]),
      ),
    )
  })

  it('reloads the persisted tree without calling the model, with a navigable table of contents', async () => {
    api.getVibeTree.mockResolvedValue({
      point_id: 'p1',
      version: 3,
      nodes: [
        node('root', null, 'QA-TLB', 'The TLB is a translation cache.'),
        node('child', 'root', 'translation cache', 'It stores recent page mappings.'),
      ],
    })

    render(panel({ deepLearn: request() }))

    expect(await screen.findByText('It stores recent page mappings.')).toBeInTheDocument()
    expect(agent.exploreBranch).not.toHaveBeenCalled()
    const toc = screen.getByRole('navigation', { name: 'Branches' })
    expect(
      within(toc)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['QA-TLB', 'translation cache'])
  })

  it.each([
    ['point_branch', { kind: 'point_branch', point_id: 'p1', reply_id: 'root' }],
    ['note_branch', { kind: 'note_branch', reply_id: 'root' }],
  ])('sends the %s target of the card being retold', async (kind, target) => {
    const nodes = [node('root', null, 'QA-TLB', 'The TLB is a translation cache.')]
    if (kind === 'point_branch') api.getVibeTree.mockResolvedValue({ point_id: 'p1', version: 3, nodes })
    else api.getVibeNoteTree.mockResolvedValue({ task_id: 'task-1', version: 3, nodes })
    api.judgeVibeRetell.mockReturnValue(new Promise(() => {}))
    render(panel(kind === 'point_branch' ? { deepLearn: request() } : {}))
    if (kind === 'note_branch') fireEvent.click(await screen.findByRole('tab', { name: 'Deep dive' }))
    const card = await screen.findByRole('article', { name: 'QA-TLB' })

    fireEvent.click(within(card).getByRole('button', { name: 'Retell' }))
    fireEvent.change(within(card).getByRole('textbox', { name: 'Your retelling' }), {
      target: { value: 'It caches translations.' },
    })
    fireEvent.click(within(card).getByRole('button', { name: 'Check my retelling' }))

    expect(api.judgeVibeRetell).toHaveBeenCalledWith(
      'task-1',
      {
        mode: 'retell',
        target,
        retelling: 'It caches translations.',
        language: 'en',
        provider: 'p1',
        model: 'qwen3.8:27b',
      },
      { signal: expect.any(AbortSignal) },
    )
  })

  it('hides the answer while retelling a branch, and returns to its parent from focused reading', async () => {
    api.getVibeTree.mockResolvedValue({
      point_id: 'p1',
      version: 3,
      nodes: [
        node('root', null, 'QA-TLB', 'The TLB is a translation cache.'),
        node('child', 'root', 'translation cache', 'It stores recent page mappings.'),
      ],
    })
    render(panel({ deepLearn: request() }))
    const child = await screen.findByRole('article', { name: 'translation cache' })
    fireEvent.click(within(child).getByRole('button', { name: 'Retell' }))
    expect(within(child).queryByText('It stores recent page mappings.')).toBeNull()
    fireEvent.click(within(child).getByRole('button', { name: 'Cancel' }))
    fireEvent.click(within(child).getByRole('button', { name: 'Expand branch' }))
    const focus = screen.getByRole('dialog', { name: 'translation cache' })
    expect(within(focus).getByText('It stores recent page mappings.')).toBeVisible()
    fireEvent.click(within(focus).getByRole('button', { name: 'QA-TLB' }))
    expect(within(focus).getByText('The TLB is a translation cache.')).toBeVisible()
    fireEvent.click(within(focus).getByRole('button', { name: 'Back to branches' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(agent.exploreBranch).not.toHaveBeenCalled()
  })

  it('shows the agent source markers in a card as plain page labels', async () => {
    api.getVibeTree.mockResolvedValue({
      point_id: 'p1',
      version: 1,
      nodes: [node('root', null, 'QA-TLB', 'The TLB caches translations. *slides-[be1eb014_004]*')],
    })

    render(panel({ deepLearn: request() }))

    expect(await screen.findByText('The TLB caches translations. (p.4)')).toBeInTheDocument()
  })

  it('grows a child branch from selected text and saves the tree with its version', async () => {
    api.getVibeTree.mockResolvedValue({
      point_id: 'p1',
      version: 3,
      nodes: [node('root', null, 'QA-TLB', 'The TLB is a translation cache.')],
    })
    agent.exploreBranch.mockResolvedValue({ answer: 'A cache keeps recent results.', diagram: null })
    render(panel({ deepLearn: request() }))
    const body = (await screen.findByText('The TLB is a translation cache.')).closest(
      '[data-branch-body]',
    ) as HTMLElement
    const text = body.querySelector('p')!.firstChild as Text

    const range = document.createRange()
    range.setStart(text, 4)
    range.setEnd(text, 19)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    fireEvent.mouseUp(body)
    fireEvent.click(await screen.findByRole('button', { name: 'Ask Vibe' }))

    expect(await screen.findByText('A cache keeps recent results.')).toBeInTheDocument()
    expect(agent.exploreBranch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        term: 'QA-TLB',
        anchor: 'TLB is a transl',
        thread: [expect.objectContaining({ anchor: 'QA-TLB' })],
      }),
      expect.anything(),
      expect.any(AbortSignal),
    )
    await waitFor(() =>
      expect(api.putVibeTree).toHaveBeenCalledWith(
        'p1',
        3,
        expect.arrayContaining([
          expect.objectContaining({ id: 'root' }),
          expect.objectContaining({ parent_id: 'root', anchor_text: 'TLB is a transl' }),
        ]),
      ),
    )
  })

  testChineseErrors('explains a tree loading failure', async (message, expected) => {
    api.getVibeTree.mockRejectedValueOnce(new Error(message))
    render(panel({ deepLearn: request() }))
    expect(await screen.findByRole('alert')).toHaveTextContent(expected)
  })

  testChineseErrors('explains a branch failure', async (message, expected) => {
    agent.exploreBranch.mockRejectedValueOnce(new Error(message))
    render(panel({ deepLearn: request() }))
    expect(await screen.findByRole('alert')).toHaveTextContent(expected)
    expect(screen.getByText('重试')).toBeEnabled()
  })

  it('shows a failed branch with a way to retry or dismiss it', async () => {
    agent.exploreBranch.mockRejectedValueOnce(new Error('model overloaded'))

    render(panel({ deepLearn: request() }))

    expect(await screen.findByRole('alert')).toHaveTextContent('model overloaded')
    agent.exploreBranch.mockResolvedValue({ answer: 'Second try works.', diagram: null })
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Second try works.')).toBeInTheDocument()
  })

  it('reports a version conflict from the server and offers to reload', async () => {
    api.getVibeTree.mockResolvedValue({
      point_id: 'p1',
      version: 1,
      nodes: [node('root', null, 'QA-TLB', 'Existing root.')],
    })
    api.putVibeTree.mockRejectedValue(new Error('Tree changed in another tab'))
    agent.exploreBranch.mockResolvedValue({ answer: 'Child answer.', diagram: null })
    const deepLearn = request()
    const { rerender } = render(panel({ deepLearn, readAttempt: 0 }))
    const body = (await screen.findByText('Existing root.')).closest('[data-branch-body]') as HTMLElement
    const range = document.createRange()
    range.selectNodeContents(body.querySelector('p')!)
    window.getSelection()!.removeAllRanges()
    window.getSelection()!.addRange(range)
    fireEvent.mouseUp(body)
    fireEvent.click(await screen.findByRole('button', { name: 'Ask Vibe' }))

    expect(await screen.findByText('Tree changed in another tab')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument()
    await act(async () => rerender(panel({ deepLearn, readAttempt: 1 })))
    expect(api.getVibeTree).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Child answer.')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Retry save' })).toBeEnabled()
  })

  it('brings the Deep dive tab forward for each new request', async () => {
    agent.exploreBranch.mockResolvedValue({ answer: 'Root answer.', diagram: null })
    api.getVibeExplanation.mockResolvedValue(stored())
    const { rerender } = render(panel())
    expect(await screen.findByRole('tab', { name: 'Explain', selected: true })).toBeInTheDocument()

    rerender(panel({ deepLearn: request(1) }))
    expect(await screen.findByRole('tab', { name: 'Deep dive', selected: true })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('tab', { name: 'Explain' }))
    rerender(panel({ deepLearn: request(2) }))
    expect(await screen.findByRole('tab', { name: 'Deep dive', selected: true })).toBeInTheDocument()
  })
})

describe('Vibe Study as a study workspace', () => {
  const passage = {
    id: 'select01',
    taskId: 'task-1',
    source: 'note' as const,
    text: 'A translation cache',
    start: 48,
    reference: 'The TLB is a translation cache.',
  }
  const workspace = (extra: Partial<Parameters<typeof VibeStudyPanel>[0]> = {}) =>
    withNotifications(
      <VibeStudyPanel
        scope={scope}
        noteTitle="Memory"
        selection={selectionOf('test')}
        unavailableReason={null}
        deepLearn={null}
        {...extra}
      />,
    )
  const answer = (text: string) => ({ answer: text, diagram: null })

  it('places the Vibe model beside Explain before an explanation exists', async () => {
    render(
      workspace({ selection: selectionOf('vibe-default', 'p1') }),
    )

    const explain = await screen.findByRole('button', { name: 'Explain this note' })
    const modelBefore = await screen.findByRole('button', { name: /Vibe Default/ })
    expect(modelBefore.closest('[data-composer]')).toBeNull()
    expect(explain.parentElement).toContainElement(modelBefore)
    expect(screen.getByRole('textbox', { name: 'Ask about this note' }).closest('[data-composer]')?.querySelector('[data-composer-slot="model"]')).toBeNull()
  })

  it('places the Vibe model in the bottom composer once an explanation exists', async () => {
    api.getVibeExplanation.mockResolvedValue(stored())
    render(
      workspace({ selection: selectionOf('vibe-default', 'p1') }),
    )

    expect(await screen.findByText('The TLB caches page translations.')).toBeInTheDocument()
    const modelAfter = await screen.findByRole('button', { name: /Vibe Default/ })
    expect(modelAfter.closest('[data-composer-slot="model"]')).not.toBeNull()
    expect(
      screen.getByRole('textbox', { name: 'Ask about this note' }).closest('[data-composer]')
        ?.querySelector('[data-composer-slot="model"]'),
    ).not.toBeNull()
  })

  it('retries failed explanation and note tree reads once and leaves successful reads alone', async () => {
    api.getVibeExplanation.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(stored())
    api.getVibeNoteTree.mockRejectedValueOnce(new Error('note tree offline')).mockResolvedValue({
      task_id: 'task-1',
      version: 3,
      nodes: [node('root', null, 'TLB', 'Saved note answer.')],
    })
    const { rerender } = render(workspace({ readAttempt: 0 }))
    expect(await screen.findByRole('alert')).toHaveTextContent('offline')
    fireEvent.click(screen.getByRole('tab', { name: 'Deep dive' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('note tree offline')
    expect(screen.queryByText('Study this concept')).toBeNull()
    rerender(workspace({ readAttempt: 1 }))
    expect(await screen.findByText('Saved note answer.')).toBeVisible()
    fireEvent.click(screen.getByRole('tab', { name: 'Explain' }))
    expect(await screen.findByText(stored().summary)).toBeVisible()
    await act(async () => rerender(workspace({ readAttempt: 2 })))
    expect(api.getVibeExplanation).toHaveBeenCalledTimes(2)
    expect(api.getVibeNoteTree).toHaveBeenCalledTimes(2)
    expect(agent.explainNote).not.toHaveBeenCalled()
    expect(agent.exploreBranch).not.toHaveBeenCalled()
  })

  it('makes stored anchors available in the note without switching away from the explanation', async () => {
    const roots = [{ ...node('select01', null, 'Review', 'Keep a gap.'), anchor_source: 'note', anchor_start: 17 }]
    api.getVibeNoteTree.mockResolvedValue({ task_id: 'task-1', version: 4, nodes: roots })
    const onNoteBranches = vi.fn()
    render(workspace({ onNoteBranches }))
    await waitFor(() => expect(onNoteBranches).toHaveBeenCalledWith('task-1', roots))
    expect(screen.getByRole('tab', { name: 'Explain' })).toHaveAttribute('aria-selected', 'true')
    expect(agent.exploreBranch).not.toHaveBeenCalled()
  })

  it('keeps draft questions through retelling, the map and a passive restore of another card', async () => {
    api.getVibeExplanation.mockResolvedValue(stored())
    const first = node('root01', null, 'Cache', 'First note.')
    api.getVibeNoteTree.mockResolvedValueOnce({ task_id: 'task-1', version: 1, nodes: [first] }).mockResolvedValueOnce({
      task_id: 'task-1',
      version: 2,
      nodes: [first, node('root02', null, 'Memory', 'Restored!')],
    })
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
    rerender(workspace({ studyRevision: 1 }))
    await screen.findByText('Restored!')
    expect(
      within(screen.getByRole('article', { name: 'Cache' })).getByRole('textbox', { name: 'Follow up' }),
    ).toHaveValue('Keep this draft')
  })

  it('does not restart a stopped model request when another card is restored', async () => {
    const deepLearn = { pointId: 'p1', term: 'TLB', requestId: 2 }
    agent.exploreBranch.mockImplementationOnce(() => new Promise(() => {}))
    const { rerender } = render(workspace({ deepLearn, studyRevision: 0 }))
    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }))
    rerender(workspace({ deepLearn, studyRevision: 1 }))
    await waitFor(() => expect(api.getVibeTree).toHaveBeenCalledTimes(2))
    expect(agent.exploreBranch).toHaveBeenCalledTimes(1)
  })

  it('reopens a generating diagram card without a second model run', async () => {
    agent.exploreBranch.mockImplementation(() => new Promise(() => {}))
    api.getVibeExplanation.mockResolvedValue(stored())
    render(workspace())
    const launch = async () =>
      fireEvent.click(await screen.findByRole('button', { name: 'Ask about this diagram' }))
    await launch()
    await screen.findByRole('button', { name: 'Stop' })
    fireEvent.click(screen.getByRole('tab', { name: 'Explain' }))
    await launch()
    await act(async () => {})
    expect(agent.exploreBranch).toHaveBeenCalledTimes(1)
    expect(screen.getAllByRole('article')).toHaveLength(1)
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
    agent.exploreBranch
      .mockResolvedValueOnce(answer('A local lookup.'))
      .mockResolvedValueOnce(answer('Consult memory.'))
    const onRevealPassage = vi.fn()
    render(workspace({ studySelection: passage, onRevealPassage }))
    const start = await screen.findByRole('textbox', { name: 'Ask about the selection' })
    expect(start).toHaveFocus()
    expect(agent.exploreBranch).not.toHaveBeenCalled()
    fireEvent.change(start, { target: { value: 'What does it do?' } })
    fireEvent.keyDown(start, { key: 'Enter', isComposing: true })
    expect(agent.exploreBranch).not.toHaveBeenCalled()
    fireEvent.keyDown(start, { key: 'Enter' })
    await screen.findByText('A local lookup.')
    const card = screen.getByRole('article', { name: passage.text })
    const follow = within(card).getByRole('textbox', { name: 'Follow up' })
    fireEvent.change(follow, { target: { value: 'And on a miss?' } })
    fireEvent.keyDown(follow, { key: 'Enter', shiftKey: true })
    expect(agent.exploreBranch).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(follow, { key: 'Enter' })
    expect(await within(card).findByText('Consult memory.')).toBeVisible()
    expect(screen.getAllByRole('article')).toHaveLength(1)
    expect(agent.exploreBranch).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      expect.objectContaining({
        question: 'And on a miss?',
        anchor: passage.text,
        thread: [{ anchor: 'What does it do?', answer: 'A local lookup.' }],
      }),
      expect.anything(),
      expect.any(AbortSignal),
    )
    await waitFor(() =>
      expect(api.putVibeNoteTree).toHaveBeenLastCalledWith('task-1', 1, [
        expect.objectContaining({
          anchor_text: passage.text,
          anchor_source: 'note',
          anchor_start: 48,
          question: 'What does it do?',
          follow_ups: [expect.objectContaining({ question: 'And on a miss?', answer: 'Consult memory.' })],
        }),
      ]),
    )
    expect(api.putVibeTree).not.toHaveBeenCalled()
    fireEvent.click(within(card).getByRole('button', { name: 'Back to passage' }))
    expect(onRevealPassage).toHaveBeenCalledWith(passage.text, 48)
  })

  it('opens a saved note branch on reload without starting a new model run, and branches from a specific follow-up', async () => {
    const root = {
      ...node('select01', null, 'TLB', 'Lookup.'),
      follow_ups: [
        { id: 'follow01', question: 'Why?', ...answer('A faster answer.'), created_at: '2026-12-14', model: 'm' },
      ],
    }
    api.getVibeNoteTree.mockResolvedValue({ task_id: 'task-1', version: 3, nodes: [root] })
    agent.exploreBranch.mockResolvedValueOnce(answer('Lower latency.'))
    render(workspace({ activeNodeId: 'note.select01' }))
    const previous = await screen.findByText('A faster answer.')
    expect(agent.exploreBranch).not.toHaveBeenCalled()
    const range = document.createRange()
    range.selectNodeContents(previous)
    window.getSelection()?.removeAllRanges()
    window.getSelection()?.addRange(range)
    fireEvent.mouseUp(previous)
    fireEvent.click(await screen.findByRole('button', { name: 'Ask Vibe' }))
    await screen.findByText('Lower latency.')
    await waitFor(() =>
      expect(api.putVibeNoteTree).toHaveBeenCalledWith('task-1', 3, [
        root,
        expect.objectContaining({
          parent_id: 'select01',
          anchor_turn_id: 'follow01',
          anchor_text: 'A faster answer.',
        }),
      ]),
    )
  })

  it('waits for a successful versioned deletion and reloads the tree when Trash restores it', async () => {
    const card = node('select01', null, 'Cache', 'Stored result')
    api.getVibeNoteTree.mockResolvedValue({ task_id: 'task-1', version: 4, nodes: [card] })
    api.deleteStudyBranch
      .mockRejectedValueOnce(new Error('Please reload'))
      .mockResolvedValueOnce({ version: 5, nodes: [], trash_id: 'trash42' })
    const trashed = vi.fn()
    const app = (revision: number) =>
      workspace({ onTrashed: trashed, studyRevision: revision, activeNodeId: 'note.select01' })
    const { rerender } = render(app(0))
    await screen.findByText('Stored result')
    fireEvent.click(screen.getByRole('button', { name: 'Delete branch' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(await screen.findByText('Please reload')).toBeVisible()
    expect(screen.getByText('Stored result')).toBeVisible()
    expect(trashed).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Delete branch' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(trashed).toHaveBeenCalledWith('trash42'))
    expect(api.deleteStudyBranch).toHaveBeenCalledWith('note', 'task-1', 'select01', 4)
    expect(screen.queryByText('Stored result')).toBeNull()
    rerender(app(1))
    expect(await screen.findByText('Stored result')).toBeVisible()
  })

  it('honors the card limit including hidden subtrees before using the provider', async () => {
    api.getVibeNoteTree.mockResolvedValue({ task_id: 'task-1', version: 18, nodes: [], hidden_count: 200 })
    render(workspace({ studySelection: passage }))
    const explain = await screen.findByRole('button', { name: 'Explain this passage' })
    expect(explain).toBeDisabled()
    fireEvent.click(explain)
    expect(agent.exploreBranch).not.toHaveBeenCalled()
    expect(screen.getByText('This note has reached its branch limit.')).toBeVisible()
  })

  it('does not replay a previous note’s term request on a new note', async () => {
    render(workspace({ deepLearn: { pointId: 'p1', term: 'Previous', taskId: 'task-0', requestId: 1 } }))
    expect(await screen.findByRole('button', { name: 'Explain this note' })).toBeVisible()
    expect(api.getVibeTree).not.toHaveBeenCalled()
    expect(agent.exploreBranch).not.toHaveBeenCalled()
  })

  it('does not open the parent card when the diagram is clicked', async () => {
    const graphic = {
      title: 'Timeline',
      alt: 'Steps',
      svg: '<svg viewBox="0 0 100 40"><rect width="80" height="40"/></svg>',
    }
    api.getVibeNoteTree.mockResolvedValue({
      task_id: 'task-1',
      version: 1,
      nodes: [{ ...node('select01', null, 'Cache', 'First'), diagram: graphic }],
    })
    render(workspace({ activeNodeId: 'note.select01' }))
    const drawing = await screen.findByRole('img', { name: 'Steps' })
    fireEvent.click(drawing)
    expect(screen.queryByRole('dialog', { name: 'Cache' })).toBeNull()
    expect(screen.getByRole('dialog', { name: 'Timeline' })).toBeVisible()
  })

  it('never starts a new answer when the root is in Trash', async () => {
    api.getVibeTree.mockResolvedValue({ point_id: 'p1', version: 3, root_trashed: true, nodes: [] })
    render(panel({ deepLearn: { pointId: 'p1', term: 'TLB', requestId: 4 } }))
    expect(await screen.findByText('Restore this branch from Trash to continue.')).toBeVisible()
    expect(agent.exploreBranch).not.toHaveBeenCalled()
  })

  it('keeps the same retelling through the map and expanded card without resubmitting', async () => {
    api.getVibeNoteTree.mockResolvedValue({
      task_id: 'task-1',
      version: 2,
      nodes: [node('select01', null, 'Cache', 'Stored result')],
    })
    render(workspace({ activeNodeId: 'note.select01' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Retell' }))
    const answer = screen.getByRole('textbox', { name: 'Your retelling' })
    fireEvent.change(answer, { target: { value: 'My draft' } })
    fireEvent.click(screen.getByRole('button', { name: 'Branch map' }))
    fireEvent.click(screen.getByRole('button', { name: 'Back to branches' }))
    expect(screen.getByRole('textbox', { name: 'Your retelling' })).toHaveValue('My draft')
    fireEvent.click(screen.getByRole('button', { name: 'Expand branch' }))
    const full = screen.getByRole('dialog', { name: 'Cache' })
    expect(within(full).getByRole('textbox', { name: 'Your retelling' })).toHaveValue('My draft')
    expect(screen.getAllByLabelText('Your retelling')).toHaveLength(1)
    fireEvent.click(within(full).getByRole('button', { name: 'Back to branches' }))
    expect(screen.getByRole('textbox', { name: 'Your retelling' })).toHaveValue('My draft')
  })

  it('does not take the learner back to the tree when a delayed save finishes after switching to Explain', async () => {
    let finish: () => void = () => undefined
    api.putVibeNoteTree.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ version: 1 })
        }),
    )
    agent.exploreBranch.mockResolvedValueOnce(answer('One reply.'))
    const select = vi.fn()
    render(workspace({ onSelectNode: select }))
    fireEvent.click(screen.getByRole('tab', { name: 'Deep dive' }))
    const input = await screen.findByRole('textbox', { name: 'Ask about this note' })
    fireEvent.change(input, { target: { value: 'What is cached?' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await screen.findByText('One reply.')
    fireEvent.click(screen.getByRole('tab', { name: 'Explain' }))
    select.mockClear()
    await act(async () => finish())
    expect(select).not.toHaveBeenCalled()
  })

  it('asks directly from the explanation, retries only a failed follow-up and keeps previous answers', async () => {
    api.getVibeExplanation.mockResolvedValue(stored())
    agent.exploreBranch
      .mockResolvedValueOnce(answer('The original.'))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(answer('Now available.'))
    render(workspace())
    const input = await screen.findByRole('textbox', { name: 'Ask about this note' })
    fireEvent.change(input, { target: { value: 'How is memory organized?' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send question' }))
    await screen.findByText('The original.')
    const follow = screen.getByRole('textbox', { name: 'Follow up' })
    expect(follow.closest('[data-composer]')?.querySelector('[data-composer-slot="model"]')).toBeNull()
    fireEvent.change(follow, { target: { value: 'Can you give an example?' } })
    fireEvent.keyDown(follow, { key: 'Enter' })
    await screen.findByText('offline')
    expect(api.putVibeNoteTree).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await screen.findByText('Now available.')
    expect(screen.getByText('The original.')).toBeVisible()
    expect(api.putVibeNoteTree).toHaveBeenCalledTimes(2)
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
    function Harness(): JSX.Element {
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
            items: [{
              id: 'vibe_study',
              labelKey: 'Vibe Study',
              order: 3,
              defaultable: true,
              modelSource: 'chat',
            }],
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

    expect(saveDefault).toHaveBeenCalledWith('vibe_study', 'p1', 'vibe-other', '')
  })

  it('shows and switches the model while a knowledge point tree is loading', async () => {
    let finish: (value: VibeTree) => void = () => undefined
    api.getVibeTree.mockReturnValue(new Promise<VibeTree>((resolve) => (finish = resolve)))
    function Harness(): JSX.Element {
      const [selection, setSelection] = useState(selectionOf('vibe-default', 'p1'))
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
    await act(async () =>
      finish({ point_id: 'p1', version: 0, nodes: [node('root', null, 'QA-TLB', 'Stored concept.')] }),
    )
  })

  it('shows the model button on a knowledge point tab without a selected model', async () => {
    api.getVibeTree.mockResolvedValue({
      point_id: 'p1',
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
    render(
      withNotifications(
        <VibeStudyPanel
          scope={scope}
          noteTitle="Memory"
          selection={selectionOf('', '')}
          unavailableReason={null}
          deepLearn={{ pointId: 'p1', term: 'QA-TLB', requestId: 1 }}
        />,
      ),
    )

    expect(await screen.findByText('Stored concept.')).toBeVisible()
    const selector = screen.getByRole('button', { name: /Select Model/ })
    expect(selector).toBeVisible()
    expect(selector.closest('[role="tabpanel"]')).not.toHaveAttribute('hidden')
  })

  it('shows a single model button in the open draft composer', async () => {
    api.getVibeExplanation.mockResolvedValue(stored())
    render(
      workspace({
        selection: selectionOf('vibe-default', 'p1'),
        studySelection: passage,
      }),
    )

    const draft = await screen.findByRole('textbox', { name: 'Ask about the selection' })
    const buttons = screen.getAllByRole('button', { name: /Vibe Default/ })
    expect(buttons).toHaveLength(1)
    expect(buttons[0]).toBeVisible()
    expect(draft.closest('[data-composer]')?.querySelector('[data-composer-slot="model"]')).toContainElement(buttons[0])
  })

  it('tags the Chinese paragraph of a branch map follow-up question', async () => {
    const text = '请解释这个标题里的骨字。\n人体の骨格構造と関節運動について'
    api.getVibeNoteTree.mockResolvedValue({
      task_id: 'task-1',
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
    render(workspace())
    fireEvent.click(screen.getByRole('tab', { name: 'Deep dive' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Branch map' }))
    const map = screen.getByRole('navigation', { name: 'Branches' })
    const chinese = within(map).getByText('请解释这个标题里的骨字。')
    expect(chinese.parentElement).toHaveAttribute('lang', 'ja')
    expect(chinese).toHaveAttribute('lang', 'zh-CN')
    expect(chinese.parentElement?.textContent).toBe(text)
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
    agent.explainNote.mockImplementation(() => new Promise(() => {}))
    const user = userEvent.setup()
    const { workbench } = createWorkbench()
    render(workbench('task-1'))

    await user.click(await screen.findByRole('button', { name: /Shared Model · Endpoint One/ }))
    await user.click(
      within(screen.getByRole('group', { name: 'Endpoint Two' })).getByRole('option', { name: 'Shared Model' }),
    )
    await user.click(screen.getByRole('button', { name: 'Thinking: Default' }))
    await user.click(screen.getByRole('menuitemradio', { name: 'High' }))

    await user.click(await screen.findByRole('button', { name: 'Explain this note' }))

    await waitFor(() =>
      expect(agent.explainNote).toHaveBeenCalledWith(
        expect.objectContaining({
          model: 'shared',
          provider: 'ep2',
          driver: 'openai_responses',
          thinking: 'high',
        }),
        expect.anything(),
        expect.anything(),
      ),
    )
  })

  it('explains why an external Agent model cannot run and does not start a run', async () => {
    modelDefaultsState.current = {
      defaults: {
        vibe_study: {
          endpoint_id: 'agent:claude',
          model: 'claude-opus-5-6',
          thinking: '',
          source: 'saved',
          invalidated: null,
        },
      },
      saveDefault: vi.fn(),
    }
    catalogState.current = {
      sources: [
        {
          source: 'agent:claude',
          provider_id: 'claude',
          endpoint_id: '',
          label: 'Claude Code',
          kind: 'agent',
          driver: '',
          is_default: false,
          usable: false,
          code: 'provider_unavailable',
          reason: "Agent Provider 'Claude Code' is unavailable.",
          models: [
            {
              id: 'claude-opus-5-6',
              label: 'Opus',
              thinking_options: [],
              blocked: {},
            },
          ],
        },
      ],
      status: 'ready',
      error: null,
      refresh: vi.fn(),
    }
    const { workbench } = createWorkbench()
    render(workbench('task-1'))

    expect(
      (await screen.findAllByText(/Agent Provider 'Claude Code' is unavailable/)).length,
    ).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: 'Explain this note' })).toBeDisabled()
    expect(agent.explainNote).not.toHaveBeenCalled()
  })
})
