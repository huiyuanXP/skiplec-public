import { setTestLanguage, testChineseErrors, testLocale } from '@/test/localeI18n'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  NotificationProvider,
  NotificationContainer,
  useNotifications,
  useTaskNotifications,
  type NotificationAction,
} from './NotificationSystem'
import { explainFailure } from '@/lib/providerErrors'

// Mock react-i18next
vi.mock('react-i18next', () => ({
  useTranslation: () => testLocale ?? ({
    t: (key: string, params?: Record<string, unknown>) => {
      if (params) {
        return `${key} ${JSON.stringify(params)}`
      }
      return key
    },
  }),
}))

// Test component that exposes notification context
function TestConsumer() {
  const { notifications, addNotification, removeNotification, clearAllNotifications } = useNotifications()

  return (
    <div>
      <span data-testid="notification-count">{notifications.length}</span>
      <button
        data-testid="add-info"
        onClick={() => addNotification({ type: 'info', title: 'Info', message: 'Info message' })}
      >
        Add Info
      </button>
      <button
        data-testid="add-error"
        onClick={() => addNotification({ type: 'error', title: 'Error', message: 'Error message' })}
      >
        Add Error
      </button>
      <button
        data-testid="add-success"
        onClick={() => addNotification({ type: 'success', title: 'Success', message: 'Success message' })}
      >
        Add Success
      </button>
      <button
        data-testid="add-progress"
        onClick={() =>
          addNotification({
            type: 'progress',
            title: 'Progress',
            message: 'Processing',
            progress: 50,
          })
        }
      >
        Add Progress
      </button>
      <button data-testid="clear-all" onClick={clearAllNotifications}>
        Clear All
      </button>
      {notifications.map((n) => (
        <div key={n.id} data-testid={`notification-${n.type}`}>
          <span>{n.title}</span>
          <button data-testid={`remove-${n.id}`} onClick={() => removeNotification(n.id)}>
            Remove
          </button>
        </div>
      ))}
    </div>
  )
}

// Test component for task notifications
function TaskNotificationConsumer({ message = 'Error Message', action, fallbackStep }: {
  message?: string
  action?: NotificationAction
  fallbackStep?: string
}) {
  const { notifyInfo, notifySuccess, notifyError } = useTaskNotifications()

  return (
    <div>
      <button data-testid="notify-info" onClick={() => notifyInfo('Info Title', 'Info Message')}>
        Notify Info
      </button>
      <button data-testid="notify-success" onClick={() => notifySuccess('Success Title', 'Success Message')}>
        Notify Success
      </button>
      <button data-testid="notify-error" onClick={() => notifyError('Error Title', message, false, action, fallbackStep)}>
        Notify Error
      </button>
    </div>
  )
}

