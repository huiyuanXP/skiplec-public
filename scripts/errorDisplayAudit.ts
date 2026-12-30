/** Follow error text to visible output within each frontend or plugin source file. */
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

interface Exception {
  file: string
  snippet: string
  reason: string
}

const EXCEPTIONS: Exception[] = []

interface Finding {
  file: string
  line: number
  sink: string
  snippet: string
}

interface AuditResult {
  scannedFiles: number
  findings: Finding[]
}

const DISPLAY_ATTRIBUTES = new Set([
  'title',
  'placeholder',
  'alt',
  'aria-label',
  'aria-description',
  'aria-valuetext',
  'aria-roledescription',
  'aria-placeholder',
  'aria-braillelabel',
  'aria-brailleroledescription',
])
const NOTIFICATIONS = new Set(['notifyError', 'notify', 'alert'])
const ERROR_HELPERS = new Set(['captureError', 'describeApiError', 'clientErrorMessage', 'toMessage'])
const LOCALIZERS = new Set(['explainError', 'explainFailure', 'formatProviderError', 'localizeTranslationFailure'])
const ERROR_NAME =
  /^(?:error|err|failure|errorMessage|error_message|unavailable_reason)$|(?:Error|Failure|ErrorMessage|_error|_error_message)$/
const ERROR_COLLECTION = /^(?:errors|failures)$|(?:Errors|Failures)$/
const MESSAGE_OWNER = /^(?:state|run|status|notification)$|(?:State|Run|Status|Notification)$/

function sourceFiles(root: string): string[] {
  const files: string[] = []
  const walk = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        if (['node_modules', 'dist', 'build', 'test', 'tests', '__tests__'].includes(entry.name)) continue
        if (full !== path.join(root, 'frontend/offline')) walk(full)
      } else if (/\.tsx?$/.test(entry.name) && !/\.(?:test|spec)\.tsx?$/.test(entry.name)) {
        files.push(full)
      }
    }
  }
  for (const name of ['frontend', 'plugins']) {
    const directory = path.join(root, name)
    if (fs.existsSync(directory)) walk(directory)
  }
  return files.sort()
}

function unwrap(expr: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(expr) ||
    ts.isAsExpression(expr) ||
    ts.isTypeAssertionExpression(expr) ||
    ts.isNonNullExpression(expr) ||
    ts.isSatisfiesExpression(expr) ||
    ts.isAwaitExpression(expr)
  )
    expr = expr.expression
  return expr
}

function nameOf(expr: ts.Expression): string {
  const node = unwrap(expr)
  if (ts.isIdentifier(node)) return node.text
  if (ts.isPropertyAccessExpression(node)) return node.name.text
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression))
    return node.argumentExpression.text
  return ''
}

function callName(node: ts.CallExpression): string {
  const callee = unwrap(node.expression)
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'current' && nameOf(callee.expression) === 'tRef') {
    return 't'
  }
  return nameOf(callee)
}

function catchParameter(node: ts.Node): boolean {
  if (ts.isCatchClause(node.parent)) return true
  if (!ts.isParameter(node)) return false
  const fn = node.parent
  return ts.isCallExpression(fn.parent) && nameOf(fn.parent.expression) === 'catch' && fn.parameters[0] === node
}

/** A known safe initializer takes precedence over a suggestive variable name. */
type Text = 'safe' | 'unknown' | 'error'

function combine(values: Text[]): Text {
  if (values.includes('error')) return 'error'
  return values.length && values.every((value) => value === 'safe') ? 'safe' : 'unknown'
}

