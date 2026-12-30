/**
 * Static audit of icon-only controls: every clickable control whose visible
 * content is only an icon must carry an accessible name and sit inside a
 * `Tooltip`, so pointer and keyboard users can read what it does.
 *
 * `scripts/iconButtonAudit.test.ts` fails the test run on any finding;
 * `scripts/audit-icon-buttons.ts` prints the same data for humans.
 */
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

type JsxNode = ts.JsxElement | ts.JsxSelfClosingElement
type TextContent = { visible: boolean; accessible: boolean }

export interface IconControl {
  /** Path relative to the repository root. */
  file: string
  line: number
  /** `button` or `div[role=button]`. */
  kind: string
  /** Where the control's accessible name comes from; `null` means it has none. */
  name: 'aria-label' | 'aria-labelledby' | 'text' | 'title' | null
  /** The control sits directly inside a `<Tooltip>`. */
  tooltip: boolean
  /** A `<Tooltip>` wraps an element above the control, so the hint does not reach it. */
  indirectTooltip: boolean
  /** The control carries a native `title` next to the custom hint. */
  nativeTitle: boolean
  /** The `aria-label` is a literal string in a file that translates its text. */
  literalLabel: boolean
  snippet: string
}

export interface UnroledClick {
  file: string
  line: number
  kind: string
  snippet: string
}

export interface TitledControl {
  file: string
  line: number
  kind: string
  title: string
  snippet: string
}

export interface MissingTranslation {
  file: string
  line: number
  key: string
  /** Locale file that lacks the key. */
  locale: 'en' | 'zh'
}

export interface AuditResult {
  controls: IconControl[]
  missingName: IconControl[]
  missingTooltip: IconControl[]
  indirectTooltip: IconControl[]
  duplicateTitle: IconControl[]
  literalLabel: IconControl[]
  mismatchedTitle: TitledControl[]
  unroledClick: UnroledClick[]
  presentationClick: UnroledClick[]
  missingTranslation: MissingTranslation[]
  scannedFiles: number
}

const CLICKABLE_TAGS = new Set(['button', 'a'])
/** Router links render an anchor, so they are clickable controls too. */
const CLICKABLE_COMPONENTS = new Set(['Link', 'NavLink'])
/** Interactive roles whose element carries no text; a drag handle is drawn from shapes. */
const CLICKABLE_ROLES = new Set(['button', 'separator'])
/** Attributes that make a separator an interactive drag handle instead of a menu rule. */
const HANDLE_ATTRIBUTES = ['tabIndex', 'onMouseDown', 'onPointerDown', 'onKeyDown']
const TOOLTIP_COMPONENT = 'Tooltip'
/** SVG shapes and raster images an icon is drawn with. */
const INTRINSIC_ICON_TAGS = new Set([
  'svg',
  'path',
  'g',
  'circle',
  'rect',
  'line',
  'polyline',
  'polygon',
  'ellipse',
  'defs',
  'use',
  'img',
])

export function collectTsxFiles(root: string): string[] {
  const files: string[] = []
  const walk = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'build') continue
        walk(full)
        continue
      }
      if (!entry.name.endsWith('.tsx') || entry.name.endsWith('.test.tsx')) continue
      files.push(full)
    }
  }
  walk(root)
  return files.sort()
}

function attributes(node: JsxNode): ts.JsxAttributes {
  return ts.isJsxElement(node) ? node.openingElement.attributes : node.attributes
}

function attribute(node: JsxNode, name: string): ts.JsxAttribute | undefined {
  for (const property of attributes(node).properties) {
    if (ts.isJsxAttribute(property) && property.name.getText() === name) return property
  }
  return undefined
}

function attributeText(node: JsxNode, name: string): string | null {
  const found = attribute(node, name)
  if (!found) return null
  if (!found.initializer) return ''
  if (ts.isStringLiteral(found.initializer)) return found.initializer.text
  return found.initializer.getText()
}

