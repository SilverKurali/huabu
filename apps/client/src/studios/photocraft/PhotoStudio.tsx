/**
 * 图像编辑台（PhotoCraft）：宿主组件封装。
 *
 * 外层只要给素材 + 回存回调，就能打开一个真实可用的图像编辑器；
 * 上游 Web 版没有命令 API 的限制由 StudioHost 原样展示，不在外面假装有按钮。
 */
import { StudioHost } from '@/studios/host/StudioHost'
import type { StudioHostProps } from '@/studios/types'

export type PhotoStudioProps = Omit<StudioHostProps, 'kind' | 'title'>

export function PhotoStudio(props: PhotoStudioProps) {
  return <StudioHost kind="photo" title="图像编辑台" {...props} />
}
