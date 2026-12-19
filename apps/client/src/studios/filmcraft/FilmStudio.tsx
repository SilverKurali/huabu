/**
 * 视频剪辑台（FilmCraft）：宿主组件封装。
 *
 * 与图像台的差别：上游 Web 版暴露 window.filmcraft，因此这里真的可以
 * 送素材（importFiles）、触发渲染导出（file.exportMedia）并读回字节（readFile）。
 */
import { StudioHost } from '@/studios/host/StudioHost'
import type { StudioHostProps } from '@/studios/types'

export type FilmStudioProps = Omit<StudioHostProps, 'kind' | 'title'>

export function FilmStudio(props: FilmStudioProps) {
  return <StudioHost kind="film" title="视频剪辑台" {...props} />
}
