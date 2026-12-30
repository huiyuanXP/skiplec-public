import { setTestLanguage, testChineseErrors } from '@/test/localeI18n'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { apiService } from '../../services/api'
import type { AdminDailyOverviewResponse, AdminWorkflowItem } from '../../services/api/adminApi'
import { AdminDashboard } from './AdminDashboard'

// Most cases feed the dashboard a fixed overview; the ordering and selection cases run the real hook.
const overviewHook = vi.hoisted(() => ({ real: false }))

const mockOverviewError = vi.fn()
const mockDirectoryError = vi.fn()
const mockOverviewState = vi.fn<() => Record<string, unknown>>()
const mockNavigate = vi.fn()
const mockSelectWorkflow = vi.fn()
const mockRefreshOverview = vi.fn()
const mockSelectAdminUser = vi.fn()
const mockClearAdminUser = vi.fn()
const mockSetTransactionPage = vi.fn()
const mockAdjustBalance = vi.fn()
const mockRefreshUsers = vi.fn()
const mockSetUserPage = vi.fn()
const mockApplyDateRange = vi.fn()

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom')
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  }
})

vi.mock('react-i18next', async () => (await import('@/test/localeI18n')).keyLabelMock)

vi.mock('./useAdminNotes', async () => {
  const actual = await vi.importActual<typeof import('./useAdminNotes')>('./useAdminNotes')
  const fixtureOverview = () => ({
    overview: {
      start_datetime: '2026-04-02T00:00',
      end_datetime: '2026-04-02T23:59',
      utc_offset_minutes: -240,
    },
    summary: {
      total_workflows: 3,
      successful_workflows: 1,
      failed_workflows: 1,
      in_progress_workflows: 1,
      cancelled_workflows: 0,
      workflow_success_rate: 33.33,
      total_db_tasks: 6,
      total_token_spend: 5.45,
    },
    workflows: [
      {
        username: 'caroluser',
        short_id: '26-04-02-09-00-bb0002',
        title: 'Organic Chemistry',
        status: 'failed',
        created_at: '2026-04-02T13:00:00',
        updated_at: '2026-04-02T13:02:00',
        note_files: [],
        has_markdown_note: false,
        all_tasks_completed: false,
        total_token_spend: 0,
        total_tokens: 0,
        tasks: [
          {
            task_id: 'task-note-2',
            task_type: 'note_generation',
            status: 'failed',
            model: 'note-model-a',
            original_filename: 'chem.pdf',
            display_name: null,
            error_message: 'Failed to fetch',
            created_at: '2026-04-02T13:00:00',
            updated_at: '2026-04-02T13:02:00',
            token_usage: {
              matched: false,
              transaction_type: null,
              cost: 0,
              prompt_tokens: 0,
              completion_tokens: 0,
              total_tokens: 0,
              model: null,
              created_at: null,
            },
          },
        ],
      },
      {
        username: 'bobadmin',
        short_id: '26-04-02-13-00-cc0003',
        title: 'Linear Algebra Week 2',
        status: 'in_progress',
        created_at: '2026-04-02T17:00:00',
        updated_at: '2026-04-02T17:01:00',
        note_files: [],
        has_markdown_note: false,
        all_tasks_completed: false,
        total_token_spend: 0,
        total_tokens: 0,
        tasks: [
          {
            task_id: 'task-slides-3',
            task_type: 'slides',
            status: 'processing',
            model: 'slides-model-c',
            original_filename: 'week3.pdf',
            display_name: null,
            error_message: null,
            created_at: '2026-04-02T17:00:00',
            updated_at: '2026-04-02T17:01:00',
            token_usage: {
              matched: false,
              transaction_type: null,
              cost: 0,
              prompt_tokens: 0,
              completion_tokens: 0,
              total_tokens: 0,
              model: null,
              created_at: null,
            },
          },
        ],
      },
      {
        username: 'aliceadmin',
        short_id: '26-04-02-11-00-aa0001',
        title: 'Calculus Week 1',
        status: 'completed',
        created_at: '2026-04-02T14:00:00',
        updated_at: '2026-04-02T14:15:00',
        note_files: ['Calculus-Week-1.md'],
        has_markdown_note: true,
        all_tasks_completed: true,
        total_token_spend: 4.5,
        total_tokens: 400,
        tasks: [
          {
            task_id: 'task-slides-1',
            task_type: 'slides',
            status: 'completed',
            model: 'slides-model-a',
            original_filename: 'week1.pdf',
            display_name: null,
            error_message: null,
            created_at: '2026-04-02T14:00:00',
            updated_at: '2026-04-02T14:05:00',
            token_usage: {
              matched: true,
              transaction_type: 'slides_parse',
              cost: 1.25,
              prompt_tokens: 120,
              completion_tokens: 0,
              total_tokens: 120,
              model: 'slides-model-a',
              created_at: '2026-04-02T14:05:30',
            },
          },
        ],
      },
    ],
    activeUsers: [
      {
        username: 'aliceadmin',
        workflow_count: 2,
        successful_workflows: 1,
        failed_workflows: 1,
        in_progress_workflows: 0,
        cancelled_workflows: 0,
        total_token_spend: 5.45,
      },
    ],
    statusBreakdown: [
      { status: 'completed', count: 1 },
      { status: 'failed', count: 1 },
      { status: 'in_progress', count: 1 },
    ],
    tokenBreakdown: [
      { task_type: 'note_generation', total_cost: 2.5, total_tokens: 200, task_count: 1 },
      { task_type: 'slides', total_cost: 2.2, total_tokens: 215, task_count: 2 },
    ],
    modelBreakdown: [
      { model: 'note-model-a', total_cost: 2.5, total_tokens: 200, task_count: 1 },
      { model: 'slides-model-a', total_cost: 1.25, total_tokens: 120, task_count: 1 },
    ],
    loading: false,
    error: mockOverviewError(),
    selectedWorkflow: {
      username: 'aliceadmin',
      short_id: '26-04-02-11-00-aa0001',
      title: 'Calculus Week 1',
      status: 'completed',
      created_at: '2026-04-02T14:00:00',
      updated_at: '2026-04-02T14:15:00',
      note_files: ['Calculus-Week-1.md'],
      has_markdown_note: true,
      all_tasks_completed: true,
      total_token_spend: 4.5,
      total_tokens: 400,
      tasks: [
        {
          task_id: 'task-slides-1',
          task_type: 'slides',
          status: 'completed',
          model: 'slides-model-a',
          original_filename: 'week1.pdf',
          display_name: null,
          error_message: null,
          created_at: '2026-04-02T14:00:00',
          updated_at: '2026-04-02T14:05:00',
          token_usage: {
            matched: true,
            transaction_type: 'slides_parse',
            cost: 1.25,
            prompt_tokens: 120,
            completion_tokens: 0,
            total_tokens: 120,
            model: 'slides-model-a',
            created_at: '2026-04-02T14:05:30',
          },
        },
      ],
    },
    noteContent: {
      content: '# Note',
      format: 'markdown',
    },
    loadingContent: false,
    materials: [
      {
        name: 'slides/week1.pdf',
        size: 1024,
        last_modified: '2026-04-02T14:00:00',
        url: '/api/admin/notes/aliceadmin/26-04-02-11-00-aa0001/file/slides/week1.pdf',
      },
    ],
    loadingMaterials: false,
    rangeParams: {
      start: '2026-04-02',
      end: '2026-04-02',
      utcOffset: -240,
    },
    applyDateRange: mockApplyDateRange,
    selectWorkflow: mockSelectWorkflow,
    refreshOverview: mockRefreshOverview,
    ...mockOverviewState(),
  })
  return { useAdminOverview: () => (overviewHook.real ? actual.useAdminOverview : fixtureOverview)() }
})

