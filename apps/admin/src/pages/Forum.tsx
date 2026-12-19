import {
  Button,
  Drawer,
  Form,
  Input,
  InputNumber,
  Popconfirm,
  Select,
  Space,
  Table,
  Tabs,
  Typography,
  message,
} from 'antd'
import { useEffect, useState } from 'react'

import { ErrorState, PageHeader } from '../components/ui'

import {
  createForumCategory,
  deleteForumCategory,
  deleteForumPost,
  deleteForumTopic,
  getForumTopic,
  listForumCategories,
  listForumTopics,
  type ForumCategoryRow,
  type ForumPostRow,
  type ForumTopicRow,
} from '../api'

import { fmtTime } from '../format'

import './config-pages.css'

interface CategoryBody {
  name: string
  description?: string
  sort_order?: number
}

export default function Forum() {
  const [categories, setCategories] = useState<ForumCategoryRow[]>([])
  const [topics, setTopics] = useState<ForumTopicRow[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [catFilter, setCatFilter] = useState<string | undefined>(undefined)

  const [catDrawer, setCatDrawer] = useState(false)
  const [savingCat, setSavingCat] = useState(false)
  const [catForm] = Form.useForm<CategoryBody>()

  const [detail, setDetail] = useState<(ForumTopicRow & { posts: ForumPostRow[] }) | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)

  async function loadCategories() {
    const data = await listForumCategories()
    setCategories(data.items)
  }

  async function loadTopics(categoryId?: string) {
    const data = await listForumTopics(categoryId)
    setTopics(data.items)
  }

  async function load() {
    setLoading(true)
    setError('')
    try {
      await Promise.all([loadCategories(), loadTopics(catFilter)])
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function openCreate() {
    catForm.resetFields()
    setCatDrawer(true)
  }

  async function saveCategory() {
    const values = await catForm.validateFields()
    setSavingCat(true)
    try {
      await createForumCategory({
        name: values.name,
        description: values.description || '',
        sort_order: values.sort_order ?? 0,
      })
      message.success('版块已创建')
      setCatDrawer(false)
      load()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setSavingCat(false)
    }
  }

  async function doDeleteCategory(row: ForumCategoryRow) {
    try {
      await deleteForumCategory(row.id)
      message.success('版块已删除（其下帖子与回复一并清除）')
      load()
    } catch (e) {
      message.error((e as Error).message)
    }
  }

  async function doDeleteTopic(row: ForumTopicRow) {
    try {
      await deleteForumTopic(row.id)
      message.success('帖子已删除')
      load()
    } catch (e) {
      message.error((e as Error).message)
    }
  }

  async function openDetail(row: ForumTopicRow) {
    setDetailLoading(true)
    setDetail(null)
    try {
      const d = await getForumTopic(row.id)
      setDetail(d)
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setDetailLoading(false)
    }
  }

  async function doDeletePost(postId: string) {
    if (!detail) return
    try {
      await deleteForumPost(postId)
      message.success('回复已删除')
      const d = await getForumTopic(detail.id)
      setDetail(d)
    } catch (e) {
      message.error((e as Error).message)
    }
  }

  const categoryColumns = [
    {
      title: '名称',
      dataIndex: 'name',
      key: 'name',
      width: 180,
      render: (v: string) => <Typography.Text strong>{v}</Typography.Text>,
    },
    {
      title: '描述',
      dataIndex: 'description',
      key: 'description',
      render: (v: string) => (
        <Typography.Text type="secondary" style={{ fontSize: 13 }}>
          {v || '—'}
        </Typography.Text>
      ),
    },
    { title: '帖子数', dataIndex: 'topic_count', key: 'topic_count', width: 90 },
    { title: '排序', dataIndex: 'sort_order', key: 'sort_order', width: 80 },
    {
      title: '操作',
      key: 'actions',
      width: 100,
      render: (_: unknown, row: ForumCategoryRow) => (
        <Popconfirm
          title="删除这个版块？其下所有帖子与回复都会一并删除。"
          onConfirm={() => doDeleteCategory(row)}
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

  const topicColumns = [
    {
      title: '标题',
      dataIndex: 'title',
      key: 'title',
      render: (v: string) => <Typography.Text strong>{v}</Typography.Text>,
    },
    {
      title: '作者',
      dataIndex: 'author',
      key: 'author',
      width: 140,
    },
    {
      title: '回复 / 浏览',
      key: 'stats',
      width: 120,
      render: (_: unknown, row: ForumTopicRow) => (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {row.reply_count} / {row.view_count}
        </Typography.Text>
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
      width: 150,
      render: (_: unknown, row: ForumTopicRow) => (
        <Space>
          <Button size="small" onClick={() => openDetail(row)}>
            查看
          </Button>
          <Popconfirm
            title="删除这个帖子？其下回复会一并删除。"
            onConfirm={() => doDeleteTopic(row)}
            okText="删除"
            cancelText="取消"
          >
            <Button size="small" danger>
              删除
            </Button>
          </Popconfirm>
        </Space>
      ),
    },
  ]

  return (
    <div>
      <PageHeader
        title="论坛"
        hint={
          <>
            版块是论坛的分类；帖子归入版块，用户可在个人中心发帖、回复。
            删版块会级联删除其下帖子与回复，删帖会级联删除回复。
          </>
        }
      />
      {error ? (
        <ErrorState error={error} onRetry={load} />
      ) : (
        <Tabs
          defaultActiveKey="topics"
          items={[
            {
              key: 'topics',
              label: '帖子治理',
              children: (
                <>
                  <div style={{ marginBottom: 12 }}>
                    <Select
                      allowClear
                      placeholder="全部版块"
                      style={{ width: 200 }}
                      value={catFilter}
                      onChange={(v) => {
                        setCatFilter(v)
                        loadTopics(v)
                      }}
                      options={categories.map((c) => ({ label: c.name, value: c.id }))}
                    />
                  </div>
                  <Table
                    rowKey="id"
                    columns={topicColumns}
                    dataSource={topics}
                    loading={loading}
                    pagination={{ pageSize: 20, showSizeChanger: false }}
                    size="middle"
                  />
                </>
              ),
            },
            {
              key: 'categories',
              label: '版块管理',
              children: (
                <>
                  <div style={{ marginBottom: 12 }}>
                    <Button type="primary" onClick={openCreate}>
                      新建版块
                    </Button>
                  </div>
                  <Table
                    rowKey="id"
                    columns={categoryColumns}
                    dataSource={categories}
                    loading={loading}
                    pagination={{ pageSize: 20, showSizeChanger: false }}
                    size="middle"
                  />
                </>
              ),
            },
          ]}
        />
      )}

      <Drawer
        title="新建版块"
        open={catDrawer}
        onClose={() => setCatDrawer(false)}
        width={440}
        extra={
          <Space>
            <Button onClick={() => setCatDrawer(false)}>取消</Button>
            <Button type="primary" loading={savingCat} onClick={saveCategory}>
              创建
            </Button>
          </Space>
        }
      >
        <Form form={catForm} layout="vertical" requiredMark={false} initialValues={{ sort_order: 0 }}>
          <Form.Item name="name" label="版块名" rules={[{ required: true, message: '请填写版块名' }]}>
            <Input placeholder="例如：使用交流" maxLength={100} />
          </Form.Item>
          <Form.Item name="description" label="描述">
            <Input.TextArea rows={3} placeholder="版块简介（可选）" maxLength={500} />
          </Form.Item>
          <Form.Item name="sort_order" label="排序（越小越靠前）">
            <InputNumber min={0} style={{ width: '100%' }} />
          </Form.Item>
        </Form>
      </Drawer>

      <Drawer
        title={detail ? `帖子：${detail.title}` : '帖子详情'}
        open={detail !== null}
        onClose={() => setDetail(null)}
        width={560}
      >
        {detailLoading ? (
          <Typography.Text type="secondary">加载中…</Typography.Text>
        ) : detail ? (
          <div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {detail.author} · {fmtTime(detail.created_at)} · {detail.view_count} 浏览 ·{' '}
              {detail.reply_count} 回复
            </Typography.Text>
            <Typography.Paragraph style={{ marginTop: 12, whiteSpace: 'pre-wrap' }}>
              {detail.content}
            </Typography.Paragraph>
            <Typography.Title level={5} style={{ marginTop: 24 }}>
              回复（{detail.posts.length}）
            </Typography.Title>
            {detail.posts.length === 0 && (
              <Typography.Text type="secondary">暂无回复</Typography.Text>
            )}
            {detail.posts.map((p) => (
              <div
                key={p.id}
                style={{
                  border: '1px solid var(--ant-color-border, #f0f0f0)',
                  borderRadius: 8,
                  padding: '10px 12px',
                  marginBottom: 10,
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    marginBottom: 6,
                  }}
                >
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {p.author} · {fmtTime(p.created_at)}
                  </Typography.Text>
                  <Popconfirm
                    title="删除这条回复？"
                    onConfirm={() => doDeletePost(p.id)}
                    okText="删除"
                    cancelText="取消"
                  >
                    <Button size="small" danger>
                      删除
                    </Button>
                  </Popconfirm>
                </div>
                <Typography.Paragraph
                  style={{ marginBottom: 0, whiteSpace: 'pre-wrap', fontSize: 13 }}
                >
                  {p.content}
                </Typography.Paragraph>
              </div>
            ))}
          </div>
        ) : null}
      </Drawer>
    </div>
  )
}
