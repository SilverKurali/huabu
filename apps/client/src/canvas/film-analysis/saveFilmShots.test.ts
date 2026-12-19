import { describe, expect, it, vi } from 'vitest'

import type { ModelDto } from '@/api/client'
import {
  MAX_SHOTS,
  MAX_SHOT_MOTION,
  MAX_SHOT_PROMPT,
  MAX_STORYBOARD_CONTEXT,
  MAX_STORYBOARD_SCRIPT,
} from '@/canvas/storyboard/planner'
import type { CanvasBinding } from '@/store/canvas'

import type { FilmShotOutcome } from './aiShotAnalysis'
import type { FilmShot } from './filmAnalysis'
import type { OverviewAnnotation, ShotAnnotation } from './filmPrompts'
import {
  TRUNCATED_SUFFIX,
  buildFilmShotPrompt,
  buildFilmStoryboardForm,
  clampCodePoints,
  pickFilmStoryboardShots,
  planFilmStoryboard,
  saveFilmStoryboard,
  type FilmStoryboardShot,
} from './saveFilmShots'

/**
 * 拉片结果 → 分镜节点的验收清单：
 * 1. 提示词按「景别 / 角度 / 运镜 / 画面」固定顺序拼，超长只截画面并**明确标注已截断**；
 * 2. 分析失败的镜头不进分镜（少镜头不能被静默吞掉）；
 * 3. 一批最多 12 镜，多出来的**分批插入且各批落点不重叠**；
 * 4. 插入前重新读目录 + 重新计划；任何一批失败就停在那里，**已插入的批次保留**并如实报批号；
 * 5. 画布/账号变了立刻停手（isLive 每次 await 后都要复问）。
 */

const IMAGE_MODEL: ModelDto = {
  id: 'img-1',
  provider: 'mock',
  display_name: '图片模型',
  kind: 'image',
  credit_rate: 1,
  supports_reference: true,
}

const VIDEO_MODEL: ModelDto = {
  id: 'vid-1',
  provider: 'mock',
  display_name: '视频模型',
  kind: 'video',
  credit_rate: 2,
  supports_reference: true,
}

const MODELS = [IMAGE_MODEL, VIDEO_MODEL]

const BINDING: CanvasBinding = { session: 'session-a', canvasId: 'canvas-1', epoch: 1, canvasEpoch: 1 }

const ANNOTATION: ShotAnnotation = {
  shotSize: '中景',
  cameraAngle: '平视',
  movement: '无法确认',
  description: '人物站在窗前，光线从右侧打进来。',
}

function makeShot(index: number): FilmShot {
  return { index, start: index * 2, end: index * 2 + 2, sampleTimes: [index * 2 + 1] }
}

function makeOutcome(index: number, overrides: Partial<FilmShotOutcome> = {}): FilmShotOutcome {
  return { index, ok: true, annotation: ANNOTATION, error: null, ...overrides }
}

/** 生成 count 个"分析成功"的镜头结果（镜头号 0 基连续） */
function outcomesOf(count: number): FilmShotOutcome[] {
  return Array.from({ length: count }, (_, index) => makeOutcome(index))
}

function shotsOf(count: number): FilmShot[] {
  return Array.from({ length: count }, (_, index) => makeShot(index))
}

function pickedOf(count: number): FilmStoryboardShot[] {
  return pickFilmStoryboardShots(outcomesOf(count), shotsOf(count))
}

const OVERVIEW: OverviewAnnotation = {
  summary: '室内对话。',
  narrative: '由全景进入对话。',
  rhythm: '节奏平稳。',
  editing: '可见一处画面变化，转场类型无法确认。',
  focusResponse: '',
}

/** 插入替身：记录每批的 (form, origin, models, binding) */
function makeInserter(
  result: (index: number, form: unknown, origin: { x: number; y: number }) => { ok: boolean; added: number; message?: string },
) {
  const calls: Array<{
    form: unknown
    origin: { x: number; y: number }
    models: ModelDto[]
    binding: CanvasBinding
  }> = []
  const insertStoryboard = vi.fn(
    (form: unknown, origin: { x: number; y: number }, models: ModelDto[], binding: CanvasBinding) => {
      calls.push({ form, origin, models, binding })
      return result(calls.length - 1, form, origin)
    },
  )
  return { insertStoryboard, calls }
}

