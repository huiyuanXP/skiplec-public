import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { controlQuietButton } from '@/components/ui/controls'
import { lazyComponent } from '../../frontend/platform/lazyComponent'
import type { CourseActionOwner } from '../../frontend/platform/slots'

const LazyCheatSheetDialog = lazyComponent<{ course: CourseActionOwner['course']; onClose: () => void }>(
  () => import('../../frontend/pages/Courses/CheatSheetDialog').then((module) => ({ default: module.CheatSheetDialog })),
  { fallback: null },
)

export function CourseCheatSheetAction(props: CourseActionOwner) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        className={controlQuietButton}
        aria-label={`${t('Cheat sheet')}: ${props.course.name}`}
        onClick={() => setOpen(true)}
      >
        {t('Cheat sheet')}
      </button>
      {open && <LazyCheatSheetDialog course={props.course} onClose={() => setOpen(false)} />}
    </>
  )
}
