import { PARAM_PROMPT_MAX, PARAM_REFS_MAX } from '@/store/graphCodec'
import { textLength } from '@/canvas/storyboard/planner'

import {
  CHARACTER_MARK_PREFIX,
  MAX_TARGET_PROMPT,
  MAX_TARGET_REFS,
  applyCharacterToTarget,
  characterMark,
  mergeCharacterPrompt,
  type ApplyTarget,
  type CharacterSource,
} from './applyCharacter'

/**
 * 契约 §3 每一条规则至少一例。断言的文案一律逐字抄契约，不做"包含关键字"的模糊匹配
 * （除了明确要求同时出现两个数字的参考图超限原因）。
 */

const character = (patch: Partial<CharacterSource> = {}): CharacterSource => ({
  name: '小美',
  setting: '黑长发，白衬衫',
  refAssetIds: [],
  ...patch,
})

interface TargetSeed extends Partial<Omit<ApplyTarget, 'kind'>> {
  kind?: string
}

/**
 * `character` 是契约里的第 9 种 kind，由 `character-core` 加进共享层的 `NodeKind`。
 * 这里用 `string` 接收再降级断言，保证本卡的测试不必等那边先落地。
 */
const target = (seed: TargetSeed = {}): ApplyTarget => {
  const { kind = 'image', ...rest } = seed
  return {
    id: 'tk1',
    prompt: '',
    refAssetIds: [],
    ...rest,
    kind: kind as ApplyTarget['kind'],
  }
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    const bag = value as unknown as Record<string, unknown>
    for (const key of Object.keys(bag)) deepFreeze(bag[key])
    Object.freeze(value)
  }
  return value
}

describe('常量与共享层同口径', () => {
  it('上限数字与 graphCodec 一致，标记前缀逐字对齐契约', () => {
    expect(MAX_TARGET_PROMPT).toBe(PARAM_PROMPT_MAX)
    expect(MAX_TARGET_REFS).toBe(PARAM_REFS_MAX)
    expect(MAX_TARGET_PROMPT).toBe(4000)
    expect(MAX_TARGET_REFS).toBe(3)
    expect(CHARACTER_MARK_PREFIX).toBe('【角色：')
  })

  it('characterMark 拼出【角色：名字】，两边的空白不进标记', () => {
    expect(characterMark('小美')).toBe('【角色：小美】')
    expect(characterMark('  小美  ')).toBe('【角色：小美】')
    expect(characterMark('小 美')).toBe('【角色：小 美】')
  })
})

describe('名字为空：所有目标都拒绝', () => {
  const kinds = ['image', 'video', 'audio', 'text', 'character']

  it.each(kinds)('%s 目标遇到空名字 → ok:false', (kind) => {
    const outcome = applyCharacterToTarget(
      character({ name: '' }),
      target({ kind, prompt: '夜景', refAssetIds: [] }),
    )
    expect(outcome.ok).toBe(false)
    if (outcome.ok) return
    expect(outcome.id).toBe('tk1')
    expect(outcome.reason).toBe('角色卡还没有名字')
  })

  it('只有空白的名字（半角空格、制表符、换行、全角空格）同样算没有名字', () => {
    const blanks = [' ', '   ', '\t', '\n', '　', ' \u3000 ']
    for (const blank of blanks) {
      const outcome = applyCharacterToTarget(
        character({ name: blank }),
        target({ kind: 'image', prompt: '夜景' }),
      )
      expect(outcome.ok).toBe(false)
      if (outcome.ok) continue
      expect(outcome.reason).toBe('角色卡还没有名字')
    }
  })

  it('名字两边有空白但不是空名：照常应用，标记里不含空白', () => {
    const outcome = applyCharacterToTarget(
      character({ name: '  小美  ' }),
      target({ kind: 'image', prompt: '夜景' }),
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.patch.prompt).toBe('夜景\n\n【角色：小美】\n黑长发，白衬衫')
  })
})

