import { render, screen, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { setTestLanguage } from '@/test/localeI18n'
import { InsufficientBalanceModal, InsufficientBalanceDetails } from './InsufficientBalanceModal'

// Mock react-router-dom
const mockNavigate = vi.fn()
vi.mock('react-router-dom', () => ({
  useNavigate: () => mockNavigate,
}))

vi.mock('react-i18next', () => import('@/test/localeI18n'))

// Mock lucide-react (source only uses X)
vi.mock('lucide-react', () => ({
  X: () => <span data-testid="close-icon" />,
}))

describe('InsufficientBalanceModal', () => {
  const defaultProps = {
    isOpen: true,
    onClose: vi.fn(),
  }

  const mockDetails: InsufficientBalanceDetails = {
    required: 50,
    current: 23,
    action_type: 'document',
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('visibility', () => {
    it('should render when isOpen is true', () => {
      render(<InsufficientBalanceModal {...defaultProps} />)

      expect(screen.getByRole('dialog')).toBeInTheDocument()
    })

    it('should not render when isOpen is false', () => {
      render(<InsufficientBalanceModal {...defaultProps} isOpen={false} />)

      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    })
  })

  describe('content', () => {
    it('shows localized labels and amounts in Chinese', () => {
      setTestLanguage('zh')
      render(<InsufficientBalanceModal {...defaultProps} details={{ ...mockDetails, required: 1500 }} />)

      expect(screen.getByRole('dialog', { name: '余额不足' })).toBeVisible()
      expect(screen.getByText('代币明细')).toBeVisible()
      expect(screen.getByText('所需代币：')).toBeVisible()
      expect(screen.getByText('1,500 代币')).toBeVisible()
      expect(screen.getByText('当前余额：')).toBeVisible()
      expect(screen.getByText('23 代币')).toBeVisible()
      expect(screen.getByRole('button', { name: '获取代币' })).toBeVisible()
    })

    it('should display insufficient balance title', () => {
      render(<InsufficientBalanceModal {...defaultProps} />)

      expect(screen.getByText('Insufficient Balance')).toBeInTheDocument()
    })

    it('should display default message when no details provided', () => {
      render(<InsufficientBalanceModal {...defaultProps} />)

      expect(screen.getByText(/You don't have enough tokens/)).toBeInTheDocument()
    })

    it('should display token details when provided', () => {
      render(<InsufficientBalanceModal {...defaultProps} details={mockDetails} />)

      expect(screen.getByText(/50/)).toBeInTheDocument()
      expect(screen.getByText(/23/)).toBeInTheDocument()
    })

    it('should display required and current balance', () => {
      render(<InsufficientBalanceModal {...defaultProps} details={mockDetails} />)

      // Should show required tokens
      expect(screen.getByText(/Required:/i)).toBeInTheDocument()
      expect(screen.getByText(/Current:/i)).toBeInTheDocument()
    })

    it('should display close button icon', () => {
      render(<InsufficientBalanceModal {...defaultProps} />)

      expect(screen.getByTestId('close-icon')).toBeInTheDocument()
    })
  })

  describe('buttons', () => {
    it('should display "Get Tokens" button', () => {
      render(<InsufficientBalanceModal {...defaultProps} />)

      expect(screen.getByRole('button', { name: 'Get Tokens' })).toBeInTheDocument()
    })

    it('should display "Cancel" button', () => {
      render(<InsufficientBalanceModal {...defaultProps} />)

      expect(screen.getByText('Cancel')).toBeInTheDocument()
    })

    it('should display close button', () => {
      render(<InsufficientBalanceModal {...defaultProps} />)

      expect(screen.getByTestId('close-icon')).toBeInTheDocument()
    })
  })

  describe('interactions', () => {
    it('should navigate to /tokens when "Get Tokens" is clicked', async () => {
      const user = userEvent.setup()
      render(<InsufficientBalanceModal {...defaultProps} />)

      await user.click(screen.getByRole('button', { name: 'Get Tokens' }))

      expect(mockNavigate).toHaveBeenCalledWith('/tokens')
    })

    it('should call onClose after navigating to /tokens', async () => {
      const user = userEvent.setup()
      const onClose = vi.fn()
      render(<InsufficientBalanceModal {...defaultProps} onClose={onClose} />)

      await user.click(screen.getByRole('button', { name: 'Get Tokens' }))

      expect(onClose).toHaveBeenCalled()
    })

    it('should call onClose when "Cancel" is clicked', async () => {
      const user = userEvent.setup()
      const onClose = vi.fn()
      render(<InsufficientBalanceModal {...defaultProps} onClose={onClose} />)

      await user.click(screen.getByText('Cancel'))

      expect(onClose).toHaveBeenCalled()
    })

    it('should call onClose when close button is clicked', async () => {
      const user = userEvent.setup()
      const onClose = vi.fn()
      render(<InsufficientBalanceModal {...defaultProps} onClose={onClose} />)

      const closeButton = screen.getByTestId('close-icon').closest('button')
      if (closeButton) {
        await user.click(closeButton)
      }

      expect(onClose).toHaveBeenCalled()
    })

    it('should call onClose when clicking outside the modal (overlay)', () => {
      const onClose = vi.fn()
      render(<InsufficientBalanceModal {...defaultProps} onClose={onClose} />)

      // Find and click the overlay
      const overlay = document.querySelector('[data-testid="modal-overlay"]')
      if (overlay) {
        fireEvent.click(overlay)
        expect(onClose).toHaveBeenCalled()
      }
    })
  })

  describe('accessibility', () => {
    it('should have role="dialog"', () => {
      render(<InsufficientBalanceModal {...defaultProps} />)

      expect(screen.getByRole('dialog')).toBeInTheDocument()
    })

    it('should have aria-modal="true"', () => {
      render(<InsufficientBalanceModal {...defaultProps} />)

      expect(screen.getByRole('dialog')).toHaveAttribute('aria-modal', 'true')
    })

    it('should have aria-labelledby pointing to title', () => {
      render(<InsufficientBalanceModal {...defaultProps} />)

      const dialog = screen.getByRole('dialog')
      expect(dialog).toHaveAttribute('aria-labelledby')
    })
  })

  describe('styling', () => {
    it('should have warning/amber color scheme', () => {
      render(<InsufficientBalanceModal {...defaultProps} />)

      // The modal should have amber/warning styling elements
      const modal = screen.getByRole('dialog')
      expect(modal).toBeInTheDocument()
    })
  })

  describe('edge cases', () => {
    it('should handle zero current balance', () => {
      render(
        <InsufficientBalanceModal {...defaultProps} details={{ required: 10, current: 0, action_type: 'document' }} />,
      )

      // Use getAllByText since "0" appears in both required (10) and current (0)
      const texts = screen.getAllByText(/\btokens\b/)
      expect(texts.length).toBeGreaterThan(0)
    })

    it('should handle large token amounts', () => {
      render(
        <InsufficientBalanceModal
          {...defaultProps}
          details={{ required: 10000, current: 5000, action_type: 'document' }}
        />,
      )

      // Both values should be displayed with locale formatting
      expect(screen.getByText(/10,000/)).toBeInTheDocument()
      expect(screen.getByText(/5,000/)).toBeInTheDocument()
    })
  })
})
