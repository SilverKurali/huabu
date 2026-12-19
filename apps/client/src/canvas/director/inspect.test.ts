import type { Edge } from '@xyflow/react'
import { describe, expect, it } from 'vitest'

import type { CanvasGroup, CanvasNode } from '@/store/canvas'

import { CONTINUITY_CODES, inspectCanvas, isContinuityFinding } from './inspect'
import type { DirectorFinding, FindingCode } from './inspect'

/**
 * 体检层测试（R21 契约 §2）。
 *
 * 每个用例只盯一件事，失败时能直接读出"哪条规则坏了"。夹具刻意写成显式节点/连线/分组，
 * 不抽高阶 helper —— 读测试的人要能一眼看到画布长什么样。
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

const group = (
  id: string,
  memberIds: string[],
  position = { x: 0, y: 0 },
  name = `镜头 ${id}`,
): CanvasGroup => ({
  id,
  name,
  x: position.x,
  y: position.y,
  w: 420,
  h: 440,
  memberIds,
})

const codesOf = (findings: readonly DirectorFinding[]): string[] =>
  findings.map((finding) => finding.code)

const find = (findings: readonly DirectorFinding[], code: string): DirectorFinding | undefined =>
  findings.find((finding) => finding.code === code)

/** 全绿镜头：图片 / 视频 / 配音都齐，参考图一致，提示词里带统一设定 */
const greenShot = (suffix = '') => {
  const nodes = [
    node(`img${suffix}`, 'image', {
      prompt: '雨夜街头\n\n【统一设定】\n冷色调，35mm，浅景深',
      refAssetIds: ['ref-a', 'ref-b'],
    }),
    node(`vid${suffix}`, 'video', { prompt: '缓慢推进，雨滴打在镜头上', refAssetIds: ['ref-b', 'ref-a'] }),
    node(`aud${suffix}`, 'audio', { prompt: '雨停之前，你先别走。', refAssetIds: ['ref-a', 'ref-b'] }),
  ]
  const edges = [edge(`img${suffix}`, `vid${suffix}`)]
  const groups = [group(`g${suffix}`, [`img${suffix}`, `vid${suffix}`, `aud${suffix}`])]
  return { nodes, edges, groups }
}

describe('空画布', () => {
  it('全 0 且 findings 为空，不报错', () => {
    const report = inspectCanvas({ nodes: [], edges: [], groups: [] })

    expect(report.findings).toEqual([])
    expect(report.summary).toEqual({ shots: 0, skipped: 0, blockers: 0, warnings: 0, images: 0 })
  })
})

describe('规则 1：镜头认定复用 deriveRows，被跳过的分组报 group_skipped', () => {
  it('组内两个图片节点 → 分组被跳过，message 用 rows.ts 的 reason', () => {
    const nodes = [node('img1', 'image', { prompt: 'x' }), node('img2', 'image', { prompt: 'y' })]
    const report = inspectCanvas({
      nodes,
      edges: [],
      groups: [group('g1', ['img1', 'img2'], { x: 0, y: 0 }, '镜头甲')],
    })

    const skipped = find(report.findings, 'group_skipped')
    expect(skipped).toBeDefined()
    expect(skipped?.severity).toBe('warn')
    expect(skipped?.groupId).toBe('g1')
    // 原因原样来自 rows.ts：这里不再另编一句话，否则两处说法会漂
    expect(skipped?.message).toContain('图片节点')
    expect(report.summary.shots).toBe(0)
    expect(report.summary.skipped).toBe(1)
  })

  it('跳过原因里"成员已不存在"的 id 不会进 nodeIds（定位不到的东西不给按钮）', () => {
    const report = inspectCanvas({
      nodes: [node('img', 'image', { prompt: 'x' })],
      edges: [],
      groups: [group('g1', ['img', 'ghost'])],
    })

    const skipped = find(report.findings, 'group_skipped')
    expect(skipped?.nodeIds).toEqual(['img'])
  })
})

