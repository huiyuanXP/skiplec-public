import { useState } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SectionCollapseContext } from '@/components/ui/sectionCollapse'
import { loadPaperReaderTranslationSettings } from '@/lib/paperReaderTranslationSettings'
import { apiService } from '@/services/api'
import type { PaperReaderTranslationOptionsResponse } from '@/services/api/types'
import { fetchError, setTestLanguage } from '@/test/localeI18n'
import { TranslationSettings, TranslationSettingsDraftProvider } from './TranslationSettings'

vi.mock('react-i18next', () => import('@/test/localeI18n'))
vi.mock('@/services/api', () => ({
  apiService: {
    getPaperReaderTranslationOptions: vi.fn(),
    savePaperReaderTranslationOptions: vi.fn(async (settings) => settings),
  },
}))

const load = vi.mocked(apiService.getPaperReaderTranslationOptions)
const save = vi.mocked(apiService.savePaperReaderTranslationOptions)
const serverSettings = {
  translate_tables: true,
  translate_mineru_non_translatable_text: false,
  table_skip_word_threshold: 7,
  force_translate_table_header_edges: true,
}
let storedServerSettings: PaperReaderTranslationOptionsResponse

function CollapsibleTranslationSettings() {
  const [collapsed, setCollapsed] = useState(false)
  return (
    <MemoryRouter>
      <SectionCollapseContext.Provider
        value={{ collapsible: true, collapsed, setCollapsed, revealKey: null, onReveal: vi.fn() }}
      >
        <TranslationSettingsDraftProvider>
          <TranslationSettings />
        </TranslationSettingsDraftProvider>
      </SectionCollapseContext.Provider>
    </MemoryRouter>
  )
}

async function renderFailedLoad() {
  load.mockRejectedValueOnce(new Error('Server offline'))
  render(<CollapsibleTranslationSettings />)
  return screen.findByRole('button', { name: 'Retry' })
}

beforeEach(() => {
  storedServerSettings = { ...serverSettings }
  save.mockReset()
  save.mockImplementation(async (changes) => {
    storedServerSettings = { ...storedServerSettings, ...changes }
    return storedServerSettings
  })
})

afterEach(() => {
  load.mockReset()
  localStorage.clear()
})

