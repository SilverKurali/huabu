import { useCallback, useEffect, useRef, useState } from 'react'

import { exportProject, fetchPendingNodes, generate, getServerBase } from '@/api/client'
import { FormDialog } from '@/components/FormDialog'
import { useDialogFocus } from '@/components/useDialogFocus'

import './ProjectOverview.css'

/**
 * R33「项目总览」：一个项目下每张画布（产品上约定 = 一集）的节点/产物/分组/版本一览。
 *
 * 几条刻意的取舍：
 * 1. **只读**：这里不新建画布、不改名、不删除，唯一的出口是「打开」（交给父层的
 *    `onOpenCanvas`），窗口本身不碰任何数据；
 * 2. **失败不装空**：请求失败一律给中文原因 + 「重试」，绝不渲染成"还没有画布"——
 *    空列表的含义是"服务端说这个项目确实 0 集"，那是另一条分支，两者不能共用同一个壳；
 * 3. **措辞不冒充进度**：`done` 只是"有产物（`asset_id` 非空）的节点数"，所以写成
 *    `产物 12/24`，不写百分比、不写"完成"——契约 §5 说清楚了，这一集做没做完
 *    要看节点之间连了什么，不是看一眼计数就能说的；
 * 4. **卸载即作废**：父层关窗就是直接卸载，晚到的响应不许再 setState。
 */

/** 契约 §2 的响应结构（服务端 snake_case，客户端不转换字段名） */
export interface ProjectOverviewCanvas {
  id: string
  name: string
  created_at: string
  version: number
  nodes: number
  images: number
  videos: number
  audios: number
  /** 有产物的节点数（`asset_id IS NOT NULL`），不是"做完的镜头数" */
  done: number
  groups: number
}

export interface ProjectOverviewTotals {
  canvases: number
  nodes: number
  done: number
}

export interface ProjectOverviewData {
  project_id: string
  name: string
  canvases: ProjectOverviewCanvas[]
  totals: ProjectOverviewTotals
}

export interface ProjectOverviewProps {
  projectId: string
  /** 关闭窗口；父层据此卸载 */
  onClose: () => void
  /** 打开某一集（画布） */
  onOpenCanvas: (canvasId: string) => void
}

type LoadStatus = 'loading' | 'ready' | 'error'

/**
 * 401 的文案与技能库共用同一句（`SESSION_EXPIRED`）：两处出现不同措辞会让用户
 * 以为是两个问题。这里不 import 画布模块，避免 project 层反向依赖 canvas 层。
 */
const SESSION_EXPIRED = '登录状态已失效，请重新登录'
const TIMEOUT_MS = 15000

/**
 * 读总览。
 *
 * 失败一律抛 `Error`，message 直接给人看：调用方不需要再分门别类拼文案，
 * 也就没有"错误被某个分支吞掉"的空间。注意 202/空 body 之类的意外都算失败。
 */
