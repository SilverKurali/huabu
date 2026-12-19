import { useState } from 'react'
import type { NodeKind } from '@huabu/shared'

import { inputLabel, isValidConnection } from '@/canvas/connection'
import { useDialogFocus } from '@/components/useDialogFocus'

import { useNodeGuide } from './nodeGuideStore'
import './NodeGuide.css'

/**
 * 「节点图解 · 30 秒看懂怎么连」
 *
 * 为什么是图解而不是文字：连线规则（`connection.ts` 的 ALLOWED 矩阵）是这套
 * 产品最大的新手门槛——音频节点能不能连视频、图片连文本是干嘛的，纯文字
 * 没人读。这里用两个视图把它变成可看的：
 *  - 「看它怎么流」：一条完整流水线的 SVG 动画（文生图→图生视频 + 配音支线→成片）；
 *  - 「谁连谁」：点任一节点类型，看它**能**连给谁、连线标签是什么意思。
 *
 * 数据永远不抄一份：能连给谁直接调 `isValidConnection`，标签直接调
 * `inputLabel`——规则改了图解自动跟着变，不会出现教程骗人的第二天。
 */

/** 教程里讲解的节点类型（与 Dock「添加」菜单一致的 8 种）与一句话用途 */
const KINDS: { kind: NodeKind; label: string; desc: string }[] = [
  { kind: 'text', label: '文本', desc: '写文案 / 提示词 / 台词，最常用的起点' },
  { kind: 'image', label: '图片', desc: '文生图 / 图生图，出画面' },
  { kind: 'video', label: '视频', desc: '图生视频 / 文生视频；产物是终点，不再往下连' },
  { kind: 'audio', label: '音频', desc: '文字转配音（TTS）；成片时与视频合成' },
  { kind: 'transcribe', label: '转文字', desc: '把音频转回文字，方便校对或再加工' },
  { kind: 'script', label: '剧本', desc: '贴剧本拆场次分镜（走「分镜创作」），不连线' },
  { kind: 'character', label: '角色卡', desc: '定妆照 + 音色；连出去当参考图/读图' },
  { kind: 'director', label: '导演台', desc: '全画布体检 / 批量归一，不参与连线' },
]

/** 允许作为「连线目标」展示的类型（script/director 只能当源，画在网格里没有意义） */
const TARGET_KINDS = ['image', 'video', 'audio', 'text', 'character', 'transcribe'] as const
type TargetKind = (typeof TARGET_KINDS)[number]

/**
 * 规则视图布局：源在左、目标 2×3 网格在右（用户认可的扇形读法）。
 *
 * 遮挡的治法不是换布局，而是给文字留出专属空间：
 * - 连线标签全部放在**源卡与第一列之间的无卡走廊**（x 140–280），
 *   按"左列 x=210 / 右列 x=258、按目标行错开"摆放——几何上碰不到任何卡；
 * - 画布加高到 380，说明文字放到最低卡底缘（324）之下的 y=352；
 *   第一版 320 高时底行卡片被裁、说明文字压卡就是这个原因。
 */
const TARGET_POS: Record<TargetKind, { x: number; y: number }> = {
  image: { x: 285, y: 40 },
  video: { x: 445, y: 40 },
  audio: { x: 285, y: 150 },
  text: { x: 445, y: 150 },
  character: { x: 285, y: 260 },
  transcribe: { x: 445, y: 260 },
}
/**
 * 连线标签的走廊坐标。走廊 = 源卡右缘(134)与第一列卡片左缘(285)之间。
 * 左列目标 x=196、右列 x=252：横向错开 56px，5 字标签（配音正文）与
 * 4 字标签（文本内容）的最宽组合也互不相碰、不贴两侧卡片。
 */
const LABEL_POS: Record<TargetKind, { x: number; y: number }> = {
  image: { x: 196, y: 96 },
  video: { x: 252, y: 118 },
  audio: { x: 196, y: 150 },
  text: { x: 252, y: 174 },
  character: { x: 196, y: 208 },
  transcribe: { x: 252, y: 232 },
}

function kindLabel(kind: NodeKind): string {
  return KINDS.find((k) => k.kind === kind)?.label ?? kind
}

/* ---------------- 视图一：流水线动画 ---------------- */

const NODE_W = 110
const NODE_H = 64