describe('Paper translation settings', () => {
  it('shows the load failure, flags the collapsed heading and loads the server values on retry', async () => {
    const retry = await renderFailedLoad()
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load translation settings. Server offline')
    expect(screen.getByRole('alert')).toHaveTextContent('Save becomes available once the settings load.')
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    const heading = screen.getByRole('button', { name: 'Paper translation' })
    fireEvent.click(heading)
    expect(heading).toHaveAccessibleDescription('Needs attention')
    fireEvent.click(heading)

    load.mockResolvedValueOnce(serverSettings)
    fireEvent.click(retry)
    await waitFor(() => expect(screen.getByRole('spinbutton')).toHaveValue(7))
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(heading)
    expect(heading).not.toHaveAccessibleDescription('Needs attention')
  })

  it('keeps an edit made after a failed load and saves only that field after retry', async () => {
    const retry = await renderFailedLoad()
    fireEvent.click(screen.getByLabelText('Translate tables'))
    const saveButton = screen.getByRole('button', { name: 'Save' })
    expect(saveButton).toBeDisabled()
    fireEvent.click(saveButton)
    expect(save).not.toHaveBeenCalled()

    load.mockResolvedValueOnce(serverSettings)
    fireEvent.click(retry)
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(screen.getByLabelText('Translate tables')).not.toBeChecked()
    expect(screen.getByLabelText('Also translate formulas, links and other skipped text')).not.toBeChecked()
    expect(screen.getByLabelText('Always translate the header row and first column')).toBeChecked()
    expect(screen.getByRole('spinbutton')).toHaveValue(7)
    expect(saveButton).toBeEnabled()
    fireEvent.click(saveButton)
    await screen.findByText('Saved')
    expect(save).toHaveBeenLastCalledWith({ translate_tables: false })
  })

  it('disables saving while the settings load and shows a loading status', async () => {
    const pending = Promise.withResolvers<PaperReaderTranslationOptionsResponse>()
    load.mockReturnValueOnce(pending.promise)
    render(<CollapsibleTranslationSettings />)
    expect(screen.getByRole('status')).toHaveTextContent('Loading...')
    fireEvent.click(screen.getByLabelText('Translate tables'))
    const saveButton = screen.getByRole('button', { name: 'Save' })
    expect(saveButton).toBeDisabled()
    fireEvent.click(saveButton)
    expect(save).not.toHaveBeenCalled()

    await act(async () => pending.resolve(serverSettings))
    await waitFor(() => expect(screen.getByRole('spinbutton')).toHaveValue(7))
    expect(screen.getByLabelText('Translate tables')).not.toBeChecked()
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
    expect(screen.getByRole('status')).not.toHaveTextContent('Loading...')
  })

  it('keeps a field changed during saving and still allows saving it', async () => {
    load.mockResolvedValueOnce(serverSettings)
    render(<CollapsibleTranslationSettings />)
    await waitFor(() => expect(screen.getByRole('spinbutton')).toHaveValue(7))
    fireEvent.click(screen.getByLabelText('Translate tables'))

    const pending = Promise.withResolvers<PaperReaderTranslationOptionsResponse>()
    save.mockReturnValueOnce(pending.promise)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(save).toHaveBeenLastCalledWith({ translate_tables: false })
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '9' } })

    await act(async () => {
      storedServerSettings = { ...serverSettings, translate_tables: false }
      pending.resolve(storedServerSettings)
    })
    await screen.findByText('Saved')
    expect(screen.getByLabelText('Translate tables')).not.toBeChecked()
    expect(screen.getByRole('spinbutton')).toHaveValue(9)
    const saveButton = screen.getByRole('button', { name: 'Save' })
    expect(saveButton).toBeEnabled()
    fireEvent.click(saveButton)
    await waitFor(() => expect(save).toHaveBeenLastCalledWith({ table_skip_word_threshold: 9 }))
  })

  it('loads the server values after a reverted edit and a successful retry', async () => {
    const retry = await renderFailedLoad()
    fireEvent.click(screen.getByLabelText('Translate tables'))
    fireEvent.click(screen.getByLabelText('Translate tables'))
    load.mockResolvedValueOnce(serverSettings)
    fireEvent.click(retry)
    await waitFor(() => expect(screen.getByRole('spinbutton')).toHaveValue(7))
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    const heading = screen.getByRole('button', { name: 'Paper translation' })
    fireEvent.click(heading)
    expect(heading).not.toHaveAccessibleDescription('Unsaved changes')
  })

  it('keeps Save disabled during a retry and ignores a late retry failure after saving', async () => {
    const retry = await renderFailedLoad()
    const pending = Promise.withResolvers<PaperReaderTranslationOptionsResponse>()
    load.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(serverSettings)
    fireEvent.click(retry)
    fireEvent.click(screen.getByLabelText('Translate tables'))
    expect(screen.getByRole('alert')).toHaveTextContent('Server offline')
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    fireEvent.click(retry)
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(screen.getByLabelText('Translate tables')).not.toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByText('Saved')
    expect(save).toHaveBeenLastCalledWith({ translate_tables: false })
    await act(async () => pending.reject(new Error('Timed out')))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('accepts only the latest retry when responses arrive out of order', async () => {
    const retry = await renderFailedLoad()
    const pending = Promise.withResolvers<PaperReaderTranslationOptionsResponse>()
    load.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(serverSettings)
    fireEvent.click(retry)
    fireEvent.click(retry)
    await waitFor(() => expect(screen.getByRole('spinbutton')).toHaveValue(7))
    await act(async () => pending.resolve({ ...serverSettings, table_skip_word_threshold: 2 }))
    expect(screen.getByRole('spinbutton')).toHaveValue(7)
    expect(loadPaperReaderTranslationSettings().tableSkipWordThreshold).toBe(7)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('explains a network failure in Chinese', async () => {
    setTestLanguage('zh')
    load.mockRejectedValueOnce(new Error(fetchError[0]))
    render(<CollapsibleTranslationSettings />)
    expect(await screen.findByRole('alert')).toHaveTextContent('读取翻译设置失败。' + fetchError[1])
    expect(screen.getByRole('alert')).toHaveTextContent('读取成功后才能保存。')
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '重试' })).toBeEnabled()
  })
})
