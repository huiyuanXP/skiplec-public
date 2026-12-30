import { useTranslation } from 'react-i18next'
import { controlButton } from './ui/controls'
import { explainFailure } from '../lib/providerErrors'
import type { SourceFailure } from '../hooks/useReadingSource'

export function ReadingSourceNotice({
  failure,
  source = 'materials',
}: {
  failure: SourceFailure
  source?: 'pdf' | 'materials' | 'descriptions'
}) {
  const { t } = useTranslation()
  const action = {
    pdf: 'Could not load the PDF list.',
    materials: 'Some materials could not be loaded.',
    descriptions: 'Some image descriptions could not be loaded.',
  }[source]
  return (
    <div className="mx-auto w-full max-w-4xl shrink-0 px-5 pt-2 text-xs sm:px-8">
      <div role="alert" className="flex items-center gap-2 text-destructive">
        <span>{explainFailure(action, failure.cause, t)}</span>
        <button type="button" onClick={failure.retry} className={controlButton}>
          {t('Retry')}
        </button>
      </div>
    </div>
  )
}
