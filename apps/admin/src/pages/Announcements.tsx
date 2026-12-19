import { Button, Drawer, Form, Input, Popconfirm, Space, Table, Typography, message } from 'antd'
import { useEffect, useState } from 'react'

import { ErrorState, PageHeader } from '../components/ui'

import {
  createAnnouncement,
  deleteAnnouncement,
  listAnnouncements,
  type AnnouncementRow,
} from '../api'

import { fmtTime } from '../format'

import './config-pages.css'

interface AnnouncementBody {
  title: string
  content: string
}

export default function Announcements() {
  const [rows, setRows] = useState<AnnouncementRow[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [form] = Form.useForm<AnnouncementBody>()

  async function load() {
    setLoading(true)
    setError('')
    try {
      const data = await listAnnouncements()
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

  function openCreate() {
    form.resetFields()
    setDrawerOpen(true)
  }

  async function save() {
    const values = await form.validateFields()
    setSaving(true)
    try {
      await createAnnouncement({ title: values.title, content: values.content })
      message.success('公告已发布')
      setDrawerOpen(false)
      load()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  async function doDelete(row: AnnouncementRow) {
    try {
      await deleteAnnouncement(row.id)
      message.success('已删除')
      load()
    } catch (e) {
      message.error((e as Error).message)
    }
  }

  const columns = [
    {
      title: '标题',
      dataIndex: 'title',
      key: 'title',
      width: 220,
      render: (v: string) => <Typography.Text strong>{v}</Typography.Text>,
    },
    {
      title: '内容',
      dataIndex: 'content',
      key: 'content',
      render: (v: string) => (
        <Typography.Paragraph
          style={{ fontSize: 13, whiteSpace: 'pre-wrap', marginBottom: 0 }}
          ellipsis={{ rows: 2, expandable: true, symbol: '展开' }}
        >
          {v}
        </Typography.Paragraph>
      ),
    },
    {
      title: '发布时间',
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
      width: 100,
      render: (_: unknown, row: AnnouncementRow) => (
        <Popconfirm
          title="删除这条公告？所有用户的已读记录也会一并清除。"
          onConfirm={() => doDelete(row)}
          okText="删除"
          cancelText="取消"
        >
          <Button size="small" danger>
            删除
          </Button>
        </Popconfirm>
      ),
    },
  ]

  return (
    <div>
      <PageHeader
        title="站内公告"
        hint={
          <>
            发布后广播给所有用户，在个人中心「站内信 · 公告」里查看；
            已读状态按用户记录，删除公告会一并清除已读记录。
          </>
        }
        extra={
          <Button type="primary" onClick={openCreate}>
            发布公告
          </Button>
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

      <Drawer
        title="发布公告"
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        width={480}
        extra={
          <Space>
            <Button onClick={() => setDrawerOpen(false)}>取消</Button>
            <Button type="primary" loading={saving} onClick={save}>
              发布
            </Button>
          </Space>
        }
      >
        <Form form={form} layout="vertical" requiredMark={false}>
          <Form.Item name="title" label="标题" rules={[{ required: true, message: '请填写标题' }]}>
            <Input placeholder="例如：v0.4.0 版本更新" maxLength={255} />
          </Form.Item>
          <Form.Item
            name="content"
            label="内容"
            rules={[{ required: true, message: '请填写内容' }]}
          >
            <Input.TextArea
              rows={8}
              placeholder="公告正文，支持多行"
              style={{ fontFamily: 'inherit' }}
            />
          </Form.Item>
        </Form>
      </Drawer>
    </div>
  )
}
