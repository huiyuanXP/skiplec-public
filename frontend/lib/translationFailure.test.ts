import i18next, { type i18n as I18n } from 'i18next'
import { beforeAll, describe, expect, it } from 'vitest'
import en from '../public/locales/en/translation.json'
import zh from '../public/locales/zh/translation.json'
import { ApiError, toApiError } from '../services/api/client'
import {
  EmptyTranslationError,
  failsEveryBlock,
  isRejectedReply,
  localizeTranslationFailure,
  translationFailure,
  type TranslationFailure,
} from './translationFailure'

const RUN_RETRY = 'Retry with "Full-text translation" or "Continue translation" in the title row.'
const BLOCK_RETRY = 'Retry from the failure notice after the passage.'
const RETRANSLATE_RETRY = 'Retry with the retranslate button beside the translation.'
const FIXED_REJECTIONS: Array<[string, string]> = [
  ['Translation model returned empty content', '模型返回了空内容'],
  ['Translation model truncated the reply', '模型的回复被截断'],
  ['Translation model refused to translate', '模型拒绝翻译'],
  ['Translation model answered instead of translating', '模型在回答问题，没有翻译'],
  ['Translation did not keep the formulas intact', '译文没有完整保留公式'],
]
const rejectedReply = (message: string) =>
  new ApiError(message, 502, 'Bad Gateway', { code: 'translation_rejected', message })
const upstreamRejected = (kind: string, message: string) =>
  new ApiError(message, 502, 'Bad Gateway', { code: 'upstream_rejected', kind, message })

let i18nZh: I18n
let i18nEn: I18n

beforeAll(async () => {
  const make = async (lng: 'zh' | 'en') => {
    const instance = i18next.createInstance()
    await instance.init({
      lng,
      fallbackLng: 'en',
      resources: { en: { translation: en }, zh: { translation: zh } },
      interpolation: { escapeValue: false },
    })
    return instance
  }
  i18nZh = await make('zh')
  i18nEn = await make('en')
})

function localize(failure: TranslationFailure, language: 'zh' | 'en'): string {
  const instance = language === 'zh' ? i18nZh : i18nEn
  return localizeTranslationFailure(failure, (key, options) => instance.t(key, options))
}

function withoutAllowedEnglish(text: string): string {
  return text.replace(/Endpoint|Token/g, '')
}

