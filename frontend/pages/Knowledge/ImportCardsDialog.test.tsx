import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ImportPlan, ImportResult } from '../../services/api'
import { ImportCardsDialog } from './ImportCardsDialog'
import { setTestLanguage, testChineseErrors } from '@/test/localeI18n'

vi.mock('react-i18next', async () => (await import('@/test/localeI18n')).keyLabelMock)

const { api } = vi.hoisted(() => ({
  api: {
    listCourses: vi.fn(),
    importKnowledgeCards: vi.fn(),
  },
}))

vi.mock('../../services/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/api')>()),
  apiService: api,
}))
vi.mock('../../lib/errors', () => ({
  captureError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}))

import { ApiError } from '../../services/api'

const plan = (overrides: Partial<ImportPlan> = {}): ImportPlan => ({
  plan_version: 'preview-1',
  course_id: 'c1',
  total_rows: 4,
  new_rows: 2,
  update_rows: 0,
  restore_rows: 0,
  kept_rows: 0,
  trashed_rows: 0,
  duplicate_rows: 1,
  error_rows: 1,
  rows: [
    { line: 2, term: 'TLB', definition: 'Translation cache', tags: 'memory', status: 'new' },
    { line: 3, term: 'Page table', definition: 'Maps pages', tags: '', status: 'new' },
    { line: 4, term: 'TLB', definition: 'Translation cache', tags: 'memory', status: 'duplicate' },
  ],
  errors: [{ line: 5, message: 'Definition is empty' }],
  ...overrides,
})

const result = (overrides: Partial<ImportResult> = {}): ImportResult => ({
  plan: plan(),
  created: 2,
  updated: 0,
  imported: 2,
  ...overrides,
})

const statusRows: ImportPlan['rows'] = (['new', 'kept', 'trashed', 'update', 'restore', 'duplicate'] as const).map(
  (status, index) => ({ line: index + 2, term: `Term ${index}`, definition: 'Definition', tags: '', status }),
)

const sentImports = () => api.importKnowledgeCards.mock.calls.map(([input]) => input)

function renderDialog() {
  const onClose = vi.fn()
  const onImported = vi.fn()
  render(<ImportCardsDialog onClose={onClose} onImported={onImported} />)
  return { onClose, onImported }
}

async function chooseFile(label = 'Card file') {
  const file = new File(['term,definition\nTLB,Translation cache\n'], 'cards.csv', { type: 'text/csv' })
  await userEvent.upload(screen.getByLabelText(label), file)
  return file
}