describe('NotificationProvider', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('should provide notification context to children', () => {
    render(
      <NotificationProvider>
        <TestConsumer />
      </NotificationProvider>,
    )

    expect(screen.getByTestId('notification-count')).toHaveTextContent('0')
  })

  it('should add notifications', async () => {
    const user = userEvent.setup()
    render(
      <NotificationProvider>
        <TestConsumer />
      </NotificationProvider>,
    )

    await user.click(screen.getByTestId('add-info'))

    expect(screen.getByTestId('notification-count')).toHaveTextContent('1')
    expect(screen.getByTestId('notification-info')).toBeInTheDocument()
  })

  it('should add different types of notifications', async () => {
    const user = userEvent.setup()
    render(
      <NotificationProvider>
        <TestConsumer />
      </NotificationProvider>,
    )

    await user.click(screen.getByTestId('add-info'))
    await user.click(screen.getByTestId('add-error'))
    await user.click(screen.getByTestId('add-success'))

    expect(screen.getByTestId('notification-count')).toHaveTextContent('3')
    expect(screen.getByTestId('notification-info')).toBeInTheDocument()
    expect(screen.getByTestId('notification-error')).toBeInTheDocument()
    expect(screen.getByTestId('notification-success')).toBeInTheDocument()
  })

  it('should remove notifications', async () => {
    const user = userEvent.setup()
    render(
      <NotificationProvider>
        <TestConsumer />
      </NotificationProvider>,
    )

    await user.click(screen.getByTestId('add-info'))
    expect(screen.getByTestId('notification-count')).toHaveTextContent('1')

    // Get the remove button for the notification
    const removeButton = screen.getByText('Remove')
    await user.click(removeButton)

    expect(screen.getByTestId('notification-count')).toHaveTextContent('0')
  })

  it('should clear all notifications', async () => {
    const user = userEvent.setup()
    render(
      <NotificationProvider>
        <TestConsumer />
      </NotificationProvider>,
    )

    await user.click(screen.getByTestId('add-info'))
    await user.click(screen.getByTestId('add-error'))
    expect(screen.getByTestId('notification-count')).toHaveTextContent('2')

    await user.click(screen.getByTestId('clear-all'))
    expect(screen.getByTestId('notification-count')).toHaveTextContent('0')
  })

  it('should add progress notification with progress value', async () => {
    const user = userEvent.setup()
    render(
      <NotificationProvider>
        <TestConsumer />
      </NotificationProvider>,
    )

    await user.click(screen.getByTestId('add-progress'))

    expect(screen.getByTestId('notification-progress')).toBeInTheDocument()
  })
})

describe('useNotifications hook', () => {
  it('should throw error when used outside provider', () => {
    // eslint-disable-next-line @typescript-eslint/no-empty-function
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    expect(() => {
      render(<TestConsumer />)
    }).toThrow('useNotifications must be used within a NotificationProvider')

    consoleError.mockRestore()
  })
})

