/**
 * 视频拉片 → 分镜节点：把逐镜头标注整理成 `StoryboardForm`，复用现有的
 * `planStoryboard` + `insertStoryboard` 批量建节点。
 *
 * 这里**不新造插入逻辑**，也不改 `store/canvas.ts`：拉片结果最终就是一份普通的分镜
 * 表单（每镜头一个分组，图片节点带画面描述、视频节点带运镜），走和"分镜创作向导"
 * 完全同一条路径 —— 同样的模型校验、同样的预算检查、同样的一次撤销。
 *
 * 两个真实约束必须在 UI 上说清楚，不能靠静默截断掩盖：
 * 1. 一批最多 `MAX_SHOTS`（12）个镜头，超过就**分批**插入（每批一条撤销记录）；
 * 2. 单镜头 prompt 上限 `MAX_SHOT_PROMPT`（600 码点），超长时明确标注"已截断"。
 */
import type { ModelDto } from '@/api/client'
import {
  MAX_SHOTS,
  MAX_SHOT_MOTION,
  MAX_SHOT_PROMPT,
  MAX_STORYBOARD_CONTEXT,
  MAX_STORYBOARD_SCRIPT,
  autoShotTitle,
  planStoryboard,
  textLength,
  type StoryboardForm,
  type StoryboardMode,
  type StoryboardShot,
} from '@/canvas/storyboard/planner'
import type { CanvasBinding } from '@/store/canvas'

import type { FilmShotOutcome } from './aiShotAnalysis'
import type { FilmShot } from './filmAnalysis'
import type { OverviewAnnotation, ShotAnnotation } from './filmPrompts'

/** 截断标记：让用户一眼看出这条 prompt 没装下完整描述 */
export const TRUNCATED_SUFFIX = '…（描述过长已截断）'

/** 单镜头生成提示词里的三个标签 */
export const SHOT_SIZE_LABEL = '景别'
export const CAMERA_ANGLE_LABEL = '角度'
export const MOVEMENT_LABEL = '运镜'

/** 按 Unicode 码点截断（与服务端 `len()` 同口径，不能把 emoji 劈成两半） */
export function clampCodePoints(value: string, limit: number): string {
  const points = Array.from(value)
  if (points.length <= limit) return value
  return points.slice(0, Math.max(0, limit)).join('')
}

/**
 * 一个镜头 → 图片节点的生成提示词。
 *
 * 顺序固定为「景别 / 角度 / 运镜 / 画面」，这样用户扫一眼就能对比前后镜头；
 * 超长时只截 description，标签信息永远保留（它比细节更影响出图）。
 */
export function buildFilmShotPrompt(annotation: ShotAnnotation): string {
  const head = [
    `【${SHOT_SIZE_LABEL}】${annotation.shotSize}`,
    `【${CAMERA_ANGLE_LABEL}】${annotation.cameraAngle}`,
    `【${MOVEMENT_LABEL}】${annotation.movement}`,
  ].join('\n')
  const prefix = `${head}\n画面：`
  const room = MAX_SHOT_PROMPT - textLength(prefix) - textLength(TRUNCATED_SUFFIX)
  const description = annotation.description.trim()
  if (room <= 0) return clampCodePoints(prefix + description, MAX_SHOT_PROMPT)
  if (textLength(description) <= room) return prefix + description
  return `${prefix}${clampCodePoints(description, room)}${TRUNCATED_SUFFIX}`
}

/** 拉片结果里"能落成分镜"的镜头（分析失败的、缺标注的一律跳过） */
export interface FilmStoryboardShot {
  /** 在原视频里的 0 基镜头下标 */
  index: number
  shot: FilmShot
  annotation: ShotAnnotation
}

/** 从 outcomes 里挑出可用的镜头，保持原顺序 */
export function pickFilmStoryboardShots(
  outcomes: readonly FilmShotOutcome[],
  shots: readonly FilmShot[],
): FilmStoryboardShot[] {
  const byIndex = new Map<number, FilmShot>()
  for (const shot of shots) byIndex.set(shot.index, shot)
  const picked: FilmStoryboardShot[] = []
  for (const outcome of outcomes) {
    if (!outcome.ok || !outcome.annotation) continue
    const shot = byIndex.get(outcome.index)
    if (!shot) continue
    picked.push({ index: outcome.index, shot, annotation: outcome.annotation })
  }
  return picked
}

export interface FilmStoryboardFormInput {
  picked: readonly FilmStoryboardShot[]
  mode: StoryboardMode
  imageModelId: string
  videoModelId: string
  /** 统一画面设定（≤800 字）；留空表示不带 */
  context?: string
  /** 整段归纳（可为空：归纳失败不影响建节点） */
  overview?: OverviewAnnotation | null
}

/** 一批拉片镜头 → 一份 `StoryboardForm`（每批最多 `MAX_SHOTS` 个） */
export function buildFilmStoryboardForm(input: FilmStoryboardFormInput): StoryboardForm {
  const shots: StoryboardShot[] = input.picked.map((item, position) => ({
    // 窗口内稳定 id：拉片结果没有跨会话身份，用"批次位置 + 原镜头号"即可
    id: `film-${item.index}-${position}`,
    title: autoShotTitle(position),
    prompt: buildFilmShotPrompt(item.annotation),
    motion: clampCodePoints(item.annotation.movement, MAX_SHOT_MOTION),
  }))
  const context = clampCodePoints((input.context ?? '').trim(), MAX_STORYBOARD_CONTEXT)
  const summary = (input.overview?.summary ?? '').trim()
  return {
    script: clampCodePoints(summary, MAX_STORYBOARD_SCRIPT),
    context,
    mode: input.mode,
    imageModelId: input.imageModelId,
    videoModelId: input.videoModelId,
    shots,
  }
}

