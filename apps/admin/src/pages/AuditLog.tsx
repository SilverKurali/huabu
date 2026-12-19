import { Alert, Button, Table, Tag, Tooltip } from 'antd'
import { useCallback, useEffect, useState } from 'react'

import { consoleAudit, type ConsoleAuditRow } from '../api'
import { CodeText, EmptyState, ErrorState, PageHeader } from '../components/ui'
import { fmtTime, prettyJson } from '../format'

import './console-pages.css'

const PAGE_SIZE = 20

const STATUS: Record<string, { text: string; color: string }> = {
  executed: { text: '已执行', color: 'green' },
  failed: { text: '失败', color: 'red' },
  rejected: { text: '已拒绝', color: 'orange' },
}

function sourceLabel(source: string): string {
  if (source === 'agent') return 'Agent'
  if (source === 'manual') return '人工'
  return source
}

/**
 * Agent 操作记录。
 *
 * 只覆盖"管理 Agent 提案 → 人工确认 → 执行"这条链路。
 * 人工在页面上改价/改设置目前不进审计表，所以页头必须写清楚，
 * 不能让运营以为这里能看到所有后台改动（审计缺口要暴露，不能糊上）。
 */
export default function AuditLog() {
  const [rows, setRows] = useState<ConsoleAuditRow[]>([])
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const load = useCallback(async (p: number) => {
    setLoading(true)
    try {
      const res = await consoleAudit({ page: p, size: PAGE_SIZE })
      setRows(res.items ?? [])
      setTotal(res.total ?? 0)
      setError('')
    } catch (e) {
      setError((e as Error).message)
      setRows([])
      setTotal(0)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load(1)
  }, [load])

  return (
    <div className="console-page cp-audit">
      <PageHeader
        title="Agent 操作记录"
        hint="管理 Agent 提出的变更，只有经过人工确认才会执行；每次执行在这里留痕。"
        extra={
          <Button size="small" onClick={() => void load(page)}>
            刷新
          </Button>
        }
      />

      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 12, fontSize: 13 }}
        message="只覆盖管理 Agent 经提案确认执行的动作，人工改价、改设置暂未审计"
        description="在「模型 / 定价」「公告与开关」页面上直接修改的内容暂不记录历史，请前往对应页面查看当前值。积分收支请在「积分账本」查询。"
      />

      {error ? (
        <ErrorState error={error} onRetry={() => void load(page)} />
      ) : (
        <div className="cp-table">
          <Table<ConsoleAuditRow>
            rowKey="id"
            size="small"
            loading={loading}
            dataSource={rows}
            scroll={{ x: 1120 }}
            locale={{ emptyText: <EmptyState text="还没有 Agent 执行记录" /> }}
            pagination={{
              current: page,
              total,
              pageSize: PAGE_SIZE,
              size: 'small',
              showSizeChanger: false,
              showTotal: (t) => `共 ${t} 条`,
              onChange: (p) => {
                setPage(p)
                void load(p)
              },
            }}
            expandable={{
              expandedRowRender: (row) => (
                <pre className="cp-json">{prettyJson(row.changes)}</pre>
              ),
            }}
            columns={[
              {
                title: '时间',
                dataIndex: 'created_at',
                width: 170,
                render: (v: string) => <span className="cp-num" style={{ fontSize: 13 }}>{fmtTime(v)}</span>,
              },
              { title: '操作人', dataIndex: 'actor_account', width: 130, ellipsis: true },
              {
                title: '来源',
                dataIndex: 'source',
                width: 100,
                render: (v: string) => <Tag color={v === 'agent' ? 'cyan' : 'default'}>{sourceLabel(v)}</Tag>,
              },
              {
                title: '动作',
                dataIndex: 'action',
                width: 160,
                render: (v: string) => <CodeText>{v}</CodeText>,
              },
              {
                /* 摘要可截断，但全文必须能看到（title + 展开详情） */
                title: '摘要',
                dataIndex: 'summary',
                width: 320,
                ellipsis: { showTitle: false },
                render: (v: string) => (
                  <Tooltip title={v} placement="topLeft">
                    <span style={{ fontSize: 13 }}>{v}</span>
                  </Tooltip>
                ),
              },
              {
                title: '结果',
                dataIndex: 'status',
                width: 100,
                render: (v: string) => {
                  const s = STATUS[v] ?? { text: v, color: 'default' }
                  return <Tag color={s.color}>{s.text}</Tag>
                },
              },
              {
                title: '提案',
                dataIndex: 'proposal_id',
                width: 150,
                ellipsis: { showTitle: false },
                render: (v: string | null) =>
                  v ? (
                    <Tooltip title={v} placement="topLeft">
                      <span><CodeText>{v}</CodeText></span>
                    </Tooltip>
                  ) : (
                    <span style={{ color: 'var(--text-tertiary)' }}>—</span>
                  ),
              },
            ]}
          />
        </div>
      )}
    </div>
  )
}