describe('clampCodePoints', () => {
  it('不超限时原样返回', () => {
    expect(clampCodePoints('中景', 2)).toBe('中景')
  })

  it('按码点截断，不把 emoji 劈成两半', () => {
    expect(clampCodePoints('😀😀😀', 2)).toBe('😀😀')
    expect(Array.from(clampCodePoints('😀😀😀', 2))).toHaveLength(2)
  })

  it('上限为 0 时给空串', () => {
    expect(clampCodePoints('中景', 0)).toBe('')
  })
})

describe('buildFilmShotPrompt', () => {
  it('按「景别 / 角度 / 运镜 / 画面」固定顺序拼', () => {
    expect(buildFilmShotPrompt(ANNOTATION)).toBe(
      '【景别】中景\n【角度】平视\n【运镜】无法确认\n画面：人物站在窗前，光线从右侧打进来。',
    )
  })

  it('画面描述前后空白会被 trim', () => {
    expect(buildFilmShotPrompt({ ...ANNOTATION, description: '  窗前  ' })).toContain('画面：窗前')
  })

  it('超长时总量不超过 600 码点，并带"已截断"标记', () => {
    const prompt = buildFilmShotPrompt({ ...ANNOTATION, description: '画'.repeat(2000) })
    expect(Array.from(prompt)).toHaveLength(MAX_SHOT_PROMPT)
    expect(prompt.endsWith(TRUNCATED_SUFFIX)).toBe(true)
    // 标签信息永远保留
    expect(prompt.startsWith('【景别】中景\n【角度】平视\n【运镜】无法确认\n画面：')).toBe(true)
  })

  it('预留截断标记的空间：刚好多一个字就触发截断', () => {
    const head = '【景别】中景\n【角度】平视\n【运镜】无法确认\n画面：'
    const room =
      MAX_SHOT_PROMPT - Array.from(head).length - Array.from(TRUNCATED_SUFFIX).length

    const fits = buildFilmShotPrompt({ ...ANNOTATION, description: '画'.repeat(room) })
    expect(fits.endsWith(TRUNCATED_SUFFIX)).toBe(false)
    expect(Array.from(fits)).toHaveLength(MAX_SHOT_PROMPT - Array.from(TRUNCATED_SUFFIX).length)

    const over = buildFilmShotPrompt({ ...ANNOTATION, description: '画'.repeat(room + 1) })
    expect(over.endsWith(TRUNCATED_SUFFIX)).toBe(true)
    expect(Array.from(over)).toHaveLength(MAX_SHOT_PROMPT)
  })

  it('标签本身超长时也只做整体截断，不抛错', () => {
    const prompt = buildFilmShotPrompt({ ...ANNOTATION, movement: '运'.repeat(MAX_SHOT_PROMPT) })
    expect(Array.from(prompt)).toHaveLength(MAX_SHOT_PROMPT)
  })
})

describe('pickFilmStoryboardShots', () => {
  it('分析失败的镜头被跳过', () => {
    const outcomes = [makeOutcome(0), makeOutcome(1, { ok: false, annotation: null, error: '超时' }), makeOutcome(2)]
    const picked = pickFilmStoryboardShots(outcomes, shotsOf(3))
    expect(picked.map((item) => item.index)).toEqual([0, 2])
  })

  it('缺标注的镜头被跳过', () => {
    const outcomes = [makeOutcome(0, { annotation: null }), makeOutcome(1)]
    expect(pickFilmStoryboardShots(outcomes, shotsOf(2)).map((item) => item.index)).toEqual([1])
  })

  it('找不到对应镜头的 index 被跳过', () => {
    expect(pickFilmStoryboardShots([makeOutcome(9)], shotsOf(2))).toEqual([])
  })

  it('保持 outcomes 的原顺序，并带出 shot / annotation', () => {
    const picked = pickFilmStoryboardShots([makeOutcome(1), makeOutcome(0)], shotsOf(2))
    expect(picked.map((item) => item.index)).toEqual([1, 0])
    expect(picked[0].shot.index).toBe(1)
    expect(picked[0].annotation.shotSize).toBe('中景')
  })
})

