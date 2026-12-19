import { describe, expect, it } from 'vitest'

import type { ModelDto } from '@/api/client'

import {
  MAX_SHOTS,
  MAX_SHOT_MOTION,
  MAX_SHOT_PROMPT,
  MAX_SHOT_TITLE,
  INVALID_STORYBOARD_REF_BLOCKER,
  MAX_STORYBOARD_CONTEXT,
  MAX_STORYBOARD_REFS,
  MAX_STORYBOARD_SCRIPT,
  DEFAULT_STORYBOARD_MOTION,
  buildStoryboardGraph,
  normalizeStoryboardRefs,
  parseStoryboardScript,
  planStoryboard,
  textLength,
  type StoryboardForm,
  type StoryboardShot,
} from './planner'

export const imageModel = (patch: Partial<ModelDto> = {}): ModelDto => ({
  id: 'img-1', provider: 'p1', provider_name: '供应商甲', display_name: '图片模型',
  kind: 'image', credit_rate: 120, supports_reference: false, is_free: false, ...patch,
})

export const videoModel = (patch: Partial<ModelDto> = {}): ModelDto => ({
  id: 'vid-1', provider: 'p1', provider_name: '供应商甲', display_name: '视频模型',
  kind: 'video', credit_rate: 300, supports_reference: true, is_free: false, ...patch,
})

const shot = (patch: Partial<StoryboardShot> = {}): StoryboardShot => ({
  id: `s-${Math.random().toString(36).slice(2, 8)}`,
  title: '特写',
  prompt: '她推门进来，雨水从发梢滴下',
  motion: '镜头缓慢横移',
  ...patch,
})

function form(patch: Partial<StoryboardForm> = {}): StoryboardForm {
  return {
    script: '',
    context: '',
    mode: 'image',
    imageModelId: 'img-1',
    videoModelId: '',
    shots: [shot()],
    ...patch,
  }
}

let seq = 0
const newId = (kind: string) => `${kind}-${++seq}`

describe('按空行整理脚本（真实本地规则，不调用模型）', () => {
  it('CRLF 与多空行都归一，段内换行与原文一字不改', () => {
    const script = '雨夜的巷口，她停下脚步\r\n把伞收了起来\r\n\r\n\r\n  他抬头看她  \r\n\r\n\r\n门开了\r\n'
    const result = parseStoryboardScript(script)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.shots.map((s) => s.prompt)).toEqual([
      '雨夜的巷口，她停下脚步\n把伞收了起来',
      '他抬头看她',
      '门开了',
    ])
    // 标题按顺序自动编号，运动留空由计划补默认值
    expect(result.shots.map((s) => s.title)).toEqual(['镜头 01', '镜头 02', '镜头 03'])
    expect(result.shots.map((s) => s.motion)).toEqual(['', '', ''])
    // id 各不相同，便于窗口里稳定排序
    expect(new Set(result.shots.map((s) => s.id)).size).toBe(3)
  })

  it('只有空白/空行的脚本直接失败，不产出空镜头', () => {
    for (const blank of ['', '   ', '\n\n\n', '\r\n\r\n']) {
      const result = parseStoryboardScript(blank)
      expect(result.ok).toBe(false)
      if (result.ok) return
      expect(result.message).toContain('没有可分镜')
    }
  })

  it('超过 12 段整批失败：不截断、不丢段落', () => {
    const paragraphs = Array.from({ length: MAX_SHOTS + 1 }, (_, i) => `第 ${i + 1} 个镜头`)
    const result = parseStoryboardScript(paragraphs.join('\n\n'))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.message).toContain('13')
    expect(result.message).toContain(String(MAX_SHOTS))
    // 提示里不能出现"已截断"这类谎话：失败就是一段都没用
    expect(result.message).toContain('未做任何修改')
  })

  it('脚本超过 6000 字整批失败，不悄悄截断', () => {
    const long = '甲'.repeat(MAX_STORYBOARD_SCRIPT + 1)
    const result = parseStoryboardScript(long)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.message).toContain(String(MAX_STORYBOARD_SCRIPT))

    // 边界内仍然可用（按 trim 后长度判定）
    const ok = parseStoryboardScript(`  ${'甲'.repeat(MAX_STORYBOARD_SCRIPT)}  `)
    expect(ok.ok).toBe(true)
  })

  it('中文标点、引号、emoji 原样保留，不做任何改写', () => {
    const text = '她说：“别走。”—— 然后🎬笑了'
    const result = parseStoryboardScript(text)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.shots[0].prompt).toBe(text)
  })
})