vi.mock('./useAdminUserDetail', () => ({
  useAdminUsers: () => ({
    users: [
      {
        username: 'aliceadmin',
        role: 'user',
        token_balance: 1200,
        task_count: 5,
        created_at: '2026-03-01T10:00:00',
        last_active: '2026-04-02T14:15:00',
      },
      {
        username: 'bobadmin',
        role: 'admin',
        token_balance: 5400,
        task_count: 11,
        created_at: '2026-01-05T09:30:00',
        last_active: '2026-04-02T17:01:00',
      },
    ],
    total: 2,
    page: 1,
    pageSize: 50,
    loading: false,
    error: mockDirectoryError(),
    setPage: mockSetUserPage,
    refreshUsers: mockRefreshUsers,
  }),
  useAdminUserDetail: () => ({
    selectedUser: {
      username: 'aliceadmin',
      role: 'user',
      token_balance: 1200,
      task_count: 5,
      created_at: '2026-03-01T10:00:00',
      last_active: '2026-04-02T14:15:00',
    },
    transactions: [
      {
        id: 1,
        amount: 500,
        transaction_type: 'admin_adjustment',
        description: '[rootadmin] top up',
        model: null,
        prompt_tokens: null,
        completion_tokens: null,
        created_at: '2026-04-02T14:20:00',
      },
    ],
    totalTransactions: 1,
    transactionPage: 1,
    loadingTransactions: false,
    adjusting: false,
    selectUser: mockSelectAdminUser,
    clearUser: mockClearAdminUser,
    setTransactionPage: mockSetTransactionPage,
    adjustBalance: mockAdjustBalance,
  }),
}))