/** Content passed through `{...props}` is opaque, so a spread-only element may render any text. */
function hasSpread(node: JsxNode): boolean {
  return attributes(node).properties.some((property) => ts.isJsxSpreadAttribute(property))
}

/** Spreading dnd-kit's `attributes` makes a span/div a keyboard-operable drag handle. */
function spreadsDndAttributes(node: JsxNode): boolean {
  return attributes(node).properties.some(
    (property) =>
      ts.isJsxSpreadAttribute(property) && /(?:^|\.)attributes$/.test(property.expression.getText().trim()),
  )
}

function hasTextAttribute(node: JsxNode, name: string): boolean {
  const text = attributeText(node, name)
  return text !== null && text.trim().replace(/^["']|["']$/g, '') !== ''
}

function tagName(node: JsxNode): string {
  return (ts.isJsxElement(node) ? node.openingElement.tagName : node.tagName).getText()
}

/** Names bound to the shared `Button` component, which renders a clickable `<button>`. */
function buttonImports(sourceFile: ts.SourceFile): Set<string> {
  const names = new Set<string>()
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue
    if (statement.moduleSpecifier.text !== '@/components/ui/button') continue
    const bindings = statement.importClause?.namedBindings
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        if ((element.propertyName ?? element.name).getText() === 'Button') names.add(element.name.getText())
      }
    }
    if (statement.importClause?.name) names.add(statement.importClause.name.text)
  }
  return names
}

/** Names imported from an icon library, so `<Loader2 />` reads as an icon and `<MatchText />` as text. */
function iconImports(sourceFile: ts.SourceFile): Set<string> {
  const names = new Set<string>()
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue
    if (!/lucide|@heroicons|react-icons/.test(statement.moduleSpecifier.text)) continue
    const bindings = statement.importClause?.namedBindings
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) names.add(element.name.getText())
    }
  }
  return names
}

function isIcon(node: JsxNode, icons: Set<string>): boolean {
  const name = tagName(node)
  if (INTRINSIC_ICON_TAGS.has(name) || icons.has(name) || name === 'Icon' || name.endsWith('Icon')) return true
  return false
}

/** Capitalized element that is not an icon renders content the audit cannot see, so assume it names the control. */
function isOpaqueComponent(node: JsxNode, icons: Set<string>): boolean {
  return /^[A-Z]/.test(tagName(node)) && !isIcon(node, icons)
}

function isScreenReaderOnly(node: JsxNode): boolean {
  return /(^|[\s'"])(sr-only)([\s'"]|$)/.test(attributeText(node, 'className') ?? '')
}

const NO_TEXT: TextContent = { visible: false, accessible: false }
const TEXT: TextContent = { visible: true, accessible: true }

function expressionText(expression: ts.Expression, icons: Set<string>): TextContent {
  if (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression)) {
    return expression.text.trim() === '' ? NO_TEXT : TEXT
  }
  if (ts.isParenthesizedExpression(expression)) return expressionText(expression.expression, icons)
  if (ts.isConditionalExpression(expression)) {
    const whenTrue = expressionText(expression.whenTrue, icons)
    const whenFalse = expressionText(expression.whenFalse, icons)
    return { visible: whenTrue.visible || whenFalse.visible, accessible: whenTrue.accessible || whenFalse.accessible }
  }
  if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
    return expressionText(expression.right, icons)
  }
  if (
    expression.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isIdentifier(expression) && expression.text === 'undefined')
  ) {
    return NO_TEXT
  }
  if (ts.isJsxElement(expression) || ts.isJsxSelfClosingElement(expression)) {
    if (isIcon(expression, icons)) return NO_TEXT
    return childText(expression, icons)
  }
  if (ts.isJsxFragment(expression)) return childrenText(expression.children, icons)
  if (ts.isCallExpression(expression)) {
    const mapped = mapResultText(expression, icons)
    if (mapped) return mapped
  }
  // Anything else (a variable, a call, an array) may render text; the audit stays quiet about it.
  return TEXT
}

