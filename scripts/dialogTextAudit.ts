import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { collectTsxFiles } from './iconButtonAudit'

const DIALOG_TAGS = new Set(['dialog', 'ModalFrame', 'MapDialog', 'DeleteConfirmDialog'])
const NATIVE_DIALOGS = new Set(['prompt', 'confirm', 'alert'])
const TEXT_ATTRIBUTES = new Set(['aria-label', 'title', 'placeholder', 'alt', 'label', 'description', 'hint'])

// These receivers call t() on the prop. Their literal values still need Chinese translations.
const TRANSLATED_PROPS = new Set(['DeleteConfirmDialog.description', 'DeleteConfirmDialog.dialogTitle'])
const TECHNICAL_TERMS = new Set([
  'PDF', 'JSON', 'MinerU', 'HTML', 'Markdown', 'Skiplec', 'Esc', 'Enter', 'Tab', 'Shift', 'Ctrl', 'Alt', 'Cmd',
  'URL', 'index.html', 'readme.md',
])

function hasEnglishText(text: string): boolean {
  const words = text.match(/[A-Za-z]+(?:\.[A-Za-z]+)*/g) ?? []
  return words.some((word) => !TECHNICAL_TERMS.has(word))
}

// Follow values that can reach the rendered text, leaving conditions and function inputs alone.
function visitText(node: ts.Node, emit: (node: ts.Node, text: string) => void): void {
  const visit = (child: ts.Node) => visitText(child, emit)
  if (ts.isJsxText(node) || ts.isStringLiteralLike(node)) {
    emit(node, node.text)
  } else if (ts.isJsxExpression(node) || ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) {
    if (node.expression) visit(node.expression)
  } else if (ts.isConditionalExpression(node)) {
    visit(node.whenTrue)
    visit(node.whenFalse)
  } else if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind
    if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.PlusToken) {
      visit(node.left)
      visit(node.right)
    } else if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      visit(node.right)
    }
  } else if (ts.isTemplateExpression(node)) {
    emit(node.head, node.head.text)
    for (const span of node.templateSpans) {
      visit(span.expression)
      emit(span.literal, span.literal.text)
    }
  }
}

function isDialog(element: ts.JsxOpeningElement | ts.JsxSelfClosingElement): boolean {
  if (DIALOG_TAGS.has(element.tagName.getText())) return true
  return element.attributes.properties.some((prop) => {
    if (!ts.isJsxAttribute(prop) || prop.name.getText() !== 'role' || !prop.initializer) return false
    const role = ts.isJsxExpression(prop.initializer) ? prop.initializer.expression : prop.initializer
    return role && ts.isStringLiteralLike(role) && (role.text === 'dialog' || role.text === 'alertdialog')
  })
}

export function auditDialogSource(file: string, source: string, keys: ReadonlySet<string>) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const findings: string[] = []
  let dialogs = 0
  let checker: ts.TypeChecker | undefined
  function isNativeDialog(callee: ts.Expression) {
    const target = ts.isPropertyAccessExpression(callee) ? callee.expression : callee
    if (!ts.isIdentifier(target)) return false
    if (target !== callee && target.text !== 'window' && target.text !== 'globalThis') return false

    // Bind only candidate files so local declarations shadow browser globals without loading the DOM library.
    if (!checker) {
      const options = { noLib: true, noResolve: true, types: [] }
      const host = ts.createCompilerHost(options)
      host.getSourceFile = (name) => (name === tree.fileName ? tree : undefined)
      checker = ts.createProgram([file], options, host).getTypeChecker()
    }
    return !checker.getSymbolAtLocation(target)?.declarations?.length
  }

  function report(node: ts.Node, message: string) {
    const line = tree.getLineAndCharacterOfPosition(node.getStart()).line + 1
    findings.push(`${file}:${line}  ${message}`)
  }
  function checkKey(node: ts.Node, key: string) {
    if (!keys.has(key) && !keys.has(key + '_one') && !keys.has(key + '_other')) {
      report(node, `Missing zh translation: ${key}`)
    }
  }
  function checkText(node: ts.Node, value: string) {
    const text = value.trim().replace(/\s+/g, ' ')
    if (hasEnglishText(text)) report(node, `Use t() for dialog text: ${text}`)
  }

  function visit(node: ts.Node, inside: boolean) {
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const element = ts.isJsxElement(node) ? node.openingElement : node
      if (isDialog(element)) {
        dialogs++
        inside = true
      }
      if (inside) {
        const tag = element.tagName.getText()
        for (const prop of element.attributes.properties) {
          if (!ts.isJsxAttribute(prop) || !prop.initializer) continue
          const name = prop.name.getText()
          if (TRANSLATED_PROPS.has(`${tag}.${name}`)) visitText(prop.initializer, checkKey)
          else if (TEXT_ATTRIBUTES.has(name)) visitText(prop.initializer, checkText)
        }
      }
    } else if (inside && (ts.isJsxText(node) || (ts.isJsxExpression(node) && !ts.isJsxAttribute(node.parent)))) {
      visitText(node, checkText)
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression
      const name = ts.isPropertyAccessExpression(callee) ? callee.name : callee
      const first = node.arguments[0]
      if (ts.isIdentifier(name)) {
        if (name.text === 't' && first && ts.isStringLiteralLike(first)) checkKey(first, first.text)
        if (NATIVE_DIALOGS.has(name.text) && isNativeDialog(callee)) {
          dialogs++
          if (first) visitText(first, checkText)
        }
      }
    }
    ts.forEachChild(node, (child) => visit(child, inside))
  }

  visit(tree, false)
  // Hooks and helper functions can translate dialog strings before the JSX is constructed.
  return { dialogs, findings: dialogs ? findings : [] }
}

export function auditDialogText(root: string) {
  const locale = path.join(root, 'frontend/public/locales/zh/translation.json')
  const keys = new Set(Object.keys(JSON.parse(fs.readFileSync(locale, 'utf8'))))
  const hostedLocale = path.join(root, 'frontend/platform/hosted/zh.json')
  if (fs.existsSync(hostedLocale)) {
    for (const key of Object.keys(JSON.parse(fs.readFileSync(hostedLocale, 'utf8')))) keys.add(key)
  }
  const findings: string[] = []
  let dialogs = 0
  for (const directory of ['frontend', 'plugins']) {
    for (const file of collectTsxFiles(path.join(root, directory))) {
      const result = auditDialogSource(path.relative(root, file), fs.readFileSync(file, 'utf8'), keys)
      dialogs += result.dialogs
      findings.push(...result.findings)
    }
  }
  return { dialogs, findings }
}
