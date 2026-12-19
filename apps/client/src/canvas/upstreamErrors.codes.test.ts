import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import * as upstreamErrors from './upstreamErrors'

/**
 * 护栏：**服务端错误码闭集 ⊆ 客户端可译码**。
 *
 * 起因是只读审计 `docs/audit/2026-11-30-feature-integrity.md` 的 5-1 / 5-3：
 * 服务端 `apps/server/app/providers/errors.py` 的 `ALL_CODES` 是 33 个码的**闭集**，
 * 而客户端 `CODE_RULES` 只精确覆盖了 7 个，剩下 26 个靠"认不出就保留原文"——
 * 于是 `content policy violation: …` 这种英文原句直接怼到用户脸上，他既不知道该改
 * 提示词还是该找管理员，只能反复重试白烧积分。之前**没有任何测试**保证"服务端加的码
 * 客户端认识"，所以这个窟窿攒了两个月也没人发现。
 *
 * 三条实现约束（都是为了这条护栏真的会红）：
 *
 * 1. **读源码文本，不 import Python、不在测试里跑 Python**。服务端是 FastAPI/Python，
 *    客户端测试跑在 jsdom 里，跨进程调 Python 既慢又依赖解释器路径；直接从
 *    `../server/app/providers/errors.py` 抽 `class ErrorCode` 的 `名字 = "码"` 字面量
 *    就够了 —— `ALL_CODES` 本身就是从这个类体推导出来的（`vars(ErrorCode)`），
 *    所以"类体 ⊆ 客户端码表"等价于"闭集 ⊆ 客户端码表"。
 * 2. **解析失效必须先红**：抽到 0 个码时后面的断言会全部"空集通过"，所以先钉
 *    「至少 33 个码」「每个码都符合 wire 码正则」，解析规则一坏立刻暴露。
 * 3. **不允许用兜底抹平**：只要求"kind !== unknown"是不够的（兜底也是一句话），
 *    所以还要逐码比对 `CODE_RULES[码].text`——兜底句不可能等于 33 个码各自的文案。
 *    这样服务端以后加一个码，这条测试必然红。
 */

/** 允许出现在第一行的专有名词白名单（上游组件名之类）。当前文案一律中文，留空表也能过。 */
const PROPER_NOUN_WHITELIST = ['FFmpeg'] as const

/** 第一行必须带一个"用户能做的动作"：改提示词 / 稍后重试 / 换模型 / 联系管理员 */
const ACTIONABLE_RE =
  /重试|再试|试一次|再点一次|点一次|重新提交|再提交|提交一次|换一个|换一种|换模型|改提示|修改提示|改一下提示|调整|联系管理员|找管理员|检查|安装/

type Cls = {
  kind: 'retry-later' | 'fix-needed' | 'unknown'
  reason: string
  action: string
  detail?: string
}

type CodeRule = { kind: 'retry-later' | 'fix-needed' | 'unknown'; text: string; action: string }

/**
 * 客户端码表。**用 `as unknown as` 而不是静态 import**：这个文件是"护栏"，
 * 它必须能在实现还没跟上时正常加载并给出可读的失败（红），而不是在 import 处崩掉。
 */
const CODE_RULES: Record<string, CodeRule> =
  (upstreamErrors as unknown as { CODE_RULES?: Record<string, CodeRule> }).CODE_RULES ?? {}

const classify = upstreamErrors.classifyUpstreamError as unknown as (
  input: { message?: string | null; code?: string | null },
  fallback?: string,
) => Cls

const SERVER_ERRORS_PY = '../server/app/providers/errors.py'

/**
 * 从服务端源码文本里抽出 `class ErrorCode` 类体的 wire 码。
 *
 * 类体到下一个顶层定义（`ALL_CODES` / `class` / `def`）为止；只认 4 空格缩进的
 * `NAME = "value"` 形态（服务端类体全部是这个形态，注释行是 `#:` 不会被误抓）。
 */
function parseServerCodes(source: string): string[] {
  const start = source.indexOf('class ErrorCode')
  if (start < 0) return []
  const body = source.slice(start)
  const end = body.search(/\nALL_CODES|\nclass |\ndef /)
  const classBody = end < 0 ? body : body.slice(0, end)
  const codes = new Set<string>()
  for (const match of classBody.matchAll(/^ {4}([A-Z][A-Z0-9_]*) = "([a-z][a-z0-9_]{0,63})"$/gm)) {
    codes.add(match[2])
  }
  return [...codes].sort()
}