describe('image 目标', () => {
  it('首次追加：精确文本是 <原提示词>\\n\\n【角色：名】\\n设定', () => {
    const outcome = applyCharacterToTarget(
      character({ refAssetIds: ['r1', 'r2'] }),
      target({ kind: 'image', prompt: '夜景', refAssetIds: ['a1'] }),
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.patch.prompt).toBe('夜景\n\n【角色：小美】\n黑长发，白衬衫')
    expect(outcome.patch.prompt!.startsWith('\n')).toBe(false)
    // 参考图也一并写进同一个 patch，一次 edit 内落库
    expect(outcome.patch.refAssetIds).toEqual(['a1', 'r1', 'r2'])
    expect(outcome.notes).toEqual([])
  })

  it('二次应用幂等：不重复追加，patch 为空对象，notes 说清为什么', () => {
    const once = applyCharacterToTarget(
      character({ refAssetIds: ['r1'] }),
      target({ kind: 'image', prompt: '夜景', refAssetIds: [] }),
    )
    expect(once.ok).toBe(true)
    if (!once.ok) return
    const applied = target({
      kind: 'image',
      prompt: once.patch.prompt ?? '',
      refAssetIds: once.patch.refAssetIds ?? [],
    })

    const twice = applyCharacterToTarget(character({ refAssetIds: ['r1'] }), applied)
    expect(twice.ok).toBe(true)
    if (!twice.ok) return
    expect(twice.patch).toEqual({})
    expect(twice.notes).toEqual([
      '提示词已包含该角色设定，未重复追加',
      '参考图已经在这个节点里，没有重复追加',
    ])
  })

  it('设定为空白（空串 / 空格 / 换行）：只追加标记一行', () => {
    for (const setting of ['', '   ', '\n\n', ' \t ']) {
      const outcome = applyCharacterToTarget(
        character({ setting }),
        target({ kind: 'image', prompt: '夜景' }),
      )
      expect(outcome.ok).toBe(true)
      if (!outcome.ok) continue
      expect(outcome.patch.prompt).toBe('夜景\n\n【角色：小美】')
      expect(outcome.notes).toContain('这个角色还没有设定正文')
    }
  })

  it('目标提示词本来为空：不留两个空行，只写角色块本身', () => {
    const empty = applyCharacterToTarget(character(), target({ kind: 'image', prompt: '' }))
    expect(empty.ok).toBe(true)
    if (!empty.ok) return
    expect(empty.patch.prompt).toBe('【角色：小美】\n黑长发，白衬衫')

    const blank = applyCharacterToTarget(character(), target({ kind: 'image', prompt: '  \n ' }))
    expect(blank.ok).toBe(true)
    if (!blank.ok) return
    expect(blank.patch.prompt).toBe('【角色：小美】\n黑长发，白衬衫')
  })

  it('设定正文两边的空白不进提示词，中间换行原样保留', () => {
    const outcome = applyCharacterToTarget(
      character({ setting: '\n第一行\n第二行\n\n' }),
      target({ kind: 'image', prompt: '夜景' }),
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.patch.prompt).toBe('夜景\n\n【角色：小美】\n第一行\n第二行')
  })
})

describe('video 目标', () => {
  it('和 image 吃同一套规则：追加标记 + 设定，参考图合并', () => {
    const outcome = applyCharacterToTarget(
      character({ refAssetIds: ['r1'] }),
      target({ kind: 'video', prompt: '海边奔跑', refAssetIds: ['a1', 'a2'] }),
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.patch.prompt).toBe('海边奔跑\n\n【角色：小美】\n黑长发，白衬衫')
    expect(outcome.patch.refAssetIds).toEqual(['a1', 'a2', 'r1'])
  })

  it('video 目标二次应用同样幂等', () => {
    const first = applyCharacterToTarget(
      character({ refAssetIds: ['r1'] }),
      target({ kind: 'video', prompt: '海边奔跑' }),
    )
    expect(first.ok).toBe(true)
    if (!first.ok) return
    const second = applyCharacterToTarget(
      character({ refAssetIds: ['r1'] }),
      target({
        kind: 'video',
        prompt: first.patch.prompt ?? '',
        refAssetIds: first.patch.refAssetIds ?? [],
      }),
    )
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(second.patch).toEqual({})
  })
})