describe('计划校验：模型 UID、能力、长度都不许自动降级', () => {
  it('图片模型必须显式选，缺了直接拦', () => {
    const plan = planStoryboard(form({ imageModelId: '' }), [imageModel()])
    expect(plan.ok).toBe(false)
    expect(plan.blockers.join()).toContain('请选择图片模型')
    expect(plan.shots).toEqual([])
    expect(plan.nodeCount).toBe(0)
  })

  it('同 id 不同 uid 的供应商不能互相顶替', () => {
    const catalog = [
      imageModel({ uid: 'uid-a', provider: 'p1', provider_name: '供应商甲' }),
      imageModel({ uid: 'uid-b', provider: 'p2', provider_name: '供应商乙', credit_rate: 999 }),
    ]
    const picked = planStoryboard(form({ imageModelId: 'uid-b' }), catalog)
    expect(picked.ok).toBe(true)
    expect(picked.shots[0].image.modelId).toBe('uid-b')
    // 只按 id 选会命中甲，这里必须报下架，绝不替换成另一条
    const byId = planStoryboard(form({ imageModelId: 'img-1' }), catalog)
    expect(byId.ok).toBe(false)
    expect(byId.blockers.join()).toContain('已下架')
  })

  it('图片+视频必须选支持参考图的视频模型', () => {
    const noRef = planStoryboard(
      form({ mode: 'image-video', videoModelId: 'vid-1' }),
      [imageModel(), videoModel({ supports_reference: false })],
    )
    expect(noRef.ok).toBe(false)
    expect(noRef.blockers.join()).toContain('不支持参考图')

    const noVideo = planStoryboard(form({ mode: 'image-video', videoModelId: '' }), [imageModel()])
    expect(noVideo.ok).toBe(false)
    expect(noVideo.blockers.join()).toContain('请选择视频模型')

    const kindMismatch = planStoryboard(
      form({ mode: 'image-video', videoModelId: 'img-1' }),
      [imageModel({ supports_reference: true })],
    )
    expect(kindMismatch.ok).toBe(false)
    expect(kindMismatch.blockers.join()).toContain('类型不匹配')
  })

  it('标题/画面/运动/统一设定超限逐个拦截，不截断', () => {
    const cases: Array<[Partial<StoryboardForm>, string]> = [
      [{ context: '乙'.repeat(MAX_STORYBOARD_CONTEXT + 1) }, '统一画面设定'],
      [{ shots: [shot({ title: '丙'.repeat(MAX_SHOT_TITLE + 1) })] }, '标题'],
      [{ shots: [shot({ prompt: '丁'.repeat(MAX_SHOT_PROMPT + 1) })] }, '画面描述'],
      [{ shots: [shot({ motion: '戊'.repeat(MAX_SHOT_MOTION + 1) })] }, '运动描述'],
    ]
    for (const [patch, hint] of cases) {
      const plan = planStoryboard(form(patch), [imageModel()])
      expect(plan.ok).toBe(false)
      expect(plan.blockers.join()).toContain(hint)
      expect(plan.shots).toEqual([])
    }
  })

  it('空画面、0 个镜头、超过 12 个镜头都拦下', () => {
    const empty = planStoryboard(form({ shots: [shot({ prompt: '   ' })] }), [imageModel()])
    expect(empty.ok).toBe(false)
    expect(empty.blockers.join()).toContain('缺少画面描述')

    const none = planStoryboard(form({ shots: [] }), [imageModel()])
    expect(none.ok).toBe(false)
    expect(none.blockers.join()).toContain('没有可插入的镜头')

    const many = Array.from({ length: MAX_SHOTS + 1 }, () => shot())
    const tooMany = planStoryboard(form({ shots: many }), [imageModel()])
    expect(tooMany.ok).toBe(false)
    expect(tooMany.blockers.join()).toContain(`最多 ${MAX_SHOTS}`)
  })

  it('统一设定写进每个图片 prompt；视频 prompt 用运动描述，空则用固定默认', () => {
    const plan = planStoryboard(
      form({
        mode: 'image-video',
        context: '主角小满，民国巷口，胶片颗粒感',
        videoModelId: 'vid-1',
        shots: [shot({ prompt: '她推门进来', motion: '' }), shot({ prompt: '他抬头', motion: '镜头下摇' })],
      }),
      [imageModel(), videoModel()],
    )
    expect(plan.ok).toBe(true)
    for (const planned of plan.shots) {
      expect(planned.image.prompt).toContain('主角小满，民国巷口，胶片颗粒感')
    }
    expect(plan.shots[0].image.prompt).toContain('她推门进来')
    expect(plan.shots[0].video?.prompt).toBe(DEFAULT_STORYBOARD_MOTION)
    expect(plan.shots[1].video?.prompt).toBe('镜头下摇')
    expect(plan.nodeCount).toBe(4)
    expect(plan.edgeCount).toBe(2)
  })

  it('图片模式的运动描述不参与建图，也不产生视频节点', () => {
    const plan = planStoryboard(form({ shots: [shot({ motion: '镜头推进' }), shot()] }), [imageModel()])
    expect(plan.ok).toBe(true)
    expect(plan.nodeCount).toBe(2)
    expect(plan.edgeCount).toBe(0)
    for (const planned of plan.shots) expect(planned.video).toBeUndefined()
  })

  it('费用按模型类别逐条给出，免费与付费钱包不合并', () => {
    const plan = planStoryboard(
      form({
        mode: 'image-video',
        imageModelId: 'uid-img',
        videoModelId: 'uid-vid',
        shots: [shot(), shot()],
      }),
      [
        imageModel({ uid: 'uid-img', credit_rate: 120 }),
        videoModel({ uid: 'uid-vid', is_free: true, free_credit_rate: 2 }),
      ],
    )
    expect(plan.ok).toBe(true)
    expect(plan.prices).toHaveLength(2)
    const imagePrice = plan.prices.find((p) => p.kind === 'image')
    const videoPrice = plan.prices.find((p) => p.kind === 'video')
    expect(imagePrice?.modelId).toBe('uid-img')
    expect(imagePrice?.count).toBe(2)
    expect(imagePrice?.note.label).toBe('120 付费积分/次')
    expect(videoPrice?.note.label).toBe('2 免费积分/次')
    // 两类分开计价，没有任何"合计"字段
    expect(Object.keys(imagePrice!.note)).not.toContain('total')
  })
})