/** `{items.map((item) => <Icon />)}` renders icons only when its callback does. */
function mapResultText(expression: ts.CallExpression, icons: Set<string>): TextContent | null {
  const callee = expression.expression
  if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'map') return null
  const [callback] = expression.arguments
  if (!callback || !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) return null
  const body = callback.body
  if (ts.isBlock(body)) {
    for (const statement of body.statements) {
      if (ts.isReturnStatement(statement) && statement.expression) return expressionText(statement.expression, icons)
    }
    return null
  }
  return expressionText(body, icons)
}

function childrenText(children: ts.NodeArray<ts.JsxChild>, icons: Set<string>): TextContent {
  let visible = false
  let accessible = false
  const note = (content: TextContent, screenReaderOnly = false) => {
    if (content.visible && !screenReaderOnly) visible = true
    if (content.visible || content.accessible) accessible = true
  }
  for (const child of children) {
    if (ts.isJsxText(child)) {
      if (child.text.trim() !== '') note(TEXT)
      continue
    }
    if (ts.isJsxExpression(child)) {
      if (child.expression) note(expressionText(child.expression, icons))
      continue
    }
    if (ts.isJsxFragment(child)) {
      note(childrenText(child.children, icons))
      continue
    }
    if (isIcon(child, icons)) continue
    if (isOpaqueComponent(child, icons)) {
      note(TEXT)
      continue
    }
    note(childText(child, icons), isScreenReaderOnly(child))
  }
  return { visible, accessible }
}

function childText(node: JsxNode, icons: Set<string>): TextContent {
  return ts.isJsxSelfClosingElement(node) ? NO_TEXT : childrenText(node.children, icons)
}

/**
 * A Tooltip reaches its control only as the direct JSX parent (JSX expressions in between are
 * transparent, e.g. `{shown && <button />}`). A box between the two breaks the hint and the
 * description, so the walk also reports when a Tooltip is present but not next to the control.
 */
function tooltipAround(node: JsxNode): { direct: boolean; indirect: boolean } {
  let current: ts.Node | undefined = node.parent
  let crossedElement = false
  while (current) {
    if (ts.isJsxElement(current) || ts.isJsxSelfClosingElement(current)) {
      if (tagName(current) === TOOLTIP_COMPONENT) return { direct: !crossedElement, indirect: crossedElement }
      crossedElement = true
    }
    current = current.parent
  }
  return { direct: false, indirect: false }
}

