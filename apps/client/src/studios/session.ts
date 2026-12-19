/**
 * 工作台会话状态：谁在什么素材上打开了哪个工作台。
 *
 * 单独放一个极小 store，是为了让顶栏、素材库、节点卡片都能直接「打开工作台」，
 * 而不需要把回调一层层穿过画布组件。
 *
 * 会话有三条路径，形状兼容：
 *   1. 单素材（assetId）—— 原来的 `openStudio(kind, assetId, label)`；
 *   2. 空工作台（什么都不带）—— 用户自己导文件；
 *   3. 批量成片（seeds）—— 分镜视频按顺序一次带进剪辑台。
 * 批量路径额外记住**打开那一刻**的画布绑定与 raw token，只给导出回存的
 * guard 用；它们绝不进入 iframe、也不写进文件名。
 */
import { create } from 'zustand'

import type { CanvasBinding } from '@/store/canvas'
import type {
  CaptionImportPlan,
  DirectorShotContext,
  DubbedImportPlan,
  StudioKind,
  StudioSeed,
} from '@/studios/types'

export interface StudioSession {
  kind: StudioKind
  /** 从画布节点/素材库带进来的素材；空表示打开一个空工作台（用户自己导入文件） */
  assetId?: string
  /** 展示用标签 */
  label?: string
  /** 批量成片：打开那一刻冻结的**有序**种子；单素材/空台路径为 undefined */
  seeds?: StudioSeed[]
  /**
   * 打开时的画布绑定（只做回存 guard，不进 iframe）。
   * 批量成片与分镜导演台会话会带；单素材 / 空台 / 跨台 seed 路径不带。
   */
  binding?: CanvasBinding
  /** 打开时的 huabu_token 原文（只做回存 guard，不进 iframe） */
  token?: string | null
  /** 分镜导演台：从合法分镜行进入时冻结的镜头上下文；只含可序列化数据 */
  shotContext?: DirectorShotContext
  /**
   * 批量成片（可选）：带配音计划。
   *
   * 只有索引与展示名；打开后不再改（seeds 与它必须是同一次冻结的快照）。
   * 没有它就是原 video-only 路径。
   */
  dubbed?: DubbedImportPlan
  /**
   * 批量成片（可选）：带字幕计划。
   *
   * 与配音计划相互独立：只带字幕时 seeds 里只有视频，不取任何音频。
   * 没有它就是原路径（逐字节兼容）。
   */
  captions?: CaptionImportPlan
}

interface StudioSessionState {
  session: StudioSession | null
  open: (kind: StudioKind, assetId?: string, label?: string) => void
  /**
   * 分镜导演台：带着冻结的镜头上下文打开，并同时冻结画布绑定与 raw token。
   *
   * 它的产物（参考帧 PNG）要回存成**当前这张画布**的新节点，所以与批量成片同样
   * 必须有 guard —— 没有绑定就不许开（调用方负责先拿到 `canvasBinding()`）。
   */
  openShot: (shotContext: DirectorShotContext, binding: CanvasBinding, token: string | null) => void
  /**
   * 跨工作台联动：把另一个工作台的导出产物作为**唯一 seed** 直接打开目标台。
   *
   * 与 openBatch 的区别：这里**不要求 binding/token**（seed 不是库内素材，只进 iframe，
   * 不参与回存 guard），也不做"已有会话返回 false"的保护——调用方负责先 close 再 open。
   */
  openSeed: (kind: StudioKind, seed: StudioSeed, label?: string) => void
  /**
   * 打开批量成片会话。**已有活动会话时返回 false 并且不覆盖**：
   * 覆盖会让在飞的导出回存写到用户没在看的那条会话上。
   */
  openBatch: (
    seeds: StudioSeed[],
    binding: CanvasBinding,
    token: string | null,
    dubbed?: DubbedImportPlan,
    captions?: CaptionImportPlan,
  ) => boolean
  close: () => void
}

export const useStudioSession = create<StudioSessionState>((set, get) => ({
  session: null,
  open: (kind, assetId, label) => set({ session: { kind, assetId, label } }),
  openShot: (shotContext, binding, token) =>
    set({ session: { kind: 'director3d', label: shotContext.title, shotContext, binding, token } }),
  openSeed: (kind, seed, label) => set({ session: { kind, seeds: [seed], label } }),
  openBatch: (seeds, binding, token, dubbed, captions) => {
    if (!Array.isArray(seeds) || seeds.length === 0) return false
    if (get().session) return false
    // 没有计划时**不写** dubbed/captions 字段：会话形状保持与 R5 完全一致
    set({
      session:
        dubbed || captions
          ? { kind: 'film', seeds, binding, token, ...(dubbed ? { dubbed } : {}), ...(captions ? { captions } : {}) }
          : { kind: 'film', seeds, binding, token },
    })
    return true
  },
  close: () => set({ session: null }),
}))

/** 非组件环境（事件回调）里打开工作台 */
export function openStudio(kind: StudioKind, assetId?: string, label?: string): void {
  useStudioSession.getState().open(kind, assetId, label)
}

/**
 * 打开分镜成片会话：seeds 必须是**从点击那一刻冻结下来的有序快照**。
 *
 * @returns 是否真的打开了（已有活动会话 / 没有种子都为 false）
 */
export function openFilmBatch(
  seeds: StudioSeed[],
  options: {
    binding: CanvasBinding
    token: string | null
    dubbed?: DubbedImportPlan
    captions?: CaptionImportPlan
  },
): boolean {
  return useStudioSession
    .getState()
    .openBatch(seeds, options.binding, options.token, options.dubbed, options.captions)
}

export function closeStudio(): void {
  useStudioSession.getState().close()
}

/**
 * 读本机 token 原文。
 *
 * `isSameBinding` 只比服务器 + 用户 + 世代：**同一 sub 在别处换了 token**
 * 世代不变，必须单独比对原文（与 R3 AI 拆镜、R4 分镜向导同一口径）。
 */
export function readStudioToken(): string | null {
  try {
    return localStorage.getItem('huabu_token')
  } catch {
    return null
  }
}
