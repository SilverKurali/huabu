import type { NodeKind } from './types'

/**
 * 节点品类 → 生成通道（真正去调用的 `model.kind`）。
 *
 * 为什么需要这张表：`script` 节点在模型目录里没有自己的品类，它借用 text 模型
 * 生成剧本正文。两侧若仍用 `model.kind === node.kind` 直接比较，剧本节点就永远
 * 选不到模型（旧实现正是这么拒绝的）。通道表把"节点想做什么"与"用哪类模型做"
 * 解耦，只剩这一个映射点。
 *
 * 类型写成 `Record<NodeKind, NodeKind>` 是故意的：新增 NodeKind 时这里编译不过，
 * 逼着改的人显式表态"新节点走哪条通道"，而不是悄悄退回恒等、上线才发现选不到模型。
 *
 * 服务端有一份同义实现（`apps/server/app/node_kinds.py`），两边含义必须一致：
 * 只改一边会出现"前端能选、后端 400"。
 */
export const MODEL_CHANNEL: Record<NodeKind, NodeKind> = {
  image: 'image',
  video: 'video',
  audio: 'audio',
  text: 'text',
  transcribe: 'transcribe',
  edit: 'edit',
  script: 'text',
  // 导演台没有自己的模型品类：它产出的是文本（导演阐述/体检说明），借 text 模型
  director: 'text',
  // 角色卡生成的是定妆照（image asset），不是新通道：产物能直接当下游图片/视频节点的参考图
  character: 'image',
}

/**
 * 取节点品类的生成通道；未登记的值原样返回。
 *
 * 为什么要兜底：`kind` 来自流程文件与画布数据，运行时可能带来未登记的脏值
 * （手改 JSON、旧版本数据）。这里只负责"改道"，遇到认不出的值原样带回，
 * 让下游按原 kind 继续走既有校验——不在这个纯函数里抛异常。
 */
export function modelChannel(kind: NodeKind): NodeKind {
  const channel = (MODEL_CHANNEL as Record<string, NodeKind | undefined>)[kind]
  return channel ?? kind
}
