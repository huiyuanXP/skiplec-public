'use strict'

const fs = require('node:fs')
const path = require('node:path')

const REPO_ROOT = path.resolve(__dirname, '../..')
const EXCEPTIONS_FILE = path.join(__dirname, 'plugin-boundary.json')
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.css', '.json']

// Vibe Study code still lives in frontend/; remove these entries when #184 moves it into plugins/vibe-study.
const VIBE_STUDY_DIRS = ['frontend/components/VibeStudy', 'frontend/agents/vibeStudy']
const VIBE_STUDY_MODULES = ['frontend/services/api/vibeStudyApi']
// Cheat sheet code still lives in frontend/; remove these entries when #183 moves it into plugins/cheatsheet.
const CHEAT_SHEET_MODULES = [
  'frontend/services/api/cheatSheetApi',
  'frontend/pages/Courses/CheatSheetDialog',
  'frontend/pages/Courses/useCheatSheets',
  'frontend/pages/Courses/pollCheatSheetTask',
  'frontend/pages/Courses/cheatSheetMarkdown',
  'frontend/pages/Courses/cheatSheetPrint',
]

function stripExtension(filePath) {
  return filePath.replace(/\.(?:tsx?|jsx?|mjs|cjs|css|json)$/, '')
}

function normalizeRepoPath(filePath) {
  return stripExtension(filePath.split(path.sep).join('/').replace(/^\.\//, ''))
}

function fileExists(repoPath) {
  const full = path.join(REPO_ROOT, repoPath)
  if (fs.existsSync(full) && fs.statSync(full).isFile()) return true
  return SOURCE_EXTENSIONS.some((extension) => fs.existsSync(full + extension))
}

function loadExceptions() {
  const raw = JSON.parse(fs.readFileSync(EXCEPTIONS_FILE, 'utf8'))
  const byFile = new Map()
  for (const entry of raw) {
    if (!fileExists(entry.file)) {
      throw new Error(`plugin-boundary: exception file does not exist: ${entry.file}`)
    }
    const file = normalizeRepoPath(entry.file)
    const target = normalizeRepoPath(entry.import)
    if (!byFile.has(file)) byFile.set(file, [])
    byFile.get(file).push({ file, target, issue: entry.issue })
  }
  return byFile
}

const EXCEPTIONS_BY_FILE = loadExceptions()

function isPluginCode(repoPath) {
  if (repoPath.startsWith('plugins/')) return true
  if (VIBE_STUDY_DIRS.some((dir) => repoPath === dir || repoPath.startsWith(`${dir}/`))) return true
  return [...VIBE_STUDY_MODULES, ...CHEAT_SHEET_MODULES].includes(repoPath)
}

// Returns the repo-relative target without extension, or null for npm packages, sdk aliases and paths outside the repo.
function resolveSpecifier(source, filename) {
  if (source === '.' || source === '..' || source.startsWith('./') || source.startsWith('../')) {
    const absolute = path.resolve(path.dirname(filename), source)
    const relative = path.relative(REPO_ROOT, absolute)
    if (relative.startsWith('..') || path.isAbsolute(relative)) return null
    return normalizeRepoPath(relative)
  }
  if (source.startsWith('@/')) return normalizeRepoPath(`frontend/${source.slice(2)}`)
  return null
}

function literalString(node) {
  return node && node.type === 'Literal' && typeof node.value === 'string' ? node.value : null
}

function importTypeSource(node) {
  // @typescript-eslint/parser 5 uses `parameter`; newer versions rename it to `argument`.
  const argument = node.argument || node.parameter
  return argument && argument.type === 'TSLiteralType' ? argument.literal : argument
}

module.exports = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Enforce the frontend plugin boundary between plugins/<id>/, frontend/ core and sdk/',
    },
    schema: [],
    messages: {
      plugin:
        'Plugin boundary: files in plugins/{{plugin}}/ may import only that plugin\'s files, sdk/ and npm packages; "{{source}}" resolves to "{{target}}". Move shared code into sdk/ and reach core through a slot registered in frontend/platform.',
      core:
        'Plugin boundary: core frontend code cannot import plugin code; "{{source}}" resolves to "{{target}}". Expose the capability through a slot in frontend/platform.',
      stale:
        'Plugin boundary: the exception for "{{target}}" in scripts/eslint-rules/plugin-boundary.json is stale because this file no longer imports it.',
    },
  },

  create(context) {
    const filename = path.resolve(context.getFilename())
    const relative = path.relative(REPO_ROOT, filename)
    if (relative.startsWith('..') || path.isAbsolute(relative)) return {}
    const file = normalizeRepoPath(relative)
    const isPluginFile = file.startsWith('plugins/')
    const isFrontendFile = file.startsWith('frontend/')
    if (!isPluginFile && !isFrontendFile) return {}

    const pluginMatch = /^plugins\/([^/]+)\//.exec(file)
    const pluginId = pluginMatch ? pluginMatch[1] : null
    const coreFile = isFrontendFile && !isPluginCode(file)
    const fileExceptions = EXCEPTIONS_BY_FILE.get(file) || []
    const exceptionTargets = new Set(fileExceptions.map((entry) => entry.target))
    const seenTargets = new Set()

    function check(node, sourceNode) {
      const specifier = literalString(sourceNode)
      if (specifier === null) return
      const target = resolveSpecifier(specifier, filename)
      if (target === null) return
      seenTargets.add(target)
      if (exceptionTargets.has(target)) return
      if (isPluginFile && pluginId) {
        if (target.startsWith(`plugins/${pluginId}/`) || target.startsWith('sdk/')) return
        context.report({ node, messageId: 'plugin', data: { plugin: pluginId, source: specifier, target } })
      } else if (coreFile && isPluginCode(target)) {
        context.report({ node, messageId: 'core', data: { source: specifier, target } })
      }
    }

    return {
      ImportDeclaration(node) {
        check(node.source, node.source)
      },
      ExportNamedDeclaration(node) {
        if (node.source) check(node.source, node.source)
      },
      ExportAllDeclaration(node) {
        check(node.source, node.source)
      },
      ImportExpression(node) {
        check(node.source, node.source)
      },
      TSImportType(node) {
        check(node, importTypeSource(node))
      },
      'Program:exit'(node) {
        for (const entry of fileExceptions) {
          if (!seenTargets.has(entry.target)) {
            context.report({ node, messageId: 'stale', data: { target: entry.target } })
          }
        }
      },
    }
  },
}
