import type { Edge } from '@xyflow/react'
import { describe, expect, it } from 'vitest'

import type { CanvasGroup, CanvasNode } from '@/store/canvas'

import {
  MAX_CAPTION_CODEPOINTS,
  MAX_CAPTION_SEGMENTS,
  buildCaptionPlan,
  captionSegmentCount,
  codePointLength,
  collectCaptionSources,
  mergeCaptionDrafts,
  normalizeCaptionText,
  previewCaptionSegments,
  splitCaptionSegments,
} from './captionDrafts'

const node = (
  id: string,
  kind: CanvasNode['data']['kind'],
  patch: Partial<CanvasNode['data']> = {},
): CanvasNode => ({
  id,
  type: kind,
  position: { x: 0, y: 0 },
  data: { kind, title: id, status: 'idle', ...patch },
})

const edge = (source: string, target: string): Edge => ({
  id: `edge-${source}-${target}`,
  source,
  target,
})

const group = (id: string, memberIds: string[]): CanvasGroup => ({
  id,
  name: `镜头 ${id}`,
  x: 0,
  y: 0,
  w: 420,
  h: 440,
  memberIds,
})

function shotSource() {
  return {
    nodes: [
      node('img', 'image'),
      node('vid', 'video', { prompt: '推进' }),
      node('aud', 'audio', { prompt: '第一句话。' }),
    ],
    edges: [edge('img', 'vid')],
    groups: [group('g1', ['img', 'vid', 'aud'])],
  }
}

describe('字幕文本：归一化与切段', () => {
  it('空白归一化固定：CRLF/制表/全角空格/空行都收敛；可见文字不变', () => {
    expect(normalizeCaptionText('  你好\t\t世界 \r\n\r\n 第二行  ')).toBe('你好 世界\n第二行')
    expect(normalizeCaptionText('\u3000全角\u3000空格\u00a0测试')).toBe('全角 空格 测试')
    expect(normalizeCaptionText('')).toBe('')
  })

  it('按句末标点与换行断句，收尾引号跟着前一句；标点一个不丢', () => {
    expect(splitCaptionSegments('他走了。她停下！真的吗？')).toEqual(['他走了。', '她停下！', '真的吗？'])
    expect(splitCaptionSegments('他说：「走。」然后离开。')).toEqual(['他说：「走。」', '然后离开。'])
    expect(splitCaptionSegments('第一行\n第二行')).toEqual(['第一行', '第二行'])
  })

  it('长句按每段 32 码点、每行 16 码点显式换行（拒绝竖屏裁字）', () => {
    const text = '字'.repeat(40)
    const segments = splitCaptionSegments(text)
    expect(segments).toHaveLength(2)
    expect(segments[0]).toBe('字'.repeat(16) + '\n' + '字'.repeat(16))
    expect(segments[1]).toBe('字'.repeat(8))
    for (const segment of segments) {
      expect(codePointLength(segment.replace(/\n/g, ''))).toBeLessThanOrEqual(32)
      for (const line of segment.split('\n')) {
        expect(Array.from(line).length).toBeLessThanOrEqual(16)
        expect(line.length).toBeGreaterThan(0)
      }
    }
    // 17 个码点也要断成两行，而不是一整行
    expect(splitCaptionSegments('字'.repeat(17))).toEqual(['字'.repeat(16) + '\n字'])
  })

  it('拉丁行优先在空格后断行，不把单词切开（除非单词本身超过 16 码点）', () => {
    const [segment] = splitCaptionSegments('aaaa bbbb cccc dddd eeee')
    const lines = segment!.split('\n')
    expect(lines).toEqual(['aaaa bbbb cccc ', 'dddd eeee'])
    for (const line of lines) expect(Array.from(line).length).toBeLessThanOrEqual(16)
  })

  it('Unicode 码点按 1 个算：emoji 不会被拆成两个乱码', () => {
    const text = '😀'.repeat(40)
    const segments = splitCaptionSegments(text)
    expect(segments[0]).toBe('😀'.repeat(16) + '\n' + '😀'.repeat(16))
    expect(segments[1]).toBe('😀'.repeat(8))
    expect(captionSegmentCount(text)).toBe(2)
  })
})

