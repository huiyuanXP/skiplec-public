import { act, createEvent, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { NotificationContainer, NotificationProvider } from '../components/NotificationSystem'
import { ModalFrame } from '../components/ui/ModalFrame'
import { captureError } from '../lib/errors'
import { NoteHighlightPopover } from '../pages/HtmlNotes/NoteHighlightPopover'
import { setTestLanguage } from '../test/localeI18n'
import { useHighlightUndo } from './useHighlightUndo'

vi.mock('react-i18next', () => import('../test/localeI18n'))
vi.mock('../lib/errors', () => ({ captureError: vi.fn() }))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function setup() {
  const undo = vi.fn<[string, string], Promise<boolean>>().mockResolvedValue(true)
  const options: Parameters<typeof useHighlightUndo>[0] = { taskId: 'note', enabled: true, undo }
  const hook = renderHook(useHighlightUndo, {
    initialProps: options,
    wrapper: ({ children }) => (
      <NotificationProvider>
        {children}
        <NotificationContainer />
      </NotificationProvider>
    ),
  })
  return { ...hook, options, undo, track: hook.result.current.track }
}

function pressUndo(options: KeyboardEventInit = {}, target: Element = document.body) {
  return !fireEvent.keyDown(target, { key: 'z', ctrlKey: true, ...options })
}

describe('useHighlightUndo', () => {
  it('shows only the latest preview and undoes the change named by its button', async () => {
    const { track, undo } = setup()
    const slow = deferred<string>()
    await act(async () => track('added', 'first', Promise.resolve('a')))
    expect(screen.getByText('Highlight added')).toBeInTheDocument()
    act(() => track('removed', 'second', slow.promise))
    expect(screen.queryByText('Undo')).toBeNull()
    await act(async () => track('recolored', '  a \n b  ' + '字'.repeat(80), Promise.resolve('c')))
    await act(async () => slow.resolve('b'))
    expect(screen.getByText('Highlight recolored')).toBeInTheDocument()
    expect(screen.getByText('a b ' + '字'.repeat(56))).toBeInTheDocument()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    })
    expect(undo.mock.calls).toEqual([['note', 'c']])
    expect(screen.queryByRole('heading')).toBeNull()
  })

  it('titles a block note deletion', async () => {
    const { track } = setup()
    await act(async () => track('note-removed', 'Stored block note', Promise.resolve('a')))
    expect(screen.getByRole('heading', { name: 'Note deleted' })).toBeInTheDocument()
    expect(screen.getByText('Stored block note')).toBeInTheDocument()
  })

  it('reserves the pending save immediately and serializes Ctrl+Z and Cmd+Z', async () => {
    const { track, undo } = setup()
    const save = deferred<string>()
    const restore = deferred<boolean>()
    undo.mockReturnValueOnce(restore.promise)
    await act(async () => {
      track('added', 'first', Promise.resolve('a'))
      track('removed', 'second', save.promise)
      expect(pressUndo()).toBe(true)
      expect(pressUndo({ ctrlKey: false, metaKey: true })).toBe(true)
      expect(pressUndo()).toBe(false)
    })
    expect(undo).not.toHaveBeenCalled()
    await act(async () => save.resolve('b'))
    expect(undo.mock.calls).toEqual([['note', 'b']])
    expect(screen.queryByText('Undo')).toBeNull()
    await act(async () => restore.resolve(true))
    expect(undo.mock.calls).toEqual([
      ['note', 'b'],
      ['note', 'a'],
    ])
    expect(pressUndo()).toBe(false)
  })

  it('leaves editing and modal shortcuts alone while allowing undo from a color swatch', async () => {
    const { track, undo } = setup()
    await act(async () => track('removed', 'text', Promise.resolve('a')))
    expect(screen.getByText('Highlight removed')).toBeInTheDocument()
    render(
      <>
        <input />
        <div contentEditable aria-label="editor" />
      </>,
    )
    expect(pressUndo({}, screen.getByRole('textbox'))).toBe(false)
    expect(pressUndo({}, screen.getByLabelText('editor'))).toBe(false)
    const modal = render(
      <ModalFrame title="Settings" onClose={vi.fn()}>
        Options
      </ModalFrame>,
    )
    expect(pressUndo()).toBe(false)
    modal.unmount()
    render(
      <NoteHighlightPopover
        color="yellow"
        anchor={new DOMRect()}
        onRecolor={vi.fn()}
        onDelete={vi.fn()}
        onClose={vi.fn()}
      />,
    )
    await act(async () => {
      expect(pressUndo({}, screen.getByRole('button', { name: 'Yellow highlight' }))).toBe(true)
    })
    expect(undo.mock.calls).toEqual([['note', 'a']])
  })

  it('checks shortcut eligibility and uses the latest callback without replacing track', async () => {
    const { result, rerender, options, track, undo } = setup()
    expect(pressUndo()).toBe(false)
    await act(async () => track('added', 'text', Promise.resolve('a')))
    for (const options of [
      { key: 'y' },
      { ctrlKey: false },
      { altKey: true },
      { shiftKey: true },
      { repeat: true },
      { isComposing: true },
    ]) {
      expect(pressUndo(options)).toBe(false)
    }
    const handled = createEvent.keyDown(document.body, { ctrlKey: true, key: 'z' })
    handled.preventDefault()
    fireEvent(document.body, handled)
    rerender({ ...options, enabled: false })
    expect(pressUndo()).toBe(false)
    const replacement = vi.fn(async () => true)
    rerender({ ...options, undo: replacement })
    expect(result.current.track).toBe(track)
    await act(async () => {
      expect(pressUndo()).toBe(true)
    })
    expect(undo).not.toHaveBeenCalled()
    expect(replacement).toHaveBeenCalledWith('note', 'a')
  })

  it('keeps newer changes and consumes the conflicting entry', async () => {
    const { track, undo } = setup()
    undo.mockResolvedValueOnce(false)
    await act(async () => {
      track('recolored', 'text', Promise.resolve('a'))
      pressUndo()
    })
    expect(screen.getByText('Newer highlight changes kept')).toBeInTheDocument()
    expect(
      screen.getByText('These highlights were changed again elsewhere, so the newer version stays.'),
    ).toBeInTheDocument()
    expect(pressUndo()).toBe(false)
  })

  it('retains a transient failure until the same entry succeeds on retry', async () => {
    setTestLanguage('zh')
    const { track, undo } = setup()
    const error = new Error('Network error')
    const retry = deferred<boolean>()
    undo.mockRejectedValueOnce(error).mockReturnValueOnce(retry.promise)
    await act(async () => {
      track('added', 'text', Promise.resolve('a'))
      pressUndo()
    })
    expect(captureError).toHaveBeenCalledWith(error, 'highlight-undo')
    expect(screen.getByText('撤销高亮改动失败。网络错误。请检查网络连接后重试。')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(screen.queryByText('任务失败')).toBeNull()
    await act(async () => retry.resolve(true))
    expect(undo.mock.calls).toEqual([
      ['note', 'a'],
      ['note', 'a'],
    ])
    expect(pressUndo()).toBe(false)
  })

  it.each([
    [410, 'This highlight change can no longer be undone', '这次高亮改动的旧版本已清理，无法撤销'],
    [404, 'Checkpoint group not found', '未找到检查点组'],
  ] as const)('discards an unavailable change on HTTP %i', async (statusCode, detail, reason) => {
    setTestLanguage('zh')
    const { track, undo } = setup()
    const error = Object.assign(new Error(detail), { statusCode })
    undo.mockRejectedValueOnce(error)
    await act(async () => {
      track('removed', 'text', Promise.resolve('a'))
      pressUndo()
    })
    expect(captureError).toHaveBeenCalledWith(error, 'highlight-undo')
    expect(screen.getByText(new RegExp(reason))).toBeInTheDocument()
    expect(screen.queryByText('重试')).toBeNull()
    expect(pressUndo()).toBe(false)
  })

  it('silently skips null and rejected saves and keeps earlier entries available', async () => {
    const { track, undo } = setup()
    await act(async () => {
      track('added', 'first', Promise.resolve('a'))
      track('removed', 'second', Promise.resolve(null))
      track('recolored', 'third', Promise.reject(new Error('save failed')))
    })
    expect(screen.queryByRole('heading')).toBeNull()
    await act(async () => {
      expect(pressUndo()).toBe(true)
    })
    expect(undo.mock.calls).toEqual([['note', 'a']])
    expect(pressUndo()).toBe(false)
  })

  it('abandons an undo waiting for a save without blocking the next task', async () => {
    const { track, undo, options, rerender } = setup()
    const save = deferred<string>()
    await act(async () => {
      track('added', 'first', save.promise)
      expect(pressUndo()).toBe(true)
    })
    rerender({ ...options, taskId: 'paper' })
    await act(async () => {
      track('added', 'second', Promise.resolve('b'))
      expect(pressUndo()).toBe(true)
    })
    expect(undo.mock.calls).toEqual([['paper', 'b']])
    await act(async () => save.resolve('a'))
    expect(undo).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('heading')).toBeNull()
  })

  it('isolates pending saves and failed undos across task changes, including a return to the same note', async () => {
    const { track, undo, options, rerender, unmount } = setup()
    const oldSave = deferred<string>()
    const oldUndo = deferred<boolean>()
    undo.mockReturnValueOnce(oldUndo.promise)
    await act(async () => {
      track('added', 'first', Promise.resolve('a'))
      pressUndo()
      track('added', 'second', oldSave.promise)
    })
    expect(undo).toHaveBeenCalledWith('note', 'a')
    rerender({ ...options, taskId: 'paper' })
    expect(pressUndo()).toBe(false)
    await act(async () => track('added', 'new', Promise.resolve('b')))
    expect(screen.getByText('new')).toBeInTheDocument()
    rerender(options)
    await act(async () => {
      oldSave.resolve('late')
      oldUndo.reject(new Error('offline'))
    })
    expect(screen.queryByRole('heading')).toBeNull()
    expect(pressUndo()).toBe(false)
    await act(async () => track('added', 'last', Promise.resolve('c')))
    unmount()
    expect(pressUndo()).toBe(false)
  })
})
