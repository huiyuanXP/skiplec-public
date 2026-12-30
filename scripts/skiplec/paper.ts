import { OperationError } from '@skiplec/client'
import type { PaperOptions } from './args'
import { ApiError, SkiplecClient } from './client'
import { allocateOutputDir, fileStem, installDomGlobals, requireFile, type RunSummary } from './output'
import type { MineruLayoutBlock } from '../../frontend/services/api/types'

interface UploadResponse {
  task_id: string
  file_name: string
  display_name: string
}

interface LayoutResponse {
  pages: Array<{ blocks: MineruLayoutBlock[] }>
}

const TRANSLATE_ATTEMPTS = 4
const TRANSLATE_RETRY_MS = 3000

function isPaidTranslationFailure(error: unknown): error is OperationError {
  return (
    error instanceof OperationError &&
    typeof error.details === 'object' &&
    error.details !== null &&
    (error.details as { paid?: unknown }).paid === true
  )
}

function operationDetail(detail: unknown): string {
  if (typeof detail === 'string') return detail
  if (detail && typeof detail === 'object' && 'message' in detail && typeof detail.message === 'string')
    return detail.message
  return 'translation failed'
}

function paidFailureMessage(blockId: string, error: OperationError): string {
  const detail = operationDetail(error.detail)
  return (
    `translation block ${blockId} failed: ${detail.endsWith('.') ? detail : `${detail}.`} ` +
    'The model call may have been billed, so it was not retried automatically. ' +
    'Run the same command again to continue with the remaining blocks.'
  )
}

/** Mirrors the Paper Reader page: only backend soft skips can be bypassed in translation settings. */
function skipReason(block: MineruLayoutBlock, settings?: TranslationSettings): string | null {
  if (block.isTranslatableText !== false) return null
  if (block.translationSkipKind === 'soft' && settings?.translate_mineru_non_translatable_text === true) {
    return null
  }
  return 'layout_marked_non_translatable'
}

interface TranslationSettings {
  translate_tables: boolean
  translate_mineru_non_translatable_text?: boolean
  table_skip_word_threshold: number
  force_translate_table_header_edges: boolean
}

export async function buildTranslationBlockIds(
  blocks: MineruLayoutBlock[],
  settings?: TranslationSettings,
): Promise<string[]> {
  const { extractPaperReaderTableCellTranslationBlocks } =
    await import('../../frontend/lib/paperReaderTableTranslations')
  const ids = new Set<string>()
  for (const block of blocks) {
    if (block.type === 'table') {
      for (const cell of extractPaperReaderTableCellTranslationBlocks(block, undefined, {
        translateTables: settings?.translate_tables,
        tableSkipWordThreshold: settings?.table_skip_word_threshold,
        forceTranslateTableHeaderEdges: settings?.force_translate_table_header_edges,
      }))
        ids.add(cell.id)
    } else if (!skipReason(block, settings)) {
      ids.add(block.id)
    }
  }
  return [...ids]
}

async function translateAll(
  client: SkiplecClient,
  options: PaperOptions,
  providerId: string,
  upload: UploadResponse,
  blockIds: string[],
): Promise<{ translations: Record<string, string>; failures: Record<string, string> }> {
  const route = `/paper_reader/task/${encodeURIComponent(upload.task_id)}/translations`
  const cached = await client.getJson<{ translations: Record<string, string> }>(
    `${route}?file_name=${encodeURIComponent(upload.file_name)}`,
  )
  const translations = { ...cached.translations }
  const failures: Record<string, string> = {}
  const pending = blockIds.filter((id) => !translations[id]?.trim())
  client.log(`translating ${pending.length} of ${blockIds.length} blocks (${blockIds.length - pending.length} cached)`)
  let done = 0
  // The backend reuses cached blocks per request, so each block goes out on its own in order.
  for (const blockId of pending) {
    let lastError: unknown
    for (let attempt = 1; attempt <= TRANSLATE_ATTEMPTS; attempt++) {
      try {
        const response = await client.operation('paper.translate_blocks', {
          task_id: upload.task_id,
          file_name: upload.file_name,
          model: options.model,
          provider: providerId,
          target_language: options.targetLanguage,
          block_ids: [blockId],
        })
        Object.assign(translations, response.translations)
        for (const [id, reason] of Object.entries(response.failures ?? {})) {
          failures[id] = reason
          client.log(`block ${id} was not translated: ${reason}`)
        }
        lastError = undefined
        break
      } catch (error) {
        client.throwIfInterrupted()
        lastError = error
        if (isPaidTranslationFailure(error)) {
          const message = paidFailureMessage(blockId, error)
          client.log(message)
          throw new ApiError(message)
        }
        client.log(
          `translation block ${blockId} failed (attempt ${attempt}/${TRANSLATE_ATTEMPTS}): ${(error as Error).message}`,
        )
        if (attempt < TRANSLATE_ATTEMPTS) await client.sleep(TRANSLATE_RETRY_MS * attempt)
      }
    }
    if (lastError) throw lastError
    done += 1
    client.log(`translated ${done}/${pending.length}`)
  }
  const failedCount = Object.keys(failures).length
  if (failedCount) client.log(`${failedCount} block(s) were not translated`)
  return { translations, failures }
}