describe('规则 2：逐镜检查', () => {
  it('图片提示词为空 → missing_image_prompt（blocker）', () => {
    const report = inspectCanvas({
      nodes: [node('img', 'image', { prompt: '   ' }), node('vid', 'video', { prompt: '推进' })],
      edges: [edge('img', 'vid')],
      groups: [group('g1', ['img', 'vid'])],
    })

    const finding = find(report.findings, 'missing_image_prompt')
    expect(finding?.severity).toBe('blocker')
    expect(finding?.nodeIds).toEqual(['img'])
    expect(finding?.groupId).toBe('g1')
    expect(report.summary.blockers).toBe(1)
  })

  it('有视频节点但运动描述为空 → missing_video_motion（blocker）', () => {
    const report = inspectCanvas({
      nodes: [
        node('img', 'image', { prompt: '【统一设定】雨夜' }),
        node('vid', 'video', { prompt: '\n\t' }),
      ],
      edges: [edge('img', 'vid')],
      groups: [group('g1', ['img', 'vid'])],
    })

    const finding = find(report.findings, 'missing_video_motion')
    expect(finding?.severity).toBe('blocker')
    expect(finding?.nodeIds).toEqual(['vid'])
  })

  it('有音频节点但台词为空 → missing_audio_text（warn）', () => {
    const report = inspectCanvas({
      nodes: [
        node('img', 'image', { prompt: '【统一设定】雨夜' }),
        node('aud', 'audio', { prompt: '' }),
      ],
      edges: [],
      groups: [group('g1', ['img', 'aud'])],
    })

    const finding = find(report.findings, 'missing_audio_text')
    expect(finding?.severity).toBe('warn')
    expect(finding?.nodeIds).toEqual(['aud'])
  })

  it('图片提示词不含统一设定标记 → missing_context（warn）', () => {
    const report = inspectCanvas({
      nodes: [node('img', 'image', { prompt: '她站在雨里' })],
      edges: [],
      groups: [group('g1', ['img'])],
    })

    const finding = find(report.findings, 'missing_context')
    expect(finding?.severity).toBe('warn')
    expect(finding?.nodeIds).toEqual(['img'])
    expect(finding?.message).toContain('【统一设定】')
  })

  it('提示词带【统一设定】就不报 missing_context', () => {
    const report = inspectCanvas({
      nodes: [node('img', 'image', { prompt: '镜头：她停下\n\n【统一设定】\n冷色调' })],
      edges: [],
      groups: [group('g1', ['img'])],
    })

    expect(find(report.findings, 'missing_context')).toBeUndefined()
  })

  it('只有图片没有视频 → no_video_node（warn），定位到那张图片', () => {
    const report = inspectCanvas({
      nodes: [node('img', 'image', { prompt: '【统一设定】雨夜' })],
      edges: [],
      groups: [group('g1', ['img'])],
    })

    const finding = find(report.findings, 'no_video_node')
    expect(finding?.severity).toBe('warn')
    expect(finding?.nodeIds).toEqual(['img'])
  })
})

describe('规则 2：参考图一致性', () => {
  it('集合相同、顺序不同 → 不算不一致，不报', () => {
    const report = inspectCanvas({
      nodes: [
        // 同一组参考图，一个按 a,b 存、一个按 b,a 存：用户看到的是同一组图
        node('img', 'image', { prompt: '【统一设定】雨夜', refAssetIds: ['a', 'b'] }),
        node('vid', 'video', { prompt: '推进', refAssetIds: ['b', 'a'] }),
      ],
      edges: [edge('img', 'vid')],
      groups: [group('g1', ['img', 'vid'])],
    })

    expect(find(report.findings, 'refs_inconsistent')).toBeUndefined()
  })

  it('重复项不算差异：["a","a","b"] 与 ["a","b"] 是同一集合', () => {
    const report = inspectCanvas({
      nodes: [
        node('img', 'image', { prompt: '【统一设定】雨夜', refAssetIds: ['a', 'a', 'b'] }),
        node('vid', 'video', { prompt: '推进', refAssetIds: ['b', 'a'] }),
      ],
      edges: [edge('img', 'vid')],
      groups: [group('g1', ['img', 'vid'])],
    })

    expect(find(report.findings, 'refs_inconsistent')).toBeUndefined()
  })

  it('集合真的不同 → refs_inconsistent，nodeIds 列出所有参与比较的节点', () => {
    const report = inspectCanvas({
      nodes: [
        node('img', 'image', { prompt: '【统一设定】雨夜', refAssetIds: ['a', 'b'] }),
        node('vid', 'video', { prompt: '推进', refAssetIds: ['a'] }),
        node('aud', 'audio', { prompt: '台词', refAssetIds: ['a', 'b'] }),
      ],
      edges: [edge('img', 'vid')],
      groups: [group('g1', ['img', 'vid', 'aud'])],
    })

    const finding = find(report.findings, 'refs_inconsistent')
    expect(finding?.severity).toBe('warn')
    expect(finding?.groupId).toBe('g1')
    // 不是只列少数派：谁算"基准"取决于顺序，全列出来才不会让人以为那一个错了
    expect(finding?.nodeIds).toEqual(['img', 'vid', 'aud'])
  })

  it('只有 1 个节点设过 refAssetIds → 无从比较，不报', () => {
    const report = inspectCanvas({
      nodes: [
        node('img', 'image', { prompt: '【统一设定】雨夜', refAssetIds: ['a'] }),
        node('vid', 'video', { prompt: '推进' }),
      ],
      edges: [edge('img', 'vid')],
      groups: [group('g1', ['img', 'vid'])],
    })

    expect(find(report.findings, 'refs_inconsistent')).toBeUndefined()
  })
})

