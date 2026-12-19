import type { NodeKind } from '@huabu/shared'

import type { CanvasEdgeDto, CanvasGroupDto, CanvasNodeDto, ModelDto } from '@/api/client'
import { priceNote, type GuidedPriceNote } from '@/canvas/balances'
import { PARAM_REFS_MAX, type GraphDraft } from '@/store/graphCodec'

/**
 * 分镜创作向导的**纯**规划层。
 *
 * 这里只做三件事：按空行把脚本整理成镜头、校验用户选的模型与文字长度、
 * 把计划排成一张可以直接交给 `insertGraph` 的图。它不读 store、不发请求、
 * 不生成、不扣费，也不调用任何模型 —— "按空行整理"是一条真实可解释的本地规则，
 * 界面上不能把它说成 AI 自动拆稿。
 */

export type StoryboardMode = 'image' | 'image-video'

export interface StoryboardShot {
  /** 窗口内稳定排序用；每次整理/新增都换新 id */
  id: string
  title: string
  prompt: string
  motion: string
}

export interface StoryboardForm {
  script: string
  /** 统一画面设定：角色 / 场景 / 风格，拼进每个图片 prompt */
  context: string
  mode: StoryboardMode
  /** `String(uid ?? id)`，必须精确命中目录里的一条 */
  imageModelId: string
  videoModelId: string
  shots: StoryboardShot[]
  /**
   * 可选：**一张**共用角色参考图（真实素材库 `assets.id`，UUID）。
   *
   * 缺省 / 空字符串表示原来的无图模式。非空时它会被写进每个图片镜头的
   * `params.ref_asset_ids`，视频仍只接本镜头生成出来的图片。
   * 非空但非法（类型不对、不是 UUID）**不能**被悄悄当成没选图 —— 那会
   * 静默降级成无图插入，用户以为角色图生效了。
   */
  referenceAssetId?: string
  /**
   * 可选：**一组**共用角色参考图（R34 多角色拆镜）。
   *
   * 与 `referenceAssetId` 合并去重后最多 `MAX_STORYBOARD_REFS` 张，整套写进每个
   * 图片节点的 `params.ref_asset_ids`。校验口径与单张完全一致：任一非法（类型不对、
   * 不是 UUID、超过上限）都整批拒绝，绝不悄悄丢掉某一张后照常插入。
   */
  referenceAssetIds?: readonly string[]
}

/** 本批上限。全部按 trim 后长度校验，绝不悄悄截断。 */
export const MAX_STORYBOARD_SCRIPT = 6000
export const MAX_STORYBOARD_CONTEXT = 800
export const MAX_SHOTS = 12
export const MAX_SHOT_TITLE = 40
export const MAX_SHOT_PROMPT = 600
export const MAX_SHOT_MOTION = 240

/** 图片+视频模式下运动描述为空时的默认值（空串=不预设运镜，由用户填写） */
export const DEFAULT_STORYBOARD_MOTION = ''

/**
 * 布局尺寸。
 *
 * 分组边框由既有 `GroupFrames` 按"成员包围盒 + 32 留白"实时算，
 * 未测量节点按 350×420 兜底，所以这里不改渲染器，只给新建分组的初值。
 */
export const STORYBOARD_ROW_GAP = 560
export const STORYBOARD_COL_GAP = 420
export const STORYBOARD_GROUP_PAD = 32
export const STORYBOARD_GROUP_HEIGHT = 484
/** 未测量节点宽度：与 GroupFrames 的 NODE_W 一致 */
const NODE_WIDTH = 350

export type ParseResult =
  | { ok: true; shots: StoryboardShot[] }
  | { ok: false; message: string }

/** 自动标题：`镜头 01`。标题仍是这个形态时跟随重排更新。 */
export function autoShotTitle(index: number): string {
  return `镜头 ${String(index + 1).padStart(2, '0')}`
}

/** 标题是否还是"自动编号"形态（用户没改过） */
export function isAutoTitle(title: string): boolean {
  return /^镜头 \d{2}$/.test(title.trim())
}

/** 节点/分组名：编号永远取当前顺序；用户改过标题就附在后面。 */
export function shotLabel(index: number, title: string): string {
  const auto = autoShotTitle(index)
  const text = title.trim()
  if (!text || text === auto) return auto
  return `${auto} · ${text}`
}

