import { useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { contentLabel } from '@/lib/contentLabel'
import type { KnowledgePoint } from '@/services/api/knowledgeApi'
import { ContentText } from '../ContentText'
import { QuizMarkdown } from '../QuickCheck/QuizMarkdown'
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

interface PointDefinitionProps {
  item: DefinitionItem
  edit?: () => void
  /** Show the whole text without clamping it to two lines or offering "Show full definition". */
  full?: boolean
  /** Stands in for the definition when the point has none; an empty string leaves this area empty. */
  summary?: string
  /** Resolves relative links and images in a Markdown summary. */
  taskId?: string
}

export function PointDefinition({ item, edit, full = false, summary, taskId }: PointDefinitionProps) {
  const { t } = useTranslation()
  const definition = item.definition
  const markdown = !definition && !!summary
  const empty = !definition && summary === undefined
  const definitionRef = useRef<HTMLParagraphElement>(null)
  const summaryRef = useRef<HTMLDivElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [truncated, setTruncated] = useState(false)
  const clamped = !full && !expanded
  const text = definition || (markdown ? summary : '')

  useLayoutEffect(() => {
    const node = definitionRef.current ?? summaryRef.current
    if (!node || !clamped) return
    const measure = () => setTruncated(node.scrollHeight > node.clientHeight)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [text, clamped])

  const expandable = (!!definition || markdown) && clamped && truncated

  // An empty box would still take a gap in the card's spacing.
  if (!definition && !markdown && !empty && !item.aliases?.length && !item.source_url) return null

  return (
    <div>
      {!!item.aliases?.length && (
        <p {...contentLabel(item.aliases.join(' · '))} className="mb-tight text-xs text-muted-foreground">
          {t('Also called {{names}}', { names: item.aliases.join(' · ') })}
        </p>
      )}
      {definition ? (
        <p ref={definitionRef} {...contentLabel(definition)} className={clamped ? 'line-clamp-2' : undefined}>
          <ContentText text={definition} />
        </p>
      ) : markdown ? (
        <div ref={summaryRef} className={clamped ? 'line-clamp-2 [&_p]:my-0' : '[&_p]:my-0'}>
          <QuizMarkdown content={summary ?? ''} taskId={taskId ?? ''} />
        </div>
      ) : empty ? (
        <p {...contentLabel('')} className={clamped ? 'line-clamp-2' : undefined}>
          {t('No definition yet.')}
        </p>
      ) : null}
      {(expandable || (empty && edit)) && (
        <Tooltip>
          <button
            type="button"
            className={`${controlQuietButton} -ml-2`}
            onClick={expandable ? () => setExpanded(true) : edit}
          >
            {expandable ? t('Show full definition') : t('Write a definition')}
          </button>
        </Tooltip>
      )}
      <DefinitionSource item={item} />
    </div>
  )
}
