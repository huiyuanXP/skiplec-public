import { renderHook } from '@testing-library/react'
import { initReactI18next } from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setAccountSession } from '@/lib/accountSession'
import type { AgentNoteWrite } from '@/services/api'
import { createLocaleI18n } from '@/test/localeI18n'
import { subscribeNoteBodyChanged } from './proposalEvents'
import { useAgentNoteWrites } from './useAgentNoteWrites'

const i18n = createLocaleI18n('zh', initReactI18next)
const mocks = vi.hoisted(() => ({
  listAgentNoteWrites: vi.fn(),
  undoCheckpointGroup: vi.fn(),
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
}))
vi.mock('@/components/NotificationSystem', () => ({ useTaskNotifications: () => mocks }))
vi.mock('@/services/api', () => ({ apiService: mocks }))

const start = '2026-12-20T10:00:00Z'
const next = '2026-12-20T10:01:00Z'
const write: AgentNoteWrite = {
  group_id: 'group-1',
  task_id: 'task-1',
  title: 'Mechanics',
  writer_label: 'Research assistant',
  created_at: '2026-12-20T10:00:30Z',
  undoable: true,
}
const empty = { checked_at: start, writes: [] }
const update = { checked_at: next, writes: [write] }
const changed = vi.fn()
const current = () => true

async function startChecking() {
  const hook = renderHook(useAgentNoteWrites)
  mocks.listAgentNoteWrites.mockResolvedValueOnce(empty).mockResolvedValue(update)
  await hook.result.current(current)
  return hook
}

async function showUndo() {
  const hook = await startChecking()
  await hook.result.current(current)
  const action = mocks.notifySuccess.mock.calls[0][3]
  expect(action.label).toBe('撤销')
  return action.onClick as () => Promise<void>
}