/** The role a JSX `role` attribute names, with or without quotes. */
function roleAttribute(node: JsxNode): string | null {
  const role = attributeText(node, 'role')
  return role?.replace(/^["']|["']$/g, '') ?? null
}

function isClickable(node: JsxNode, buttons: Set<string>): boolean {
  const tag = tagName(node)
  if (CLICKABLE_TAGS.has(tag) || buttons.has(tag)) return true
  if (CLICKABLE_COMPONENTS.has(tag)) return hasTextAttribute(node, 'to') || hasTextAttribute(node, 'href')
  if ((tag === 'div' || tag === 'span') && spreadsDndAttributes(node)) return true
  const role = roleAttribute(node)
  if (!role || !CLICKABLE_ROLES.has(role)) return false
  // A separator is a drag handle only when it takes input; a menu rule is decoration.
  if (role === 'separator') return HANDLE_ATTRIBUTES.some((name) => attribute(node, name) !== undefined)
  return true
}

function clickableKind(node: JsxNode): string {
  const tag = tagName(node)
  if (CLICKABLE_TAGS.has(tag) || CLICKABLE_COMPONENTS.has(tag)) return tag
  if (!roleAttribute(node)) {
    if ((tag === 'div' || tag === 'span') && spreadsDndAttributes(node)) return `${tag}[spread=attributes]`
    return tag
  }
  return `${tag}[role=${roleAttribute(node)}]`
}

function snippetOf(sourceFile: ts.SourceFile, node: ts.Node): string {
  const text = node.getText(sourceFile).split('\n')[0].replace(/\s+/g, ' ').trim()
  return text.length > 120 ? `${text.slice(0, 117)}...` : text
}

/** Keys a source snippet names through `t('…')`, in order of appearance. */
function translationKeys(attributeSource: string | null): string[] {
  if (!attributeSource) return []
  const keys: string[] = []
  for (const match of attributeSource.matchAll(/\bt\(\s*['"]([^'"]+)['"]/g)) keys.push(match[1])
  return keys
}

/** A label held in a local variable, e.g. `const label = t('Close')`, names its keys in the initializer. */
function localLabelKeys(sourceFile: ts.SourceFile, identifier: string): string[] {
  const keys: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === identifier) {
      keys.push(...translationKeys(node.initializer?.getText(sourceFile) ?? null))
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return keys
}

/** The bare identifier an `aria-label={label}` points at, if it is one. */
function identifierAttribute(node: JsxNode, name: string): string | null {
  const found = attribute(node, name)
  const initializer = found?.initializer
  if (!initializer || !ts.isJsxExpression(initializer) || !initializer.expression) return null
  return ts.isIdentifier(initializer.expression) ? initializer.expression.text : null
}

/** A JSX attribute holding one literal string: `aria-label="Close"` or `aria-label={'Close'}`. */
function isLiteralText(node: JsxNode, name: string): boolean {
  const found = attribute(node, name)
  const initializer = found?.initializer
  if (!initializer) return false
  if (ts.isStringLiteral(initializer)) return true
  if (!ts.isJsxExpression(initializer) || !initializer.expression) return false
  return ts.isStringLiteral(initializer.expression) || ts.isNoSubstitutionTemplateLiteral(initializer.expression)
}

/** Source text of a JSX attribute value, without its braces or quotes. */
function valueSource(node: JsxNode, name: string): string | null {
  const found = attribute(node, name)
  const initializer = found?.initializer
  if (!initializer) return null
  if (ts.isStringLiteral(initializer)) return initializer.text
  if (ts.isJsxExpression(initializer) && initializer.expression) return initializer.expression.getText()
  return initializer.getText()
}

function unwrapParentheses(expression: ts.Expression): ts.Expression {
  let current = expression
  while (ts.isParenthesizedExpression(current)) current = current.expression
  return current
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

/** Compare two expressions structurally so neither can match a substring of the other. */
function sameExpression(left: ts.Expression, right: ts.Expression): boolean {
  const a = unwrapParentheses(left)
  const b = unwrapParentheses(right)
  if (a.kind !== b.kind) return false
  if (ts.isIdentifier(a) && ts.isIdentifier(b)) return a.text === b.text
  if ((ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a)) && (ts.isStringLiteral(b) || ts.isNoSubstitutionTemplateLiteral(b))) {
    return a.text === b.text
  }
  if (ts.isNumericLiteral(a) && ts.isNumericLiteral(b)) return a.text === b.text
  if (ts.isPropertyAccessExpression(a) && ts.isPropertyAccessExpression(b)) {
    return sameExpression(a.expression, b.expression) && a.name.text === b.name.text
  }
  if (ts.isElementAccessExpression(a) && ts.isElementAccessExpression(b)) {
    return sameExpression(a.expression, b.expression) && sameExpression(a.argumentExpression, b.argumentExpression)
  }
  if (ts.isCallExpression(a) && ts.isCallExpression(b)) {
    return (
      sameExpression(a.expression, b.expression) &&
      a.arguments.length === b.arguments.length &&
      a.arguments.every((argument, index) => sameExpression(argument, b.arguments[index]))
    )
  }
  if (ts.isConditionalExpression(a) && ts.isConditionalExpression(b)) {
    return (
      sameExpression(a.condition, b.condition) &&
      sameExpression(a.whenTrue, b.whenTrue) &&
      sameExpression(a.whenFalse, b.whenFalse)
    )
  }
  if (ts.isBinaryExpression(a) && ts.isBinaryExpression(b)) {
    return (
      a.operatorToken.kind === b.operatorToken.kind &&
      sameExpression(a.left, b.left) &&
      sameExpression(a.right, b.right)
    )
  }
  if (ts.isPrefixUnaryExpression(a) && ts.isPrefixUnaryExpression(b)) {
    return a.operator === b.operator && sameExpression(a.operand, b.operand)
  }
  if (ts.isPostfixUnaryExpression(a) && ts.isPostfixUnaryExpression(b)) {
    return a.operator === b.operator && sameExpression(a.operand, b.operand)
  }
  return a.getText().replace(/\s+/g, '') === b.getText().replace(/\s+/g, '')
}

type TextValue = { kind: 'text'; value: string } | { kind: 'expression'; expression: ts.Expression }

function valueFromExpression(expression: ts.Expression): TextValue {
  const unwrapped = unwrapParentheses(expression)
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return { kind: 'text', value: normalizeText(unwrapped.text) }
  }
  return { kind: 'expression', expression: unwrapped }
}

function titleValue(node: JsxNode): TextValue | null {
  const found = attribute(node, 'title')
  if (!found?.initializer) return null
  if (ts.isStringLiteral(found.initializer)) {
    return { kind: 'text', value: normalizeText(found.initializer.text) }
  }
  if (ts.isJsxExpression(found.initializer) && found.initializer.expression) {
    return valueFromExpression(found.initializer.expression)
  }
  return null
}

/** Values of the text a control shows, including text inside its child elements. */
function visibleTextValues(node: JsxNode): TextValue[] {
  const values: TextValue[] = []
  const collect = (children: ts.NodeArray<ts.JsxChild>) => {
    for (const child of children) {
      if (ts.isJsxText(child)) {
        const text = normalizeText(child.text)
        if (text) values.push({ kind: 'text', value: text })
        continue
      }
      if (ts.isJsxExpression(child)) {
        if (child.expression) values.push(valueFromExpression(child.expression))
        continue
      }
      if (ts.isJsxFragment(child)) collect(child.children)
      if (ts.isJsxElement(child)) collect(child.children)
    }
  }
  if (ts.isJsxElement(node)) collect(node.children)
  return values
}

/** A truncated label shows the same value through a truncation helper. */
function truncatesTitle(visible: ts.Expression, title: ts.Expression): boolean {
  if (!ts.isCallExpression(visible) || visible.arguments.length === 0) return false
  const callee = visible.expression
  const name = ts.isIdentifier(callee)
    ? callee.text
    : ts.isPropertyAccessExpression(callee)
      ? callee.name.text
      : ''
  if (!/truncate|ellipsis|shorten/i.test(name)) return false
  return sameExpression(visible.arguments[0], title)
}

/** A native title is allowed only when it repeats the control's own text, so a truncated label stays readable. */
function titleRepeatsText(node: JsxNode): boolean {
  const title = titleValue(node)
  if (!title) return false
  return visibleTextValues(node).some((visible) => {
    if (title.kind === 'text' || visible.kind === 'text') {
      return title.kind === 'text' && visible.kind === 'text' && title.value === visible.value
    }
    return sameExpression(title.expression, visible.expression) || truncatesTitle(visible.expression, title.expression)
  })
}

/** Text written directly into the element, as opposed to text owned by a child component or element. */
function rendersDirectText(expression: ts.Expression): boolean {
  const value = unwrapParentheses(expression)
  if (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) return value.text.trim() !== ''
  if (value.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(value) && value.text === 'undefined')) return false
  if (ts.isConditionalExpression(value)) return rendersDirectText(value.whenTrue) || rendersDirectText(value.whenFalse)
  if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
    return rendersDirectText(value.right)
  }
  if (ts.isJsxElement(value) || ts.isJsxSelfClosingElement(value) || ts.isJsxFragment(value)) return false
  if (ts.isCallExpression(value)) {
    const callee = value.expression
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'map') {
      const [callback] = value.arguments
      if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) {
        const body = callback.body
        if (ts.isBlock(body)) {
          const returned = body.statements.find(ts.isReturnStatement)
          return returned?.expression ? rendersDirectText(returned.expression) : false
        }
        return rendersDirectText(body)
      }
      return false
    }
  }
  return true
}

