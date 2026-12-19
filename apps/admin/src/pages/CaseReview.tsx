import { Button, Drawer, Input, Modal, Table, Tabs, Tag, Typography, message } from 'antd'
import { useCallback, useEffect, useRef, useState } from 'react'

import {
  approveCaseSubmission,
  listCaseSubmissions,
  rejectCaseSubmission,
  type CaseSubmissionRow,
  type CaseSubmissionStatus,
  type CaseWorkflowNode,
} from '../api'
import { ErrorState, PageHeader } from '../components/ui'
import { fmtTime } from '../format'

import './config-pages.css'

/**
 * 案例审核（契约：docs/specs/2026-12-02-case-publish.md §4.2）。
 *
 * 版式与「通道 / 密钥」「免费额度」同源：`.config-page` 根类 + `PageHeader` +
 * config-pages.css 的 `cfg-*` 块，本页不自造一套卡片/表格视觉，页内字号只用 12/13/14 三档。
 *
 * 只有三个接口（列表 / 通过 / 驳回），详情不做单独请求：列表行里已经带了工作流快照，
 * 点开抽屉直接渲染，少一次往返也少一处"详情没取到"的空窗。
 */

const TABS: CaseSubmissionStatus[] = ['pending', 'approved', 'rejected']

const STATUS_LABEL: Record<CaseSubmissionStatus, string> = {
  pending: '待审',
  approved: '已通过',
  rejected: '已驳回',
}

const STATUS_COLOR: Record<string, string> = {
  pending: 'gold',
  approved: 'green',
  rejected: 'red',
}

/** 品类中文名：与客户端节点菜单同一套叫法，运营看工作流形状时不用翻译 kind */
const KIND_LABEL: Record<string, string> = {
  text: '文本',
  image: '图片',
  video: '视频',
  audio: '音频',
  transcribe: '转文字',
  script: '剧本',
  director: '导演台',
  character: '角色卡',
}

const PAGE_SIZE = 20
const MAX_REASON = 200

const REJECT_PRESETS: { label: string; text: string }[] = [
  { label: '含占位提示词', text: '流程中包含占位提示词，请替换为真实可运行的提示词后再发布。' },
  { label: '流程不完整', text: '工作流节点或连线不完整，无法直接运行复现效果，请补充后再提交。' },
  { label: '说明不够清晰', text: '案例标题或简介不够清晰，请补充具体创作场景与使用说明。' },
  { label: '不符合发布规范', text: '案例内容不符合平台发布规范，请调整后重新提交。' },
]

/**
 * 工作流形状：按品类首次出现的顺序聚合，同品类多于一个时写 ×N。
 * `text,image,image,image,video` → 「文本 → 图片 ×3 → 视频」；
 * 三条并行链（文本/图片/视频各 3 个）→ 「文本 ×3 → 图片 ×3 → 视频 ×3」。
 * 只描述品类构成与量级，不画连线图（连线细节在下面的节点列表里）。
 */
export function workflowShape(nodes: CaseWorkflowNode[] | null | undefined): string {
  if (!nodes || nodes.length === 0) return ''
  const order: string[] = []
  const counts = new Map<string, number>()
  for (const node of nodes) {
    const kind = node?.kind || ''
    if (!counts.has(kind)) {
      counts.set(kind, 0)
      order.push(kind)
    }
    counts.set(kind, (counts.get(kind) ?? 0) + 1)
  }
  return order
    .map((kind) => {
      const name = KIND_LABEL[kind] ?? (kind || '未分类')
      const n = counts.get(kind) ?? 1
      return n > 1 ? `${name} ×${n}` : name
    })
    .join(' → ')
}

/** 作者账号：契约 §3.3 用 account，老响应可能叫 author，两个都认 */
function authorOf(row: CaseSubmissionRow): string {
  return row.account || row.author || '—'
}

/** 错误按 code 分支（main.py 会把 detail 展开，ApiError.code 已经归一） */
function reviewErrorText(e: unknown, action: 'approve' | 'reject'): string {
  const code = (e as { code?: string } | null)?.code ?? ''
  if (code === 'already_reviewed') {
    return '这条提交已经被审核过了（可能刚被别人处理），列表已刷新，请按最新状态操作。'
  }
  if (code === 'not_found') return '这条提交找不到了，作者可能已经撤回。列表已刷新。'
  if (code === 'invalid_reason') return '驳回原因不合法：需要 1–200 字。'
  const msg = (e as Error | null)?.message
  return msg || `${action === 'approve' ? '通过' : '驳回'}失败，请稍后再试。`
}

