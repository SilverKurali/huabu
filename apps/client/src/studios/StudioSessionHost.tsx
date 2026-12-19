/**
 * 工作台挂载点：把「会话状态」接成真正的编辑器。
 *
 * - 单素材进入：带 auth 取回 Blob → 交给工作台（URL/token 不进 iframe）
 * - 空工作台：直接打开，用户自己导入本地文件
 * - 批量成片（分镜视频按顺序）：一次性把**已冻结的有序 seeds**交给剪辑台
 * - 分镜导演台：带冻结的镜头上下文打开，回存同样过 guard
 * - 导出回存：上传成新素材 → 新建画布节点，原节点与原件都不动
 *
 * 批量会话与分镜导演台会话额外带一个**导出可用性 guard**：绑定打开时的 StudioSession
 * 实例 + 画布绑定 + raw token。它刻意**不**绑定弹窗存活——弹窗正常关闭后，工作台还在，
 * 用户照样要能导出；只有在会话被关闭/换画布/换 token 之后，迟到的导出才失效。
 */
import { useCallback, useMemo } from 'react'

import { fetchAssetBlobData } from '@/api/client'
import { isSameBinding, isSameStoryboardBinding } from '@/store/canvas'
import { Director3DStudio } from '@/studios/director3d/Director3DStudio'
import { FilmStudio } from '@/studios/filmcraft/FilmStudio'
import { StudioLauncher } from '@/studios/host/StudioLauncher'
import {
  extractFirstFrameSeed,
  saveStudioExportToCanvas,
  type StudioExportGuard,
} from '@/studios/integration'
import { PhotoStudio } from '@/studios/photocraft/PhotoStudio'
import {
  closeStudio,
  readStudioToken,
  useStudioSession,
  type StudioSession,
} from '@/studios/session'
import type {
  DirectorShotContext,
  StudioExportArtifact,
  StudioKind,
  StudioPersistOutcome,
  StudioSeed,
  StudioSendToStudioHandler,
} from '@/studios/types'

/**
 * 批量会话的导出 guard：会话实例身份 + 打开时的画布绑定 + raw token 三者全对才算「还是这一次」。
 *
 * 现读现比（不缓存），所以：
 *  - 关闭工作台 → store.session 变 null → 实例不同 → 失效；
 *  - 切画布 / A→B→A → isSameBinding 为 false → 失效；
 *  - 同一 sub 在别处换 token → 原文不同 → 失效。
 */
function batchGuardFor(opened: StudioSession): StudioExportGuard {
  return {
    isCurrent: () => {
      if (useStudioSession.getState().session !== opened) return false
      if (!opened.binding) return false
      if (!isSameBinding(opened.binding)) return false
      return readStudioToken() === (opened.token ?? null)
    },
  }
}

/**
 * 分镜导演台会话的导出 guard：与批量会话同一套身份，但画布这一项用
 * `isSameStoryboardBinding`（= `isSameBinding` + "导航目标就是这张图"）。
 *
 * 与分镜表同一口径：真实切画布时 `project/store` 的 `canvasId` 先变、随后才 GET 并
 * `loadFromServer`，中间那段间隙里画布 store 还是旧图 —— 只比绑定会把参考帧节点
 * 建到一张用户已经离开的画布上。
 */
function shotGuardFor(opened: StudioSession): StudioExportGuard {
  return {
    isCurrent: () => {
      if (useStudioSession.getState().session !== opened) return false
      if (!opened.binding || !isSameStoryboardBinding(opened.binding)) return false
      return readStudioToken() === (opened.token ?? null)
    },
  }
}

