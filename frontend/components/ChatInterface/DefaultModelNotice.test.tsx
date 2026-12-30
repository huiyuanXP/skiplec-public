import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { setTestLanguage } from '@/test/localeI18n'
import { DefaultModelNotice } from '../DefaultModelNotice'

vi.mock('react-i18next', () => import('@/test/localeI18n'))
const useDefaults = vi.fn()
vi.mock('../../contexts/ModelDefaultsContext', () => ({ useOptionalModelDefaults: () => useDefaults() }))

describe('DefaultModelNotice', () => {
  it('shows the failure until retry succeeds and disables repeated retries while loading', async () => {
    setTestLanguage('zh')
    const user = userEvent.setup()
    const refreshDefaults = vi.fn()
    const failure = { defaults: null, loading: false, error: 'Failed to fetch', refreshDefaults }
    useDefaults.mockReturnValue({ defaults: null, loading: true, error: null })
    const { rerender } = render(<DefaultModelNotice model="" />)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    useDefaults.mockReturnValue(failure)
    rerender(<DefaultModelNotice model="" />)
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('没有读到你的默认模型。网络请求失败。')
    expect(alert).toHaveTextContent('选择一个模型，或重试。')
    await user.click(screen.getByRole('button', { name: '重试' }))
    expect(refreshDefaults).toHaveBeenCalledTimes(1)

    useDefaults.mockReturnValue({ ...failure, loading: true })
    rerender(<DefaultModelNotice model="" />)
    expect(screen.getByRole('button', { name: '重试' })).toBeDisabled()

    useDefaults.mockReturnValue({ defaults: {}, loading: false, error: null })
    rerender(<DefaultModelNotice model="" />)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('keeps the notice hidden with a manual selection or previously loaded defaults', () => {
    const failure = { defaults: null, loading: false, error: 'Failed to fetch' }
    useDefaults.mockReturnValue(failure)
    const { rerender } = render(<DefaultModelNotice model="chosen" />)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    useDefaults.mockReturnValue({ ...failure, defaults: {} })
    rerender(<DefaultModelNotice model="" />)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
