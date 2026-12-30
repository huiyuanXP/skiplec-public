import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { SectionCollapseContext } from '@/components/ui/sectionCollapse'
import { useAuth } from '../../contexts/AuthContext'
import { isSettingsItemCollapsed, saveSettingsItemCollapsed } from '../../lib/settingsCollapse'
import type { SlotRender } from '../../platform/slots'
import type { SettingsItemMeta } from '../../platform/settingsCatalog'
import { revealSection } from './revealSection'
import { settingsSectionUrl } from './settingsRouting'

function decodedHash(hash: string): string | null {
  try {
    return decodeURIComponent(hash)
  } catch {
    return null
  }
}

function SettingsItemFrame({
  item,
  username,
  collapsible,
  revealKey,
  children,
}: {
  item: SettingsItemMeta
  username: string | undefined
  collapsible: boolean
  revealKey: string | null
  children: ReactNode
}) {
  const navigate = useNavigate()
  const [collapsed, setCollapsed] = useState(() => isSettingsItemCollapsed(username, item.id))
  const stopReveal = useRef<() => void>()
  useLayoutEffect(() => () => stopReveal.current?.(), [revealKey])

  return (
    <SectionCollapseContext.Provider value={{
      collapsible,
      collapsed: collapsible && revealKey === null && collapsed,
      setCollapsed(next) {
        setCollapsed(next)
        saveSettingsItemCollapsed(username, item.id, next)
        if (next && revealKey !== null) navigate(settingsSectionUrl(item.groupId), { replace: true })
      },
      revealKey,
      onReveal(section, control) {
        stopReveal.current?.()
        stopReveal.current = revealSection(section, control)
      },
    }}>
      {children}
    </SectionCollapseContext.Provider>
  )
}

export function SettingsGroup({
  groupId,
  activeId,
  items,
  renderSlot,
}: {
  groupId: string
  activeId: string
  items: readonly SettingsItemMeta[]
  renderSlot?: SlotRender
}): JSX.Element | null {
  const username = useAuth().user?.username
  const location = useLocation()
  if (!renderSlot) return null
  const hash = activeId === groupId ? decodedHash(location.hash) : null
  const groupItems = items.filter((item) => item.groupId === groupId).sort((a, b) => a.order - b.order)
  return (
    <>
      {groupItems.map((item) => (
        <SettingsItemFrame
          key={`${username ?? ''}:${item.id}`}
          item={item}
          username={username}
          collapsible={groupItems.length > 1}
          revealKey={hash === `#${item.id}` ? location.key : null}
        >
          {renderSlot('settings.item', { groupId, activeId }, { only: item.id })}
        </SettingsItemFrame>
      ))}
    </>
  )
}