const trimmed = (value: string | undefined) => (typeof value === 'string' ? value.trim() : '')

/**
 * 文本长度按 **Unicode 码点** 计，与服务端 Python `len()` 同一口径。
 *
 * `String.length` 是 UTF-16 码元数：一个 emoji（如 🎬）算 2，而服务端算 1。
 * 于是"21-40 个 emoji 的标题"会出现服务端接受、前端却拦下的自相矛盾 —— 用户已经
 * 付过费的镜头回填不进来，或者根本插不进去。文本上限一律用这个函数比较；
 * **数组/镜头条数**仍然用 `length`，那是元素个数，不是字数。
 */
export function textLength(value: string): number {
  return Array.from(value).length
}

/** 素材库里的真实 `assets.id` 是 UUID；这里只做形态校验，归属仍由服务端权威确认 */
const ASSET_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type StoryboardReferenceReading =
  | { ok: true; id: string | null }
  | { ok: false; blocker: string }

/**
 * 读取可选的角色参考图 id。
 *
 * 三种结果必须分得开：
 * - `id: null`：真的没选（缺省 / 空串 / 只有空白）→ 原无图模式；
 * - `id`：形态合法的素材 id（归属与类型仍要 `validateAssets` 证明）；
 * - `blocker`：运行时给了非法类型或非 UUID 的非空值 —— 整批拒绝，
 *   绝不悄悄去掉后按无图插入。
 */
export function readStoryboardReferenceId(value: unknown): StoryboardReferenceReading {
  // 只有"字段缺省"和"空字符串"表示没选图；`null` 是运行时非法类型 —— 不是没选图，
  // 不能被悄悄当成无图模式放行（那会让调用方以为参考图生效了）。
  if (value === undefined) return { ok: true, id: null }
  if (typeof value !== 'string') {
    return { ok: false, blocker: '角色参考图参数无效，请重新选择' }
  }
  const id = value.trim()
  if (!id) return { ok: true, id: null }
  if (!ASSET_UUID_RE.test(id)) {
    return { ok: false, blocker: '角色参考图 id 无效，请重新从素材库选择' }
  }
  return { ok: true, id }
}

/**
 * 一个镜头最多几张参考图。
 *
 * 直接取 `graphCodec.PARAM_REFS_MAX`：前端规划、画布编解码、服务端校验必须是同一个
 * 数字，任何一处单独放大都会在落图后才炸（节点参数被判非法，整张画布存不进去）。
 */
export const MAX_STORYBOARD_REFS = PARAM_REFS_MAX

/** 参考图参数非法时的统一提示（R9 起沿用；"角色"二字让用户知道指的是哪张图） */
export const INVALID_STORYBOARD_REF_BLOCKER = '角色参考图参数无效，请重新选择'

export type StoryboardRefsReading =
  | { ok: true; ids: string[] }
  | { ok: false; blocker: string }

/**
 * 把「单张参考图」与「多张参考图」两处来源合并成一个去重列表。
 *
 * 顺序固定：`referenceAssetId` 在前，其余按 `referenceAssetIds` 传入顺序 —— 用户
 * 第一个选的角色决定首图，不能因为合并顺序变了就让画面主体漂移。
 *
 * 三种结果必须分得开（和 `readStoryboardReferenceId` 同一口径）：
 * - `ids: []`：两处都空 / 只有空白 → 原无图模式；
 * - `ids`：全部形态合法（归属与类型仍要 `validateAssets` 证明）；
 * - `blocker`：任一来源非法（非字符串、不是 UUID、合并后超上限）→ **整批拒绝**。
 *   绝不安静地丢掉坏的那一张后按剩下的插入 —— 用户会以为三个角色都带上了。
 */
