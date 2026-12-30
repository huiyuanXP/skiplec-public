import { describe, expect, it } from 'vitest'
import { KNOWN_OPERATION_LABELS, operationLabelKey, PROPOSAL_NOTICE_MESSAGES } from './proposalPresentation'

describe('proposalPresentation', () => {
  it.each([
    ['knowledge.bulk_update', 'Change knowledge points'],
    ['knowledge.delete', 'Delete knowledge points'],
    ['knowledge.restore', 'Restore knowledge points'],
    ['knowledge.merge', 'Merge knowledge points'],
    ['knowledge.undo', 'Undo knowledge change'],
    ['knowledge.export', 'Export knowledge points'],
    ['knowledge.list_answers', 'List answers'],
    ['knowledge.void_answer', 'Void answer'],
  ])('labels %s as %s', (operation, label) => {
    expect(KNOWN_OPERATION_LABELS[operation]).toBe(label)
    expect(operationLabelKey({ operation, input: {} })).toBe(label)
  })

  it('leaves an unknown operation unlabeled', () => {
    expect(operationLabelKey({ operation: 'knowledge.unknown', input: {} })).toBeNull()
  })

  it('explains why confirming a knowledge proposal changes nothing', () => {
    expect(PROPOSAL_NOTICE_MESSAGES).toEqual({
      term_exists: 'You already have this knowledge point; the difference is shown below and applying changes nothing.',
      term_in_trash: 'This term is in the trash; restore it instead of creating it.',
    })
  })
})