describe('长度按 Unicode 码点计（与服务端 Python len 同一口径）', () => {
  it('textLength 把 emoji 计为 1 个字', () => {
    expect(textLength('🎬')).toBe(1)
    expect(textLength('镜头🎬')).toBe(3)
    // UTF-16 长度会把 emoji 算成 2，这正是要避免的口径
    expect('🎬'.length).toBe(2)
    expect(textLength('')).toBe(0)
  })

  it('40 个 emoji 的标题/画面/运动都通过，41 个被拦下', () => {
    const ok = planStoryboard(
      form({ shots: [shot({ title: '🎬'.repeat(40), prompt: '🎥'.repeat(40), motion: '🎞'.repeat(40) })] }),
      [imageModel()],
    )
    expect(ok.ok).toBe(true)
    expect(ok.shots[0].label).toContain('🎬'.repeat(40))

    for (const patch of [
      { title: '🎬'.repeat(MAX_SHOT_TITLE + 1) },
      { prompt: '🎥'.repeat(MAX_SHOT_PROMPT + 1) },
      { motion: '🎞'.repeat(MAX_SHOT_MOTION + 1) },
    ]) {
      const plan = planStoryboard(form({ shots: [shot(patch)] }), [imageModel()])
      expect(plan.ok).toBe(false)
    }
  })

  it('脚本 6000 个 emoji 可整理，6001 个拒绝（不按 UTF-16 提前误杀）', () => {
    const ok = parseStoryboardScript('🎬'.repeat(MAX_STORYBOARD_SCRIPT))
    expect(ok.ok).toBe(true)
    if (!ok.ok) return
    expect(textLength(ok.shots[0].prompt)).toBe(MAX_STORYBOARD_SCRIPT)

    const tooLong = parseStoryboardScript('🎬'.repeat(MAX_STORYBOARD_SCRIPT + 1))
    expect(tooLong.ok).toBe(false)
  })
})