export function normalizeStoryboardRefs(form: {
  referenceAssetId?: string
  referenceAssetIds?: readonly string[]
}): StoryboardRefsReading {
  // 单张来源复用 R9 的读取口径：缺省/空白 = 没选图，非字符串 = 非法整批拒绝。
  // 只是把提示统一成同一句，避免单张和多张对用户说两句不同的话。
  const single = readStoryboardReferenceId(form.referenceAssetId)
  if (!single.ok) return { ok: false, blocker: INVALID_STORYBOARD_REF_BLOCKER }

  // 运行时可能塞进来任何东西（面板状态、回放的历史表单）：不是数组就整体非法，
  // 不能当空列表 —— 那等于把用户选的角色图静默丢掉。
  const many: unknown = form.referenceAssetIds
  if (many !== undefined && !Array.isArray(many)) {
    return { ok: false, blocker: INVALID_STORYBOARD_REF_BLOCKER }
  }

  const ids: string[] = []
  const seen = new Set<string>()
  const push = (value: unknown): string | null => {
    if (typeof value !== 'string') return INVALID_STORYBOARD_REF_BLOCKER
    const id = value.trim()
    // 空白元素按"没填"处理：与单张来源的空字符串一致，不当成非法 UUID
    if (!id) return null
    if (!ASSET_UUID_RE.test(id)) return INVALID_STORYBOARD_REF_BLOCKER
    // 去重但保留首次出现顺序：同一个角色重复出现不该多占一个参考图名额。
    // 键用大小写无关形态 —— UUID 本来不分大小写，同一张图写两种大小写还是同一张；
    // 值仍原样保留用户/调用方传入的那一份，不改写既有 R9 的 id 形态。
    const key = id.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      ids.push(id)
    }
    return null
  }

  const sources: unknown[] = single.id === null ? [] : [single.id]
  if (Array.isArray(many)) {
    for (const value of many as unknown[]) sources.push(value)
  }
  for (const value of sources) {
    const blocker = push(value)
    if (blocker) return { ok: false, blocker }
  }

  if (ids.length > MAX_STORYBOARD_REFS) {
    return {
      ok: false,
      blocker: `一个镜头最多 ${MAX_STORYBOARD_REFS} 张参考图（现在 ${ids.length} 张），请去掉一些`,
    }
  }
  return { ok: true, ids }
}


function newShotId(): string {
  // 浏览器与 Node 20+ 都提供 crypto.randomUUID；测试里也不 stub，直接用真值
  return `shot-${crypto.randomUUID()}`
}

/**
 * 按空行整理：规范化 CRLF，一个或多个空白行分段，段内文字（含换行）原样保留。
 *
 * 不扩写、不润色、不调用模型；失败时一段都不用，调用方负责保住原脚本与已有镜头。
 */
export function parseStoryboardScript(script: string): ParseResult {
  const normalized = script.replace(/\r\n?/g, '\n')
  if (textLength(trimmed(normalized)) > MAX_STORYBOARD_SCRIPT) {
    return {
      ok: false,
      message: `脚本超过 ${MAX_STORYBOARD_SCRIPT} 字，未做任何修改；请分段粘贴后再整理`,
    }
  }
  const paragraphs = normalized
    .split(/\n[ \t]*\n/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)

  if (paragraphs.length === 0) {
    return { ok: false, message: '这段脚本没有可分镜的内容：请先用一个空行把每个镜头分开' }
  }
  if (paragraphs.length > MAX_SHOTS) {
    return {
      ok: false,
      message: `脚本整理出 ${paragraphs.length} 个镜头，超过上限 ${MAX_SHOTS} 个，未做任何修改；请删减后再整理`,
    }
  }
  return {
    ok: true,
    shots: paragraphs.map((prompt, index) => ({
      id: newShotId(),
      title: autoShotTitle(index),
      prompt,
      motion: '',
    })),
  }
}

export interface StoryboardPlannedNode {
  kind: Extract<NodeKind, 'image' | 'video'>
  title: string
  prompt: string
  modelId: string
  /** 只出现在图片节点：本批共用角色参考图，1..MAX_STORYBOARD_REFS 张（真实 asset id，不冒充产物） */
  refAssetIds?: string[]
}

export interface StoryboardPlannedShot {
  /** 0 基序号：决定行位置与编号 */
  index: number
  label: string
  image: StoryboardPlannedNode
  video?: StoryboardPlannedNode
}

export interface StoryboardPrice {
  kind: 'image' | 'video'
  title: string
  modelId: string
  count: number
  note: GuidedPriceNote
}

export interface StoryboardPlan {
  ok: boolean
  blockers: string[]
  mode: StoryboardMode
  shots: StoryboardPlannedShot[]
  prices: StoryboardPrice[]
  nodeCount: number
  edgeCount: number
}

