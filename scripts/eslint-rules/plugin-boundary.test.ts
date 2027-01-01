import fs from 'node:fs'
import path from 'node:path'
import { Linter } from 'eslint'
import parser from '@typescript-eslint/parser'
import { describe, expect, it } from 'vitest'
import rule from './plugin-boundary.cjs'

const root = path.resolve(process.cwd())
const exceptions = JSON.parse(
  fs.readFileSync(path.join(root, 'scripts/eslint-rules/plugin-boundary.json'), 'utf8'),
) as Array<{ file: string; import: string; issue: string }>

const linter = new Linter()
linter.defineParser('typescript', parser)
linter.defineRule('plugin-boundary', rule)

function lint(code: string, repoPath: string) {
  return linter.verify(
    code,
    {
      parser: 'typescript',
      parserOptions: { ecmaVersion: 2020, sourceType: 'module', ecmaFeatures: { jsx: true } },
      rules: { 'plugin-boundary': 'error' },
    },
    path.join(root, repoPath),
  )
}

function pluginBoundaryErrors(code: string, repoPath: string) {
  return lint(code, repoPath).filter((message) => message.ruleId === 'plugin-boundary')
}

describe('plugin boundary', () => {
  it('rejects core code importing plugin code', () => {
    const errors = pluginBoundaryErrors(
      "import { vibeStudyPlugin } from './components/VibeStudy/plugin'\n",
      'frontend/App.tsx',
    )
    expect(errors).toHaveLength(1)
    expect(errors[0].message).toContain('frontend/components/VibeStudy/plugin')
    expect(errors[0].message).toContain('frontend/platform')
    expect(pluginBoundaryErrors("import '../agents/vibeStudy/format.ts'\n", 'frontend/App.tsx')).toHaveLength(1)
  })

  it('rejects plugin code importing frontend, including the @/ alias', () => {
    const relative = pluginBoundaryErrors(
      "import { lazyComponent } from '../../frontend/platform/lazyComponent'\n",
      'plugins/demo/index.tsx',
    )
    expect(relative.map((error) => error.message)).toEqual([
      expect.stringContaining('frontend/platform/lazyComponent'),
    ])
    const alias = pluginBoundaryErrors(
      "import { controlQuietButton } from '@/components/ui/controls'\n",
      'plugins/demo/index.tsx',
    )
    expect(alias.map((error) => error.message)).toEqual([
      expect.stringContaining('frontend/components/ui/controls'),
    ])
    expect(alias[0].message).toContain('sdk/')
  })

  it('allows plugins to import their own files, sdk and npm packages', () => {
    const errors = pluginBoundaryErrors(
      [
        "import { Context } from '@deepseek-ai/cordis'",
        "import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'",
        "import type { Client } from '@skiplec/client'",
        "import { client } from '../../sdk/ts/client/src/index'",
        "import { local } from './local'",
      ].join('\n'),
      'plugins/demo/index.tsx',
    )
    expect(errors).toEqual([])
  })

  it('rejects dynamic imports and import type references', () => {
    const dynamic = pluginBoundaryErrors(
      "export const load = () => import('../../frontend/platform/lazyComponent')\n",
      'plugins/demo/index.tsx',
    )
    expect(dynamic).toHaveLength(1)
    const typeImport = pluginBoundaryErrors(
      "import type { CourseActionOwner } from '../../frontend/platform/slots'\n",
      'plugins/demo/index.tsx',
    )
    expect(typeImport).toHaveLength(1)
    const typeImportExpression = pluginBoundaryErrors(
      "type Owner = import('./components/VibeStudy/plugin').Owner\n",
      'frontend/App.tsx',
    )
    expect(typeImportExpression).toHaveLength(1)
    expect(typeImportExpression[0].message).toContain('frontend/components/VibeStudy/plugin')
  })

  it('lets listed exceptions pass and reports stale ones', () => {
    const single = exceptions.find(
      (entry) => exceptions.filter((candidate) => candidate.file === entry.file).length === 1,
    )
    if (!single) throw new Error('plugin-boundary.json needs one file with a single exception')
    const specifier = path
      .relative(path.dirname(path.join(root, single.file)), path.join(root, single.import))
      .split(path.sep)
      .join('/')
    const allowed = pluginBoundaryErrors(
      `import '${specifier.startsWith('.') ? specifier : `./${specifier}`}'\n`,
      single.file,
    )
    expect(allowed).toEqual([])
    const stale = pluginBoundaryErrors('export const value = 1\n', single.file)
    expect(stale).toHaveLength(1)
    expect(stale[0].message).toContain('stale')
    expect(stale[0].message).toContain(single.import)
  })
})