describe('提示词上限按码点计（4000）', () => {
  const NAME = '小美'
  const SETTING = '黑发'
  /** 一次追加固定多出：`\n\n` + 角色块 */
  const OVERHEAD = 2 + textLength(`【角色：${NAME}】\n${SETTING}`)

  const promptOfTotal = (total: number) => '🎬'.repeat(total - OVERHEAD)

  it('3999 码点通过，追加后正好 3999', () => {
    const outcome = applyCharacterToTarget(
      character({ name: NAME, setting: SETTING }),
      target({ kind: 'image', prompt: promptOfTotal(3999) }),
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(textLength(outcome.patch.prompt ?? '')).toBe(3999)
  })

  it('4000 码点仍通过（UTF-16 口径会在 2000 个 emoji 处就误拦）', () => {
    const outcome = applyCharacterToTarget(
      character({ name: NAME, setting: SETTING }),
      target({ kind: 'image', prompt: promptOfTotal(4000) }),
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    const merged = outcome.patch.prompt ?? ''
    expect(textLength(merged)).toBe(4000)
    // 同一串用 String.length 会是 8000，早已越过上限：正是不能按码元数的证据
    expect(merged.length).toBeGreaterThan(MAX_TARGET_PROMPT)
  })

  it('4001 码点拒绝，原因点名角色与 4000，且不给 patch', () => {
    const outcome = applyCharacterToTarget(
      character({ name: NAME, setting: SETTING }),
      target({ kind: 'image', prompt: promptOfTotal(4001) }),
    )
    expect(outcome.ok).toBe(false)
    if (outcome.ok) return
    expect(outcome.reason).toBe('「小美」的设定会让这个节点的提示词超出 4000 字上限')
    expect(outcome.reason).toContain('4000')
  })

  it('video 目标同样按码点守 4000', () => {
    const long = applyCharacterToTarget(
      character({ name: NAME, setting: SETTING }),
      target({ kind: 'video', prompt: promptOfTotal(4001) }),
    )
    expect(long.ok).toBe(false)
    const fit = applyCharacterToTarget(
      character({ name: NAME, setting: SETTING }),
      target({ kind: 'video', prompt: promptOfTotal(4000) }),
    )
    expect(fit.ok).toBe(true)
  })
})

describe('参考图上限（3，绝不静默裁剪）', () => {
  it('0 → 2：按角色顺序追加', () => {
    const outcome = applyCharacterToTarget(
      character({ refAssetIds: ['r1', 'r2'] }),
      target({ kind: 'image', refAssetIds: [] }),
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.patch.refAssetIds).toEqual(['r1', 'r2'])
  })

  it('1 → 3：目标已有顺序不动，角色的排后面', () => {
    const outcome = applyCharacterToTarget(
      character({ refAssetIds: ['r1', 'r2'] }),
      target({ kind: 'image', refAssetIds: ['a1'] }),
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.patch.refAssetIds).toEqual(['a1', 'r1', 'r2'])
    expect((outcome.patch.refAssetIds ?? []).length).toBe(MAX_TARGET_REFS)
  })

  it('2 → 3 通过', () => {
    const outcome = applyCharacterToTarget(
      character({ refAssetIds: ['r1'] }),
      target({ kind: 'image', refAssetIds: ['a1', 'a2'] }),
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.patch.refAssetIds).toEqual(['a1', 'a2', 'r1'])
  })

  it('2 → 4（角色 2 张）拒绝：原因同时说清 2 张和 2 张，不裁剪成 3 张', () => {
    const outcome = applyCharacterToTarget(
      character({ refAssetIds: ['r1', 'r2'] }),
      target({ kind: 'image', prompt: '夜景', refAssetIds: ['a1', 'a2'] }),
    )
    expect(outcome.ok).toBe(false)
    if (outcome.ok) return
    expect(outcome.reason).toBe('这个节点已经有 2 张参考图，加上角色的 2 张会超过 3 张上限')
    // 整条失败，提示词也不落地：不做"应用一半"
    expect(outcome.reason).toContain('2')
    expect(outcome.reason).toContain('3')
  })

  it('重复 id 去重：目标已有角色同款时不重复追加，也不算成超限', () => {
    const outcome = applyCharacterToTarget(
      character({ refAssetIds: ['r1', 'r2', 'r2'] }),
      target({ kind: 'image', refAssetIds: ['r1', 'r2'] }),
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.patch.refAssetIds).toBeUndefined()
    expect(outcome.notes).toContain('参考图已经在这个节点里，没有重复追加')
    expect(outcome.patch.prompt).toBe('【角色：小美】\n黑长发，白衬衫')
  })

  it('部分重复：只追加缺的那张', () => {
    const outcome = applyCharacterToTarget(
      character({ refAssetIds: ['r1', 'r2'] }),
      target({ kind: 'image', refAssetIds: ['a1', 'r1'] }),
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.patch.refAssetIds).toEqual(['a1', 'r1', 'r2'])
  })

  it('角色没有参考图：不改 refAssetIds，notes 说明', () => {
    const outcome = applyCharacterToTarget(
      character({ refAssetIds: [] }),
      target({ kind: 'image', prompt: '夜景', refAssetIds: ['a1'] }),
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.patch.refAssetIds).toBeUndefined()
    expect(outcome.notes).toContain('这个角色没有参考图')
  })

  it('角色有参考图但全是空串：视作没有参考图', () => {
    const outcome = applyCharacterToTarget(
      character({ refAssetIds: ['', ''] }),
      target({ kind: 'image', prompt: '夜景' }),
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.patch.refAssetIds).toBeUndefined()
    expect(outcome.notes).toContain('这个角色没有参考图')
  })
})

describe('audio 目标：只写音色', () => {
  it('角色有音色：patch 只有 voice，台词与参考图都不动', () => {
    const outcome = applyCharacterToTarget(
      character({ voice: 'v-warm', refAssetIds: ['r1'] }),
      target({ kind: 'audio', prompt: '她轻声说：走吧', refAssetIds: ['a1'] }),
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.patch).toEqual({ voice: 'v-warm' })
    expect(outcome.patch.prompt).toBeUndefined()
    expect(outcome.patch.refAssetIds).toBeUndefined()
    expect(outcome.notes).toEqual(['只写入了音色，台词与参考图没有改动'])
  })

  it('角色没有音色（undefined / 空串 / 空白）→ 拒绝，且不动任何字段', () => {
    for (const voice of [undefined, '', '   ']) {
      const outcome = applyCharacterToTarget(
        character({ voice }),
        target({ kind: 'audio', prompt: '她轻声说：走吧' }),
      )
      expect(outcome.ok).toBe(false)
      if (outcome.ok) continue
      expect(outcome.reason).toBe('这个角色还没有选音色')
      expect(outcome.id).toBe('tk1')
    }
  })

  it('目标音色与角色完全一致：patch 为空对象，ok:true', () => {
    const outcome = applyCharacterToTarget(
      character({ voice: 'v-warm' }),
      target({ kind: 'audio', prompt: '台词', voice: 'v-warm' }),
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.patch).toEqual({})
    expect(outcome.notes).toEqual(['音色已经一致，没有重复写入'])
  })

  it('目标音色不同：覆盖成角色的音色', () => {
    const outcome = applyCharacterToTarget(
      character({ voice: 'v-warm' }),
      target({ kind: 'audio', prompt: '台词', voice: 'v-cold' }),
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.patch).toEqual({ voice: 'v-warm' })
  })

  it('audio 目标的提示词与参考图永不被改写（哪怕角色有设定和参考图）', () => {
    const outcome = applyCharacterToTarget(
      character({ setting: '黑长发，白衬衫', refAssetIds: ['r1', 'r2'], voice: 'v-warm' }),
      target({ kind: 'audio', prompt: '台词', refAssetIds: [] }),
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(Object.keys(outcome.patch)).toEqual(['voice'])
  })
})

describe('其它 kind 一律拒绝', () => {
  it.each(['text', 'transcribe', 'edit', 'script', 'director', 'character'])(
    '%s 目标 → ok:false，原因逐字对齐契约',
    (kind) => {
      const outcome = applyCharacterToTarget(
        character({ voice: 'v-warm', refAssetIds: ['r1'] }),
        target({ kind, prompt: '一段文字', refAssetIds: [] }),
      )
      expect(outcome.ok).toBe(false)
      if (outcome.ok) return
      expect(outcome.reason).toBe('角色卡只能应用到图片、视频或音频节点')
    },
  )
})

describe('patch 只含真正变化的键', () => {
  it('提示词已含标记 + 参考图完全相同 → patch 是空对象但 ok:true', () => {
    const outcome = applyCharacterToTarget(
      character({ refAssetIds: ['r1'] }),
      target({
        kind: 'image',
        prompt: '夜景\n\n【角色：小美】\n黑长发，白衬衫',
        refAssetIds: ['a1', 'r1'],
      }),
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.patch).toEqual({})
    expect(Object.keys(outcome.patch)).toEqual([])
  })

  it('图像目标永远不写 voice（音色是配音用的，不是这个节点生成用的）', () => {
    const outcome = applyCharacterToTarget(
      character({ voice: 'v-warm' }),
      target({ kind: 'image', prompt: '夜景' }),
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.patch.voice).toBeUndefined()
  })

  it('只有参考图变化时，patch 里不出现 prompt', () => {
    const outcome = applyCharacterToTarget(
      character({ refAssetIds: ['r1'] }),
      target({ kind: 'image', prompt: '夜景\n\n【角色：小美】\n黑长发，白衬衫', refAssetIds: [] }),
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.patch).toEqual({ refAssetIds: ['r1'] })
  })
})

describe('纯函数性：不读 store、不发请求、不改入参', () => {
  it('deepFreeze 的输入调用后不抛错，内容一字未变，返回的是新数组', () => {
    const source = deepFreeze<CharacterSource>({
      name: '小美',
      setting: '黑长发，白衬衫',
      refAssetIds: ['r1', 'r2'],
      voice: 'v-warm',
    })
    const image = deepFreeze<ApplyTarget>({
      id: 'n1',
      kind: 'image',
      prompt: '夜景',
      refAssetIds: ['a1'],
    })
    const beforeSource = JSON.stringify(source)
    const beforeTarget = JSON.stringify(image)

    const outcome = applyCharacterToTarget(source, image)
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.patch.refAssetIds).toEqual(['a1', 'r1', 'r2'])
    expect(outcome.patch.refAssetIds).not.toBe(image.refAssetIds)
    expect(source.refAssetIds).not.toBe(outcome.patch.refAssetIds)

    expect(JSON.stringify(source)).toBe(beforeSource)
    expect(JSON.stringify(image)).toBe(beforeTarget)
  })

  it('同样输入调两次得到完全相同的输出（无内部状态）', () => {
    const a = applyCharacterToTarget(
      character({ refAssetIds: ['r1'] }),
      target({ kind: 'image', prompt: '夜景', refAssetIds: ['a1'] }),
    )
    const b = applyCharacterToTarget(
      character({ refAssetIds: ['r1'] }),
      target({ kind: 'image', prompt: '夜景', refAssetIds: ['a1'] }),
    )
    expect(a).toEqual(b)
  })
})

describe('mergeCharacterPrompt 单独可用', () => {
  it('已含标记原样返回（同一个字符串对象也没被改写）', () => {
    const prompt = '夜景\n\n【角色：小美】\n黑长发，白衬衫'
    expect(mergeCharacterPrompt(prompt, character())).toBe(prompt)
  })

  it('不含标记就追加一次；对结果再调用一次不再变化', () => {
    const once = mergeCharacterPrompt('夜景', character())
    expect(once).toBe('夜景\n\n【角色：小美】\n黑长发，白衬衫')
    expect(mergeCharacterPrompt(once, character())).toBe(once)
  })

  it('设定空白时只拼标记，不带多余的换行', () => {
    const merged = mergeCharacterPrompt('夜景', character({ setting: '  ' }))
    expect(merged).toBe('夜景\n\n【角色：小美】')
  })

  it('名字里带「】」也不会把标记提前截断（纯字面量拼接，不做正则）', () => {
    const merged = mergeCharacterPrompt('夜景', character({ name: '小】美' }))
    expect(merged).toBe('夜景\n\n【角色：小】美】\n黑长发，白衬衫')
    expect(mergeCharacterPrompt(merged, character({ name: '小】美' }))).toBe(merged)
  })
})
