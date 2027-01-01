/**
 * An explanation as one text: the rule summary and, for a whiteboard, its page sentences.
 * The server judges a retelling against the same text (`reference_of` in `vibe_study/retell.py`).
 */
export function referenceOf(summary: string, steps: Array<{ say: string; term?: string | null }>): string {
  return [
    summary,
    ...steps.map((step, index) => `${index + 1}. ${step.term ? step.term + ' · ' : ''}${step.say}`),
  ].join('\n')
}
