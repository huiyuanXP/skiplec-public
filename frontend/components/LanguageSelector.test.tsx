import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { LanguageSelector } from './LanguageSelector'

// Mock react-i18next
const mockChangeLanguage = vi.fn()
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: {
      language: 'en',
      resolvedLanguage: 'en',
      changeLanguage: mockChangeLanguage,
    },
  }),
}))

// Mock lucide-react
vi.mock('lucide-react', () => ({
  LanguagesIcon: () => <span data-testid="languages-icon" />,
}))

describe('LanguageSelector', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('should render the language selector button', () => {
    render(<LanguageSelector />)

    const button = screen.getByRole('button')
    expect(button).toBeInTheDocument()
  })

  it('should display EN when language is English', () => {
    render(<LanguageSelector />)

    expect(screen.getByText('EN')).toBeInTheDocument()
  })

  it('should render the languages icon', () => {
    render(<LanguageSelector />)

    expect(screen.getByTestId('languages-icon')).toBeInTheDocument()
  })

  it('should toggle to Chinese when clicked while in English', async () => {
    const user = userEvent.setup()
    render(<LanguageSelector />)

    const button = screen.getByRole('button')
    await user.click(button)

    expect(mockChangeLanguage).toHaveBeenCalledWith('zh')
  })

  it('names the button with the language it switches to', () => {
    render(<LanguageSelector />)

    expect(screen.getByRole('button', { name: 'Switch to Chinese' })).toBeInTheDocument()
  })
})

describe('LanguageSelector toggle behavior', () => {
  it('should call changeLanguage with zh when current language is en', async () => {
    const user = userEvent.setup()
    render(<LanguageSelector />)

    await user.click(screen.getByRole('button'))

    expect(mockChangeLanguage).toHaveBeenCalledWith('zh')
  })
})