const SERVER_SOURCE = readFileSync(SERVER_ERRORS_PY, 'utf8')
const SERVER_CODES = parseServerCodes(SERVER_SOURCE)

/** 第一行的不合格原因；合格返回 null（把判定集中在一处，红/绿两阶段看到的是同一套判据） */
function firstLineProblem(line: string): string | null {
  if (!/[\u4e00-\u9fff]/.test(line)) return `第一行没有中文：${line}`
  const stripped = PROPER_NOUN_WHITELIST.reduce((text, noun) => text.split(noun).join(''), line)
  if (/[A-Za-z]/.test(stripped)) return `第一行含未翻译的拉丁字母：${line}`
  if (/(^|\D)[1-5]\d\d(\D|$)/.test(line)) return `第一行含疑似 HTTP 状态码：${line}`
  if (!ACTIONABLE_RE.test(line)) return `第一行没有可行动建议：${line}`
  if (line.length > 80) return `第一行过长（${line.length} 字）：${line}`
  return null
}

describe('护栏：服务端错误码闭集必须全部可译（审计 5-1 / 5-3）', () => {
  it('能从服务端源码文本解析出闭集（解析失效 = 护栏失效，必须先红）', () => {
    expect(SERVER_SOURCE).toContain('ALL_CODES: frozenset[str] = frozenset')
    expect(SERVER_CODES.length).toBeGreaterThanOrEqual(33)
    for (const code of SERVER_CODES) {
      // 与服务端 `task_history._SAFE_CODE_RE` 的约束一致，防止把注释里的词抓进来
      expect({ code, ok: /^[a-z][a-z0-9_]{0,63}$/.test(code) }).toEqual({ code, ok: true })
    }
    // 闭集里必须包含审计点名的 6 个"译不出"的码（否则样例失去了意义）
    for (const code of [
      'provider_no_image',
      'content_rejected',
      'param_unsupported',
      'ffmpeg_required',
      'media_task_failed',
      'provider_task_failed',
    ]) {
      expect(SERVER_CODES).toContain(code)
    }
  })

  it('客户端精确码表覆盖服务端闭集的每一个码（服务端加码 → 此条必红）', () => {
    const missing = SERVER_CODES.filter((code) => !(code in CODE_RULES))
    expect(missing).toEqual([])
  })

  it('每个码都有确定落点：不落进兜底，且文案就是码表里那一条', () => {
    for (const code of SERVER_CODES) {
      const result = classify({ code })
      // 兜底（kind='unknown'）说明这个码客户端不认识 —— 这正是 5-1 的形态
      expect({ code, kind: result.kind }).not.toEqual({ code, kind: 'unknown' })
      expect({ code, reason: result.reason }).toEqual({ code, reason: CODE_RULES[code]?.text })
    }
  })

  it('每个码的第一行都是可行动中文（无拉丁字母 / 无 HTTP 状态码 / 不直出码本身）', () => {
    for (const code of SERVER_CODES) {
      const { reason } = classify({ code })
      expect({ code, problem: firstLineProblem(reason) }).toEqual({ code, problem: null })
      // 第一行不许把 wire 码本身当文案（"provider_busy" 不是中文提示）
      expect({ code, leaked: reason.includes(code) }).toEqual({ code, leaked: false })
    }
  })

  it('每个码都有一句具体动作，且不点名任何界面按钮', () => {
    for (const code of SERVER_CODES) {
      const { action } = classify({ code })
      expect({ code, hasAction: ACTIONABLE_RE.test(action) }).toEqual({ code, hasAction: true })
      expect({ code, latin: /[A-Za-z]/.test(action) }).toEqual({ code, latin: false })
      expect(action).not.toMatch(/运行全部|识别语音|点生成|点「生成」|点↑/)
    }
  })
})

