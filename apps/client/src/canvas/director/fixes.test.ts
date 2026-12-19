import type { Edge } from '@xyflow/react'
import { describe, expect, it } from 'vitest'

import { textLength } from '@/canvas/storyboard/planner'
import type { CanvasGroup, CanvasNode } from '@/store/canvas'
import { PARAM_PROMPT_MAX, PARAM_REFS_MAX } from '@/store/graphCodec'

import {
  CONTEXT_MARK,
  hasContextMark,
  planFixes,
  type FixChange,
  type FixRequest,
  type FixResult,
} from './fixes'

/**
 * 修复层的用例（R21 契约 §4）。
 *
 * 这里测的是「算出要改成什么」，所以每条用例都问三件事：
 * 改动的节点对不对、`patch` 里是不是只有真正变化的键、没改的那些是不是
 * 带着**能看懂的原因**进了 `skipped`。上限一律 import，不在用例里另抄数字。
 */

const node = (
  id: string,
  kind: CanvasNode['data']['kind'],
  patch: Partial<CanvasNode['data']> = {},
  position = { x: 0, y: 0 },
): CanvasNode => ({
  id,
  type: kind,
  position,
  data: { kind, title: id, status: 'idle', ...patch },
})

const edge = (source: string, target: string): Edge => ({
  id: `edge-${source}-${target}`,
  source,
  target,
})

const group = (id: string, memberIds: string[], position = { x: 0, y: 0 }): CanvasGroup => ({
  id,
  name: `镜头 ${id}`,
  x: position.x,
  y: position.y,
  w: 420,
  h: 440,
  memberIds,
})

interface ShotOptions {
  y?: number
  image?: Partial<CanvasNode['data']>
  /** null = 这个镜头没有视频节点 */
  video?: Partial<CanvasNode['data']> | null
  /** null = 这个镜头没有音频节点 */
  audio?: Partial<CanvasNode['data']> | null
}

/** 一个标准镜头：1 图 +（可选）1 视频 +（可选）1 音频，图→视频连线 */
function shot(
  name: string,
  options: ShotOptions = {},
): { nodes: CanvasNode[]; edges: Edge[]; group: CanvasGroup } {
  const imageId = `img-${name}`
  const nodes: CanvasNode[] = [node(imageId, 'image', options.image)]
  const edges: Edge[] = []
  const memberIds = [imageId]

  if (options.video !== null) {
    const videoId = `vid-${name}`
    nodes.push(node(videoId, 'video', options.video))
    edges.push(edge(imageId, videoId))
    memberIds.push(videoId)
  }
  if (options.audio !== null) {
    const audioId = `aud-${name}`
    nodes.push(node(audioId, 'audio', options.audio))
    memberIds.push(audioId)
  }
  return { nodes, edges, group: group(`g-${name}`, memberIds, { x: 0, y: options.y ?? 0 }) }
}

function canvasOf(
  ...shots: { nodes: CanvasNode[]; edges: Edge[]; group: CanvasGroup }[]
): { nodes: CanvasNode[]; edges: Edge[]; groups: CanvasGroup[] } {
  return {
    nodes: shots.flatMap((one) => one.nodes),
    edges: shots.flatMap((one) => one.edges),
    groups: shots.map((one) => one.group),
  }
}

/** 只含图片的镜头；视频/音频为 null，验证"没有节点就不产生改动" */
const imageOnly = (name: string, image: Partial<CanvasNode['data']> = {}, y = 0) =>
  shot(name, { image, video: null, audio: null, y })

function changesOf(result: FixResult): FixChange[] {
  if (!result.ok) throw new Error(`期望成功，实际整体失败：${result.reason}`)
  return result.changes
}

function skippedOf(result: FixResult): { nodeId: string; title: string; reason: string }[] {
  if (!result.ok) throw new Error(`期望成功，实际整体失败：${result.reason}`)
  return result.skipped
}