describe('buildFilmStoryboardForm', () => {
  it('每镜头一个分镜：id 稳定、标题自动编号、motion 走运镜', () => {
    const form = buildFilmStoryboardForm({
      picked: pickedOf(2),
      mode: 'image',
      imageModelId: 'img-1',
      videoModelId: '',
      overview: OVERVIEW,
    })
    expect(form.shots.map((shot) => shot.id)).toEqual(['film-0-0', 'film-1-1'])
    expect(form.shots.map((shot) => shot.title)).toEqual(['镜头 01', '镜头 02'])
    expect(form.shots[0].prompt).toContain('【景别】中景')
    expect(form.shots[0].motion).toBe('无法确认')
    expect(form.script).toBe('室内对话。')
    expect(form.context).toBe('')
    expect(form.mode).toBe('image')
    expect(form.imageModelId).toBe('img-1')
  })

  it('motion 超 240 码点被截断', () => {
    const picked: FilmStoryboardShot[] = [
      { index: 0, shot: makeShot(0), annotation: { ...ANNOTATION, movement: '运'.repeat(MAX_SHOT_MOTION + 10) } },
    ]
    const form = buildFilmStoryboardForm({ picked, mode: 'image', imageModelId: 'img-1', videoModelId: '' })
    expect(Array.from(form.shots[0].motion)).toHaveLength(MAX_SHOT_MOTION)
  })

  it('没有归纳时 script 为空，context 超 800 被截断', () => {
    const form = buildFilmStoryboardForm({
      picked: pickedOf(1),
      mode: 'image',
      imageModelId: 'img-1',
      videoModelId: '',
      context: '  场'.repeat(MAX_STORYBOARD_CONTEXT),
      overview: null,
    })
    expect(form.script).toBe('')
    expect(Array.from(form.context)).toHaveLength(MAX_STORYBOARD_CONTEXT)
  })

  it('归纳摘要超 6000 被截断', () => {
    const form = buildFilmStoryboardForm({
      picked: pickedOf(1),
      mode: 'image',
      imageModelId: 'img-1',
      videoModelId: '',
      overview: { ...OVERVIEW, summary: '要'.repeat(MAX_STORYBOARD_SCRIPT + 100) },
    })
    expect(Array.from(form.script)).toHaveLength(MAX_STORYBOARD_SCRIPT)
  })
})

describe('planFilmStoryboard：入口闸门', () => {
  const base = { picked: pickedOf(1), mode: 'image' as const, imageModelId: 'img-1', videoModelId: '' }

  it('没有可用镜头 → 先完成拉片', () => {
    expect(planFilmStoryboard({ ...base, picked: [] })).toEqual({
      ok: false,
      blockers: ['没有可用的镜头结果，先完成 AI 拉片'],
    })
  })

  it('没选图片模型 → 先选图片模型', () => {
    expect(planFilmStoryboard({ ...base, imageModelId: '' })).toEqual({
      ok: false,
      blockers: ['先选一个图片模型'],
    })
  })

  it('图片+视频模式缺视频模型 → 报缺视频模型', () => {
    expect(planFilmStoryboard({ ...base, mode: 'image-video' })).toEqual({
      ok: false,
      blockers: ['图片+视频模式下还要选一个视频模型'],
    })
  })

  it('纯图片模式不需要视频模型', () => {
    expect(planFilmStoryboard(base).ok).toBe(true)
  })
})

describe('planFilmStoryboard：分批与落点', () => {
  it('正好 12 镜只有一批，origin 归零', () => {
    const plan = planFilmStoryboard({ picked: pickedOf(MAX_SHOTS), mode: 'image', imageModelId: 'img-1', videoModelId: '' })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.batches).toHaveLength(1)
    expect(plan.batches[0].origin).toEqual({ x: 0, y: 0 })
    expect(plan.batches[0].shotNumbers).toEqual(Array.from({ length: MAX_SHOTS }, (_, i) => i + 1))
  })

  it('13 镜分两批：12 + 1，第二批向下排开 560×12', () => {
    const plan = planFilmStoryboard({ picked: pickedOf(13), mode: 'image', imageModelId: 'img-1', videoModelId: '' })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.batches.map((batch) => batch.form.shots.length)).toEqual([12, 1])
    expect(plan.batches[1].origin).toEqual({ x: 0, y: 560 * MAX_SHOTS })
    expect(plan.batches[1].shotNumbers).toEqual([13])
    expect(plan.batches[1].batch).toBe(1)
  })

  it('25 镜分三批，落点逐批递增且互不重叠', () => {
    const plan = planFilmStoryboard({ picked: pickedOf(25), mode: 'image', imageModelId: 'img-1', videoModelId: '' })
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.batches.map((batch) => batch.form.shots.length)).toEqual([12, 12, 1])
    expect(plan.batches.map((batch) => batch.origin.y)).toEqual([0, 6720, 13440])
    expect(plan.batches.map((batch) => batch.shotNumbers[0])).toEqual([1, 13, 25])
  })
})

