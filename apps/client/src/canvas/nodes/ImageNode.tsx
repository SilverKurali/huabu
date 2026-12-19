import type { NodeProps } from '@xyflow/react'

import { GridSplitAction } from '@/canvas/grid-split/GridSplitAction'
import { ImageAnnotateAction } from '@/canvas/annotate/ImageAnnotateAction'
import { ImageCropAction } from '@/canvas/image-crop/ImageCropAction'
import { ImageDescribeAction } from '@/canvas/describe/ImageDescribeAction'
import { ImageEditAction } from '@/canvas/image-edit/ImageEditAction'
import { ImageInpaintAction } from '@/canvas/image-edit/ImageInpaintAction'
import { ImagePresetsAction } from '@/canvas/image-presets/ImagePresetsAction'
import type { CanvasNode } from '@/store/canvas'
import { ImageResultVersions } from './ImageResultVersions'
import { NodeBody } from './NodeBody'
import { NodeCard } from './NodeCard'
import { PromptPanel } from './PromptPanel'

export default function ImageNode({ id, data, selected }: NodeProps<CanvasNode>) {
  return (
    <NodeCard
      id={id}
      data={data}
      selected={selected}
      creative
      renderFooter={(open) => <PromptPanel nodeId={id} data={data} collapsed={!open} />}
    >
      <NodeBody data={data} nodeId={id} creative />
      <ImageResultVersions nodeId={id} data={data} />
      {/*
        R13：图片节点专属的「宫格切分」入口（portal 弹窗）。
        只在真的有图片产物、且没有在跑的任务时渲染；其它节点类型不经过这里，
        所以不会给 video/audio/text 等节点带来任何新入口或副作用。
      */}
      <div className="nc-action-grid">
        <GridSplitAction nodeId={id} data={data} />
        {/*
          R63：图片节点专属的「裁剪」入口（portal 弹窗）。
          与「宫格切分」同样的资格判定（image + 有产物 + idle/succeeded + 无 task），
          框选一块区域，前端 Canvas 裁剪成新的图片节点。
        */}
        <ImageCropAction nodeId={id} data={data} />
        {/*
          R68：图片节点专属的「标注」入口（portal 弹窗）。
          画笔涂抹标注，合并到原图生成新的图片节点。
        */}
        <ImageAnnotateAction nodeId={id} data={data} />
        {/*
          R72：图片节点专属的「AI 描述」入口（portal 弹窗）。
          视觉模型读图 → 生成中文画面描述（图生文）。
        */}
        <ImageDescribeAction nodeId={id} data={data} />
        {/*
          R82：图片节点专属的「编辑」入口（portal 弹窗）。
          去背景/抠图/擦除/重绘/扩图/补光/高清放大——服务端模型能力，
          结果保存为新图片节点。
        */}
        <ImageEditAction nodeId={id} data={data} />
        {/*
          「局部重绘」入口（portal 弹窗）：涂抹选区 → 红色标注图当第二张参考图 →
          本地 destination-in / destination-over 合成，选区外逐像素保留原图。
          国内图片 API 没有原生 mask 参数，这是替代方案。
        */}
        <ImageInpaintAction nodeId={id} data={data} />
        {/*
          「拍摄参数」入口（portal 弹窗）：多角度机位 / 打光光位 / 全景。
          结构化控件调参数，英文提示词只读展示，结果保存为新图片节点。
        */}
        <ImagePresetsAction nodeId={id} data={data} />
      </div>
    </NodeCard>
  )
}