describe('建图：每镜头一个分组，组内图片→视频', () => {
  const origin = { x: 100, y: 200 }

  it('图片模式：两镜头 2 节点 0 连线 2 分组，成员与标题来自当前顺序', () => {
    const plan = planStoryboard(
      form({
        imageModelId: 'uid-img',
        shots: [shot({ title: '镜头 01', prompt: '第一个画面' }), shot({ title: '雨夜', prompt: '第二个画面' })],
      }),
      [imageModel({ uid: 'uid-img' })],
    )
    expect(plan.ok).toBe(true)
    seq = 0
    const graph = buildStoryboardGraph(plan, origin, newId)
    expect(graph.nodes).toHaveLength(2)
    expect(graph.edges).toHaveLength(0)
    expect(graph.groups).toHaveLength(2)

    const [first, second] = graph.nodes
    // 第一镜头标题仍是自动编号，按"镜头 01"呈现；第二个是用户改过的标题
    expect(first.title).toBe('镜头 01')
    expect(second.title).toBe('镜头 02 · 雨夜')
    expect(first.kind).toBe('image')
    expect(first.params?.model_id).toBe('uid-img')
    expect(first.x).toBe(100)
    expect(first.y).toBe(200)
    expect(second.y).toBe(200 + 560)

    expect(graph.groups.map((g) => g.member_ids)).toEqual([[first.id], [second.id]])
    expect(graph.groups[0].name).toBe('镜头 01')
    // 组初值：留白 32、初始高度 484（渲染由既有成员测量更新，不改渲染器）
    expect(graph.groups[0]).toMatchObject({ x: 100 - 32, y: 200 - 32, w: 414, h: 484 })
  })

  it('图片+视频：两镜头 4 节点 2 连线 2 分组，连线只在组内', () => {
    const plan = planStoryboard(
      form({
        mode: 'image-video',
        imageModelId: 'uid-img',
        videoModelId: 'uid-vid',
        shots: [shot(), shot()],
      }),
      [imageModel({ uid: 'uid-img' }), videoModel({ uid: 'uid-vid' })],
    )
    expect(plan.ok).toBe(true)
    seq = 0
    const graph = buildStoryboardGraph(plan, origin, newId)
    expect(graph.nodes.map((n) => n.kind)).toEqual(['image', 'video', 'image', 'video'])
    expect(graph.edges).toHaveLength(2)
    expect(graph.groups).toHaveLength(2)

    const [img1, vid1, img2, vid2] = graph.nodes
    expect(graph.edges).toEqual([
      { id: `edge-${img1.id}-${vid1.id}`, source: img1.id, target: vid1.id },
      { id: `edge-${img2.id}-${vid2.id}`, source: img2.id, target: vid2.id },
    ])
    // 列距 420，不同镜头不同行；没有跨镜头连线
    expect(vid1.x).toBe(img1.x + 420)
    expect(img2.y).toBe(img1.y + 560)
    expect(graph.groups.map((g) => g.member_ids)).toEqual([[img1.id, vid1.id], [img2.id, vid2.id]])
    expect(graph.groups[0].w).toBe(834)
    expect(vid1.params?.model_id).toBe('uid-vid')
    expect(vid1.title).toBe(`${img1.title}（视频）`)
  })

  it('无效计划不产出半张图', () => {
    const bad = planStoryboard(form({ imageModelId: '' }), [])
    expect(bad.ok).toBe(false)
    expect(buildStoryboardGraph(bad, origin, newId)).toEqual({ nodes: [], edges: [], groups: [] })
  })
})

/** R4：一张共用角色参考图，绑定本批所有图片镜头（真实 assets.id 是 UUID） */
const REF_UUID = '3f7c5a10-2b4d-4f8e-9a1c-5d6e7f8a9b0c'

