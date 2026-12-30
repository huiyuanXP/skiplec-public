import { useContext, useLayoutEffect } from 'react'
import { SectionNoticeContext, type SectionNoticeKind } from './sectionCollapse'

export function SectionNotice({ kind }: { kind: SectionNoticeKind }): null {
  const register = useContext(SectionNoticeContext)
  useLayoutEffect(() => register?.(kind), [register, kind])
  return null
}
