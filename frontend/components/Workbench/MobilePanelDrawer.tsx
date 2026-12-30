import { useEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'
import { controlIconButton, controlSegmentButton, controlSegmentTrack } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { MobileDrawer } from '../MobileDrawer'
import type { PanelDefinition } from './panelTypes'
import type { PanelId } from './workbenchLayout'

interface MobilePanelDrawerProps {
  panels: PanelDefinition[]
  /** The panel shown in the drawer; `null` closes it. */
  activePanel: PanelId | null
  onSelect: (panel: PanelId) => void
  onClose: () => void
}

/**
 * Small screens show one panel at a time in a drawer; the icon strip at its top switches panels.
 * The desktop layout state does not apply here.
 */
export function MobilePanelDrawer({ panels, activePanel, onSelect, onClose }: MobilePanelDrawerProps): JSX.Element {
  const { t } = useTranslation()
  /** A touch pointer gets no hover hint, so tapping a disabled panel says why in the drawer. */
  const [notice, setNotice] = useState<string | null>(null)
  const shownBefore = useRef(new Set<PanelId>())
  if (activePanel) shownBefore.current.add(activePanel)
  const availability = panels.map((panel) => `${panel.id}:${panel.disabled ? panel.disabledReason ?? '' : ''}`).join('|')

  // A reason shown for one tap must not outlive the drawer, the panel choice or the panel's availability.
  useEffect(() => {
    setNotice(null)
  }, [activePanel, availability])

  const close = () => {
    setNotice(null)
    onClose()
  }

  const active = panels.find((panel) => panel.id === activePanel)
  const fromLeft = active?.placement === 'left'
  const mounted = panels.filter(
    (panel) => panel.id === activePanel || (panel.keepAlive && shownBefore.current.has(panel.id)),
  )

  return (
    <MobileDrawer
      isOpen={activePanel !== null}
      onClose={close}
      side={fromLeft ? 'left' : 'right'}
      className={fromLeft ? 'w-[90vw] max-w-[420px]' : 'w-full'}
      ariaLabel={active?.label ?? t('Panels')}
    >
      <div className="flex items-center gap-2 border-b border-border p-2">
        <div className={cn(controlSegmentTrack, 'flex-1')}>
          {panels.map(({ id, label, icon: Icon, disabled, disabledReason }) => (
            <Tooltip key={id} hint={disabled ? disabledReason : undefined}>
              <button
                type="button"
                aria-label={label}
                aria-pressed={id === activePanel}
                aria-disabled={disabled || undefined}
                onClick={() => {
                  if (disabled) {
                    setNotice(disabledReason ?? null)
                    return
                  }
                  setNotice(null)
                  onSelect(id)
                }}
                className={cn(controlSegmentButton, 'flex-1', disabled && 'opacity-40')}
              >
                <Icon aria-hidden="true" />
              </button>
            </Tooltip>
          ))}
        </div>
        <Tooltip>
          <button type="button" onClick={close} className={controlIconButton} aria-label={t('Close')}>
            <X aria-hidden="true" />
          </button>
        </Tooltip>
      </div>
      <p
        role="status"
        className={notice ? 'border-b border-border px-3 py-1.5 text-xs text-muted-foreground' : 'sr-only'}
      >
        {notice ?? ''}
      </p>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {mounted.map((panel) => (
          <section
            key={panel.id}
            aria-label={panel.label}
            hidden={panel.id !== activePanel}
            className={cn('flex min-h-0 flex-1 flex-col overflow-hidden', panel.id !== activePanel && 'hidden')}
          >
            {panel.render()}
          </section>
        ))}
      </div>
    </MobileDrawer>
  )
}
