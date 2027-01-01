import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { contentLabel } from '@/lib/contentLabel'
import type { KnowledgePoint } from '@/services/api/knowledgeApi'
import { ContentText } from '../ContentText'
import { controlQuietButton, focusRing } from '../ui/controls'
import { Tooltip } from '../ui/Tooltip'

type DefinitionItem = Pick<KnowledgePoint, 'definition' | 'aliases' | 'source_url' | 'definition_source'>

function DefinitionSource({ item }: { item: Pick<KnowledgePoint, 'definition_source' | 'source_url'> }) {
  const { t } = useTranslation()
  const { definition_source: source, source_url: url } = item
  if (!source || source === 'user') return null
  const attribution = 'Wikipedia · CC BY-SA 4.0'
  return (
    <p className="text-xs text-muted-foreground">
      {source === 'note' && t('Definition from your notes')}
      {source === 'note' && url && ' · '}
      {url ? (
        <Tooltip>
          <a href={url} target="_blank" rel="noopener noreferrer" className={`underline underline-offset-2 ${focusRing}`}>
            {source === 'note' ? t('Wikipedia article') : attribution}
          </a>
        </Tooltip>
      ) : source === 'wikipedia' && attribution}
    </p>
  )
}

export function PointDefinition({ item, edit }: { item: DefinitionItem; edit?: () => void }) {
  const { t } = useTranslation()
  const text = item.definition
  const paragraph = useRef<HTMLParagraphElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [truncated, setTruncated] = useState(false)

  useLayoutEffect(() => {
    const node = paragraph.current
    if (!node || expanded) return
    const measure = () => setTruncated(node.scrollHeight > node.clientHeight)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [text, expanded])

  return (
    <div>
      {!!item.aliases?.length && (
        <p {...contentLabel(item.aliases.join(' · '))} className="mb-tight text-xs text-muted-foreground">
          {t('Also called {{names}}', { names: item.aliases.join(' · ') })}
        </p>
      )}
      <p ref={paragraph} {...contentLabel(text)} className={expanded ? undefined : 'line-clamp-2'}>
        {text ? <ContentText text={text} /> : t('No definition yet.')}
      </p>
      {((!text && edit) || (truncated && !expanded)) && (
        <Tooltip>
          <button type="button" className={`${controlQuietButton} -ml-2`} onClick={text ? () => setExpanded(true) : edit}>
            {text ? t('Show full definition') : t('Write a definition')}
          </button>
        </Tooltip>
      )}
      <DefinitionSource item={item} />
    </div>
  )
}