/**
 * 按 `String(uid ?? id)` 精确绑定；找不到就是下架/停用，不退到同 id 的另一条。
 * 同名模型挂在不同供应商下时，只有 uid 能区分，绝不能"差不多就行"。
 */
function bindModel(
  models: ModelDto[],
  pickedId: string,
  kind: NodeKind,
  options: { label: string; needReference: boolean; referenceBlocker?: string },
): { model?: ModelDto; blocker?: string } {
  const id = trimmed(pickedId)
  if (!id) return { blocker: `请选择${options.label}` }
  const found = models.find((model) => String(model.uid ?? model.id) === id)
  if (!found) return { blocker: `所选${options.label}已下架或被停用，请重新选择` }
  if (found.kind !== kind) return { blocker: `所选${options.label}类型不匹配，请重新选择` }
  if (options.needReference && found.supports_reference !== true) {
    return { blocker: options.referenceBlocker ?? `该${options.label}不支持参考图，请更换模型` }
  }
  return { model: found }
}

/**
 * 构计划。任何 blocker 存在时 `shots` 为空 —— 调用方不可能"插一半"。
 * `prices` 只要模型已绑定就给，方便窗口在编辑过程中实时显示逐类单价。
 */
export function planStoryboard(form: StoryboardForm, models: ModelDto[]): StoryboardPlan {
  const blockers: string[] = []
  const mode = form.mode === 'image-video' ? 'image-video' : 'image'
  const context = trimmed(form.context)
  const script = form.script ?? ''

  if (textLength(script.replace(/\r\n?/g, '\n').trim()) > MAX_STORYBOARD_SCRIPT) {
    blockers.push(`脚本不能超过 ${MAX_STORYBOARD_SCRIPT} 字`)
  }
  if (textLength(context) > MAX_STORYBOARD_CONTEXT) {
    blockers.push(`统一画面设定不能超过 ${MAX_STORYBOARD_CONTEXT} 字`)
  }

  const shots = Array.isArray(form.shots) ? form.shots : []
  if (shots.length === 0) blockers.push('没有可插入的镜头：请先整理脚本或新增镜头')
  if (shots.length > MAX_SHOTS) blockers.push(`最多 ${MAX_SHOTS} 个镜头，请先删减`)

  shots.forEach((shot, index) => {
    const at = `第 ${index + 1} 个镜头`
    if (textLength(trimmed(shot.title)) > MAX_SHOT_TITLE) {
      blockers.push(`${at}标题不能超过 ${MAX_SHOT_TITLE} 字`)
    }
    const prompt = trimmed(shot.prompt)
    if (!prompt) blockers.push(`${at}缺少画面描述`)
    else if (textLength(prompt) > MAX_SHOT_PROMPT) {
      blockers.push(`${at}画面描述不能超过 ${MAX_SHOT_PROMPT} 字`)
    }
    if (textLength(trimmed(shot.motion)) > MAX_SHOT_MOTION) {
      blockers.push(`${at}运动描述不能超过 ${MAX_SHOT_MOTION} 字`)
    }
  })

  // 共用角色参考图：单张与多张合并去重，任一非法或超上限就整批拒绝；
  // 一张都没有时保持原来的"任意图片模型"能力
  const refs = normalizeStoryboardRefs(form)
  if (!refs.ok) blockers.push(refs.blocker)
  const referenceIds = refs.ok ? refs.ids : []
  const needReference = referenceIds.length > 0

  const image = bindModel(models, form.imageModelId, 'image', {
    label: '图片模型',
    needReference,
    referenceBlocker: '所选图片模型不支持参考图，请手动重新选择（不会自动换模型）',
  })
  if (image.blocker) blockers.push(image.blocker)

  const needsVideo = mode === 'image-video'
  const video = needsVideo
    ? bindModel(models, form.videoModelId, 'video', { label: '视频模型', needReference: true })
    : {}
  if (video.blocker) blockers.push(video.blocker)

  const prices: StoryboardPrice[] = []
  if (image.model) {
    prices.push({
      kind: 'image',
      title: `图片分镜 × ${shots.length} 个镜头`,
      modelId: trimmed(form.imageModelId),
      count: shots.length,
      note: priceNote(image.model),
    })
  }
  if (needsVideo && video.model) {
    prices.push({
      kind: 'video',
      title: `镜头视频 × ${shots.length} 个镜头`,
      modelId: trimmed(form.videoModelId),
      count: shots.length,
      note: priceNote(video.model),
    })
  }

  const nodeCount = blockers.length === 0 ? shots.length * (needsVideo ? 2 : 1) : 0
  const edgeCount = blockers.length === 0 && needsVideo ? shots.length : 0

  if (blockers.length > 0) {
    return { ok: false, blockers, mode, shots: [], prices, nodeCount: 0, edgeCount: 0 }
  }

  const planned: StoryboardPlannedShot[] = shots.map((shot, index) => {
    const label = shotLabel(index, shot.title)
    const imagePrompt = context ? `${context}\n\n${trimmed(shot.prompt)}` : trimmed(shot.prompt)
    const imageNode: StoryboardPlannedNode = {
      kind: 'image',
      title: label,
      prompt: imagePrompt,
      modelId: trimmed(form.imageModelId),
    }
    // 共用参考图只写进图片节点；视频仍由 image→video 连线拿本镜头产物。
    // 每个节点各拿一份拷贝：ref_asset_ids 是可编辑参数，共享同一个数组会被一次误改带到整批
    if (referenceIds.length > 0) imageNode.refAssetIds = [...referenceIds]
    if (!needsVideo) return { index, label, image: imageNode }
    const motion = trimmed(shot.motion) || DEFAULT_STORYBOARD_MOTION  // 空串 → 视频节点 prompt 为空，由用户或 AI 补
    return {
      index,
      label,
      image: imageNode,
      video: {
        kind: 'video',
        title: `${label}（视频）`,
        prompt: motion,
        modelId: trimmed(form.videoModelId),
      },
    }
  })

  return { ok: true, blockers: [], mode, shots: planned, prices, nodeCount, edgeCount }
}