describe('角色参考图：共用一张图绑定所有图片镜头', () => {
  it('无图旧 form 照旧：节点参数不带 ref_asset_ids', () => {
    const plan = planStoryboard(form({ imageModelId: 'img-1' }), [imageModel()])
    expect(plan.ok).toBe(true)
    seq = 0
    const graph = buildStoryboardGraph(plan, { x: 0, y: 0 }, newId)
    for (const node of graph.nodes) {
      expect(node.params?.ref_asset_ids).toBeUndefined()
    }
  })

  it('有图：两个 image 节点写同一个 ref_asset_ids，video 不写手动参考，仍是 4 节点 2 边 2 组', () => {
    const plan = planStoryboard(
      form({
        mode: 'image-video',
        imageModelId: 'uid-img',
        videoModelId: 'uid-vid',
        referenceAssetId: REF_UUID,
        shots: [shot(), shot()],
      }),
      [imageModel({ uid: 'uid-img', supports_reference: true }), videoModel({ uid: 'uid-vid' })],
    )
    expect(plan.ok).toBe(true)
    expect(plan.nodeCount).toBe(4)
    expect(plan.edgeCount).toBe(2)

    seq = 0
    const graph = buildStoryboardGraph(plan, { x: 0, y: 0 }, newId)
    expect(graph.nodes.map((node) => node.kind)).toEqual(['image', 'video', 'image', 'video'])
    expect(graph.edges).toHaveLength(2)
    expect(graph.groups).toHaveLength(2)

    const [img1, vid1, img2, vid2] = graph.nodes
    expect(img1.params?.ref_asset_ids).toEqual([REF_UUID])
    expect(img2.params?.ref_asset_ids).toEqual([REF_UUID])
    // 视频仍只吃本镜头图片：没有手动角色参考
    expect(vid1.params?.ref_asset_ids).toBeUndefined()
    expect(vid2.params?.ref_asset_ids).toBeUndefined()
    expect(graph.groups.map((group) => group.member_ids)).toEqual([
      [img1.id, vid1.id],
      [img2.id, vid2.id],
    ])
  })

  it('有图但所选图片模型不支持参考图：明确拦下，不自动换模型', () => {
    const plan = planStoryboard(
      form({ imageModelId: 'img-plain', referenceAssetId: REF_UUID }),
      [imageModel({ id: 'img-plain', supports_reference: false })],
    )
    expect(plan.ok).toBe(false)
    expect(plan.blockers.join('；')).toContain('不支持参考图')
    expect(plan.blockers.join('；')).toContain('重新选择')
    expect(plan.shots).toHaveLength(0)
    expect(plan.nodeCount).toBe(0)
  })

  it('非空但不是 UUID 的 id 整批拒绝，绝不悄悄按无图处理', () => {
    const plan = planStoryboard(
      form({ referenceAssetId: 'asset-1' }),
      [imageModel({ supports_reference: true })],
    )
    expect(plan.ok).toBe(false)
    expect(plan.blockers[0]).toContain('角色参考图')
    expect(plan.shots).toHaveLength(0)
  })

  it('运行时非法类型（数字）也整批拒绝', () => {
    const plan = planStoryboard(
      form({ referenceAssetId: 42 as unknown as string }),
      [imageModel({ supports_reference: true })],
    )
    expect(plan.ok).toBe(false)
    expect(plan.blockers[0]).toContain('角色参考图')
  })

  it('null 是运行时非法类型，不是"没选图"：整批拒绝，不按无图放行', () => {
    const plan = planStoryboard(
      form({ referenceAssetId: null as unknown as string }),
      [imageModel({ supports_reference: false })],
    )
    expect(plan.ok).toBe(false)
    expect(plan.blockers[0]).toContain('角色参考图')
    expect(plan.shots).toHaveLength(0)
    expect(plan.nodeCount).toBe(0)
  })

  it('空白字符串等于没选图，回到原无图合同', () => {
    const plan = planStoryboard(form({ referenceAssetId: '   ' }), [imageModel({ supports_reference: false })])
    expect(plan.ok).toBe(true)
    seq = 0
    const graph = buildStoryboardGraph(plan, { x: 0, y: 0 }, newId)
    expect(graph.nodes[0].params?.ref_asset_ids).toBeUndefined()
  })
})

/** R34：一个镜头可以带多张参考图（最多 PARAM_REFS_MAX 张） */
const REF_1 = '3f7c5a10-2b4d-4f8e-9a1c-5d6e7f8a9b0c'
const REF_2 = '8b1e2d3c-4a5f-4b6c-8d7e-9f0a1b2c3d4e'
const REF_3 = 'c0ffee00-1111-4222-8333-444455556666'
const REF_4 = 'deadbeef-2222-4333-8444-555566667777'
const REF_LOWER = REF_1.toUpperCase()

