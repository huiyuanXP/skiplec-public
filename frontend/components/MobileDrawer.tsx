import { useEffect } from 'react'
import { cn } from '@/lib/utils'

interface MobileDrawerProps {
  readonly isOpen: boolean
  readonly onClose: () => void
  readonly side?: 'left' | 'right'
  readonly children: React.ReactNode
  readonly className?: string
  readonly ariaLabel?: string
}

export function MobileDrawer({ isOpen, onClose, side = 'left', children, className, ariaLabel }: MobileDrawerProps) {
  // Lock body scroll while open (prevents iOS Safari background scrolling)
  useEffect(() => {
    if (isOpen) {
      document.body.style.overflow = 'hidden'
    } else {
      document.body.style.overflow = ''
    }
    return () => {
      document.body.style.overflow = ''
    }
  }, [isOpen])

  // Close on Escape
  useEffect(() => {
    if (!isOpen) return
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !document.querySelector('dialog[open]')) onClose()
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [isOpen, onClose])

  return (
    <div
      className={cn('fixed inset-0 z-50', isOpen ? 'visible' : 'invisible pointer-events-none')}
      aria-hidden={!isOpen}
    >
      {/* Backdrop */}
      <div
        className={cn(
          'absolute inset-0 bg-black/40 transition-opacity duration-300',
          isOpen ? 'opacity-100' : 'opacity-0',
        )}
        onClick={onClose}
        aria-hidden="true"
      />

      {/* Panel */}
      <div
        role="dialog"
        aria-modal={isOpen || undefined}
        aria-label={ariaLabel}
        className={cn(
          'absolute top-0 bottom-0 flex flex-col bg-background shadow-lg ring-1 ring-border transition-transform duration-300 ease-out',
          side === 'left' ? 'left-0' : 'right-0',
          side === 'left'
            ? isOpen
              ? 'translate-x-0'
              : '-translate-x-full'
            : isOpen
              ? 'translate-x-0'
              : 'translate-x-full',
          className,
        )}
      >
        {children}
      </div>
    </div>
  )
}
