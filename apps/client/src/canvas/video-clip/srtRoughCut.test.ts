import { describe, expect, it } from 'vitest'

import type { ClipSegment, LibraryItem } from '@/api/client'

import { serverTimestampMs } from '@/api/client'

import { MAX_CLIP_SECONDS } from './clipVideo'
import {
  clipReconcileCandidates,
  confirmedRoughCutItems,
  createRoughCutDraft,
  formatRoughCutTime,
  hasUnknownOutcome,
  migrateRoughCutSaves,
  moveRoughCutSegment,
  readSrtPlanSegments,
  restoreRoughCutSegment,
  roughCutAdoptionBlockReason,
  roughCutFilmBlockReason,
  roughCutTooLongReason,
  setRoughCutSegmentRemoved,
  summarizeRoughCutBatch,
  type SrtRoughCutItem,
} from './srtRoughCut'

const segments: ClipSegment[] = [
  {
    start: 1.25,
    end: 3.5,
    note: '开场',
    start_ms: 1250,
    end_ms: 3500,
    reason: '先建立人物关系',
    cues: [
      { cueId: 'cue-1', startMs: 1250, endMs: 2000, text: '第一句字幕' },
      { cueId: 'cue-2', startMs: 2000, endMs: 3500, text: '第二句字幕' },
    ],
  },
  {
    start: 8,
    end: 10.25,
    note: '转折',
    start_ms: 8000,
    end_ms: 10250,
    reason: '保留冲突',
    cues: [{ cueId: 'cue-8', startMs: 8000, endMs: 10250, text: '转折字幕' }],
  },
  {
    start: 4,
    end: 5,
    note: '回应',
    start_ms: 4000,
    end_ms: 5000,
    reason: '收束对白',
    cues: [{ cueId: 'cue-4', startMs: 4000, endMs: 5000, text: '回应字幕' }],
  },
]

describe('SRT 粗剪草稿', () => {
  it('保留服务端返回的真实时间、cue 与 reason，并按响应顺序建立确认顺序', () => {
    const draft = createRoughCutDraft(segments)

    expect(draft).toHaveLength(3)
    expect(confirmedRoughCutItems(draft).map((item) => item.segment)).toEqual(segments)
    expect(draft[0]).toMatchObject({ removed: false, segment: segments[0] })
    expect(draft[0]?.save).toBeUndefined()
    expect(formatRoughCutTime(draft[0]!.segment.start_ms, draft[0]!.segment.start)).toBe('0:01.250')
    expect(formatRoughCutTime(undefined, 8)).toBe('0:08.000')
  })

  it('删除可恢复且不修改原数组，恢复后仍保留原响应数据', () => {
    const draft = createRoughCutDraft(segments)
    const removed = setRoughCutSegmentRemoved(draft, draft[0]!.id, true)

    expect(draft[0]?.removed).toBe(false)
    expect(removed[0]?.removed).toBe(true)
    expect(confirmedRoughCutItems(removed).map((item) => item.id)).toEqual([draft[1]!.id, draft[2]!.id])

    const restored = restoreRoughCutSegment(removed, draft[0]!.id)
    expect(restored[0]).toMatchObject({ removed: false, segment: segments[0] })
  })

  it('上下移动只交换保留段的确认顺序，已删除段不参与移动', () => {
    const draft = createRoughCutDraft(segments)
    const withoutMiddle = setRoughCutSegmentRemoved(draft, draft[1]!.id, true)
    const moved = moveRoughCutSegment(withoutMiddle, draft[2]!.id, -1)

    expect(confirmedRoughCutItems(moved).map((item) => item.id)).toEqual([draft[2]!.id, draft[0]!.id])
    expect(moveRoughCutSegment(moved, draft[1]!.id, 1)).toEqual(moved)
  })

  it('无保留段、超过 12 段、未采用段与未解决失败都给出禁用原因', () => {
    const draft = createRoughCutDraft(segments)
    const allRemoved = draft.map((item) => ({ ...item, removed: true }))
    expect(roughCutFilmBlockReason(allRemoved)).toContain('至少保留 1 段')

    const tooMany = createRoughCutDraft(Array.from({ length: 13 }, (_, index) => ({
      start: index,
      end: index + 1,
      note: String(index),
    })))
    expect(roughCutAdoptionBlockReason(tooMany)).toContain('最多 12 段')
    expect(roughCutFilmBlockReason(tooMany)).toContain('最多 12 段')
    expect(roughCutFilmBlockReason(draft)).toContain('尚未采用')

    const failed = draft.map((item, index) => index === 0
      ? { ...item, save: { status: 'rejected' as const, message: '编码器拒绝' } }
      : item)
    expect(roughCutAdoptionBlockReason(failed)).toContain('未解决失败')
    expect(roughCutFilmBlockReason(failed)).toContain('未解决失败')
  })

  it('全部保留段都已保存且有新节点引用时才允许送入 FilmCraft', () => {
    const saved = createRoughCutDraft(segments).map((item, index) => ({
      ...item,
      save: {
        status: 'saved' as const,
        message: '已保存',
        assetId: `asset-${index}`,
        nodeId: `node-${index}`,
      },
    }))

    expect(roughCutFilmBlockReason(saved)).toBeNull()
    expect(roughCutAdoptionBlockReason(saved)).toContain('均已保存')
  })

  it('部分成功摘要如实区分失败、中止和未处理，不宣称全部成功', () => {
    const draft = createRoughCutDraft(segments).map((item, index) => ({
      ...item,
      save: index === 0
        ? { status: 'saved' as const, message: '已保存', assetId: 'a0', nodeId: 'n0' }
        : index === 1
          ? { status: 'not-inserted' as const, message: '只进素材中心', assetId: 'a1' }
          : { status: 'aborted' as const, message: '绑定失效' },
    }))
    const summary = summarizeRoughCutBatch(draft)

    expect(summary).toContain('部分完成')
    expect(summary).toContain('已保存 1 段')
    expect(summary).toContain('1 段失败')
    expect(summary).toContain('1 段中止')
    expect(summary).not.toContain('全部成功')
  })
})

