import { setTestLanguage, testChineseErrors } from '@/test/localeI18n'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { FailedImagesPanel } from './FailedImagesPanel'
import type { ModelCatalogSource } from '../../services/api'
import { ApiError, toApiError } from '../../services/api/client'
import { captureError } from '../../lib/errors'

vi.mock('../../lib/errors', () => ({ captureError: vi.fn() }))

const retryFailedImages = vi.fn()
const onRetryStart = vi.fn()

vi.mock('react-i18next', () => import('@/test/localeI18n'))

vi.mock('../../services/api', () => ({
  apiService: {
    retryFailedImages: (...args: unknown[]) => retryFailedImages(...args),
  },
}))

const catalogState = vi.hoisted(() => ({
  status: 'ready' as 'loading' | 'ready' | 'failed',
  error: null as string | null,
  refresh: vi.fn(async () => undefined),
  sources: [] as ModelCatalogSource[],
}))

vi.mock('../../contexts/ModelCatalogContext', () => ({
  useModelCatalog: () => catalogState,
  useOptionalModelCatalog: () => catalogState,
}))

vi.mock('../../contexts/WorkspaceExitContext', () => ({
  useWorkspaceNavigation: () => ({ leave: (action: () => void) => action(), navigate: vi.fn() }),
}))

function source(
  id: string,
  label: string,
  models: { id: string; label: string }[] = [],
  options: { usable?: boolean; code?: string; reason?: string; kind?: 'endpoint' | 'agent' } = {},
): ModelCatalogSource {
  return {
    source: id,
    provider_id: 'pi',
    endpoint_id: id,
    label,
    kind: options.kind ?? 'endpoint',
    driver: 'openai_chat',
    is_default: false,
    usable: options.usable ?? true,
    code: options.code ?? '',
    reason: options.reason ?? '',
    models: models.map((model) => ({
      id: model.id,
      label: model.label,
      thinking_options: [],
      blocked: {},
    })),
  }
}

describe('FailedImagesPanel model selectors', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    catalogState.status = 'ready'
    catalogState.error = null
    catalogState.sources = [
      source('saved-parse', 'Parser', [{ id: 'lens', label: 'lens' }]),
      source('saved-note', 'Notes', [{ id: 'write', label: 'write' }]),
      source('mine', 'Mine', [{ id: 'org/model', label: 'My model' }]),
      source('lab', 'Example Lab', [{ id: 'qwen3.8:27b', label: 'Second model' }]),
      source('off', 'Off', [{ id: 'write', label: 'write' }], {
        usable: false,
        code: 'endpoint_disabled',
        reason: 'Endpoint disabled',
      }),
      source('studio', 'Studio', [
        { id: 'org/model', label: 'My model' },
        { id: 'qwen3.8:27b', label: 'Second model' },
      ]),
    ]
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
    const choose = async (selector: HTMLElement, group: string, model: string) => {
      fireEvent.click(selector)
      const option = await within(screen.getByRole('group', { name: group })).findByRole('option', { name: model })
      fireEvent.click(option)
    }
    const [bulk, single] = screen.getAllByRole('button', { name: 'lens · Parser' })
    await choose(single, 'Example Lab', 'Second model')
    await choose(bulk, 'Mine', 'My model')
    await choose(screen.getByRole('button', { name: 'write · Notes' }), 'Mine', 'My model')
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
    expect(screen.getAllByText('Source removed')).toHaveLength(2)
    expect(screen.getByText('Source disabled')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Retry All' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Skip failed and generate notes' })).toBeDisabled()
    fireEvent.click(screen.getAllByRole('button', { name: 'Source removed' })[0])
    fireEvent.click(
      await within(screen.getByRole('group', { name: 'Mine' })).findByRole('option', { name: 'My model' }),
    )
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry All' })) })
    expect(retryFailedImages).toHaveBeenCalledWith('task', ['p1'], 'org/model', 'mine')
  })

  it('requires a valid chapter writer before skipping a chaptered Agent note', async () => {
    const previous = catalogState.sources
    catalogState.sources = [
      ...previous,
      source('agent:codex', 'Codex', [{ id: 'gpt-5-codex', label: 'gpt-5-codex' }], { kind: 'agent' }),
    ]
    try {
      const onSkip = vi.fn()
      render(
        <FailedImagesPanel
          failedImages={[{ page_key: 'p1', filename: 'p1.png', error: 'failed' }]}
          taskId="task"
          defaultModel="lens"
          provider="saved-parse"
          noteSelection={{
            model: 'gpt-5-codex',
            provider: 'agent:codex',
            mode: 'chaptered',
            chapterModel: 'removed-model',
            chapterProvider: 'removed',
          }}
          onRetryStart={vi.fn()}
          onRetryComplete={vi.fn()}
          onSkipAndGenerate={onSkip}
        />,
      )
      const skip = screen.getByRole('button', { name: 'Skip failed and generate notes' })
      expect(skip).toBeDisabled()
      expect(screen.getByText('Source removed · Choose another model.')).toBeVisible()

      fireEvent.click(screen.getByRole('button', { name: 'gpt-5-codex · Codex' }))
      fireEvent.click(
        await within(screen.getByRole('group', { name: 'Notes' })).findByRole('option', { name: 'write' }),
      )
      expect(skip).toBeEnabled()
      fireEvent.click(skip)
      expect(onSkip).toHaveBeenCalledWith('write', 'saved-note')
    } finally {
      catalogState.sources = previous
    }
  })

  it('renders many selectors from the shared catalog without reloading it', async () => {
    catalogState.refresh.mockClear()
    render(
      <FailedImagesPanel
        failedImages={Array.from({ length: 84 }, (_, i) => ({
          page_key: `page_${String(i + 1).padStart(3, '0')}`,
          filename: `page_${String(i + 1).padStart(3, '0')}.png`,
          error: '429',
        }))}
        taskId="task-1"
        defaultModel="qwen3.8:27b"
        provider="lab"
        onRetryStart={onRetryStart}
        onRetryComplete={vi.fn()}
        onSkipAndGenerate={vi.fn()}
      />,
    )
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getAllByRole('button', { name: 'Second model · Example Lab' })).toHaveLength(86)
    expect(catalogState.refresh).not.toHaveBeenCalled()
  })
})
