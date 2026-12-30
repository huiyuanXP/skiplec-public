import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_FLOATING_ACTIONS,
  DEFAULT_TOP_ACTIONS,
  READING_ACTIONS,
  contextualActionsFor,
  executeReadingAction,
  isActionPlacement,
  isReadingActionId,
  isSecondaryAction,
  lightboxActionsFor,
  toolbarActionsFor,
  topToolIdsFor,
} from './registry'
import { READING_ACTION_IDS, type ReadingActionCommands, type ReadingActionContext, type ReadingActionId } from './types'
import { DEFAULT_TOOLBAR_PREFERENCES } from '../toolbarPreferences'

function context(overrides: Partial<ReadingActionContext> = {}): ReadingActionContext {
  const capabilities = new Set<ReadingActionId>(READING_ACTION_IDS)
  return {
    panel: 'note',
    surface: 'floating',
    target: 'text',
    capabilities,
    commands: {},
    ...overrides,
  }
}

describe('reading action registry', () => {
  it('declares complete metadata for every action and valid default orders', () => {
    for (const id of READING_ACTION_IDS) {
      const action = READING_ACTIONS[id]
      expect(action.id).toBe(id)
      expect(action.label.length).toBeGreaterThan(0)
      expect(action.icon).toBeTruthy()
      expect(action.surfaces.length).toBeGreaterThan(0)
      expect(action.targets.length).toBeGreaterThan(0)
      expect(typeof action.isEnabled).toBe('function')
      expect(typeof action.run).toBe('function')
      expect(isReadingActionId(id)).toBe(true)
    }
    expect(DEFAULT_TOP_ACTIONS.every((id) => READING_ACTIONS[id].surfaces.includes('top'))).toBe(true)
    expect(DEFAULT_FLOATING_ACTIONS.every((id) => READING_ACTIONS[id].surfaces.includes('floating'))).toBe(true)
    expect(isReadingActionId('missing-action')).toBe(false)
    expect(isReadingActionId(42)).toBe(false)
  })

  it('runs each enabled action through its runtime command', async () => {
    const commands: ReadingActionCommands = {
      select: vi.fn(),
      highlight: vi.fn(),
      eraseHighlight: vi.fn(),
      translateSelection: vi.fn(),
      fullTextTranslation: vi.fn(),
      copy: vi.fn(),
      askVibe: vi.fn(),
      addToChat: vi.fn(),
      saveKnowledge: vi.fn(),
      annotate: vi.fn(),
      format: vi.fn(),
      translateTable: vi.fn(),
      exportCsv: vi.fn(),
      explain: vi.fn(),
      explainImage: vi.fn(),
      addToBoard: vi.fn(),
      copyImage: vi.fn(),
      downloadImage: vi.fn(),
      zoomIn: vi.fn(),
      zoomOut: vi.fn(),
      closeImage: vi.fn(),
    }
    const base = context({ commands })
    await executeReadingAction(READING_ACTIONS.highlight, { ...base, highlightColor: 'green' })
    expect(commands.highlight).toHaveBeenCalledWith('green')
    await executeReadingAction(READING_ACTIONS['erase-highlight'], base)
    expect(commands.eraseHighlight).toHaveBeenCalled()
    await executeReadingAction(READING_ACTIONS['full-text-translation'], { ...base, panel: 'paper' })
    expect(commands.fullTextTranslation).toHaveBeenCalled()
    await executeReadingAction(READING_ACTIONS['explain-image'], { ...base, panel: 'paper', surface: 'contextual', target: 'figure' })
    expect(commands.explainImage).toHaveBeenCalled()
    await executeReadingAction(READING_ACTIONS['export-csv'], { ...base, panel: 'paper', surface: 'contextual', target: 'table' })
    expect(commands.exportCsv).toHaveBeenCalled()
    await executeReadingAction(READING_ACTIONS['add-to-board'], { ...base, panel: 'paper', surface: 'lightbox', target: 'image' })
    expect(commands.addToBoard).toHaveBeenCalled()
    await executeReadingAction(READING_ACTIONS['zoom-out'], { ...base, surface: 'lightbox', target: 'image' })
    expect(commands.zoomOut).toHaveBeenCalled()
    await executeReadingAction(READING_ACTIONS['close-image'], { ...base, surface: 'lightbox', target: 'image' })
    expect(commands.closeImage).toHaveBeenCalled()
  })

  it('does not execute an action that is disabled or missing its capability', async () => {
    const highlight = vi.fn()
    const missing = context({
      capabilities: new Set<ReadingActionId>(['select']),
      commands: { highlight },
    })
    await executeReadingAction(READING_ACTIONS.highlight, missing)
    expect(highlight).not.toHaveBeenCalled()
    const figureOnly = context({ target: 'text', capabilities: new Set<ReadingActionId>(['highlight']), commands: { highlight } })
    await executeReadingAction(READING_ACTIONS['translate-table'], figureOnly)
    expect(highlight).not.toHaveBeenCalled()
  })

  it('separates top, floating, contextual and lightbox actions by panel, preference and capability', () => {
    const note = context({ panel: 'note', surface: 'top' })
    const topNote = toolbarActionsFor('top', note, DEFAULT_TOOLBAR_PREFERENCES).map((action) => action.id)
    expect(topNote).toEqual(['select', 'highlight', 'save-knowledge', 'ask-vibe'])
    const paper = context({ panel: 'paper', surface: 'top' })
    const topPaper = toolbarActionsFor('top', paper, DEFAULT_TOOLBAR_PREFERENCES).map((action) => action.id)
    expect(topPaper).toEqual(['select', 'translate-selection', 'highlight', 'annotate', 'add-to-chat', 'full-text-translation'])

    const floatingNote = toolbarActionsFor('floating', context({ panel: 'note' }), DEFAULT_TOOLBAR_PREFERENCES).map(
      (action) => action.id,
    )
    expect(floatingNote).toContain('highlight')
    expect(floatingNote).toContain('ask-vibe')
    expect(floatingNote).toContain('save-knowledge')
    expect(floatingNote).toContain('format')
    expect(floatingNote).not.toContain('translate-selection')
    const floatingPaper = toolbarActionsFor('floating', context({ panel: 'paper' }), DEFAULT_TOOLBAR_PREFERENCES).map(
      (action) => action.id,
    )
    expect(floatingPaper).toContain('translate-selection')

    const hiddenTranslate = { ...DEFAULT_TOOLBAR_PREFERENCES, hidden: ['translate-selection' as const] }
    for (const surface of ['top', 'floating'] as const) {
      const visible = toolbarActionsFor(surface, context({ panel: 'paper', surface }), hiddenTranslate)
      expect(visible.map((action) => action.id)).not.toContain('translate-selection')
    }

    const custom = toolbarActionsFor(
      'floating',
      context({ panel: 'paper' }),
      { ...DEFAULT_TOOLBAR_PREFERENCES, floating: ['save-knowledge', 'highlight', 'copy', 'translate-selection'], hidden: ['copy'] },
    ).map((action) => action.id)
    expect(custom).toEqual(['highlight', 'translate-selection'])

    const withoutHighlight = toolbarActionsFor(
      'floating',
      context({ panel: 'note', capabilities: new Set<ReadingActionId>(['ask-vibe']) }),
      DEFAULT_TOOLBAR_PREFERENCES,
    ).map((action) => action.id)
    expect(withoutHighlight).toEqual(['ask-vibe'])
  })

  it('computes a panel’s preferred top tools without panel capabilities', () => {
    expect(topToolIdsFor('note', DEFAULT_TOOLBAR_PREFERENCES)).toEqual([
      'select',
      'highlight',
      'save-knowledge',
      'ask-vibe',
    ])
    expect(topToolIdsFor('paper', DEFAULT_TOOLBAR_PREFERENCES)).toEqual([
      'select',
      'translate-selection',
      'highlight',
      'annotate',
      'add-to-chat',
    ])
    expect(topToolIdsFor('note', { ...DEFAULT_TOOLBAR_PREFERENCES, hidden: ['highlight', 'select'] })).toEqual([
      'select',
      'save-knowledge',
      'ask-vibe',
    ])
    expect(
      topToolIdsFor('note', { ...DEFAULT_TOOLBAR_PREFERENCES, top: ['highlight', 'select', 'ask-vibe'] }),
    ).toEqual(['highlight', 'select', 'ask-vibe'])
  })

  it('ignores a saved translate preference on notes and keeps it on papers', () => {
    const saved = {
      ...DEFAULT_TOOLBAR_PREFERENCES,
      top: ['select', 'translate-selection', 'highlight'] as const,
      floating: ['highlight', 'translate-selection', 'copy'] as const,
    }
    for (const surface of ['top', 'floating'] as const) {
      const note = toolbarActionsFor(surface, context({ panel: 'note', surface }), saved).map((action) => action.id)
      expect(note).not.toContain('translate-selection')
      const paper = toolbarActionsFor(surface, context({ panel: 'paper', surface }), saved).map((action) => action.id)
      expect(paper).toContain('translate-selection')
    }
  })

  it('keeps palette-only eraser out of regular toolbar lists and marks per-surface secondary actions', () => {
    expect(DEFAULT_TOP_ACTIONS).not.toContain('erase-highlight')
    expect(DEFAULT_FLOATING_ACTIONS).not.toContain('erase-highlight')
    expect(isSecondaryAction(READING_ACTIONS['save-knowledge'], 'top')).toBe(true)
    expect(isSecondaryAction(READING_ACTIONS['save-knowledge'], 'floating')).toBe(true)
    expect(isSecondaryAction(READING_ACTIONS['ask-vibe'], 'top')).toBe(true)
    expect(isSecondaryAction(READING_ACTIONS['ask-vibe'], 'floating')).toBe(false)
    expect(isSecondaryAction(READING_ACTIONS['add-to-chat'], 'top')).toBe(true)
    expect(isSecondaryAction(READING_ACTIONS['add-to-chat'], 'floating')).toBe(false)
    for (const surface of ['top', 'floating'] as const) {
      expect(isActionPlacement(READING_ACTIONS['translate-selection'], surface, 'note')).toBe(false)
      expect(isActionPlacement(READING_ACTIONS['translate-selection'], surface, 'paper')).toBe(true)
    }
    expect(READING_ACTIONS['close-image'].fixed).toBe(true)
    expect(READING_ACTIONS['full-text-translation'].positionFixed).toBe(true)
  })

  it('filters contextual and lightbox actions by target and panel', () => {
    const commands = {}
    const paperBase = { panel: 'paper' as const, capabilities: new Set<ReadingActionId>(READING_ACTION_IDS), commands }
    expect(contextualActionsFor('figure', paperBase).map((action) => action.id)).toEqual([
      'zoom-in',
      'add-to-board',
      'explain-image',
      'copy-image',
    ])
    expect(contextualActionsFor('table', paperBase).map((action) => action.id)).toEqual([
      'translate-table',
      'export-csv',
      'explain',
    ])
    expect(
      contextualActionsFor('figure', { ...paperBase, capabilities: new Set<ReadingActionId>(['copy-image']) }).map(
        (action) => action.id,
      ),
    ).toEqual(['copy-image'])
    const noteLightbox = lightboxActionsFor({
      panel: 'note',
      capabilities: new Set<ReadingActionId>([
        'zoom-in',
        'zoom-out',
        'explain-image',
        'ask-vibe',
        'copy-image',
        'download-image',
        'close-image',
      ]),
      commands,
    }).map((action) => action.id)
    expect(noteLightbox).toEqual([
      'zoom-out',
      'zoom-in',
      'explain-image',
      'ask-vibe',
      'copy-image',
      'download-image',
      'close-image',
    ])
    const noteWithoutVibe = lightboxActionsFor({
      panel: 'note',
      capabilities: new Set<ReadingActionId>([
        'zoom-in',
        'zoom-out',
        'explain-image',
        'copy-image',
        'download-image',
        'close-image',
      ]),
      commands,
    }).map((action) => action.id)
    expect(noteWithoutVibe).toEqual([
      'zoom-out',
      'zoom-in',
      'explain-image',
      'copy-image',
      'download-image',
      'close-image',
    ])
    const paperLightbox = lightboxActionsFor({
      panel: 'paper',
      capabilities: new Set<ReadingActionId>(['add-to-board', 'explain-image', 'zoom-in', 'zoom-out', 'copy-image', 'download-image', 'close-image']),
      commands,
    }).map((action) => action.id)
    expect(paperLightbox).toEqual([
      'zoom-out',
      'zoom-in',
      'add-to-board',
      'explain-image',
      'copy-image',
      'download-image',
      'close-image',
    ])
    const fixedClose = lightboxActionsFor(
      {
        panel: 'note',
        capabilities: new Set<ReadingActionId>(['zoom-in', 'zoom-out', 'copy-image', 'download-image', 'close-image']),
        commands,
      },
      ['close-image'],
    ).map((action) => action.id)
    expect(fixedClose).toContain('close-image')

    const figureActions = contextualActionsFor('figure', paperBase)
    const paperLightboxActions = lightboxActionsFor(paperBase)
    for (const id of ['add-to-board', 'explain-image', 'copy-image']) {
      expect(paperLightboxActions.find((action) => action.id === id)).toBe(
        figureActions.find((action) => action.id === id),
      )
    }
  })
})
