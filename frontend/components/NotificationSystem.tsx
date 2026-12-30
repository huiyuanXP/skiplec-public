import React, { createContext, useContext, useState, useCallback, useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { explainError } from '@/lib/providerErrors'
import { cn } from '@/lib/utils'
import { controlIconButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'

type NotificationType = 'info' | 'success' | 'warning' | 'error' | 'progress'

interface NotificationData {
  id: string
  type: NotificationType
  title: string
  message: string
  fallbackStep?: string
  progress?: number
  taskId?: string
  shortId?: string
  timestamp: Date
  autoClose?: boolean
  duration?: number
  /** One inline button (for example Undo); the notification closes when it is clicked. */
  action?: NotificationAction
}

export interface NotificationAction {
  label: string
  onClick: () => void | Promise<void>
}

interface NotificationContextType {
  notifications: NotificationData[]
  addNotification: (notification: Omit<NotificationData, 'id' | 'timestamp'>) => string
  updateNotification: (id: string, updates: Partial<NotificationData>) => void
  removeNotification: (id: string) => void
  clearAllNotifications: () => void
}

const NotificationContext = createContext<NotificationContextType | undefined>(undefined)

export function useNotifications(): NotificationContextType {
  const context = useContext(NotificationContext)
  if (!context) {
    throw new Error('useNotifications must be used within a NotificationProvider')
  }
  return context
}

function generateId(): string {
  return Math.random().toString(36).substring(2, 11)
}

export function NotificationProvider({ children }: { children: React.ReactNode }): JSX.Element {
  const [notifications, setNotifications] = useState<NotificationData[]>([])

  const addNotification = useCallback((notification: Omit<NotificationData, 'id' | 'timestamp'>): string => {
    const id = generateId()
    const shouldAutoClose = notification.type !== 'error' && notification.type !== 'progress'

    const newNotification: NotificationData = {
      ...notification,
      id,
      timestamp: new Date(),
      autoClose: notification.autoClose ?? shouldAutoClose,
      duration: notification.duration ?? 5000,
    }

    setNotifications((prev) => [...prev, newNotification])
    return id
  }, [])

  const updateNotification = useCallback((id: string, updates: Partial<NotificationData>): void => {
    setNotifications((prev) => prev.map((n) => (n.id === id ? { ...n, ...updates } : n)))
  }, [])

  const removeNotification = useCallback((id: string): void => {
    setNotifications((prev) => prev.filter((n) => n.id !== id))
  }, [])

  const clearAllNotifications = useCallback((): void => {
    setNotifications([])
  }, [])

  return (
    <NotificationContext.Provider
      value={{
        notifications,
        addNotification,
        updateNotification,
        removeNotification,
        clearAllNotifications,
      }}
    >
      {children}
    </NotificationContext.Provider>
  )
}

// Style configuration for notification types
const NOTIFICATION_STYLES: Record<NotificationType, { bg: string; text: string; iconColor: string }> = {
  success: {
    bg: 'bg-popover ring-1 ring-border',
    text: 'text-foreground',
    iconColor: 'text-foreground',
  },
  error: {
    bg: 'bg-popover ring-1 ring-destructive/40',
    text: 'text-foreground',
    iconColor: 'text-destructive',
  },
  warning: {
    bg: 'bg-popover ring-1 ring-border',
    text: 'text-foreground',
    iconColor: 'text-muted-foreground',
  },
  progress: {
    bg: 'bg-popover ring-1 ring-border',
    text: 'text-foreground',
    iconColor: 'text-muted-foreground',
  },
  info: {
    bg: 'bg-popover ring-1 ring-border',
    text: 'text-foreground',
    iconColor: 'text-muted-foreground',
  },
}

interface NotificationItemProps {
  notification: NotificationData
  onClose: () => void
}

function NotificationItem({ notification: { message, ...notification }, onClose }: NotificationItemProps): JSX.Element {
  const { t } = useTranslation()
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  const clearTimer = useCallback((): void => {
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  const startTimer = useCallback((): void => {
    clearTimer()
    if (notification.autoClose) {
      timerRef.current = setTimeout(() => {
        onCloseRef.current()
      }, notification.duration ?? 5000)
    }
  }, [clearTimer, notification.autoClose, notification.duration])

  useEffect(() => {
    startTimer()
    return () => clearTimer()
  }, [startTimer, clearTimer])

  const styles = NOTIFICATION_STYLES[notification.type]

  function renderIcon(): JSX.Element {
    const iconClass = `w-5 h-5 ${styles.iconColor}`

    switch (notification.type) {
      case 'success':
        return (
          <svg className={iconClass} fill="currentColor" viewBox="0 0 20 20">
            <path
              fillRule="evenodd"
              d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z"
              clipRule="evenodd"
            />
          </svg>
        )
      case 'error':
        return (
          <svg className={iconClass} fill="currentColor" viewBox="0 0 20 20">
            <path
              fillRule="evenodd"
              d="M10 18a8 8 0 100-16 8 8 0 000 16zM8.707 7.293a1 1 0 00-1.414 1.414L8.586 10l-1.293 1.293a1 1 0 101.414 1.414L10 11.414l1.293 1.293a1 1 0 001.414-1.414L11.414 10l1.293-1.293a1 1 0 00-1.414-1.414L10 8.586 8.707 7.293z"
              clipRule="evenodd"
            />
          </svg>
        )
      case 'warning':
        return (
          <svg className={iconClass} fill="currentColor" viewBox="0 0 20 20">
            <path
              fillRule="evenodd"
              d="M8.257 3.099c.765-1.36 2.722-1.36 3.486 0l5.58 9.92c.75 1.334-.213 2.98-1.742 2.98H4.42c-1.53 0-2.493-1.646-1.743-2.98l5.58-9.92zM11 13a1 1 0 11-2 0 1 1 0 012 0zm-1-8a1 1 0 00-1 1v3a1 1 0 002 0V6a1 1 0 00-1-1z"
              clipRule="evenodd"
            />
          </svg>
        )
      case 'progress':
        return (
          <span className="flex items-center gap-1">
            <span className="size-1.5 rounded-full bg-current animate-bounce [animation-delay:-0.3s]" />
            <span className="size-1.5 rounded-full bg-current animate-bounce [animation-delay:-0.15s]" />
            <span className="size-1.5 rounded-full bg-current animate-bounce" />
          </span>
        )
      default:
        return (
          <svg className={iconClass} fill="currentColor" viewBox="0 0 20 20">
            <path
              fillRule="evenodd"
              d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a1 1 0 000 2v3a1 1 0 001 1h1a1 1 0 100-2v-3a1 1 0 00-1-1H9z"
              clipRule="evenodd"
            />
          </svg>
        )
    }
  }

  return (
    <div
      className={`${styles.bg} rounded-lg p-4 shadow-lg transition-all duration-300`}
      onMouseEnter={clearTimer}
      onMouseLeave={startTimer}
    >
      <div className="flex items-start">
        <div className="flex-shrink-0">{renderIcon()}</div>
        <div className="ml-3 flex-1 min-w-0">
          <h4 className={`text-sm font-medium ${styles.text}`}>{notification.title}</h4>
          <div className={`mt-1 text-sm ${styles.text}`}>
            <p className="break-words">
              {notification.type === 'error' ? explainError(message, t, notification.fallbackStep) : message}
            </p>
            {notification.action && (
              <button
                type="button"
                onClick={() => {
                  const { onClick } = notification.action as NotificationAction
                  onClose()
                  void onClick()
                }}
                className="mt-2 rounded-md px-1 text-sm font-medium text-foreground underline underline-offset-2 hover:bg-foreground/[0.06]"
              >
                {notification.action.label}
              </button>
            )}
            {notification.shortId && (
              <p className="mt-1">
                <strong>{t('Task ID')}:</strong> {notification.shortId}
              </p>
            )}
            {notification.progress !== undefined && (
              <div className="mt-2">
                <div className="mb-1 flex justify-between text-xs opacity-70">
                  <span>{t('Progress')}</span>
                  <span>{notification.progress}%</span>
                </div>
                <div className="h-2 w-full rounded-full bg-foreground/10">
                  <div
                    className="h-2 rounded-full bg-foreground/70 transition-all duration-300"
                    style={{ width: `${notification.progress}%` }}
                  />
                </div>
              </div>
            )}
          </div>
        </div>
        <div className="ml-4 flex-shrink-0">
          <Tooltip>
            <button type="button" onClick={onClose} className={cn(controlIconButton, 'size-7')} aria-label={t('Close')}>
              <svg className="h-4 w-4" fill="currentColor" viewBox="0 0 20 20">
                <path
                  fillRule="evenodd"
                  d="M4.293 4.293a1 1 0 011.414 0L10 8.586l4.293-4.293a1 1 0 111.414 1.414L11.414 10l4.293 4.293a1 1 0 01-1.414 1.414L10 11.414l-4.293 4.293a1 1 0 01-1.414-1.414L8.586 10 4.293 5.707a1 1 0 010-1.414z"
                  clipRule="evenodd"
                />
              </svg>
            </button>
          </Tooltip>
        </div>
      </div>
    </div>
  )
}

export function NotificationContainer(): JSX.Element {
  const { notifications, removeNotification } = useNotifications()

  if (typeof document === 'undefined') return <></>

  // Portalled to body so notifications share the stacking level of dialog portals
  // and their Undo action stays clickable while a dialog is open.
  // On desktop they start below the 40px app bar, whose right-hand controls stay reachable.
  return createPortal(
    <div
      aria-live="polite"
      className="fixed right-4 top-4 z-[60] max-h-[calc(100dvh-2rem)] lg:top-12 lg:max-h-[calc(100dvh-4rem)] w-[min(24rem,100vw-2rem)] space-y-2 overflow-y-auto p-1 empty:hidden"
    >
      {notifications.map((notification) => (
        <NotificationItem
          key={notification.id}
          notification={notification}
          onClose={() => removeNotification(notification.id)}
        />
      ))}
    </div>,
    document.body,
  )
}

interface TaskNotificationActions {
  notifyInfo: (title: string, message: string, autoClose?: boolean) => string
  notifySuccess: (title: string, message: string, autoClose?: boolean, action?: NotificationAction) => string
  notifyError: (
    title: string,
    message: string,
    autoClose?: boolean,
    action?: NotificationAction,
    fallbackStep?: string,
  ) => string
  removeNotification: (id: string) => void
}

export function useTaskNotifications(): TaskNotificationActions {
  const { addNotification, removeNotification } = useNotifications()

  const notifyInfo = useCallback(
    (title: string, message: string, autoClose = true): string => {
      return addNotification({ type: 'info', title, message, autoClose })
    },
    [addNotification],
  )

  const notifySuccess = useCallback(
    (title: string, message: string, autoClose = true, action?: NotificationAction): string => {
      return addNotification({ type: 'success', title, message, autoClose, duration: action ? 8000 : 5000, action })
    },
    [addNotification],
  )

  const notifyError = useCallback(
    (title: string, message: string, autoClose = false, action?: NotificationAction, fallbackStep?: string): string => {
      return addNotification({ type: 'error', title, message, autoClose, action, fallbackStep })
    },
    [addNotification],
  )

  return {
    notifyInfo,
    notifySuccess,
    notifyError,
    removeNotification,
  }
}
