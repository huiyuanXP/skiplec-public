import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { apiService } from '../../services/api'
import { ChatInstructionsDialog } from './ChatInstructionsDialog'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      key.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(options?.[name] ?? '')),
  }),
}))

vi.mock('../../lib/errors', () => ({ captureError: vi.fn() }))

vi.mock('../../services/api', () => ({ apiService: { getChatInstruction: vi.fn() } }))

const getInstruction = vi.mocked(apiService.getChatInstruction)
const saved = { instruction: 'Be concise.', default_instruction: 'Be helpful.', is_custom: true, max_length: 20 }

function delayInstruction() {
  let resolve!: (value: typeof saved) => void
  const pending = new Promise<typeof saved>((done) => {
    resolve = done
  })
  getInstruction.mockReturnValueOnce(pending)
  return async () => act(async () => resolve(saved))
}

function renderDialog(overrides: Partial<Parameters<typeof ChatInstructionsDialog>[0]> = {}) {
  const props = {
    conversationInstruction: null,
    onSave: vi.fn().mockResolvedValue(undefined),
    onReset: vi.fn().mockResolvedValue(undefined),
    onClose: vi.fn(),
    ...overrides,
  }
  return { props, ...render(<ChatInstructionsDialog {...props} />) }
}

describe('ChatInstructionsDialog', () => {
  beforeEach(() => {
    getInstruction.mockReset().mockResolvedValue(saved)
  })

  it('loads the current instruction each time it opens and focuses the field when ready', async () => {
    const finish = delayInstruction()
    const { unmount } = renderDialog()
    const textarea = screen.getByLabelText('Chat instruction')
    expect(textarea).toBeDisabled()
    expect(textarea).toHaveAttribute('placeholder', 'Loading...')
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    await finish()
    expect(textarea).toHaveValue('Be concise.')
    expect(textarea).toHaveFocus()
    unmount()

    getInstruction.mockResolvedValueOnce({ ...saved, is_custom: false, max_length: 0 })
    renderDialog()
    expect(await screen.findByDisplayValue('Be helpful.')).toHaveAttribute('maxlength', '4000')
    expect(getInstruction).toHaveBeenCalledTimes(2)
  })

  it('keeps Shift+Tab inside the dialog and respects focus moved while loading', async () => {
    const user = userEvent.setup()
    const finish = delayInstruction()
    renderDialog()
    const cancel = screen.getByRole('button', { name: 'Cancel' })
    await user.tab({ shift: true })
    expect(cancel).toHaveFocus()
    await finish()
    expect(cancel).toHaveFocus()
  })

  it('keeps an edited override when the account instruction arrives', async () => {
    const finish = delayInstruction()
    renderDialog({ conversationInstruction: 'Use examples.' })
    const textarea = screen.getByLabelText('Chat instruction')
    expect(textarea).toBeEnabled()
    fireEvent.change(textarea, { target: { value: '' } })
    await finish()
    expect(textarea).toHaveValue('')
    expect(screen.getByText('0/20')).toBeInTheDocument()
  })

  it('explains a load failure and retries without saving a blank override', async () => {
    const user = userEvent.setup()
    getInstruction.mockRejectedValueOnce(new Error('offline'))
    renderDialog()
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load chat instruction. offline')
    expect(screen.getByLabelText('Chat instruction')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByDisplayValue('Be concise.')).toHaveFocus()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('can edit and save the override even when the account instruction fails to load', async () => {
    const user = userEvent.setup()
    getInstruction.mockRejectedValueOnce(new Error('offline'))
    const { props } = renderDialog({ conversationInstruction: 'Use examples.' })
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load chat instruction.')
    const textarea = screen.getByLabelText('Chat instruction')
    await user.clear(textarea)
    await user.type(textarea, 'Use diagrams.')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(props.onSave).toHaveBeenCalledWith('Use diagrams.')
    expect(props.onClose).toHaveBeenCalledTimes(1)
  })

  it('starts with the conversation override, focuses the textarea and saves the trimmed text', async () => {
    const user = userEvent.setup()
    const { props } = renderDialog({ conversationInstruction: 'Use examples.' })

    const dialog = screen.getByRole('dialog', { name: 'Chat instructions' })
    expect(dialog).toHaveAttribute('aria-modal', 'true')
    const textarea = screen.getByLabelText('Chat instruction')
    expect(textarea).toHaveValue('Use examples.')
    expect(textarea).toHaveFocus()
    expect(await screen.findByText('13/20')).toBeInTheDocument()

    await user.clear(textarea)
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()

    await user.type(textarea, '  Keep it short  ')
    await user.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(props.onSave).toHaveBeenCalledWith('Keep it short'))
    expect(props.onClose).toHaveBeenCalledTimes(1)
  })

  it('disables saving when the instruction exceeds the character limit', async () => {
    renderDialog()
    const textarea = await screen.findByDisplayValue('Be concise.')

    fireEvent.change(textarea, { target: { value: 'x'.repeat(21) } })

    expect(screen.getByText('21/20')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('Keep it within 20 characters.')
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  })

  it('resets the conversation override to the user instruction and stays open', async () => {
    const user = userEvent.setup()
    const { props } = renderDialog({ conversationInstruction: 'Use examples.' })
    getInstruction.mockResolvedValueOnce({ ...saved, instruction: 'Use tables.' })

    await user.click(screen.getByRole('button', { name: 'Reset to default' }))

    expect(props.onReset).toHaveBeenCalledTimes(1)
    expect(await screen.findByDisplayValue('Use tables.')).toBeEnabled()
    expect(props.onClose).not.toHaveBeenCalled()
  })

  it('ignores the opening request when it resolves after reset', async () => {
    const user = userEvent.setup()
    const finish = delayInstruction()
    renderDialog({ conversationInstruction: 'Use examples.' })
    getInstruction.mockResolvedValueOnce({ ...saved, instruction: 'Use tables.', max_length: 30 })
    await user.click(screen.getByRole('button', { name: 'Reset to default' }))
    const textarea = await screen.findByDisplayValue('Use tables.')
    await finish()
    expect(textarea).toHaveValue('Use tables.')
    expect(textarea).toHaveAttribute('maxlength', '30')
  })

  it('closes on Escape and returns focus to the element that opened it', async () => {
    const user = userEvent.setup()
    const trigger = document.createElement('button')
    trigger.textContent = 'Open instructions'
    document.body.appendChild(trigger)
    trigger.focus()
    const onClose = vi.fn()
    const { unmount } = renderDialog({ onClose })
    expect(await screen.findByDisplayValue('Be concise.')).toHaveFocus()

    unmount()
    expect(trigger).toHaveFocus()
    trigger.remove()

    renderDialog({ onClose })
    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('traps Tab and Shift+Tab focus inside the dialog', async () => {
    const user = userEvent.setup()
    renderDialog()
    const textarea = await screen.findByDisplayValue('Be concise.')
    const reset = screen.getByRole('button', { name: 'Reset to default' })
    const cancel = screen.getByRole('button', { name: 'Cancel' })
    const save = screen.getByRole('button', { name: 'Save' })
    expect(textarea).toHaveFocus()

    await user.tab()
    expect(reset).toHaveFocus()
    await user.tab()
    expect(cancel).toHaveFocus()
    await user.tab()
    expect(save).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus()
    await user.tab({ shift: true })
    expect(save).toHaveFocus()
  })

  it('dismisses on backdrop click', async () => {
    const { props } = renderDialog()
    await userEvent.click(screen.getByRole('presentation'))
    expect(props.onClose).toHaveBeenCalledOnce()
  })

  it.each(['Save', 'Reset to default'])('keeps the dialog open during %s', async (action) => {
    const pending = () => new Promise<void>(() => {})
    const { props } = renderDialog({ onSave: pending, onReset: pending })
    await userEvent.click(screen.getByRole('button', { name: action }))
    await userEvent.keyboard('{Escape}')
    await userEvent.click(screen.getByRole('presentation'))
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Close' })).toBeDisabled()
    expect(props.onClose).not.toHaveBeenCalled()
  })

  it('explains a failed reset and keeps the conversation override', async () => {
    const user = userEvent.setup()
    renderDialog({
      conversationInstruction: 'Use examples.',
      onReset: vi.fn().mockRejectedValue(new Error('Failed to fetch')),
    })

    await user.click(screen.getByRole('button', { name: 'Reset to default' }))

    expect((await screen.findByRole('alert')).textContent).toBe(
      'Could not reset chat instruction. Failed to fetch. Check your network connection, then try again.',
    )
    expect(screen.getByLabelText('Chat instruction')).toHaveValue('Use examples.')
  })

  it('reports a save failure and keeps the dialog open', async () => {
    const user = userEvent.setup()
    const onSave = vi.fn().mockRejectedValue(new Error('offline'))
    const { props } = renderDialog({ onSave })
    const textarea = await screen.findByDisplayValue('Be concise.')
    await user.type(textarea, ' Thanks.')

    await user.click(screen.getByRole('button', { name: 'Save' }))

    expect((await screen.findByRole('alert')).textContent).toBe('Could not save chat instruction. offline')
    expect(textarea).toHaveValue('Be concise. Thanks.')
    expect(props.onClose).not.toHaveBeenCalled()
  })
})