const UNKNOWN_AT = '2026-11-28T04:00:00.000Z'

function withSave(items: SrtRoughCutItem[], id: string, save: SrtRoughCutItem['save']): SrtRoughCutItem[] {
  return items.map((item) => (item.id === id ? { ...item, save } : item))
}

describe('结果未知：不能当成确定失败', () => {
  it('有 unknown 段时阻断批量采用与 FilmCraft，并要求先对账', () => {
    const draft = withSave(createRoughCutDraft(segments), 'srt-segment-2', {
      status: 'unknown',
      message: '请求已发出但没有收到回应',
      attemptedAt: UNKNOWN_AT,
    })

    expect(hasUnknownOutcome(draft)).toBe(true)
    expect(roughCutAdoptionBlockReason(draft)).toContain('结果未知')
    expect(roughCutAdoptionBlockReason(draft)).toContain('对账')
    expect(roughCutFilmBlockReason(draft)).toContain('结果未知')
  })

  it('删除 unknown 段不会解除对账：采用与换方案仍被阻断', () => {
    const previous = withSave(createRoughCutDraft(segments), 'srt-segment-2', {
      status: 'unknown',
      message: '请求已发出但没有收到回应',
      attemptedAt: UNKNOWN_AT,
    })
    const removed = setRoughCutSegmentRemoved(previous, 'srt-segment-2', true)

    expect(hasUnknownOutcome(removed)).toBe(true)
    expect(roughCutAdoptionBlockReason(removed)).toContain('结果未知')
    expect(migrateRoughCutSaves(removed, segments)).toBeNull()
  })

  it('摘要把 unknown 与确定失败分开说', () => {
    const draft = createRoughCutDraft(segments)
      .map((item, index) => (index === 0
        ? { ...item, save: { status: 'saved' as const, message: '已保存', assetId: 'a0', nodeId: 'n0' } }
        : item))
    const unknown = withSave(draft, 'srt-segment-2', { status: 'unknown', message: '未知', attemptedAt: UNKNOWN_AT })
    const summary = summarizeRoughCutBatch(unknown)

    expect(summary).toContain('部分完成')
    expect(summary).toContain('1 段结果未知')
    expect(summary).not.toContain('失败')
  })
})

describe('单段上限预检', () => {
  it('超过单段上限的段在第一次写入前就被点名阻断', () => {
    const tooLong = createRoughCutDraft([
      { start: 0, end: 1, note: '正常' },
      { start: 10, end: 10 + MAX_CLIP_SECONDS + 0.5, note: '太长' },
    ])

    expect(MAX_CLIP_SECONDS).toBe(300)
    expect(roughCutTooLongReason(tooLong)).toContain('第 2 段')
    expect(roughCutTooLongReason(tooLong)).toContain('300')
    expect(roughCutAdoptionBlockReason(tooLong)).toContain('300')
  })

  it('正好等于上限、或已经保存过的段不算超限', () => {
    const exact = createRoughCutDraft([{ start: 0, end: MAX_CLIP_SECONDS, note: '刚好' }])
    expect(roughCutTooLongReason(exact)).toBeNull()

    const savedLong = withSave(
      createRoughCutDraft([{ start: 0, end: MAX_CLIP_SECONDS + 1, note: '早先存的' }]),
      'srt-segment-1',
      { status: 'saved', message: '已保存', assetId: 'a', nodeId: 'n' },
    )
    expect(roughCutTooLongReason(savedLong)).toBeNull()
  })
})

