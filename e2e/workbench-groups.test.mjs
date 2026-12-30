import { expect, it } from 'vitest'
import { scenarioSeconds, workbenchGroup } from './workbench-groups.mjs'

const scenarios = ['knowledge', 'chat', 'outline', 'passage', 'split', 'video', 'history']

function splitGroups(names, count, seconds) {
  return Array.from({ length: count }, (_, index) => workbenchGroup(names, `${index + 1}/${count}`, seconds))
}

it.each([1, 2, 3, 4, 5])('covers each scenario exactly once across %i groups', (count) => {
  for (const names of [scenarios, [...scenarios, 'new-scenario']]) {
    expect(splitGroups(names, count).flat().sort()).toEqual([...names].sort())
  }
})

it.each([1, 2, 3])('balances all measured scenarios across %i groups', (count) => {
  const names = Object.keys(scenarioSeconds)
  const groups = splitGroups(names, count)
  expect(groups.flat().sort()).toEqual([...names].sort())
  const totals = groups.map((group) => group.reduce((sum, name) => sum + scenarioSeconds[name], 0))
  const max = Math.max(...totals)
  expect((max - Math.min(...totals)) / max).toBeLessThanOrEqual(0.15)
})

it('repeats the same assignment and keeps registration order within each group', () => {
  const names = Object.keys(scenarioSeconds)
  const groups = splitGroups([...names], 3)
  expect(splitGroups([...names], 3)).toEqual(groups)
  for (const group of groups) {
    expect(group).toEqual(names.filter((name) => group.includes(name)))
  }
})

it('assigns longest first and breaks load ties by group number', () => {
  const seconds = { short: 2, first: 4, second: 4, long: 8 }
  expect(splitGroups(Object.keys(seconds), 2, seconds)).toEqual([
    ['short', 'long'],
    ['first', 'second'],
  ])
})

it('uses the table average for new names and breaks duration ties by registration order', () => {
  const seconds = { long: 9, medium: 6, short: 3 }
  expect(splitGroups(['toString', 'medium', 'new', 'long', 'short'], 2, seconds)).toEqual([
    ['new', 'long'],
    ['toString', 'medium', 'short'],
  ])
})

it('only schedules names still registered', () => {
  const seconds = { long: 9, medium: 6, short: 3 }
  expect(splitGroups(['medium', 'short'], 2, seconds)).toEqual([['medium'], ['short']])
})

it('leaves excess groups empty even at the largest valid group count', () => {
  const seconds = { short: 3, long: 9 }
  const names = Object.keys(seconds)
  expect(workbenchGroup(names, '3/3', seconds)).toEqual([])
  expect(workbenchGroup(names, '1/9007199254740991', seconds)).toEqual(['long'])
  expect(workbenchGroup(names, '9007199254740991/9007199254740991', seconds)).toEqual([])
})

it.each(['0/3', '4/3', 'a/b', '1/0', '2', '2/3/4', '1.5/3', '1/9007199254740992'])(
  'rejects invalid group %s',
  (group) => {
    expect(() => workbenchGroup(scenarios, group)).toThrow('Invalid --group')
  },
)