/** 一个节点卡：圆点 + 类型 + 名字，样式贴近画布 NodeCard，降低认知切换成本 */
function DemoNode({ x, y, kind, name, sub }: { x: number; y: number; kind: NodeKind; name: string; sub?: string }) {
  return (
    <g>
      <rect x={x} y={y} width={NODE_W} height={sub ? NODE_H + 22 : NODE_H} rx={10}
        className="ng-demo-box" />
      <circle cx={x + 14} cy={y + 18} r={4} className={`ng-dot ng-dot-${kind}`} />
      <text x={x + 26} y={y + 22} className="ng-demo-kind">{kindLabel(kind)}</text>
      <text x={x + NODE_W / 2} y={y + 42} textAnchor="middle" className="ng-demo-name">{name}</text>
      {sub && <text x={x + NODE_W / 2} y={y + 60} textAnchor="middle" className="ng-demo-sub">{sub}</text>}
    </g>
  )
}

/** 一条连线 + 沿线流动的光点（animateMotion 是 SMIL，Chromium/Electron 原生支持） */
function DemoEdge({ path, delay = 0, label, labelAt }: { path: string; delay?: number; label?: string; labelAt?: { x: number; y: number } }) {
  return (
    <g>
      <path d={path} className="ng-demo-edge" />
      <circle r={4} className="ng-particle">
        <animateMotion dur="2.8s" begin={`${delay}s`} repeatCount="indefinite" path={path} />
      </circle>
      {label && labelAt && (
        <text x={labelAt.x} y={labelAt.y} textAnchor="middle" className="ng-edge-label">{label}</text>
      )}
    </g>
  )
}

function FlowDemo() {
  return (
    <div>
      <svg viewBox="0 0 640 300" className="ng-svg" role="img" aria-label="节点流水线动画：文字生成图片，图片生成视频，文字同时配音，最后成片">
        <defs>
          <marker id="ng-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0,0 L8,4 L0,8 z" className="ng-arrow-head" />
          </marker>
        </defs>
        {/* 主线：文本 → 图片 → 视频 → 成片 */}
        <DemoEdge path="M170,96 L215,96" delay={0} />
        <DemoEdge path="M325,96 L370,96" delay={0.9} />
        <DemoEdge path="M480,96 L505,96" delay={1.8} />
        {/* 支线：文本 → 音频（配音正文），音频 → 成片（合成） */}
        <DemoEdge path="M115,128 C115,186 160,192 215,192" delay={0.4}
          label="配音正文" labelAt={{ x: 128, y: 172 }} />
        <DemoEdge path="M325,192 C420,192 480,158 532,140" delay={1.4} />

        <DemoNode x={60} y={64} kind="text" name="写一段文案" />
        <DemoNode x={215} y={64} kind="image" name="生成画面" />
        <DemoNode x={370} y={64} kind="video" name="生成视频" />
        <DemoNode x={505} y={64} kind="video" name="成片" sub="视频 + 配音 + 字幕" />
        <DemoNode x={215} y={160} kind="audio" name="生成配音" />

        <text x={320} y={286} textAnchor="middle" className="ng-caption">
          文字生图 → 图生视频；同一段文字再连去配音 → 框选成组点「分镜成片」，视频与配音自动合成、台词自动上字幕
        </text>
      </svg>
    </div>
  )
}

/* ---------------- 视图二：谁连谁（可点击） ---------------- */