describe('saveFilmStoryboard：分批插入', () => {
  it('单批成功：落点 = 源节点落点，返回插入节点数', async () => {
    const { insertStoryboard, calls } = makeInserter(() => ({ ok: true, added: 3 }))
    const result = await saveFilmStoryboard({
      picked: pickedOf(3),
      mode: 'image',
      imageModelId: 'img-1',
      videoModelId: '',
      origin: { x: 40, y: 60 },
      binding: BINDING,
      isLive: () => true,
      listModels: async () => MODELS,
      insertStoryboard,
    })

    expect(result).toEqual({ ok: true, batches: 1, added: 3 })
    expect(calls).toHaveLength(1)
    expect(calls[0].origin).toEqual({ x: 40, y: 60 })
    expect(calls[0].models).toBe(MODELS)
    expect(calls[0].binding).toEqual(BINDING)
  })

  it('两批各自累加落点，每批都重新读目录', async () => {
    const listModels = vi.fn(async () => MODELS)
    const { insertStoryboard, calls } = makeInserter(() => ({ ok: true, added: 12 }))
    const result = await saveFilmStoryboard({
      picked: pickedOf(13),
      mode: 'image',
      imageModelId: 'img-1',
      videoModelId: '',
      origin: { x: 10, y: 20 },
      binding: BINDING,
      isLive: () => true,
      listModels,
      insertStoryboard,
    })

    expect(result).toEqual({ ok: true, batches: 2, added: 24 })
    expect(listModels).toHaveBeenCalledTimes(2)
    expect(calls.map((call) => call.origin)).toEqual([
      { x: 10, y: 20 },
      { x: 10, y: 20 + 560 * MAX_SHOTS },
    ])
  })

  it('第二批插入失败：停在第二批，第一批保留并报批号', async () => {
    const { insertStoryboard } = makeInserter((index) =>
      index === 0 ? { ok: true, added: 12 } : { ok: false, added: 0 },
    )
    const result = await saveFilmStoryboard({
      picked: pickedOf(13),
      mode: 'image',
      imageModelId: 'img-1',
      videoModelId: '',
      origin: { x: 0, y: 0 },
      binding: BINDING,
      isLive: () => true,
      listModels: async () => MODELS,
      insertStoryboard,
    })

    expect(result).toEqual({
      ok: false,
      batches: 1,
      added: 12,
      message: '第 2 批插入失败，画布未改动',
    })
  })

  it('插入替身自带失败说明时优先用它', async () => {
    const { insertStoryboard } = makeInserter(() => ({ ok: false, added: 0, message: '预算不足' }))
    const result = await saveFilmStoryboard({
      picked: pickedOf(1),
      mode: 'image',
      imageModelId: 'img-1',
      videoModelId: '',
      origin: { x: 0, y: 0 },
      binding: BINDING,
      isLive: () => true,
      listModels: async () => MODELS,
      insertStoryboard,
    })
    expect(result.message).toBe('预算不足')
    expect(result.batches).toBe(0)
  })

  it('绘画布失效：第二批前 isLive 变 false，第一批保留', async () => {
    let live = true
    const { insertStoryboard } = makeInserter(() => {
      live = false
      return { ok: true, added: 12 }
    })
    const listModels = vi.fn(async () => MODELS)
    const result = await saveFilmStoryboard({
      picked: pickedOf(13),
      mode: 'image',
      imageModelId: 'img-1',
      videoModelId: '',
      origin: { x: 0, y: 0 },
      binding: BINDING,
      isLive: () => live,
      listModels,
      insertStoryboard,
    })

    expect(result).toEqual({
      ok: false,
      batches: 1,
      added: 12,
      message: '画布或账号已经变了，已插入前 1 批，剩下的没有插入',
    })
    expect(listModels).toHaveBeenCalledTimes(1)
  })

  it('一上来就失效：一个节点都不插', async () => {
    const { insertStoryboard } = makeInserter(() => ({ ok: true, added: 1 }))
    const result = await saveFilmStoryboard({
      picked: pickedOf(1),
      mode: 'image',
      imageModelId: 'img-1',
      videoModelId: '',
      origin: { x: 0, y: 0 },
      binding: BINDING,
      isLive: () => false,
      listModels: async () => MODELS,
      insertStoryboard,
    })

    expect(result.ok).toBe(false)
    expect(result.added).toBe(0)
    expect(result.message).toBe('画布或账号已经变了，请重新打开拉片窗口')
    expect(insertStoryboard).not.toHaveBeenCalled()
  })

  it('读目录失败：不插入任何节点', async () => {
    const { insertStoryboard } = makeInserter(() => ({ ok: true, added: 1 }))
    const result = await saveFilmStoryboard({
      picked: pickedOf(1),
      mode: 'image',
      imageModelId: 'img-1',
      videoModelId: '',
      origin: { x: 0, y: 0 },
      binding: BINDING,
      isLive: () => true,
      listModels: async () => {
        throw new Error('网络错误')
      },
      insertStoryboard,
    })

    expect(result.message).toBe('读取模型目录失败，请稍后重试')
    expect(insertStoryboard).not.toHaveBeenCalled()
  })

  it('模型下架时用新鲜目录复核，拦在这一批', async () => {
    const { insertStoryboard } = makeInserter(() => ({ ok: true, added: 12 }))
    const result = await saveFilmStoryboard({
      picked: pickedOf(13),
      mode: 'image',
      imageModelId: 'img-1',
      videoModelId: '',
      origin: { x: 0, y: 0 },
      binding: BINDING,
      // 第一批插入之后就下架
      isLive: () => true,
      listModels: (() => {
        let call = 0
        return async () => {
          call += 1
          return call === 1 ? MODELS : [VIDEO_MODEL]
        }
      })(),
      insertStoryboard,
    })

    expect(result.ok).toBe(false)
    expect(result.batches).toBe(1)
    expect(result.added).toBe(12)
    expect(result.message).toBe('第 2 批无法插入：所选图片模型已下架或被停用，请重新选择')
    expect(insertStoryboard).toHaveBeenCalledTimes(1)
  })

  it('计划失败（没选模型）时不发任何调用', async () => {
    const { insertStoryboard } = makeInserter(() => ({ ok: true, added: 1 }))
    const listModels = vi.fn(async () => MODELS)
    const result = await saveFilmStoryboard({
      picked: pickedOf(1),
      mode: 'image',
      imageModelId: '',
      videoModelId: '',
      origin: { x: 0, y: 0 },
      binding: BINDING,
      isLive: () => true,
      listModels,
      insertStoryboard,
    })

    expect(result).toEqual({ ok: false, batches: 0, added: 0, message: '先选一个图片模型' })
    expect(listModels).not.toHaveBeenCalled()
    expect(insertStoryboard).not.toHaveBeenCalled()
  })

  it('图片+视频模式下一批 12 镜为 24 个节点（added 由 store 决定）', async () => {
    const { insertStoryboard, calls } = makeInserter((_index, form) => ({
      ok: true,
      added: (form as { shots: unknown[] }).shots.length * 2,
    }))
    const result = await saveFilmStoryboard({
      picked: pickedOf(12),
      mode: 'image-video',
      imageModelId: 'img-1',
      videoModelId: 'vid-1',
      origin: { x: 0, y: 0 },
      binding: BINDING,
      isLive: () => true,
      listModels: async () => MODELS,
      insertStoryboard,
    })

    expect(result).toEqual({ ok: true, batches: 1, added: 24 })
    expect(calls[0].form).toMatchObject({ mode: 'image-video', videoModelId: 'vid-1' })
  })
})