export async function runPaper(options: PaperOptions, client: SkiplecClient, providerId: string): Promise<RunSummary> {
  const log = client.log
  await requireFile(options.pdf, 'PDF')
  await requireFile(options.mineruJson, 'MinerU JSON')
  installDomGlobals()
  const exporter = await import('../../frontend/lib/paperReaderExport')

  // The upload contract requires PDF and JSON to share a base name; both take the PDF's.
  const stem = fileStem(options.pdf)
  log('uploading paper')
  const upload = await client.postForm<UploadResponse>(
    '/paper_reader/upload',
    { display_name: options.title ?? stem },
    {
      pdf_file: { path: options.pdf, name: `${stem}.pdf` },
      json_file: { path: options.mineruJson, name: `${stem}.json` },
    },
  )
  const title = options.title ?? upload.display_name ?? stem
  log(`task ${upload.task_id}`)

  const layout = await client.getJson<LayoutResponse>(
    `/paper_reader/task/${encodeURIComponent(upload.task_id)}/mineru-layout`,
  )
  const blocks = layout.pages.flatMap((page) => page.blocks)
  if (!blocks.length) throw new Error('The MinerU JSON produced no layout blocks')
  log(`layout: ${blocks.length} blocks`)

  // Stacks without translation settings answer 404; every other failure (auth, outage) ends the run.
  const settings = await client.getJson<TranslationSettings>('/paper_reader/settings/translation-options').catch((error) => {
    if (error instanceof ApiError && error.status === 404) return undefined
    throw error
  })
  const result =
    options.languageMode === 'source'
      ? { translations: {}, failures: {} }
      : await translateAll(client, options, providerId, upload, await buildTranslationBlockIds(blocks, settings))
  const translations = { ...result.translations }
  // The exporter omits blocks without a translation in translation mode; give failed blocks their source back.
  if (options.languageMode === 'translation') {
    for (const block of blocks) {
      if (result.failures[block.id] && !translations[block.id]?.trim()) translations[block.id] = block.text
    }
  }

  const exportInput = { title, blocks, translations, languageMode: options.languageMode }
  const output = await allocateOutputDir(options.output, title)

  if (options.formats.includes('md')) {
    const markdown = exporter.buildPaperReaderExportMarkdown({
      ...exportInput,
      baseImagePath: `${client.apiRoot}/paper_reader/task/${upload.task_id}/file/`,
    })
    await output.write('paper.md', markdown)
  }

  const serverFormats = options.formats.filter((format): format is 'html' | 'pdf' => format !== 'md')
  if (serverFormats.length) {
    log(`exporting ${serverFormats.join(', ')}`)
    const rendered = new Map<'html' | 'pdf', Uint8Array>()
    const exportRequest = (endpoint: 'html' | 'pdf') => async (html: string) => {
      rendered.set(
        endpoint,
        await client.postJsonForBytes(`/paper_reader/export/${endpoint}`, {
          title: title.slice(0, 240),
          task_id: upload.task_id,
          html,
        }),
      )
      return new Blob([])
    }
    await exporter.createPaperReaderExportFiles({
      ...exportInput,
      taskId: upload.task_id,
      // The backend resolves paper images from this /api path while embedding them.
      baseImagePath: `/api/paper_reader/task/${upload.task_id}/file/`,
      formats: serverFormats,
      figures: [],
      renderHtml: exportRequest('html'),
      renderPdf: exportRequest('pdf'),
    })
    for (const [format, bytes] of rendered) await output.write(`paper.${format}`, bytes)
  }
  return { task_id: upload.task_id, output_dir: output.dir, files: output.files }
}