describe('ImportCardsDialog', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    api.listCourses.mockResolvedValue([
      { id: 'c1', name: 'Operating systems' },
      { id: 'c2', name: 'Networks' },
    ])
    api.importKnowledgeCards.mockResolvedValue({ plan: plan(), created: 0, updated: 0, imported: 0 })
  })

  testChineseErrors('loading courses for card import', async (message, expected) => {
    api.listCourses.mockRejectedValueOnce(new Error(message))
    renderDialog()
    expect(await screen.findByRole('alert')).toHaveTextContent(expected)
  })

  testChineseErrors('showing preview errors with their row number', async (message, expected) => {
    api.importKnowledgeCards.mockResolvedValueOnce(result({ plan: plan({ errors: [{ line: 5, message }] }) }))
    renderDialog()
    await screen.findByRole('option', { name: 'Operating systems' })
    await chooseFile('卡片文件')
    await userEvent.click(screen.getByRole('button', { name: '预览' }))
    expect(await screen.findByText('第 5 行：' + expected)).toBeInTheDocument()
  })

  it('fits the file chooser in one shrinkable column on narrow screens', async () => {
    renderDialog()
    await screen.findByRole('option', { name: 'Operating systems' })
    const fields = screen.getByLabelText('Card file').closest('.grid')
    expect(fields).toHaveClass('grid-cols-1', 'sm:grid-cols-2')
    expect(fields).toContainElement(screen.getByLabelText('Course'))
  })

  it('previews a file with row statuses and errors, then commits the same file', async () => {
    const { onClose, onImported } = renderDialog()
    expect(await screen.findByRole('option', { name: 'Operating systems' })).toBeInTheDocument()
    await userEvent.selectOptions(screen.getByLabelText('Course'), 'c1')
    const file = await chooseFile()
    expect(screen.getByRole('button', { name: 'Keep existing content' })).toHaveAttribute('aria-pressed', 'true')

    await userEvent.click(screen.getByRole('button', { name: 'Preview' }))

    const sent = { courseId: 'c1', file, onExisting: 'keep', importId: expect.any(String) }
    expect(api.importKnowledgeCards).toHaveBeenCalledWith({ ...sent, commit: false })
    const preview = await screen.findByRole('table', { name: 'Import preview rows' })
    expect(within(preview).getAllByText('TLB')).toHaveLength(2)
    expect(within(preview).getByText('Identical, skipped')).toBeInTheDocument()
    expect(within(preview).queryByRole('columnheader', { name: 'Course' })).not.toBeInTheDocument()
    expect(screen.getByText('Total rows: 4')).toBeInTheDocument()
    expect(screen.getByText('New: 2')).toBeInTheDocument()
    expect(screen.getByText('Identical: 1')).toBeInTheDocument()
    expect(screen.getByText('With errors: 1')).toBeInTheDocument()
    expect(screen.queryByText(/^(Updated|Restored|Kept|In Trash):/)).not.toBeInTheDocument()
    expect(screen.getByText('Line 5: Definition is empty')).toBeInTheDocument()

    api.importKnowledgeCards.mockResolvedValueOnce(result())
    await userEvent.click(screen.getByRole('button', { name: 'Import 2 cards' }))

    expect(api.importKnowledgeCards).toHaveBeenLastCalledWith({ ...sent, commit: true, planVersion: 'preview-1' })
    expect(sentImports()[1].importId).toBe(sentImports()[0].importId)
    const done = await screen.findByRole('status')
    expect(within(done).getByText('Imported 2 cards: 2 created, 0 updated.')).toBeInTheDocument()
    expect(within(done).getByText('Identical rows skipped: 1. Rows with errors: 1.')).toBeInTheDocument()
    expect(onImported).toHaveBeenCalledTimes(1)

    await userEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('says in Chinese what happens to each row and which rows were skipped', async () => {
    setTestLanguage('zh')
    const counted = plan({
      total_rows: 7,
      new_rows: 1,
      update_rows: 1,
      restore_rows: 1,
      kept_rows: 1,
      trashed_rows: 1,
      duplicate_rows: 1,
      error_rows: 1,
      rows: statusRows,
    })
    api.importKnowledgeCards.mockResolvedValueOnce(result({ plan: counted }))
    renderDialog()
    await screen.findByRole('option', { name: 'Operating systems' })
    expect(screen.getByRole('group', { name: '遇到已有的知识点' })).toBeInTheDocument()
    await chooseFile('卡片文件')
    await userEvent.click(screen.getByRole('button', { name: '预览' }))

    const preview = await screen.findByRole('table', { name: '导入预览行' })
    const labels = within(preview).getAllByRole('row').slice(1).map((row) => row.lastElementChild?.textContent)
    expect(labels).toEqual(['新建', '已有，保留原内容', '在废纸篓里，跳过', '更新已有内容', '从废纸篓恢复并更新', '内容相同，跳过'])
    for (const count of ['共 7 行', '新建：1', '更新：1', '恢复：1', '保留原内容：1', '废纸篓：1', '内容相同：1', '错误：1']) {
      expect(screen.getByText(count)).toBeInTheDocument()
    }

    api.importKnowledgeCards.mockResolvedValueOnce(result({ plan: counted, created: 1, updated: 2, imported: 3 }))
    await userEvent.click(screen.getByRole('button', { name: '导入 3 张卡片' }))

    const done = await screen.findByRole('status')
    expect(within(done).getByText('已导入 3 张：新建 1，更新 2。')).toBeInTheDocument()
    expect(within(done).getByText('跳过已有：1 行。 跳过废纸篓里的：1 行。 跳过内容相同：1 行。 有错误的行：1 行。')).toBeInTheDocument()
  })

  it('previews again in the chosen mode once a preview is shown', async () => {
    renderDialog()
    await screen.findByRole('option', { name: 'Operating systems' })
    const file = await chooseFile()
    const update = screen.getByRole('button', { name: 'Update from file' })
    const keep = screen.getByRole('button', { name: 'Keep existing content' })

    await userEvent.click(update)
    expect(update).toHaveAttribute('aria-pressed', 'true')
    expect(api.importKnowledgeCards).not.toHaveBeenCalled()

    api.importKnowledgeCards.mockResolvedValueOnce(
      result({ plan: plan({ new_rows: 0, update_rows: 1, restore_rows: 1 }) }),
    )
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }))
    expect(api.importKnowledgeCards).toHaveBeenLastCalledWith(
      expect.objectContaining({ file, commit: false, onExisting: 'update' }),
    )
    expect(await screen.findByRole('button', { name: 'Import 2 cards' })).toBeEnabled()

    api.importKnowledgeCards.mockResolvedValueOnce(result({ plan: plan({ new_rows: 1 }) }))
    await userEvent.click(keep)
    expect(api.importKnowledgeCards).toHaveBeenLastCalledWith(
      expect.objectContaining({ file, commit: false, onExisting: 'keep' }),
    )
    expect(await screen.findByRole('button', { name: 'Import 1 cards' })).toBeEnabled()
    expect(sentImports()[1].importId).not.toBe(sentImports()[0].importId)
  })

  it('refreshes a changed plan and waits for confirmation of the new rows', async () => {
    setTestLanguage('zh')
    const { onImported } = renderDialog()
    await screen.findByRole('option', { name: 'Operating systems' })
    await userEvent.selectOptions(screen.getByLabelText('课程'), 'c1')
    const file = await chooseFile('卡片文件')
    await userEvent.click(screen.getByRole('button', { name: '用文件内容更新' }))
    await userEvent.click(screen.getByRole('button', { name: '预览' }))
    const detail = { code: 'import_plan_changed', message: 'Plan changed' }
    const refreshed = plan({
      plan_version: 'preview-2', new_rows: 1, update_rows: 1,
      rows: plan().rows.map((row) => row.line === 3 ? { ...row, status: 'update' } : row),
    })
    api.importKnowledgeCards
      .mockRejectedValueOnce(new ApiError(detail.message, 409, 'Conflict', detail))
      .mockResolvedValueOnce(result({ plan: refreshed, created: 0, imported: 0 }))
    await userEvent.click(screen.getByRole('button', { name: '导入 2 张卡片' }))

    const notice = await screen.findByText('预览后你的知识点有变化。请核对下方的最新预览，再确认导入。')
    expect(notice).toBeVisible()
    expect(notice).toHaveFocus()
    expect(screen.getByText('更新已有内容')).toBeVisible()
    expect(sentImports().map(({ commit }) => commit)).toEqual([false, true, false])
    expect(sentImports()[2]).toMatchObject({ courseId: 'c1', file, onExisting: 'update' })
    expect(onImported).not.toHaveBeenCalled()

    api.importKnowledgeCards.mockResolvedValueOnce(result({ plan: refreshed, created: 1, updated: 1 }))
    await userEvent.click(screen.getByRole('button', { name: '导入 2 张卡片' }))
    expect(sentImports()[3]).toMatchObject({ ...sentImports()[2], commit: true, planVersion: 'preview-2' })
    expect(await screen.findByText('已导入 2 张：新建 1，更新 1。')).toBeVisible()
    expect(onImported).toHaveBeenCalledTimes(1)
  })

  it('disables confirmation until a failed automatic preview succeeds', async () => {
    renderDialog()
    await screen.findByRole('option', { name: 'Operating systems' })
    await chooseFile()
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }))
    const detail = { code: 'import_plan_changed', message: 'Plan changed' }
    api.importKnowledgeCards
      .mockRejectedValueOnce(new ApiError(detail.message, 409, 'Conflict', detail))
      .mockRejectedValueOnce(new Error('Backend unreachable'))
    await userEvent.click(screen.getByRole('button', { name: 'Import 2 cards' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Backend unreachable')
    expect(screen.getByRole('button', { name: 'Import 0 cards' })).toBeDisabled()
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }))
    expect(await screen.findByRole('button', { name: 'Import 2 cards' })).toBeEnabled()
  })

  it('asks for a fresh preview with a new id when the import id is already taken', async () => {
    renderDialog()
    await screen.findByRole('option', { name: 'Operating systems' })
    await chooseFile()
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }))
    const detail = { code: 'import_id_reused', message: 'Import ID reused' }
    api.importKnowledgeCards.mockRejectedValueOnce(new ApiError(detail.message, 409, 'Conflict', detail))
    await userEvent.click(screen.getByRole('button', { name: 'Import 2 cards' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('This import ID is already in use. Preview the file again.')
    expect(screen.getByRole('button', { name: 'Import 0 cards' })).toBeDisabled()
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }))
    expect(sentImports()[2].importId).not.toBe(sentImports()[1].importId)
  })

  it.each(['Backend unreachable', 'Request timed out'])('retries the same confirmation after %s', async (message) => {
    const { onImported } = renderDialog()
    await screen.findByRole('option', { name: 'Operating systems' })
    await chooseFile()
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }))
    await screen.findByRole('table', { name: 'Import preview rows' })

    api.importKnowledgeCards.mockRejectedValueOnce(new Error(message))
    await userEvent.click(screen.getByRole('button', { name: 'Import 2 cards' }))
    await screen.findByRole('alert')
    api.importKnowledgeCards.mockResolvedValueOnce(result())
    await userEvent.click(screen.getByRole('button', { name: 'Import 2 cards' }))
    expect(sentImports()[1].planVersion).toBe('preview-1')
    expect(sentImports()[2]).toEqual(sentImports()[1])
    expect(await screen.findByText('Imported 2 cards: 2 created, 0 updated.')).toBeVisible()
    expect(onImported).toHaveBeenCalledTimes(1)
  })

  it('confirms a new preview under a new id after a confirmation lost its response', async () => {
    const { onImported } = renderDialog()
    await screen.findByRole('option', { name: 'Operating systems' })
    await chooseFile()
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }))
    await screen.findByRole('table', { name: 'Import preview rows' })
    expect(sentImports()[0]).toMatchObject({ commit: false, onExisting: 'keep' })

    api.importKnowledgeCards.mockRejectedValueOnce(new Error('Request timed out'))
    await userEvent.click(screen.getByRole('button', { name: 'Import 2 cards' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Request timed out')
    expect(sentImports()[1]).toMatchObject({ commit: true, planVersion: 'preview-1' })

    const changed = plan({ plan_version: 'preview-2', new_rows: 0, update_rows: 1 })
    api.importKnowledgeCards.mockResolvedValueOnce(result({ plan: changed }))
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }))
    expect(await screen.findByRole('button', { name: 'Import 1 cards' })).toBeEnabled()
    expect(sentImports()[2]).toMatchObject({ commit: false, onExisting: 'keep' })

    api.importKnowledgeCards.mockResolvedValueOnce(result({ plan: changed, created: 0, updated: 1, imported: 1 }))
    await userEvent.click(screen.getByRole('button', { name: 'Import 1 cards' }))

    const previewId = sentImports()[2].importId
    expect(sentImports()[3]).toMatchObject({ commit: true, importId: previewId, planVersion: 'preview-2' })
    expect(previewId).not.toBe(sentImports()[0].importId)
    expect(previewId).not.toBe(sentImports()[1].importId)
    expect(await screen.findByText('Imported 1 cards: 0 created, 1 updated.')).toBeVisible()
    expect(onImported).toHaveBeenCalledTimes(1)
  })

  it('renews the import id for another file', async () => {
    renderDialog()
    await screen.findByRole('option', { name: 'Operating systems' })
    await chooseFile()
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }))
    await userEvent.upload(screen.getByLabelText('Card file'), new File(['MMU,Unit\n'], 'more.csv', { type: 'text/csv' }))
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }))
    expect(sentImports()[1].importId).not.toBe(sentImports()[0].importId)
  })

  it('uploads to the chosen course and clears a stale preview when the course changes', async () => {
    renderDialog()
    await screen.findByRole('option', { name: 'Networks' })
    await chooseFile()
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }))
    await screen.findByRole('table', { name: 'Import preview rows' })

    await userEvent.selectOptions(screen.getByLabelText('Course'), 'c2')

    expect(screen.queryByRole('table', { name: 'Import preview rows' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Import 0 cards' })).toBeDisabled()
    const file = screen.getByLabelText('Card file') as HTMLInputElement
    expect(file.files?.[0]?.name).toBe('cards.csv')
    api.importKnowledgeCards.mockResolvedValueOnce({ plan: plan({ course_id: 'c2' }), created: 0, updated: 0, imported: 0 })
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }))
    await waitFor(() =>
      expect(api.importKnowledgeCards).toHaveBeenLastCalledWith(
        expect.objectContaining({ courseId: 'c2', file: file.files?.[0], commit: false }),
      ),
    )
    expect(sentImports()[1].importId).not.toBe(sentImports()[0].importId)
  })

  it('shows server validation and commit errors without closing', async () => {
    renderDialog()
    await screen.findByRole('option', { name: 'Operating systems' })
    await chooseFile()
    api.importKnowledgeCards.mockRejectedValueOnce(new ApiError('Too many rows', 422, 'Unprocessable Entity'))
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many rows')

    api.importKnowledgeCards.mockResolvedValueOnce({ plan: plan(), created: 0, updated: 0, imported: 0 })
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }))
    await screen.findByRole('table', { name: 'Import preview rows' })
    api.importKnowledgeCards.mockRejectedValueOnce(new Error('Backend unreachable'))
    await userEvent.click(screen.getByRole('button', { name: 'Import 2 cards' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Backend unreachable')
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('previews and imports a file with courses when the user has no courses', async () => {
    api.listCourses.mockResolvedValue([])
    renderDialog()

    expect(await screen.findByRole('option', { name: 'Use the courses in the file' })).toBeInTheDocument()
    expect(screen.getByLabelText('Course')).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Preview' })).toBeDisabled()
    await chooseFile()
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }))
    await screen.findByRole('table', { name: 'Import preview rows' })
    expect(sentImports()[0]).not.toHaveProperty('courseId')

    api.importKnowledgeCards.mockResolvedValueOnce(result())
    await userEvent.click(screen.getByRole('button', { name: 'Import 2 cards' }))
    expect(await screen.findByText('Imported 2 cards: 2 created, 0 updated.')).toBeVisible()
    expect(sentImports()[1]).not.toHaveProperty('courseId')
  })

  it('uses the courses in the file by default and sends no course', async () => {
    renderDialog()
    await screen.findByRole('option', { name: 'Operating systems' })
    const select = screen.getByLabelText('Course') as HTMLSelectElement
    expect(select).toHaveValue('')
    expect(within(select).getByRole('option', { name: 'Use the courses in the file' })).toBeInTheDocument()
    await chooseFile()
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }))
    const preview = await screen.findByRole('table', { name: 'Import preview rows' })
    expect(preview).toBeInTheDocument()
    expect(sentImports()[0]).not.toHaveProperty('courseId')
    expect(sentImports()[0]).toMatchObject({ file: expect.any(File), commit: false, onExisting: 'keep' })
  })

  it('asks for a course beside the selector and continues after choosing one', async () => {
    setTestLanguage('zh')
    api.importKnowledgeCards.mockRejectedValueOnce(new ApiError('Choose a course for this file', 422, 'Unprocessable Entity'))
    renderDialog()
    await screen.findByRole('option', { name: 'Operating systems' })
    await chooseFile('卡片文件')
    await userEvent.click(screen.getByRole('button', { name: '预览' }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('请为这个文件选择课程')
    const select = screen.getByLabelText('课程')
    expect(select.parentElement?.parentElement).toContainElement(alert)
    expect(screen.getByRole('button', { name: '导入 0 张卡片' })).toBeDisabled()

    await userEvent.selectOptions(select, 'c2')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: '预览' }))
    await screen.findByRole('table', { name: '导入预览行' })
    expect(sentImports()[1]).toMatchObject({ courseId: 'c2', commit: false })
  })

  it('shows unknown courses in the summary and the course column from the plan', async () => {
    const withCourses = plan({
      unknown_courses: ['Physics', 'History', 'Math', 'Biology', 'Chemistry', 'Art'],
      rows: [
        {
          line: 2,
          term: 'TLB',
          definition: 'Translation cache',
          tags: 'memory',
          status: 'new',
          course: 'Operating systems',
          kind: 'memory',
        },
        { line: 3, term: 'Page table', definition: 'Maps pages', tags: '', status: 'new', course: null, kind: 'concept' },
      ],
    })
    api.importKnowledgeCards.mockResolvedValueOnce(result({ plan: withCourses }))
    renderDialog()
    await screen.findByRole('option', { name: 'Operating systems' })
    await chooseFile()
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }))

    expect(
      await screen.findByText(
        'Course not found: new knowledge points have no course, existing ones keep their course: Physics, History, Math, Biology, Chemistry',
      ),
    ).toBeInTheDocument()
    expect(screen.queryByText(/Art/)).not.toBeInTheDocument()
    const preview = await screen.findByRole('table', { name: 'Import preview rows' })
    expect(within(preview).getByRole('columnheader', { name: 'Course' })).toHaveClass('max-sm:hidden')
    expect(within(preview).getByText('Operating systems')).toBeInTheDocument()
  })

  it('submits a confirmation once when the button is clicked repeatedly', async () => {
    renderDialog()
    await screen.findByRole('option', { name: 'Operating systems' })
    await chooseFile()
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }))
    await screen.findByRole('table', { name: 'Import preview rows' })

    let finish!: (value: ImportResult) => void
    api.importKnowledgeCards.mockImplementationOnce(
      () => new Promise<ImportResult>((resolve) => { finish = resolve }),
    )
    const confirm = screen.getByRole('button', { name: 'Import 2 cards' })
    fireEvent.click(confirm)
    fireEvent.click(confirm)
    expect(api.importKnowledgeCards.mock.calls.filter(([input]) => input.commit).length).toBe(1)

    finish(result())
    expect(await screen.findByText('Imported 2 cards: 2 created, 0 updated.')).toBeVisible()
  })

  it('tags the Chinese paragraph in a mixed-language definition', async () => {
    const text = '请解释这个标题里的骨字。\n人体の骨格構造と関節運動について'
    api.importKnowledgeCards.mockResolvedValueOnce(
      result({ plan: plan({ rows: [{ line: 2, term: 'Bone', definition: text, tags: '', status: 'new' }] }) }),
    )
    renderDialog()
    await screen.findByRole('option', { name: 'Operating systems' })
    await chooseFile()
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }))
    const preview = await screen.findByRole('table', { name: 'Import preview rows' })
    const chinese = within(preview).getByText('请解释这个标题里的骨字。')
    const cell = chinese.closest('td')
    expect(cell).toHaveAttribute('lang', 'ja')
    expect(chinese).toHaveAttribute('lang', 'zh-CN')
    expect(cell?.textContent).toBe(text)
  })
})