export default function CaseReview() {
  const [status, setStatus] = useState<CaseSubmissionStatus>('pending')
  const [rows, setRows] = useState<CaseSubmissionRow[]>([])
  const [total, setTotal] = useState(0)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [counts, setCounts] = useState<Partial<Record<CaseSubmissionStatus, number>>>({})
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState('')

  const [detail, setDetail] = useState<CaseSubmissionRow | null>(null)
  const [approving, setApproving] = useState<CaseSubmissionRow | null>(null)
  const [rejecting, setRejecting] = useState<CaseSubmissionRow | null>(null)
  const [reason, setReason] = useState('')
  const [reasonError, setReasonError] = useState('')
  const [reviewError, setReviewError] = useState('')
  const [busyIds, setBusyIds] = useState<string[]>([])

  /** 当前标签：动作后的重载必须对准它，不能用旧闭包覆盖新标签 */
  const statusRef = useRef(status)
  /** 列表读取序号：旧标签的返回不许挂到新标签下 */
  const loadSeq = useRef(0)
  /** 每个提交一把同步锁：通过/驳回共用同一个 id 锁，不同提交互不影响 */
  const rowLocks = useRef<Set<string>>(new Set())

  const load = useCallback(async (s: CaseSubmissionStatus, cursor?: string | null) => {
    const seq = ++loadSeq.current
    if (cursor) setLoadingMore(true)
    else setLoading(true)
    try {
      const page = await listCaseSubmissions({ status: s, cursor: cursor ?? undefined, size: PAGE_SIZE })
      if (seq !== loadSeq.current) return
      const items = page?.items ?? []
      setRows((prev) => (cursor ? [...prev, ...items] : items))
      setTotal(typeof page?.total === 'number' ? page.total : items.length)
      setNextCursor(page?.next_cursor ?? null)
      setError('')
    } catch (e) {
      if (seq !== loadSeq.current) return
      setError((e as Error).message)
    } finally {
      if (seq === loadSeq.current) {
        setLoading(false)
        setLoadingMore(false)
      }
    }
  }, [])

  /**
   * 三个 tab 的数量：接口只按 status 过滤、没有汇总字段，所以各用 size=1 读一次 total。
   * 某一个 status 读失败就只留空（tab 上不写数字），不因为计数失败把整页打成错误态。
   */
  const loadCounts = useCallback(async () => {
    const results = await Promise.allSettled(
      TABS.map((s) => listCaseSubmissions({ status: s, size: 1 })),
    )
    const next: Partial<Record<CaseSubmissionStatus, number>> = {}
    results.forEach((r, i) => {
      if (r.status !== 'fulfilled') return
      const page = r.value
      next[TABS[i]] =
        typeof page?.total === 'number' ? page.total : (page?.items?.length ?? 0)
    })
    setCounts(next)
  }, [])

  /** 审核成功/命中 409 后的统一刷新：列表 + 三个 tab 的数量一起对齐 */
  const refresh = useCallback(async () => {
    await Promise.all([load(statusRef.current), loadCounts()])
  }, [load, loadCounts])

  useEffect(() => {
    void load(status)
  }, [status, load])

  // 挂载时取一次三个 tab 的数量；之后只在审核动作/刷新按钮后重取，切标签不重复要
  useEffect(() => {
    void loadCounts()
  }, [loadCounts])

  // 卸载：作废在飞请求，晚到的结果不再 setState
  useEffect(() => {
    return () => {
      loadSeq.current += 1
    }
  }, [])

  function changeStatus(next: CaseSubmissionStatus) {
    if (next === statusRef.current) return
    statusRef.current = next
    // 立刻作废上一标签的在飞结果；真正的请求交给 [status] 的 effect，只发一次
    loadSeq.current += 1
    setLoading(true)
    setRows([])
    setTotal(0)
    setNextCursor(null)
    setError('')
    setStatus(next)
  }

  function openDetail(row: CaseSubmissionRow) {
    setReviewError('')
    setDetail(row)
  }

  function closeDetail() {
    setDetail(null)
  }

  function openApprove(row: CaseSubmissionRow) {
    setReviewError('')
    setApproving(row)
  }

  function closeApprove() {
    setApproving(null)
    setReviewError('')
  }

  function openReject(row: CaseSubmissionRow) {
    setReviewError('')
    setReason('')
    setReasonError('')
    setRejecting(row)
  }

  function closeReject() {
    setRejecting(null)
    setReason('')
    setReasonError('')
    setReviewError('')
  }

  async function withRowLock(row: CaseSubmissionRow, fn: () => Promise<void>) {
    if (rowLocks.current.has(row.id)) return
    rowLocks.current.add(row.id)
    setBusyIds((prev) => [...prev, row.id])
    try {
      await fn()
    } finally {
      rowLocks.current.delete(row.id)
      setBusyIds((prev) => prev.filter((id) => id !== row.id))
    }
  }

  async function doApprove() {
    const row = approving
    if (!row) return
    await withRowLock(row, async () => {
      try {
        await approveCaseSubmission(row.id)
        setApproving(null)
        setDetail(null)
        setReviewError('')
        message.success(`已通过「${row.title}」，进入案例库`)
        await refresh()
      } catch (e) {
        const text = reviewErrorText(e, 'approve')
        setReviewError(text)
        message.error(text)
        const code = (e as { code?: string } | null)?.code
        // 终态冲突/已被撤回：界面上的状态已经不对了，立刻对齐，弹窗留着让运营看见原因
        if (code === 'already_reviewed' || code === 'not_found') await refresh()
      }
    })
  }

  async function doReject() {
    const row = rejecting
    if (!row) return
    const text = reason.trim()
    if (!text) {
      setReasonError('请填写驳回原因（1–200 字），作者会在个人中心看到这段说明。')
      return
    }
    if (text.length > MAX_REASON) {
      setReasonError(`驳回原因最多 ${MAX_REASON} 字，当前 ${text.length} 字。`)
      return
    }
    setReasonError('')
    await withRowLock(row, async () => {
      try {
        await rejectCaseSubmission(row.id, text)
        setRejecting(null)
        setDetail(null)
        setReason('')
        setReviewError('')
        message.success(`已驳回「${row.title}」`)
        await refresh()
      } catch (e) {
        const msg = reviewErrorText(e, 'reject')
        setReviewError(msg)
        message.error(msg)
        const code = (e as { code?: string } | null)?.code
        if (code === 'already_reviewed' || code === 'not_found') await refresh()
      }
    })
  }

  const current = STATUS_LABEL[status]
  const detailNodes = detail?.workflow?.nodes ?? []
  const shape = workflowShape(detailNodes)
  const detailBusy = detail ? busyIds.includes(detail.id) : false

  return (
    <div className="config-page cp-case-review">
      <PageHeader title="案例审核" hint="创作者把画布流程发布为案例后，在这里审核；通过后才进案例库。" />

      <Tabs
        activeKey={status}
        onChange={(key) => changeStatus(key as CaseSubmissionStatus)}
        items={TABS.map((s) => ({
          key: s,
          label: (
            <span>
              {STATUS_LABEL[s]}
              {typeof counts[s] === 'number' && (
                <span className="cfg-sub cfg-num" style={{ marginLeft: 6 }}>
                  {counts[s]}
                </span>
              )}
            </span>
          ),
        }))}
      />

      <div className="cfg-toolbar">
        <span className="cfg-sub">
          {rows.length > 0 ? `共 ${total} 条，已加载 ${rows.length} 条` : ''}
        </span>
        <Button
          size="small"
          onClick={() => void refresh()}
          disabled={loading}
          style={{ marginLeft: 'auto' }}
        >
          刷新
        </Button>
      </div>

      {error && (
        <div style={{ marginBottom: 12 }}>
          <ErrorState error={error} onRetry={() => void load(statusRef.current)} />
        </div>
      )}

      {!error && loading && rows.length === 0 && (
        <div className="cfg-state" role="status">
          正在读取{current}的案例提交…
        </div>
      )}

      {!error && !(loading && rows.length === 0) && (
        <div className="cfg-table">
          <Table<CaseSubmissionRow>
            rowKey="id"
            size="small"
            loading={loading}
            dataSource={rows}
            pagination={false}
            scroll={{ x: 720 }}
            onRow={(row) => ({ onClick: () => openDetail(row), className: 'cfg-row-clickable' })}
            locale={{
              emptyText: (
                <div className="cfg-review-empty">
                  <span>还没有{current}的案例提交。</span>
                </div>
              ),
            }}
            columns={[
              {
                title: '标题',
                dataIndex: 'title',
                ellipsis: { showTitle: false },
                render: (v: string, row: CaseSubmissionRow) => (
                  <Button
                    type="link"
                    size="small"
                    style={{ padding: 0 }}
                    title={v}
                    onClick={(e) => {
                      e.stopPropagation()
                      openDetail(row)
                    }}
                  >
                    {v}
                  </Button>
                ),
              },
              {
                title: '作者',
                dataIndex: 'account',
                width: 150,
                ellipsis: { showTitle: false },
                render: (_: unknown, row: CaseSubmissionRow) => (
                  <span title={authorOf(row)}>{authorOf(row)}</span>
                ),
              },
              {
                title: '节点数',
                dataIndex: 'node_count',
                width: 90,
                render: (v: number) => <span className="cfg-num">{v ?? 0}</span>,
              },
              {
                title: '提交时间',
                dataIndex: 'created_at',
                width: 170,
                render: (v: string) => (
                  <span className="cfg-num" style={{ fontSize: 13 }}>
                    {fmtTime(v)}
                  </span>
                ),
              },
              {
                title: '操作',
                width: 90,
                fixed: 'right',
                render: (_: unknown, row: CaseSubmissionRow) => (
                  <Button
                    size="small"
                    onClick={(e) => {
                      e.stopPropagation()
                      openDetail(row)
                    }}
                  >
                    详情
                  </Button>
                ),
              },
            ]}
          />

          {nextCursor && (
            <div className="cfg-actions">
              <Button
                size="small"
                loading={loadingMore}
                onClick={() => void load(statusRef.current, nextCursor)}
              >
                加载更多
              </Button>
            </div>
          )}
        </div>
      )}


      <Drawer
        open={detail !== null}
        onClose={closeDetail}
        rootClassName="config-portal"
        width={560}
        title={detail ? `案例：${detail.title}` : '案例详情'}
        footer={
          detail && detail.status === 'pending' ? (
            <div className="cfg-footer">
              <Button onClick={closeDetail}>关闭</Button>
              <Button danger disabled={detailBusy} onClick={() => openReject(detail)}>
                驳回
              </Button>
              <Button type="primary" disabled={detailBusy} onClick={() => openApprove(detail)}>
                通过
              </Button>
            </div>
          ) : (
            <div className="cfg-footer">
              <Button onClick={closeDetail}>关闭</Button>
            </div>
          )
        }
      >
        {detail && (
          <div className="config-page cp-case-review">
            <div className="cfg-facts">
              <div className="cfg-fact">
                <span className="cfg-fact-label">作者</span>
                <span className="cfg-fact-value">{authorOf(detail)}</span>
              </div>
              <div className="cfg-fact">
                <span className="cfg-fact-label">状态</span>
                <span className="cfg-fact-value">
                  <Tag color={STATUS_COLOR[detail.status] ?? 'default'}>
                    {STATUS_LABEL[detail.status as CaseSubmissionStatus] ?? detail.status}
                  </Tag>
                </span>
              </div>
              <div className="cfg-fact">
                <span className="cfg-fact-label">节点数</span>
                <span className="cfg-fact-value cfg-num">{detail.node_count ?? detailNodes.length}</span>
              </div>
              <div className="cfg-fact">
                <span className="cfg-fact-label">提交时间</span>
                <span className="cfg-fact-value cfg-num">{fmtTime(detail.created_at)}</span>
              </div>
              <div className="cfg-fact">
                <span className="cfg-fact-label">审核时间</span>
                <span className="cfg-fact-value cfg-num">{fmtTime(detail.reviewed_at)}</span>
              </div>
            </div>

            {detail.status === 'rejected' && detail.reject_reason && (
              <p className="cfg-hint" style={{ marginTop: 12 }}>
                驳回原因：{detail.reject_reason}
              </p>
            )}

            <section className="cfg-section" style={{ marginTop: 16 }}>
              <h4 className="cfg-section-title">简介</h4>
              <p className="cfg-value">{detail.description || '—'}</p>
            </section>

            <section className="cfg-section">
              <h4 className="cfg-section-title">标签</h4>
              {detail.tags && detail.tags.length > 0 ? (
                <div className="cfg-tags">
                  {detail.tags.map((t) => (
                    <Tag key={t}>{t}</Tag>
                  ))}
                </div>
              ) : (
                <span className="cfg-sub">没有标签</span>
              )}
            </section>

            <section className="cfg-section">
              <h4 className="cfg-section-title">工作流</h4>
              {detailNodes.length > 0 ? (
                <>
                  <p className="cfg-review-shape">{shape}</p>
                  <span className="cfg-sub">
                    {detailNodes.length} 个节点 · {detail.workflow?.edges?.length ?? 0} 条连线
                  </span>
                </>
              ) : (
                <span className="cfg-sub">这条提交没有带回工作流快照</span>
              )}
            </section>

            {detailNodes.length > 0 && (
              <section className="cfg-section">
                <h4 className="cfg-section-title">节点（{detailNodes.length}）</h4>
                <ol className="cfg-review-nodes">
                  {detailNodes.map((node, i) => (
                    <li className="cfg-review-node" key={`${i}-${node.kind}-${node.title}`}>
                      <div className="cfg-review-node-head">
                        <span className="cfg-review-kind">
                          {KIND_LABEL[node.kind] ?? node.kind ?? '未知'}
                        </span>
                        <span className="cfg-review-node-title">{node.title || '（未命名节点）'}</span>
                      </div>
                      {node.prompt ? (
                        <Typography.Paragraph
                          type="secondary"
                          ellipsis={{ rows: 2 }}
                          style={{ margin: 0, fontSize: 13, lineHeight: 1.6 }}
                        >
                          {node.prompt}
                        </Typography.Paragraph>
                      ) : (
                        <span className="cfg-sub">没有提示词</span>
                      )}
                    </li>
                  ))}
                </ol>
              </section>
            )}
          </div>
        )}
      </Drawer>

      <Modal
        open={Boolean(approving)}
        destroyOnHidden
        rootClassName="config-portal"
        title="通过这条案例？"
        onCancel={closeApprove}
        onOk={() => void doApprove()}
        okText="确认通过"
        cancelText="取消"
        okButtonProps={{
          loading: approving ? busyIds.includes(approving.id) : false,
        }}
        width="min(520px, 94vw)"
      >
        {approving && (
          <div className="config-page cp-case-review">
            <p className="cfg-hint">
              通过后这条提交立刻进入案例库（客户端「案例库」里对所有人可见），
              工作流按提交那一刻的快照保留，之后作者改画布不影响已上架内容。
            </p>
            <div className="cfg-facts">
              <div className="cfg-fact">
                <span className="cfg-fact-label">案例</span>
                <span className="cfg-fact-value">{approving.title}</span>
              </div>
              <div className="cfg-fact">
                <span className="cfg-fact-label">作者</span>
                <span className="cfg-fact-value">{authorOf(approving)}</span>
              </div>
              <div className="cfg-fact">
                <span className="cfg-fact-label">节点数</span>
                <span className="cfg-fact-value cfg-num">{approving.node_count ?? 0}</span>
              </div>
            </div>
            {reviewError && (
              <div className="cfg-review-err" role="alert">
                {reviewError}
              </div>
            )}
          </div>
        )}
      </Modal>

      <Modal
        open={Boolean(rejecting)}
        destroyOnHidden
        rootClassName="config-portal"
        title="驳回这条提交？"
        onCancel={closeReject}
        onOk={() => void doReject()}
        okText="确认驳回"
        cancelText="取消"
        okButtonProps={{
          danger: true,
          loading: rejecting ? busyIds.includes(rejecting.id) : false,
        }}
        width="min(520px, 94vw)"
      >
        {rejecting && (
          <div className="config-page cp-case-review">
            <p className="cfg-hint">
              驳回不会删除提交，作者在个人中心「我发布的案例」里能看到这段原因，改完可以再次发布。
            </p>
            <div className="cfg-facts">
              <div className="cfg-fact">
                <span className="cfg-fact-label">案例</span>
                <span className="cfg-fact-value">{rejecting.title}</span>
              </div>
              <div className="cfg-fact">
                <span className="cfg-fact-label">作者</span>
                <span className="cfg-fact-value">{authorOf(rejecting)}</span>
              </div>
            </div>
            <div className="cfg-preset-chips" role="group" aria-label="常用驳回原因">
              <span className="cfg-chip-label">常用原因</span>
              {REJECT_PRESETS.map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  className="cfg-chip"
                  aria-pressed={reason.trim() === preset.text}
                  onClick={() => {
                    setReason(preset.text)
                    if (reasonError) setReasonError('')
                  }}
                >
                  {preset.label}
                </button>
              ))}
            </div>
            <label className="cfg-field" style={{ width: '100%', marginTop: 12 }}>
              <span className="cfg-label">驳回原因（必填，最多 {MAX_REASON} 字）</span>
              <Input.TextArea
                aria-label="驳回原因"
                rows={3}
                value={reason}
                onChange={(e) => {
                  setReason(e.target.value)
                  if (reasonError) setReasonError('')
                }}
                maxLength={MAX_REASON}
                showCount
                placeholder="例如：流程里有占位提示词，先把节点提示词改成真实内容再发布"
              />
            </label>
            {reasonError && (
              <div className="cfg-review-err" role="alert">
                {reasonError}
              </div>
            )}
            {reviewError && (
              <div className="cfg-review-err" role="alert">
                {reviewError}
              </div>
            )}
          </div>
        )}
      </Modal>
    </div>
  )
}
