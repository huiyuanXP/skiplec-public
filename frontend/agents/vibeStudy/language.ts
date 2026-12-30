import { count, prose } from '../../lib/contentLanguage'

/** The note body's language when one language clearly dominates; otherwise null. */
export type NoteLanguage = 'zh' | 'en' | null

const KANA_OR_HANGUL = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu
const HAN = /\p{Script=Han}/gu
const LATIN_WORD = /\p{Script=Latin}{2,}/gu
const ENGLISH_FUNCTION_WORD = /(?<![\p{Script=Latin}])(?:the|of|and|is|to)(?![\p{Script=Latin}])/giu
const ENGLISH_QUESTION_WORD =
  /(?<![\p{Script=Latin}])(?:what|why|how|when|where|which|who|whom|whose|is|are|was|were|do|does|did|can|could|should|would|will|explain|describe|compare|difference|mean)(?![\p{Script=Latin}])/giu
// A Chinese question usually carries a Chinese question word, particle or grammatical hinge.
// A few Han characters alone can be a technical term inside an English question ("What is 正规方程?").
const CHINESE_QUESTION_MARKER =
  /什么|为什么|为何|怎么|怎样|如何|哪|哪里|哪个|哪些|吗|呢|是否|有没有|能不能|可不可以|区别|解释|说明|比较|请问|请|一下|多少|几|谁|何时|为啥|咋|和|与|还是|或者|以及|没有|不用|而不用/gu

export function detectNoteLanguage(content: string): NoteLanguage {
  const text = prose(String(content ?? ''))
  if (count(text, KANA_OR_HANGUL) > 0) return null
  const han = count(text, HAN)
  const words = count(text, LATIN_WORD)
  if (han >= 10 && han >= 3 * words) return 'zh'
  if (words >= 5 && words >= han) {
    const functionWords = count(text, ENGLISH_FUNCTION_WORD)
    if (functionWords / words >= 0.08) return 'en'
  }
  return null
}

/** The learner question's language, recognizing Chinese skeletons with English terms; otherwise null. */
export function detectQuestionLanguage(question: string): NoteLanguage {
  const text = prose(String(question ?? ''))
  if (count(text, KANA_OR_HANGUL) > 0) return null
  const han = count(text, HAN)
  const words = count(text, LATIN_WORD)
  if (han > 0) {
    if (count(text, CHINESE_QUESTION_MARKER) > 0) return 'zh'
    if (count(text, ENGLISH_QUESTION_WORD) > 0) return 'en'
    if (han >= 2 && /[?？]/.test(text)) return 'zh'
  }
  if ((words >= 2 || (words >= 1 && count(text, ENGLISH_QUESTION_WORD) > 0)) && words >= han) {
    const functionWords = count(text, ENGLISH_FUNCTION_WORD)
    if (count(text, ENGLISH_QUESTION_WORD) > 0 || functionWords / words >= 0.08) return 'en'
  }
  return null
}
