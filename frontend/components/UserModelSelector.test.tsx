import { createLocaleI18n } from '@/test/localeI18n'
import { initReactI18next } from 'react-i18next'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { UserModelSelector } from './UserModelSelector'
import type {
  ModelPicker,
  ModelPickerGroup,
  ModelPickerOption,
  UseModelPickerOptions,
} from '../hooks/useModelPicker'

const pickerHost = vi.hoisted(() => ({
  base: null as ModelPicker | null,
}))

vi.mock('../hooks/useModelPicker', async () => {
  const React = await import('react')
  return {
    useModelPicker: (options: UseModelPickerOptions) => {
      void options
      const [query, setQuery] = React.useState('')
      const base = pickerHost.base
      if (!base) throw new Error('picker fixture missing')
      if (!query) return { ...base, query, setQuery }
      const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
      const groups = base.groups
        .map((group) => ({
          ...group,
          models: group.models.filter((option) => {
            const haystack = `${group.label}\n${option.label}\n${option.id}`.toLowerCase()
            return terms.every((term) => haystack.includes(term))
          }),
        }))
        .filter((group) => group.models.length > 0)
      return { ...base, query, setQuery, groups }
    },
  }
})

const catalogState = vi.hoisted(() => ({
  sources: [] as { source: string; kind: string }[],
}))

vi.mock('../contexts/ModelCatalogContext', () => ({
  useOptionalModelCatalog: () => ({
    sources: catalogState.sources,
    status: 'ready',
    error: null,
    refresh: vi.fn(),
  }),
}))

vi.mock('../contexts/AuthContext', () => ({ IS_LOCAL_AUTH_MODE: true }))

vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => vi.fn(),
}))

const i18n = createLocaleI18n('en', initReactI18next)
beforeEach(async () => {
  await i18n.changeLanguage('en')
})

let keyCounter = 0
function option(overrides: Partial<ModelPickerOption> = {}): ModelPickerOption {
  const id = overrides.id ?? 'model-a'
  const source = overrides.source ?? 'openrouter'
  return {
    key: `${source}\n${id}`,
    id,
    label: overrides.label ?? 'Model A',
    source,
    isDefault: false,
    isSelected: false,
    reason: null,
    ...overrides,
  }
}

function group(overrides: Partial<ModelPickerGroup> = {}): ModelPickerGroup {
  return {
    source: 'openrouter',
    label: 'OpenRouter',
    isDefaultEndpoint: true,
    billing: 'api',
    reason: null,
    retryable: false,
    models: [],
    ...overrides,
  }
}

function makePicker(overrides: Partial<ModelPicker> = {}): ModelPicker {
  keyCounter += 1
  return {
    groups: [],
    query: '',
    setQuery: vi.fn(),
    status: 'ready',
    loadProblem: null,
    retry: vi.fn(),
    label: 'Model A',
    modelName: 'model-a',
    sourceLabel: 'OpenRouter',
    panelLabel: 'Model A · OpenRouter',
    purposeLabel: 'Chat',
    unavailable: null,
    unavailableNotice: null,
    defaultInvalidatedNotice: null,
    emptyLabel: () => `Empty ${keyCounter}`,
    canSetDefault: false,
    saving: false,
    saveError: null,
    setDefault: vi.fn().mockResolvedValue(true),
    ...overrides,
  }
}

function defaultGroups(): ModelPickerGroup[] {
  return [
    group({
      models: [
        option({ id: 'model-a', label: 'Model A', isSelected: true }),
        option({ id: 'model-b', label: 'Model B' }),
      ],
    }),
  ]
}

beforeEach(() => {
  catalogState.sources = []
  pickerHost.base = makePicker({ groups: defaultGroups() })
})

function open(trigger: HTMLElement) {
  return act(async () => {
    await userEvent.click(trigger)
  })
}