describe('规则 3：未成组图片', () => {
  it('不在任何成功镜头组里的图片 → ungrouped_image（warn，groupId 为 null）', () => {
    const green = greenShot()
    const loose = node('loose', 'image', { prompt: '【统一设定】雨夜' })
    const report = inspectCanvas({
      nodes: [...green.nodes, loose],
      edges: green.edges,
      groups: green.groups,
    })

    const finding = find(report.findings, 'ungrouped_image')
    expect(finding?.severity).toBe('warn')
    expect(finding?.groupId).toBeNull()
    expect(finding?.nodeIds).toEqual(['loose'])
    // 已归位的那张图不许出现在这条里
    expect(report.findings.filter((one) => one.code === 'ungrouped_image')).toHaveLength(1)
  })

  it('character 节点不算 ungrouped_image（角色卡本来就不成组）', () => {
    const report = inspectCanvas({
      nodes: [
        node('char', 'character', { prompt: '小美：爱笑，短发' }),
        node('img', 'image', { prompt: '【统一设定】雨夜' }),
      ],
      edges: [],
      groups: [group('g1', ['img'])],
    })

    expect(find(report.findings, 'ungrouped_image')).toBeUndefined()
    expect(report.summary.images).toBe(1)
  })

  it('被跳过分组里的图片同样算未成组（那个分组没构成镜头，这张图现在是孤儿）', () => {
    const report = inspectCanvas({
      nodes: [node('img1', 'image', { prompt: 'x' }), node('img2', 'image', { prompt: 'y' })],
      edges: [],
      groups: [group('g1', ['img1', 'img2'])],
    })

    const ungrouped = report.findings.filter((one) => one.code === 'ungrouped_image')
    expect(ungrouped.map((one) => one.nodeIds[0]).sort()).toEqual(['img1', 'img2'])
  })
})

