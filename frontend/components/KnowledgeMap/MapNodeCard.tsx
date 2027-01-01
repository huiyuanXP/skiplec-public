import { useTranslation } from 'react-i18next'
import type { NoteSuggestionsState } from '@/hooks/useNoteSuggestions'
import { contentLabel } from '@/lib/contentLabel'
import type { NoteMap } from '@/services/api/knowledgeMapApi'
import { PointDefinition } from '../KnowledgePoint/PointDefinition'
import { SuggestionActions } from '../KnowledgePoint/SuggestionActions'
import { controlButton } from '../ui/controls'
import { Tooltip } from '../ui/Tooltip'
import type { MindMapItem } from './mindMap'

interface MapNodeCardProps {
  map: NoteMap
  item: MindMapItem
  touch: boolean
  close: () => void
  onActivate: (item: MindMapItem) => void
  onChanged: NoteSuggestionsState['refresh']
}

export function MapNodeCard({ map, item, touch, close, onActivate, onChanged }: MapNodeCardProps) {
  const { t } = useTranslation()
  const suggestion = item.tone === 'suggested' ? map.suggestions.find((s) => s.id === item.id) : undefined
  const point = item.mastery !== undefined ? map.points.find((p) => p.id === item.id) : undefined
  const definition = suggestion ?? (point?.definition.trim() ? point : undefined)

  return (
    <div className="space-y-row p-3">
      <p {...contentLabel(item.label)} className="font-serif text-base">{item.label}</p>
      {definition && <PointDefinition item={definition} />}
      {suggestion && <SuggestionActions suggestion={suggestion} onChanged={onChanged} dismiss={close} />}
      {touch && (
        <Tooltip>
          <button
            type="button"
            className={controlButton}
            onClick={() => {
              close()
              onActivate(item)
            }}
          >
            {t('Show in note')}
          </button>
        </Tooltip>
      )}
    </div>
  )
}