describe('automatic note writes', () => {
  let unsubscribe: () => void

  beforeEach(async () => {
    await i18n.changeLanguage('zh')
    vi.resetAllMocks()
    localStorage.clear()
    setAccountSession('reader')
    unsubscribe = subscribeNoteBodyChanged(changed)
  })

  afterEach(() => {
    unsubscribe()
    setAccountSession(null)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('ignores history even when it returns in the first overlap window', async () => {
    const hook = await startChecking()
    expect(mocks.listAgentNoteWrites.mock.calls[0][0]).toBeUndefined()
    expect(mocks.notifySuccess).not.toHaveBeenCalled()
    mocks.listAgentNoteWrites.mockResolvedValue({
      ...update,
      writes: [{ ...write, created_at: '2026-12-20T09:59:59Z' }],
    })
    await hook.result.current(current)
    expect(mocks.listAgentNoteWrites).toHaveBeenLastCalledWith(start)
    expect(changed).not.toHaveBeenCalled()
    expect(mocks.notifySuccess).not.toHaveBeenCalled()
  })

  it('refreshes before notifying once across overlaps and remounts, scoped by account', async () => {
    const hook = await startChecking()
    await hook.result.current(current)
    await hook.result.current(current)
    hook.unmount()
    const again = renderHook(useAgentNoteWrites)
    await again.result.current(current)
    expect(mocks.listAgentNoteWrites).toHaveBeenLastCalledWith(next)
    expect(changed).toHaveBeenCalledWith('task-1')
    expect(changed.mock.invocationCallOrder[0]).toBeLessThan(mocks.notifySuccess.mock.invocationCallOrder[0])
    expect(mocks.notifySuccess).toHaveBeenCalledTimes(1)
    expect(mocks.notifySuccess.mock.calls[0][1]).toBe('Research assistant 更新了《Mechanics》')

    setAccountSession('another')
    mocks.listAgentNoteWrites.mockResolvedValueOnce(empty)
    await again.result.current(current)
    expect(mocks.listAgentNoteWrites.mock.lastCall?.[0]).toBeUndefined()
    await again.result.current(current)
    expect(mocks.notifySuccess).toHaveBeenCalledTimes(2)
  })

  it('rechecks shared storage when another tab has already claimed a pending response', async () => {
    const first = await startChecking()
    const other = renderHook(useAgentNoteWrites)
    let resolve!: (response: typeof update) => void
    mocks.listAgentNoteWrites.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done
      }),
    )
    const pending = first.result.current(current)
    await other.result.current(current)
    expect(mocks.notifySuccess).toHaveBeenCalledTimes(1)
    resolve(update)
    await pending
    expect(changed.mock.calls).toEqual([[write.task_id], [write.task_id]])
    expect(mocks.notifySuccess).toHaveBeenCalledTimes(1)
  })

  it('retains the cursor in memory if storage fills up after the first check', async () => {
    setAccountSession('offline')
    const hook = await startChecking()
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('Quota exceeded')
    })
    await hook.result.current(current)
    hook.unmount()
    await renderHook(useAgentNoteWrites).result.current(current)
    expect(mocks.listAgentNoteWrites).toHaveBeenLastCalledWith(next)
    expect(mocks.notifySuccess).toHaveBeenCalledTimes(1)
  })

  it('works in memory when the browser denies storage and locks', async () => {
    setAccountSession('private')
    vi.stubGlobal('navigator', {
      locks: { request: vi.fn().mockRejectedValue(new DOMException('Denied', 'SecurityError')) },
    })
    vi.stubGlobal('localStorage', undefined)
    const hook = await startChecking()
    await hook.result.current(current)
    await hook.result.current(current)
    expect(mocks.notifySuccess).toHaveBeenCalledTimes(1)
  })

  it('remembers the most recent 100 groups across tabs', async () => {
    const hook = await startChecking()
    for (let batch = 0; batch < 6; batch++) {
      const writes = Array.from({ length: 20 }, (_, i) => ({ ...write, group_id: String(batch * 20 + 19 - i) }))
      mocks.listAgentNoteWrites.mockResolvedValueOnce({ ...update, writes })
      await hook.result.current(current)
    }
    const stored = JSON.parse(localStorage.getItem('skiplec.agentNoteWrites:reader') ?? '{}')
    expect(stored.groups).toHaveLength(100)
    expect(stored.groups[0]).toBe('119')
    expect(stored.groups.at(-1)).toBe('20')
  })

  it('retries from the last successful check and skips stale responses', async () => {
    const hook = await startChecking()
    mocks.listAgentNoteWrites.mockRejectedValueOnce(new Error('Failed to fetch'))
    await hook.result.current(current)
    await hook.result.current(() => false)
    expect(mocks.notifySuccess).not.toHaveBeenCalled()
    await hook.result.current(current)
    expect(mocks.listAgentNoteWrites).toHaveBeenLastCalledWith(start)
    expect(mocks.notifySuccess).toHaveBeenCalledTimes(1)
  })

  it('refreshes every group and summarizes changes after the newest three', async () => {
    const hook = await startChecking()
    const writes = [5, 4, 3, 2, 1].map((id) => ({
      ...write,
      group_id: String(id),
      title: String(id),
      task_id: String(id),
      undoable: id !== 4,
    }))
    mocks.listAgentNoteWrites.mockResolvedValue({ ...update, writes })
    await hook.result.current(current)
    await hook.result.current(current)
    expect(changed.mock.calls.flat()).toEqual(['5', '4', '3', '2', '1'])
    expect(mocks.notifySuccess.mock.calls.map((call) => call[1])).toEqual([
      'Research assistant 更新了《5》',
      'Research assistant 更新了《4》',
      'Research assistant 更新了《3》',
      '还有 2 处修改',
    ])
    expect(mocks.notifySuccess.mock.calls[1][3]).toBeUndefined()
    expect(mocks.notifySuccess.mock.calls[3][3]).toBeUndefined()
  })

  it('checks the group again and restores it once even on a double click', async () => {
    const undo = await showUndo()
    mocks.undoCheckpointGroup.mockResolvedValue({ conflicts: [] })
    await Promise.all([undo(), undo()])
    expect(mocks.listAgentNoteWrites).toHaveBeenCalledTimes(3)
    expect(mocks.listAgentNoteWrites).toHaveBeenLastCalledWith(write.created_at)
    expect(mocks.undoCheckpointGroup).toHaveBeenCalledTimes(1)
    expect(mocks.undoCheckpointGroup).toHaveBeenCalledWith(write.group_id)
    expect(changed.mock.calls).toEqual([['task-1'], ['task-1']])
    expect(mocks.notifySuccess).toHaveBeenLastCalledWith('笔记已恢复', 'Mechanics')
  })

  it.each([false, true])('protects later saves when the group is stale or missing (missing=%s)', async (missing) => {
    const undo = await showUndo()
    mocks.listAgentNoteWrites.mockResolvedValue({
      ...update,
      writes: [{ ...write, group_id: 'different' }, ...(missing ? [] : [{ ...write, undoable: false }])],
    })
    await undo()
    expect(mocks.undoCheckpointGroup).not.toHaveBeenCalled()
    expect(mocks.notifyError).toHaveBeenCalledWith('Mechanics', '这篇笔记之后又有改动，请在历史版本里恢复。')
  })

  it('blocks an old notice after an account switch', async () => {
    const undo = await showUndo()
    setAccountSession('another')
    await undo()
    expect(mocks.listAgentNoteWrites).toHaveBeenCalledTimes(2)
    expect(mocks.undoCheckpointGroup).not.toHaveBeenCalled()
  })

  it('stops before submitting if the preflight fails', async () => {
    const undo = await showUndo()
    mocks.listAgentNoteWrites.mockRejectedValueOnce(new Error('Failed to fetch'))
    await undo()
    expect(mocks.undoCheckpointGroup).not.toHaveBeenCalled()
    expect(mocks.notifyError).toHaveBeenCalledWith('Mechanics', expect.stringContaining('无法撤销笔记修改'))
  })

  it.each([
    [new Error('Failed to fetch'), '撤销结果未确认'],
    [{ statusCode: 503 }, '撤销结果未确认'],
    [{ statusCode: 409 }, '无法撤销笔记修改'],
  ] as const)('explains an undo failure %j', async (error, expected) => {
    const undo = await showUndo()
    mocks.undoCheckpointGroup.mockRejectedValue(error)
    await undo()
    expect(mocks.notifyError).toHaveBeenCalledWith('Mechanics', expect.stringContaining(expected))
  })

  it('reports the prior note version on a normal restore with conflicts', async () => {
    const undo = await showUndo()
    mocks.undoCheckpointGroup.mockResolvedValue({
      group_id: write.group_id,
      undo_group_id: 'undo-1',
      changes: [{ kind: 'note.final', key: 'note', target_version: 6, head_version: 8 }],
      conflicts: [{ kind: 'note.final', key: 'note', previous_head_version: 7, target_version: 6, new_version: 8 }],
    })
    await undo()
    expect(mocks.notifyError).not.toHaveBeenCalled()
    expect(mocks.notifySuccess).toHaveBeenLastCalledWith(
      '笔记已恢复',
      '《Mechanics》撤销前的版本 7 可在历史版本中查看。',
    )
    expect(changed).toHaveBeenCalledTimes(2)
  })
})