describe('参考图归一：单张与多张合并去重，非法就整批拒绝', () => {
  it('两处都空（含只有空白）→ 无图模式，ids 为空', () => {
    expect(normalizeStoryboardRefs({})).toEqual({ ok: true, ids: [] })
    expect(normalizeStoryboardRefs({ referenceAssetId: '', referenceAssetIds: [] }))
      .toEqual({ ok: true, ids: [] })
    expect(normalizeStoryboardRefs({ referenceAssetId: '   ', referenceAssetIds: ['  ', ''] }))
      .toEqual({ ok: true, ids: [] })
  })

  it('只有单张：结果就是一个 id（旧调用逐字不变）', () => {
    expect(normalizeStoryboardRefs({ referenceAssetId: REF_1 })).toEqual({ ok: true, ids: [REF_1] })
    // 前后空白被 trim 掉，与 readStoryboardReferenceId 同一口径
    expect(normalizeStoryboardRefs({ referenceAssetId: `  ${REF_1}  ` })).toEqual({ ok: true, ids: [REF_1] })
  })

  it('只有数组：按传入顺序成组，不重排', () => {
    expect(normalizeStoryboardRefs({ referenceAssetIds: [REF_3, REF_1, REF_2] }))
      .toEqual({ ok: true, ids: [REF_3, REF_1, REF_2] })
  })

  it('两处合并：单张在前，重复项只保留首次出现（大小写不同也算同一张）', () => {
    expect(normalizeStoryboardRefs({ referenceAssetId: REF_1, referenceAssetIds: [REF_2, REF_LOWER, REF_3] }))
      .toEqual({ ok: true, ids: [REF_1, REF_2, REF_3] })
    // 单张那一张也在数组里时，位置仍在最前（用户第一个选的角色决定首图）
    expect(normalizeStoryboardRefs({ referenceAssetId: REF_2, referenceAssetIds: [REF_1, REF_2] }))
      .toEqual({ ok: true, ids: [REF_2, REF_1] })
  })

  it('合并去重后正好 3 张放行，超过 3 张整批拒绝并报出真实张数', () => {
    expect(normalizeStoryboardRefs({ referenceAssetIds: [REF_1, REF_2, REF_3] }))
      .toEqual({ ok: true, ids: [REF_1, REF_2, REF_3] })
    // 3 张不重复 + 1 张新的 = 4 张：重复项不占名额，超的是真正多出来的那张
    expect(normalizeStoryboardRefs({ referenceAssetId: REF_1, referenceAssetIds: [REF_1, REF_2, REF_3] }))
      .toEqual({ ok: true, ids: [REF_1, REF_2, REF_3] })

    const over = normalizeStoryboardRefs({ referenceAssetIds: [REF_1, REF_2, REF_3, REF_4] })
    expect(over.ok).toBe(false)
    if (over.ok) return
    expect(over.blocker).toContain(String(MAX_STORYBOARD_REFS))
    expect(over.blocker).toContain('4')
    expect(over.blocker).toContain('请去掉一些')
  })

  it('非法 UUID：单张来源与数组元素都整批拒绝，不会只丢掉坏的那一张', () => {
    const single = normalizeStoryboardRefs({ referenceAssetId: 'asset-1' })
    expect(single).toEqual({ ok: false, blocker: INVALID_STORYBOARD_REF_BLOCKER })

    const inArray = normalizeStoryboardRefs({ referenceAssetIds: [REF_1, 'not-a-uuid'] })
    expect(inArray).toEqual({ ok: false, blocker: INVALID_STORYBOARD_REF_BLOCKER })
  })

  it('非字符串（数字/对象/null）：单张来源与数组元素各一例，都整批拒绝', () => {
    expect(normalizeStoryboardRefs({ referenceAssetId: 42 as unknown as string }))
      .toEqual({ ok: false, blocker: INVALID_STORYBOARD_REF_BLOCKER })
    expect(normalizeStoryboardRefs({ referenceAssetId: null as unknown as string }))
      .toEqual({ ok: false, blocker: INVALID_STORYBOARD_REF_BLOCKER })
    expect(normalizeStoryboardRefs({ referenceAssetIds: [REF_1, 42 as unknown as string] }))
      .toEqual({ ok: false, blocker: INVALID_STORYBOARD_REF_BLOCKER })
    expect(normalizeStoryboardRefs({ referenceAssetIds: [{} as unknown as string] }))
      .toEqual({ ok: false, blocker: INVALID_STORYBOARD_REF_BLOCKER })
    // 运行时把整个数组字段塞成字符串：不能当空列表（那等于静默丢掉参考图）
    expect(normalizeStoryboardRefs({ referenceAssetIds: REF_1 as unknown as string[] }))
      .toEqual({ ok: false, blocker: INVALID_STORYBOARD_REF_BLOCKER })
  })
})

