import { describe, expect, it } from 'vitest'
import { parseNoteUrlState, writeNoteUrlState } from './noteUrlState'
import { TEST_URL_PANELS } from '../../test/workbenchFixture'

const parse = (query: string) => parseNoteUrlState(new URLSearchParams(query), TEST_URL_PANELS)

describe('parseNoteUrlState', () => {
  it('reads every supported parameter', () => {
    expect(parse('note=t1&sec=intro&pdf=abc123&p=7&panel=chat&node=n-1&conversation=c-9')).toEqual({
      note: 't1',
      sec: 'intro',
      pdf: 'abc123',
      p: 7,
      panel: 'chat',
      node: 'n-1',
      conversation: 'c-9',
    })
  })

  it('returns an empty state for an empty query', () => {
    expect(parse('')).toEqual({})
  })

  it('keeps panel values that have no UI yet so they survive a round trip', () => {
    expect(parse('panel=vibe').panel).toBe('vibe')
    expect(parse('panel=map&node=concept-9')).toMatchObject({ panel: 'map', node: 'concept-9' })
  })

  it('decodes percent-encoded section slugs', () => {
    expect(parse(`sec=${encodeURIComponent('人类引导学习-一')}`).sec).toBe('人类引导学习-一')
  })

  it.each(['0', '-3', '1.5', 'abc', '', '1e3', '99999999999'])('drops the invalid page %j', (value) => {
    expect(parse(`note=t1&p=${value}`)).toEqual({ note: 't1' })
  })

  it('reads a zero or positive video time and drops invalid values', () => {
    expect(parse('note=t1&t=0').t).toBe(0)
    expect(parse('note=t1&t=90').t).toBe(90)
    for (const value of ['-1', '1.5', 'abc', '', '86401', '1e3']) {
      expect(parse(`note=t1&t=${value}`)).toEqual({ note: 't1' })
    }
  })

  it('keeps a node id that starts with the panel name', () => {
    expect(parse('panel=map&node=map.concept-1')).toMatchObject({ panel: 'map', node: 'map.concept-1' })
    expect(parse('panel=chat&node=chat.message-1')).toMatchObject({ panel: 'chat', node: 'chat.message-1' })
    expect(parse('panel=vibe&node=vibe.branch-1')).toMatchObject({ panel: 'vibe', node: 'vibe.branch-1' })
    expect(parse('panel=vibe&node=note.concept-1')).toMatchObject({ panel: 'vibe', node: 'note.concept-1' })
  })

  it('drops an unknown panel', () => {
    expect(parse('panel=settings')).toEqual({})
  })

  it('drops empty and oversized values', () => {
    expect(parse('note=&sec=')).toEqual({})
    expect(parse(`note=${'x'.repeat(300)}`)).toEqual({})
  })
})

describe('writeNoteUrlState', () => {
  it('serializes video time including zero and replaces the previous value', () => {
    const params = writeNoteUrlState(new URLSearchParams('note=t1&t=90&keep=1'), { note: 't1', t: 0 }, TEST_URL_PANELS)
    expect(Object.fromEntries(params)).toEqual({ note: 't1', keep: '1', t: '0' })
    const cleared = writeNoteUrlState(new URLSearchParams('note=t1&t=90'), { note: 't1' }, TEST_URL_PANELS)
    expect(Object.fromEntries(cleared)).toEqual({ note: 't1' })
  })

  it('serializes the state into the owned parameters', () => {
    const params = writeNoteUrlState(new URLSearchParams(), {
      note: 't1',
      sec: 'intro',
      pdf: 'h',
      p: 3,
      panel: 'chat',
      node: 'n',
    }, TEST_URL_PANELS)
    expect(Object.fromEntries(params)).toEqual({ note: 't1', sec: 'intro', pdf: 'h', p: '3', panel: 'chat', node: 'n' })
  })

  it('replaces owned parameters and keeps unrelated ones', () => {
    const params = writeNoteUrlState(new URLSearchParams('note=old&sec=old&importedTaskId=x&utm=1'), { note: 'new' }, TEST_URL_PANELS)
    expect(Object.fromEntries(params)).toEqual({ importedTaskId: 'x', utm: '1', note: 'new' })
  })

  it('omits invalid values instead of writing them', () => {
    const params = writeNoteUrlState(new URLSearchParams(), { note: 't1', p: 0, panel: 'bogus' as never, sec: '' }, TEST_URL_PANELS)
    expect(Object.fromEntries(params)).toEqual({ note: 't1' })
  })

  it('round-trips through parse', () => {
    const state = { note: 't1', sec: '例子-1', pdf: 'h', p: 12, panel: 'map' as const, node: 'a b' }
    expect(parseNoteUrlState(writeNoteUrlState(new URLSearchParams(), state, TEST_URL_PANELS), TEST_URL_PANELS)).toEqual(state)
  })

  it('keeps a searched conversation with its document through a round trip', () => {
    const state = { note: 't1', panel: 'chat' as const, conversation: 'conv-7' }
    expect(parseNoteUrlState(writeNoteUrlState(new URLSearchParams(), state, TEST_URL_PANELS), TEST_URL_PANELS)).toEqual(state)
  })

  it('drops the conversation parameter once another document is opened', () => {
    const params = writeNoteUrlState(new URLSearchParams('note=t1&panel=chat&conversation=conv-7'), { note: 't2' }, TEST_URL_PANELS)
    expect(Object.fromEntries(params)).toEqual({ note: 't2' })
  })
})