describe('NotificationContainer', () => {
  it('should render notifications', async () => {
    const user = userEvent.setup()
    render(
      <NotificationProvider>
        <TestConsumer />
        <NotificationContainer />
      </NotificationProvider>,
    )

    await user.click(screen.getByTestId('add-info'))

    // The container should render the notification with title and message
    // Use getAllByText since there might be multiple elements
    expect(screen.getAllByText('Info').length).toBeGreaterThan(0)
    expect(screen.getByText('Info message')).toBeInTheDocument()
  })

  it('starts below the desktop app bar so its controls stay clickable', () => {
    render(
      <NotificationProvider>
        <NotificationContainer />
      </NotificationProvider>,
    )
    expect(document.querySelector('[aria-live="polite"]')).toHaveClass('top-4', 'lg:top-12')
  })

  it('should render multiple notifications', async () => {
    const user = userEvent.setup()
    render(
      <NotificationProvider>
        <TestConsumer />
        <NotificationContainer />
      </NotificationProvider>,
    )

    await user.click(screen.getByTestId('add-info'))
    await user.click(screen.getByTestId('add-success'))

    // Use getAllByText since there might be multiple elements with same text
    expect(screen.getAllByText('Info').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Success').length).toBeGreaterThan(0)
  })
})

describe('useTaskNotifications hook', () => {
  it('should provide task notification functions', () => {
    render(
      <NotificationProvider>
        <TaskNotificationConsumer />
      </NotificationProvider>,
    )

    expect(screen.getByTestId('notify-info')).toBeInTheDocument()
    expect(screen.getByTestId('notify-success')).toBeInTheDocument()
    expect(screen.getByTestId('notify-error')).toBeInTheDocument()
  })

  it('should show info notification', async () => {
    const user = userEvent.setup()
    render(
      <NotificationProvider>
        <TaskNotificationConsumer />
        <NotificationContainer />
      </NotificationProvider>,
    )

    await user.click(screen.getByTestId('notify-info'))

    expect(screen.getByText('Info Title')).toBeInTheDocument()
  })

  it('should show success notification', async () => {
    const user = userEvent.setup()
    render(
      <NotificationProvider>
        <TaskNotificationConsumer />
        <NotificationContainer />
      </NotificationProvider>,
    )

    await user.click(screen.getByTestId('notify-success'))

    expect(screen.getByText('Success Title')).toBeInTheDocument()
  })

  testChineseErrors('explains an error notification', async (message, expected) => {
    render(
      <NotificationProvider>
        <TaskNotificationConsumer message={message} />
        <NotificationContainer />
      </NotificationProvider>,
    )
    await userEvent.click(screen.getByTestId('notify-error'))
    expect(screen.getByText(expected)).toBeVisible()
  })

  it.each([
    ['zh', '服务超时停止', '服务超时停止。请稍后重试。'],
    ['en', 'Service timed out', 'Service timed out. Try again in a moment.'],
    ['zh', 'Invalid or expired token', '登录凭证无效或已过期。请重新登录。'],
    ['en', 'Invalid or expired token', 'Invalid or expired token. Sign in again.'],
  ] as const)('uses a fallback only if %s has no step for %s', async (language, message, expected) => {
    setTestLanguage(language)
    render(
      <NotificationProvider>
        <TaskNotificationConsumer message={message} fallbackStep="Try again in a moment." />
        <NotificationContainer />
      </NotificationProvider>,
    )
    await userEvent.click(screen.getByTestId('notify-error'))
    expect(screen.getByText(expected)).toBeVisible()
  })

  it('shows a failed highlight undo once, its next step and the Retry action', async () => {
    setTestLanguage('zh')
    const onClick = vi.fn()
    const message = explainFailure('Failed to undo the highlight change', new Error('Failed to fetch'), testLocale!.t)
    render(
      <NotificationProvider>
        <TaskNotificationConsumer message={message} action={{ label: '重试', onClick }} fallbackStep="Try again in a moment." />
        <NotificationContainer />
      </NotificationProvider>,
    )
    await userEvent.click(screen.getByTestId('notify-error'))
    expect(screen.getByText('撤销高亮改动失败。网络请求失败。请检查网络连接后重试。')).toBeVisible()
    await userEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(onClick).toHaveBeenCalledOnce()
  })

  it('shows a provider login failure and the sign-in step once', async () => {
    setTestLanguage('zh')
    render(
      <NotificationProvider>
        <TaskNotificationConsumer message="Agent Provider 'codex' rejected its local login: not logged in" />
        <NotificationContainer />
      </NotificationProvider>,
    )
    await userEvent.click(screen.getByTestId('notify-error'))
    expect(screen.getByText('Agent Provider“codex”本地登录失败：not logged in。请重新登录。')).toBeVisible()
  })

  it('should show error notification', async () => {
    const user = userEvent.setup()
    render(
      <NotificationProvider>
        <TaskNotificationConsumer />
        <NotificationContainer />
      </NotificationProvider>,
    )

    await user.click(screen.getByTestId('notify-error'))

    expect(screen.getByText('Error Title')).toBeInTheDocument()
  })
})

describe('notification action', () => {
  function ActionConsumer({ onUndo }: { onUndo: () => void }) {
    const { notifySuccess } = useTaskNotifications()
    return (
      <button
        data-testid="notify-undo"
        onClick={() => notifySuccess('Moved', 'Gone for now', true, { label: 'Undo', onClick: onUndo })}
      >
        Notify
      </button>
    )
  }

  it('runs the action once and closes the notification', async () => {
    const onUndo = vi.fn()
    const user = userEvent.setup()
    render(
      <NotificationProvider>
        <ActionConsumer onUndo={onUndo} />
        <NotificationContainer />
      </NotificationProvider>,
    )

    await user.click(screen.getByTestId('notify-undo'))
    await user.click(screen.getByRole('button', { name: 'Undo' }))

    expect(onUndo).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('Moved')).not.toBeInTheDocument()
  })

  it('shows no action button when none is given', async () => {
    const user = userEvent.setup()
    render(
      <NotificationProvider>
        <TaskNotificationConsumer />
        <NotificationContainer />
      </NotificationProvider>,
    )

    await user.click(screen.getByTestId('notify-success'))

    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument()
  })
})
