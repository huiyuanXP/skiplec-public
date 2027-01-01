#!/usr/bin/env node
import './isolated-network.mjs'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rename } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { setImmediate, setTimeout } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { chromium, webkit } from 'playwright'
import { startBuiltServers, startViteServer } from './vite-server.mjs'
import { createNote, workbenchResponse } from './workbench-fixture.mjs'
import { workbenchGroup } from './workbench-groups.mjs'
import knowledge from './workbench-knowledge.mjs'
import knowledgeOccurrences from './workbench-knowledge-occurrences.mjs'
import chat from './workbench-chat.mjs'
import chatScope from './workbench-chat-scope.mjs'
import chatDocument from './workbench-chat-document.mjs'
import chatResume from './workbench-chat-resume.mjs'
import chatDefaultModel from './workbench-chat-default-model.mjs'
import modelPicker from './workbench-model-picker.mjs'
import chatEarlyInput from './workbench-chat-early-input.mjs'
import addToChat from './workbench-add-to-chat.mjs'
import outline from './workbench-outline.mjs'
import databaseResume from './workbench-database-resume.mjs'
import passage from './workbench-passage.mjs'
import split from './workbench-split.mjs'
import video from './workbench-video.mjs'
import history from './workbench-history.mjs'
import toolbar from './workbench-toolbar.mjs'
import toolbarSettings from './workbench-toolbar-settings.mjs'
import settingsCollapse from './workbench-settings-collapse.mjs'
import highlight from './workbench-highlight.mjs'
import paper from './workbench-paper.mjs'
import paperLayout from './workbench-paper-layout.mjs'
import paperUnsaved from './workbench-paper-unsaved.mjs'
import paperFolders from './workbench-paper-folders.mjs'
import longNote from './workbench-long-note.mjs'
import literalDollar from './workbench-literal-dollar.mjs'
import clickTyping from './workbench-click-typing.mjs'
import editorSelection from './workbench-editor-selection.mjs'
import selectionInput from './workbench-selection-input.mjs'
import mermaidEditing from './workbench-mermaid-editing.mjs'
import plugins from './workbench-plugins.mjs'
import quiz from './workbench-quiz.mjs'
import layout from './workbench-layout.mjs'
import relations from './workbench-relations.mjs'
import vibeRun from './workbench-vibe-run.mjs'
import noteDownload from './workbench-note-download.mjs'
import vibePending from './workbench-vibe-pending.mjs'
import vibeReturn from './workbench-vibe-return.mjs'
import vibeResume from './workbench-vibe-resume.mjs'
import courseNotes from './workbench-course-notes.mjs'
import imagePreview from './workbench-image-preview.mjs'
import copyImages from './workbench-copy-images.mjs'
import fonts from './workbench-fonts.mjs'
import library from './workbench-library.mjs'
import panels from './workbench-panels.mjs'
import readingStatus from './workbench-reading-status.mjs'
import noteTools, { noteOverlayScrollbars, noteToolEdgesEdit, noteToolEdgesRead } from './workbench-note-tools.mjs'
import { noteTablesEdit, noteTablesRead } from './workbench-note-tables.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const artifacts = path.join(root, 'coverage', 'workbench-smoke')
const scenarios = {
  knowledge,
  'knowledge-occurrences': knowledgeOccurrences,
  chat,
  'chat-scope': chatScope,
  'chat-document': chatDocument,
  'chat-resume': chatResume,
  'chat-default-model': chatDefaultModel,
  'model-picker': modelPicker,
  'chat-early-input': chatEarlyInput,
  'add-to-chat': addToChat,
  outline,
  'database-resume': databaseResume,
  passage,
  split,
  video,
  history,
  toolbar,
  'toolbar-settings': toolbarSettings,
  'settings-collapse': settingsCollapse,
  highlight,
  paper,
  'paper-layout': paperLayout,
  'paper-unsaved': paperUnsaved,
  'paper-folders': paperFolders,
  plugins,
  quiz,
  layout,
  relations,
  'vibe-run': vibeRun,
  'vibe-pending': vibePending,
  'vibe-return': vibeReturn,
  'vibe-resume': vibeResume,
  'course-notes': courseNotes,
  'image-preview': imagePreview,
  'note-download': noteDownload,
  'note-tools': noteTools,
  'note-tool-edges-edit': noteToolEdgesEdit,
  'note-tool-edges-read': noteToolEdgesRead,
  'note-tables-edit': noteTablesEdit,
  'note-tables-read': noteTablesRead,
  'note-overlay-scrollbars': noteOverlayScrollbars,
  'long-note': longNote,
  'literal-dollar': literalDollar,
  'click-typing': clickTyping,
  'editor-selection': editorSelection,
  'selection-input': selectionInput,
  'mermaid-editing': mermaidEditing,
  'copy-images': copyImages,
  fonts,
  library,
  panels,
  'reading-status': readingStatus,
}
/** The note body of the reading view; rendered Markdown stays inside it. */
const READING_BODY = '.markdown-renderer:not([data-note-overlay] *)'
const args = process.argv.slice(2).filter((arg) => arg !== '--')
const options = ['--record', '--built']
const record = args.includes('--record')
const built = args.includes('--built')
const selected = args.filter((arg) => !options.includes(arg))
const names = Object.keys(scenarios)
const usage = `pnpm run test:workbench-smoke [<scenario>... | --group i/n] [--record] [--built]
Scenarios: ${names.join(', ')}`
if (args.includes('--help')) {
  console.log(usage)
  process.exit(0)
}
let scenariosToRun = names
if (selected.includes('--group')) {
  if (selected[0] !== '--group' || selected.length !== 2 || Object.hasOwn(scenarios, selected[1])) {
    throw new Error('Usage: ' + usage)
  }
  scenariosToRun = workbenchGroup(names, selected[1])
  if (!scenariosToRun.length) process.exit(0)
} else if (selected.length) {
  if (selected.some((name) => !Object.hasOwn(scenarios, name))) throw new Error('Usage: ' + usage)
  scenariosToRun = selected
}
const engine = process.env.SMOKE_BROWSER ?? 'chromium'
if (!['chromium', 'webkit'].includes(engine)) throw new Error('SMOKE_BROWSER must be chromium or webkit')