vi.mock('./AdminNoteViewer', () => ({
  AdminNoteViewer: ({ username, taskId }: { username: string; taskId: string }) => (
    <div data-testid="admin-note-viewer">
      {username}:{taskId}
    </div>
  ),
}))

vi.mock('./AdminMaterials', () => ({
  AdminMaterials: () => <div data-testid="admin-materials">materials</div>,
}))

vi.mock('./MaterialPreview', () => ({
  MaterialPreview: () => <div data-testid="material-preview">preview</div>,
}))

vi.mock('./AdminUserDetail', () => ({
  AdminUserDetail: ({ user }: { user: { username: string } }) => (
    <div data-testid="admin-user-detail">user:{user.username}</div>
  ),
}))

const searchBox = () => screen.getByRole('textbox', { name: 'Search by user, short ID, title, or note file' })
const taskTitles = () =>
  screen
    .getAllByRole('button', { name: /^(Calculus Week 1|Linear Algebra Week 2|Organic Chemistry)$/ })
    .map((button) => button.textContent)

describe('AdminDashboard', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockOverviewState.mockReturnValue({})
    overviewHook.real = false
    // jsdom has no scrollIntoView.
    Element.prototype.scrollIntoView = vi.fn()
  })

  testChineseErrors('shows overview and user directory errors', (message, expected) => {
    mockOverviewError.mockReturnValueOnce(message)
    mockDirectoryError.mockReturnValueOnce(message)
    render(<AdminDashboard />)
    expect(screen.getAllByText(expected)).toHaveLength(2)
  })

  it('renders the summary, active users, and selected workflow detail', () => {
    render(<AdminDashboard />)

    expect(screen.getByRole('heading', { level: 1, name: 'Note generation' })).toBeInTheDocument()
    expect(screen.getByText('33.33%')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Users' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Active users' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Calculus Week 1' })).toBeInTheDocument()
    expect(screen.getByTestId('admin-note-viewer')).toHaveTextContent('aliceadmin:26-04-02-11-00-aa0001')
    expect(screen.getByTestId('admin-user-detail')).toHaveTextContent('user:aliceadmin')
    expect(screen.getByRole('button', { name: 'Query' })).toBeDisabled()
  })

  it('filters workflows and forwards row selection', () => {
    render(<AdminDashboard />)

    fireEvent.change(searchBox(), { target: { value: 'bobadmin' } })

    expect(taskTitles()).toEqual(['Linear Algebra Week 2'])

    fireEvent.click(screen.getByText('Linear Algebra Week 2'))
    expect(mockSelectWorkflow).toHaveBeenCalledTimes(1)
    expect(mockSelectWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        username: 'bobadmin',
        short_id: '26-04-02-13-00-cc0003',
      }),
    )
  })

  it('states why a task failed', () => {
    setTestLanguage('zh')
    render(<AdminDashboard />)

    expect(screen.getByText('网络请求失败。请检查网络连接后重试。')).toBeInTheDocument()
  })

  it('narrows to failed tasks and restores the list by clearing the filters', () => {
    render(<AdminDashboard />)

    fireEvent.click(screen.getByRole('button', { name: /^Failed/ }))
    expect(taskTitles()).toEqual(['Organic Chemistry'])

    fireEvent.change(searchBox(), { target: { value: 'nothing' } })
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))

    expect(taskTitles()).toHaveLength(3)
    expect(searchBox()).toHaveValue('')
    expect(screen.getByRole('button', { name: /^All/ })).toHaveAttribute('aria-pressed', 'true')
  })

  it('selects a task from the keyboard', async () => {
    const user = userEvent.setup()
    render(<AdminDashboard />)

    searchBox().focus()
    await user.tab()
    expect(screen.getByRole('button', { name: 'Organic Chemistry' })).toHaveFocus()
    await user.keyboard('{Enter}')

    expect(mockSelectWorkflow).toHaveBeenCalledTimes(1)
    expect(mockSelectWorkflow).toHaveBeenCalledWith(expect.objectContaining({ short_id: '26-04-02-09-00-bb0002' }))
  })

  it('forwards user directory selection', () => {
    render(<AdminDashboard />)

    // The directory is the table with the balance column.
    const directory = screen.getByRole('columnheader', { name: 'Balance' }).closest('table') as HTMLTableElement
    fireEvent.click(within(directory).getByRole('button', { name: 'bobadmin' }))

    expect(mockSelectAdminUser).toHaveBeenCalledWith(expect.objectContaining({ username: 'bobadmin' }))
  })

  const noWorkflowSummary = {
    total_workflows: 0,
    successful_workflows: 0,
    failed_workflows: 0,
    in_progress_workflows: 0,
    cancelled_workflows: 0,
    workflow_success_rate: 0,
    total_db_tasks: 0,
    total_token_spend: 0,
  }

  it('shows an empty state and keeps the user directory when nothing was generated', () => {
    mockOverviewState.mockReturnValue({
      summary: noWorkflowSummary,
      workflows: [],
      selectedWorkflow: null,
      activeUsers: [],
      tokenBreakdown: [],
      modelBreakdown: [],
    })
    render(<AdminDashboard />)

    expect(screen.getByRole('heading', { name: 'No notes generated in this period' })).toBeInTheDocument()
    expect(screen.queryByText('33.33%')).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'By stage' })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Users' })).toBeInTheDocument()
  })

  it('shows charges that fall in a period with no new tasks', () => {
    mockOverviewState.mockReturnValue({
      summary: { ...noWorkflowSummary, total_token_spend: 5.45 },
      workflows: [],
      selectedWorkflow: null,
      activeUsers: [],
    })
    render(<AdminDashboard />)

    expect(screen.getByText('5.45')).toBeInTheDocument()
    expect(screen.getByText('Task records')).toBeInTheDocument()
    expect(screen.queryByText('Success rate')).not.toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Status' })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'By stage' })).toBeInTheDocument()
    expect(screen.getByText('Slides')).toBeInTheDocument()
    expect(screen.getByText('note-model-a')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'No notes generated in this period' })).toBeInTheDocument()
  })

  it('holds the next query until the running one finishes', () => {
    mockOverviewState.mockReturnValue({ loading: true })
    render(<AdminDashboard />)

    fireEvent.change(screen.getByLabelText('Start time'), { target: { value: '2026-04-01T00:00' } })

    expect(screen.getByRole('button', { name: 'Query' })).toBeDisabled()
  })

  it('keeps the loaded content on screen while refreshing', () => {
    mockOverviewState.mockReturnValue({ loading: true })
    render(<AdminDashboard />)

    expect(screen.getByText('33.33%')).toBeInTheDocument()
    expect(taskTitles()).toHaveLength(3)
    expect(screen.queryByText('Loading data…')).not.toBeInTheDocument()
  })

  it('shows only the title row until the first load finishes', () => {
    mockOverviewState.mockReturnValue({ loading: true, overview: null, summary: null, workflows: [] })
    render(<AdminDashboard />)

    expect(screen.getByText('Loading data…')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Query' })).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Users' })).not.toBeInTheDocument()
  })
})

