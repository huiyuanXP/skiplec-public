import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { controlButton, focusRing, rowList } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import { contentLabel } from '@/lib/contentLabel'
import { explainError } from '@/lib/providerErrors'
import type { PointNotes as Notes } from '@/services/api/knowledgeApi'

interface PointNotesProps {
  data: Notes | null
  error: string | null
  retry: () => void
}

export function PointNotes({ data, error, retry }: PointNotesProps) {
  const { t } = useTranslation()
  const link = `text-foreground underline underline-offset-2 ${focusRing}`
  return (
    <section className="space-y-tight text-xs text-muted-foreground">
      <h3 className="text-sm font-medium text-foreground">{t('Appears in')}</h3>
      {error ? (
        <div role="alert" className="flex items-center gap-row text-destructive">
          {explainError(error, t)}
          <Tooltip>
            <button type="button" className={controlButton} onClick={retry}>{t('Retry')}</button>
          </Tooltip>
        </div>
      ) : !data ? (
        <p role="status">{t('Loading...')}</p>
      ) : (
        <>
          {data.notes.length === 0 && <p>{t('This term is not in your notes yet.')}</p>}
          <ul className={rowList}>
            {data.notes.map((note) => {
              const url = `/html-notes?note=${encodeURIComponent(note.task_id)}`
              return (
                <li key={note.task_id} className="space-y-tight py-2">
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-tight">
                    <Tooltip>
                      <Link {...contentLabel(note.title)} className={`text-sm ${link}`} to={url}>
                        {note.title || t('Untitled note')}
                      </Link>
                    </Tooltip>
                    {note.is_source && <span>{t('Added from this note')}</span>}
                    <span>{t('{{count}} mentions', { count: note.count })}</span>
                  </div>
                  {note.sections.map(({ section_id: id, title, count }) => (
                    <div key={id ?? ''} className="flex items-baseline gap-2 pl-row">
                      <Tooltip>
                        <Link
                          {...(id !== null && contentLabel(title))}
                          className={link}
                          to={id === null ? url : `${url}&sec=${encodeURIComponent(id)}`}
                        >
                          {id === null ? t('Beginning of the note') : title}
                        </Link>
                      </Tooltip>
                      <span className="shrink-0">{t('{{count}} mentions', { count })}</span>
                    </div>
                  ))}
                </li>
              )
            })}
          </ul>
          {data.truncated && <p>{t('Only the most recently edited notes are listed.')}</p>}
          {data.index_building && <p>{t('Notes are still being indexed, so this list may grow.')}</p>}
        </>
      )}
    </section>
  )
}