/** A step that waits for a request nobody sends has no limit of its own and would hold the job until it is cancelled. */
const SCENARIO_LIMIT_MS = 15 * 60_000

async function run(browser, baseURL, name, readingBaseURL, { record, trace, output, diagnosis = false }) {
  const note = createNote(name)
  const handlers = []
  const errors = []
  const appOrigins = new Set([baseURL, ...(readingBaseURL ? [readingBaseURL] : [])])
  const recordVideo = record || diagnosis
  const keepTrace = trace || diagnosis
  const screenshotName = diagnosis ? 'diagnosis-' : 'failure-'

  const viewport = { width: 1440, height: 900 }
  const context = await browser.newContext({
    baseURL,
    viewport,
    locale: 'en-US',
    serviceWorkers: 'block',
    recordVideo: recordVideo ? { dir: await output(), size: viewport } : undefined,
  })
  context.setDefaultTimeout(12_000)
  const videos = []
  if (recordVideo) context.on('page', (page) => videos.push(page.video()))
  context.on('weberror', (event) => errors.push(event.error()))
  await context.route('**/*', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const { pathname: path } = url
    const method = request.method()
    try {
      if (!appOrigins.has(url.origin)) {
        // Scenario fixtures may serve media from a local object host; external origins stay blocked.
        assert.equal(url.hostname, '127.0.0.1', 'Unexpected external request to ' + url.origin)
        return await route.continue()
      }
      if (!path.startsWith('/api/')) return await route.continue()
      const input = { path, method, request, url }
      let response
      for (const handler of handlers) {
        response = await handler(input)
        if (response) break
      }
      response ??= workbenchResponse(note, input)
      assert(response, 'Unexpected API call: ' + method + ' ' + path)
      await route.fulfill(response)
    } catch (error) {
      errors.push(error)
      await route.abort().catch(console.error)
    }
  })
  try {
    if (keepTrace) await context.tracing.start({ screenshots: true, snapshots: true })
    const page = await context.newPage()
    const navigate = async (target, action, selector = '.tiptap') => {
      await action(target)
      await target.locator(selector).waitFor()
    }
    const open = (target, panel) =>
      navigate(target, (page) => page.goto('/html-notes?note=' + note.taskId + (panel ? '&panel=' + panel : '')))
    const reload = (target) => navigate(target, (page) => page.reload())
    const openReading = readingBaseURL
      ? (target, panel) =>
          navigate(
            target,
            (page) => page.goto(readingBaseURL + '/html-notes?note=' + note.taskId + (panel ? '&panel=' + panel : '')),
            READING_BODY,
          )
      : undefined
    const reloadReading = readingBaseURL
      ? (target) => navigate(target, (page) => page.reload(), READING_BODY)
      : undefined
    const checkpoint = async (label, target = page) => {
      if (recordVideo) await target.screenshot({ path: path.join(await output(), label + '.png') })
    }
    const steps = scenarios[name]({
      page,
      context,
      note,
      baseURL,
      readingBaseURL,
      api: (handler) => handlers.push(handler),
      navigate,
      open,
      reload,
      openReading,
      reloadReading,
      checkpoint,
    })
    const limit = new AbortController()
    try {
      await Promise.race([
        steps,
        setTimeout(SCENARIO_LIMIT_MS, undefined, { signal: limit.signal }).then(() => {
          throw new Error('Still running after ' + SCENARIO_LIMIT_MS / 60_000 + ' minutes')
        }),
      ])
    } finally {
      limit.abort()
    }
    if (errors.length) throw errors[0]
    if (diagnosis) await context.tracing.stop({ path: path.join(await output(), 'trace.zip') })
    else if (keepTrace) await context.tracing.stop()
  } catch (error) {
    const folder = await output()
    for (const [index, page] of context.pages().entries()) {
      await page
        .screenshot({ path: path.join(folder, screenshotName + index + '.png'), timeout: 3000 })
        .catch(console.error)
    }
    if (keepTrace) await context.tracing.stop({ path: path.join(folder, 'trace.zip') }).catch(console.error)
    if (!diagnosis) for (const err of new Set(errors)) if (err !== error) console.error(err)
    throw error
  } finally {
    await context.close()
    for (const [index, video] of videos.entries()) {
      const file = index === 0 ? name : name + '-tab-' + (index + 1)
      await rename(await video.path(), path.join(await output(), file + '.webm'))
    }
  }
}