export interface FilmStoryboardBatch {
  /** 第几批（0 基） */
  batch: number
  /** 这一批覆盖的原镜头号（1 基，便于提示用户） */
  shotNumbers: number[]
  form: StoryboardForm
  /** 这一批的落点：按批次数纵向排开，批间不重叠 */
  origin: { x: number; y: number }
}

export type FilmStoryboardPlan =
  | { ok: true; batches: FilmStoryboardBatch[] }
  | { ok: false; blockers: string[] }

/** 每批占用的纵向高度（与 planner 的 STORYBOARD_ROW_GAP 同一口径） */
const BATCH_ROW_HEIGHT = 560

/**
 * 纯规划：把拉片结果切成若干批 `StoryboardForm`。
 *
 * 不读 store、不发请求。分析失败的镜头不会进批次（由调用方在界面上单独告知），
 * 否则用户会以为"少了几镜"是 bug。
 */
export function planFilmStoryboard(input: FilmStoryboardFormInput): FilmStoryboardPlan {
  if (!input.picked.length) {
    return { ok: false, blockers: ['没有可用的镜头结果，先完成 AI 拉片'] }
  }
  if (!input.imageModelId) {
    return { ok: false, blockers: ['先选一个图片模型'] }
  }
  if (input.mode === 'image-video' && !input.videoModelId) {
    return { ok: false, blockers: ['图片+视频模式下还要选一个视频模型'] }
  }
  const batches: FilmStoryboardBatch[] = []
  for (let start = 0; start < input.picked.length; start += MAX_SHOTS) {
    const slice = input.picked.slice(start, start + MAX_SHOTS)
    batches.push({
      batch: batches.length,
      shotNumbers: slice.map((item) => item.index + 1),
      form: buildFilmStoryboardForm({ ...input, picked: slice }),
      origin: { x: 0, y: batches.length * BATCH_ROW_HEIGHT * MAX_SHOTS },
    })
  }
  return { ok: true, batches }
}

export interface SaveFilmStoryboardInput extends FilmStoryboardFormInput {
  /** 源节点的落点；各批从这里向下排开 */
  origin: { x: number; y: number }
  /** 打开窗口时冻结的绑定 */
  binding: CanvasBinding
  /** 现读现比：每次 await 之后都要问一次 */
  isLive: () => boolean
  /** 现读目录（每次插入前重新拿） */
  listModels: () => Promise<ModelDto[]>
  /** 直接给 store 的方法（测试里可注入替身） */
  insertStoryboard: (
    form: StoryboardForm,
    origin: { x: number; y: number },
    validatedModels: ModelDto[],
    expectedBinding: CanvasBinding,
  ) => { ok: boolean; added: number; message?: string }
}

export interface SaveFilmStoryboardResult {
  ok: boolean
  /** 实际插入的镜头节点批数（图片+视频模式下一批 2N 个节点） */
  batches: number
  added: number
  message?: string
}

/**
 * 分批插入：每批都重新读目录、重新 `planStoryboard`，任何一批失败就停在这里，
 * 已经插进去的批次保留（它们是**真实可用的节点**，删掉比留下更糟），
 * 并如实告诉用户"插到第几批失败"。
 */
export async function saveFilmStoryboard(
  input: SaveFilmStoryboardInput,
): Promise<SaveFilmStoryboardResult> {
  const plan = planFilmStoryboard(input)
  if (!plan.ok) return { ok: false, batches: 0, added: 0, message: plan.blockers.join('；') }

  let added = 0
  let done = 0
  for (const batch of plan.batches) {
    if (!input.isLive()) {
      return {
        ok: false,
        batches: done,
        added,
        message: done
          ? `画布或账号已经变了，已插入前 ${done} 批，剩下的没有插入`
          : '画布或账号已经变了，请重新打开拉片窗口',
      }
    }
    let models: ModelDto[]
    try {
      models = await input.listModels()
    } catch {
      return {
        ok: false,
        batches: done,
        added,
        message: done ? `读取模型目录失败，已插入前 ${done} 批` : '读取模型目录失败，请稍后重试',
      }
    }
    if (!input.isLive()) {
      return {
        ok: false,
        batches: done,
        added,
        message: done ? `画布或账号已经变了，已插入前 ${done} 批` : '画布或账号已经变了，请重新打开拉片窗口',
      }
    }
    // 用新鲜目录再计划一次：模型下架/能力变化都在这批拦下
    const check = planStoryboard(batch.form, models)
    if (!check.ok) {
      return {
        ok: false,
        batches: done,
        added,
        message: `第 ${done + 1} 批无法插入：${check.blockers.join('；')}`,
      }
    }
    const origin = {
      x: input.origin.x + batch.origin.x,
      y: input.origin.y + batch.origin.y,
    }
    const result = input.insertStoryboard(batch.form, origin, models, input.binding)
    if (!result.ok) {
      return {
        ok: false,
        batches: done,
        added,
        message: result.message ?? `第 ${done + 1} 批插入失败，画布未改动`,
      }
    }
    added += result.added
    done++
  }
  return { ok: true, batches: done, added }
}
