/**
 * Static checks for layout rules that code can decide:
 * 1. `role="menu"` lives only in `components/ui/Menu.tsx`.
 * 2. An interactive separator (`role="separator"` with `aria-valuenow`) lives only in `ui/Divider.tsx`.
 * 3. A panel contribution marked `ownHeader` renders `PanelHeader` in its component's import graph.
 *
 * `scripts/layoutAudit.test.ts` fails on any new finding; known existing violations stay
 * listed in `KNOWN_VIOLATIONS` so fixing one fails until its entry is removed.
 */
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { collectTsxFiles } from './iconButtonAudit'

export type LayoutRule = 'menu' | 'divider' | 'panelHeader'

export interface LayoutFinding {
  rule: LayoutRule
  /** Repository-relative path to the contributing or offending file. */
  file: string
  line: number
  /** Panel id for `panelHeader`; a short description for the other rules. */
  detail: string
  message: string
  snippet: string
}

export interface KnownException {
  rule: LayoutRule
  file: string
  detail: string
  reason: string
}

export interface LayoutAuditResult {
  scannedFiles: number
  panelContributions: number
  findings: LayoutFinding[]
  known: LayoutFinding[]
  staleExceptions: KnownException[]
}

const MENU_FILE = 'frontend/components/ui/Menu.tsx'
const DIVIDER_FILE = 'frontend/components/ui/Divider.tsx'

export const KNOWN_VIOLATIONS: KnownException[] = [
  {
    rule: 'divider',
    file: 'frontend/offline/entry.tsx',
    detail: 'aria-valuenow separator',
    reason: '离线导出的单文件阅读器仍自带分栏分隔条，待另立事项接入 ui/Divider。',
  },
]

function relativePath(root: string, file: string): string {
  return path.relative(root, file).split(path.sep).join('/')
}

function propertyName(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text
  return null
}

function property(object: ts.ObjectLiteralExpression, name: string): ts.PropertyAssignment | undefined {
  for (const item of object.properties) {
    if (ts.isPropertyAssignment(item) && propertyName(item.name) === name) return item
  }
  return undefined
}

function unwrap(expression: ts.Expression): ts.Expression {
  let current = expression
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression
  }
  return current
}

function stringValue(node: ts.Node | undefined): string | null {
  if (!node) return null
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  if (ts.isJsxExpression(node) && node.expression) return stringValue(node.expression)
  if (ts.isParenthesizedExpression(node)) return stringValue(node.expression)
  return null
}

function jsxAttribute(node: ts.JsxElement | ts.JsxSelfClosingElement, name: string): ts.JsxAttribute | undefined {
  const attributes = ts.isJsxElement(node) ? node.openingElement.attributes : node.attributes
  for (const item of attributes.properties) {
    if (ts.isJsxAttribute(item) && item.name.getText() === name) return item
  }
  return undefined
}

function jsxHasRole(node: ts.JsxElement | ts.JsxSelfClosingElement, role: string): boolean {
  const attribute = jsxAttribute(node, 'role')
  return Boolean(attribute && stringValue(attribute.initializer) === role)
}

function snippetOf(sourceFile: ts.SourceFile, node: ts.Node): string {
  const text = node.getText(sourceFile).split('\n')[0].replace(/\s+/g, ' ').trim()
  return text.length > 120 ? `${text.slice(0, 117)}...` : text
}

function lineOf(sourceFile: ts.SourceFile, node: ts.Node): number {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
}

function importSpecifiers(sourceFile: ts.SourceFile): string[] {
  const found: string[] = []
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause
      const named = clause?.namedBindings
      const onlyTypes =
        Boolean(clause?.isTypeOnly) ||
        (named !== undefined && ts.isNamedImports(named) && named.elements.length > 0 &&
          named.elements.every((element) => element.isTypeOnly))
      if (!onlyTypes && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        found.push(node.moduleSpecifier.text)
      }
    }
    if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.exportClause
      const onlyTypes =
        clause !== undefined && ts.isNamedExports(clause) && clause.elements.length > 0 &&
        clause.elements.every((element) => element.isTypeOnly)
      if (!onlyTypes) found.push(node.moduleSpecifier.text)
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      found.push(node.arguments[0].text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return found
}

function resolveModule(root: string, fromFile: string, specifier: string): string | null {
  let base: string
  if (specifier.startsWith('.')) base = path.resolve(path.dirname(fromFile), specifier)
  else if (specifier.startsWith('@/')) base = path.resolve(root, 'frontend', specifier.slice(2))
  else return null
  const candidates = [
    base,
    `${base}.tsx`,
    `${base}.ts`,
    path.join(base, 'index.tsx'),
    path.join(base, 'index.ts'),
  ]
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate
  }
  return null
}

