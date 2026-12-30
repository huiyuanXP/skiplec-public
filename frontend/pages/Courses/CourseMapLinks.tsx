import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { Network } from 'lucide-react'
import { controlQuietButton } from '@/components/ui/controls'
import { Tooltip } from '@/components/ui/Tooltip'
import type { Course } from '../../services/api'

export function CourseMapLink({ course }: { course: Pick<Course, 'id' | 'name'> }): JSX.Element {
  const { t } = useTranslation()
  return (
    <Tooltip>
      <Link
        to={`/courses/${encodeURIComponent(course.id)}/map`}
        className={controlQuietButton}
        aria-label={`${t('Knowledge map')}: ${course.name}`}
      >
        {t('Knowledge map')}
      </Link>
    </Tooltip>
  )
}

export function GlobalGraphLink(): JSX.Element {
  const { t } = useTranslation()
  return (
    <Tooltip>
      <Link to="/courses/graph" className={controlQuietButton}>
        <Network aria-hidden="true" />
        {t('Course graph')}
      </Link>
    </Tooltip>
  )
}
