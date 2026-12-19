import { Button, Drawer, Form, Input, Popconfirm, Space, Table, Typography, message } from 'antd'
import { useEffect, useState } from 'react'

import { ErrorState, PageHeader } from '../components/ui'

import { createMessage, deleteMessage, listMessages, type MessageRow } from '../api'

import { fmtTime } from '../format'

import './config-pages.css'

interface MessageBody {
  recipient_account: string
  title: string
  content: string
}

export default function Messages() {
  const [rows, setRows] = useState<MessageRow[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [form] = Form.useForm<MessageBody>()

  async function load() {
    setLoading(true)
    setError('')
    try {
      const data = await listMessages()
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
      await createMessage({
        recipient_account: values.recipient_account.trim(),
        title: values.title,
        content: values.content,
      })
      message.success('私信已发送')
      setDrawerOpen(false)
      load()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  async function doDelete(row: MessageRow) {
    try {
      await deleteMessage(row.id)
      message.success('已删除')
      load()
    } catch (e) {
      message.error((e as Error).message)
    }
  }

  const columns = [
    {
      title: '收信人',
      dataIndex: 'recipient_account',
      key: 'recipient_account',
      width: 140,
      render: (v: string) => <Typography.Text strong>{v}</Typography.Text>,
    },
    {
      title: '标题',
      dataIndex: 'title',
      key: 'title',
      width: 200,
      render: (v: string) => <Typography.Text>{v}</Typography.Text>,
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
      title: '状态',
      dataIndex: 'read',
      key: 'read',
      width: 90,
      render: (v: boolean) => (
        <Typography.Text type={v ? 'secondary' : 'danger'}>{v ? '已读' : '未读'}</Typography.Text>
      ),
    },
    {
      title: '发送时间',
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
      render: (_: unknown, row: MessageRow) => (
        <Popconfirm
          title="删除这条私信？收信人将不再能看到。"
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
        title="站内私信"
        hint={
          <>
            定向发给单个用户（按账号），用户在个人中心「站内信 · 私信」里查看；
            未读状态按收信人记录，删除后收信人不再可见。
          </>
        }
        extra={
          <Button type="primary" onClick={openCreate}>
            发私信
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
        title="发私信"
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        width={480}
        extra={
          <Space>
            <Button onClick={() => setDrawerOpen(false)}>取消</Button>
            <Button type="primary" loading={saving} onClick={save}>
              发送
            </Button>
          </Space>
        }
      >
        <Form form={form} layout="vertical" requiredMark={false}>
          <Form.Item
            name="recipient_account"
            label="收信人账号"
            rules={[{ required: true, message: '请填写收信人账号' }]}
          >
            <Input placeholder="例如：alice" maxLength={64} />
          </Form.Item>
          <Form.Item name="title" label="标题" rules={[{ required: true, message: '请填写标题' }]}>
            <Input placeholder="私信标题" maxLength={255} />
          </Form.Item>
          <Form.Item
            name="content"
            label="内容"
            rules={[{ required: true, message: '请填写内容' }]}
          >
            <Input.TextArea
              rows={8}
              placeholder="私信正文，支持多行"
              style={{ fontFamily: 'inherit' }}
            />
          </Form.Item>
        </Form>
      </Drawer>
    </div>
  )
}
