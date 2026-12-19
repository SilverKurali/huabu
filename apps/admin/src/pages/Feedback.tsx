import { Button, Popconfirm, Table, Tag, Tooltip, Typography, message } from 'antd'
import { useEffect, useState } from 'react'

import { ErrorState, PageHeader } from '../components/ui'

import { listFeedback, updateFeedback, type FeedbackRow } from '../api'

import { fmtTime } from '../format'

import './config-pages.css'

export default function Feedback() {
  const [rows, setRows] = useState<FeedbackRow[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [updating, setUpdating] = useState<string | null>(null)

  async function load() {
    setLoading(true)
    setError('')
    try {
      const data = await listFeedback()
      setRows(data.items)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    load()
  }, [])

  async function doUpdate(row: FeedbackRow, status: 'pending' | 'resolved') {
    setUpdating(row.id)
    try {
      await updateFeedback(row.id, status)
      message.success(status === 'resolved' ? '已标记为已处理' : '已重新打开')
      load()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setUpdating(null)
    }
  }

  const columns = [
    {
      title: '内容',
      dataIndex: 'content',
      key: 'content',
      render: (v: string) => (
        <Typography.Text style={{ fontSize: 13, whiteSpace: 'pre-wrap' }}>{v}</Typography.Text>
      ),
    },
    {
      title: '用户',
      dataIndex: 'account',
      key: 'account',
      width: 140,
      render: (v: string) => <Typography.Text>{v}</Typography.Text>,
    },
    {
      title: '联系方式',
      dataIndex: 'contact',
      key: 'contact',
      width: 180,
      render: (v: string | null) => (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {v || '—'}
        </Typography.Text>
      ),
    },
    {
      title: '状态',
      dataIndex: 'status',
      key: 'status',
      width: 90,
      render: (v: string) =>
        v === 'resolved' ? <Tag color="green">已处理</Tag> : <Tag color="orange">待处理</Tag>,
    },
    {
      title: '提交时间',
      dataIndex: 'created_at',
      key: 'created_at',
      width: 170,
      render: (v: string) => (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {fmtTime(v)}
        </Typography.Text>
      ),
    },
    {
      title: '操作',
      key: 'actions',
      width: 130,
      render: (_: unknown, row: FeedbackRow) =>
        row.status === 'pending' ? (
          <Popconfirm
            title="标记为已处理？"
            onConfirm={() => doUpdate(row, 'resolved')}
            okText="处理"
            cancelText="取消"
          >
            <Button size="small" loading={updating === row.id}>
              标记已处理
            </Button>
          </Popconfirm>
        ) : (
          <Tooltip title="把这条反馈重新设为待处理">
            <Button size="small" loading={updating === row.id} onClick={() => doUpdate(row, 'pending')}>
              重新打开
            </Button>
          </Tooltip>
        ),
    },
  ]

  return (
    <div className="config-page cp-feedback">
      <PageHeader
        title="意见反馈"
        hint={
          <>
            用户在个人中心提交的意见与问题。已处理的可以「重新打开」继续跟进；
            联系方式缺失时回退到账号邮箱。
          </>
        }
      />
      {error ? (
        <ErrorState error={error} onRetry={load} />
      ) : (
        <Table
          rowKey="id"
          columns={columns}
          dataSource={rows}
          loading={loading}
          pagination={{ pageSize: 20, showSizeChanger: false }}
          size="middle"
        />
      )}
    </div>
  )
}
