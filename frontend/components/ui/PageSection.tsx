import { useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown } from 'lucide-react'
import { cn } from '@/lib/utils'
import { SectionCollapseContext, SectionNoticeContext, type SectionNoticeKind } from './sectionCollapse'

interface PageSectionProps {
  title: string
  /** One short sentence under the title. */
  note?: ReactNode
  actions?: ReactNode
  /** Keep the heading for screen readers only. */
  titleHidden?: boolean
  className?: string
  'aria-label'?: string
  'aria-busy'?: boolean
  children?: ReactNode
}

/** A titled page section; `index.css` separates it from the visible section before it. */
export function PageSection({
  title,
  note,
  actions,
  titleHidden = false,
  className,
  'aria-label': ariaLabel,
  'aria-busy': ariaBusy,
  children,
}: PageSectionProps): JSX.Element {
  const { t } = useTranslation()
  const collapse = useContext(SectionCollapseContext)
  const collapsible = collapse?.collapsible
  const collapsed = collapsible && collapse.collapsed
  const hideTitle = titleHidden && !collapsible
  const titleId = useId()
  const bodyId = useId()
  const statusId = useId()
  const sectionRef = useRef<HTMLElement>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const lastReveal = useRef<string | null>(null)
  const [notices, setNotices] = useState({ failed: 0, unsaved: 0 })
  const register = useCallback((kind: SectionNoticeKind) => {
    setNotices((counts) => ({ ...counts, [kind]: counts[kind] + 1 }))
    return () => setNotices((counts) => ({ ...counts, [kind]: counts[kind] - 1 }))
  }, [])

  const setCollapsed = collapse?.setCollapsed
  useLayoutEffect(() => {
    const body = bodyRef.current
    if (!body) return
    // React 18 treats hidden as a boolean. The string keeps collapsed text searchable.
    if (!collapsed) {
      body.removeAttribute('hidden')
      return
    }
    body.setAttribute('hidden', 'until-found')
    const expand = () => setCollapsed?.(false)
    body.addEventListener('beforematch', expand)
    return () => body.removeEventListener('beforematch', expand)
  }, [collapsed, setCollapsed])

  useEffect(() => {
    const key = collapse?.revealKey ?? null
    if (key === lastReveal.current) return
    lastReveal.current = key
    const control = buttonRef.current ?? headingRef.current
    if (key && sectionRef.current && control) collapse?.onReveal(sectionRef.current, control)
  }, [collapse])

  return (
    <SectionNoticeContext.Provider value={register}>
      <section
        ref={sectionRef}
        data-page-section=""
        aria-labelledby={ariaLabel && !collapsible ? undefined : titleId}
        aria-label={collapsible ? undefined : ariaLabel}
        aria-busy={ariaBusy}
        className={cn('flex min-w-0 flex-col', className)}
      >
        <div className={cn('flex items-start gap-row', collapsible && 'relative -mx-2 rounded-md px-2')}>
          <div className="flex min-w-0 flex-1 flex-wrap items-start justify-between gap-row">
            <div className="grid min-w-0 gap-tight">
              <div className={cn('flex flex-wrap items-center gap-x-2 gap-y-tight', hideTitle && 'absolute')}>
                <h2
                  ref={headingRef}
                  id={collapsible ? undefined : titleId}
                  tabIndex={collapsible ? undefined : -1}
                  className={hideTitle ? 'sr-only' : 'min-w-0 font-serif text-lg font-medium text-foreground'}
                >
                  {collapsible ? (
                    <button
                      ref={buttonRef}
                      type="button"
                      aria-expanded={!collapsed}
                      aria-controls={bodyId}
                      aria-describedby={statusId}
                      onClick={() => collapse.setCollapsed(!collapsed)}
                      className="text-left after:absolute after:inset-0 after:rounded-md hover:after:bg-foreground/[0.03] focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-foreground/40"
                    >
                      <span id={titleId}>{title}</span>
                    </button>
                  ) : title}
                </h2>
                <div id={statusId} role="status" aria-hidden={!collapsed} className="flex flex-wrap gap-tight empty:absolute">
                  {collapsed && notices.failed > 0 && (
                    <span className="rounded-sm bg-destructive/10 px-1.5 py-0.5 text-xs text-destructive">
                      {t('Needs attention')}
                    </span>
                  )}
                  {collapsed && notices.unsaved > 0 && (
                    <span className="rounded-sm bg-foreground/[0.06] px-1.5 py-0.5 text-xs text-muted-foreground">
                      {t('Unsaved changes')}
                    </span>
                  )}
                </div>
              </div>
              {note && (
                <p className={cn('text-sm text-muted-foreground', collapsible && '[&_a]:relative [&_a]:z-[1]')}>
                  {note}
                </p>
              )}
            </div>
            {actions && (
              <div
                hidden={collapsed}
                className={cn(
                  'ml-auto min-w-0 flex-wrap items-center justify-end gap-row',
                  !collapsed && 'flex',
                  collapsible && 'relative z-[1]',
                )}
              >
                {actions}
              </div>
            )}
          </div>
          {collapsible && (
            <ChevronDown
              aria-hidden="true"
              className={cn(
                'pointer-events-none mt-1 size-5 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none',
                !collapsed && 'rotate-180',
              )}
            />
          )}
        </div>
        <div id={bodyId} ref={bodyRef}>
          <div className={cn('flex flex-col gap-block empty:hidden', !hideTitle && 'pt-block')}>{children}</div>
        </div>
      </section>
    </SectionNoticeContext.Provider>
  )
}