describe('规则 4：排序', () => {
  it('blocker 在前，同严重度按 groupId（null 最后）→ code → nodeIds[0]', () => {
    // 两个 blocker：g1 的图片没提示词、g2 的图片没提示词
    // 三个 warn：g1 缺统一设定、g2 缺统一设定、以及一张散图（groupId 为 null）
    const nodes = [
      node('img-b', 'image', { prompt: '' }),
      node('vid-b', 'video', { prompt: '推进' }),
      node('img-a', 'image', { prompt: '' }),
      node('vid-a', 'video', { prompt: '推进' }),
      node('loose', 'image', { prompt: '【统一设定】雨夜' }),
    ]
    const report = inspectCanvas({
      nodes,
      edges: [edge('img-b', 'vid-b'), edge('img-a', 'vid-a')],
      groups: [
        group('g1', ['img-b', 'vid-b'], { x: 0, y: 0 }),
        group('g2', ['img-a', 'vid-a'], { x: 0, y: 100 }),
      ],
    })

    expect(codesOf(report.findings)).toEqual([
      'missing_image_prompt',
      'missing_image_prompt',
      'missing_context',
      'missing_context',
      'ungrouped_image',
    ])
    // 同为 blocker，groupId 升序：g1 在前
    expect(report.findings[0].groupId).toBe('g1')
    expect(report.findings[1].groupId).toBe('g2')
    // groupId 为 null 的未成组发现排在最后
    expect(report.findings[4].groupId).toBeNull()
    expect(report.summary.blockers).toBe(2)
    expect(report.summary.warnings).toBe(3)
  })

  it('同组同严重度按 code 升序，且不同镜头的发现不交错（groupId 先于 code）', () => {
    // 全用 warn 构造，才能单独观察 code 这一层的排序（blocker 已经被严重度提前）
    const shotWarns = (suffix: string) => [
      node(`img-${suffix}`, 'image', { prompt: '她站在雨里', refAssetIds: ['a'] }),
      node(`aud-${suffix}`, 'audio', { prompt: '', refAssetIds: ['a', 'b'] }),
    ]
    const report = inspectCanvas({
      nodes: [...shotWarns('1'), ...shotWarns('2')],
      edges: [],
      groups: [group('g1', ['img-1', 'aud-1']), group('g2', ['img-2', 'aud-2'])],
    })

    expect(codesOf(report.findings)).toEqual([
      // g1 的四条 warn 按 code 升序
      'missing_audio_text',
      'missing_context',
      'no_video_node',
      'refs_inconsistent',
      // g2 的四条排在后面，不与 g1 交错
      'missing_audio_text',
      'missing_context',
      'no_video_node',
      'refs_inconsistent',
    ])
  })

  it('同为 warn 且都没有镜头（groupId 为 null）时按 nodeIds[0] 升序兜底', () => {
    const report = inspectCanvas({
      nodes: [
        node('z-img', 'image', { prompt: '海' }),
        node('a-img', 'image', { prompt: '山' }),
        node('m-img', 'image', { prompt: '城' }),
      ],
      edges: [],
      groups: [],
    })

    expect(report.findings.map((one) => one.nodeIds[0])).toEqual(['a-img', 'm-img', 'z-img'])
  })

  it('同一份输入跑两次，findings 完全一致（顺序稳定）', () => {
    const input = {
      nodes: [
        node('img1', 'image', { prompt: '' }),
        node('img2', 'image', { prompt: '【统一设定】雨夜' }),
        node('loose', 'image', { prompt: '海' }),
      ],
      edges: [],
      groups: [group('g1', ['img1']), group('g2', ['img2'])],
    }

    const first = inspectCanvas(input)
    const second = inspectCanvas(input)
    expect(second.findings).toEqual(first.findings)
  })
})

describe('规则 5 / 6：summary 与全绿画布', () => {
  it('stats 按镜头、跳过、blocker、warn、图片数如实统计', () => {
    const green = greenShot()
    const report = inspectCanvas({
      nodes: [
        ...green.nodes,
        node('aud-blank', 'audio', { prompt: '' }),
        node('new', 'image', { prompt: '海' }),
      ],
      edges: [...green.edges, edge('new', 'aud-blank')],
      groups: [...green.groups, group('g2', ['new', 'aud-blank'])],
    })

    expect(report.summary.shots).toBe(2)
    expect(report.summary.skipped).toBe(0)
    expect(report.summary.blockers).toBe(0)
    expect(report.summary.images).toBe(2)
    expect(report.summary.warnings).toBeGreaterThan(0)
  })

  it('全绿画布：有图、有视频、有 prompt、有统一设定、参考图一致、有配音台词 → 无 blocker', () => {
    const green = greenShot()
    const report = inspectCanvas(green)

    expect(report.findings.filter((one) => one.severity === 'blocker')).toEqual([])
    // 这一份夹具是真的一条问题都不该有：任何一条都说明多报了
    expect(report.findings).toEqual([])
    expect(report.summary).toEqual({ shots: 1, skipped: 0, blockers: 0, warnings: 0, images: 1 })
  })
})

/*
 * 连续性五条（continuity.ts，依据 Toonflow storyboardTeam 的 continuity.md 与 reviewer.md）。
 *
 * 这一层的用例都成对出现：一条"该报"、一条"不该报"。只写该报的那一半，
 * 规则迟早会退化成"看到关键词就喊"，而提醒一旦成为噪声，真出问题时没人看。
 */

type ShotPattern = {
  /** 图片提示词正文（结尾会自动补【统一设定】段，避免每例都写一遍噪声） */
  image: string
  /** 运动描述，缺省给一句不含任何词标的「固定机位」 */
  video?: string
  /** 配音台词：只有 media/sound 相关的用例需要 */
  voice?: string
  imageStatus?: CanvasNode['data']['status']
  imageAssetId?: string
  videoStatus?: CanvasNode['data']['status']
  videoAssetId?: string
}

