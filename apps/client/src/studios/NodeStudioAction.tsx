/**
 * 节点卡片上的「去工作台编辑」入口。
 *
 * 只有节点已经有产物（assetId）时才出现：没有产物就没有可编辑的素材，
 * 不渲染禁用按钮假装有功能。空工作台由顶栏/素材库的入口负责。
 */
import { canvasBinding } from '@/store/canvas'
import { openStudio, readStudioToken, useStudioSession } from '@/studios/session'
import { parseDirectorShotContext } from '@/studios/director3d/shotContext'
import type { DirectorShotContext, StudioKind } from '@/studios/types'

/**
 * 从分镜表的合法镜头行打开 3D 导演台。
 *
 * 两道闸都在这里，过不了就抛错（分镜表把原因原样显示）：
 *  1. 上下文过宿主与 iframe 共用的校验口径 —— 参考身份必须是素材 UUID，
 *     不悄悄丢掉非法的那一张再打开（用户会以为三张参考图都带上了）；
 *  2. 必须有可绑定的画布与身份。导演台的参考帧要回存成**这张画布**的新节点，
 *     没有绑定就没有 guard，上传期间切画布/换账号会把节点写到错的上下文里。
 *
 * 通过后存进会话的是规整后的**冻结副本**，以及打开那一刻的画布绑定与 raw token。
 */
export function openDirector3DShot(context: DirectorShotContext): void {
  const reading = parseDirectorShotContext(context)
  if (!reading.ok) throw new Error(`${reading.message}，未打开 3D 导演台`)
  const binding = canvasBinding()
  if (!binding) throw new Error('画布或登录身份还没准备好，未打开 3D 导演台')
  useStudioSession.getState().openShot(reading.context, binding, readStudioToken())
}

export function StudioNodeAction({
  nodeKind,
  assetId,
  title,
}: {
  /** 画布节点种类（image/video/…） */
  nodeKind: string
  assetId?: string | null
  title?: string
}) {
  if (!assetId) return null
  const studio: StudioKind | null =
    nodeKind === 'image' ? 'photo' : nodeKind === 'video' ? 'film' : null
  if (!studio) return null
  const label = studio === 'photo' ? '在图像编辑台打开' : '在视频剪辑台打开'
  return (
    <button
      type="button"
      data-testid="studio-node-action"
      onClick={(event) => {
        event.stopPropagation()
        openStudio(studio, assetId, title)
      }}
      style={{
        marginTop: 8,
        width: '100%',
        fontSize: 12,
        padding: '5px 10px',
        borderRadius: 'var(--radius-button, 10px)',
        border: '1px solid var(--border-l2, #ffffff1c)',
        background: 'transparent',
        color: 'var(--text-primary, #f5f7fa)',
        cursor: 'pointer',
      }}
    >
      {label}
    </button>
  )
}
