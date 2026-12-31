// ESLint 8 --rulesdir loads only .js files; this re-exports the CommonJS rule.
import rule from './plugin-boundary.cjs'

export const meta = rule.meta
export const create = rule.create