/**
 * 相邻两镜的显式夹具。
 *
 * 两组的 y 不同：`deriveRows` 按 y → x → id 排镜头，所以「第一镜（镜头甲）→ 第二镜（镜头乙）」
 * 是这个夹具唯一的顺序，连续性检查才有确定的"上一镜头"。
 */
const twoShots = (first: ShotPattern, second: ShotPattern) => {
  const shotNodes = (suffix: string, pattern: ShotPattern) => {
    const nodes = [
      node(`img-${suffix}`, 'image', {
        prompt: `${pattern.image}\n\n【统一设定】\n冷色调，35mm`,
        status: pattern.imageStatus ?? 'idle',
        assetId: pattern.imageAssetId,
      }),
      node(`vid-${suffix}`, 'video', {
        prompt: pattern.video ?? '固定机位',
        status: pattern.videoStatus ?? 'idle',
        assetId: pattern.videoAssetId,
      }),
    ]
    if (pattern.voice !== undefined) {
      nodes.push(node(`aud-${suffix}`, 'audio', { prompt: pattern.voice }))
    }
    return nodes
  }

  const secondMembers = ['img-2', 'vid-2', ...(second.voice === undefined ? [] : ['aud-2'])]
  return {
    nodes: [...shotNodes('1', first), ...shotNodes('2', second)],
    edges: [edge('img-1', 'vid-1'), edge('img-2', 'vid-2')],
    groups: [
      group('g1', ['img-1', 'vid-1'], { x: 0, y: 0 }, '镜头甲'),
      group('g2', secondMembers, { x: 0, y: 400 }, '镜头乙'),
    ],
  }
}

/** 只取某个码下的全部发现：连续性常常一次命中多条，用 find 会看到前面那条就收工 */
const all = (findings: readonly DirectorFinding[], code: string): DirectorFinding[] =>
  findings.filter((finding) => finding.code === code)

describe('连续性第 1 条：状态变化要能追溯到前一镜头', () => {
  it('第二镜凭空出现「血迹」→ continuity_state_unmarked，点名两个节点与两个镜头', () => {
    const report = inspectCanvas(twoShots(
      { image: '她在巷口停下' },
      { image: '她抬手擦掉嘴角的血迹' },
    ))

    const finding = find(report.findings, 'continuity_state_unmarked')
    expect(finding?.severity).toBe('warn')
    // 必须指出"哪两个节点之间"：只给一个总数，用户根本不知道该改哪一镜
    expect(finding?.nodeIds).toEqual(['img-1', 'img-2'])
    // 归属后一个镜头：读到的是"这一镜和上一镜对不上"，定位也该落在这里
    expect(finding?.groupId).toBe('g2')
    expect(finding?.message).toContain('镜头乙')
    expect(finding?.message).toContain('镜头甲')
    expect(finding?.message).toContain('血迹')
  })

  it('上一镜头已有同族的「伤口」→ 状态有来源，不报', () => {
    const report = inspectCanvas(twoShots(
      { image: '她捂着胳膊上的伤口' },
      { image: '她抬手擦掉嘴角的血迹' },
    ))

    expect(find(report.findings, 'continuity_state_unmarked')).toBeUndefined()
  })

  it('第二镜写了承接标注 → 用户已经交代过，不报', () => {
    const report = inspectCanvas(twoShots(
      { image: '她在巷口停下' },
      { image: '【承接】她抬手擦掉嘴角的血迹' },
    ))

    expect(find(report.findings, 'continuity_state_unmarked')).toBeUndefined()
  })

  it('只有一镜时没有"前一镜头"可比，不报', () => {
    const report = inspectCanvas({
      nodes: [
        node('img', 'image', { prompt: '她抬手擦掉嘴角的血迹\n\n【统一设定】\n冷色调' }),
        node('vid', 'video', { prompt: '固定机位' }),
      ],
      edges: [edge('img', 'vid')],
      groups: [group('g1', ['img', 'vid'])],
    })

    expect(find(report.findings, 'continuity_state_unmarked')).toBeUndefined()
  })

  it('同一镜命中同族两个词也只报一条（血迹 + 纱布同属伤势）', () => {
    const report = inspectCanvas(twoShots(
      { image: '她在巷口停下' },
      { image: '嘴角的血迹还没干，手上缠着纱布' },
    ))

    const hits = all(report.findings, 'continuity_state_unmarked')
    expect(hits).toHaveLength(1)
    expect(hits[0].message).toContain('伤势')
  })
})