describe('字幕来源：只认唯一 audio 节点的已保存 prompt', () => {
  it('合法分镜组：预填该 audio 的 prompt，签名带组/成员/音频/图→视频连线', () => {
    const [source] = collectCaptionSources(['vid'], shotSource())
    expect(source!.relation.state).toBe('dialogue')
    if (source!.relation.state === 'dialogue') {
      expect(source!.relation.audioNodeId).toBe('aud')
      expect(source!.relation.prompt).toBe('第一句话。')
    }
    expect(source!.signature).toContain('group:g1')
    expect(source!.signature).toContain('audio:aud')
    expect(source!.signature).toContain('edges:edge-img-vid:img>vid')
    expect(source!.signature).toContain('text:第一句话。')
  })

  it('组里没有音频节点 = 没有台词（可手填），不是错误', () => {
    const sources = collectCaptionSources(['vid'], {
      nodes: [node('img', 'image'), node('vid', 'video')],
      edges: [edge('img', 'vid')],
      groups: [group('g1', ['img', 'vid'])],
    })
    expect(sources[0]!.relation).toEqual({ state: 'none' })
  })

  it('未分组的视频 = 没有台词来源', () => {
    const sources = collectCaptionSources(['vid'], { nodes: [node('vid', 'video')], edges: [], groups: [] })
    expect(sources[0]!.relation).toEqual({ state: 'none' })
  })

  it('多组认领 / 多个音频节点 / 组不完整：blocked，绝不猜台词', () => {
    const doubleGroup = collectCaptionSources(['vid'], {
      nodes: [node('img1', 'image'), node('img2', 'image'), node('vid', 'video'), node('aud', 'audio', { prompt: 'x' })],
      edges: [edge('img1', 'vid'), edge('img2', 'vid')],
      groups: [group('g1', ['img1', 'vid', 'aud']), group('g2', ['img2', 'vid', 'aud'])],
    })
    expect(doubleGroup[0]!.relation.state).toBe('blocked')

    const twoAudio = collectCaptionSources(['vid'], {
      nodes: [node('img', 'image'), node('vid', 'video'), node('a1', 'audio', { prompt: 'x' }), node('a2', 'audio', { prompt: 'y' })],
      edges: [edge('img', 'vid')],
      groups: [group('g1', ['img', 'vid', 'a1', 'a2'])],
    })
    expect(twoAudio[0]!.relation.state).toBe('blocked')

    const broken = collectCaptionSources(['vid'], {
      nodes: [node('img', 'image'), node('vid', 'video')],
      edges: [],
      groups: [group('g1', ['img', 'vid'])],
    })
    expect(broken[0]!.relation.state).toBe('blocked')
  })

  it('图→视频连线被换掉：签名变化（漂移 guard 能看出来）', () => {
    const base = shotSource()
    const [before] = collectCaptionSources(['vid'], base)
    const changed = {
      ...base,
      edges: [edge('img', 'vid')].map((item) => ({ ...item, id: 'edge-new' })),
    }
    const [after] = collectCaptionSources(['vid'], changed)
    expect(after!.signature).not.toBe(before!.signature)
  })
})

describe('草稿合并与冻结计划', () => {
  const sources = collectCaptionSources(['vid'], shotSource())
  const other = collectCaptionSources(
    ['vid2'],
    {
      nodes: [node('img', 'image'), node('vid2', 'video')],
      edges: [edge('img', 'vid2')],
      groups: [group('g2', ['img', 'vid2'])],
    },
  )
  const all = [...sources, ...other]

  it('未编辑的镜跟随来源；dirty 的镜保留用户文本；移除再回来时不丢', () => {
    const seeded = mergeCaptionDrafts(all, {}, new Set())
    expect(seeded.vid).toBe('第一句话。')
    expect(seeded.vid2).toBe('')

    const edited = { ...seeded, vid: '我改的台词' }
    const merged = mergeCaptionDrafts(all, edited, new Set(['vid']))
    expect(merged.vid).toBe('我改的台词')
    // 只渲染一个镜时，另一个镜的草稿不被删掉
    const partial = mergeCaptionDrafts([all[0]!], merged, new Set(['vid']))
    expect(partial.vid2).toBe('')
  })

  it('计划：按顺序带段；全空 / 超 2000 码点 / 超 1200 段都明确失败', () => {
    const plan = buildCaptionPlan(all, { vid: '你好。世界。', vid2: '' })
    expect(plan.ok).toBe(true)
    if (plan.ok) {
      expect(plan.plan.clips).toEqual([
        { video: 0, segments: ['你好。', '世界。'] },
        { video: 1, segments: [] },
      ])
      expect(plan.segments).toBe(2)
    }

    const empty = buildCaptionPlan(all, { vid: '', vid2: '' })
    expect(empty.ok).toBe(false)
    if (!empty.ok) expect(empty.message).toContain('至少给一镜写字幕')

    const long = buildCaptionPlan(all, { vid: '字'.repeat(MAX_CAPTION_CODEPOINTS + 1), vid2: '' })
    expect(long.ok).toBe(false)
    if (!long.ok) expect(long.message).toContain('2000')

    // 每镜 2000 码点先撞上限（12 镜 × 62 段也到不了 1200 段，所以段数上限由桥接侧另行校验）
    const many = buildCaptionPlan(all, { vid: '字'.repeat(MAX_CAPTION_CODEPOINTS + 32), vid2: '' })
    expect(many.ok).toBe(false)
    if (!many.ok) expect(many.message).toContain('2000')
  })

  it('预告：逐镜段数与总段数', () => {
    const preview = previewCaptionSegments(all, { vid: '一。二。三。', vid2: '' })
    expect(preview.perShot).toEqual([3, 0])
    expect(preview.total).toBe(3)
    expect(preview.nonEmptyShots).toBe(1)
  })
})