function inspectFile(source: ts.SourceFile, checker: ts.TypeChecker, report: (node: ts.Node, sink: string) => void) {
  const sinks: (ts.JsxExpression | ts.CallExpression)[] = []
  const calls = new Map<ts.Symbol, ts.CallExpression[]>()
  const currentCall = new Map<ts.FunctionLikeDeclaration, ts.CallExpression>()

  function symbol(id: ts.Identifier) {
    return ts.isShorthandPropertyAssignment(id.parent)
      ? checker.getShorthandAssignmentValueSymbol(id.parent)
      : checker.getSymbolAtLocation(id)
  }

  // A setter can be called after the JSX, or inside a callback in a nested scope.
  function collect(node: ts.Node): void {
    if (ts.isJsxExpression(node)) sinks.push(node)
    if (ts.isCallExpression(node)) {
      const name = callName(node)
      if (name === 't' || NOTIFICATIONS.has(name)) sinks.push(node)
      if (ts.isIdentifier(node.expression)) {
        const target = symbol(node.expression)
        if (target?.valueDeclaration) {
          const uses = calls.get(target) ?? []
          uses.push(node)
          calls.set(target, uses)
        }
      }
    }
    ts.forEachChild(node, collect)
  }
  collect(source)

  function returned(body: ts.ConciseBody): Text {
    if (!ts.isBlock(body)) return classify(body)
    const values: Text[] = []
    function visit(node: ts.Node): void {
      if (ts.isFunctionLike(node)) return
      if (ts.isReturnStatement(node) && node.expression) values.push(classify(node.expression))
      else ts.forEachChild(node, visit)
    }
    visit(body)
    return combine(values)
  }

  function initializers(id: ts.Identifier): ts.Expression[] {
    const declaration = symbol(id)?.valueDeclaration
    if (!declaration || declaration.getSourceFile() !== source) return []
    if (ts.isParameter(declaration)) {
      const fn = declaration.parent
      if (!ts.isFunctionDeclaration(fn) && !ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return []
      const call = currentCall.get(fn)
      const name = ts.isVariableDeclaration(fn.parent) ? fn.parent.name : fn.name
      const target = name && ts.isIdentifier(name) && symbol(name)
      const uses = call ? [call] : target ? (calls.get(target) ?? []) : []
      const index = fn.parameters.indexOf(declaration)
      return uses.flatMap((use) => use.arguments[index] ?? [])
    }
    if (ts.isVariableDeclaration(declaration)) return declaration.initializer ? [declaration.initializer] : []
    if (!ts.isBindingElement(declaration) || !ts.isArrayBindingPattern(declaration.parent)) return []
    const pattern = declaration.parent
    if (pattern.elements[0] !== declaration || !ts.isVariableDeclaration(pattern.parent)) return []
    const init = pattern.parent.initializer
    if (!init || !ts.isCallExpression(init) || callName(init) !== 'useState') return []
    const setter = pattern.elements[1]
    const target = setter && ts.isBindingElement(setter) && ts.isIdentifier(setter.name) && symbol(setter.name)
    const updates = target ? (calls.get(target) ?? []) : []
    return [...init.arguments, ...updates.flatMap((call) => call.arguments[0] ?? [])]
  }

  function identifier(id: ts.Identifier): Text {
    const declaration = symbol(id)?.valueDeclaration
    if (declaration && catchParameter(declaration)) return 'error'
    if (declaration && ts.isBindingElement(declaration) && ts.isObjectBindingPattern(declaration.parent)) {
      const key = (declaration.propertyName ?? declaration.name).getText()
      const owner = declaration.parent.parent
      if (ts.isVariableDeclaration(owner) && owner.initializer) {
        const value = property(owner.initializer, key)
        if (value !== 'unknown') return value
      }
      if (ERROR_NAME.test(key) || (catchParameter(owner) && (key === 'message' || key === 'detail'))) return 'error'
    }
    const value = combine(
      initializers(id).map((init) =>
        ts.isArrowFunction(init) || ts.isFunctionExpression(init) ? returned(init.body) : classify(init),
      ),
    )
    return value === 'unknown' && ERROR_NAME.test(id.text) ? 'error' : value
  }

  // A status object may contain translated text in every branch, including error states.
  function fieldValue(expr: ts.Expression, key: string, seen = new Set<ts.Expression>()): Text {
    const node = unwrap(expr)
    if (seen.has(node)) return 'unknown'
    if (ts.isIdentifier(node)) {
      seen.add(node)
      const values = initializers(node).filter((value) => value.kind !== ts.SyntaxKind.NullKeyword)
      const result = combine(values.map((value) => fieldValue(value, key, seen)))
      seen.delete(node)
      return result
    }
    if (key === 'detail' && ts.isCallExpression(node)) {
      const callee = unwrap(node.expression)
      if (ts.isPropertyAccessExpression(callee)) {
        if (callee.name.text === 'json' || (callee.name.text === 'parse' && nameOf(callee.expression) === 'JSON'))
          return 'error'
      }
    }
    if (!ts.isObjectLiteralExpression(node)) return 'unknown'
    for (const prop of [...node.properties].reverse()) {
      if (ts.isSpreadAssignment(prop)) return 'unknown'
      if (prop.name.getText() !== key) continue
      if (ts.isPropertyAssignment(prop)) return classify(prop.initializer)
      if (ts.isShorthandPropertyAssignment(prop)) return classify(prop.name)
    }
    return 'unknown'
  }

  function property(owner: ts.Expression, key: string): Text {
    if (!ERROR_NAME.test(key) && key !== 'message' && key !== 'detail') return 'unknown'
    const value = fieldValue(owner, key)
    if (value !== 'unknown') return value
    if (ERROR_NAME.test(key) || (key === 'message' && MESSAGE_OWNER.test(nameOf(owner)))) return 'error'
    return classify(owner)
  }

  function call(node: ts.CallExpression): Text {
    const callee = unwrap(node.expression)
    const name = callName(node)
    if (LOCALIZERS.has(name) || name === 't' || name === 'Boolean') return 'safe'
    if (ERROR_HELPERS.has(name)) return 'error'
    if (name === 'String' && node.arguments.length) return classify(node.arguments[0])
    if (name === 'trim' && ts.isPropertyAccessExpression(callee)) return classify(callee.expression)
    if (!ts.isIdentifier(callee)) return 'unknown'
    const declaration = symbol(callee)?.valueDeclaration
    if (!declaration || declaration.getSourceFile() !== source) return 'unknown'
    const fn =
      ts.isVariableDeclaration(declaration) && declaration.initializer ? unwrap(declaration.initializer) : declaration
    if (!(ts.isFunctionDeclaration(fn) || ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) || !fn.body)
      return 'unknown'
    // Resolve a helper's parameters at this call site so separate uses stay independent.
    if (currentCall.has(fn)) return 'unknown'
    currentCall.set(fn, node)
    const value = returned(fn.body)
    currentCall.delete(fn)
    return value
  }

  // Local validation tables hold fixed translation keys, sometimes parameterized by a constant.
  function fixedKeys(owner: ts.Expression): boolean {
    const id = unwrap(owner)
    if (!ts.isIdentifier(id)) return false
    const declaration = symbol(id)?.valueDeclaration
    if (!declaration || !ts.isVariableDeclaration(declaration) || !declaration.initializer) return false
    const table = unwrap(declaration.initializer)
    if (!ts.isObjectLiteralExpression(table) || !table.properties.length) return false
    return table.properties.every((prop) => {
      if (!ts.isPropertyAssignment(prop)) return false
      const value = unwrap(prop.initializer)
      const text = classify(value)
      if (text !== 'unknown') return text === 'safe'
      return (
        ts.isTemplateExpression(value) &&
        value.templateSpans.every(
          ({ expression }) => ts.isIdentifier(expression) && /^[A-Z][A-Z0-9_]*$/.test(expression.text),
        )
      )
    })
  }

  function expressionValue(node: ts.Expression): Text {
    if (ts.isIdentifier(node)) return identifier(node)
    if (ts.isElementAccessExpression(node) && ERROR_COLLECTION.test(nameOf(node.expression)))
      return fixedKeys(node.expression) ? 'safe' : 'error'
    if (ts.isElementAccessExpression(node) && ts.isObjectLiteralExpression(node.expression)) {
      return combine(
        node.expression.properties.map((prop) =>
          ts.isPropertyAssignment(prop) ? classify(prop.initializer) : 'unknown',
        ),
      )
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
      return property(node.expression, nameOf(node))
    if (ts.isCallExpression(node)) return call(node)
    if (ts.isObjectLiteralExpression(node)) {
      for (const prop of node.properties) {
        if (ts.isPropertyAssignment(prop) && classify(prop.initializer) === 'error') return 'error'
        if (ts.isShorthandPropertyAssignment(prop) && classify(prop.name) === 'error') return 'error'
        if (ts.isSpreadAssignment(prop) && classify(prop.expression) === 'error') return 'error'
      }
      return 'unknown'
    }
    if (ts.isConditionalExpression(node)) return combine([classify(node.whenTrue), classify(node.whenFalse)])
    if (ts.isTemplateExpression(node)) return combine(node.templateSpans.map((span) => classify(span.expression)))
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind
      if (op === ts.SyntaxKind.AmpersandAmpersandToken) return classify(node.right)
      if (
        op === ts.SyntaxKind.QuestionQuestionToken ||
        op === ts.SyntaxKind.BarBarToken ||
        op === ts.SyntaxKind.PlusToken
      ) {
        return combine([classify(node.left), classify(node.right)])
      }
      return 'safe'
    }
    if (
      ts.isJsxElement(node) ||
      ts.isJsxSelfClosingElement(node) ||
      ts.isJsxFragment(node) ||
      ts.isLiteralExpression(node) ||
      ts.isPrefixUnaryExpression(node) ||
      node.kind === ts.SyntaxKind.TrueKeyword ||
      node.kind === ts.SyntaxKind.FalseKeyword ||
      node.kind === ts.SyntaxKind.NullKeyword
    )
      return 'safe'
    return 'unknown'
  }

  // Break cycles through recursive helpers and setters that refer to their own state.
  const active = new Set<ts.Expression>()
  function classify(expr: ts.Expression): Text {
    const node = unwrap(expr)
    if (active.has(node)) return 'unknown'
    active.add(node)
    const value = expressionValue(node)
    active.delete(node)
    return value
  }

  for (const node of sinks) {
    if (ts.isJsxExpression(node)) {
      if (!node.expression) continue
      const attribute = ts.isJsxAttribute(node.parent) ? node.parent : undefined
      if (attribute && !DISPLAY_ATTRIBUTES.has(attribute.name.getText())) continue
      if (classify(node.expression) === 'error') report(attribute ?? node, attribute?.name.getText() ?? 'JSX')
    } else {
      const name = callName(node)
      // NotificationSystem explains the message of error notifications when it renders them.
      if (name === 'notifyError') {
        if (node.arguments[0] && classify(node.arguments[0]) === 'error') report(node, name)
      } else if (node.arguments.some((arg) => classify(arg) === 'error')) report(node, name)
    }
  }
}

export function auditErrorDisplay(root: string, exceptions: readonly Exception[] = EXCEPTIONS): AuditResult {
  const files = sourceFiles(root)
  // Bind local symbols (including shadowed names) without loading dependencies or ambient types.
  const program = ts.createProgram(files, {
    noLib: true,
    noResolve: true,
    types: [],
    moduleDetection: ts.ModuleDetectionKind.Force,
    jsx: ts.JsxEmit.Preserve,
  })
  const checker = program.getTypeChecker()
  const findings: Finding[] = []
  const unused = new Set(exceptions)
  for (const source of program.getSourceFiles()) {
    const file = path.relative(root, source.fileName).split(path.sep).join('/')
    inspectFile(source, checker, (node, sink) => {
      const snippet = node.getText(source).replace(/\s+/g, ' ').trim()
      const exception = exceptions.find(
        (entry) => unused.has(entry) && entry.file === file && entry.snippet === snippet,
      )
      if (exception) {
        unused.delete(exception)
        return
      }
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
      findings.push({ file, line, sink, snippet })
    })
  }
  for (const { file, snippet, reason } of unused) {
    findings.push({ file, line: 0, sink: '失效例外', snippet: `${snippet} (${reason})` })
  }
  return { scannedFiles: files.length, findings }
}

export function describeErrorFindings({ findings }: AuditResult): string {
  if (!findings.length) return ''
  return [
    `报错显示检查发现 ${findings.length} 项`,
    ...findings.map(({ file, line, sink, snippet }) => `${file}:${line}  ${sink}  ${snippet}`),
    '用 explainError(error, t) 转换后再显示。请删除失效例外。',
  ].join('\n')
}