describe('多张参考图：整组写进每个图片节点', () => {
  const refModels = () => [imageModel({ supports_reference: true }), videoModel()]

  it('3 张参考图：每个图片节点带完整 3 张，视频节点一个都不带', () => {
    const plan = planStoryboard(
      form({
        mode: 'image-video',
        videoModelId: 'vid-1',
        referenceAssetIds: [REF_1, REF_2, REF_3],
        shots: [shot(), shot()],
      }),
      refModels(),
    )
    expect(plan.ok).toBe(true)
    for (const planned of plan.shots) {
      expect(planned.image.refAssetIds).toEqual([REF_1, REF_2, REF_3])
      expect(planned.video?.refAssetIds).toBeUndefined()
    }

    seq = 0
    const graph = buildStoryboardGraph(plan, { x: 0, y: 0 }, newId)
    expect(graph.nodes.map((node) => node.kind)).toEqual(['image', 'video', 'image', 'video'])
    expect(graph.nodes[0].params?.ref_asset_ids).toEqual([REF_1, REF_2, REF_3])
    expect(graph.nodes[2].params?.ref_asset_ids).toEqual([REF_1, REF_2, REF_3])
    expect(graph.nodes[1].params?.ref_asset_ids).toBeUndefined()
    expect(graph.nodes[3].params?.ref_asset_ids).toBeUndefined()
  })

  it('单张来源与多张来源合并去重后再落图（同一张不重复占位）', () => {
    const plan = planStoryboard(
      form({ referenceAssetId: REF_2, referenceAssetIds: [REF_2, REF_1] }),
      refModels(),
    )
    expect(plan.ok).toBe(true)
    expect(plan.shots[0].image.refAssetIds).toEqual([REF_2, REF_1])
  })

  it('0 张：refAssetIds 字段不存在（不是空数组），序列化结果与旧行为一致', () => {
    const plan = planStoryboard(form(), [imageModel({ supports_reference: false })])
    expect(plan.ok).toBe(true)
    expect('refAssetIds' in plan.shots[0].image).toBe(false)
    seq = 0
    const graph = buildStoryboardGraph(plan, { x: 0, y: 0 }, newId)
    expect(graph.nodes[0].params?.ref_asset_ids).toBeUndefined()
    // 键本身都不出现：老画布重放时参数对象逐字相同
    expect(Object.keys(graph.nodes[0].params ?? {})).toEqual(['prompt', 'model_id'])
  })

  it('4 张参考图整批拒绝，不给半张计划', () => {
    const plan = planStoryboard(
      form({ referenceAssetIds: [REF_1, REF_2, REF_3, REF_4] }),
      refModels(),
    )
    expect(plan.ok).toBe(false)
    expect(plan.blockers[0]).toContain('参考图')
    expect(plan.shots).toEqual([])
    expect(plan.nodeCount).toBe(0)
  })

  it('多张参考图同样要求图片模型支持参考图', () => {
    const plan = planStoryboard(
      form({ referenceAssetIds: [REF_1, REF_2] }),
      [imageModel({ supports_reference: false })],
    )
    expect(plan.ok).toBe(false)
    expect(plan.blockers.join('；')).toContain('不支持参考图')
  })

  it('数组里混入非法元素：整批拒绝，绝不只带合法的那几张', () => {
    const plan = planStoryboard(
      form({ referenceAssetIds: [REF_1, 'asset-1', REF_2] }),
      refModels(),
    )
    expect(plan.ok).toBe(false)
    expect(plan.blockers[0]).toContain('参考图参数无效')
    expect(plan.shots).toEqual([])
  })
})