describe('连续性第 2 条：出入方向与主光方向', () => {
  it('甲向右出画、乙又从右侧入画 → continuity_space_unmarked（屏幕方向反了）', () => {
    const report = inspectCanvas(twoShots(
      { image: '她向右走出画面', video: '跟拍她向右出画' },
      { image: '她从右侧入画，站到窗前' },
    ))

    const finding = find(report.findings, 'continuity_space_unmarked')
    expect(finding?.severity).toBe('warn')
    expect(finding?.nodeIds).toEqual(['img-1', 'img-2'])
    expect(finding?.message).toContain('屏幕方向反了')
  })

  it('甲向右出画、乙从左侧入画 → 方向连续，不报', () => {
    const report = inspectCanvas(twoShots(
      { image: '她向右走出画面', video: '跟拍她向右出画' },
      { image: '她从左侧入画，站到窗前' },
    ))

    expect(find(report.findings, 'continuity_space_unmarked')).toBeUndefined()
  })

  it('乙标注了【跳切】→ 合法的剪辑，不报', () => {
    const report = inspectCanvas(twoShots(
      { image: '她向右走出画面', video: '跟拍她向右出画' },
      { image: '【跳切】她从右侧入画，站到窗前' },
    ))

    expect(find(report.findings, 'continuity_space_unmarked')).toBeUndefined()
  })

  it('主光从左侧换成右侧 → 报，并说明光轴不会自己翻面', () => {
    const report = inspectCanvas(twoShots(
      { image: '主光在左侧，她坐在桌边' },
      { image: '主光在右侧，她还坐在桌边' },
    ))

    const finding = find(report.findings, 'continuity_space_unmarked')
    expect(finding?.nodeIds).toEqual(['img-1', 'img-2'])
    expect(finding?.message).toContain('光轴')
  })

  it('两镜主光都在同一侧 → 不报', () => {
    const report = inspectCanvas(twoShots(
      { image: '主光在左侧，她坐在桌边' },
      { image: '主光在左侧，她抬头' },
    ))

    expect(find(report.findings, 'continuity_space_unmarked')).toBeUndefined()
  })
})

describe('连续性第 3 条：持物手与道具数量', () => {
  it('甲右手持伞、乙左手持伞 → continuity_action_unmarked，中间没有换手说明', () => {
    const report = inspectCanvas(twoShots(
      { image: '她右手持伞站在雨里' },
      { image: '她左手持伞走进楼道' },
    ))

    const finding = find(report.findings, 'continuity_action_unmarked')
    expect(finding?.severity).toBe('warn')
    expect(finding?.nodeIds).toEqual(['img-1', 'img-2'])
    expect(finding?.message).toContain('换手')
  })

  it('两镜都是右手持伞 → 一致，不报', () => {
    const report = inspectCanvas(twoShots(
      { image: '她右手持伞站在雨里' },
      { image: '她右手持伞走进楼道' },
    ))

    expect(find(report.findings, 'continuity_action_unmarked')).toBeUndefined()
  })

  it('乙写了「换手」→ 动作有交代，不报', () => {
    const report = inspectCanvas(twoShots(
      { image: '她右手持伞站在雨里' },
      { image: '她把伞换手，左手持伞走进楼道' },
    ))

    expect(find(report.findings, 'continuity_action_unmarked')).toBeUndefined()
  })

  it('道具数量从 1 把变 2 把 → 报', () => {
    const report = inspectCanvas(twoShots(
      { image: '她拎着一把黑伞' },
      { image: '她拎着两把黑伞' },
    ))

    const finding = find(report.findings, 'continuity_action_unmarked')
    expect(finding?.nodeIds).toEqual(['img-1', 'img-2'])
    expect(finding?.message).toContain('道具数量')
  })

  it('数量一致 → 不报', () => {
    const report = inspectCanvas(twoShots(
      { image: '她拎着一把黑伞' },
      { image: '她拎着一把黑伞' },
    ))

    expect(find(report.findings, 'continuity_action_unmarked')).toBeUndefined()
  })

  it('「两把黑伞站在门口」与「一把黑伞」算同一件道具（名词尾巴的动词要剪掉）', () => {
    // 只把量词后的 1–3 个汉字当名词，「黑伞站」和「黑伞」就成了两个道具，
    // 数量变化永远对不上 —— 规则会静默失效，比误报更难发现
    const report = inspectCanvas(twoShots(
      { image: '她拎着一把黑伞' },
      { image: '门口放着两把黑伞站成一排' },
    ))

    expect(find(report.findings, 'continuity_action_unmarked')).toBeDefined()
  })
})