function failureOf(result: FixResult): string {
  if (result.ok) throw new Error('期望整体失败，实际成功了')
  return result.reason
}

function firstChange(result: FixResult): FixChange {
  const change = changesOf(result)[0]
  if (!change) throw new Error('期望至少有一条改动，实际为空')
  return change
}

function promptOf(change: FixChange): string {
  if (change.patch.prompt === undefined) throw new Error('期望这一条改了 prompt，实际没有')
  return change.patch.prompt
}

/** 递归冻结：命中写入时会抛 TypeError，比事后比对更早暴露"改了入参" */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    const record = value as unknown as Record<string, unknown>
    for (const child of Object.values(record)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

const run = (
  input: { nodes: CanvasNode[]; edges: Edge[]; groups: CanvasGroup[] },
  request: FixRequest,
) => planFixes(input, request)

describe('统一设定标记（契约 §3）', () => {
  it('标记是冻结的字面量，体检层与修复层共用同一份', () => {
    expect(CONTEXT_MARK).toBe('【统一设定】')
  })

  it('hasContextMark 逐字匹配：错字、缺后半截、空串都不算', () => {
    expect(hasContextMark(`${CONTEXT_MARK}\n雨夜街头`)).toBe(true)
    expect(hasContextMark('前情提要【统一设定')).toBe(false)
    expect(hasContextMark('【统一设定x】')).toBe(false)
    expect(hasContextMark('【角色：小美】')).toBe(false)
    expect(hasContextMark('')).toBe(false)
  })
})

describe('fill_motion：空运镜不再自动填充（改为 skip 提示用户手写）', () => {
  it('空的视频节点进 skipped，不自动补默认运镜', () => {
    const input = canvasOf(shot('a', { video: { prompt: '' }, audio: null }))

    const result = run(input, { kind: 'fill_motion' })

    expect(changesOf(result)).toEqual([])
    expect(skippedOf(result)).toEqual([
      { nodeId: 'vid-a', title: 'vid-a', reason: '运镜描述为空，请手动填写或让 AI 根据画面内容生成' },
    ])
  })

  it('已有运动描述的进 skipped，内容一个字不改', () => {
    const input = canvasOf(shot('a', { video: { prompt: '横摇跟拍，末尾急推' }, audio: null }))

    const result = run(input, { kind: 'fill_motion' })

    expect(changesOf(result)).toEqual([])
    expect(skippedOf(result)).toEqual([
      { nodeId: 'vid-a', title: 'vid-a', reason: '已有运动描述，未覆盖' },
    ])
  })

  it('多镜头时空运镜和已写运镜都进 skipped（按 y 升序）', () => {
    const input = canvasOf(
      shot('late', { y: 100, video: { prompt: '' }, audio: null }),
      shot('early', { y: 20, video: { prompt: '推近' }, audio: null }),
    )

    const result = run(input, { kind: 'fill_motion' })

    expect(changesOf(result)).toEqual([])
    expect(skippedOf(result).map((one) => one.nodeId)).toEqual(['vid-early', 'vid-late'])
  })

  it('没有输入可填，空画布也返回 ok:true（契约没给失败出口）', () => {
    const result = run({ nodes: [], edges: [], groups: [] }, { kind: 'fill_motion' })
    expect(result).toEqual({ ok: true, changes: [], skipped: [] })
  })
})

describe('fill_context：追加统一设定，幂等且不超上限', () => {
  it('在提示词末尾追加标记与正文', () => {
    const input = canvasOf(imageOnly('a', { prompt: '雨夜街头，她停下' }))

    const result = run(input, { kind: 'fill_context', context: '民国上海，胶片质感' })

    const change = firstChange(result)
    expect(change.nodeId).toBe('img-a')
    expect(promptOf(change)).toBe('雨夜街头，她停下\n\n【统一设定】\n民国上海，胶片质感')
    expect(Object.keys(change.patch)).toEqual(['prompt'])
    expect(change.note).toContain('统一设定')
  })

  it('正文前后的空白被 trim，不会写进提示词', () => {
    const input = canvasOf(imageOnly('a', { prompt: '开场' }))

    const change = firstChange(run(input, { kind: 'fill_context', context: '  民国上海  ' }))

    expect(promptOf(change)).toBe('开场\n\n【统一设定】\n民国上海')
  })

  it('已含标记的进 skipped，不重复追加', () => {
    const prompt = `雨夜\n\n${CONTEXT_MARK}\n民国上海`
    const input = canvasOf(imageOnly('a', { prompt }))

    const result = run(input, { kind: 'fill_context', context: '民国上海' })

    expect(changesOf(result)).toEqual([])
    expect(skippedOf(result)[0]?.reason).toBe('提示词里已经有统一设定，未重复追加')
  })

  it('幂等：同一 context 应用两次，第二次全进 skipped', () => {
    const first = run(canvasOf(imageOnly('a', { prompt: '开场' })), {
      kind: 'fill_context',
      context: '民国上海',
    })
    const applied = promptOf(firstChange(first))

    // 把第一次的结果当成画布现在的样子，再点一次同一个按钮
    const second = run(canvasOf(imageOnly('a', { prompt: applied })), {
      kind: 'fill_context',
      context: '民国上海',
    })

    expect(changesOf(second)).toEqual([])
    expect(skippedOf(second)).toHaveLength(1)
  })

  it('空白 context 整体失败，一个节点都不改', () => {
    const input = canvasOf(imageOnly('a', { prompt: '开场' }))

    const result = run(input, { kind: 'fill_context', context: '   ' })

    expect(failureOf(result)).toBe('统一设定是空的，先写一句再统一')
  })

  it('码点边界：追加后正好 4000 字通过', () => {
    // 前缀（两个换行 + 标记 + 一个换行）占用码点，正文补齐到上限
    const prefix = `\n\n${CONTEXT_MARK}\n`
    const room = PARAM_PROMPT_MAX - textLength(prefix)
    const exact = '🎬'.repeat(room)
    // 先证明这个字符串的 String.length 已经是 2n —— 用 length 判上限会误判
    expect(exact.length).toBe(room * 2)

    const result = run(canvasOf(imageOnly('a', { prompt: '' })), {
      kind: 'fill_context',
      context: exact,
    })

    const change = firstChange(result)
    expect(textLength(promptOf(change))).toBe(PARAM_PROMPT_MAX)
  })

  it('码点边界：追加后 4001 字进 skipped 并说明会超上限', () => {
    const prefix = `\n\n${CONTEXT_MARK}\n`
    const room = PARAM_PROMPT_MAX - textLength(prefix)
    const over = '🎬'.repeat(room + 1)
    expect(over.length).toBe((room + 1) * 2)

    const result = run(canvasOf(imageOnly('a', { prompt: '' })), {
      kind: 'fill_context',
      context: over,
    })

    expect(changesOf(result)).toEqual([])
    const skipped = skippedOf(result)[0]
    expect(skipped?.reason).toContain(String(PARAM_PROMPT_MAX))
    expect(skipped?.reason).toContain(String(PARAM_PROMPT_MAX + 1))
  })

  it('只追加、不截断：超限节点保持原样', () => {
    const prefix = `\n\n${CONTEXT_MARK}\n`
    const room = PARAM_PROMPT_MAX - textLength(prefix)
    const input = canvasOf(imageOnly('a', { prompt: '' }))

    run(input, { kind: 'fill_context', context: '🎬'.repeat(room + 1) })

    // 纯函数：入参一个字符都没变
    expect(input.nodes[0]?.data.prompt).toBe('')
  })
})

describe('unify_voice：只改音频节点，台词不碰', () => {
  it('音色不同时写入目标音色，台词与参考图不在 patch 里', () => {
    const input = canvasOf(shot('a', { video: null, audio: { prompt: '她的独白', voice: 'old' } }))

    const result = run(input, { kind: 'unify_voice', voice: 'female-warm' })

    const change = firstChange(result)
    expect(change.nodeId).toBe('aud-a')
    expect(change.patch).toEqual({ voice: 'female-warm' })
    expect(skippedOf(result)).toEqual([])
  })

  it('已等于目标音色的进 skipped', () => {
    const input = canvasOf(shot('a', { video: null, audio: { voice: 'female-warm' } }))

    const result = run(input, { kind: 'unify_voice', voice: 'female-warm' })

    expect(changesOf(result)).toEqual([])
    expect(skippedOf(result)[0]?.reason).toBe('音色已经是这个')
  })

  it('没选音色整体失败：不替用户猜一个', () => {
    const input = canvasOf(shot('a', { video: null, audio: { voice: 'old' } }))

    const result = run(input, { kind: 'unify_voice', voice: '' })

    expect(failureOf(result)).toBe('还没有选音色，先选一个再统一')
  })
})

describe('unify_refs：只统一镜头内的图片，超过上限整体失败', () => {
  it('参考图不一致时整组写入同一份列表', () => {
    const input = canvasOf(
      imageOnly('a', { refAssetIds: ['r1'] }),
      imageOnly('b', { refAssetIds: [] }, 200),
    )

    const result = run(input, { kind: 'unify_refs', refAssetIds: ['r1', 'r2'] })

    const changes = changesOf(result)
    expect(changes.map((one) => one.nodeId)).toEqual(['img-a', 'img-b'])
    expect(changes.map((one) => one.patch.refAssetIds)).toEqual([
      ['r1', 'r2'],
      ['r1', 'r2'],
    ])
    expect(skippedOf(result)).toEqual([])
  })

  it('已与目标完全一致（同序同内容）的进 skipped', () => {
    const input = canvasOf(imageOnly('a', { refAssetIds: ['r1', 'r2'] }))

    const result = run(input, { kind: 'unify_refs', refAssetIds: ['r1', 'r2'] })

    expect(changesOf(result)).toEqual([])
    expect(skippedOf(result)[0]?.reason).toBe('参考图已经一致，未重复写入')
  })

  it('顺序不同算不一致，要写（顺序决定每张图扮演谁）', () => {
    const input = canvasOf(imageOnly('a', { refAssetIds: ['r1', 'r2'] }))

    const result = run(input, { kind: 'unify_refs', refAssetIds: ['r2', 'r1'] })

    const change = firstChange(result)
    expect(change.patch.refAssetIds).toEqual(['r2', 'r1'])
    expect(skippedOf(result)).toEqual([])
  })

  it('正好 3 张（上限）放行', () => {
    const input = canvasOf(imageOnly('a', { refAssetIds: [] }))

    const result = run(input, { kind: 'unify_refs', refAssetIds: ['r1', 'r2', 'r3'] })

    expect(firstChange(result).patch.refAssetIds).toHaveLength(PARAM_REFS_MAX)
  })

  it('超过 3 张整体失败：说清给了几张，不静默裁剪', () => {
    const input = canvasOf(
      imageOnly('a', { refAssetIds: ['r1'] }),
      imageOnly('b', { refAssetIds: [] }, 200),
    )

    const result = run(input, { kind: 'unify_refs', refAssetIds: ['r1', 'r2', 'r3', 'r4'] })

    const reason = failureOf(result)
    expect(reason).toContain(String(PARAM_REFS_MAX))
    expect(reason).toContain('4')
    // 整体失败 → 一个节点都不改（不是"前 3 个先干着"）
    expect(result.ok).toBe(false)
  })

  it('目标为空列表 = 清空参考图，也算一次真实改动', () => {
    const input = canvasOf(imageOnly('a', { refAssetIds: ['r1'] }))

    const change = firstChange(run(input, { kind: 'unify_refs', refAssetIds: [] }))

    expect(change.patch.refAssetIds).toEqual([])
    expect(change.note).toBe('清空参考图')
  })
})

/**
 * 镜头外的节点一律不参与。这里刻意放三种"不该被碰"的节点：
 * 未成组图片、未成组音频、以及被 `deriveRows` 整组跳过的分组（2 张图）。
 */
function looseCanvas() {
  const standard = shot('a', { image: { prompt: '' } })
  const bad = {
    nodes: [
      node('img-bad1', 'image', { prompt: '' }),
      node('img-bad2', 'image', { prompt: '' }),
      node('vid-bad', 'video', { prompt: '' }),
    ],
    group: group('g-bad', ['img-bad1', 'img-bad2', 'vid-bad']),
  }
  const loose = [
    node('img-loose', 'image', { prompt: '', refAssetIds: ['x'] }),
    node('aud-loose', 'audio', { prompt: '没人认领的台词' }),
  ]
  return {
    nodes: [...standard.nodes, ...bad.nodes, ...loose],
    edges: [...standard.edges, edge('img-bad1', 'vid-bad')],
    groups: [standard.group, bad.group],
  }
}

describe('镜头外节点不参与', () => {
  it('fill_motion 不碰未成组/被跳过分组里的视频节点（空运镜也只 skip）', () => {
    const result = run(looseCanvas(), { kind: 'fill_motion' })

    expect(changesOf(result)).toEqual([])
    expect(skippedOf(result).map((one) => one.nodeId)).toEqual(['vid-a'])
  })

  it('fill_context 不碰未成组图片与被跳过分组的图片', () => {
    const result = run(looseCanvas(), { kind: 'fill_context', context: '民国上海' })

    expect(changesOf(result).map((one) => one.nodeId)).toEqual(['img-a'])
  })

  it('unify_voice 不碰未成组音频节点', () => {
    const result = run(looseCanvas(), { kind: 'unify_voice', voice: 'female-warm' })

    expect(changesOf(result).map((one) => one.nodeId)).toEqual(['aud-a'])
  })

  it('unify_refs 不碰未成组图片（它们各自有自己的一套参考图）', () => {
    const result = run(looseCanvas(), { kind: 'unify_refs', refAssetIds: ['r1'] })

    const ids = changesOf(result).map((one) => one.nodeId)
    expect(ids).toEqual(['img-a'])
    expect(ids).not.toContain('img-loose')
    expect(ids).not.toContain('img-bad1')
  })
})

describe('纯函数性', () => {
  it('冻结的画布输入可以照常计算，且一个字节都没被改写', () => {
    const input = deepFreeze(canvasOf(imageOnly('a', { prompt: '开场', refAssetIds: ['old'] })))
    const before = JSON.stringify(input)

    const result = run(input, { kind: 'unify_refs', refAssetIds: ['r1', 'r2'] })

    expect(changesOf(result)).toHaveLength(1)
    expect(JSON.stringify(input)).toBe(before)
    expect(Object.isFrozen(input.nodes)).toBe(true)
  })

  it('写进 patch 的参考图是副本：改输出不会污染调用方的列表', () => {
    const refs = ['r1', 'r2']
    const input = deepFreeze(canvasOf(imageOnly('a', { refAssetIds: [] })))

    const change = firstChange(run(input, { kind: 'unify_refs', refAssetIds: refs }))
    expect(change.patch.refAssetIds).not.toBe(refs)
    change.patch.refAssetIds?.push('r3')
    expect(refs).toEqual(['r1', 'r2'])
  })

  it('同一份输入跑两次结果完全相同（顺序稳定）', () => {
    const input = canvasOf(
      imageOnly('b', { prompt: '' }, 200),
      imageOnly('a', { prompt: '' }, 100),
    )
    const request: FixRequest = { kind: 'fill_context', context: '民国上海' }

    expect(run(input, request)).toEqual(run(input, request))
  })
})
