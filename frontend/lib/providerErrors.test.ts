import i18next from 'i18next'
import { createLocaleI18n, fetchError } from '@/test/localeI18n'
import { describe, expect, it } from 'vitest'
import en from '../public/locales/en/translation.json'
import zh from '../public/locales/zh/translation.json'
import { ApiError, toApiError } from '../services/api/client'
import { translationFailure } from './translationFailure'
import {
  agentProviderFailure,
  errorRules,
  explainError,
  explainFailure,
  formatProviderError,
  type ProviderErrorTranslate,
} from './providerErrors'

function translator(dictionary: Record<string, string>): ProviderErrorTranslate {
  return (key, options) =>
    (dictionary[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(options?.[name] ?? ''))
}

const SETUP_MESSAGE =
  'Transcription is not set up. Choose a connection and model in Settings → Models → Transcription.'
const SETUP_ZH = '录音转写尚未设置。请在 设置 → 模型 → 录音转写 中选择连接和模型。'
const SETTINGS_MESSAGE = 'Lab is not configured. Add its API key in Settings → Models.'
const TRASH_MESSAGE = "Endpoint 'lab' is in the Trash. Restore it or choose another endpoint."

describe('formatProviderError', () => {
  it.each([
    ['Could not list your notes; try again later', '无法加载笔记列表，请稍后重试'],
    ['Could not list legacy note snapshots; try again later', '无法加载旧版笔记快照列表，请稍后重试'],
    ['Could not list pending outputs; try again later', '无法加载待保存的结果列表，请稍后重试'],
    ['Could not read pending output; try again later', '无法读取待保存的结果，请稍后重试'],
    ['Could not list the notes of abc; try again later', '无法列出任务 abc 的笔记，请稍后重试'],
    ['Could not list abc; try again later', '无法列出 abc，请稍后重试'],
  ])('translates the storage message %s', (message, expected) => {
    expect(formatProviderError(message, translator(zh))).toBe(expected)
    expect(formatProviderError(message, translator(en))).toBe(message)
  })

  it('renders the transcription setup wording in English and Chinese', () => {
    expect(formatProviderError(SETUP_MESSAGE, translator(en))).toBe(SETUP_MESSAGE)
    expect(formatProviderError(SETUP_MESSAGE, translator(zh))).toBe(SETUP_ZH)
  })

  it('renders the settings wording in English and Chinese', () => {
    expect(formatProviderError(SETTINGS_MESSAGE, translator(en))).toBe(SETTINGS_MESSAGE)
    expect(formatProviderError(SETTINGS_MESSAGE, translator(zh))).toBe(
      'Lab 未配置。请在设置 → 模型 中添加其 API 密钥。',
    )
  })

  it.each(['api.example.com', 'Lab 1.0', 'localhost:8000'])('keeps the endpoint name %s whole', (name) => {
    expect(formatProviderError(SETTINGS_MESSAGE.replace('Lab', name), translator(zh))).toBe(
      `${name} 未配置。请在设置 → 模型 中添加其 API 密钥。`,
    )
  })

  it.each([
    [TRASH_MESSAGE, "Endpoint 'lab' 已移至废纸篓。请恢复它或选择其他 Endpoint。"],
    ['This endpoint is in the Trash. Restore it or use another ID.', '此 Endpoint 已移至废纸篓。请恢复它或使用其他 ID。'],
  ])('translates endpoint trash errors: %s', (message, expected) => {
    expect(formatProviderError(message, translator(en))).toBe(message)
    expect(formatProviderError(message, translator(zh))).toBe(expected)
  })

  it('strips the outline error prefix and leaves unrelated errors untouched', () => {
    expect(formatProviderError(`Outline model error: ${SETTINGS_MESSAGE}`, translator(zh))).toBe(
      'Lab 未配置。请在设置 → 模型 中添加其 API 密钥。',
    )
    expect(formatProviderError('upstream busy', translator(zh))).toBe('upstream busy')
  })

  it('recognizes a proxied stream provider error with a call id suffix in both languages', () => {
    const proxied = `Proxy error: 503 ${SETTINGS_MESSAGE} (call_id=call-123)`
    expect(formatProviderError(proxied, translator(en))).toBe(SETTINGS_MESSAGE)
    expect(formatProviderError(proxied, translator(zh))).toBe(
      'Lab 未配置。请在设置 → 模型 中添加其 API 密钥。',
    )
    expect(formatProviderError('Proxy error: 503 upstream busy (call_id=call-123)', translator(zh))).toBe(
      'Proxy error: 503 upstream busy (call_id=call-123)',
    )
  })

  it('translates both parts of a combined recording failure without crossing sentences', () => {
    const combined = `screenshots failed: ${SETTINGS_MESSAGE}; transcript failed: ${SETUP_MESSAGE}`
    expect(formatProviderError(combined, translator(zh))).toBe(
      'screenshots failed: Lab 未配置。请在设置 → 模型 中添加其 API 密钥。; ' +
        `transcript failed: ${SETUP_ZH}`,
    )
    expect(
      formatProviderError(`screenshots failed: ${SETTINGS_MESSAGE}`, translator(zh)),
    ).toBe(`screenshots failed: ${SETTINGS_MESSAGE}`)
  })

  it('translates a known backend message and leaves Chinese or unknown messages unchanged', () => {
    expect(formatProviderError('An enrichment of this note is already running', translator(zh))).toBe(
      '这篇笔记正在丰富中',
    )
    expect(
      formatProviderError(
        'This note was already enriched with this recording. Enrich again with force=true.',
        translator(zh),
      ),
    ).toBe('这篇笔记已经用这段录音丰富过了。')
    expect(formatProviderError('这篇笔记正在丰富中', translator(zh))).toBe('这篇笔记正在丰富中')
    expect(formatProviderError('upstream busy', translator(zh))).toBe('upstream busy')
  })

  it('keeps raw backend errors intact and translates known messages with a real i18next instance', async () => {
    const instance = i18next.createInstance()
    await instance.init({
      lng: 'zh',
      fallbackLng: 'en',
      resources: { en: { translation: en }, zh: { translation: zh } },
      interpolation: { escapeValue: false },
    })
    const t: ProviderErrorTranslate = (key, options) => instance.t(key, options)

    for (const message of [
      '(psycopg2.OperationalError) connection to server failed: timeout',
      "HTTPSConnectionPool(host='api.example.com', port=443): Max retries exceeded with url: /v1",
      'lecture.pdf: page 3 failed',
      'Upstream 502: {"error":{"message":"bad {{name}} gateway"}}',
      'upstream failed for api.example.com',
      'connection failed: $t(An enrichment of this note is already running)',
      '错误: 数据库连接超时。',
    ]) {
      expect(formatProviderError(message, t)).toBe(message)
    }
    expect(formatProviderError('An enrichment of this note is already running', t)).toBe('这篇笔记正在丰富中')
    expect(
      formatProviderError('This note was already enriched with this recording. Enrich again with force=true.', t),
    ).toBe('这篇笔记已经用这段录音丰富过了。')
  })

  it.each([
    ['A regeneration of this note is already running', '这篇笔记正在重新生成中'],
    ['This note generation was already resumed, cancelled or deleted', '这次笔记生成已被提交、取消或删除。'],
  ])('translates the 409 conflict %s', (conflict, chinese) => {
    expect(en).toHaveProperty([conflict])
    expect(formatProviderError(conflict, translator(zh))).toBe(chinese)
  })

  it('has every provider error key in both locale files', () => {
    for (const key of Object.keys(en)) {
      if (!key.includes('not configured') && !key.includes('in the Trash')) continue
      expect(zh, key).toHaveProperty(key)
    }
  })
})

describe('error rule coverage', () => {
  it.each([
    ['A note can store at most 2000 highlights', '每篇笔记最多可保存 2000 条高亮标注，请先删除部分标注'],
    [
      'A point can have at most 50 prerequisites, those in the trash included',
      '每个知识点最多有 50 个先修知识点，含废纸篓中的项目，请先移除部分先修关系',
    ],
    ['A user can hold at most 2000 knowledge points', '每个账户最多可保存 2000 个知识点，请先整理现有知识点'],
    ['You can hold at most 3000 relations, suggestions included', '每个账户最多可保存 3000 条关系，含待处理的建议，请先清理部分关系或拒绝不需要的建议'],
    ['highlight quotes may total at most 2000 characters', '高亮原文合计最多 2000 个字符，请缩短所选文字'],
    ['Import files are limited to 1000000 bytes', '导入文件不能超过 1000000 字节，请拆分后导入'],
    ['Import files are limited to 2000 rows', '导入文件最多 2000 行，请拆分后导入'],
    ['Line 201: a quotation mark is opened but never closed', '第 201 行：引号没有闭合，请补上后重新预览'],
    ['Line 3: extra characters after the closing quotation mark', '第 3 行：闭引号后面多了字符，请改正后重新预览'],
    ['Front exceeds 256 characters', '卡片正面超过 256 个字符，请缩短内容'],
    ['Back exceeds 2000 characters', '卡片背面超过 2000 个字符，请缩短内容'],
    ['Tags exceed 512 characters', '标签超过 512 个字符，请缩短标签'],
    ['Term already appears on line 3 with different content', '第 3 行已有相同术语，内容不同，请核对后再导入'],
    ['A paper holds at most 2000 block notes', '每篇论文最多可保存 2000 条段落批注，请先删除部分批注'],
    ['The workspace exceeds 2 MB', '工作区超过 2 MB，请精简内容后重新保存'],
    ['Branches nest at most 8 levels', '学习分支最多嵌套 8 层，请返回上一级再创建分支'],
    ['A comparison item has an unreadable why', '模型返回的对比项中无法读取 why 字段'],
    ['Invalid package ID: old', '充值套餐 ID“old”无效，请重新选择套餐'],
    ['Package test is not available for purchase', '充值套餐“test”暂不可购买，请选择其他套餐'],
    ['Redirect URL host not allowed: other.example.com', '不允许跳转到 other.example.com，请从应用内重新发起支付'],
    [
      'Unsupported file type for this material; allowed: .key, .pdf, .ppt, .pptx',
      '该材料不支持此文件类型，请选择以下格式的文件：.key, .pdf, .ppt, .pptx',
    ],
    [
      'PowerPoint and Keynote files need to be exported to PDF first. Choose the exported PDF.',
      '请先把 PPT 或 Keynote 导出为 PDF，再选择导出的 PDF。',
    ],
    ['Two slide files have the same name. Rename one of them, then upload again.', '有两份课件同名，请给其中一份改名后重新上传。'],
    [
      'The text encoding of this subtitle file could not be recognized. Save it as UTF-8, then choose it again.',
      '无法识别这份字幕的文字编码，请另存为 UTF-8 后重新选择。',
    ],
    ['Failed to read PDF file', '读取 PDF 文件失败，请检查文件后重新上传'],
    ['JSON file exceeds the 200 MB limit', 'JSON 文件超过 200 MB，请压缩或拆分后重新上传'],
    ['File size exceeds maximum allowed (5 GB)', '文件大小超过 5 GB，请压缩或拆分后重新上传'],
    [
      'Upload integrity check failed: expected 8192 bytes, got 4096 bytes. The incomplete file has been removed.',
      '上传校验失败，预期 8192 字节，实际收到 4096 字节。已移除不完整的文件，请重新上传',
    ],
    ['Task task-42 not found or could not be deleted', '找不到任务 task-42，或无法删除该任务'],
    ['Version conflict: your version 7 does not match server version 8', '版本冲突，你的版本为 7，服务器版本为 8，请保留修改并刷新后重试'],
    [
      'types must be a comma list of note, folder, knowledge, conversation, paper, course',
      '请用逗号分隔搜索类型，可选值为 note, folder, knowledge, conversation, paper, course',
    ],
    ['modified_after must be an ISO 8601 date or datetime', '请为 modified_after 填写 ISO 8601 格式的日期或日期时间'],
    [
      'Checkpoint cp-1 target note.markdown/note.md v2 is no longer available',
      '检查点 cp-1 对应的 note.markdown/note.md 版本 2 已不可用',
    ],
    [
      'Group group-1 created note.markdown/note.md and has no earlier version to restore',
      '检查点组 group-1 创建了 note.markdown/note.md，没有更早的版本可恢复',
    ],
    [
      'Group group-2 target note.markdown/note.md v3 is no longer available',
      '检查点组 group-2 对应的 note.markdown/note.md 版本 3 已不可用',
    ],
    ["No rewind projection is registered for artifact kind 'note.custom'", "内容类型 'note.custom' 暂不支持回退，请选择其他版本"],
    ["Agent Provider 'codex' is disabled.", 'Agent Provider“codex”已停用，请启用它或选择其他 Provider'],
    ["Choose a model for Agent Provider 'codex'.", '请为 Agent Provider“codex”选择模型'],
    ["Agent Provider 'codex' run was cancelled before it started.", 'Agent Provider“codex”的任务在启动前已取消'],
    ["Endpoint must be empty for Agent Provider 'codex'.", '选择 Agent Provider“codex”时，请清空 Endpoint'],
    ["Mode 'plan' is not available for Agent Provider 'codex'.", '模式“plan”不适用于 Agent Provider“codex”，请选择其他模式'],
    ["Model 'demo' is not available for Agent Provider 'codex'.", '模型“demo”不适用于 Agent Provider“codex”'],
    ["Model 'demo' is not available for Endpoint 'local'.", '模型“demo”不适用于 Endpoint“local”'],
    [
      "Thinking option 'high' is not available for Agent Provider 'codex'.",
      '思考选项“high”不适用于 Agent Provider“codex”，请选择其他选项',
    ],
    ['Unknown Agent Provider: unknown', '无法识别 Agent Provider“unknown”，请重新选择'],
    ['Unknown endpoint: demo', '无法识别 Endpoint“demo”，请重新选择'],
    ['Profile not found: profile-1', '未找到 Profile“profile-1”'],
    ['Unknown profile: profile-1', '无法识别 Profile“profile-1”，请重新选择'],
    ['Unknown purpose: outline', '无法识别用途“outline”，请重新选择'],
    ['max_output_tokens must be between 1 and 1000000', '最大输出 Token 数须在 1 至 1000000 之间'],
    ['Agent Provider is required.', '请填写 Agent Provider'],
    ['System prompt must be at most 50000 characters.', 'System prompt 最多可含 50000 个字符，请缩短内容'],
    ['additional_models can have at most 200 entries', 'additional_models 最多可有 200 项，请减少模型数量'],
    ['hidden_models entries must be at most 256 characters', 'hidden_models 中的模型 ID 最多可含 256 个字符'],
    ['hidden_models entries must be strings', '请用文本填写 hidden_models 中的模型 ID'],
    ['additional_models entries must not be empty', '请移除 additional_models 中的空白模型 ID'],
    ['hidden_models must be a list of model ids', '请为 hidden_models 提供模型 ID 列表'],
    ["Endpoint 'local' no longer exists. Choose another endpoint.", 'Endpoint“local”已删除，请选择其他 Endpoint'],
    ["Endpoint 'local' is disabled. Enable it or choose another endpoint.", 'Endpoint“local”已停用，请启用它或选择其他 Endpoint'],
    [
      "Model 'demo' is unavailable on endpoint 'local'. Choose another model.",
      '模型“demo”在 Endpoint“local”上不可用，请选择其他模型',
    ],
    ['Unsupported endpoint driver: legacy', '不支持 Endpoint 驱动“legacy”，请更换驱动'],
    ['Model demo-1 responded', '模型“demo-1”已响应'],
    ["Cannot access PDF file 'lecture.pdf': Permission denied", '无法访问 PDF 文件“lecture.pdf”：Permission denied'],
    [
      "Cannot open PDF file 'lecture.pdf': the file may be corrupted or not a valid PDF.",
      '无法打开 PDF 文件“lecture.pdf”，文件可能已损坏或格式无效，请检查后重新上传',
    ],
    [
      "Cannot open PDF file 'lecture.pdf': the file is password-protected. Remove the password and upload it again.",
      '无法打开 PDF 文件“lecture.pdf”，请移除密码保护后重新上传',
    ],
    [
      "Cannot determine the page count of 'lecture.pdf'. Check the PDF and retry to keep slide references accurate.",
      '无法确定“lecture.pdf”的页数。请检查 PDF 后重试，以保证课件引用准确。',
    ],
    ['Cannot map slide page key page_3: no readable PDF page mapping', '无法确定幻灯片 page_3 对应的 PDF 页码，请重新解析幻灯片'],
    ['Cannot retry images: source PDF could not be read: lecture.pdf', '无法读取源 PDF“lecture.pdf”，请检查文件后再重试图片处理'],
    ['Cannot retry images: source PDF is not available: lecture.pdf', '源 PDF“lecture.pdf”不可用，请重新上传后再重试图片处理'],
    ['Cannot retry images: Invalid PDF file', '无法重试图片处理：PDF 文件无效，请检查后重新上传'],
    ["Chapter '绪论' has an empty time range", '章节“绪论”的时间范围为空，请调整起止时间'],
    ["Chapter '绪论' has no slides and no time range", '章节“绪论”缺少幻灯片和时间范围，请至少补充一项'],
    ["Chapter '绪论' needs a time range", '请填写章节“绪论”的时间范围'],
    ['Chapter 2 needs a title', '请填写第 2 章的标题'],
    ['The outline can have at most 80 chapters', '大纲最多可含 80 章，请合并或删除部分章节'],
    ['The title of chapter 2 is longer than 200 characters', '第 2 章的标题超过 200 个字符，请缩短标题'],
    ['Unknown slide in skipped_keys: page_9', '跳过列表中找不到幻灯片 page_9，请检查大纲'],
    ["Unknown slide page_9 in chapter '函数'", '无法识别幻灯片 page_9，请检查章节“函数”'],
    ["Slide page_3 appears in chapter '导论' and in chapter 1", '幻灯片 page_3 同时出现在章节“导论”和 chapter 1 中，请只保留一处'],
    ['Slide page_6 belongs to no chapter; skip it or put it in a chapter', '幻灯片 page_6 未分配给任何章节，请将其加入章节或设为跳过'],
    ['Choose both a model and an endpoint for step slides', '请为步骤 slides 同时选择模型和 Endpoint'],
    ['Duplicate step id: outline', '步骤 ID“outline”重复，请检查重新生成计划'],
    ['Unknown step id: other', '无法识别步骤 ID“other”，请检查重新生成计划'],
    ['Plan is missing steps: slides, outline', '计划缺少以下步骤，请补齐：slides, outline'],
    ['Step slides cannot be regenerated', '步骤 slides 无法重新生成，请选择其他步骤'],
    ['Step outline does not accept a parsing model', '步骤 outline 无需解析模型，请清除模型选择'],
    ['Step transcript has no saved output to keep', '步骤 transcript 没有已保存的结果，请选择重新生成'],
    ['Step screenshots has no parsing model configured', '步骤 screenshots 尚未配置解析模型，请先选择模型'],
    ['Could not read slide image page_1.png', '无法读取幻灯片图片 page_1.png'],
    ['Could not stage page checkpoint page_1.json', '无法暂存页面检查点 page_1.json'],
    ['Could not stage slide image page_1.png', '无法暂存幻灯片图片 page_1.png'],
    ['Could not remove transcription.vtt; try again later', '无法移除 transcription.vtt，请稍后重试'],
    ['Staged file is unreadable: pages/page_1.png', '无法读取暂存文件 pages/page_1.png'],
    ['Staged transcript file is unreadable: transcription.vtt', '无法读取暂存的转写文件 transcription.vtt'],
    ['Enrichment model error: Upstream request timed out', '丰富笔记时模型出错：上游请求超时'],
    ['Every chapter failed; first error: The model returned an empty reply', '所有章节均生成失败，首个错误为：模型返回了空回复'],
    ['Failed to start combined parsing: Task not found', '无法启动联合解析：未找到任务。'],
    ['Failed to start recording parsing: Storage service unavailable', '无法启动录音解析：存储服务暂时不可用'],
    ['Failed to start slides parsing: Storage service unavailable', '无法启动幻灯片解析：存储服务暂时不可用'],
    ['Failed to upload 2 of 5 result files to storage. Please retry.', '共 2 个结果文件上传失败，文件总数为 5，请重试'],
    ['GPT error: Upstream returned HTTP 503', 'GPT 调用失败：上游返回状态码 503'],
    ["Image keys not in failed list: ['page_1']", "以下图片未列入失败清单，请重新选择：['page_1']"],
    ['Invalid selected_sources: audio, frames', '无法识别以下来源，请重新选择：audio, frames'],
    ['Unknown recording sources: unknown', '无法识别以下录音来源，请重新选择：unknown'],
    ['Model error: Upstream request timed out', '模型调用失败：上游请求超时'],
    ['PDF layout needs more than 25 pages', 'PDF 排版需要超过 25 页，请精简内容后重新导出'],
    ['Presigned upload S3 key not found: uploads/lecture.pdf', '未找到预签名上传的文件 uploads/lecture.pdf，请重新上传'],
    ['Retry not supported for task type: paper_parse', '任务类型 paper_parse 不支持重试，请重新提交任务'],
    ['Task folder not found: lecture-01', '未找到任务文件夹 lecture-01'],
    ['Task not found for transcription: task-1', '未找到转写任务 task-1'],
    ['Task not found: slides=slides-1, recording=recording-1', '未找到匹配的任务，幻灯片任务为 slides-1，录音任务为 recording-1'],
    ['Task not found: task-1', '未找到任务 task-1'],
    [
      'The model provider failed for 2 section(s) (chapter-1, chapter-2); the note was left unchanged. Run enrichment again to retry them.',
      '模型服务未能处理 2 个小节（chapter-1, chapter-2），原笔记已保留，请重新丰富笔记',
    ],
    ['Paper parsing failed: Invalid PDF file', '论文解析失败：PDF 文件无效，请检查后重新上传'],
    ['MinerU file upload failed: HTTP 502', 'MinerU 文件上传失败：HTTP 502 错误'],
    ['MinerU parsing failed: invalid document', 'MinerU 解析失败：invalid document'],
    ['MinerU request failed: ReadTimeout', 'MinerU 请求失败：ReadTimeout'],
    ['MinerU result archive download failed: HTTP 503', '下载 MinerU 结果压缩包失败：HTTP 503 错误'],
    ['MinerU upload link request failed: HTTP 429', '获取 MinerU 上传链接失败：HTTP 429'],
    ['MinerU result poll failed: HTTP 502', '查询 MinerU 解析进度失败：HTTP 502 错误'],
    [
      'Mistral STT failed with both models: voxtral-mini-latest, voxtral-small-latest',
      'Mistral 转写模型 voxtral-mini-latest 和 voxtral-small-latest 均调用失败',
    ],
    ['Unsupported STT provider: unknown', '不支持语音转写 Provider“unknown”，请更换 Provider'],
    ['Subtitle file not found: lecture.srt', '未找到字幕文件 lecture.srt，请重新上传'],
    ['Audio file not found: lecture.mp3', '未找到音频文件 lecture.mp3，请重新上传'],
    ['ffmpeg conversion failed (exit 1): Invalid data', '无法转换这段录屏的音频。请换一个能正常播放的文件重新上传。'],
    ['ffmpeg frame extraction failed (exit 1): Invalid data', '无法读取这段录屏。请换一个能正常播放的文件重新上传。'],
    [
      'Incomplete recording: 36.000s readable, expected 60.000s. Re-export the recording or upload the complete file.',
      '录屏不完整：可读取 36.000 秒，应为 60.000 秒。请重新导出录屏或重新上传完整的录屏。',
    ],
    [
      'Incomplete recording: 36.000s readable, expected 60.000s. [h264 @ 0x1234] Invalid NAL unit size (1125 > 981)',
      '录屏不完整：可读取 36.000 秒，应为 60.000 秒。请重新导出录屏或重新上传完整的录屏。',
    ],
    [
      'The recording cannot be read. Choose a file that plays normally and upload it again.',
      '无法读取这段录屏。请换一个能正常播放的文件重新上传。',
    ],
    [
      "This recording's audio could not be converted. Choose a file that plays normally and upload it again.",
      '无法转换这段录屏的音频。请换一个能正常播放的文件重新上传。',
    ],
    [
      'screenshots skipped: frame extraction failed (Incomplete recording: 36.000s readable, expected 60.000s. Re-export the recording or upload the complete file.)',
      '已跳过截图：抽帧失败（录屏不完整：可读取 36.000 秒，应为 60.000 秒。请重新导出录屏或重新上传完整的录屏。）',
    ],
    [
      'screenshots skipped: frame extraction failed (The recording cannot be read. Choose a file that plays normally and upload it again.)',
      '已跳过截图：抽帧失败（无法读取这段录屏。请换一个能正常播放的文件重新上传。）',
    ],
    ['Endpoint protocol openai_audio does not support chat completions', 'Endpoint 协议 openai_audio 不支持对话补全'],
    ['Endpoint protocol openai_audio does not support streaming', 'Endpoint 协议 openai_audio 不支持流式输出'],
    [
      "Endpoint provider='mistral' model='voxtral-mini-latest' does not support capability 'chat' (available: transcription)",
      "Endpoint 'mistral' 的模型 'voxtral-mini-latest' 不支持 'chat'，可用能力为 transcription",
    ],
    [
      'Skiplec daemon protocol version mismatch: backend speaks protocol 1, daemon reported 0. Update and restart the daemon and backend together.',
      'Skiplec daemon 协议版本不匹配，后端为 1，daemon 为 0，请同时更新并重启两者',
    ],
    [
      'Skiplec daemon returned a non-JSON response for GET /v1/providers.',
      'Skiplec daemon 对 GET /v1/providers 的响应不是 JSON，请检查服务版本',
    ],
    [
      'Skiplec daemon returned an unexpected response shape for GET /v1/providers.',
      'Skiplec daemon 对 GET /v1/providers 的响应结构异常，请检查服务版本',
    ],
    [
      "Agent Provider 'codex' is rate limited (HTTP 429): rate limited",
      'Agent Provider“codex”请求过于频繁（HTTP 429）：rate limited',
    ],
    ["Agent Provider 'codex' rejected its local login: expired", 'Agent Provider“codex”本地登录失败：expired'],
    ["Agent Provider 'codex' run was cancelled: Run was cancelled", 'Agent Provider“codex”的运行已取消：运行已取消'],
    [
      "Agent Provider 'codex' timed out: Run timed out in the Skiplec daemon. Retry the request or raise SKIPLEC_DAEMON_RUN_TIMEOUT_SEC.",
      'Agent Provider“codex”响应超时：在 Skiplec daemon 中运行超时。请重试请求，或调高 SKIPLEC_DAEMON_RUN_TIMEOUT_SEC。',
    ],
    ["Agent Provider 'codex' task failed: exit 1", 'Agent Provider“codex”任务失败：exit 1'],
    ["Regeneration failed at '提取截图': timeout", '重新生成在“提取截图”步骤失败：timeout'],
    ['Model demo-1 failed: Upstream returned HTTP 503', '模型“demo-1”测试失败，上游返回状态码 503'],
    ['Model demo-1 failed: Upstream request timed out', '模型“demo-1”测试失败，上游请求超时'],
    ['Model demo-1 failed: Upstream request failed', '模型“demo-1”测试失败，上游请求失败'],
    ['Model demo-1 failed: Upstream returned invalid JSON', '模型“demo-1”测试失败，上游返回了无效的 JSON'],
    ['Model demo-1 failed: Insufficient token balance for this request', '模型“demo-1”测试失败，本次请求的余额不足'],
    [
      'The model service has no remaining credit (HTTP 402). Top up with the provider, then try again.',
      '模型服务的额度已用完（HTTP 402），请到服务商处充值后再试。',
    ],
    [
      'The model service rejected the API key (HTTP 401). Update the key in Settings → Models, then try again.',
      '模型服务拒绝了 API Key（HTTP 401），请到“设置 → 模型”更新 Key 后再试。',
    ],
    [
      'The model service refused access (HTTP 403). Check that this API key may use the selected model, then try again.',
      '模型服务拒绝访问（HTTP 403），请确认这个 API Key 有权使用所选模型后再试。',
    ],
    [
      'The model service is limiting requests (HTTP 429). Wait a while, then try again.',
      '模型服务正在限流（HTTP 429），请稍等一会儿再试。',
    ],
    [
      'Model demo-1 failed: The model service rejected the API key (HTTP 401). Update the key in Settings → Models, then try again.',
      '模型“demo-1”测试失败：模型服务拒绝了 API Key（HTTP 401），请到“设置 → 模型”更新 Key 后再试。',
    ],
    [
      "Agent Provider 'codex' is unavailable: Skiplec daemon does not report Agent Provider 'codex'.",
      'Agent Provider“codex”不可用，Skiplec daemon 未列出“codex”，请检查宿主机配置',
    ],
    ['Model demo-1 failed: HTTP 403', '模型“demo-1”测试失败：HTTP 403'],
    ["Agent Provider 'codex' is unavailable: daemon offline", 'Agent Provider“codex”不可用：daemon offline'],
    [
      'No content available for note generation after 6 attempts. Missing: transcription file (transcription.vtt or transcription.txt), slides is not provided, frames is not provided. Please ensure slides/recording processing completed successfully before generating notes.',
      '尝试 6 次后仍缺少转写文本、幻灯片和截图，请先完成幻灯片或录音解析，再生成笔记',
    ],
  ])('translates backend detail %s', (message, chinese) => {
    expect(formatProviderError(message, translator(zh))).toBe(chinese)
  })

  it('keeps the upstream rejection wording without another retry step when a model test wraps it', () => {
    const message =
      'Model demo-1 failed: The model service rejected the API key (HTTP 401). Update the key in Settings → Models, then try again.'
    const chinese = '模型“demo-1”测试失败：模型服务拒绝了 API Key（HTTP 401），请到“设置 → 模型”更新 Key 后再试。'
    expect(explainError(new Error(message), translator(zh))).toBe(chinese)
    expect(explainError(message, translator(en))).toBe(message)
  })

  it.each([
    [
      "Agent Provider 'claude' exhausted its quota: Claude Code quota exhausted. Wait for the limit to reset or choose another model.",
      'Agent Provider“claude”额度已用完：Claude Code 额度已用完。请等待额度重置，或选择其他模型。',
    ],
    [
      "Agent Provider 'codex' timed out: Run timed out in the Skiplec daemon. Retry the request or raise SKIPLEC_DAEMON_RUN_TIMEOUT_SEC.",
      'Agent Provider“codex”响应超时：在 Skiplec daemon 中运行超时。请重试请求，或调高 SKIPLEC_DAEMON_RUN_TIMEOUT_SEC。',
    ],
    [
      "Agent Provider 'claude' does not support this request: Claude Code does not accept images. Choose a model that accepts images or a Pi model for this step.",
      'Agent Provider“claude”不支持此请求：Claude Code 不接受图片。请选择支持图片的模型，或为此步骤选择 Pi 模型。',
    ],
    [
      "Agent Provider 'claude' rejected its local login: Claude Code authentication failed. Sign in to Claude Code again on this computer, then retry.",
      'Agent Provider“claude”本地登录失败：Claude Code 认证失败。请在这台电脑上重新登录 Claude Code 后重试。',
    ],
    [
      "Model 'claude-opus-5-6' is not available for Agent Provider 'Claude Code'. Choose another model in Settings → Agent Providers.",
      '模型“claude-opus-5-6”不适用于 Agent Provider“Claude Code”。请在设置 → Agent Provider 中选择其他模型。',
    ],
    [
      'Skiplec daemon returned an invalid provider catalog: provider_catalog[0].status.available must be a boolean',
      'Skiplec daemon 返回的 Provider 目录无效：provider_catalog[0].status.available 必须是布尔值。请检查宿主机上的 Provider 配置。',
    ],
    [
      'Skiplec daemon returned an invalid provider catalog: provider_catalog[0].status.code must be a string',
      'Skiplec daemon 返回的 Provider 目录无效：provider_catalog[0].status.code 必须是字符串。请检查宿主机上的 Provider 配置。',
    ],
    [
      'Skiplec daemon returned an invalid provider catalog: provider_catalog[0].status.reason must be a string',
      'Skiplec daemon 返回的 Provider 目录无效：provider_catalog[0].status.reason 必须是字符串。请检查宿主机上的 Provider 配置。',
    ],
    [
      'Skiplec daemon returned an invalid provider catalog: provider_catalog[0].capabilities.images must be a boolean',
      'Skiplec daemon 返回的 Provider 目录无效：provider_catalog[0].capabilities.images 必须是布尔值。请检查宿主机上的 Provider 配置。',
    ],
    [
      "Skiplec daemon returned an invalid provider catalog: provider_catalog[0].capabilities.structured_output must be 'native' or 'prompted'",
      "Skiplec daemon 返回的 Provider 目录无效：provider_catalog[0].capabilities.structured_output 必须是 'native' 或 'prompted'。请检查宿主机上的 Provider 配置。",
    ],
    [
      'Skiplec daemon returned an invalid provider catalog: provider_catalog[0].capabilities.streaming must be a boolean',
      'Skiplec daemon 返回的 Provider 目录无效：provider_catalog[0].capabilities.streaming 必须是布尔值。请检查宿主机上的 Provider 配置。',
    ],
    [
      'Skiplec daemon returned an invalid provider catalog: provider_catalog[0].capabilities.sessions must be a boolean',
      'Skiplec daemon 返回的 Provider 目录无效：provider_catalog[0].capabilities.sessions 必须是布尔值。请检查宿主机上的 Provider 配置。',
    ],
    [
      'Timed out waiting for the Skiplec daemon at http://host.docker.internal:17890. Retry the request or raise SKIPLEC_DAEMON_RUN_TIMEOUT_SEC.',
      '等待 http://host.docker.internal:17890 上的 Skiplec daemon 响应超时。请重试请求，或调高 SKIPLEC_DAEMON_RUN_TIMEOUT_SEC。',
    ],
    [
      "Agent Provider 'codex' timed out waiting for the Skiplec daemon at http://host.docker.internal:17890. Retry the request or raise SKIPLEC_DAEMON_RUN_TIMEOUT_SEC.",
      'Agent Provider“codex”等待 http://host.docker.internal:17890 上的 Skiplec daemon 响应超时。请重试请求，或调高 SKIPLEC_DAEMON_RUN_TIMEOUT_SEC。',
    ],
    [
      'Skiplec daemon did not report its provider catalog; the daemon is older than this backend. Update the daemon on the host and restart it.',
      'Skiplec daemon 未返回 Provider 目录，说明宿主机上的 daemon 版本低于当前后端。请在宿主机更新 daemon 并重启。',
    ],
    [
      "Agent Provider 'Claude Code' is not configured for this call. Choose an Agent Provider model in Settings → Agent Providers.",
      '本次调用没有配置 Agent Provider“Claude Code”。请在设置 → Agent Provider 中选择一个 Agent Provider 模型。',
    ],
    [
      "Agent Provider 'Claude Code' is available in the self-hosted edition only. Choose a model on the platform Endpoint.",
      'Agent Provider“Claude Code”仅在自部署版可用。请选择平台 Endpoint 上的模型。',
    ],
    [
      "Unknown Agent Provider 'claude'. Check the provider id in Settings → Agent Providers.",
      '无法识别 Agent Provider“claude”。请在设置 → Agent Provider 中检查 Provider ID。',
    ],
    [
      "Agent Provider 'Claude Code' is disabled. Enable it in Settings → Agent Providers.",
      'Agent Provider“Claude Code”已停用。请在设置 → Agent Provider 中启用它。',
    ],
    [
      "Agent Provider 'Claude Code' is not available. Check it in Settings → Agent Providers.",
      'Agent Provider“Claude Code”当前不可用。请在设置 → Agent Provider 中检查配置。',
    ],
    [
      "Agent Provider 'Claude Code' is unavailable.",
      'Agent Provider“Claude Code”不可用。请在设置 → Agent Provider 中检查配置。',
    ],
    [
      "No model is selected for Agent Provider 'Claude Code'. Choose a model in Settings → Agent Providers.",
      '尚未为 Agent Provider“Claude Code”选择模型。请在设置 → Agent Provider 中选择一个模型。',
    ],
    [
      "Agent Provider 'codex' accepts images as png, jpeg, webp or gif data URLs only. Choose another attachment or a Pi model for this step.",
      'Agent Provider“codex”只接受 png、jpeg、webp 或 gif 格式的图片 data URL。请更换附件，或为此步骤选择 Pi 模型。',
    ],
    [
      "Agent Provider 'codex' could not read an image data URL. Choose another attachment or a Pi model for this step.",
      'Agent Provider“codex”无法读取图片 data URL。请更换附件，或为此步骤选择 Pi 模型。',
    ],
    [
      "Agent Provider 'codex' received an image without a URL. Choose another attachment or a Pi model for this step.",
      'Agent Provider“codex”收到了一张没有 URL 的图片。请更换附件，或为此步骤选择 Pi 模型。',
    ],
    [
      "Agent Provider 'codex' lost its connection to the Skiplec daemon mid-run (ReadError: peer closed connection). The daemon may have stopped; retry the request once it is running at http://host.docker.internal:17890.",
      'Agent Provider“codex”在运行途中与 Skiplec daemon 失去连接（ReadError: peer closed connection）。daemon 可能已停止；请等它重新在 http://host.docker.internal:17890 运行后重试请求。',
    ],
    [
      "Agent Provider 'codex' lost its connection to the Skiplec daemon before the run finished. The daemon may have stopped; retry the request once it is running at http://host.docker.internal:17890.",
      'Agent Provider“codex”在运行结束前与 Skiplec daemon 失去连接。daemon 可能已停止；请等它重新在 http://host.docker.internal:17890 运行后重试请求。',
    ],
    [
      "Agent Provider 'codex' run was cancelled.",
      'Agent Provider“codex”的运行已取消。',
    ],
    [
      "Agent Provider 'codex' reached this run's time limit. Regenerate fewer steps at a time, then retry.",
      'Agent Provider“codex”用完了本次运行的时间。请每次少选几个步骤，再重试。',
    ],
    [
      "Claude Code needs a newer Skiplec daemon to hold a conversation. Update Skiplec on the computer that runs the daemon and restart the daemon, or choose another model.",
      'Claude Code 需要更新版本的 Skiplec daemon 才能对话。请在运行 daemon 的电脑上更新 Skiplec 并重启 daemon，或改选其他模型。',
    ],
    [
      "Claude Code is not supported for this step yet: this step runs in Skiplec's built-in agent. Choose an API model for this step.",
      'Claude Code 暂不支持此步骤：此步骤由 Skiplec 内置的 Agent 执行。请选择 API 模型。',
    ],
    [
      "Claude Code runs one-shot tasks in Skiplec, and writing a note by chapters needs Skiplec's tool loop. Start the new note again and choose a Pi model as the note generation model.",
      'Claude Code 在 Skiplec 中只执行一次性任务，分章写笔记需要 Skiplec 的工具循环。请重新点击“新建笔记”，在“笔记生成模型”中选择 Pi 模型，再点击“生成笔记”。',
    ],
    [
      'Claude Code does not support tools. Choose a Pi model or the matching Endpoint for this step.',
      'Claude Code 不支持工具调用。请为此步骤选择 Pi 模型或匹配的 Endpoint。',
    ],
    [
      "Agent Provider 'claude' does not support this request: Provider Claude Code (claude) does not accept images. Choose a model that accepts images.",
      'Agent Provider“claude”不支持此请求：Provider Claude Code（claude）不接受图片。请选择支持图片的模型。',
    ],
    [
      'Antigravity availability is being checked; try again shortly.',
      '正在检查 Antigravity 的可用性，请稍后重试。',
    ],
    [
      'Claude Code executable was not found at /usr/local/bin/claude. Install Claude Code or set SKIPLEC_CLAUDE_BIN, then retry.',
      '在 /usr/local/bin/claude 找不到 Claude Code 可执行文件。请安装 Claude Code 或设置 SKIPLEC_CLAUDE_BIN 后重试。',
    ],
    [
      'Codex executable was not found at /usr/local/bin/codex. Install Codex or set SKIPLEC_CODEX_BIN, then retry.',
      '在 /usr/local/bin/codex 找不到 Codex 可执行文件。请安装 Codex 或设置 SKIPLEC_CODEX_BIN 后重试。',
    ],
    [
      'Antigravity executable was not found at /usr/local/bin/agy. Install Antigravity or set SKIPLEC_AGY_BIN, then retry.',
      '在 /usr/local/bin/agy 找不到 Antigravity 可执行文件。请安装 Antigravity 或设置 SKIPLEC_AGY_BIN 后重试。',
    ],
    [
      'My ACP executable was not found. Install it or check the providers.json entry for my-acp, then retry.',
      '找不到 My ACP 的可执行文件。请安装它，或检查 providers.json 中 my-acp 的配置后重试。',
    ],
    [
      'Claude Code is not signed in on this computer. Run `claude` in a terminal, sign in, then retry.',
      '这台电脑上的 Claude Code 尚未登录。请在终端运行 `claude` 登录后重试。',
    ],
    [
      'Codex is not signed in on this computer. Run `codex` in a terminal, sign in, then retry.',
      '这台电脑上的 Codex 尚未登录。请在终端运行 `codex` 登录后重试。',
    ],
    [
      'Antigravity has no sign-in file Skiplec can use. Run `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy` in a terminal, sign in, then retry.',
      '找不到 Skiplec 可用的 Antigravity 登录文件。请在终端运行 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy` 登录后重试。',
    ],
    [
      'My ACP is not signed in. Sign in with its own command, list its login file under homeFiles in providers.json, then retry.',
      'My ACP 尚未登录。请用它自己的命令登录，在 providers.json 的 homeFiles 中列出登录文件后重试。',
    ],
    [
      "Agent Provider 'claude' is unavailable: Claude Code executable is missing at /usr/local/bin/claude; set SKIPLEC_CLAUDE_BIN",
      'Agent Provider“claude”不可用：找不到位于 /usr/local/bin/claude 的 Claude Code 可执行文件，请设置 SKIPLEC_CLAUDE_BIN',
    ],
    [
      "Agent Provider 'codex' is unavailable: Codex executable is missing at /usr/local/bin/codex; set SKIPLEC_CODEX_BIN",
      'Agent Provider“codex”不可用：找不到位于 /usr/local/bin/codex 的 Codex 可执行文件，请设置 SKIPLEC_CODEX_BIN',
    ],
    [
      "Agent Provider 'claude' is unavailable: Claude Code executable could not start: /usr/local/bin/claude",
      'Agent Provider“claude”不可用：Claude Code 可执行文件无法启动：/usr/local/bin/claude',
    ],
    [
      "Agent Provider 'codex' is unavailable: Codex sandbox or executable could not start: /usr/local/bin/codex",
      'Agent Provider“codex”不可用：Codex 的沙箱或可执行文件无法启动：/usr/local/bin/codex',
    ],
    [
      "Agent Provider 'my-acp' is unavailable: My ACP sandbox or executable could not start: /usr/local/bin/my-acp",
      'Agent Provider“my-acp”不可用：My ACP 的沙箱或可执行文件无法启动：/usr/local/bin/my-acp',
    ],
    [
      "Agent Provider 'claude' is unavailable: Claude sandbox failed: bwrap: No permissions to create new namespace",
      'Agent Provider“claude”不可用：Claude 的沙箱启动失败：bwrap: No permissions to create new namespace。请检查宿主机上的 Provider 配置。',
    ],
    [
      "Agent Provider 'claude' task failed: Claude provider returned no result",
      'Agent Provider“claude”任务失败：Claude 未返回结果。请稍后重试。',
    ],
    [
      "Agent Provider 'claude' task failed: Claude provider returned no result: stderr tail",
      'Agent Provider“claude”任务失败：Claude 未返回结果：stderr tail。请稍后重试。',
    ],
    [
      "Agent Provider 'claude' task failed: Claude Code hit the maxTurns limit before finishing. Raise max_turns or simplify the request.",
      'Agent Provider“claude”任务失败：Claude Code 在完成前达到了 maxTurns 上限。请调高 max_turns 或简化请求。',
    ],
    [
      "Agent Provider 'claude' task failed: Claude Code hit the maxTurns limit before finishing: Reached max turns. Raise max_turns or simplify the request.",
      'Agent Provider“claude”任务失败：Claude Code 在完成前达到了 maxTurns 上限：Reached max turns。请调高 max_turns 或简化请求。请稍后重试。',
    ],
    [
      "Agent Provider 'claude' task failed: Claude Code could not produce valid structured output within its retry limit. Simplify the schema or prompt, then retry.",
      'Agent Provider“claude”任务失败：Claude Code 在重试次数内未能生成有效的结构化输出。请简化 Schema 或提示词后重试。',
    ],
    [
      "Agent Provider 'claude' task failed: Claude Code could not produce valid structured output within its retry limit: Schema validation failed. Simplify the schema or prompt, then retry.",
      'Agent Provider“claude”任务失败：Claude Code 在重试次数内未能生成有效的结构化输出：Schema validation failed。请简化 Schema 或提示词后重试。请稍后重试。',
    ],
    [
      'Antigravity ACP probe failed: timed out after 15000ms',
      'Antigravity 的 ACP 探测失败：timed out after 15000ms。请检查宿主机上的 Provider 配置。',
    ],
    [
      "Agent Provider 'antigravity' task failed: Antigravity ACP session/new returned no session id",
      'Agent Provider“antigravity”任务失败：Antigravity 的 ACP session/new 未返回会话 ID。请稍后重试。',
    ],
    [
      "Agent Provider 'antigravity' task failed: Antigravity does not offer model \"gemini-3-pro\"; choose another model. Available models: gemini-2.5-pro, gemini-3-flash",
      'Agent Provider“antigravity”任务失败：Antigravity 不提供模型“gemini-3-pro”，请选择其他模型。可用模型：gemini-2.5-pro, gemini-3-flash',
    ],
    [
      "Agent Provider 'antigravity' task failed: Antigravity did not switch to model \"gemini-3-pro\" (current model is \"gemini-2.5-pro\"); choose another model.",
      'Agent Provider“antigravity”任务失败：Antigravity 未能切换到模型“gemini-3-pro”（当前模型为“gemini-2.5-pro”），请选择其他模型。',
    ],
    [
      "Agent Provider 'antigravity' task failed: Antigravity ACP process error: spawn EACCES",
      'Agent Provider“antigravity”任务失败：Antigravity 的 ACP 进程出错：spawn EACCES。请稍后重试。',
    ],
    [
      "Agent Provider 'antigravity' task failed: Antigravity ACP process exited unexpectedly (code 1, signal null)",
      'Agent Provider“antigravity”任务失败：Antigravity 的 ACP 进程意外退出（退出码 1，信号 null）。请稍后重试。',
    ],
    [
      "Agent Provider 'antigravity' task failed: Antigravity ACP process exited unexpectedly (code null, signal SIGTERM): stderr tail",
      'Agent Provider“antigravity”任务失败：Antigravity 的 ACP 进程意外退出（退出码 null，信号 SIGTERM）：stderr tail。请稍后重试。',
    ],
    [
      "Agent Provider 'codex' task failed: Codex app-server exited unexpectedly (code 1, signal null)",
      'Agent Provider“codex”任务失败：Codex app-server 意外退出（退出码 1，信号 null）。请稍后重试。',
    ],
    [
      "Agent Provider 'codex' task failed: Codex app-server exited unexpectedly (code null, signal SIGTERM): stderr tail",
      'Agent Provider“codex”任务失败：Codex app-server 意外退出（退出码 null，信号 SIGTERM）：stderr tail。请稍后重试。',
    ],
    [
      "Agent Provider 'antigravity' task failed: Antigravity ACP stdin is closed before session/prompt could be sent",
      'Agent Provider“antigravity”任务失败：Antigravity 的 ACP stdin 在发送 session/prompt 前已关闭。请稍后重试。',
    ],
    [
      "Agent Provider 'antigravity' task failed: Antigravity ACP request session/prompt could not be written",
      'Agent Provider“antigravity”任务失败：Antigravity 无法写入 ACP 请求 session/prompt。请稍后重试。',
    ],
    [
      "Agent Provider 'antigravity' task failed: Antigravity model refused the request.",
      'Agent Provider“antigravity”任务失败：Antigravity 的模型拒绝了此请求。请选择其他模型。',
    ],
    [
      "Agent Provider 'antigravity' task failed: Antigravity output was truncated (stop reason max_tokens).",
      'Agent Provider“antigravity”任务失败：Antigravity 的输出被截断（停止原因：max_tokens）。请重试或选择其他模型。',
    ],
    [
      "Agent Provider 'antigravity' task failed: Antigravity ended with stop reason max_turn_requests.",
      'Agent Provider“antigravity”任务失败：Antigravity 以停止原因 max_turn_requests 结束。请稍后重试。',
    ],
    [
      "Agent Provider 'antigravity' task failed: Antigravity returned an empty reply.",
      'Agent Provider“antigravity”任务失败：Antigravity 返回了空回复。请重试或选择其他模型。',
    ],
    [
      "Agent Provider 'antigravity' task failed: Antigravity ACP error (code -32000)",
      'Agent Provider“antigravity”任务失败：Antigravity 的 ACP 出错（代码 -32000）。请稍后重试。',
    ],
    [
      "Agent Provider 'antigravity' task failed: Antigravity ACP error",
      'Agent Provider“antigravity”任务失败：Antigravity 的 ACP 出错。请稍后重试。',
    ],
    [
      "Agent Provider 'codex' task failed: Codex structured outputs require $.properties.foo to set additionalProperties to false for object schemas",
      'Agent Provider“codex”任务失败：Codex 结构化输出要求 $.properties.foo 的对象 Schema 将 additionalProperties 设为 false。请联系管理员。',
    ],
    [
      "Agent Provider 'codex' task failed: Codex structured outputs require a JSON object schema",
      'Agent Provider“codex”任务失败：Codex 结构化输出要求 JSON 对象 Schema。请联系管理员。',
    ],
    [
      "Agent Provider 'codex' task failed: Codex structured outputs require a root object schema",
      'Agent Provider“codex”任务失败：Codex 结构化输出要求根级对象 Schema。请联系管理员。',
    ],
    [
      "Agent Provider 'codex' task failed: Codex app-server error: spawn ENOENT",
      'Agent Provider“codex”任务失败：Codex app-server 出错：spawn ENOENT。请稍后重试。',
    ],
    [
      "Agent Provider 'codex' task failed: Codex app-server stdin is closed before the request could be sent",
      'Agent Provider“codex”任务失败：Codex app-server 的 stdin 在发送请求前已关闭。请稍后重试。',
    ],
    [
      "Agent Provider 'codex' task failed: Codex app-server did not return a thread id",
      'Agent Provider“codex”任务失败：Codex app-server 未返回会话线程 ID。请稍后重试。',
    ],
    [
      "Agent Provider 'codex' task failed: Codex turn was interrupted",
      'Agent Provider“codex”任务失败：Codex 的一轮运行被中断。请稍后重试。',
    ],
    [
      "Agent Provider 'codex' task failed: Codex turn ended with status inProgress",
      'Agent Provider“codex”任务失败：Codex 的一轮运行以状态 inProgress 结束。请稍后重试。',
    ],
    [
      "Agent Provider 'codex' task failed: Codex returned an empty final message",
      'Agent Provider“codex”任务失败：Codex 返回了空的最终回复。请重试或选择其他模型。',
    ],
    [
      "Agent Provider 'codex' task failed: Codex turn failed",
      'Agent Provider“codex”任务失败：Codex 的一轮运行失败。请稍后重试。',
    ],
    [
      "Agent Provider 'codex' is rate limited (HTTP 429): Claude Code rate limit exceeded",
      'Agent Provider“codex”请求过于频繁（HTTP 429）：Claude Code 请求过于频繁。请稍后重试。',
    ],
    [
      "Agent Provider 'codex' task failed: Codex network request failed",
      'Agent Provider“codex”任务失败：Codex 网络请求失败。请稍后重试。',
    ],
    [
      "Agent Provider 'codex' task failed: Codex provider failed",
      'Agent Provider“codex”任务失败：Codex 调用失败。请稍后重试。',
    ],
    [
      "Agent Provider 'codex' run was cancelled: Skiplec daemon shut down before the run finished",
      'Agent Provider“codex”的运行已取消：Skiplec daemon 在运行结束前关闭。请重新启动 daemon 后重试。',
    ],
    [
      "Agent Provider 'claude' task failed: Claude Code used all of its tool turns before answering. Ask a narrower question, then retry.",
      'Agent Provider“claude”任务失败：Claude Code 在回答前用完了所有工具调用轮次。请缩小问题范围后重试。',
    ],
    [
      "Agent Provider 'antigravity' had actions denied: Antigravity tried actions that Skiplec does not allow (Run shell command) and wrote no answer. Retry, or choose another model.",
      'Agent Provider“antigravity”有操作被拒绝：Antigravity 尝试了 Skiplec 不允许的操作（Run shell command），且未给出回答。请重试或选择其他模型。',
    ],
    [
      "Agent Provider 'codex' could not deliver a tool result: connection reset",
      'Agent Provider“codex”无法提交工具结果：connection reset。请稍后重试。',
    ],
    [
      'Antigravity does not offer mode "plan"; available modes: default',
      'Antigravity 不提供模式“plan”，请选择其他模式。可用模式：default',
    ],
    [
      'Unsupported Claude Code mode: plan2. Use default or plan.',
      '不支持 Claude Code 模式“plan2”。请使用 default 或 plan。',
    ],
    [
      "Agent Provider 'codex' run was cancelled: Client disconnected; the daemon cancelled the run",
      'Agent Provider“codex”的运行已取消：客户端已断开连接，daemon 已取消此次运行',
    ],
    [
      "Agent Provider 'codex' run was cancelled: Run was cancelled",
      'Agent Provider“codex”的运行已取消：运行已取消',
    ],
    [
      "Agent Provider 'missing' task failed: Unknown provider \"missing\"; available providers: claude, codex, antigravity",
      'Agent Provider“missing”任务失败：无法识别 Provider“missing”，可用 Provider：claude, codex, antigravity。请检查宿主机上的 Provider 配置。',
    ],
    [
      'Skiplec daemon error (duplicate_run): Run backend-1234abcd is already active',
      'Skiplec daemon 出错（duplicate_run）：运行 backend-1234abcd 仍在进行中。请稍后重试。',
    ],
    [
      'Skiplec daemon is at its concurrency limit (4 active runs); retry later',
      'Skiplec daemon 已达到并发上限（4 个运行正在进行），请稍后重试',
    ],
    [
      "Agent Provider 'codex' is unavailable: Provider executable is missing at /opt/codex/bin/codex",
      'Agent Provider“codex”不可用：Provider 可执行文件在 /opt/codex/bin/codex 缺失。请检查宿主机上的 Provider 配置。',
    ],
    [
      "Agent Provider 'codex' is unavailable: Sandbox executable is missing or not executable at /usr/bin/bwrap; the daemon does not run Providers without a sandbox",
      'Agent Provider“codex”不可用：位置 /usr/bin/bwrap 的沙箱可执行文件缺失或不可执行；没有沙箱时 daemon 不会运行 Provider。请安装沙箱或设置 SKIPLEC_SANDBOX_BIN 后重试。',
    ],
    [
      "Agent Provider 'codex' is unavailable: Sandbox is unavailable on Linux: bubblewrap (bwrap) was not found; install bubblewrap or set SKIPLEC_SANDBOX_BIN. The daemon does not run Providers without a sandbox",
      'Agent Provider“codex”不可用：Linux 上沙箱不可用：未找到 bubblewrap（bwrap）；请安装 bubblewrap 或设置 SKIPLEC_SANDBOX_BIN。没有沙箱时 daemon 不会运行 Provider。',
    ],
    [
      "Agent Provider 'codex' is unavailable: Sandbox is unavailable on macOS: sandbox-exec was not found; set SKIPLEC_SANDBOX_BIN to a working sandbox-exec. The daemon does not run Providers without a sandbox",
      'Agent Provider“codex”不可用：macOS 上沙箱不可用：未找到 sandbox-exec；请将 SKIPLEC_SANDBOX_BIN 设置为可用的 sandbox-exec。没有沙箱时 daemon 不会运行 Provider。',
    ],
    [
      "Agent Provider 'codex' is unavailable: Sandbox is unavailable on platform win32; the daemon does not run Providers without a sandbox",
      'Agent Provider“codex”不可用：win32 平台上沙箱不可用；没有沙箱时 daemon 不会运行 Provider。请在 Linux 或 macOS 上运行 Skiplec daemon 后重试。',
    ],
    [
      "Agent Provider 'codex' is unavailable: Sandbox capability probe failed for /usr/bin/bwrap: bwrap: Creating new namespace failed; the daemon does not run Providers without a sandbox",
      'Agent Provider“codex”不可用：沙箱能力探测失败（/usr/bin/bwrap）：bwrap: Creating new namespace failed；没有沙箱时 daemon 不会运行 Provider。请安装可用的沙箱或设置 SKIPLEC_SANDBOX_BIN 后重试。',
    ],
    [
      "Agent Provider 'codex' task failed: Sandbox write limit exceeded: provider directory 2048 bytes used (limit 1024 bytes)",
      'Agent Provider“codex”任务失败：超出沙箱写入限制：Provider 目录已写入 2048 字节（上限 1024 字节）。请稍后重试。',
    ],
    [
      "Agent Provider 'codex' task failed: Sandbox write limit exceeded: 1024 bytes used (limit 1024 bytes)",
      'Agent Provider“codex”任务失败：超出沙箱写入限制：已写入 1024 字节（上限 1024 字节）。请稍后重试。',
    ],
    [
      "Agent Provider 'codex' task failed: Sandbox write limit exceeded: scan entry limit 10000 exceeded",
      'Agent Provider“codex”任务失败：超出沙箱写入限制：扫描到的条目数超过上限 10000。请稍后重试。',
    ],
    [
      'Models for the built-in pi provider are managed in Endpoint settings',
      '内置 pi 的模型在 Endpoint 设置中管理。请打开 Endpoint 设置编辑模型列表。',
    ],
    [
      'enabled must be a boolean',
      'enabled 必须是布尔值，请选择启用或停用。',
    ],
    [
      'Skiplec lost its connection to the Skiplec daemon mid-run (ReadError: peer closed connection). The daemon may have stopped; retry the request once it is running at http://host.docker.internal:17890.',
      '与 Skiplec daemon 的连接在运行途中断开（ReadError: peer closed connection）。daemon 可能已停止；请等它重新在 http://host.docker.internal:17890 运行后重试请求。',
    ],
    [
      "The model provider failed for 1 section(s) (chapter-2); the note was left unchanged. Run enrichment again to retry them. Agent Provider 'claude' exhausted its quota: Claude Code quota exhausted. Wait for the limit to reset or choose another model.",
      '模型服务未能处理 1 个小节（chapter-2），原笔记已保留，请重新丰富笔记。原因：Agent Provider“claude”额度已用完：Claude Code 额度已用完。请等待额度重置，或选择其他模型。',
    ],
  ])('translates real Agent Provider failures with their next step', (message, chinese) => {
    const t = translator(zh)
    expect(explainError(message, t)).toBe(chinese)
    expect(explainError(chinese, t)).toBe(chinese)
  })

  it.each([
    [
      'Incomplete recording: 36.000s readable, expected 60.000s. [h264 @ 0x1234] Invalid NAL unit size (1125 > 981)\n[mov,mp4,m4a,3gp,3g2,mj2 @ 0x5678] stream 0, offset 0x3b349: partial file',
      'Incomplete recording: 36.000s readable, expected 60.000s. Re-export the recording or upload the complete file.',
      '录屏不完整：可读取 36.000 秒，应为 60.000 秒。请重新导出录屏或重新上传完整的录屏。',
    ],
    [
      'ffmpeg frame extraction failed (exit 1): [h264 @ 0x1234] Invalid NAL unit size\n[mov,mp4] partial file',
      'The recording cannot be read. Choose a file that plays normally and upload it again.',
      '无法读取这段录屏。请换一个能正常播放的文件重新上传。',
    ],
    [
      'ffprobe frame extraction failed (exit 1): /mnt/private/lecture.mp4: Invalid data found',
      'The recording cannot be read. Choose a file that plays normally and upload it again.',
      '无法读取这段录屏。请换一个能正常播放的文件重新上传。',
    ],
    [
      'ffmpeg conversion failed (exit 1): [mov,mp4 @ 0x1] moov atom not found',
      "This recording's audio could not be converted. Choose a file that plays normally and upload it again.",
      '无法转换这段录屏的音频。请换一个能正常播放的文件重新上传。',
    ],
    [
      'screenshots skipped: frame extraction failed (Incomplete recording: 36.000s readable, expected 60.000s. [h264 @ 0x1] Invalid NAL unit size)',
      'screenshots skipped: frame extraction failed (Incomplete recording: 36.000s readable, expected 60.000s. Re-export the recording or upload the complete file.)',
      '已跳过截图：抽帧失败（录屏不完整：可读取 36.000 秒，应为 60.000 秒。请重新导出录屏或重新上传完整的录屏。）',
    ],
  ])('maps legacy ffmpeg output to the human message for %s', (legacy, english, chinese) => {
    expect(formatProviderError(legacy, translator(en))).toBe(english)
    expect(formatProviderError(legacy, translator(zh))).toBe(chinese)
    expect(explainError(legacy, translator(en))).toBe(english)
    expect(explainError(legacy, translator(zh))).toBe(chinese)
  })

  it('renders the new recording messages in English and Chinese', () => {
    const messages = [
      [
        'Incomplete recording: 36.000s readable, expected 60.000s. Re-export the recording or upload the complete file.',
        '录屏不完整：可读取 36.000 秒，应为 60.000 秒。请重新导出录屏或重新上传完整的录屏。',
      ],
      [
        'The recording cannot be read. Choose a file that plays normally and upload it again.',
        '无法读取这段录屏。请换一个能正常播放的文件重新上传。',
      ],
      [
        "This recording's audio could not be converted. Choose a file that plays normally and upload it again.",
        '无法转换这段录屏的音频。请换一个能正常播放的文件重新上传。',
      ],
    ] as const
    for (const [english, chinese] of messages) {
      expect(formatProviderError(english, translator(en))).toBe(english)
      expect(formatProviderError(english, translator(zh))).toBe(chinese)
      expect(explainError(english, translator(en))).toBe(english)
      expect(explainError(english, translator(zh))).toBe(chinese)
    }
  })

  it.each([
    'Your custom label is required.',
    'Your custom label must be at most 80 characters.',
    'Failed to read private file',
    'A note can store at most several highlights',
  ])('keeps unrelated diagnostics for %s', (message) => {
    expect(formatProviderError(message, translator(zh))).toBe(message)
  })

  it('prefers a translated field label over the general required-field template', () => {
    expect(formatProviderError('Name is required.', translator(zh))).toBe('请填写名称。')
  })

  it('translates term extraction failures and their nested model call reason', () => {
    const single = 'Term extraction failed for some passages: The model call failed: upstream 500'
    expect(formatProviderError(single, translator(en))).toBe(single)
    expect(formatProviderError(single, translator(zh))).toBe('部分段落的知识点提取失败：模型调用失败：upstream 500')
    const multiple =
      'Term extraction failed for some passages: The model call failed: upstream 500; The model call failed: rate limited'
    expect(formatProviderError(multiple, translator(zh))).toBe(
      '部分段落的知识点提取失败：模型调用失败：upstream 500; 模型调用失败：rate limited',
    )
  })

  it('has every reason, wrapper and recovery step in both locales', () => {
    const keys = new Set(['{{first}}; {{second}}', '{{reason}} {{step}}', '{{sentence}}.'])
    for (const { key, step } of errorRules) {
      keys.add(key)
      if (step) keys.add(step)
    }
    for (const key of keys) {
      expect(en, key).toHaveProperty([key])
      expect(zh, key).toHaveProperty([key])
    }
  })
})

it('persists only the length limit when a translation ApiError still carries the submitted text', () => {
  const issues = [{ type: 'string_too_long', ctx: { max_length: 80 }, input: 'private' }]
  const error = new ApiError(JSON.stringify(issues), 422, 'Unprocessable Entity', issues)
  expect(translationFailure(error).values?.detail).toBe('Text is longer than 80 characters.')
})

describe.each(['en', 'zh'] as const)('explainError in %s', (lng) => {
  const instance = createLocaleI18n(lng)
  const t: ProviderErrorTranslate = (key, options) => instance.t(key, options)

  it('shows each recovery step exactly once, including steps in the translated sentence', () => {
    const embedded = new Set(Object.entries(en)
      .filter(([key, value]) => value.startsWith(key.replace(/\.$/, '') + '. '))
      .map(([key]) => key))
    const extra = [...embedded].filter((key) => !errorRules.some((entry) => entry.key === key))
    const dictionary: Record<string, string> = lng === 'zh' ? zh : en
    for (const { key, step, pattern } of [...errorRules, ...extra.map((key) => ({ key, step: undefined, pattern: undefined }))]) {
      const values: Record<string, string> = {
        baseVar: 'API_URL', keyVar: 'API_KEY', format: 'PDF', images: '[slide]', location: 'skipped', file: 'Lecture. Final Exam.pdf',
        catalogPath: 'provider_catalog[0].models',
        method: 'GET', path: '/v1/providers', model: 'demo', reason: 'timeout',
      }
      const sample = (template: string) => template.replace(/\{\{(\w+)\}\}/g, (_, name) => values[name] ?? '2')
      for (const [name, candidates] of Object.entries({
        status: ['503', 'Unauthorized', 'Payment Required', 'Forbidden', 'Gone', 'Payload Too Large', 'Bad Request'],
        field: ['why', 'modified_after', 'Agent Provider', 'hidden_models'],
      })) {
        if (!key.includes('{{' + name + '}}')) continue
        for (const value of candidates) {
          values[name] = value
          if (pattern?.test(sample(key).replace(/\.$/, ''))) break
        }
      }
      const message = sample(key)
      if (pattern) expect(message.replace(/\.$/, ''), key).toMatch(pattern)
      const explanation = explainError(message, t)
      if (step) {
        const reason = formatProviderError(message, t)
        if (values.status) values.status = dictionary[values.status] ?? values.status
        expect(reason, message).toBe(sample(dictionary[key]))
        expect(reason, message).not.toContain(dictionary[step])
        expect(explanation, message).toBe(reason.replace(/[.。]?$/, lng === 'zh' ? '。' : '. ') + dictionary[step])
      } else if (embedded.has(key)) {
        expect(explanation, key).not.toBe(message)
        expect(explanation, key).toBe(sample(dictionary[key]))
        expect(explainError(message, t, 'Try again in a moment.'), key).toBe(explanation)
      }
      const sentences = explanation.split(/。|\. (?=[A-Z])|\.$/).filter(Boolean)
      expect(new Set(sentences).size, message).toBe(sentences.length)
      expect(explainError(explanation, t), message).toBe(explanation)
    }
  })

  it('explains how to recover a rejected local login', () => {
    const message = "Agent Provider 'codex' rejected its local login: not logged in"
    expect(explainError(message, t)).toBe(
      lng === 'zh' ? 'Agent Provider“codex”本地登录失败：not logged in。请重新登录。' : message + '. Sign in again.',
    )
  })

  it('keeps the retry instruction already supplied by the question generator', () => {
    const message = 'No question could be checked against the chapter; try again'
    expect(explainError(message, t)).toBe(lng === 'zh' ? '生成的题目均无法根据章节内容核实，请重试' : message)
  })

  it.each([
    ['An error occurred while generating the response.', '生成回复时出错。请重试或选择其他模型。', 'Try again, or choose another model.'],
    [
      'Note not found: note-1, note-2; Course not found: course-1',
      '未找到笔记：note-1, note-2；未找到课程：course-1。请刷新页面查看最新内容。',
      'Refresh the page to see the latest content.',
    ],
    ['Knowledge storage is temporarily unavailable', '知识点存储暂时不可用。请稍后重试。', 'Try again in a moment.'],
    ['Progress storage is temporarily unavailable', '阅读进度存储暂时不可用。请稍后重试。', 'Try again in a moment.'],
    ['Quiz storage is temporarily unavailable', '测验存储暂时不可用。请稍后重试。', 'Try again in a moment.'],
    ['Task is already running', '任务正在运行。请刷新页面查看最新内容。', 'Refresh the page to see the latest content.'],
    ['The model wrote no questions', '模型没有生成题目。请重试或选择其他模型。', 'Try again, or choose another model.'],
    ['MinerU request failed: HTTP 503', 'MinerU 请求失败：HTTP 503 错误。请稍后重试。', 'Try again in a moment.'],
    ['Paper storage is unavailable', '论文存储暂时不可用。请稍后重试。', 'Try again in a moment.'],
    [
      'Profile not found: profile-1',
      '未找到 Profile“profile-1”。请刷新页面查看最新内容。',
      'Refresh the page to see the latest content.',
    ],
    [
      'Model demo failed: Upstream returned HTTP 503',
      '模型“demo”测试失败，上游返回状态码 503。请重试或选择其他模型。',
      'Try again, or choose another model.',
    ],
    [...fetchError, 'Check your network connection, then try again.'],
    ['Load failed', '网络加载失败。请检查网络连接后重试。', 'Check your network connection, then try again.'],
    [
      'NetworkError when attempting to fetch resource.',
      '网络请求失败。请检查网络连接后重试。',
      'Check your network connection, then try again.',
    ],
    ['Network error', '网络错误。请检查网络连接后重试。', 'Check your network connection, then try again.'],
    ['Model gateway call failed', '模型网关调用失败。请重试或选择其他模型。', 'Try again, or choose another model.'],
    ['The model did not answer in time', '模型响应超时。请重试或选择其他模型。', 'Try again, or choose another model.'],
    [
      'The model returned an empty cheat sheet',
      '模型返回的速查表为空。请重试或选择其他模型。',
      'Try again, or choose another model.',
    ],
    [
      'The model reply is not valid JSON',
      '模型回复的 JSON 格式无效。请重试或选择其他模型。',
      'Try again, or choose another model.',
    ],
    [
      "Model 'demo' has no price and is unavailable",
      '模型“demo”没有价格，暂不可用。请选择其他模型。',
      'Choose another model.',
    ],
    ['Model unavailable', '模型不可用。请选择其他模型。', 'Choose another model.'],
    ['Insufficient token balance for this request', '本次请求的余额不足。请充值后重试。', 'Top up, then try again.'],
    ['API request failed: 500', 'API 请求失败：500。请稍后重试。', 'Try again in a moment.'],
    [
      'API request failed: Internal Server Error',
      'API 请求失败：服务器内部错误。请稍后重试。',
      'Try again in a moment.',
    ],
    [
      'Backend unreachable (504 Gateway Timeout)',
      '无法连接后端（504 网关超时）。请稍后重试。',
      'Try again in a moment.',
    ],
    ['Backend unreachable (504 Gateway Time-out)', '无法连接后端（504 网关超时）。请稍后重试。', 'Try again in a moment.'],
    ['API request failed: Too Many Requests', 'API 请求失败：请求过于频繁。请稍后重试。', 'Try again in a moment.'],
    [
      'Backend unreachable (413 Request Entity Too Large)',
      '无法连接后端（413 请求内容过大）。请减小上传文件后重试。',
      'Reduce the size of the upload and try again.',
    ],
    ['API request failed: Forbidden', 'API 请求失败：无权访问。请检查访问权限。', 'Check your access permissions.'],
    ['API request failed: Bad Request', 'API 请求失败：请求无效。请检查请求内容后重试。', 'Check the request and try again.'],
    ['Model catalog request failed', '获取模型列表失败，请检查 Endpoint 地址和 API 密钥', 'Check the Endpoint address and API key.'],
    [
      'No models returned by the endpoint.',
      'Endpoint 没有返回任何模型。请检查 Endpoint 地址和 API 密钥，或手动添加模型 ID。',
      'Check the Endpoint address and API key, or add a model ID manually.',
    ],
    ['HTTP 503', 'HTTP 503 错误。请稍后重试。', 'Try again in a moment.'],
    ['Internal Server Error', '服务器内部错误。请稍后重试。', 'Try again in a moment.'],
    ['An unexpected error occurred', '发生了意外错误。请稍后重试。', 'Try again in a moment.'],
    ['Not authenticated', '尚未登录。请重新登录。', 'Sign in again.'],
    ['Invalid or expired token', '登录凭证无效或已过期。请重新登录。', 'Sign in again.'],
    ['Invalid authentication credentials', '登录凭证无效。请重新登录。', 'Sign in again.'],
    ['Task not found', '未找到任务。请刷新页面查看最新内容。', 'Refresh the page to see the latest content.'],
    ['Note not found', '未找到笔记。请刷新页面查看最新内容。', 'Refresh the page to see the latest content.'],
  ])('adds the right next step once for %s', (message, chinese, step) => {
    const bare = message.replace(/\.$/, '')
    const expected = lng === 'zh' ? chinese : bare + '. ' + step
    expect(explainError(new Error(bare), t)).toBe(expected)
    expect(explainError(bare + '.', t)).toBe(expected)
    expect(explainError(expected, t)).toBe(expected)
  })

  it.each([
    [
      'Network error during S3 upload',
      '文件没有传完，网络中断了。请检查网络连接后重试。',
      'The connection dropped before the file finished uploading. Check your network connection, then try again.',
    ],
    [
      'S3 upload failed: 503 Service Unavailable',
      '文件没有存进存储（503 服务暂时不可用）。请稍后重试。',
      'The file could not be stored (503 Service Unavailable). Try again in a moment.',
    ],
  ])('explains an S3 upload failure: %s', (message, chinese, english) => {
    const expected = lng === 'zh' ? chinese : english
    expect(explainError(new Error(message), t)).toBe(expected)
    expect(explainError(expected, t)).toBe(expected)
  })

  it.each([
    [
      'Proxy error: 502 Upstream returned HTTP 503 (call_id=c)',
      '上游返回状态码 503。请重试或选择其他模型。',
      'Upstream returned HTTP 503. Try again, or choose another model.',
    ],
    [
      '402: Insufficient token balance for this request',
      '本次请求的余额不足。请充值后重试。',
      'Insufficient token balance for this request. Top up, then try again.',
    ],
    [
      'Upstream request timed out (call_id=123).',
      '上游请求超时。请重试或选择其他模型。',
      'Upstream request timed out. Try again, or choose another model.',
    ],
    [
      '402: Insufficient balance: -5 tokens. Please top up. (call_id=123)',
      '余额不足：-5，请充值',
      'Insufficient balance: -5 tokens. Please top up.',
    ],
    ['Proxy error: 503 ' + SETTINGS_MESSAGE, 'Lab 未配置。请在设置 → 模型 中添加其 API 密钥。', SETTINGS_MESSAGE],
    [
      'The model call failed: Load failed',
      '模型调用失败：网络加载失败。请检查网络连接后重试。',
      'The model call failed: Load failed. Check your network connection, then try again.',
    ],
  ])('uses the cause of a model failure for %s', (detail, chinese, english) => {
    const expected = lng === 'zh' ? '模型调用失败：' + chinese : 'The model call failed: ' + english
    expect(explainError('The model call failed: ' + detail, t)).toBe(expected)
    expect(explainError(expected, t)).toBe(expected)
  })

  it.each([
    [
      "Agent Provider 'codex' exhausted its quota: usage limit exceeded. Wait for the limit to reset or choose another model.",
      'Agent Provider“codex”额度已用完：usage limit exceeded。请等待额度重置，或选择其他模型。',
      "Agent Provider 'codex' exhausted its quota: usage limit exceeded. Wait for the limit to reset or choose another model.",
    ],
    [
      "Agent Provider 'antigravity' rejected its local login: Invalid API key. Sign in to Antigravity again on this computer, then retry.",
      'Agent Provider“antigravity”本地登录失败：Invalid API key。请在这台电脑上重新登录 Antigravity 后重试。',
      "Agent Provider 'antigravity' rejected its local login: Invalid API key. Sign in to Antigravity again on this computer, then retry.",
    ],
    [
      "Agent Provider 'codex' timed out: Retry 1.5 failed!. Retry the request or raise SKIPLEC_DAEMON_RUN_TIMEOUT_SEC.",
      'Agent Provider“codex”响应超时：Retry 1.5 failed。请重试请求，或调高 SKIPLEC_DAEMON_RUN_TIMEOUT_SEC。',
      "Agent Provider 'codex' timed out: Retry 1.5 failed. Retry the request or raise SKIPLEC_DAEMON_RUN_TIMEOUT_SEC.",
    ],
    [
      "Agent Provider 'antigravity' had actions denied: Antigravity denied tool actions (fs/read_text_file; terminal/create). Skiplec runs agents without tools; choose another model or retry.",
      'Agent Provider“antigravity”有操作被拒绝：Antigravity 拒绝了工具操作（fs/read_text_file; terminal/create）。Skiplec 运行时不允许 Agent 使用工具，请选择其他模型或重试。',
      "Agent Provider 'antigravity' had actions denied: Antigravity denied tool actions (fs/read_text_file; terminal/create). Skiplec runs agents without tools; choose another model or retry.",
    ],
    [
      "Agent Provider 'custom' had actions denied: Custom ACP denied tool actions (fs/read_text_file) and produced no answer. Skiplec runs agents without tools; choose another model or retry.",
      'Agent Provider“custom”有操作被拒绝：Custom ACP 拒绝了工具操作（fs/read_text_file），且未给出回答。Skiplec 运行时不允许 Agent 使用工具，请选择其他模型或重试。',
      "Agent Provider 'custom' had actions denied: Custom ACP denied tool actions (fs/read_text_file) and produced no answer. Skiplec runs agents without tools; choose another model or retry.",
    ],
  ])('uses one sentence ending and one recovery step for %s', (message, chinese, english) => {
    const expected = lng === 'zh' ? chinese : english
    expect(explainError(message, t)).toBe(expected)
    expect(explainError(message, t, 'Try again in a moment.')).toBe(expected)
    expect(explainError(expected, t)).toBe(expected)
  })

  it('keeps the reason separate from recovery and respects instructions already in the message', () => {
    expect(formatProviderError('The model call failed: Upstream request timed out.', t)).toBe(
      lng === 'zh' ? '模型调用失败：上游请求超时' : 'The model call failed: Upstream request timed out',
    )
    const platform = 'The platform model service is not configured yet. Please contact the administrator.'
    expect(explainError('Proxy error: 503 ' + platform.slice(0, -1) + ' (call_id=a)', t)).toBe(
      lng === 'zh' ? '平台模型服务尚未配置，请联系管理员' : platform,
    )
    expect(explainError('Could not read the note; try again later.', t)).toBe(
      lng === 'zh' ? '无法读取笔记，请稍后重试' : 'Could not read the note; try again later',
    )
    expect(explainError('Could not list the notes of demo; try again later', t)).toBe(
      lng === 'zh' ? '无法列出任务 demo 的笔记，请稍后重试' : 'Could not list the notes of demo; try again later',
    )
    expect(explainError('Text is longer than 123 characters.', t)).toBe(
      lng === 'zh' ? '这段文字超过 123 个字符' : 'Text is longer than 123 characters',
    )
  })

  it.each([
    [
      'Model demo failed: The model call failed: Load failed',
      '模型“demo”测试失败：模型调用失败：网络加载失败。请检查网络连接后重试。',
      'Model demo failed: The model call failed: Load failed. Check your network connection, then try again.',
    ],
    [
      'Model demo failed: Task not found',
      '模型“demo”测试失败：未找到任务。请刷新页面查看最新内容。',
      'Model demo failed: Task not found. Refresh the page to see the latest content.',
    ],
    [
      'Model demo failed: report.pdf: broken',
      '模型“demo”测试失败：report.pdf: broken',
      'Model demo failed: report.pdf: broken',
    ],
  ])('recursively translates the model failure detail for %s', (message, chinese, english) => {
    const expected = lng === 'zh' ? chinese : english
    expect(explainError(message, t)).toBe(expected)
    expect(explainError(expected, t)).toBe(expected)
  })

  it.each([
    [
      'Your notes could not be read right now. Nothing was changed or charged; try again.',
      '暂时无法读取笔记。未做任何更改，也未扣费。请稍后重试。',
      'Your notes could not be read right now. Nothing was changed or charged; try again.',
    ],
    [
      'MinerU 未配置',
      '尚未配置 MinerU。自部署版请在设置 → 模型中填写 MinerU token。托管版请联系管理员。',
      'MinerU is not configured. If you self-host, enter your MinerU token in Settings → Models. On the hosted edition, contact the administrator.',
    ],
    [
      'Task is not in a cancellable state. Current status: TaskStatus.COMPLETED',
      '当前无法取消任务，任务状态为已完成。请刷新页面查看最新内容。',
      'Task is not in a cancellable state. Current status: completed. Refresh the page to see the latest content.',
    ],
    [
      "Agent Provider 'codex' is unavailable: Skiplec daemon protocol version mismatch: backend speaks protocol 1, daemon reported 2. Update and restart the daemon and backend together.",
      'Agent Provider“codex”不可用：Skiplec daemon 协议版本不匹配，后端为 1，daemon 为 2，请同时更新并重启两者',
      "Agent Provider 'codex' is unavailable: Skiplec daemon protocol version mismatch: backend speaks protocol 1, daemon reported 2. Update and restart the daemon and backend together.",
    ],
    [
      "Agent Provider 'codex' is unavailable: The Skiplec daemon is not running at http://localhost:17890 (ConnectError: refused). Start it on the host with 'npm run -s skiplec -- daemon start'.",
      'Agent Provider“codex”不可用：Skiplec daemon 未在 http://localhost:17890 运行（ConnectError: refused）。请在宿主机运行 npm run -s skiplec -- daemon start 启动它。',
      "Agent Provider 'codex' is unavailable: The Skiplec daemon is not running at http://localhost:17890 (ConnectError: refused). Start it on the host with 'npm run -s skiplec -- daemon start'.",
    ],
    [
      "Agent Provider 'codex' is unavailable: Skiplec daemon returned a non-JSON response for GET /v1/providers.",
      'Agent Provider“codex”不可用：Skiplec daemon 对 GET /v1/providers 的响应不是 JSON，请检查服务版本',
      "Agent Provider 'codex' is unavailable: Skiplec daemon returned a non-JSON response for GET /v1/providers. Check the daemon version.",
    ],
    [
      "Agent Provider 'codex' is unavailable: Skiplec daemon returned an invalid provider catalog: provider_catalog[0].models must be an array",
      'Agent Provider“codex”不可用：Skiplec daemon 返回的 Provider 目录无效：provider_catalog[0].models 必须是数组。请检查宿主机上的 Provider 配置。',
      "Agent Provider 'codex' is unavailable: Skiplec daemon returned an invalid provider catalog: provider_catalog[0].models must be an array. Check the Provider configuration on the host.",
    ],
    [
      "Agent Provider 'codex' is unavailable: unknown: detail. (call_id=xyz).",
      'Agent Provider“codex”不可用：unknown: detail. (call_id=xyz).请稍后重试。',
      "Agent Provider 'codex' is unavailable: unknown: detail. (call_id=xyz). Try again in a moment.",
    ],
    [
      "Regeneration failed at 'outline': Agent Provider 'codex' task failed: Upstream request failed",
      '重新生成在“outline”步骤失败：Agent Provider“codex”任务失败：上游请求失败。请重试或选择其他模型。',
      "Regeneration failed at 'outline': Agent Provider 'codex' task failed: Upstream request failed. Try again, or choose another model.",
    ],
    [
      "Agent Provider 'codex' timed out: Run timed out in the Skiplec daemon. Retry the request or raise SKIPLEC_DAEMON_RUN_TIMEOUT_SEC.",
      'Agent Provider“codex”响应超时：在 Skiplec daemon 中运行超时。请重试请求，或调高 SKIPLEC_DAEMON_RUN_TIMEOUT_SEC。',
      "Agent Provider 'codex' timed out: Run timed out in the Skiplec daemon. Retry the request or raise SKIPLEC_DAEMON_RUN_TIMEOUT_SEC.",
    ],
  ])('localizes the full failure and keeps one recovery step for %s', (message, chinese, english) => {
    const expected = lng === 'zh' ? chinese : english
    expect(explainError(message, t)).toBe(expected)
    expect(explainError(expected, t)).toBe(expected)
  })

  it.each([
    [
      "Skiplec daemon is not configured: the credential file is missing or empty at /run/skiplec-daemon/daemon-credential. Start the daemon on the host with 'npm run -s skiplec -- daemon start' so ~/.skiplec/credential is mounted.",
      'Skiplec daemon 未配置，/run/skiplec-daemon/daemon-credential 处的凭据文件缺失或为空。请在宿主机运行 npm run -s skiplec -- daemon start 启动 daemon，以挂载 ~/.skiplec/credential。',
    ],
    [
      "Skiplec daemon rejected the credential from /run/skiplec-daemon/daemon-credential. Restart the daemon on the host with 'npm run -s skiplec -- daemon start' to refresh it.",
      'Skiplec daemon 拒绝了来自 /run/skiplec-daemon/daemon-credential 的凭据。请在宿主机运行 npm run -s skiplec -- daemon start 重启 daemon 以刷新凭据。',
    ],
    [
      'Skiplec daemon rejected the Host header for http://localhost:17890. Use 127.0.0.1, localhost or host.docker.internal in SKIPLEC_DAEMON_URL.',
      'Skiplec daemon 拒绝了 http://localhost:17890 的 Host 请求头。请在 SKIPLEC_DAEMON_URL 中使用 127.0.0.1、localhost 或 host.docker.internal。',
    ],
    ['Skiplec daemon is at its concurrency limit; retry the task later (busy).', 'Skiplec daemon 已达到并发上限（busy），请稍后重试该任务。'],
    [
      '幻灯片/帧已重新生成，请使用重新生成恢复 (slides/frames were regenerated; use regeneration to restore)',
      '幻灯片或视频帧已重新生成，请使用“重新生成”恢复。',
      'The slides or frames were regenerated. Use Regenerate to restore them.',
    ],
    ['Unsupported audio format: audio/mp4. Supported formats: .mp3, .wav', '不支持音频格式 audio/mp4，请选择以下格式：.mp3, .wav'],
    [
      'Regeneration exceeded the 600s run budget while waiting for Slide parsing',
      '重新生成在“等待幻灯片解析”阶段超过了 600 秒的时限。请稍后重试。',
      'Regeneration exceeded the 600s run budget while waiting for Slide parsing. Try again in a moment.',
    ],
    [
      'ffmpeg conversion failed (exit 1): The video has no audio track, so there is nothing to transcribe',
      '视频没有音轨，无法转写。请上传带音轨的视频或提供字幕。',
      'The video has no audio track, so there is nothing to transcribe. Upload a video with an audio track or provide subtitles.',
    ],
    [
      'MinerU request failed: The model call failed: report.pdf: broken.',
      'MinerU 请求失败：模型调用失败：report.pdf: broken.请稍后重试。',
      'MinerU request failed: The model call failed: report.pdf: broken. Try again in a moment.',
    ],
    [
      'Image processing failed for 1/1 images: figure.png: proxy: closed.',
      '共 1 张图片，1 张处理失败：figure.png: proxy: closed.请重试或选择其他模型。',
      'Image processing failed for 1/1 images: figure.png: proxy: closed. Try again, or choose another model.',
    ],
    [
      '余额不足，当前余额 -5 tokens',
      '余额不足，当前余额为 -5 个 Token。请充值后重试。',
      'Insufficient balance. Current balance: -5 tokens. Top up, then try again.',
    ],
  ])('preserves the supplied instructions and diagnostics for %s', (message, chinese, english = message) => {
    const expected = lng === 'zh' ? chinese : english
    expect(explainError(message, t)).toBe(expected)
    expect(explainError(expected, t)).toBe(expected)
  })

  it('keeps unknown text and nested i18next syntax intact', () => {
    for (const text of [
      'Proxy error: 502 report.pdf: broken. (call_id=a)',
      'report.pdf: $t(Note not found) {{nsSeparator}} {{keySeparator}} {{',
      '  超时：请稍后重试。  ',
      '  vendor: rejected. rejected. (call_id=ab)\n  ',
      'Error: api.example.com: failed.',
    ]) {
      expect(explainError(text, t)).toBe(text)
      expect(explainError('The model call failed: ' + text, t)).toBe(
        (lng === 'zh' ? '模型调用失败：' : 'The model call failed: ') + text,
      )
    }
  })

  it.each([
    [
      [{ type: 'string_too_long', ctx: { max_length: 50 }, input: 'private' }],
      'Text is longer than 50 characters',
      '这段文字超过 50 个字符',
    ],
    [
      [{ msg: 'Value error, Invalid task ID' }, { msg: 'Field required', input: 'private' }],
      'Invalid task ID; Field required. Fill in the missing field.',
      '任务 ID 无效；请填写必填项',
    ],
    [[{ input: 'private' }], 'The request has invalid content', '请求内容无效'],
  ])('localizes 422 validation details for %j', async (detail, english, chinese) => {
    const error = await toApiError(new Response(JSON.stringify({ detail }), { status: 422 }))
    expect(explainError(error, t)).toBe(lng === 'zh' ? chinese : english)
  })

  it('accepts empty values and other thrown types', () => {
    for (const value of [null, undefined, '', new Error('')]) expect(explainError(value, t)).toBe('')
    expect(explainError({ message: 'Load failed' }, t)).toBe(explainError('Load failed', t))
    expect(explainError(42, t)).toBe('42')
    expect(explainError(false, t)).toBe('false')
  })

  it.each(['Could not load chat history', 'Could not load chat history.', 'Could not load chat history。'])(
    'shows the history action once for %s',
    (detail) => {
      expect(explainFailure('Could not load chat history.', new Error(detail), t)).toBe(
        lng === 'zh' ? '无法加载对话记录。请稍后重试。' : 'Could not load chat history. Try again in a moment.',
      )
    },
  )

  it('compares the translated reason with the action and keeps its own step', () => {
    expect(explainFailure('Database is resuming', 'Database is resuming', t)).toBe(
      lng === 'zh' ? '数据库正在恢复。请稍后重试。' : 'Database is resuming. Try again in a moment.',
    )
    expect(explainFailure('Could not load chat history.', lng === 'zh' ? '无法加载对话记录！' : 'Could not load chat history!', t)).toBe(
      lng === 'zh' ? '无法加载对话记录。请稍后重试。' : 'Could not load chat history. Try again in a moment.',
    )
    expect(explainFailure('Not authenticated', 'Not authenticated.', t)).toBe(
      lng === 'zh' ? '尚未登录。请重新登录。' : 'Not authenticated. Sign in again.',
    )
    const action = 'Could not load chat history.'
    const detail = 'Could not load chat history. pool: closed (call_id=abc)'
    expect(explainFailure(action, detail, t)).toBe((lng === 'zh' ? '无法加载对话记录。' : action + ' ') + detail)
  })

  it.each([
    ['Task timed out', '服务超时停止。请稍后重试。', 'Service timed out. Try again in a moment.'],
    ['Text is longer than 3 characters', '这段文字超过 3 个字符。请稍后重试。', 'Text is longer than 3 characters. Try again in a moment.'],
    ['pool: closed!', 'pool: closed!请稍后重试。', 'pool: closed! Try again in a moment.'],
    ['Not authenticated', '尚未登录。请重新登录。', 'Not authenticated. Sign in again.'],
    ['Enrichment model error: Not authenticated', '丰富笔记时模型出错：尚未登录。请重新登录。', 'Enrichment model error: Not authenticated. Sign in again.'],
    ['Database is resuming', '数据库正在恢复。请稍后重试。', 'Database is resuming. Try again in a moment.'],
  ])('uses the fallback step only when needed for %s', (detail, chinese, english) => {
    const expected = lng === 'zh' ? chinese : english
    expect(explainError(new Error(detail), t, 'Try again in a moment.')).toBe(expected)
    expect(explainError(expected, t, 'Try again in a moment.')).toBe(expected)
  })

  it('preserves inline recovery in known messages and keeps unknown sentences intact', () => {
    const conflict = 'The note was edited while it was being enriched; it was left as edited. Run enrichment again.'
    expect(explainError(conflict, t, 'Try again in a moment.')).toBe(
      lng === 'zh' ? '丰富笔记时检测到新编辑，已保留你的修改，请重新丰富笔记' : conflict,
    )
    const unknown = 'Unknown error 77. Source: main.wav.'
    expect(explainError(unknown, t, 'Try again in a moment.')).toBe(
      unknown + (lng === 'zh' ? '请稍后重试。' : ' Try again in a moment.'),
    )
  })

  it('names the failed action before the reason', () => {
    const action = 'Failed to create share link.'
    expect(explainFailure(action, new Error('Failed to fetch'), t)).toBe(
      lng === 'zh'
        ? '创建分享链接失败。网络请求失败。请检查网络连接后重试。'
        : 'Failed to create share link. Failed to fetch. Check your network connection, then try again.',
    )
    expect(explainFailure(action, null, t)).toBe(
      lng === 'zh' ? '创建分享链接失败。请稍后重试。' : 'Failed to create share link. Try again in a moment.',
    )
    expect(explainFailure(action, new Error('pool: closed'), t)).toMatch(/pool: closed$/)
  })
})

describe('transcription endpoint error copy', () => {
  it.each([
    ['Transcription is not set up. Choose a connection and model in Settings → Models → Transcription.', 'Transcription is not set up. Choose a connection and model in Settings → Models → Transcription.', '录音转写尚未设置。请在 设置 → 模型 → 录音转写 中选择连接和模型。'],
    ['Lab took too long to answer. Try again, or use shorter chunks in the transcription settings.', 'Lab took too long to answer. Try again, or use shorter chunks in the transcription settings.', 'Lab 响应超时。请重试，或在转写设置里缩短每段时长。'],
    ['Lab rejected the API key (HTTP 401). Update the key in Settings → Models, then try again.', 'Lab rejected the API key (HTTP 401). Update the key in Settings → Models, then try again.', 'Lab 拒绝了这个 API Key（HTTP 401）。请在 设置 → 模型 里更新 Key，再重试。'],
    ['Lab has no remaining credit. Top up there, then try again.', 'Lab has no remaining credit. Top up there, then try again.', 'Lab 的额度已用完。请先到该服务充值，再重试。'],
    ['Lab is limiting requests (HTTP 429). Wait a while, then try again.', 'Lab is limiting requests (HTTP 429). Wait a while, then try again.', 'Lab 请求过于频繁（HTTP 429）。请稍等片刻，再重试。'],
    ['Lab has no transcription service or model at this address (HTTP 404). Check the connection and model in the transcription settings.', 'Lab has no transcription service or model at this address (HTTP 404). Check the connection and model in the transcription settings.', 'Lab 在这个地址没有提供转写服务或该模型（HTTP 404）。请检查转写设置里的连接和模型。'],
    ['Could not reach Lab. Check that the service is running and that its address is reachable from Skiplec, then try again.', 'Could not reach Lab. Check that the service is running and that its address is reachable from Skiplec, then try again.', '无法连接 Lab。请确认该服务正在运行，并且能从 Skiplec 访问它的地址，再重试。'],
    ['Lab could not transcribe the audio (HTTP 503). Check the connection and model in the transcription settings, then try again.', 'Lab could not transcribe the audio (HTTP 503). Check the connection and model in the transcription settings, then try again.', 'Lab 无法转写这段音频（HTTP 503）。请检查转写设置里的连接和模型，再重试。'],
    ['Lab returned an unusable transcript: expected an object', 'Lab returned an unusable transcript: expected an object. Check whether the model supports speech-to-text, or try another model.', 'Lab 返回的转写片段不是对象。请检查模型是否支持语音转写，或换一个模型重试。'],
    ['Lab returned an unusable transcript: expected string text', 'Lab returned an unusable transcript: expected string text. Check whether the model supports speech-to-text, or try another model.', 'Lab 返回的转写片段里，文字不是字符串。请检查模型是否支持语音转写，或换一个模型重试。'],
    ['Lab returned an unusable transcript: missing or non-numeric timestamp', 'Lab returned an unusable transcript: missing or non-numeric timestamp. Check whether the model supports speech-to-text, or try another model.', 'Lab 返回的转写片段缺少有效的时间戳。请检查模型是否支持语音转写，或换一个模型重试。'],
    ['Lab returned an unusable transcript: invalid numeric timestamp', 'Lab returned an unusable transcript: invalid numeric timestamp. Check whether the model supports speech-to-text, or try another model.', 'Lab 返回的转写片段时间戳无效。请检查模型是否支持语音转写，或换一个模型重试。'],
    ['Lab returned an unusable transcript: no transcription result', 'Lab returned an unusable transcript: no transcription result. Check whether the model supports speech-to-text, or try another model.', 'Lab 没有返回转写结果。请检查连接和模型后重试。'],
    ['Lab returned an unusable transcript: non-string transcription text', 'Lab returned an unusable transcript: non-string transcription text. Check whether the model supports speech-to-text, or try another model.', 'Lab 返回的转写文字不是文本。请检查连接和模型后重试。'],
    ['Lab returned an unusable transcript: expected a list of segment objects', 'Lab returned an unusable transcript: expected a list of segment objects. Check whether the model supports speech-to-text, or try another model.', 'Lab 返回的转写片段列表格式无效。请检查模型是否支持语音转写，或换一个模型重试。'],
    ['Lab returned an unusable transcript: timestamp outside the supported range', 'Lab returned an unusable transcript: timestamp outside the supported range. Check whether the model supports speech-to-text, or try another model.', 'Lab 返回的转写片段时间戳超出支持范围。请检查模型是否支持语音转写，或换一个模型重试。'],
    ['Lab returned an unusable transcript: no segment text', 'Lab returned an unusable transcript: no segment text. Check whether the model supports speech-to-text, or try another model.', 'Lab 返回的转写片段没有文字。请检查模型是否支持语音转写，或换一个模型重试。'],
    ['Lab returned an unusable transcript: unexpected detail', 'Lab returned an unusable transcript: unexpected detail. Check whether the model supports speech-to-text, or try another model.', 'Lab 返回了无法使用的转写：unexpected detail。请检查模型是否支持语音转写，或换一个模型重试。'],
    ['Lab answered but heard no speech in the test audio. Try another model.', 'Lab answered but heard no speech in the test audio. Try another model.', 'Lab 正常响应了，但测试音频里没有识别到语音。请换一个模型重试。'],
    ['Connection successful', 'Connection successful', '连接成功'],
    ['endpoint_id is required', 'endpoint_id is required. Choose a transcription connection.', '请选择转写连接。'],
    ['model is required', 'model is required. Choose a transcription model.', '请填写转写模型。'],
    ['model must be at most 256 characters', 'model must be at most 256 characters. Shorten the model name.', '转写模型最多 256 个字符，请缩短后重试。'],
    ['language must be a lowercase language code like en or zh-CN', 'language must be a lowercase language code like en or zh-CN. Enter a code such as en or zh.', '语言代码须为小写，例如 en 或 zh-CN。请填写这类代码，或留空自动识别。'],
    ['chunk_seconds must be an integer', 'chunk_seconds must be an integer. Enter a whole number of seconds.', '每段时长须为整数秒，请重新填写。'],
    ['chunk_seconds must be between 10 and 1800', 'chunk_seconds must be between 10 and 1800. Choose a length in that range.', '每段时长须在 10 到 1800 秒之间，请重新填写。'],
    ['parallel must be an integer', 'parallel must be an integer. Enter a whole number of chunks.', '并行数须为整数，请重新填写。'],
    ['parallel must be between 1 and 8', 'parallel must be between 1 and 8. Choose a count in that range.', '并行数须在 1 到 8 之间，请重新填写。'],
    ['timestamps must be segment or text', 'timestamps must be segment or text.', '时间戳模式须为 segment 或 text。'],
    ['Failed to split audio file for transcription', 'Failed to split audio file for transcription. Check the audio file and try again.', '转写时切分音频失败，请检查音频文件后重试'],
    ['Audio splitting did not produce any chunks', 'Audio splitting did not produce any chunks. Check the recording and try again.', '音频切分结果为空，请检查录音后重试'],
    ['Could not measure audio chunk chunk_00001.mp3', 'Could not measure audio chunk chunk_00001.mp3', '无法测量音频片段 chunk_00001.mp3 的时长'],
    ['Invalid timestamps for audio chunk 2', 'Invalid timestamps for audio chunk 2', '音频片段 2 的时间戳无效'],
    ['Mistral STT voxtral-mini-latest failed: timeout. Run stopped before retry', 'Mistral STT voxtral-mini-latest failed: timeout. Run stopped before retry', 'Mistral 语音转写模型 voxtral-mini-latest 失败，重试前任务已停止：timeout'],
  ])('translates %s in English and Chinese', (message, english, chinese) => {
    expect(formatProviderError(message, translator(en))).toBe(english)
    expect(formatProviderError(message, translator(zh))).toBe(chinese)
  })
})

describe('external Agent Provider failures', () => {
  const daemonOffline =
    "The Skiplec daemon is not running at http://host.docker.internal:8788 (ConnectError: [Errno 111] Connection refused). Start it on the host with 'npm run -s skiplec -- daemon start'."
  const quotaExhausted = "Agent Provider 'Claude Code' exhausted its quota: usage limit reached."

  it.each([
    ["Agent Provider 'Codex' task failed", 'Agent Provider“Codex”任务失败'],
    ['Foo ACP probe failed', 'Foo 的 ACP 探测失败'],
    ['Foo ACP process error', 'Foo 的 ACP 进程出错'],
    ['Codex app-server error', 'Codex app-server 出错'],
    ['Foo sandbox failed', 'Foo 的沙箱启动失败'],
  ])('keeps %s around a transcription error and translates both', (wrapper, translated) => {
    const message = `${wrapper}: Lab has no remaining credit. Top up there, then try again.`
    expect(formatProviderError(message, translator(zh))).toBe(
      `${translated}：Lab 的额度已用完。请先到该服务充值，再重试。`,
    )
  })

  it('keeps an Agent-like detail inside an unusable transcript error', () => {
    const message = 'Lab returned an unusable transcript: Codex returned an empty reply.'
    expect(formatProviderError(message, translator(zh))).toBe(
      'Lab 返回了无法使用的转写：Codex returned an empty reply。请检查模型是否支持语音转写，或换一个模型重试。',
    )
  })

  it('explains an unresolvable host gateway without asking to start the daemon', () => {
    const reason =
      'Skiplec container cannot resolve host.docker.internal. Set SKIPLEC_HOST_GATEWAY in deploy/.env to the host address and run the start command again.'
    const plain = `The ${reason}`
    const providerForm = `Agent Provider 'codex' is unavailable: the ${reason}`
    expect(explainError(plain, translator(en))).toBe(plain)
    expect(explainError(plain, translator(zh))).toBe(
      'Skiplec 容器解析不到 host.docker.internal。请在 deploy/.env 里把 SKIPLEC_HOST_GATEWAY 设为宿主机地址，再重新执行启动命令。',
    )
    expect(explainError(providerForm, translator(en))).toBe(`Agent Provider 'codex' is unavailable: The ${reason}`)
    expect(explainError(providerForm, translator(zh))).toBe(
      'Agent Provider“codex”不可用：Skiplec 容器解析不到 host.docker.internal。请在 deploy/.env 里把 SKIPLEC_HOST_GATEWAY 设为宿主机地址，再重新执行启动命令。',
    )
  })

  it.each([
    [
      'provider_unavailable daemon offline',
      "The Skiplec daemon is not running at http://host.docker.internal:17890 (ConnectError: refused). Start it on the host with 'npm run -s skiplec -- daemon start'.",
      "The Skiplec daemon is not running at http://host.docker.internal:17890 (ConnectError: refused). Start it on the host with 'npm run -s skiplec -- daemon start'.",
      'Skiplec daemon 未在 http://host.docker.internal:17890 运行（ConnectError: refused）。请在宿主机运行 npm run -s skiplec -- daemon start 启动它。',
    ],
    [
      'provider_unavailable unresolved host',
      'The Skiplec container cannot resolve host.docker.internal. Set SKIPLEC_HOST_GATEWAY in deploy/.env to the host address and run the start command again.',
      'The Skiplec container cannot resolve host.docker.internal. Set SKIPLEC_HOST_GATEWAY in deploy/.env to the host address and run the start command again.',
      'Skiplec 容器解析不到 host.docker.internal。请在 deploy/.env 里把 SKIPLEC_HOST_GATEWAY 设为宿主机地址，再重新执行启动命令。',
    ],
    [
      'provider_unavailable lost connection',
      "Agent Provider 'codex' lost its connection to the Skiplec daemon mid-run (ReadError: peer closed connection). The daemon may have stopped; retry the request once it is running at http://host.docker.internal:17890.",
      "Agent Provider 'codex' lost its connection to the Skiplec daemon mid-run (ReadError: peer closed connection). The daemon may have stopped; retry the request once it is running at http://host.docker.internal:17890.",
      'Agent Provider“codex”在运行途中与 Skiplec daemon 失去连接（ReadError: peer closed connection）。daemon 可能已停止；请等它重新在 http://host.docker.internal:17890 运行后重试请求。',
    ],
    [
      'provider_unavailable status fallback',
      "Agent Provider 'Claude Code' is not available. Check it in Settings → Agent Providers.",
      "Agent Provider 'Claude Code' is not available. Check it in Settings → Agent Providers.",
      'Agent Provider“Claude Code”当前不可用。请在设置 → Agent Provider 中检查配置。',
    ],
    [
      'provider_unavailable bare',
      "Agent Provider 'Claude Code' is unavailable.",
      "Agent Provider 'Claude Code' is unavailable. Check it in Settings → Agent Providers.",
      'Agent Provider“Claude Code”不可用。请在设置 → Agent Provider 中检查配置。',
    ],
    [
      'timeout catalog',
      'Timed out waiting for the Skiplec daemon at http://host.docker.internal:17890. Retry the request or raise SKIPLEC_DAEMON_RUN_TIMEOUT_SEC.',
      'Timed out waiting for the Skiplec daemon at http://host.docker.internal:17890. Retry the request or raise SKIPLEC_DAEMON_RUN_TIMEOUT_SEC.',
      '等待 http://host.docker.internal:17890 上的 Skiplec daemon 响应超时。请重试请求，或调高 SKIPLEC_DAEMON_RUN_TIMEOUT_SEC。',
    ],
    [
      'timeout provider catalog',
      "Agent Provider 'codex' timed out waiting for the Skiplec daemon at http://host.docker.internal:17890. Retry the request or raise SKIPLEC_DAEMON_RUN_TIMEOUT_SEC.",
      "Agent Provider 'codex' timed out waiting for the Skiplec daemon at http://host.docker.internal:17890. Retry the request or raise SKIPLEC_DAEMON_RUN_TIMEOUT_SEC.",
      'Agent Provider“codex”等待 http://host.docker.internal:17890 上的 Skiplec daemon 响应超时。请重试请求，或调高 SKIPLEC_DAEMON_RUN_TIMEOUT_SEC。',
    ],
    [
      'timeout run',
      "Agent Provider 'codex' timed out: Run timed out in the Skiplec daemon. Retry the request or raise SKIPLEC_DAEMON_RUN_TIMEOUT_SEC.",
      "Agent Provider 'codex' timed out: Run timed out in the Skiplec daemon. Retry the request or raise SKIPLEC_DAEMON_RUN_TIMEOUT_SEC.",
      'Agent Provider“codex”响应超时：在 Skiplec daemon 中运行超时。请重试请求，或调高 SKIPLEC_DAEMON_RUN_TIMEOUT_SEC。',
    ],
    [
      'timeout run time limit',
      "Agent Provider 'codex' reached this run's time limit. Regenerate fewer steps at a time, then retry.",
      "Agent Provider 'codex' reached this run's time limit. Regenerate fewer steps at a time, then retry.",
      'Agent Provider“codex”用完了本次运行的时间。请每次少选几个步骤，再重试。',
    ],
    [
      'unauthorized missing credential',
      "Skiplec daemon is not configured: the credential file is missing or empty at /run/skiplec-daemon/daemon-credential. Start the daemon on the host with 'npm run -s skiplec -- daemon start' so ~/.skiplec/credential is mounted.",
      "Skiplec daemon is not configured: the credential file is missing or empty at /run/skiplec-daemon/daemon-credential. Start the daemon on the host with 'npm run -s skiplec -- daemon start' so ~/.skiplec/credential is mounted.",
      'Skiplec daemon 未配置，/run/skiplec-daemon/daemon-credential 处的凭据文件缺失或为空。请在宿主机运行 npm run -s skiplec -- daemon start 启动 daemon，以挂载 ~/.skiplec/credential。',
    ],
    [
      'unauthorized rejected credential',
      "Skiplec daemon rejected the credential from /run/skiplec-daemon/daemon-credential. Restart the daemon on the host with 'npm run -s skiplec -- daemon start' to refresh it.",
      "Skiplec daemon rejected the credential from /run/skiplec-daemon/daemon-credential. Restart the daemon on the host with 'npm run -s skiplec -- daemon start' to refresh it.",
      'Skiplec daemon 拒绝了来自 /run/skiplec-daemon/daemon-credential 的凭据。请在宿主机运行 npm run -s skiplec -- daemon start 重启 daemon 以刷新凭据。',
    ],
    [
      'protocol_version_mismatch',
      'Skiplec daemon protocol version mismatch: backend speaks protocol 2, daemon reported 1. Update and restart the daemon and backend together.',
      'Skiplec daemon protocol version mismatch: backend speaks protocol 2, daemon reported 1. Update and restart the daemon and backend together.',
      'Skiplec daemon 协议版本不匹配，后端为 2，daemon 为 1，请同时更新并重启两者',
    ],
    [
      'provider_catalog_missing',
      'Skiplec daemon did not report its provider catalog; the daemon is older than this backend. Update the daemon on the host and restart it.',
      'Skiplec daemon did not report its provider catalog; the daemon is older than this backend. Update the daemon on the host and restart it.',
      'Skiplec daemon 未返回 Provider 目录，说明宿主机上的 daemon 版本低于当前后端。请在宿主机更新 daemon 并重启。',
    ],
    [
      'invalid_catalog unknown validation',
      'Skiplec daemon returned an invalid provider catalog: provider_catalog[0].foo must be a bar',
      'Skiplec daemon returned an invalid provider catalog: provider_catalog[0].foo must be a bar. Check the Provider configuration on the host.',
      'Skiplec daemon 返回的 Provider 目录无效：provider_catalog[0].foo must be a bar。请检查宿主机上的 Provider 配置。',
    ],
    [
      'invalid_catalog known validation',
      'Skiplec daemon returned an invalid provider catalog: provider_catalog[0].models[0].id must be a non-empty string',
      'Skiplec daemon returned an invalid provider catalog: provider_catalog[0].models[0].id must be a non-empty string. Check the Provider configuration on the host.',
      'Skiplec daemon 返回的 Provider 目录无效：provider_catalog[0].models[0].id 必须是非空文本。请检查宿主机上的 Provider 配置。',
    ],
    [
      'not_reported',
      "Skiplec daemon does not report Agent Provider 'claude'.",
      "Skiplec daemon does not report Agent Provider 'claude'. Check the Provider configuration on the host.",
      'Skiplec daemon 未列出 Agent Provider“claude”。请检查宿主机上的 Provider 配置。',
    ],
    [
      'not_reported wrapped',
      "Agent Provider 'claude' is unavailable: Skiplec daemon does not report Agent Provider 'claude'.",
      "Agent Provider 'claude' is unavailable: Skiplec daemon does not report Agent Provider 'claude'. Check the Provider configuration on the host.",
      'Agent Provider“claude”不可用，Skiplec daemon 未列出“claude”，请检查宿主机配置',
    ],
    [
      'not_installed claude',
      'Claude Code executable was not found at /usr/local/bin/claude. Install Claude Code or set SKIPLEC_CLAUDE_BIN, then retry.',
      'Claude Code executable was not found at /usr/local/bin/claude. Install Claude Code or set SKIPLEC_CLAUDE_BIN, then retry.',
      '在 /usr/local/bin/claude 找不到 Claude Code 可执行文件。请安装 Claude Code 或设置 SKIPLEC_CLAUDE_BIN 后重试。',
    ],
    [
      'not_installed codex',
      'Codex executable was not found at /usr/local/bin/codex. Install Codex or set SKIPLEC_CODEX_BIN, then retry.',
      'Codex executable was not found at /usr/local/bin/codex. Install Codex or set SKIPLEC_CODEX_BIN, then retry.',
      '在 /usr/local/bin/codex 找不到 Codex 可执行文件。请安装 Codex 或设置 SKIPLEC_CODEX_BIN 后重试。',
    ],
    [
      'not_installed antigravity',
      'Antigravity executable was not found at /usr/local/bin/agy. Install Antigravity or set SKIPLEC_AGY_BIN, then retry.',
      'Antigravity executable was not found at /usr/local/bin/agy. Install Antigravity or set SKIPLEC_AGY_BIN, then retry.',
      '在 /usr/local/bin/agy 找不到 Antigravity 可执行文件。请安装 Antigravity 或设置 SKIPLEC_AGY_BIN 后重试。',
    ],
    [
      'not_installed custom ACP',
      'My ACP executable was not found. Install it or check the providers.json entry for my-acp, then retry.',
      'My ACP executable was not found. Install it or check the providers.json entry for my-acp, then retry.',
      '找不到 My ACP 的可执行文件。请安装它，或检查 providers.json 中 my-acp 的配置后重试。',
    ],
    [
      'not_signed_in claude',
      'Claude Code is not signed in on this computer. Run `claude` in a terminal, sign in, then retry.',
      'Claude Code is not signed in on this computer. Run `claude` in a terminal, sign in, then retry.',
      '这台电脑上的 Claude Code 尚未登录。请在终端运行 `claude` 登录后重试。',
    ],
    [
      'not_signed_in codex',
      'Codex is not signed in on this computer. Run `codex` in a terminal, sign in, then retry.',
      'Codex is not signed in on this computer. Run `codex` in a terminal, sign in, then retry.',
      '这台电脑上的 Codex 尚未登录。请在终端运行 `codex` 登录后重试。',
    ],
    [
      'not_signed_in antigravity',
      'Antigravity has no sign-in file Skiplec can use. Run `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy` in a terminal, sign in, then retry.',
      'Antigravity has no sign-in file Skiplec can use. Run `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy` in a terminal, sign in, then retry.',
      '找不到 Skiplec 可用的 Antigravity 登录文件。请在终端运行 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy` 登录后重试。',
    ],
    [
      'not_signed_in custom ACP',
      'My ACP is not signed in. Sign in with its own command, list its login file under homeFiles in providers.json, then retry.',
      'My ACP is not signed in. Sign in with its own command, list its login file under homeFiles in providers.json, then retry.',
      'My ACP 尚未登录。请用它自己的命令登录，在 providers.json 的 homeFiles 中列出登录文件后重试。',
    ],
  ])(
    'translates the %s backend reason with its next step in English and Chinese',
    (_label, message, english, chinese) => {
      expect(explainError(message, translator(en))).toBe(english)
      expect(explainError(message, translator(zh))).toBe(chinese)
    },
  )

  it('explains a daemon failure with its reason and next step', () => {
    const error = new ApiError(daemonOffline, 503, 'Service Unavailable', daemonOffline, undefined, 'provider_unavailable')
    expect(agentProviderFailure(error)).toBe(daemonOffline)
    const explanation = explainError(agentProviderFailure(error), translator(zh))
    expect(explanation).toContain('Skiplec daemon 未在 http://host.docker.internal:8788 运行')
    expect(explanation).toContain('请在宿主机运行 npm run -s skiplec -- daemon start 启动它')
  })

  it('explains quota exhaustion with its reason and next step', () => {
    const error = new ApiError(quotaExhausted, 429, 'Too Many Requests', quotaExhausted, undefined, 'provider_quota_exhausted')
    expect(agentProviderFailure(error)).toBe(quotaExhausted)
    const explanation = explainError(agentProviderFailure(error), translator(zh))
    expect(explanation).toContain('Agent Provider“Claude Code”额度已用完')
    expect(explanation).toContain('请等待额度重置，或选择其他模型')
  })

  it('ignores errors without an Agent code or with shared non-Agent gateway codes', () => {
    expect(agentProviderFailure(new ApiError('upstream busy', 503, 'Service Unavailable'))).toBeNull()
    expect(
      agentProviderFailure(new ApiError('token expired', 401, 'Unauthorized', undefined, undefined, 'unauthorized')),
    ).toBeNull()
    expect(
      agentProviderFailure(new ApiError('bad input', 400, 'Bad Request', undefined, undefined, 'invalid_request')),
    ).toBeNull()
    expect(agentProviderFailure(new TypeError('Failed to fetch'))).toBeNull()
  })

  it('keeps Agent errors that share a name with a non-Agent gateway code', () => {
    const auth = new ApiError(
      'Skiplec daemon is not configured',
      503,
      'Service Unavailable',
      undefined,
      undefined,
      'unauthorized',
    )
    expect(agentProviderFailure(auth)).toBe('Skiplec daemon is not configured')
    const request = new ApiError(
      "Agent Provider 'x' task failed: too large",
      502,
      'Bad Gateway',
      undefined,
      undefined,
      'invalid_request',
    )
    expect(agentProviderFailure(request)).toBe("Agent Provider 'x' task failed: too large")
  })
})
