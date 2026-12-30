import { describe, expect, it } from 'vitest'
import { CORE_SETTINGS_ITEMS, CORE_SETTINGS_SECTIONS } from '../../platform/settingsCatalog'
import {
  DEFAULT_SETTINGS_SECTION,
  LEGACY_SETTINGS_ALIASES,
  resolveSettingsLocation,
  settingsSectionUrl,
} from './settingsRouting'

const CORE_IDS = CORE_SETTINGS_SECTIONS.map((section) => section.id)

function resolve(search: string, hash = '') {
  return resolveSettingsLocation(search, hash, CORE_IDS, CORE_SETTINGS_ITEMS)
}

describe('settings routing', () => {
  it.each(CORE_IDS)('keeps the %s group canonical', (section) => {
    expect(resolve(`?section=${section}`)).toEqual({ section, item: null, canonical: true })
  })

  it.each(CORE_SETTINGS_ITEMS)('keeps the $id item canonical in $groupId', ({ id, groupId }) => {
    expect(resolve(`?section=${groupId}`, `#${id}`)).toEqual({ section: groupId, item: id, canonical: true })
  })

  it('resolves registered plugin groups and items before legacy aliases', () => {
    const ids = [...CORE_IDS, 'extensions', 'chat']
    const items = [...CORE_SETTINGS_ITEMS, { id: 'toolbar', groupId: 'extensions', order: 1 }]
    expect(resolveSettingsLocation('?section=extensions', '', ids, items)).toEqual({
      section: 'extensions', item: null, canonical: true,
    })
    expect(resolveSettingsLocation('?section=extensions', '#toolbar', ids, items)).toEqual({
      section: 'extensions', item: 'toolbar', canonical: true,
    })
    expect(resolveSettingsLocation('?section=reading', '#toolbar', ids, items)).toEqual({
      section: 'reading', item: null, canonical: false,
    })
    expect(resolveSettingsLocation('?tab=toolbar', '', ids, items)).toEqual({
      section: 'extensions', item: 'toolbar', canonical: false,
    })
    expect(resolveSettingsLocation('', '#chat', ids, items)).toEqual({
      section: 'chat', item: null, canonical: false,
    })
  })

  it.each([
    ['', '', 'models', null],
    ['?tab=model', '', 'models', null],
    ['?tab=defaults', '', 'models', 'defaults'],
    ['?tab=translation', '', 'reading', 'translation'],
    ['?tab=reading', '', 'reading', null],
    ['?tab=chat', '', 'ai', null],
    ['', '#account', 'account', null],
    ['', '#shares', 'shares', null],
    ['', '#access-tokens', 'agents', 'access-tokens'],
    ['?section=provider', '', 'models', null],
    ['?section=providers', '', 'models', 'providers'],
    ['?section=profile', '', 'account', 'profile'],
    ['?section=reading&keep=1', '#font-size', 'reading', 'font-size'],
    ['?section=reading', '#toolbar', 'reading', 'toolbars'],
    ['?section=reading', '#%66ont-size', 'reading', 'font-size'],
    ['?section=unknown&tab=reading', '#translation', 'reading', 'translation'],
    ['?section=reading&tab=defaults', '#toolbars', 'reading', 'toolbars'],
    ['?section=defaults', '#endpoints', 'models', 'defaults'],
    ['?section=unknown', '', 'models', null],
  ])('normalizes %s%s', (search, hash, section, item) => {
    expect(resolve(search, hash)).toEqual({ section, item, canonical: false })
  })

  it.each(['#defaults', '#default-models', '#unknown', '#account', '#bad_id', '#%FF'])(
    'drops an unrelated or invalid fragment %s while keeping the selected group',
    (hash) => {
      expect(resolve('?section=reading', hash)).toEqual({ section: 'reading', item: null, canonical: false })
    },
  )

  it('maps every legacy alias to a registered group or item', () => {
    expect(CORE_IDS).toContain(DEFAULT_SETTINGS_SECTION)
    const registered = [...CORE_IDS, ...CORE_SETTINGS_ITEMS.map(({ id }) => id)]
    for (const [alias, target] of Object.entries(LEGACY_SETTINGS_ALIASES)) {
      expect(registered).not.toContain(alias)
      expect(registered).toContain(target)
      const item = CORE_SETTINGS_ITEMS.find(({ id }) => id === target)
      const expected = { section: item?.groupId ?? target, item: item?.id ?? null, canonical: false }
      expect(resolve(`?section=${alias}`)).toEqual(expected)
      expect(resolve(`?tab=${alias}`)).toEqual(expected)
      expect(resolve('', `#${alias}`)).toEqual(expected)
    }
  })

  it('falls back to an available section when a target is invalid or its group is absent', () => {
    for (const value of ['Bad_ID', 'bad id', 'model', 'defaults', 'default-models']) {
      expect(resolveSettingsLocation(`?section=${value}`, '', ['extensions', 'bad_id', 'bad id'], CORE_SETTINGS_ITEMS))
        .toEqual({ section: 'extensions', item: null, canonical: false })
    }
  })

  it('encodes both parts of an item URL and omits the fragment for a group', () => {
    expect(settingsSectionUrl('custom/id', 'a#b')).toBe('/setting?section=custom%2Fid#a%23b')
    expect(settingsSectionUrl('reading')).toBe('/setting?section=reading')
  })
})