function RuleMap() {
  const [source, setSource] = useState<NodeKind>('audio')
  const meta = KINDS.find((k) => k.kind === source)!
  const hasTargets = TARGET_KINDS.some((t) => isValidConnection(source, t))

  return (
    <div className="ng-rules">
      <div className="ng-kind-list" role="tablist" aria-label="选择节点类型查看它能连给谁">
        {KINDS.map((k) => (
          <button
            key={k.kind}
            type="button"
            role="tab"
            aria-selected={k.kind === source}
            data-testid={`ng-chip-${k.kind}`}
            className={`ng-chip${k.kind === source ? ' ng-chip-active' : ''}`}
            onClick={() => setSource(k.kind)}
          >
            <span className={`ng-dot ng-dot-${k.kind}`} />
            {k.label}
          </button>
        ))}
      </div>

      <svg viewBox="0 0 580 380" className="ng-svg" role="img"
        aria-label={`${meta.label}节点的连线规则`}>
        {/* 第一层：连线（画在卡片下面，穿越灰卡的线段被卡片自然盖住） */}
        {TARGET_KINDS.map((target) => {
          if (!isValidConnection(source, target)) return null
          const pos = TARGET_POS[target]
          const sx = 24 + NODE_W
          const sy = 160
          const tx = pos.x
          const ty = pos.y + 24
          const path = `M${sx},${sy} C${sx + 60},${sy} ${tx - 60},${ty} ${tx},${ty}`
          return (
            <g key={`edge-${target}`}>
              <path d={path} className="ng-rule-edge" />
              <circle r={3.5} className="ng-particle">
                <animateMotion dur="3.2s" repeatCount="indefinite" path={path} />
              </circle>
            </g>
          )
        })}
        {/* 第二层：连线标签（走廊固定坐标：源卡与第一列之间，永远不压卡） */}
        {TARGET_KINDS.map((target) => {
          if (!isValidConnection(source, target)) return null
          const at = LABEL_POS[target]
          return (
            <text key={`label-${target}`} x={at.x} y={at.y} textAnchor="middle" className="ng-edge-label">
              {inputLabel(source, target)}
            </text>
          )
        })}

        {/* 第三层：源卡（左） */}
        <rect x={24} y={128} width={NODE_W} height={NODE_H} rx={10} className="ng-demo-box ng-source-box" />
        <circle cx={38} cy={146} r={4} className={`ng-dot ng-dot-${source}`} />
        <text x={50} y={150} className="ng-demo-kind">{meta.label}</text>
        <text x={79} y={172} textAnchor="middle" className="ng-demo-name">它的产物</text>

        {/* 第四层：目标卡（2×3 网格） */}
        {TARGET_KINDS.map((target) => {
          const pos = TARGET_POS[target]
          const allowed = isValidConnection(source, target)
          return (
            <g key={target} className={allowed ? '' : 'ng-dim'} data-testid={`ng-target-${target}`}>
              <rect x={pos.x} y={pos.y} width={NODE_W} height={NODE_H} rx={10} className="ng-demo-box" />
              <circle cx={pos.x + 14} cy={pos.y + 18} r={4} className={`ng-dot ng-dot-${target}`} />
              <text x={pos.x + 26} y={pos.y + 22} className="ng-demo-kind">{kindLabel(target)}</text>
              <text x={pos.x + NODE_W / 2} y={pos.y + 44} textAnchor="middle" className="ng-demo-sub">
                {allowed ? inputLabel(source, target) : '不能直接连'}
              </text>
            </g>
          )
        })}

        {/* 说明放在最低卡底缘（324）之下，不再与卡片争夺空间 */}
        {!hasTargets ? (
          <text x={290} y={356} textAnchor="middle" className="ng-note">
            {meta.label}不往下连线{source === 'video' ? '：视频是终点产物，成片时通过「分镜成片」使用' : '：走「分镜创作」或画布体检，不走连线'}
          </text>
        ) : source === 'audio' ? (
          <text x={290} y={356} textAnchor="middle" className="ng-note">
            配音不连视频：框选 图+视频+音频 成组 → 「分镜成片」自动合成
          </text>
        ) : (
          <text x={290} y={356} textAnchor="middle" className="ng-note">
            {meta.desc}
          </text>
        )}
      </svg>
    </div>
  )
}

/* ---------------- 弹窗骨架 ---------------- */

export function NodeGuide() {
  const open = useNodeGuide((s) => s.open)
  const close = useNodeGuide((s) => s.close)
  const [tab, setTab] = useState<'flow' | 'rules'>('flow')
  const dialogFocus = useDialogFocus<HTMLDivElement>({ onClose: close, open })
  if (!open) return null
  return (
    <div className="ng-overlay" role="presentation" onClick={close}>
      <div
        {...dialogFocus}
        className="ng-card"
        role="dialog"
        aria-modal="true"
        aria-label="节点图解"
        data-testid="node-guide"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="ng-head">
          <h2>节点图解 · 30 秒看懂怎么连</h2>
          <button type="button" className="ng-close" aria-label="关闭图解" onClick={close}>×</button>
        </div>
        <div className="ng-tabs" role="tablist">
          <button type="button" role="tab" aria-selected={tab === 'flow'}
            className={`ng-tab${tab === 'flow' ? ' ng-tab-active' : ''}`}
            onClick={() => setTab('flow')}>看它怎么流</button>
          <button type="button" role="tab" aria-selected={tab === 'rules'}
            className={`ng-tab${tab === 'rules' ? ' ng-tab-active' : ''}`}
            onClick={() => setTab('rules')}>谁连谁（可点击）</button>
        </div>
        {tab === 'flow' ? <FlowDemo /> : <RuleMap />}
        <p className="ng-footer">忘了随时回来看：侧边 AI 面板顶部和「添加」菜单底部都有入口。</p>
      </div>
    </div>
  )
}