function hasDirectTextChild(node: JsxNode): boolean {
  if (!ts.isJsxElement(node)) return false
  return node.children.some(
    (child) =>
      (ts.isJsxText(child) && child.text.trim() !== '') ||
      (ts.isJsxExpression(child) && child.expression !== undefined && rendersDirectText(child.expression)),
  )
}

function hasCursorPointer(node: JsxNode): boolean {
  return /\bcursor-pointer\b/.test(attributeText(node, 'className') ?? '')
}

/** An element taken out of the accessibility tree is not read as a control. */
function isAriaHidden(node: JsxNode): boolean {
  const found = attribute(node, 'aria-hidden')
  if (!found) return false
  if (!found.initializer) return true
  return /^\s*(\{?\s*)?["']?true["']?\s*\}?\s*$/.test(found.initializer.getText())
}

/** Files that translate their text through `useTranslation` give every label a translation key. */
function usesI18n(sourceFile: ts.SourceFile): boolean {
  return sourceFile.statements.some(
    (statement) =>
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === 'react-i18next',
  )
}

function localeKeys(root: string, locale: 'en' | 'zh'): Set<string> {
  const file = path.join(root, 'frontend', 'public', 'locales', locale, 'translation.json')
  return new Set(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, string>))
}

export function auditIconButtons(root: string): AuditResult {
  const files = collectTsxFiles(root)
  const controls: IconControl[] = []
  const translations = { en: localeKeys(root, 'en'), zh: localeKeys(root, 'zh') }
  const missingTranslation: MissingTranslation[] = []
  const unroledClick: UnroledClick[] = []
  const presentationClick: UnroledClick[] = []
  const mismatchedTitle: TitledControl[] = []

  for (const file of files) {
    const sourceFile = ts.createSourceFile(
      file,
      fs.readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    )
    const icons = iconImports(sourceFile)
    const buttons = buttonImports(sourceFile)
    const translated = usesI18n(sourceFile)
    const relative = path.relative(root, file)
    const visit = (node: ts.Node): void => {
      if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = tagName(node)
        const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
        if ((tag === 'div' || tag === 'span') && attribute(node, 'onClick') !== undefined && !isAriaHidden(node)) {
          const role = roleAttribute(node)
          if (!role) {
            unroledClick.push({ file: relative, line, kind: tag, snippet: snippetOf(sourceFile, node) })
          } else if (role === 'presentation' && (hasDirectTextChild(node) || hasCursorPointer(node))) {
            presentationClick.push({
              file: relative,
              line,
              kind: clickableKind(node),
              snippet: snippetOf(sourceFile, node),
            })
          }
        }
        if (isClickable(node, buttons) && !isAriaHidden(node)) {
          const text = childText(node, icons)
          if (text.visible && hasTextAttribute(node, 'title') && !titleRepeatsText(node)) {
            mismatchedTitle.push({
              file: relative,
              line,
              kind: clickableKind(node),
              title: valueSource(node, 'title') ?? '',
              snippet: snippetOf(sourceFile, node),
            })
          }
          const spreadOnly = hasSpread(node) && (!ts.isJsxElement(node) || node.children.length === 0)
          if (!text.visible && !spreadOnly) {
            const around = tooltipAround(node)
            const name: IconControl['name'] = hasTextAttribute(node, 'aria-label')
              ? 'aria-label'
              : hasTextAttribute(node, 'aria-labelledby')
                ? 'aria-labelledby'
                : text.accessible
                  ? 'text'
                  : hasTextAttribute(node, 'title')
                    ? 'title'
                    : null
            controls.push({
              file: relative,
              line,
              kind: clickableKind(node),
              name,
              tooltip: around.direct,
              indirectTooltip: around.indirect,
              nativeTitle: hasTextAttribute(node, 'title'),
              literalLabel: translated && isLiteralText(node, 'aria-label'),
              snippet: snippetOf(sourceFile, node),
            })
            const labelSource = identifierAttribute(node, 'aria-label')
            const labelKeys = labelSource
              ? localLabelKeys(sourceFile, labelSource)
              : translationKeys(attributeText(node, 'aria-label'))
            for (const key of labelKeys) {
              for (const locale of ['en', 'zh'] as const) {
                if (!translations[locale].has(key)) missingTranslation.push({ file: relative, line, key, locale })
              }
            }
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sourceFile)
  }

  const byLocation = <T extends { file: string; line: number }>(a: T, b: T) =>
    a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file)

  return {
    controls: controls.sort(byLocation),
    missingName: controls.filter((control) => control.name === null).sort(byLocation),
    missingTooltip: controls.filter((control) => !control.tooltip && !control.indirectTooltip).sort(byLocation),
    indirectTooltip: controls.filter((control) => control.indirectTooltip).sort(byLocation),
    duplicateTitle: controls.filter((control) => control.nativeTitle).sort(byLocation),
    literalLabel: controls.filter((control) => control.literalLabel).sort(byLocation),
    mismatchedTitle: mismatchedTitle.sort(byLocation),
    unroledClick: unroledClick.sort(byLocation),
    presentationClick: presentationClick.sort(byLocation),
    missingTranslation,
    scannedFiles: files.length,
  }
}

export function describeFindings(result: AuditResult): string {
  const lines: string[] = []
  const section = (title: string, items: { file: string; line: number; kind: string; snippet: string }[], advice: string) => {
    if (items.length === 0) return
    lines.push(`${title} (${items.length})`)
    for (const item of items) lines.push(`  ${item.file}:${item.line}  ${item.kind}  ${item.snippet}`)
    lines.push(advice, '')
  }
  section(
    'Icon-only controls without an accessible name',
    result.missingName,
    'Give the control an aria-label from i18n (t(…)); it is both its accessible name and its hint.',
  )
  section(
    'Icon-only controls with a native title',
    result.duplicateTitle,
    'Replace the native title with <Tooltip>: the browser tooltip and the custom hint must not stack.',
  )
  section(
    'Icon-only controls without a Tooltip',
    result.missingTooltip,
    'Wrap the control in <Tooltip shortcut?={…}> so pointer and keyboard users see its aria-label.',
  )
  section(
    'Icon-only controls whose Tooltip is not their parent',
    result.indirectTooltip,
    'Make <Tooltip> the direct parent of the control: move the box outside <Tooltip> or wrap the control itself.',
  )
  section(
    'Icon-only controls whose aria-label is a literal string',
    result.literalLabel,
    "Use the translation key: aria-label={t('…')} in every file that translates its text.",
  )
  section(
    'Clickable controls whose native title differs from their text',
    result.mismatchedTitle,
    'Keep a native title only when it repeats the control\'s own text (the full value of a truncated label); for an explanation wrap the control in <Tooltip hint={…}> and drop the title.',
  )
  section(
    'Clickable div or span without a role',
    result.unroledClick,
    'Use <button> for a control (or role="button" with tabIndex={0} and Enter/Space).',
  )
  section(
    'Clickable div or span with role="presentation"',
    result.presentationClick,
    'Use <button> for a control; keep role="presentation" on a wrapper that delegates clicks to child controls or closes a dialog, with no text of its own and without cursor-pointer.',
  )
  if (result.missingTranslation.length > 0) {
    lines.push(`Icon-only controls whose aria-label key is missing from frontend/public/locales (${result.missingTranslation.length})`)
    for (const item of result.missingTranslation) lines.push(`  ${item.file}:${item.line}  ${item.key}  ${item.locale}`)
    lines.push('Add the label to frontend/public/locales/en/translation.json and frontend/public/locales/zh/translation.json.', '')
  }
  return lines.join('\n').trim()
}
