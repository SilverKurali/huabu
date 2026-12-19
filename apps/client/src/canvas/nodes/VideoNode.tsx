import type { NodeProps } from '@xyflow/react'

import { AudioExtractAction } from '@/canvas/audio-extract/AudioExtractAction'
import { FilmAnalysisAction } from '@/canvas/film-analysis/FilmAnalysisAction'
import { FrameCaptureAction } from '@/canvas/frame-capture/FrameCaptureAction'
import { VideoClipAction } from '@/canvas/video-clip/VideoClipAction'
import { VideoEditAction } from '@/canvas/video-edit/VideoEditAction'
import type { CanvasNode } from '@/store/canvas'
import { NodeBody } from './NodeBody'
import { NodeCard } from './NodeCard'
import { PromptPanel } from './PromptPanel'

export default function VideoNode({ id, data, selected }: NodeProps<CanvasNode>) {
  return (
    <NodeCard
      id={id}
      data={data}
      selected={selected}
      creative
      renderFooter={(open) => <PromptPanel nodeId={id} data={data} collapsed={!open} />}
    >
      <NodeBody data={data} nodeId={id} creative />
      {/*
        R12：视频节点专属的「截取画面」入口（portal 弹窗）。
        只在真的有产物、且没有在跑的任务时渲染；其它节点类型不经过这里，
        所以不会给 image/audio/text 等节点带来任何新入口或副作用。
      */}
      <FrameCaptureAction nodeId={id} data={data} />
      {/*
        R16：视频节点专属的「提取音频」入口（portal 弹窗）。
        与「截取画面」同样的资格判定（video + 有产物 + idle/succeeded + 无 task），
        只新增一个 audio 节点；原视频/边/分组完全不动。
      */}
      <AudioExtractAction nodeId={id} data={data} />
      {/*
        R60：视频节点专属的「剪辑」入口（FilmCraft 快捷剪辑，portal 弹窗）。
        与「提取音频」同样的资格判定（video + 有产物 + idle/succeeded + 无 task），
        用服务端 FFmpeg 无损截取，生成一个新的 video 节点。
      */}
      <VideoClipAction nodeId={id} data={data} />
      {/*
        R83：视频节点专属的「编辑」入口（portal 弹窗）。
        视频增强/去字幕/抠图——服务端模型能力，结果保存为新视频节点。
      */}
      <VideoEditAction nodeId={id} data={data} />
      {/*
        拉片：视频节点专属的「视频拉片」入口（portal 弹窗）。
        与上面几个入口同样的资格判定（video + 有产物 + idle/succeeded + 无 task）。
        本地切镜不花积分，逐镜头 AI 标注前会把"要发多少次请求"写清楚并允许只选部分镜头，
        结果只新建 storyboard 节点，不改原视频/边/分组。
      */}
      <FilmAnalysisAction nodeId={id} data={data} />
    </NodeCard>
  )
}