describe('审计 5-1 的 8 组实测样本', () => {
  /**
   * 8 组样本来自审计命令（真实库形态：多数只有码、message 为空或是一句上游原文）。
   * `expected` 是"用户第一眼该看到什么类别"，不是某句具体文案 —— 文案可以改，
   * 类别不能漂：改了类别用户就会去改错东西。
   */
  const SAMPLES: Array<{ code: string; message: string; expected: Cls['kind']; note: string }> = [
    { code: 'provider_no_image', message: '好的，我已经将图片放大并显著提升了清晰度', expected: 'fix-needed', note: '真实库形态：正文是模型自夸话术' },
    { code: 'content_rejected', message: 'content policy violation: your prompt was blocked by moderation', expected: 'fix-needed', note: '内容审核' },
    { code: 'param_unsupported', message: 'unsupported parameter: size', expected: 'fix-needed', note: '参数不被接受' },
    { code: 'ffmpeg_required', message: 'ffmpeg not found: /usr/local/bin/ffmpeg', expected: 'fix-needed', note: '服务端缺组件' },
    { code: 'media_task_failed', message: '', expected: 'retry-later', note: '只有码、无正文' },
    { code: 'provider_task_failed', message: 'task failed: upstream returned FAILED', expected: 'retry-later', note: '远端任务失败' },
    { code: 'video_queue_full', message: '', expected: 'retry-later', note: '本轮之前就能译（回归保护）' },
    { code: 'provider_unreachable', message: '', expected: 'fix-needed', note: '本轮之前就能译（回归保护）' },
  ]

  for (const sample of SAMPLES) {
    it(`${sample.code}（${sample.note}）→ ${sample.expected}，第一行是中文`, () => {
      const result = classify({ code: sample.code, message: sample.message })
      expect({ code: sample.code, kind: result.kind }).toEqual({ code: sample.code, kind: sample.expected })
      expect({ code: sample.code, problem: firstLineProblem(result.reason) })
        .toEqual({ code: sample.code, problem: null })
      // 英文原文绝不原样出现在第一行（5-1 的原始症状）
      if (/[A-Za-z]{4,}/.test(sample.message)) {
        expect({ code: sample.code, leaksRaw: result.reason.includes(sample.message) })
          .toEqual({ code: sample.code, leaksRaw: false })
      }
    })
  }
})

describe('未知码 / 未知原文：兜底也必须说中文，原文只进详情层', () => {
  it('认不出的码不再直出英文原文，第一行是中文兜底，原文进 detail', () => {
    const result = classify({ code: 'vendor_unexpected', message: 'Vendor X exploded at stage 2' })
    expect(result.kind).toBe('unknown')
    expect(firstLineProblem(result.reason)).toBeNull()
    expect(/[A-Za-z]/.test(result.reason)).toBe(false)
    // 排查线索不丢：脱敏原文只在展开/详情层
    expect(result.detail).toContain('Vendor X exploded at stage 2')
    expect(result.detail).toContain('vendor_unexpected')
  })

  it('只有认不出的中文原文时同样给中文兜底，原文进 detail', () => {
    const result = classify({ message: '奇怪的错误 编号 abc123' })
    expect(firstLineProblem(result.reason)).toBeNull()
    expect(result.detail).toContain('奇怪的错误')
  })

  it('详情层脱敏：密钥 / Bearer / 查询串都不得原样出现', () => {
    const result = classify({
      code: 'vendor_unexpected',
      message: 'POST https://api.example.test/v1?api_key=sk-live-9f8e7d6c5b4a32 failed, authorization: Bearer eyJhbGciOiJIUzI1NiJ9',
    })
    const detail = result.detail ?? ''
    expect(detail).not.toContain('sk-live-9f8e7d6c5b4a32')
    expect(detail).not.toContain('eyJhbGciOiJIUzI1NiJ9')
    expect(detail).toContain('api.example.test')
  })

  it('详情层收掉 data URL 正文（模型回传的 base64 图不是错误原因）', () => {
    const result = classify({
      code: 'vendor_unexpected',
      message: 'no image, got data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
    })
    const detail = result.detail ?? ''
    expect(detail).not.toContain('iVBORw0KGgo')
    expect(detail).toContain('data:image/png;base64,')
  })

  it('provider_no_image 的详情层不放模型正文（审计 5-2：正文会被当成失败原因）', () => {
    const result = classify({
      code: 'provider_no_image',
      message: '好的，我已经将图片放大并显著提升了清晰度与细节，请看：',
    })
    expect(result.detail ?? '').not.toContain('显著提升了清晰度')
    expect(firstLineProblem(result.reason)).toBeNull()
  })
})