export function StudioSessionHost() {
  const session = useStudioSession((s) => s.session)
  const shotContext = session?.shotContext
  /** 带分镜上下文的导演台会话：回存与关闭都按实例 + 画布绑定鉴权 */
  const shotSession = Boolean(session && session.kind === 'director3d' && session.shotContext)

  const loadAssetBlob = useCallback(
    (assetId: string) => fetchAssetBlobData(assetId),
    [],
  )

  /** 旧路径（单素材 / 空台）：保持原行为，不引入新守卫 */
  const persist = useCallback(
    (artifact: StudioExportArtifact): Promise<StudioPersistOutcome> =>
      saveStudioExportToCanvas(artifact),
    [],
  )

  /**
   * 批量会话的关闭：**只关自己那一个实例**。
   *
   * 关闭回调是绑在组件上的：A 关掉、B 打开之后，A 那个已经排队的 onClick 仍可能迟到；
   * 直接把全局 closeStudio 交出去会把 B 一起关掉。所以这里比一次实例身份。
   */
  const closeBatch = useCallback(() => {
    if (useStudioSession.getState().session === session) closeStudio()
  }, [session])

  /** 批量路径：导出回存走 guard */
  const persistBatch = useCallback(
    (artifact: StudioExportArtifact): Promise<StudioPersistOutcome> => {
      if (!session) return saveStudioExportToCanvas(artifact)
      return saveStudioExportToCanvas(artifact, batchGuardFor(session))
    },
    [session],
  )

  /** 分镜导演台路径：导出回存走带导航目标的 guard（切画布间隙里也不写） */
  const persistShot = useCallback(
    (artifact: StudioExportArtifact): Promise<StudioPersistOutcome> => {
      if (!session) return saveStudioExportToCanvas(artifact)
      return saveStudioExportToCanvas(artifact, shotGuardFor(session))
    },
    [session],
  )

  /**
   * 跨工作台联动：把当前导出产物送进另一台。
   *
   *  - 图片台 → 视频台：产物（图片）直接作为 seed；
   *  - 视频台 → 图片台：产物是视频、图片台不能吃视频，先抽第 0 帧。
   * 成功则关掉当前台、以单 seed 打开目标台；失败（抽帧/解码失败）返回 ok=false，
   * 由宿主就地提示，不切台。
   */
  const sendToStudio = useCallback<StudioSendToStudioHandler>(async (artifact, target) => {
    try {
      // 图片台与 3D 导演台都只吃图片：视频产物先抽第 0 帧再送。
      const imageOnlyTarget = target === 'photo' || target === 'director3d'
      const seed: StudioSeed =
        imageOnlyTarget && artifact.studio === 'film'
          ? await extractFirstFrameSeed(artifact)
          : { file: artifact.file }
      closeStudio()
      useStudioSession.getState().openSeed(target, seed, artifact.file.name)
      return { ok: true }
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : '未能送进另一工作台',
      }
    }
  }, [])

  const asset = useMemo(() => {
    if (!session?.assetId) return null
    return { assetId: session.assetId, name: session.label }
  }, [session])

  if (!session) return null

  // 批量成片 / 跨台 seed：seeds 是打开那一刻冻结的有序快照，直接交给真实编辑器。
  // 批量（有 binding）走 persistBatch+closeBatch；跨台 seed（无 binding）走 persist+closeStudio。
  if (session.seeds && session.seeds.length > 0) {
    const isBatch = Boolean(session.binding)
    const onExported = shotSession ? persistShot : isBatch ? persistBatch : persist
    const onClose = isBatch || shotSession ? closeBatch : closeStudio
    if (session.kind === 'director3d') {
      return (
        <Director3DStudio
          seeds={session.seeds}
          shotContext={shotContext}
          onExported={onExported}
          onClose={onClose}
          onSendToStudio={sendToStudio}
        />
      )
    }
    if (session.kind === 'photo') {
      return (
        <PhotoStudio
          seeds={session.seeds}
          onExported={onExported}
          onClose={onClose}
          onSendToStudio={sendToStudio}
        />
      )
    }
    return (
      <FilmStudio
        seeds={session.seeds}
        dubbed={session.dubbed}
        captions={session.captions}
        onExported={onExported}
        onClose={onClose}
        onSendToStudio={sendToStudio}
      />
    )
  }

  if (!asset) {
    // 空工作台：用户自己导文件；导出同样回存成新素材+新节点。
    // 分镜导演台没有素材 seed，也从这里进 —— 它的回存走 guard，其余空台保持原行为。
    if (session.kind === 'director3d') {
      return (
        <Director3DStudio
          seeds={[]}
          shotContext={shotContext}
          onExported={shotSession ? persistShot : persist}
          onClose={shotSession ? closeBatch : closeStudio}
          onSendToStudio={sendToStudio}
        />
      )
    }
    return session.kind === 'photo' ? (
      <PhotoStudio seeds={[]} onExported={persist} onClose={closeStudio} onSendToStudio={sendToStudio} />
    ) : (
      <FilmStudio seeds={[]} onExported={persist} onClose={closeStudio} onSendToStudio={sendToStudio} />
    )
  }
  return (
    <StudioLauncher
      kind={session.kind}
      asset={asset}
      loadAssetBlob={loadAssetBlob}
      onExported={persist}
      onClose={closeStudio}
      onSendToStudio={sendToStudio}
    />
  )
}