/** 新建分组的初值：左右留白 32、高度 484；宽度按列数算，成员测量后由渲染器接管 */
function groupBox(shot: StoryboardPlannedShot, origin: { x: number; y: number }) {
  const columns = shot.video ? 2 : 1
  return {
    x: origin.x - STORYBOARD_GROUP_PAD,
    y: origin.y + shot.index * STORYBOARD_ROW_GAP - STORYBOARD_GROUP_PAD,
    w: (columns - 1) * STORYBOARD_COL_GAP + NODE_WIDTH + STORYBOARD_GROUP_PAD * 2,
    h: STORYBOARD_GROUP_HEIGHT,
  }
}

function toDto(
  node: StoryboardPlannedNode,
  id: string,
  x: number,
  y: number,
): CanvasNodeDto {
  const params: Record<string, unknown> = { prompt: node.prompt, model_id: node.modelId }
  // 未选图的旧节点参数保持原形：不写空数组，不改变已有序列化结果
  if (node.refAssetIds && node.refAssetIds.length > 0) params.ref_asset_ids = node.refAssetIds
  return {
    id,
    kind: node.kind,
    title: node.title,
    x,
    y,
    status: 'idle',
    params,
    asset_id: null,
  }
}

/**
 * 计划 → 图定义。每镜头一个分组：图片模式 1 节点；图片+视频 2 节点 1 连线（只在组内）。
 * 无效计划返回空图，绝不产出半张。
 */
export function buildStoryboardGraph(
  plan: StoryboardPlan,
  origin: { x: number; y: number },
  newId: (kind: string) => string,
): GraphDraft {
  if (!plan.ok || plan.shots.length === 0) return { nodes: [], edges: [], groups: [] }

  const nodes: CanvasNodeDto[] = []
  const edges: CanvasEdgeDto[] = []
  const groups: CanvasGroupDto[] = []

  for (const shot of plan.shots) {
    const x = origin.x
    const y = origin.y + shot.index * STORYBOARD_ROW_GAP
    const imageId = newId('image')
    nodes.push(toDto(shot.image, imageId, x, y))

    const memberIds = [imageId]
    if (shot.video) {
      const videoId = newId('video')
      nodes.push(toDto(shot.video, videoId, x + STORYBOARD_COL_GAP, y))
      edges.push({ id: `edge-${imageId}-${videoId}`, source: imageId, target: videoId })
      memberIds.push(videoId)
    }

    groups.push({
      id: `group-${imageId}`,
      name: shot.label,
      ...groupBox(shot, origin),
      member_ids: memberIds,
    })
  }

  return { nodes, edges, groups }
}
