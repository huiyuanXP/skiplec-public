import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { PageSection } from '@/components/ui/PageSection'
import { SectionNotice } from '@/components/ui/SectionNotice'
import {
  DEFAULT_PAPER_READER_FONT_SIZE,
  loadPaperReaderFontSize,
  savePaperReaderFontSize,
  stepPaperReaderFontSize,
} from '../../lib/paperReaderFontSize'
import { PaperReaderFontSizeControl } from '../PaperReader/PaperReaderFontSizeControl'

export function ReadingFontSizeSettings({ active = true }: { active?: boolean } = {}): JSX.Element | null {
  const { t } = useTranslation()
  const [{ size: fontSize, saved }, setFontSize] = useState(() => ({ size: loadPaperReaderFontSize(), saved: true }))

  function updateFontSize(next: number): void {
    setFontSize(savePaperReaderFontSize(next))
  }

  if (!active) return null

  return (
    <PageSection
      title={t('Paper text size')}
      note={t('Sets the text size of papers in the reader.')}
    >
      <div className="grid gap-row">
        {!saved && <SectionNotice kind="failed" />}
        <div className="w-fit">
          <PaperReaderFontSizeControl
            fontSize={fontSize}
            onDecrease={() => updateFontSize(stepPaperReaderFontSize(fontSize, -1))}
            onIncrease={() => updateFontSize(stepPaperReaderFontSize(fontSize, 1))}
            onReset={() => updateFontSize(DEFAULT_PAPER_READER_FONT_SIZE)}
          />
        </div>
        {!saved && (
          <p role="alert" className="text-sm text-destructive">
            {t('Your browser couldn’t save this text size. Refreshing the page will restore the previous size.')}
          </p>
        )}
        <p className="leading-relaxed text-foreground" style={{ fontSize }}>
          {t('Paper text appears at this size.')}
        </p>
      </div>
    </PageSection>
  )
}