describe('UserModelSelector', () => {
  it('selects the same model from another source with that source', async () => {
    pickerHost.base = makePicker({
      groups: [
        group({
          source: 'openrouter',
          label: 'OpenRouter',
          models: [option({ source: 'openrouter', id: 'model-a', label: 'Model A', isSelected: true })],
        }),
        group({
          source: 'lab',
          label: 'Example Lab',
          isDefaultEndpoint: false,
          models: [option({ source: 'lab', id: 'model-a', label: 'Model A' })],
        }),
      ],
    })
    const onModelSelect = vi.fn()
    const user = userEvent.setup()
    render(
      <UserModelSelector
        purpose="chat"
        selectedModel="model-a"
        selectedProvider="openrouter"
        onModelSelect={onModelSelect}
      />,
    )

    await open(screen.getByRole('button', { name: 'Model A · OpenRouter' }))
    const options = screen.getAllByRole('option', { name: 'Model A' })
    expect(options).toHaveLength(2)
    await user.click(options[1])

    expect(onModelSelect).toHaveBeenCalledWith('model-a', 'lab')
  })

  it('offers only Endpoint sources when endpointsOnly is set', async () => {
    catalogState.sources = [
      { source: 'openrouter', kind: 'endpoint' },
      { source: 'agent:claude', kind: 'agent' },
    ]
    pickerHost.base = makePicker({
      groups: [
        group({
          source: 'openrouter',
          label: 'OpenRouter',
          models: [option({ source: 'openrouter', id: 'model-a', label: 'Model A', isSelected: true })],
        }),
        group({
          source: 'agent:claude',
          label: 'Claude Code',
          isDefaultEndpoint: false,
          billing: 'login',
          models: [option({ source: 'agent:claude', id: 'claude-1', label: 'Claude' })],
        }),
      ],
    })
    render(
      <UserModelSelector
        purpose="note_generation"
        selectedModel="model-a"
        selectedProvider="openrouter"
        onModelSelect={vi.fn()}
        endpointsOnly
      />,
    )

    await open(screen.getByRole('button', { name: 'Model A · OpenRouter' }))
    expect(screen.getByRole('group', { name: 'OpenRouter' })).toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'Claude Code' })).not.toBeInTheDocument()
  })

  it('selects the matching model after keyboard search', async () => {
    const onModelSelect = vi.fn()
    const user = userEvent.setup()
    render(
      <UserModelSelector
        purpose="chat"
        selectedModel="model-a"
        selectedProvider="openrouter"
        onModelSelect={onModelSelect}
      />,
    )

    await open(screen.getByRole('button', { name: 'Model A · OpenRouter' }))
    const search = screen.getByRole('combobox', { name: 'Search models' })
    await user.type(search, 'Model B')
    await user.keyboard('{Enter}')

    expect(onModelSelect).toHaveBeenCalledWith('model-b', 'openrouter')
    expect(screen.queryByRole('combobox', { name: 'Search models' })).not.toBeInTheDocument()
  })

  it('keeps the panel open and shows why a disabled model cannot be used', async () => {
    const reason = 'Chat needs a tool-loop model. Choose a Pi model.'
    pickerHost.base = makePicker({
      label: 'Select Model',
      modelName: undefined,
      sourceLabel: '',
      panelLabel: 'Select Model',
      groups: [
        group({
          source: 'agent:claude',
          label: 'Claude Code',
          isDefaultEndpoint: false,
          billing: 'login',
          models: [option({ source: 'agent:claude', id: 'claude-1', label: 'Claude', reason })],
        }),
      ],
    })
    const onModelSelect = vi.fn()
    const user = userEvent.setup()
    render(
      <UserModelSelector
        purpose="chat"
        selectedModel=""
        onModelSelect={onModelSelect}
      />,
    )

    await open(screen.getByRole('button', { name: 'Select Model' }))
    const disabled = screen.getByRole('option', { name: /Claude/ })
    expect(disabled).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByText(reason)).toBeVisible()
    await user.click(disabled)

    expect(onModelSelect).not.toHaveBeenCalled()
    expect(screen.getByRole('combobox', { name: 'Search models' })).toBeInTheDocument()
  })

  it('clears the search first and closes back to the trigger on Escape', async () => {
    const user = userEvent.setup()
    render(
      <UserModelSelector
        purpose="chat"
        selectedModel="model-a"
        selectedProvider="openrouter"
        onModelSelect={vi.fn()}
      />,
    )

    await open(screen.getByRole('button', { name: 'Model A · OpenRouter' }))
    const search = screen.getByRole('combobox', { name: 'Search models' })
    await user.type(search, 'Model B')
    await user.keyboard('{Escape}')

    expect(search).toHaveValue('')
    expect(search).toHaveFocus()
    expect(screen.getByRole('option', { name: 'Model B' })).toBeInTheDocument()

    await user.keyboard('{Escape}')

    expect(screen.queryByRole('combobox', { name: 'Search models' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Model A · OpenRouter' })).toHaveFocus()
  })

  it('shows the composer trigger with the model and its source', () => {
    render(
      <UserModelSelector
        purpose="chat"
        selectedModel="model-a"
        selectedProvider="openrouter"
        onModelSelect={vi.fn()}
        variant="composer"
      />,
    )

    const trigger = screen.getByRole('button', { name: 'Model A · OpenRouter' })
    expect(trigger).toHaveTextContent('Model A')
    expect(trigger).toHaveTextContent('OpenRouter')
    expect(trigger).toHaveClass('h-7')
  })

  it('shows the unavailable reason in destructive text in the composer trigger', () => {
    pickerHost.base = makePicker({
      label: 'Model unavailable',
      modelName: undefined,
      unavailable: 'Model unavailable',
      sourceLabel: 'OpenRouter',
      panelLabel: 'Model unavailable · OpenRouter',
    })
    render(
      <UserModelSelector
        purpose="chat"
        selectedModel="model-a"
        selectedProvider="openrouter"
        onModelSelect={vi.fn()}
        variant="composer"
      />,
    )

    const trigger = screen.getByRole('button', { name: 'Model unavailable · OpenRouter' })
    expect(trigger).toHaveTextContent('Model unavailable')
    expect(trigger).toHaveClass('text-destructive')
    expect(trigger).not.toHaveTextContent('OpenRouter')
  })

  it('includes the search field in the Tab cycle when trapping Tab', async () => {
    const user = userEvent.setup()
    render(
      <div role="dialog" aria-label="New note">
        <UserModelSelector
          purpose="chat"
          selectedModel="model-a"
          selectedProvider="openrouter"
          onModelSelect={vi.fn()}
          trapTab
        />
        <button>Next field</button>
      </div>,
    )

    const trigger = screen.getByRole('button', { name: 'Model A · OpenRouter' })
    await open(trigger)
    const search = screen.getByRole('combobox', { name: 'Search models' })
    expect(search).toHaveFocus()

    await user.tab()
    expect(screen.getByRole('button', { name: 'Manage models' })).toHaveFocus()
    await user.tab()
    expect(trigger).toHaveFocus()
    await user.tab()
    expect(search).toHaveFocus()
    expect(screen.getByRole('button', { name: 'Next field' })).not.toHaveFocus()
  })

  it('renders a non-interactive shell for width measurement', () => {
    render(
      <UserModelSelector
        purpose="chat"
        selectedModel="model-a"
        selectedProvider="openrouter"
        onModelSelect={vi.fn()}
        variant="header"
        measureOnly
      />,
    )

    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(screen.getByText('Model A')).toBeInTheDocument()
    expect(screen.queryByText('OpenRouter')).not.toBeInTheDocument()
  })

  it('labels the default endpoint, billing mode, default model and group reason', async () => {
    const retry = vi.fn()
    const reason = 'Start the Skiplec daemon to use this Provider.'
    pickerHost.base = makePicker({
      retry,
      groups: [
        group({
          models: [option({ id: 'model-a', label: 'Model A', isDefault: true, isSelected: true })],
        }),
        group({
          source: 'agent:claude',
          label: 'Claude Code',
          isDefaultEndpoint: false,
          billing: 'login',
          retryable: true,
          reason,
          models: [],
        }),
      ],
    })
    const user = userEvent.setup()
    render(
      <UserModelSelector
        purpose="chat"
        selectedModel="model-a"
        selectedProvider="openrouter"
        onModelSelect={vi.fn()}
      />,
    )

    await open(screen.getByRole('button', { name: 'Model A · OpenRouter' }))
    const listbox = screen.getByRole('listbox')

    expect(within(listbox).getByText('OpenRouter')).toBeVisible()
    expect(within(listbox).getByText('Default')).toBeVisible()
    expect(within(listbox).getByText('Billed by API usage')).toBeVisible()
    expect(within(listbox).getByText('Default model')).toBeVisible()
    expect(within(listbox).getByText('Claude Code')).toBeVisible()
    expect(within(listbox).getByText('Uses login quota')).toBeVisible()
    expect(within(listbox).getByText(reason)).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Check again' }))
    expect(retry).toHaveBeenCalledOnce()
  })

  it('shows the load failure with a retry action', async () => {
    const retry = vi.fn()
    pickerHost.base = makePicker({
      label: 'Select Model',
      modelName: undefined,
      sourceLabel: '',
      panelLabel: 'Select Model',
      status: 'failed',
      loadProblem: 'The model catalog is unavailable.',
      retry,
    })
    const user = userEvent.setup()
    render(
      <UserModelSelector purpose="chat" selectedModel="" onModelSelect={vi.fn()} />,
    )

    await open(screen.getByRole('button', { name: 'Select Model' }))
    expect(screen.getByRole('alert')).toHaveTextContent('The model catalog is unavailable.')
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(retry).toHaveBeenCalledOnce()
  })

  it('offers to clear the search when no model matches', async () => {
    const user = userEvent.setup()
    render(
      <UserModelSelector
        purpose="chat"
        selectedModel="model-a"
        selectedProvider="openrouter"
        onModelSelect={vi.fn()}
      />,
    )

    await open(screen.getByRole('button', { name: 'Model A · OpenRouter' }))
    const search = screen.getByRole('combobox', { name: 'Search models' })
    await user.type(search, 'does-not-exist')
    expect(screen.getByText('No models match your search.')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Clear search' }))

    expect(search).toHaveValue('')
    expect(screen.getByRole('option', { name: 'Model A' })).toBeInTheDocument()
  })
})
