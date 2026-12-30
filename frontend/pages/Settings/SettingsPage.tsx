import { useEffect, useRef, type KeyboardEvent } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { focusRing, pageFrame, pageTitle } from '@/components/ui/controls'
import { cn } from '@/lib/utils'
import type { SlotRender } from '../../platform/slots'
import { useSettingsItems, useSettingsSections } from '../../platform/settingsContext'
import { resolveSettingsLocation, settingsSectionUrl } from './settingsRouting'
import { TranslationSettingsDraftProvider } from './TranslationSettings'

// The ring is inset because the tab strip scrolls and would clip an outer one.
const linkClass = `shrink-0 whitespace-nowrap rounded-t-md border-b-2 px-4 py-3 text-sm transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:ring-inset ${focusRing}`

export function SettingsPage({ renderSlot }: { renderSlot?: SlotRender } = {}): JSX.Element {
  const { t } = useTranslation()
  const location = useLocation()
  const navigate = useNavigate()
  const sections = [...useSettingsSections()].sort((a, b) => a.order - b.order)
  const items = useSettingsItems()
  const sectionIds = sections.map((item) => item.id)
  const { section, item, canonical } = resolveSettingsLocation(location.search, location.hash, sectionIds, items)
  const linkRefs = useRef<Array<HTMLAnchorElement | null>>([])
  const activeSection = sections.find((item) => item.id === section) ?? sections[0]
  const navRef = useRef<HTMLElement>(null)
  const activeIndex = sections.findIndex((item) => item.id === activeSection?.id)

  // Scroll the tab strip itself, so the page keeps its position.
  useEffect(() => {
    const nav = navRef.current
    const link = linkRefs.current[activeIndex]
    if (!nav || !link) return
    const strip = nav.getBoundingClientRect()
    const tab = link.getBoundingClientRect()
    if (tab.left < strip.left) nav.scrollLeft -= strip.left - tab.left
    else if (tab.right > strip.right) nav.scrollLeft += tab.right - strip.right
  }, [activeIndex])

  useEffect(() => {
    if (!canonical) navigate(settingsSectionUrl(section, item), { replace: true })
  }, [canonical, item, navigate, section])

  function handleNavigateKeyDown(event: KeyboardEvent<HTMLAnchorElement>, index: number): void {
    let targetIndex: number | null = null
    if (event.key === 'ArrowRight') targetIndex = (index + 1) % sections.length
    else if (event.key === 'ArrowLeft') targetIndex = (index - 1 + sections.length) % sections.length
    else if (event.key === 'Home') targetIndex = 0
    else if (event.key === 'End') targetIndex = sections.length - 1
    if (targetIndex === null) return
    event.preventDefault()
    const target = sections[targetIndex]
    linkRefs.current[targetIndex]?.focus()
    navigate(settingsSectionUrl(target.id))
  }

  return (
    <div className="min-h-full bg-background">
      <div className={pageFrame}>
        <h1 className={pageTitle}>{t('Settings')}</h1>

        <nav
          ref={navRef}
          aria-label={t('Settings sections')}
          className="flex gap-1 overflow-x-auto border-b border-border"
        >
          {sections.map((item, index) => {
            const active = item.id === activeSection?.id
            return (
              <Link
                key={item.id}
                ref={(node) => {
                  linkRefs.current[index] = node
                }}
                to={settingsSectionUrl(item.id)}
                aria-current={active ? 'page' : undefined}
                tabIndex={active ? 0 : -1}
                onKeyDown={(event) => handleNavigateKeyDown(event, index)}
                className={cn(
                  linkClass,
                  active ? 'border-foreground text-foreground' : 'border-transparent text-muted-foreground',
                )}
              >
                {t(item.labelKey)}
              </Link>
            )
          })}
        </nav>

        <TranslationSettingsDraftProvider>
          <section
            data-settings-content=""
            aria-label={activeSection ? t(activeSection.labelKey) : t('Settings sections')}
            className="flex flex-col gap-block"
          >
            {renderSlot?.('settings.section', { activeId: section, items, renderSlot })}
          </section>
        </TranslationSettingsDraftProvider>
      </div>
    </div>
  )
}