function rendersPanelHeader(file: string): boolean {
  const sourceFile = ts.createSourceFile(
    file,
    fs.readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
  let found = false
  const visit = (node: ts.Node) => {
    if (found) return
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const name = ts.isJsxElement(node) ? node.openingElement.tagName : node.tagName
      if (name.getText().split('.').pop() === 'PanelHeader') {
        found = true
        return
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return found
}

function componentReachesPanelHeader(root: string, startFile: string): boolean {
  const seen = new Set<string>()
  const queue = [startFile]
  while (queue.length > 0) {
    const file = queue.shift() as string
    if (seen.has(file)) continue
    seen.add(file)
    if (rendersPanelHeader(file)) return true
    if (!/\.(tsx?|jsx?)$/.test(file)) continue
    const sourceFile = ts.createSourceFile(
      file,
      fs.readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    )
    for (const specifier of importSpecifiers(sourceFile)) {
      const resolved = resolveModule(root, file, specifier)
      if (resolved && !seen.has(resolved)) queue.push(resolved)
    }
  }
  return false
}

function moduleSpecifierOf(expression: ts.Expression, sourceFile: ts.SourceFile, seen = new Set<ts.Node>()): string | null {
  const current = unwrap(expression)
  if (seen.has(current)) return null
  seen.add(current)
  let specifier: string | null = null
  const scan = (node: ts.Node) => {
    if (specifier) return
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      specifier = node.arguments[0].text
      return
    }
    ts.forEachChild(node, scan)
  }
  scan(current)
  if (specifier) return specifier
  if (ts.isIdentifier(current)) {
    let initializer: ts.Expression | undefined
    const find = (node: ts.Node) => {
      if (initializer) return
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === current.text) {
        initializer = node.initializer
        return
      }
      ts.forEachChild(node, find)
    }
    find(sourceFile)
    if (initializer) return moduleSpecifierOf(initializer, sourceFile, seen)
  }
  return null
}

export function auditLayout(root: string, exceptions: readonly KnownException[] = KNOWN_VIOLATIONS): LayoutAuditResult {
  const files = collectTsxFiles(root)
  const findings: LayoutFinding[] = []
  let panelContributions = 0

  for (const file of files) {
    const relative = relativePath(root, file)
    const sourceFile = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)

    const visit = (node: ts.Node): void => {
      if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
        const line = lineOf(sourceFile, node)
        if (relative !== MENU_FILE && jsxHasRole(node, 'menu')) {
          findings.push({
            rule: 'menu',
            file: relative,
            line,
            detail: 'role="menu"',
            message: '菜单改用 components/ui/Menu.tsx 的 MenuButton / useContextMenu / OverflowMenu。',
            snippet: snippetOf(sourceFile, node),
          })
        }
        if (relative !== DIVIDER_FILE && jsxHasRole(node, 'separator') && jsxAttribute(node, 'aria-valuenow')) {
          findings.push({
            rule: 'divider',
            file: relative,
            line,
            detail: 'aria-valuenow separator',
            message: '分界线改用 components/ui/Divider.tsx。',
            snippet: snippetOf(sourceFile, node),
          })
        }
      }

      if (ts.isPropertyAssignment(node) && propertyName(node.name) === 'ownHeader') {
        const value = unwrap(node.initializer)
        if (value.kind === ts.SyntaxKind.TrueKeyword && ts.isObjectLiteralExpression(node.parent)) {
          const object = node.parent
          const id = property(object, 'id')
          const component = property(object, 'component')
          let panelId: string | null = null
          if (id?.initializer) {
            const value = unwrap(id.initializer)
            panelId = stringValue(value) ??
              (ts.isPropertyAccessExpression(value) ? value.name.text : ts.isIdentifier(value) ? value.text : value.getText(sourceFile))
          }
          if (panelId) {
            panelContributions += 1
            const specifier = component ? moduleSpecifierOf(component.initializer, sourceFile) : null
            const componentFile = specifier ? resolveModule(root, file, specifier) : null
            const headerFound = componentFile ? componentReachesPanelHeader(root, componentFile) : false
            if (!headerFound) {
              findings.push({
                rule: 'panelHeader',
                file: relative,
                line: lineOf(sourceFile, node),
                detail: panelId,
                message:
                  '标记 ownHeader 的面板第一行使用 Workbench/PanelHeader' +
                  (componentFile ? `：${relativePath(root, componentFile)} 及其引用的组件里没有渲染它。` : '。'),
                snippet: snippetOf(sourceFile, node),
              })
            }
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sourceFile)
  }

  const remaining = [...findings]
  const known: LayoutFinding[] = []
  const staleExceptions: KnownException[] = []
  for (const exception of exceptions) {
    const index = remaining.findIndex(
      (finding) =>
        finding.rule === exception.rule && finding.file === exception.file && finding.detail === exception.detail,
    )
    if (index >= 0) known.push(...remaining.splice(index, 1))
    else staleExceptions.push(exception)
  }

  const order = (a: { file: string; line: number }, b: { file: string; line: number }) =>
    a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file)
  return {
    scannedFiles: files.length,
    panelContributions,
    findings: remaining.sort(order),
    known: known.sort(order),
    staleExceptions,
  }
}

export function describeLayoutFindings(result: LayoutAuditResult): string {
  const lines: string[] = []
  for (const finding of result.findings) lines.push(`${finding.file}:${finding.line}  ${finding.message}`)
  for (const exception of result.staleExceptions) {
    lines.push(`${exception.file}  ${exception.rule}/${exception.detail} 已知例外已不再出现，请从 KNOWN_VIOLATIONS 删除。`)
  }
  return lines.join('\n')
}