describe('连续性第 4 条：声音与镜头自相矛盾', () => {
  it('镜头写了「无声」却挂着有台词的配音 → sound_conflict，两个节点都点名', () => {
    const report = inspectCanvas(twoShots(
      { image: '她在窗边发呆' },
      { image: '本镜无声，只有雨落在铁皮上', voice: '雨停之前，你先别走。' },
    ))

    const finding = find(report.findings, 'sound_conflict')
    expect(finding?.severity).toBe('warn')
    // 图片节点说无声、配音节点有台词：矛盾在两者之间，两边都要能定位
    expect(finding?.nodeIds).toEqual(['img-2', 'aud-2'])
    expect(finding?.groupId).toBe('g2')
    expect(finding?.message).toContain('无声')
  })

  it('写了无声、配音台词也是空的 → 不报 sound_conflict（那是 missing_audio_text 的事）', () => {
    const report = inspectCanvas(twoShots(
      { image: '她在窗边发呆' },
      { image: '本镜无声，只有雨落在铁皮上', voice: '' },
    ))

    expect(find(report.findings, 'sound_conflict')).toBeUndefined()
  })

  it('有台词但没写无声 → 不报（声音"贴不贴"没有机器可判的标准）', () => {
    const report = inspectCanvas(twoShots(
      { image: '她在窗边发呆' },
      { image: '她转过身来', voice: '你回来了。' },
    ))

    expect(find(report.findings, 'sound_conflict')).toBeUndefined()
  })
})

describe('连续性第 5 条：不评价不存在的素材', () => {
  it('图片提示词写了「口型」而这一镜还没生成 → media_claim_uncheckable', () => {
    const report = inspectCanvas(twoShots(
      { image: '她在窗边发呆' },
      { image: '她开口说话，口型准确' },
    ))

    const finding = find(report.findings, 'media_claim_uncheckable')
    expect(finding?.severity).toBe('warn')
    expect(finding?.nodeIds).toEqual(['img-2'])
    expect(finding?.message).toContain('还没有生成结果')
  })

  it('同样的提示词但图片已经生成 → 不报（那时该由人去看，面板不冒充"检查过了"）', () => {
    const report = inspectCanvas(twoShots(
      { image: '她在窗边发呆' },
      { image: '她开口说话，口型准确', imageStatus: 'succeeded', imageAssetId: 'asset-ok' },
    ))

    expect(find(report.findings, 'media_claim_uncheckable')).toBeUndefined()
  })

  it('视频提示词写了「画质」而视频还没生成 → 定位到视频节点', () => {
    const report = inspectCanvas(twoShots(
      { image: '她在窗边发呆' },
      { image: '她转过身来', video: '缓慢摇镜，画质参考胶片' },
    ))

    const finding = find(report.findings, 'media_claim_uncheckable')
    expect(finding?.nodeIds).toEqual(['vid-2'])
    expect(finding?.message).toContain('视频提示词')
  })

  it('没有成片属性词 → 一句话都不说（体检层从不主动评价画面）', () => {
    const report = inspectCanvas(twoShots(
      { image: '她在窗边发呆' },
      { image: '她转过身来', video: '缓慢摇镜' },
    ))

    expect(all(report.findings, 'media_claim_uncheckable')).toEqual([])
  })
})