describe('translationFailure', () => {
  it.each([
    [
      'an unavailable Endpoint',
      new ApiError('Unknown endpoint: mine', 404, 'Not Found'),
      RUN_RETRY,
      'This model endpoint is unavailable. Refresh the page and select another endpoint.',
      '该模型 Endpoint 已不可用。请刷新页面并选择其他 Endpoint。',
    ],
    [
      'a browser network failure',
      new TypeError('Failed to fetch'),
      RUN_RETRY,
      `Translation failed after a network failure: Failed to fetch. ${RUN_RETRY}`,
      `网络故障，翻译失败：网络请求失败。 请用标题行的“全文翻译 / 继续翻译”重试。`,
    ],
    [
      'a status 0 ApiError',
      new ApiError('Network error', 0, 'Network Error'),
      BLOCK_RETRY,
      `Translation failed after a network failure: Network error. ${BLOCK_RETRY}`,
      `网络故障，翻译失败：网络错误。 请点该段末尾的“翻译失败，点击重试”。`,
    ],
    [
      'an insufficient balance',
      new ApiError('Insufficient token balance for this request', 402, 'Payment Required'),
      RUN_RETRY,
      `Insufficient token balance: Insufficient token balance for this request. ${RUN_RETRY}`,
      `Token 余额不足：本次请求的余额不足。 请用标题行的“全文翻译 / 继续翻译”重试。`,
    ],
    ...[400, 401, 403, 409, 422, 429].map(
      (status): [string, ApiError, string, string, string] => [
        `a ${status} server rejection`,
        new ApiError('Another operation is in progress for this artifact; retry shortly', status, 'Error'),
        BLOCK_RETRY,
        `The server rejected this translation: Another operation is in progress for this artifact; retry shortly. ${BLOCK_RETRY}`,
        `服务器拒绝了本次翻译：该内容正在执行另一项操作，请稍后重试。 请点该段末尾的“翻译失败，点击重试”。`,
      ],
    ),
    [
      'a plain 404 rejection',
      new ApiError('Missing paper', 404, 'Not Found'),
      BLOCK_RETRY,
      `The server rejected this translation: Missing paper. ${BLOCK_RETRY}`,
      `服务器拒绝了本次翻译：Missing paper。 请点该段末尾的“翻译失败，点击重试”。`,
    ],
    [
      'an unconfigured Endpoint',
      new ApiError('The platform model service is not configured yet. Please contact the administrator.', 503, 'Service Unavailable'),
      RUN_RETRY,
      `Translation failed: the Endpoint is not configured yet. The platform model service is not configured yet. Please contact the administrator. ${RUN_RETRY}`,
      `翻译失败：Endpoint 尚未配置。平台模型服务尚未配置，请联系管理员。 请用标题行的“全文翻译 / 继续翻译”重试。`,
    ],
    [
      'a server failure',
      new ApiError('Model gateway call failed', 502, 'Bad Gateway'),
      RETRANSLATE_RETRY,
      `Translation failed after a server failure (502): Model gateway call failed. The attempt may already be billed. ${RETRANSLATE_RETRY}`,
      `服务器故障（502），翻译失败：模型网关调用失败。 本次调用可能已计费。 请用译文旁的“重新翻译此段”重试。`,
    ],
  ])('classifies %s in Chinese and English', (_name, error, retry, expectedEn, expectedZh) => {
    const failure = translationFailure(error, retry)
    const chinese = localize(failure, 'zh')
    expect(chinese).toBe(expectedZh)
    if (!chinese.includes('Missing paper')) expect(withoutAllowedEnglish(chinese)).not.toMatch(/[A-Za-z]/)
    expect(localize(failure, 'en')).toBe(expectedEn)
  })

  const daemonOffline =
    "The Skiplec daemon is not running at http://host.docker.internal:8788 (ConnectError: [Errno 111] Connection refused). Start it on the host with 'npm run -s skiplec -- daemon start'."
  const quotaExhausted = "Agent Provider 'Claude Code' exhausted its quota: usage limit reached."
  const gatewayFailure = (status: number, code: string, message: string) =>
    toApiError(
      new Response(JSON.stringify({ error: { code, message }, detail: message }), {
        status,
        statusText: 'Error',
        headers: { 'Content-Type': 'application/json' },
      }),
    )

  it.each([
    [
      'daemon offline',
      503,
      'provider_unavailable',
      daemonOffline,
      'Skiplec daemon 未在 http://host.docker.internal:8788 运行',
      '请在宿主机运行 npm run -s skiplec -- daemon start 启动它',
    ],
    [
      'quota exhausted',
      429,
      'provider_quota_exhausted',
      quotaExhausted,
      'Agent Provider“Claude Code”额度已用完',
      '请等待额度重置，或选择其他模型',
    ],
  ])(
    'reports an external Agent %s failure with its reason and next step',
    async (_name, status, code, message, zhReason, zhStep) => {
      const error = await gatewayFailure(status, code, message)
      const failure = translationFailure(error, RUN_RETRY)

      expect(failure).toEqual({ agent: message, retry: RUN_RETRY })
      expect(failsEveryBlock(error)).toBe(true)
      const chinese = localize(failure, 'zh')
      expect(chinese).toContain(zhReason)
      expect(chinese).toContain(zhStep)
      expect(chinese).toContain('请用标题行的“全文翻译 / 继续翻译”重试。')
      expect(chinese).not.toMatch(/可能已计费/)
      const english = localize(failure, 'en')
      expect(english).toContain(message)
      expect(english).toContain(RUN_RETRY)
    },
  )

  it('keeps non-Agent gateway codes that share a name on the ordinary path', () => {
    const unauthorized = translationFailure(
      new ApiError('token expired', 401, 'Unauthorized', undefined, undefined, 'unauthorized'),
      BLOCK_RETRY,
    )
    expect(unauthorized).toMatchObject({ key: 'The server rejected this translation: {{detail}}', retry: BLOCK_RETRY })
    const invalid = translationFailure(
      new ApiError('bad input', 400, 'Bad Request', undefined, undefined, 'invalid_request'),
      BLOCK_RETRY,
    )
    expect(invalid).toMatchObject({ key: 'The server rejected this translation: {{detail}}', retry: BLOCK_RETRY })
  })

  it.each([
    ...FIXED_REJECTIONS,
    ['Translation block has no text', '译文段落没有文本'],
  ])('reports a rejected reply (%s) as its reason alone', (message, chinese) => {
    const failure = translationFailure(rejectedReply(message), RUN_RETRY)
    expect(failure).toEqual({ key: message })
    expect(localize(failure, 'zh')).toBe(chinese)
    expect(localize(failure, 'en')).toBe(message)
  })

  it('keeps one full stop after a reason ApiError has already localized', () => {
    const message = 'Endpoint A 已停用。请选择其他模型。'
    const failure = translationFailure(new ApiError(message, 422, 'Unprocessable Entity'))
    expect(localize(failure, 'zh')).toMatch(/Endpoint A 已停用。请选择其他模型。$/)
  })

  it('reports an empty reply as its reason alone', () => {
    const failure = translationFailure(new EmptyTranslationError(), BLOCK_RETRY)
    expect(failure).toEqual({ key: 'Translation model returned empty content' })
    expect(localize(failure, 'zh')).toBe('模型返回了空内容')
    expect(localize(failure, 'en')).toBe('Translation model returned empty content')
  })

  it('keeps an unknown model message after the Chinese classification sentence', () => {
    const failure = translationFailure(new ApiError('Model is overloaded', 502, 'Bad Gateway'), BLOCK_RETRY)
    expect(localize(failure, 'zh')).toBe(
      '服务器故障（502），翻译失败：Model is overloaded。 本次调用可能已计费。 请点该段末尾的“翻译失败，点击重试”。',
    )
    expect(localize(failure, 'en')).toBe(
      `Translation failed after a server failure (502): Model is overloaded. The attempt may already be billed. ${BLOCK_RETRY}`,
    )
  })

  it.each([
    ['Translation model returned empty content', '模型返回了空内容。', 'Translation model returned empty content.'],
    ['Translation model truncated the reply', '模型的回复被截断。', 'Translation model truncated the reply.'],
    ['Translation model refused to translate', '模型拒绝翻译。', 'Translation model refused to translate.'],
    ['Translation model answered instead of translating', '模型在回答问题，没有翻译。', 'Translation model answered instead of translating.'],
    [
      'The earlier translation request ended without a result. Please try again',
      '上一次翻译请求中断，没有留下结果，请重试。',
      'The earlier translation request ended without a result. Please try again.',
    ],
    ['Translation model returned an error', '模型返回了错误。', 'Translation model returned an error.'],
    ['Translation did not keep the formulas intact', '译文没有完整保留公式。', 'Translation did not keep the formulas intact.'],
    ['Translation block has no text', '译文段落没有文本。', 'Translation block has no text.'],
    [
      'Another operation is in progress for this artifact; retry shortly',
      '该内容正在执行另一项操作，请稍后重试。',
      'Another operation is in progress for this artifact; retry shortly.',
    ],
    ['Could not read the note; try again later', '无法读取笔记，请稍后重试。', 'Could not read the note; try again later.'],
    ['Could not read report.pdf; try again later', '无法读取 report.pdf，请稍后重试。', 'Could not read report.pdf; try again later.'],
    ['Could not save report.pdf; try again later', '无法保存 report.pdf，请稍后重试。', 'Could not save report.pdf; try again later.'],
    ['Could not check the paper; try again later', '无法检查论文，请稍后重试。', 'Could not check the paper; try again later.'],
    ['Invalid task ID', '任务 ID 无效。', 'Invalid task ID.'],
    ['Invalid file name', '文件名无效。', 'Invalid file name.'],
    ['Translation not found', '未找到译文。', 'Translation not found.'],
    ['User not found', '未找到用户。', 'User not found.'],
    ['Document storage is temporarily unavailable', '文档存储暂时不可用。', 'Document storage is temporarily unavailable.'],
    ['Server temporarily unavailable. Please try again', '服务器暂时不可用，请稍后重试。', 'Server temporarily unavailable. Please try again.'],
    [
      'Could not list the notes of task-1; try again later',
      '无法列出任务 task-1 的笔记，请稍后重试。',
      'Could not list the notes of task-1; try again later.',
    ],
    ['Failed to save paper translations', '保存论文翻译失败。', 'Failed to save paper translations.'],
    ['Failed to remove the deleted translation', '移除已删除的译文失败。', 'Failed to remove the deleted translation.'],
    ['Note not found', '未找到笔记。', 'Note not found.'],
    ['Paper not found', '未找到论文。', 'Paper not found.'],
    ['Translation block not found', '未找到译文段落。', 'Translation block not found.'],
    ['Translation block has no text', '译文段落没有文本。', 'Translation block has no text.'],
    ['Insufficient token balance for this request', '本次请求的余额不足。', 'Insufficient token balance for this request.'],
    ['Insufficient balance: -5 tokens. Please top up', '余额不足：-5，请充值。', 'Insufficient balance: -5 tokens. Please top up.'],
    [
      "Model 'gpt-4o' has no price and is unavailable",
      '模型“gpt-4o”没有价格，暂不可用。',
      "Model 'gpt-4o' has no price and is unavailable.",
    ],
    ['Upstream request timed out', '上游请求超时。', 'Upstream request timed out.'],
    ['Upstream returned HTTP 502', '上游返回状态码 502。', 'Upstream returned HTTP 502.'],
    ['Model gateway call failed', '模型网关调用失败。', 'Model gateway call failed.'],
    ['Model gateway billing failed', '模型网关计费失败。', 'Model gateway billing failed.'],
    ['Model gateway stream failed', '模型网关流式调用失败。', 'Model gateway stream failed.'],
    ['Model gateway endpoint resolution failed', '模型网关端点解析失败。', 'Model gateway endpoint resolution failed.'],
    ['Model gateway authorization failed', '模型网关授权失败。', 'Model gateway authorization failed.'],
    ['Upstream request failed', '上游请求失败。', 'Upstream request failed.'],
    ['Upstream stream failed', '上游流式请求失败。', 'Upstream stream failed.'],
    ['Upstream stream error', '上游流式请求出错。', 'Upstream stream error.'],
    ['Upstream stream ended before completion', '上游流式请求在完成前结束。', 'Upstream stream ended before completion.'],
    ['Upstream stream closed without data', '上游流式请求未返回数据就关闭。', 'Upstream stream closed without data.'],
    [
      'Upstream stream exceeded the gateway duration limit',
      '上游流式请求超过了网关时长上限。',
      'Upstream stream exceeded the gateway duration limit.',
    ],
    ['Upstream returned invalid JSON', '上游返回的内容无法解析。', 'Upstream returned invalid JSON.'],
    [
      'The platform model service is not configured yet. Please contact the administrator.',
      '平台模型服务尚未配置，请联系管理员。',
      'The platform model service is not configured yet. Please contact the administrator.',
    ],
    ['Authentication is required for model gateway calls', '调用模型网关需要登录。', 'Authentication is required for model gateway calls.'],
    ['Token balance reservation failed', '余额预留失败。', 'Token balance reservation failed.'],
    ['Network error', '网络错误。', 'Network error.'],
    ['Failed to fetch', '网络请求失败。', 'Failed to fetch.'],
    ['unknown failure', '未知错误。', 'unknown failure.'],
  ])('localizes the backend detail %s', (message, expectedZh, expectedEn) => {
    const failure = translationFailure(new ApiError(message, 502, 'Bad Gateway'))
    expect(localize(failure, 'zh')).toContain(expectedZh)
    expect(localize(failure, 'en')).toContain(expectedEn)
  })

  it('translates provider configuration details and strips the call id suffix', () => {
    const failure = translationFailure(
      new ApiError('Lab is not configured. Add its API key in Settings → Models. (call_id=call-1)', 503, 'Service Unavailable'),
    )
    expect(localize(failure, 'zh')).toBe(
      '翻译失败：Endpoint 尚未配置。Lab 未配置。请在设置 → 模型 中添加其 API 密钥。',
    )
    expect(localize(failure, 'en')).toBe(
      'Translation failed: the Endpoint is not configured yet. Lab is not configured. Add its API key in Settings → Models.',
    )
  })

  it.each([
    ['a note block request', ['body', 'text']],
    ['a paper block request', ['body', 'blocks', 0, 'text']],
  ])('reports a too-long 422 for %s without echoing the input', async (_name, loc) => {
    const marker = 'unique-passage-marker'
    const input = `${marker} ${'x'.repeat(20_001 - marker.length - 1)}`
    const response = new Response(
      JSON.stringify({
        detail: [
          {
            type: 'string_too_long',
            loc,
            msg: 'String should have at most 20000 characters',
            input,
            ctx: { max_length: 20000 },
          },
        ],
      }),
      { status: 422, statusText: 'Unprocessable Entity', headers: { 'Content-Type': 'application/json' } },
    )
    const failure = translationFailure(await toApiError(response), BLOCK_RETRY)

    expect(JSON.stringify(failure)).not.toContain(marker)
    expect(failure).toEqual({
      key: 'The server rejected this translation: {{detail}}',
      values: { detail: 'Text is longer than 20000 characters.' },
      retry: BLOCK_RETRY,
    })
    const chinese = localize(failure, 'zh')
    const english = localize(failure, 'en')
    expect(chinese).toBe('服务器拒绝了本次翻译：这段文字超过 20000 个字符。 请点该段末尾的“翻译失败，点击重试”。')
    expect(english).toBe(`The server rejected this translation: Text is longer than 20000 characters. ${BLOCK_RETRY}`)
    expect(chinese).not.toContain('String should have at most')
    expect(english).not.toContain(marker)
  })

  it('reports other validation errors as invalid content without echoing the input', async () => {
    const marker = 'hidden-input-marker'
    const response = new Response(
      JSON.stringify({
        detail: [
          { type: 'missing', loc: ['body', 'text'], msg: 'Field required', input: { text: marker } },
        ],
      }),
      { status: 422, statusText: 'Unprocessable Entity', headers: { 'Content-Type': 'application/json' } },
    )
    const failure = translationFailure(await toApiError(response), BLOCK_RETRY)

    expect(JSON.stringify(failure)).not.toContain(marker)
    expect(localize(failure, 'zh')).toBe('服务器拒绝了本次翻译：请求内容无效。 请点该段末尾的“翻译失败，点击重试”。')
    expect(localize(failure, 'en')).toBe(`The server rejected this translation: The request has invalid content. ${BLOCK_RETRY}`)
  })

  it.each([
    [
      'document storage unavailable JSON',
      new Response(JSON.stringify({ detail: 'Document storage is temporarily unavailable' }), {
        status: 503,
        statusText: 'Service Unavailable',
        headers: { 'Content-Type': 'application/json' },
      }),
      `Translation failed after a server failure (503): Document storage is temporarily unavailable. The attempt may already be billed. ${RUN_RETRY}`,
      `服务器故障（503），翻译失败：文档存储暂时不可用。 本次调用可能已计费。 请用标题行的“全文翻译 / 继续翻译”重试。`,
    ],
    [
      'translation storage unavailable JSON',
      new Response(JSON.stringify({ detail: 'Translation storage is temporarily unavailable' }), {
        status: 503,
        statusText: 'Service Unavailable',
        headers: { 'Content-Type': 'application/json' },
      }),
      `Translation failed after a server failure (503): Translation storage is temporarily unavailable. The attempt may already be billed. ${RUN_RETRY}`,
      `服务器故障（503），翻译失败：翻译存储暂时不可用。 本次调用可能已计费。 请用标题行的“全文翻译 / 继续翻译”重试。`,
    ],
    [
      'non-JSON proxy 503',
      new Response('<html>Service Unavailable</html>', { status: 503, statusText: 'Service Unavailable' }),
      `Translation failed after a server failure (503): Server temporarily unavailable. Please try again. The attempt may already be billed. ${RUN_RETRY}`,
      `服务器故障（503），翻译失败：服务器暂时不可用，请稍后重试。 本次调用可能已计费。 请用标题行的“全文翻译 / 继续翻译”重试。`,
    ],
  ])('localizes the fixed %s', async (_name, response, expectedEn, expectedZh) => {
    const failure = translationFailure(await toApiError(response), RUN_RETRY)
    expect(localize(failure, 'en')).toBe(expectedEn)
    expect(localize(failure, 'zh')).toBe(expectedZh)
  })

  it('classifies which errors affect every block and which reject only their reply', () => {
    for (const error of [
      new TypeError('fetch failed'),
      new ApiError('Unknown endpoint: mine', 404, 'Not Found'),
      new ApiError('bad request', 400, 'Bad Request'),
      new ApiError('token expired', 401, 'Unauthorized'),
      new ApiError('negative balance', 402, 'Payment Required'),
      new ApiError('model not on the list', 403, 'Forbidden'),
      new ApiError('offline', 0, 'Network Error'),
      new ApiError('upstream is not configured', 503, 'Service Unavailable'),
      new ApiError(
        "The Skiplec daemon is not running at http://host.docker.internal:8788. Start it on the host with 'npm run -s skiplec -- daemon start'.",
        503,
        'Service Unavailable',
        undefined,
        undefined,
        'provider_unavailable',
      ),
      new ApiError(
        "Agent Provider 'Claude Code' exhausted its quota: usage limit reached.",
        429,
        'Too Many Requests',
        undefined,
        undefined,
        'provider_quota_exhausted',
      ),
    ]) {
      expect(failsEveryBlock(error)).toBe(true)
    }
    for (const error of [
      new ApiError('server busy', 500, 'Internal Server Error'),
      new ApiError('upstream busy', 503, 'Service Unavailable'),
      new ApiError('missing', 404, 'Not Found'),
      new ApiError('rejected block', 422, 'Unprocessable Entity'),
      new EmptyTranslationError(),
      rejectedReply('Translation model refused to translate'),
      new ApiError('the run timed out', 504, 'Gateway Timeout', undefined, undefined, 'timeout'),
      new ApiError('the run failed', 502, 'Bad Gateway', undefined, undefined, 'provider_error'),
    ]) {
      expect(failsEveryBlock(error)).toBe(false)
    }
    expect(isRejectedReply(new EmptyTranslationError())).toBe(true)
    expect(isRejectedReply(rejectedReply('Translation model truncated the reply'))).toBe(true)
    expect(isRejectedReply(new ApiError('upstream busy', 502, 'Bad Gateway'))).toBe(false)
  })

  it.each(FIXED_REJECTIONS)('handles rejected reply %s through isRejectedReply', (message) => {
    expect(isRejectedReply(rejectedReply(message))).toBe(true)
  })

  it('stops queuing and shows the reason when the API key is rejected', () => {
    const message =
      'The model service rejected the API key (HTTP 401). Update the key in Settings → Models, then try again.'
    const error = upstreamRejected('invalid_key', message)
    const failure = translationFailure(error, RUN_RETRY)

    expect(failure).toEqual({ agent: message, retry: RUN_RETRY })
    expect(failsEveryBlock(error)).toBe(true)
    expect(localize(failure, 'zh')).toBe(
      '模型服务拒绝了 API Key（HTTP 401），请到“设置 → 模型”更新 Key 后再试。 请用标题行的“全文翻译 / 继续翻译”重试。',
    )
    expect(localize(failure, 'en')).toBe(`${message} ${RUN_RETRY}`)
  })

  it.each(['quota_exhausted', 'forbidden'])('stops queuing on %s', (kind) => {
    expect(failsEveryBlock(upstreamRejected(kind, 'rejected'))).toBe(true)
  })

  it('keeps the consecutive failure rule for rate limiting', () => {
    expect(failsEveryBlock(upstreamRejected('rate_limited', 'limited'))).toBe(false)
  })
})
