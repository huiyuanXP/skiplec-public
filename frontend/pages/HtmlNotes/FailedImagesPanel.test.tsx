import { setTestLanguage, testChineseErrors } from '@/test/localeI18n'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { FailedImagesPanel } from './FailedImagesPanel'
import { __resetAvailableModelsCache } from '../../components/UserModelSelector'
import { ApiError, toApiError } from '../../services/api/client'
import { captureError } from '../../lib/errors'

vi.mock('../../lib/errors', () => ({ captureError: vi.fn() }))

const getAvailableModels = vi.fn()
const retryFailedImages = vi.fn()
const onRetryStart = vi.fn()

vi.mock('react-i18next', () => import('@/test/localeI18n'))

vi.mock('../../services/api', () => ({
  apiService: {
    getAvailableModels: (...args: unknown[]) => getAvailableModels(...args),
    retryFailedImages: (...args: unknown[]) => retryFailedImages(...args),
  },
}))

const useConfig = () => ({
  activeEndpoint: { endpoint_id: 'studio', display_name: 'Studio' },
  configStatus: 'ready',
  endpoints: [
    { endpoint_id: 'saved-parse', display_name: 'Parser' },
    { endpoint_id: 'saved-note', display_name: 'Notes' },
    { endpoint_id: 'mine', display_name: 'Mine' },
    { endpoint_id: 'off', display_name: 'Off', enabled: false },
    { endpoint_id: 'studio', display_name: 'Studio' },
    { endpoint_id: 'lab', display_name: 'Example Lab' },
  ],
  chatModels: [
    { id: 'org/model', name: 'My model', endpoint_id: 'mine' },
    { id: 'claude-opus-5-5', name: 'claude-opus-5-5', endpoint_id: 'studio' },
    { id: 'qwen3.8:27b', name: 'qwen3.8:27b', endpoint_id: 'lab' },
  ],
  isLoading: false,
  modelsError: null,
})

vi.mock('../../contexts/EndpointConfigContext', () => ({
  useOptionalEndpointConfig: () => useConfig(),
  useEndpointConfig: () => useConfig(),
}))