describe('重新生成时迁移保存记录', () => {
  const saved = { status: 'saved' as const, message: '已保存', assetId: 'asset-1', nodeId: 'node-1' }

  it('cue 与毫秒区间完全相同的段继承保存记录，不会重复采用', () => {
    const previous = withSave(createRoughCutDraft(segments), 'srt-segment-2', saved)
    const next = [segments[2]!, segments[0]!, segments[1]!]

    const migrated = migrateRoughCutSaves(previous, next)

    expect(migrated).not.toBeNull()
    expect(migrated!.map((item) => item.save?.assetId)).toEqual([undefined, undefined, 'asset-1'])
    // 继承的是同一条记录（引用不变），不是复制出来的"看起来一样"
    expect(migrated![2]!.save).toBe(saved)
  })

  it('区间或 cue 顺序不同的段不继承，哪怕时间很接近', () => {
    const previous = withSave(createRoughCutDraft(segments), 'srt-segment-1', saved)
    const shifted = [{ ...segments[0]!, end_ms: segments[0]!.end_ms! + 1, end: 3.501 }, segments[1]!]
    const reordered = [{ ...segments[0]!, cues: [...segments[0]!.cues!].reverse() }, segments[1]!]

    expect(migrateRoughCutSaves(previous, shifted)![0]!.save).toBeUndefined()
    expect(migrateRoughCutSaves(previous, reordered)![0]!.save).toBeUndefined()
  })

  it('已进素材中心但未加入画布的段也继承（重试会再剪一份）；被拒绝的段不继承（可以重试）', () => {
    const notInserted = { status: 'not-inserted' as const, message: '未插入', assetId: 'asset-9' }
    const rejected = { status: 'rejected' as const, message: '被拒绝' }
    const previous = [
      ...withSave(createRoughCutDraft(segments), 'srt-segment-1', notInserted).slice(0, 1),
      ...withSave(createRoughCutDraft(segments), 'srt-segment-2', rejected).slice(1, 2),
    ]
    const regenerated = [segments[0]!, { ...segments[1]!, reason: 'AI 换了个说法' }]

    const migrated = migrateRoughCutSaves(previous, regenerated)

    expect(migrated![0]!.save).toBe(notInserted)
    // reason 变了不影响身份：认的是 cue 与毫秒区间
    expect(migrated![1]!.save).toBeUndefined()
  })

  it('旧草稿里有结果未知的段时拒绝迁移：换方案会把这笔糊涂账留在原地', () => {
    const previous = withSave(createRoughCutDraft(segments), 'srt-segment-1', {
      status: 'unknown', message: '未知', attemptedAt: UNKNOWN_AT,
    })

    expect(migrateRoughCutSaves(previous, segments)).toBeNull()
  })

  it('新方案里的新段落在新位置，编号按新顺序重排', () => {
    const migrated = migrateRoughCutSaves([], [segments[1]!, segments[0]!])

    expect(migrated!.map((item) => item.id)).toEqual(['srt-segment-1', 'srt-segment-2'])
    expect(migrated![0]!.segment).toBe(segments[1])
  })
})

describe('SRT 模式响应校验：不能回退到 AI 秒数', () => {
  const valid = {
    start: 1.25,
    end: 3.5,
    note: '开场',
    start_ms: 1250,
    end_ms: 3500,
    reason: '先建立人物关系',
    cues: [{ cueId: 'cue-1', startMs: 1250, endMs: 3500, text: '第一句字幕' }],
  }

  it('带整数毫秒与 cue 的响应原样通过', () => {
    expect(readSrtPlanSegments([valid])).toEqual([valid])
    expect(readSrtPlanSegments([])).toEqual([])
  })

  it.each([
    ['缺少 start_ms', { ...valid, start_ms: undefined }],
    ['缺少 end_ms', { ...valid, end_ms: undefined }],
    ['毫秒不是整数', { ...valid, start_ms: 1250.5 }],
    ['毫秒与秒不一致', { ...valid, start_ms: 9000 }],
    ['结束不晚于开始', { ...valid, end_ms: 1250 }],
    ['缺少 cues', { ...valid, cues: undefined }],
    ['cues 为空', { ...valid, cues: [] }],
    ['cue 时间与段对不上', { ...valid, cues: [{ cueId: 'cue-1', startMs: 0, endMs: 10, text: 'x' }] }],
  ])('%s 的响应被拒绝', (_label, segment) => {
    expect(readSrtPlanSegments([segment])).toBeNull()
  })

  it('不是数组、或含非对象的响应被拒绝', () => {
    expect(readSrtPlanSegments(null)).toBeNull()
    expect(readSrtPlanSegments('segments')).toBeNull()
    expect(readSrtPlanSegments([valid, 'x'])).toBeNull()
  })
})

