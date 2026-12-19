/**
 * 3D 导演台（本仓库自建）：宿主组件封装。
 *
 * 与另外两个工作台同一形状：只给素材 + 回存回调，就能打开一个真实可用的三 studio。
 * 注意这里**一行都不 import three**——three 只活在 iframe 内（`public/studios/director3d/`），
 * 所以主 bundle 不会因此变大。
 */
import { StudioHost } from '@/studios/host/StudioHost'
import type { StudioHostProps } from '@/studios/types'

export type Director3DStudioProps = Omit<StudioHostProps, 'kind' | 'title'>

export function Director3DStudio(props: Director3DStudioProps) {
  return <StudioHost kind="director3d" title="3D 导演台" {...props} />
}
