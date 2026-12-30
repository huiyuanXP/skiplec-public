import type { Context } from '@deepseek-ai/cordis'
import { lazyComponent } from '../../frontend/platform/lazyComponent'
import { registerPurpose } from '../../frontend/platform/purposes'
import { registerSlotContribution } from '../../frontend/platform/register'
import type { CourseActionOwner } from '../../frontend/platform/slots'

export const name = 'skiplec-cheatsheet'
export const inject = ['slots', 'purposeCatalog']

const LazyCourseCheatSheetAction = lazyComponent<CourseActionOwner>(
  () => import('./CourseCheatSheetAction').then((module) => ({ default: module.CourseCheatSheetAction })),
  { fallback: null },
)

export function apply(ctx: Context): void {
  registerPurpose(ctx, {
    id: 'cheatsheet',
    labelKey: 'Cheat sheet',
    descriptionKey: 'Used when generating course cheat sheets.',
    order: 4,
    defaultable: true,
    modelSource: 'note_generation',
  })
  registerSlotContribution(ctx, 'course.action', { id: 'cheatsheet', order: 0 }, LazyCourseCheatSheetAction)
}
