import { ContentText } from '@/components/ContentText'
import { contentLabel } from '@/lib/contentLabel'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { VibeDiagram, VibeRetellComparison as Comparison } from '../../services/api/vibeStudyApi'
import { controlSegmentButton, controlSegmentTrack } from '../ui/controls'
import { cn } from '@/lib/utils'
import { DiagramView } from './DiagramView'

interface RetellComparisonProps {
  comparison: Comparison
  onExplore?: (term: string) => void
}

// Reserve one em for CJK. Wrap long unbroken labels too, keeping their entire text in one SVG text node.
function linesFor(phrase: string): string[] {
  const lines: string[] = []
  let line = ''
  let width = 0
  for (const word of phrase.replace(/\s+/g, ' ').match(/[A-Za-z0-9]{1,14}|./gu) ?? []) {
    const size = /^[ -~]+$/.test(word) ? word.length * 0.67 + (word.match(/[MW@%]/g)?.length ?? 0) * 0.33 : 1
    if (width + size > 15) {
      lines.push(line)
      line = ''
      width = 0
    }
    line += word
    width += size
  }
  lines.push(line)
  return lines
}

function label(lines: string[], y: number, fill = 'ink', size = 15, x = 50): string {
  const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  const rows = lines.map((line, i) => `<tspan x="${x}" y="${y + i * 20}">${escape(line)}</tspan>`).join('')
  const color = fill === 'bad' ? 'color-mix(in oklab,var(--vs-bad) 68%,var(--vs-ink))' : `var(--vs-${fill})`
  return `<text font-weight="${size === 15 ? 600 : 400}" font-size="${size}" style="fill:${color}">${rows}</text>`
}

/** Use the same baselines in both models so the reader sees what changed when switching views. */
function drawModel(comparison: Comparison, repaired: boolean, missingLabel: string): VibeDiagram {
  let top = 6
  let previous = 0
  const alt: string[] = []
  const drawing = comparison.items.map(({ status, said, expected, link }, index) => {
    const wrong = !repaired && status === 'wrong'
    const missing = !repaired && status === 'missing'
    const changed = repaired && status !== 'correct'
    const learner = linesFor(said || missingLabel)
    const reference = linesFor(expected)
    const relationship = link && index > 0 ? linesFor(link) : []
    const height =
      20 + 20 * (status === 'correct' ? Math.max(learner.length, reference.length) : learner.length + reference.length)
    const center = top + height / 2
    const color = wrong ? 'bad' : changed ? 'marker' : missing ? 'ink-2' : 'ok'
    const parts: string[] = []
    if (index > 0) {
      parts.push(`<path d="M16 ${previous + 12} V${center - 12}" style="stroke:var(--vs-rule)" stroke-width="2"/>`)
      if (relationship.length) parts.push(label(relationship, top - 13 - (relationship.length - 1) * 20, 'ink-2', 12))
    }
    parts.push(
      `<circle cx="16" cy="${center}" r="11" style="fill:var(--vs-${color});fill-opacity:0.18"/>`,
      `<text x="16" y="${center + 4}" text-anchor="middle" font-size="13" font-weight="600">${index + 1}</text>`,
      `<rect x="36" y="${top}" width="260" height="${height}" rx="10" style="fill:var(--vs-${color});fill-opacity:${changed ? 0.2 : 0.06};stroke:var(--vs-${color});stroke-opacity:0.85" stroke-width="1.4"${missing ? ' stroke-dasharray="5 4"' : ''}/>`,
    )
    if (wrong || missing) {
      const correctionY = top + 25 + 20 * learner.length
      parts.push(label(learner, top + 25, wrong ? 'bad' : 'ink-2', 13))
      if (wrong)
        parts.push(
          `<path d="M51 ${correctionY - 5} h10 m-4 -4 l4 4 -4 4" stroke-width="1.4" style="fill:none;stroke:var(--vs-ink-2)"/>`,
        )
      parts.push(label(reference, correctionY, 'ink', 15, wrong ? 68 : 50))
      alt.push([said || missingLabel, expected].join(' → '))
    } else {
      const rows = repaired ? reference : learner
      parts.push(label(rows, center + 5 - (rows.length - 1) * 10))
      alt.push(repaired ? expected : said || expected)
    }
    previous = center
    const nextLink = comparison.items[index + 1]?.link
    top += height + (nextLink ? 12 + 20 * linesFor(nextLink).length : 12)
    return parts.join('')
  })
  return {
    title: comparison.title,
    alt: alt.join(' · '),
    svg: `<svg viewBox="0 0 300 ${top - 6}">${drawing.join('')}</svg>`,
  }
}

export function RetellComparison({ comparison, onExplore }: RetellComparisonProps) {
  const { t } = useTranslation()
  const [repaired, setRepaired] = useState(false)
  const corrections = comparison.items.filter((item) => item.status !== 'correct')
  const omitted = t('Missing from your retelling')
  const diagram = useMemo(() => drawModel(comparison, repaired, omitted), [comparison, repaired, omitted])

  return (
    <div className="space-y-2">
      {corrections.length > 0 && (
        <div role="group" aria-label={t('Compare models')} className={cn(controlSegmentTrack, 'flex-wrap')}>
          <button
            type="button"
            className={cn(controlSegmentButton, 'flex-1')}
            aria-pressed={!repaired}
            onClick={() => setRepaired(false)}
          >
            {t('Your model')}
          </button>
          <button
            type="button"
            className={cn(controlSegmentButton, 'flex-1')}
            aria-pressed={repaired}
            onClick={() => setRepaired(true)}
          >
            {t('Corrected model')}
          </button>
        </div>
      )}
      <DiagramView diagram={diagram} onExplore={onExplore} preserveLabels />
      {corrections.some((item) => item.why) && (
        <details className="rounded-lg bg-foreground/[0.04] px-3 py-2 text-sm">
          <summary className="cursor-pointer select-none text-muted-foreground hover:text-foreground">
            {t('Why these changes?')}
          </summary>
          {corrections.map(
            ({ expected, why, status }, index) =>
              why && (
                <div className="mt-2 space-y-1 break-words" key={index}>
                  <p className="font-medium">
                    <span className="mr-2 text-xs text-muted-foreground">
                      {status === 'missing' ? t('Missing idea') : t('Correction')}
                    </span>
                    <span {...contentLabel(expected)}>
                      <ContentText text={expected} />
                    </span>
                  </p>
                  <p {...contentLabel(why)} className="text-xs leading-relaxed text-muted-foreground">
                    <ContentText text={why} />
                  </p>
                </div>
              ),
          )}
        </details>
      )}
    </div>
  )
}
