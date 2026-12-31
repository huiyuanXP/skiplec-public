import type { Context } from '@deepseek-ai/cordis'
import type { TFunction } from 'i18next'
import type { Catalog, CatalogSnapshot } from './catalog'

export interface PurposeContribution {
  id: string
  labelKey: string
  descriptionKey?: string
  order: number
  defaultable: boolean
  modelSource: 'chat' | 'note_generation' | 'slide_parsing' | 'lecture_parsing'
}

export type PurposeSnapshot = CatalogSnapshot<PurposeContribution>

declare module '@deepseek-ai/cordis' {
  interface Context {
    purposeCatalog: Catalog<PurposeContribution>
  }
}

export function registerPurpose(ctx: Context, contribution: PurposeContribution): void {
  ctx.effect(() => ctx.purposeCatalog.add(contribution), `purpose:${String(contribution.id)}`)
}

export function purposeLabel(purpose: PurposeContribution | undefined, id: string, t: TFunction): string {
  return purpose ? t(purpose.labelKey) : id
}

/** Core purposes the kernel itself exposes; optional plugins add theirs through `registerPurpose`. */
export const CORE_PURPOSES: PurposeContribution[] = [
  { id: 'chat', labelKey: 'Chat', order: 0, defaultable: true, modelSource: 'chat' },
  {
    id: 'note_generation',
    labelKey: 'Note generation',
    descriptionKey: 'Used by new note generation, enrichment and regeneration.',
    order: 1,
    defaultable: true,
    modelSource: 'note_generation',
  },
  {
    id: 'translation',
    labelKey: 'Translation',
    order: 2,
    defaultable: true,
    modelSource: 'chat',
  },
  {
    id: 'knowledge_suggestion',
    labelKey: 'Knowledge suggestions',
    descriptionKey: 'Finds knowledge points in your notes. Automatic uses the model that wrote the note; a cheap small model is enough.',
    order: 5,
    defaultable: true,
    modelSource: 'note_generation',
  },
  { id: 'slide_parsing', labelKey: 'Slide parsing', order: 10, defaultable: false, modelSource: 'slide_parsing' },
  {
    id: 'lecture_parsing',
    labelKey: 'Lecture parsing',
    order: 11,
    defaultable: false,
    modelSource: 'lecture_parsing',
  },
]