describe('对账候选', () => {
  /** 相对请求发出时刻（04:00）偏移若干分钟的时间戳，可为负。 */
  const at = (offsetMinutes: number) =>
    new Date(Date.parse(UNKNOWN_AT) + offsetMinutes * 60_000).toISOString()
  const item = (id: string, offsetMinutes: number, kind = 'video'): LibraryItem => ({
    id,
    kind,
    mime: 'video/mp4',
    bytes: 1,
    created_at: at(offsetMinutes),
    label: `${id} · 剪辑`,
    tags: [],
    rating: 0,
    rating_count: 0,
  })

  it('只挑出请求发出前后新建的、尚未认识的视频素材', () => {
    const draft = withSave(createRoughCutDraft(segments.slice(0, 2)), 'srt-segment-2', {
      status: 'unknown', message: '未知', attemptedAt: UNKNOWN_AT,
    })
    // 04:00 发出请求：留一分钟时钟误差余量；03:58 的是更早的剪辑，不算
    const catalog = [
      item('old', -2),           // 更早：不算
      item('just-before', -1),   // 前一分钟内：可能是时钟误差，也算候选
      item('fresh', 1),          // 请求之后新建：候选
      item('known', 1),          // 别的段已经认识它：不算
      item('image', 1, 'image'), // 不是视频：不算
    ]
    const known = withSave(draft, 'srt-segment-1', { status: 'saved', message: 'ok', assetId: 'known', nodeId: 'n' })

    // 新的排前面
    expect(clipReconcileCandidates(known, known[1]!, catalog).map((candidate) => candidate.id))
      .toEqual(['fresh', 'just-before'])
  })

  it('服务端返回的是不带时区的 UTC（SQLite 读回会丢时区）：按 UTC 解析，不能当成本地时间', () => {
    const draft = withSave(createRoughCutDraft(segments.slice(0, 1)), 'srt-segment-1', {
      status: 'unknown', message: '未知', attemptedAt: UNKNOWN_AT,
    })
    // 与请求同一时刻的裸 UTC（请求发出 30 秒后新建）；测试机时区是 +08:00，当本地时间解析会早 8 小时
    const justCreated = { ...item('fresh', 1), created_at: '2026-11-28T04:00:30.000000' }
    const anHourEarlier = { ...item('old', 1), created_at: '2026-11-28T03:00:30.000000' }

    expect(clipReconcileCandidates(draft, draft[0]!, [anHourEarlier, justCreated]).map((c) => c.id))
      .toEqual(['fresh'])
  })

  it('没有记录请求时刻的 unknown 段给不出候选（宁可让用户自己确认，也不乱猜）', () => {
    const draft = withSave(createRoughCutDraft(segments.slice(0, 1)), 'srt-segment-1', {
      status: 'unknown', message: '未知',
    })
    expect(clipReconcileCandidates(draft, draft[0]!, [item('fresh', 1)])).toEqual([])
  })
})

describe('serverTimestampMs：服务端时间戳统一按 UTC 解析', () => {
  it('裸时间戳（SQLite 读回丢了时区）按 UTC；带时区后缀的原样解析；解析不了返回 undefined', () => {
    expect(serverTimestampMs('2026-11-28T04:00:30.000000')).toBe(Date.UTC(2026, 10, 28, 4, 0, 30))
    expect(serverTimestampMs('2026-11-28T04:00:30Z')).toBe(Date.UTC(2026, 10, 28, 4, 0, 30))
    expect(serverTimestampMs('2026-11-28T12:00:30+08:00')).toBe(Date.UTC(2026, 10, 28, 4, 0, 30))
    expect(serverTimestampMs('')).toBeUndefined()
    expect(serverTimestampMs('not a time')).toBeUndefined()
    expect(serverTimestampMs(42)).toBeUndefined()
  })
})