const workflow = (title: string, status: string, updatedAt: string): AdminWorkflowItem => ({
  username: 'aliceadmin',
  short_id: title,
  title,
  status,
  created_at: updatedAt,
  updated_at: updatedAt,
  note_files: [],
  has_markdown_note: false,
  all_tasks_completed: status === 'completed',
  total_token_spend: 0,
  total_tokens: 0,
  tasks: [],
})

const overviewResponse = (): AdminDailyOverviewResponse => ({
  start_datetime: '2026-04-02T00:00',
  end_datetime: '2026-04-02T23:59',
  utc_offset_minutes: 0,
  summary: {
    total_workflows: 4,
    successful_workflows: 1,
    failed_workflows: 2,
    in_progress_workflows: 1,
    cancelled_workflows: 0,
    workflow_success_rate: 25,
    total_db_tasks: 0,
    total_token_spend: 0,
  },
  workflows: [
    workflow('Done', 'completed', '2026-04-02T15:00:00'),
    workflow('Older failure', 'failed', '2026-04-02T12:00:00'),
    workflow('Running', 'in_progress', '2026-04-02T14:00:00'),
    workflow('Newer failure', 'failed', '2026-04-02T13:00:00'),
  ],
  active_users: [],
  status_breakdown: [],
  token_breakdown: [],
  model_breakdown: [],
})

