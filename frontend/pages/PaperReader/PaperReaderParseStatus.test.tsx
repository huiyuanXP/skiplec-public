import { render, screen } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it, vi } from 'vitest'
import { createLocaleI18n, errorCases } from '@/test/localeI18n'
import { PaperParseFailure } from './PaperReaderParseStatus'

describe('PaperParseFailure', () => {
  it.each(errorCases)('shows parsing and retry errors in Chinese for %s', (message, expected) => {
    render(
      <I18nextProvider i18n={createLocaleI18n('zh')}>
        <PaperParseFailure error={message} retryError={message} onRetry={vi.fn()} />
      </I18nextProvider>,
    )
    expect(screen.getAllByText(expected)).toHaveLength(2)
    expect(screen.getByRole('button', { name: '重试' })).toBeEnabled()
  })
})