async function launch(options) {
  // Launch options are Chromium switches, so scenarios that need them run in Chromium with either engine.
  if (engine === 'webkit' && !options) return webkit.launch()
  try {
    return await chromium.launch(options)
  } catch {
    return await chromium.launch({ ...options, channel: 'chrome' })
  }
}

let server
let readingServer
let builtServers
let browser
// The note tool scenarios press real scrollbars, which headless Chromium hides by default.
const scrollbars = { ignoreDefaultArgs: ['--hide-scrollbars'] }
// macOS takes the scrollbar style from a system preference, which by default follows whether a mouse is connected.
const macScrollbars = (style) => ({
  executablePath: path.join(root, 'e2e/macos-scrollbars-chromium.sh'),
  env: { ...process.env, SMOKE_CHROMIUM: chromium.executablePath(), SMOKE_SCROLLBARS: style },
})
const mac = process.platform === 'darwin'
const floatingScrollbars = mac
  ? macScrollbars('WhenScrolling')
  : { args: ['--enable-features=FluentScrollbar,FluentOverlayScrollbar'] }
const launchOptions = {
  // Clipboard permissions are available in Chromium.
  ...(engine === 'webkit' && { 'copy-images': {}, 'image-preview': {} }),
  'note-tools': { ...scrollbars, ...(mac && macScrollbars('Always')) },
  'note-overlay-scrollbars': { ...scrollbars, ...floatingScrollbars },
}
const scrollbarBrowsers = new Map()
const needsReading =
  [
    'highlight',
    'toolbar-settings',
    'image-preview',
    'copy-images',
    'quiz',
    'note-tool-edges-read',
    'note-tables-read',
    'fonts',
  ].some((name) => scenariosToRun.includes(name)) ||
  Object.keys(launchOptions).some((name) => scenariosToRun.includes(name))
try {
  let baseURL
  let readingBaseURL
  if (built) {
    builtServers = await startBuiltServers({ root })
    baseURL = builtServers.editBaseURL
    if (needsReading) readingBaseURL = builtServers.readBaseURL
  } else {
    // A dispatch can pin the port for an isolated worktree; otherwise pick a free one.
    const started = await startViteServer({
      root,
      port: process.env.WORKBENCH_SMOKE_VITE_PORT ? Number(process.env.WORKBENCH_SMOKE_VITE_PORT) : 0,
    })
    server = started.server
    baseURL = started.baseURL
    if (needsReading) {
      const startedReading = await startViteServer({
        root,
        define: { 'import.meta.env.VITE_ENABLE_NOTE_EDIT': JSON.stringify('false') },
      })
      readingServer = startedReading.server
      readingBaseURL = startedReading.baseURL
    }
  }
  browser = await launch()
  // A step that throws leaves its pending waits unobserved; they reject when the context closes.
  const rejections = []
  process.on('unhandledRejection', (error) => {
    console.error('Unhandled rejection in workbench smoke', error)
    process.exitCode = 1
    rejections.push(error)
  })
  for (const name of scenariosToRun) {
    await setImmediate() // Node reports unhandled rejections before this resumes.
    rejections.length = 0
    let folder
    const output = async () => {
      if (!folder) {
        await mkdir(artifacts, { recursive: true })
        folder = await mkdtemp(path.join(artifacts, name + '-'))
        console.log('Workbench artifacts: ' + path.relative(root, folder))
      }
      return folder
    }
    let target = browser
    try {
      if (Object.hasOwn(launchOptions, name)) {
        target = scrollbarBrowsers.get(name) ?? (await launch(launchOptions[name]))
        scrollbarBrowsers.set(name, target)
      }
      await run(target, baseURL, name, readingBaseURL, { record, trace: !built || record, output })
      await setImmediate()
      if (rejections.length) throw rejections[0]
      console.log('Workbench smoke passed: ' + name)
    } catch (error) {
      console.error('Workbench smoke failed: ' + name, error)
      process.exitCode = 1
      if (built && !record) {
        try {
          rejections.length = 0
          await run(target, baseURL, name, readingBaseURL, { output, diagnosis: true })
          await setImmediate()
          if (rejections.length) throw rejections[0]
          console.log('Workbench diagnosis run of ' + name + ': passed')
        } catch (diagnosis) {
          console.log('Workbench diagnosis run of ' + name + ': failed', diagnosis)
        }
      }
    }
  }
} finally {
  await browser?.close()
  for (const launched of scrollbarBrowsers.values()) await launched.close()
  await readingServer?.close()
  await server?.close()
  await builtServers?.close()
}