describe('FailedImagesPanel model selectors', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    __resetAvailableModelsCache()
    const models = [
      { id: 'org/model', name: 'My model' },
      { id: 'qwen3.8:27b', name: 'Second model' },
    ]
    getAvailableModels.mockResolvedValue({ slide_parsing: models, note_generation: models })
    retryFailedImages.mockResolvedValue({ failed_images: [] })
  })

  async function renderPanel(error = '429') {
    const onSkip = vi.fn()
    render(
      <FailedImagesPanel
        failedImages={[{ page_key: 'p1', filename: 'p1.png', error }]}
        taskId="task"
        defaultModel="lens"
        provider="saved-parse"
        noteSelection={{ model: 'write', provider: 'saved-note' }}
        onRetryStart={onRetryStart}
        onRetryComplete={vi.fn()}
        onSkipAndGenerate={onSkip}
      />,
    )
    await act(async () => { await Promise.resolve() })
    return onSkip
  }

  testChineseErrors('shows image and retry failures', async (message, expected) => {
    retryFailedImages.mockRejectedValueOnce(new Error(message))
    vi.mocked(captureError).mockReturnValueOnce(message)
    await renderPanel(message)
    expect(screen.getByText(expected)).toBeVisible()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重试' })) })
    expect(screen.getAllByText(expected)).toHaveLength(2)
  })

  it('preserves the saved pairs outside the active catalog and lets each selector change them', async () => {
    const onSkip = await renderPanel()
    expect(screen.getAllByText('lens')).toHaveLength(2)
    expect(screen.getByText('write')).toBeVisible()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry All' })) })
    fireEvent.click(screen.getByRole('button', { name: 'Skip failed and generate notes' }))
    expect(retryFailedImages.mock.calls).toEqual([
      ['task', ['p1'], 'lens', 'saved-parse'],
      ['task', ['p1'], 'lens', 'saved-parse'],
    ])
    expect(onSkip).toHaveBeenCalledWith('write', 'saved-note')

    retryFailedImages.mockClear()
    onSkip.mockClear()
    const choose = async (selector: HTMLElement, model: string) => {
      fireEvent.click(selector)
      fireEvent.click(await within(screen.getByRole('list')).findByText(model))
    }
    const [bulk, single] = screen.getAllByRole('button', { name: 'Slide parsing model' })
    await choose(single, 'Second model')
    await choose(bulk, 'My model')
    await choose(screen.getByRole('button', { name: 'Note generation model' }), 'My model')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry All' })) })
    fireEvent.click(screen.getByRole('button', { name: 'Skip failed and generate notes' }))
    expect(retryFailedImages.mock.calls).toEqual([
      ['task', ['p1'], 'qwen3.8:27b', 'lab'],
      ['task', ['p1'], 'org/model', 'mine'],
    ])
    expect(onSkip).toHaveBeenCalledWith('org/model', 'mine')
  })

  it.each(['Retry', 'Retry All'])('counts a rejected %s as started and shows the reason without reporting it', async (action) => {
    const error = new ApiError('Rejected', 422, 'Unprocessable', {
      code: 'model_unavailable', endpoint_id: 'saved-parse', model: 'lens',
    })
    retryFailedImages.mockRejectedValueOnce(error)
    await renderPanel()
    fireEvent.click(screen.getByRole('button', { name: action }))
    expect(await screen.findByText(error.message)).toBeVisible()
    expect(captureError).not.toHaveBeenCalled()
    expect(onRetryStart).toHaveBeenCalledOnce()
  })

  it.each([
    [
      'daemon offline',
      503,
      'provider_unavailable',
      "The Skiplec daemon is not running at http://host.docker.internal:8788 (ConnectError: [Errno 111] Connection refused). Start it on the host with 'npm run -s skiplec -- daemon start'.",
      'Skiplec daemon 未在 http://host.docker.internal:8788 运行',
      '请在宿主机运行 npm run -s skiplec -- daemon start 启动它',
    ],
    [
      'quota exhausted',
      429,
      'provider_quota_exhausted',
      "Agent Provider 'Claude Code' exhausted its quota: usage limit reached.",
      'Agent Provider“Claude Code”额度已用完',
      '请等待额度重置，或选择其他模型',
    ],
  ])('shows an external Agent %s retry failure with its reason and next step', async (_name, status, code, message, zhReason, zhStep) => {
    setTestLanguage('zh')
    retryFailedImages.mockRejectedValueOnce(await toApiError(new Response(
      JSON.stringify({ error: { code, message }, detail: message }),
      { status, statusText: 'Error', headers: { 'Content-Type': 'application/json' } },
    )))
    await renderPanel()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重试' })) })
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain(zhReason)
    expect(alert.textContent).toContain(zhStep)
    expect(alert.textContent).not.toMatch(/可能已计费/)
    expect(captureError).not.toHaveBeenCalled()
  })

  it('waits for manual replacement of a removed parser and disabled note endpoint', async () => {
    render(
      <FailedImagesPanel
        failedImages={[{ page_key: 'p1', filename: 'p1.png', error: 'failed' }]}
        taskId="task"
        defaultModel="org/model"
        provider="removed"
        noteSelection={{ model: 'write', provider: 'off' }}
        onRetryStart={vi.fn()}
        onRetryComplete={vi.fn()}
        onSkipAndGenerate={vi.fn()}
      />,
    )
    expect(screen.getAllByText('Endpoint removed')).toHaveLength(2)
    expect(screen.getByText('Endpoint disabled')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Retry All' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Skip failed and generate notes' })).toBeDisabled()
    fireEvent.click(screen.getAllByRole('button', { name: 'Slide parsing model' })[0])
    fireEvent.click(await within(screen.getByRole('list')).findByText('My model'))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry All' })) })
    expect(retryFailedImages).toHaveBeenCalledWith('task', ['p1'], 'org/model', 'mine')
  })

  it('shares one models request across many selectors and does not remount in a loop', async () => {
    __resetAvailableModelsCache()
    getAvailableModels.mockClear()
    getAvailableModels.mockResolvedValue({
      slide_parsing: [{ id: 'qwen3.8:27b', name: 'qwen3.8:27b' }],
      note_generation: [{ id: 'claude-opus-5-5', name: 'claude-opus-5-5' }],
    })
    render(
      <FailedImagesPanel
        failedImages={Array.from({ length: 84 }, (_, i) => ({
          page_key: `page_${String(i + 1).padStart(3, '0')}`,
          filename: `page_${String(i + 1).padStart(3, '0')}.png`,
          error: '429',
        }))}
        taskId="task-1"
        defaultModel=""
        provider="studio"
        onRetryStart={onRetryStart}
        onRetryComplete={vi.fn()}
        onSkipAndGenerate={vi.fn()}
      />,
    )
    for (let i = 0; i < 20; i++) {
      await act(async () => {
        await Promise.resolve()
      })
    }
    // all selectors share one request
    expect(getAvailableModels).toHaveBeenCalledTimes(1)
  })
})