async function loadOverview(projectId: string): Promise<ProjectOverviewData> {
  const token = localStorage.getItem('huabu_token')
  const url = `${getServerBase()}/api/projects/${encodeURIComponent(projectId)}/overview`
  let res: Response
  try {
    res = await fetch(url, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch {
    // 掉线、服务地址写错、超时都落在这一支：给一句能照做的提示，不要吞成空列表
    throw new Error('连不上服务器，请检查网络或服务地址')
  }
  if (res.status === 401) throw new Error(SESSION_EXPIRED)
  if (!res.ok) {
    // 非 JSON 的 5xx 很常见（反代/网关），拿不到 message 就退回状态码
    const body = await res.json().catch(() => null) as { message?: unknown } | null
    const detail = typeof body?.message === 'string' ? body.message.trim() : ''
    throw new Error(detail ? `总览加载失败：${detail}` : `总览加载失败（HTTP ${res.status}）`)
  }
  const data = await res.json().catch(() => null) as ProjectOverviewData | null
  if (!data || !Array.isArray(data.canvases)) {
    // 200 但结构不对也是失败：当空列表渲染会谎报"这个项目没有画布"
    throw new Error('总览数据格式不对，请稍后重试')
  }
  return data
}

/**
 * 顶部汇总。
 *
 * 优先用服务端的 `totals`（一条聚合 SQL 算出来的，契约 §2.6）；只有它残缺时才回退到
 * 按行求和——否则一处字段缺失就会把"共 0 集"写在 3 行数据上面。
 */
function totalsOf(data: ProjectOverviewData): ProjectOverviewTotals {
  const totals = data.totals
  if (
    totals
    && Number.isInteger(totals.canvases)
    && Number.isInteger(totals.nodes)
    && Number.isInteger(totals.done)
  ) {
    return totals
  }
  return {
    canvases: data.canvases.length,
    nodes: data.canvases.reduce((sum, canvas) => sum + canvas.nodes, 0),
    done: data.canvases.reduce((sum, canvas) => sum + canvas.done, 0),
  }
}

/** 创建时间：本地化显示；解析不出来就保留原文，别显示 "Invalid Date" */
function formatCreatedAt(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('zh-CN')
}

export function ProjectOverview({ projectId, onClose, onOpenCanvas }: ProjectOverviewProps) {
  const [status, setStatus] = useState<LoadStatus>('loading')
  const [error, setError] = useState('')
  const [data, setData] = useState<ProjectOverviewData | null>(null)
  /** 重试就是把它 +1：让同一个 effect 重跑，而不是把加载逻辑复制一份 */
  const [reloadKey, setReloadKey] = useState(0)
  const [exporting, setExporting] = useState(false)
  const [generating, setGenerating] = useState(false)
  const [confirmGenerateOpen, setConfirmGenerateOpen] = useState(false)
  const [feedback, setFeedback] = useState<{ title: string; description: string } | null>(null)

  /** 卸载即作废：晚到的响应不许再 setState（React 18 不会为此告警，只能自己守） */
  const unmountedRef = useRef(false)
  /** 请求序号：重试时早发晚到的旧响应不许覆盖新一轮结果 */
  const seqRef = useRef(0)
  /** 「关闭」只对外触发一次：Esc + 遮罩点击同时到达时别把父层关两次 */
  const closedRef = useRef(false)

  /**
   * 父组件每次渲染都可能传进来新的 `onClose`（内联箭头函数），用 ref 存最新的那个，
   * `close` 自身保持稳定，父组件重渲染不会重挂监听。
   */
  const onCloseRef = useRef(onClose)
  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])

  const close = useCallback(() => {
    if (closedRef.current) return
    closedRef.current = true
    onCloseRef.current()
  }, [])

  const dialogFocus = useDialogFocus<HTMLDivElement>({ onClose: close, windowEscape: true })

  const handleExport = useCallback(async () => {
    if (exporting) return
    setExporting(true)
    try {
      const blob = await exportProject(projectId)
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `项目导出-${data?.name ?? '成片'}-${new Date().toISOString().slice(0, 10)}.zip`
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(url)
    } catch (err) {
      setFeedback({ title: '导出失败', description: err instanceof Error ? err.message : '导出失败' })
    } finally {
      setExporting(false)
    }
  }, [exporting, projectId, data?.name])

  const handleGenerateAll = useCallback(async () => {
    if (generating) return
    setGenerating(true)
    try {
      const { items } = await fetchPendingNodes(projectId)
      if (items.length === 0) {
        setFeedback({ title: '批量生成', description: '没有待生成的媒体节点（图片/视频/音频且无产物）' })
        return
      }
      let ok = 0
      let failed = 0
      for (const node of items) {
        if (!node.model_id) {
          failed += 1
          continue
        }
        try {
          await generate(
            node.node_id,
            node.model_id,
            node.prompt,
            node.ref_asset_ids,
            '1024x1024',
            node.voice || undefined,
          )
          ok += 1
        } catch {
          failed += 1
        }
      }
      setFeedback({ title: '批量生成完成', description: `批量生成完成：成功 ${ok} 个，失败 ${failed} 个` })
    } catch (err) {
      setFeedback({ title: '批量生成失败', description: err instanceof Error ? err.message : '批量生成失败' })
    } finally {
      setGenerating(false)
    }
  }, [generating, projectId])

  useEffect(() => {
    unmountedRef.current = false
    return () => {
      unmountedRef.current = true
    }
  }, [])

  useEffect(() => {
    const seq = ++seqRef.current
    setStatus('loading')
    setError('')
    loadOverview(projectId)
      .then((next) => {
        if (seq !== seqRef.current || unmountedRef.current) return
        setData(next)
        setStatus('ready')
      })
      .catch((err: unknown) => {
        if (seq !== seqRef.current || unmountedRef.current) return
        // 失败要清掉旧数据：留着上一次的行，看着就像这次也读成功了
        setData(null)
        setStatus('error')
        setError(err instanceof Error && err.message ? err.message : '总览加载失败')
      })
  }, [projectId, reloadKey])

  const canvases = data?.canvases ?? []
  const totals = data ? totalsOf(data) : null
  const summary = totals
    ? `共 ${totals.canvases} 集 · ${totals.nodes} 个节点 · ${totals.done} 个产物`
    : ''

  return (
    <div
      className="po-backdrop"
      data-testid="po-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close()
      }}
    >
      <div
        {...dialogFocus}
        role="dialog"
        aria-modal="true"
        aria-label="项目总览"
        className="po-panel"
        data-testid="project-overview"
        aria-busy={status === 'loading'}
      >
        <header className="po-head">
          <div className="po-head-main">
            <div className="po-title" title={data?.name ?? ''}>
              {data?.name ? `${data.name} · 总览` : '项目总览'}
            </div>
            {status === 'ready' && summary && (
              <div className="po-summary" data-testid="po-summary">{summary}</div>
            )}
          </div>
          <button
            type="button"
            className="po-link"
            data-testid="po-generate-all"
            onClick={() => setConfirmGenerateOpen(true)}
            disabled={generating || status !== 'ready'}
          >
            {generating ? '生产中…' : '生产全部'}
          </button>
          <button
            type="button"
            className="po-link"
            data-testid="po-export"
            onClick={() => void handleExport()}
            disabled={exporting || status !== 'ready'}
          >
            {exporting ? '导出中…' : '导出全部'}
          </button>
          <button type="button" className="po-link" data-testid="po-close" onClick={close}>
            关闭
          </button>
        </header>

        {status === 'loading' && (
          <div className="po-state po-state--loading" role="status" data-testid="po-loading">
            <span className="po-spinner" aria-hidden="true" />
            <span className="po-state-text">正在读取各集进度…</span>
          </div>
        )}

        {status === 'error' && (
          <div className="po-state po-state--error" role="alert" data-testid="po-error">
            <span className="po-state-title">总览没能加载</span>
            <span className="po-state-text" data-testid="po-error-text">{error}</span>
            <button
              type="button"
              className="po-btn"
              data-testid="po-retry"
              onClick={() => setReloadKey((key) => key + 1)}
            >
              重试
            </button>
          </div>
        )}

        {status === 'ready' && canvases.length === 0 && (
          <div className="po-state" data-testid="po-empty">
            <span className="po-state-title">这个项目还没有画布，先新建一集</span>
          </div>
        )}

        {status === 'ready' && canvases.length > 0 && (
          <ul className="po-list" role="list" data-testid="po-list">
            {canvases.map((canvas) => (
              <li className="po-row" key={canvas.id} data-testid={`po-row-${canvas.id}`}>
                <div className="po-row-main">
                  <div className="po-row-name" title={canvas.name}>{canvas.name}</div>
                  <div className="po-row-stats" data-testid={`po-stats-${canvas.id}`}>
                    {`节点 ${canvas.nodes} · 产物 ${canvas.done}/${canvas.nodes}`
                      + ` · 分组 ${canvas.groups}`}
                  </div>
                </div>
                <div className="po-row-meta">
                  <span className="po-row-version">v{canvas.version}</span>
                  <span className="po-row-time">{formatCreatedAt(canvas.created_at)}</span>
                </div>
                <button
                  type="button"
                  className="po-btn"
                  data-testid={`po-open-${canvas.id}`}
                  aria-label={`打开「${canvas.name}」`}
                  onClick={() => onOpenCanvas(canvas.id)}
                >
                  打开
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      {confirmGenerateOpen && (
        <FormDialog
          mode="confirm"
          title="批量生产全部待生成节点"
          description="将为项目内所有尚未产出结果的媒体节点（图片 / 视频 / 音频）批量提交生成任务，并按模型计费扣除积分。确认继续吗？"
          confirmLabel="开始生产"
          busyLabel="生产中…"
          onSubmit={handleGenerateAll}
          onClose={() => setConfirmGenerateOpen(false)}
        />
      )}
      {feedback && (
        <FormDialog
          mode="alert"
          title={feedback.title}
          description={feedback.description}
          onClose={() => setFeedback(null)}
        />
      )}
    </div>
  )
}

export default ProjectOverview