describe('连续性层的边界', () => {
  it('五条永远只是提醒，不会变成 blocker（连续性没有权威答案）', () => {
    const report = inspectCanvas(twoShots(
      { image: '她向右走出画面' },
      { image: '她从右侧入画，嘴角还有血迹' },
    ))

    const continuity = report.findings.filter((one) => one.code.startsWith('continuity_'))
    expect(continuity.length).toBeGreaterThan(0)
    expect(continuity.every((one) => one.severity === 'warn')).toBe(true)
    expect(report.summary.blockers).toBe(0)
  })

  it('blocker 仍然排在连续性提醒前面（严重度优先于 code）', () => {
    const nodes = [
      node('img-1', 'image', { prompt: '' }),
      node('vid-1', 'video', { prompt: '固定机位' }),
      node('img-2', 'image', { prompt: '她抬手擦掉嘴角的血迹\n\n【统一设定】\n冷色调' }),
      node('vid-2', 'video', { prompt: '固定机位' }),
    ]
    const report = inspectCanvas({
      nodes,
      edges: [edge('img-1', 'vid-1'), edge('img-2', 'vid-2')],
      groups: [group('g1', ['img-1', 'vid-1'], { x: 0, y: 0 }, '镜头甲'),
        group('g2', ['img-2', 'vid-2'], { x: 0, y: 400 }, '镜头乙')],
    })

    expect(report.findings[0].code).toBe('missing_image_prompt')
    expect(report.summary.blockers).toBe(1)
    expect(report.findings.some((one) => one.code === 'continuity_state_unmarked')).toBe(true)
  })

  it('没有成功镜头（全是散图）时不存在"相邻镜头"，不跑比对', () => {
    const report = inspectCanvas({
      nodes: [
        node('loose-1', 'image', { prompt: '她在巷口停下' }),
        node('loose-2', 'image', { prompt: '她抬手擦掉嘴角的血迹' }),
      ],
      edges: [],
      groups: [],
    })

    expect(report.findings.filter((one) => one.code.startsWith('continuity_'))).toEqual([])
    // 结构层照常报"没加入任何分组"，两层互不干扰
    expect(all(report.findings, 'ungrouped_image')).toHaveLength(2)
  })

  it('同一份输入跑两次，连续性发现也完全一致（顺序稳定，面板不会跳动）', () => {
    const input = twoShots(
      { image: '她右手持伞向右走出画面', video: '跟拍她向右出画' },
      { image: '她左手持伞从右侧入画，嘴角还有血迹', voice: '你先别走。' },
    )

    const first = inspectCanvas(input)
    const second = inspectCanvas(input)
    expect(second.findings).toEqual(first.findings)
  })

  it('每条连续性发现都指向画布上真实存在的节点', () => {
    const input = twoShots(
      { image: '她右手持伞向右走出画面' },
      { image: '她左手持伞从右侧入画，嘴角还有血迹，口型准确', voice: '你先别走。' },
    )
    const report = inspectCanvas(input)
    const ids = new Set(input.nodes.map((one) => one.id))

    const continuity = report.findings.filter((one) => one.code.startsWith('continuity_')
      || one.code === 'sound_conflict' || one.code === 'media_claim_uncheckable')
    expect(continuity.length).toBeGreaterThan(0)
    for (const finding of continuity) {
      expect(finding.nodeIds.length).toBeGreaterThan(0)
      for (const id of finding.nodeIds) expect(ids.has(id)).toBe(true)
    }
  })
})

/*
 * 面板按"是不是连续性提醒"把发现分块呈现（走查 §1.5）。
 * 这条分类是面板与体检之间唯一的口径，所以两个方向都要钉：
 * 五个连续性码必须被认出来；八个结构码一个都不许被误认。
 */
describe('体检层 · 连续性码的分类', () => {
  it('五个连续性码按固定顺序登记，且全部归类为连续性提醒', () => {
    expect([...CONTINUITY_CODES]).toEqual([
      'continuity_state_unmarked',
      'continuity_space_unmarked',
      'continuity_action_unmarked',
      'sound_conflict',
      'media_claim_uncheckable',
    ])
    for (const code of CONTINUITY_CODES) {
      expect(isContinuityFinding({ code })).toBe(true)
    }
  })

  it('结构层的八个码一个都不算连续性提醒', () => {
    const structural: FindingCode[] = [
      'group_skipped',
      'missing_image_prompt',
      'missing_video_motion',
      'missing_audio_text',
      'missing_context',
      'refs_inconsistent',
      'no_video_node',
      'ungrouped_image',
    ]
    expect(structural.filter((code) => isContinuityFinding({ code }))).toEqual([])
  })
})