const detailTitle = (name: string) => screen.findByRole('heading', { level: 2, name })
const pickTask = (name: string) => userEvent.click(screen.getByRole('button', { name }))
const directoryUser = (name: string) => {
  const directory = screen.getByRole('columnheader', { name: 'Balance' }).closest('table') as HTMLTableElement
  return within(directory).getByRole('button', { name })
}
const atWideWindow = () =>
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(min-width: 1280px)', media: query }))

describe('AdminDashboard task order, selection and narrow windows', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    overviewHook.real = true
    Element.prototype.scrollIntoView = vi.fn()
    vi.spyOn(apiService, 'getAdminDailyOverview').mockImplementation(async () => overviewResponse())
    vi.spyOn(apiService, 'getAdminNoteContent').mockResolvedValue({ content: '# Note', format: 'markdown' })
    vi.spyOn(apiService, 'getAdminMaterials').mockResolvedValue({ materials: [] })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('lists failed then running tasks, newest first, and opens the first one without moving the page', async () => {
    render(<AdminDashboard />)

    expect(await detailTitle('Newer failure')).toBeInTheDocument()
    const rows = screen.getAllByRole('button', { name: /^(Done|Older failure|Running|Newer failure)$/ })
    expect(rows.map((row) => row.textContent)).toEqual(['Newer failure', 'Older failure', 'Running', 'Done'])
    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled()
  })

  it("keeps the admin's choice across a refresh", async () => {
    render(<AdminDashboard />)
    await detailTitle('Newer failure')

    await pickTask('Done')
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }))

    await waitFor(() => expect(apiService.getAdminDailyOverview).toHaveBeenCalledTimes(2))
    expect(await detailTitle('Done')).toBeInTheDocument()
  })

  it('brings the detail into view on each pick in a narrow window, the open one included', async () => {
    render(<AdminDashboard />)
    await detailTitle('Newer failure')

    await pickTask('Newer failure')
    await pickTask('Done')

    expect(Element.prototype.scrollIntoView).toHaveBeenCalledTimes(2)
    expect(Element.prototype.scrollIntoView).toHaveBeenLastCalledWith({ block: 'start' })
  })

  it('brings the user detail into view after a pick in a narrow window', async () => {
    render(<AdminDashboard />)
    await detailTitle('Newer failure')

    await userEvent.click(directoryUser('bobadmin'))

    expect(Element.prototype.scrollIntoView).toHaveBeenCalledTimes(1)
    expect(vi.mocked(Element.prototype.scrollIntoView).mock.instances[0]).toContainElement(
      screen.getByTestId('admin-user-detail'),
    )
  })

  it('leaves the page in place when the detail sits beside the list', async () => {
    atWideWindow()
    render(<AdminDashboard />)
    await detailTitle('Newer failure')

    await pickTask('Done')
    await userEvent.click(directoryUser('bobadmin'))

    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled()
  })
})
