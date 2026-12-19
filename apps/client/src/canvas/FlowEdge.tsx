import {
  BaseEdge,
  EdgeLabelRenderer,
  getBezierPath,
  useReactFlow,
  type EdgeProps,
} from '@xyflow/react'
import { useEffect, useRef, useState } from 'react'

import { useCanvasStore } from '@/store/canvas'

/**
 * 连线：默认不显标签，悬停 / 选中 / 数据在流（animated）时才显。
 *
 * 之前标签常显（opacity 0.9，每段关系线上都挂一个「输入」），一张流程图上
 * 十几段连线就是十几枚胶囊，把节点本身淹了；断线按钮又只有 16px，
 * 点中率低且点了没有回退路径。
 *
 * 现在：标签默认隐藏（pointer-events 也关掉，不挡画布），悬停连线本身或标签、
 * 或者选中、或者这条线正在跑（animated）时显出来；删除按钮放大到 22px，
 * 删除走既有的 undo 历史（store.onEdgesChange → edit() 记录快照），
 * 提示条里给「撤销」入口（见 Canvas.tsx 的 notice 渲染）。
 */
export function FlowEdge({
  id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition,
  label, style, markerEnd, animated, selected,
}: EdgeProps) {
  const { deleteElements } = useReactFlow()
  const setNotice = useCanvasStore((s) => s.setConnectionNotice)
  // 线本身与标签各自记悬停：鼠标从线上移到标签上时前者先 leave、后者已 enter，
  // 合成一个布尔就会闪一下，分开算就不会
  const [lineHover, setLineHover] = useState(false)
  const [labelHover, setLabelHover] = useState(false)

  // 悬停监听挂在 React Flow 的边容器（<g data-id>）上，而不是我们自己画的线上：
  // BaseEdge 的 24px 透明宽线与 React Flow 自己的 .react-flow__edgeupdater 圆点
  // 都是它的同级/子级，命中它们时事件到不了我们的 <path>，标签就不出。
  // 用会冒泡的 mouseover/mouseout 接住容器里任何一种命中。
  const groupRef = useRef<SVGGElement | null>(null)
  useEffect(() => {
    const wrapper = groupRef.current?.parentElement
    if (!wrapper) return
    const onOver = () => setLineHover(true)
    const onOut = (event: MouseEvent) => {
      const next = event.relatedTarget as Node | null
      if (!next || !wrapper.contains(next)) setLineHover(false)
    }
    wrapper.addEventListener('mouseover', onOver)
    wrapper.addEventListener('mouseout', onOut)
    return () => {
      wrapper.removeEventListener('mouseover', onOver)
      wrapper.removeEventListener('mouseout', onOut)
    }
  }, [])

  // 复用 React Flow 自己的贝塞尔，保证与默认边视觉完全一致
  const [path, labelX, labelY] = getBezierPath({
    sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition,
  })

  // 生成中的连线（animated）属于"该显"的异常态，让用户看得见数据在流
  const running = Boolean(animated)
  const visible = lineHover || labelHover || Boolean(selected) || running
  const text = typeof label === 'string' && label.trim() ? label : '输入'

  return (
    <>
      <g ref={groupRef} data-testid="flow-edge-group">
        <BaseEdge
          id={id}
          path={path}
          style={{ ...style, strokeWidth: visible ? 3 : 2 }}
          markerEnd={markerEnd}
          interactionWidth={24}
        />
      </g>
      <EdgeLabelRenderer>
        <div
          className="flow-edge-label"
          data-testid="flow-edge-label"
          data-visible={visible ? 'true' : 'false'}
          data-running={running ? 'true' : 'false'}
          style={{
            position: 'absolute',
            transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
            pointerEvents: visible ? 'all' : 'none',
          }}
          onMouseEnter={() => setLabelHover(true)}
          onMouseLeave={() => setLabelHover(false)}
        >
          {running && <span aria-hidden className="flow-edge-running-dot" />}
          <span className="flow-edge-text">{text}</span>
          <button
            type="button"
            className="flow-edge-delete"
            onClick={(event) => {
              event.stopPropagation()
              void deleteElements({ edges: [{ id }] })
              setNotice('已断开这条连线')
            }}
            title="断开这条连线（Ctrl+Z 可撤销）"
            aria-label="断开这条连线"
          >
            ×
          </button>
        </div>
      </EdgeLabelRenderer>
    </>
  )
}
