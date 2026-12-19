import {
  Button,
  Drawer,
  Form,
  Input,
  InputNumber,
  Popconfirm,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd'
import { useEffect, useState } from 'react'

import { ErrorState, PageHeader } from '../components/ui'

import {
  createMailbox,
  deleteMailbox,
  listMailboxes,
  testMailbox,
  updateMailbox,
  type MailboxBody,
  type MailboxRow,
} from '../api'

import { fmtTime } from '../format'

import './config-pages.css'

/**
 * 常用邮箱服务商 SMTP 模板：选中后自动填服务器 / 端口 / 加密方式，
 * 免得运营去各家文档里翻。端口 465 走隐式 SSL（SMTPS），其余端口按 STARTTLS 开关。
 */
const SMTP_PRESETS: {
  value: string
  label: string
  host: string
  port: number
  tls: boolean
  hint: string
}[] = [
  {
    value: 'qq',
    label: 'QQ 邮箱（个人）',
    host: 'smtp.qq.com',
    port: 465,
    tls: false,
    hint: '密码填 QQ 邮箱生成的「授权码」：邮箱设置 → 账户 → 开启 SMTP 服务后获取。',
  },
  {
    value: 'exmail',
    label: '腾讯企业邮箱',
    host: 'smtp.exmail.qq.com',
    port: 465,
    tls: false,
    hint: '密码填企业邮箱密码（或客户端专用密码）。',
  },
  {
    value: '163',
    label: '网易 163 邮箱',
    host: 'smtp.163.com',
    port: 465,
    tls: false,
    hint: '密码填 163 邮箱的「授权码」：设置 → POP3/SMTP/IMAP 开启服务后获取。',
  },
  {
    value: '126',
    label: '网易 126 邮箱',
    host: 'smtp.126.com',
    port: 465,
    tls: false,
    hint: '密码填 126 邮箱的「授权码」。',
  },
  {
    value: 'outlook',
    label: '微软 Outlook / Microsoft 365',
    host: 'smtp.office365.com',
    port: 587,
    tls: true,
    hint: '账号需已启用 SMTP AUTH；开启两步验证时填「应用密码」。',
  },
  {
    value: 'gmail',
    label: '谷歌 Gmail',
    host: 'smtp.gmail.com',
    port: 587,
    tls: true,
    hint: '需开启两步验证并生成「应用专用密码」，账号密码不能直接用。',
  },
  {
    value: 'aliyun',
    label: '阿里云企业邮箱',
    host: 'smtp.qiye.aliyun.com',
    port: 465,
    tls: false,
    hint: '密码填企业邮箱密码。',
  },
  {
    value: 'sina',
    label: '新浪邮箱',
    host: 'smtp.sina.com',
    port: 465,
    tls: false,
    hint: '密码填新浪邮箱密码 / 授权码。',
  },
  {
    value: 'custom',
    label: '自定义（手动填写服务器）',
    host: '',
    port: 587,
    tls: true,
    hint: '',
  },
]

export default function Mailbox() {
  const [rows, setRows] = useState<MailboxRow[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [editing, setEditing] = useState<MailboxRow | null>(null)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState<string | null>(null)
  const [form] = Form.useForm<MailboxBody>()
  const [presetHint, setPresetHint] = useState('')

  /** 选中服务商模板：自动填服务器/端口/加密，并展示该服务商的密码提示。 */
  function applyPreset(value: string) {
    const preset = SMTP_PRESETS.find((p) => p.value === value)
    if (!preset) return
    setPresetHint(preset.hint)
    if (!preset.host) return
    form.setFieldsValue({
      smtp_host: preset.host,
      smtp_port: preset.port,
      use_tls: preset.tls,
    })
  }

  async function load() {
    setLoading(true)
    setError('')
    try {
      const data = await listMailboxes()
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
    setEditing(null)
    setPresetHint('')
    form.resetFields()
    form.setFieldsValue({ smtp_port: 587, use_tls: true, enabled: true })
    setDrawerOpen(true)
  }

  function openEdit(row: MailboxRow) {
    setEditing(row)
    setPresetHint('')
    form.resetFields()
    form.setFieldsValue({
      name: row.name,
      smtp_host: row.smtp_host,
      smtp_port: row.smtp_port,
      smtp_username: row.smtp_username,
      smtp_password: '', // 留空 = 不改密码
      from_email: row.from_email,
      from_name: row.from_name ?? '',
      use_tls: row.use_tls,
      enabled: row.enabled,
    })
    setDrawerOpen(true)
  }

  async function save() {
    const values = await form.validateFields()
    setSaving(true)
    try {
      const body: MailboxBody = {
        ...values,
        from_name: values.from_name || null,
        smtp_password: values.smtp_password || undefined, // 空 = 保持原密码
      }
      if (editing) await updateMailbox(editing.id, body)
      else await createMailbox(body)
      message.success('已保存')
      setDrawerOpen(false)
      load()
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  async function doTest(row: MailboxRow) {
    setTesting(row.id)
    try {
      await testMailbox(row.id)
      message.success(`「${row.name}」测试邮件已发送`)
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setTesting(null)
    }
  }

  async function doDelete(row: MailboxRow) {
    try {
      await deleteMailbox(row.id)
      message.success('已删除')
      load()
    } catch (e) {
      message.error((e as Error).message)
    }
  }

  const columns = [
    {
      title: '名称',
      dataIndex: 'name',
      key: 'name',
      render: (v: string) => <Typography.Text strong>{v}</Typography.Text>,
    },
    {
      title: 'SMTP',
      key: 'smtp',
      render: (_: unknown, row: MailboxRow) => (
        <Typography.Text style={{ fontSize: 12 }}>
          {row.smtp_host}:{row.smtp_port}
        </Typography.Text>
      ),
    },
    {
      title: '账号 / 发件人',
      key: 'account',
      render: (_: unknown, row: MailboxRow) => (
        <div>
          <Typography.Text style={{ fontSize: 12 }}>{row.smtp_username}</Typography.Text>
          <div>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {row.from_name ? `${row.from_name} <${row.from_email}>` : row.from_email}
            </Typography.Text>
          </div>
        </div>
      ),
    },
    {
      title: 'TLS',
      dataIndex: 'use_tls',
      key: 'use_tls',
      width: 70,
      render: (v: boolean) => (v ? <Tag color="green">STARTTLS</Tag> : <Tag>明文</Tag>),
    },
    {
      title: '启用',
      dataIndex: 'enabled',
      key: 'enabled',
      width: 70,
      render: (v: boolean) => (v ? <Tag color="blue">启用</Tag> : <Tag>停用</Tag>),
    },
    {
      title: '最近使用',
      dataIndex: 'last_used_at',
      key: 'last_used_at',
      width: 170,
      render: (v: string | null) => (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {fmtTime(v)}
        </Typography.Text>
      ),
    },
    {
      title: '操作',
      key: 'actions',
      width: 200,
      render: (_: unknown, row: MailboxRow) => (
        <Space size={4}>
          <Button size="small" loading={testing === row.id} onClick={() => doTest(row)}>
            测试
          </Button>
          <Button size="small" onClick={() => openEdit(row)}>
            编辑
          </Button>
          <Popconfirm
            title="删除这个发件邮箱？"
            onConfirm={() => doDelete(row)}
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
        title="发件邮箱"
        hint={
          <>
            注册验证码从这里发出。配多个邮箱会<b>轮番使用</b>（最久未用的优先），
            SMTP 密码<b>不回显</b>，编辑时留空即保持原密码。
          </>
        }
        extra={
          <Button type="primary" onClick={openCreate}>
            新建邮箱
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
          pagination={false}
          size="middle"
        />
      )}

      <Drawer
        title={editing ? '编辑发件邮箱' : '新建发件邮箱'}
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        width={480}
        extra={
          <Space>
            <Button onClick={() => setDrawerOpen(false)}>取消</Button>
            <Button type="primary" loading={saving} onClick={save}>
              保存
            </Button>
          </Space>
        }
      >
        <Form form={form} layout="vertical" requiredMark={false}>
          <Form.Item label="常用服务商（自动填服务器 / 端口 / 加密）">
            <Select
              allowClear
              placeholder="选择邮箱服务商，或直接在下面手填"
              aria-label="常用服务商模板"
              onChange={(value) => applyPreset(value as string)}
              options={SMTP_PRESETS.map((p) => ({ value: p.value, label: p.label }))}
            />
          </Form.Item>
          {presetHint ? (
            <div
              style={{
                marginTop: -12,
                marginBottom: 16,
                padding: '8px 10px',
                borderRadius: 8,
                background: 'rgba(24, 144, 255, 0.08)',
                color: 'var(--ant-color-text-secondary, #666)',
                fontSize: 12,
                lineHeight: 1.6,
              }}
            >
              {presetHint}
            </div>
          ) : null}
          <Form.Item name="name" label="名称" rules={[{ required: true, message: '请填写名称' }]}>
            <Input placeholder="例如：主发件、备用发件" />
          </Form.Item>
          <Form.Item name="smtp_host" label="SMTP 服务器" rules={[{ required: true, message: '请填写 SMTP 服务器' }]}>
            <Input placeholder="smtp.example.com" />
          </Form.Item>
          <Form.Item name="smtp_port" label="端口" rules={[{ required: true, message: '请填写端口' }]}>
            <InputNumber min={1} max={65535} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item name="smtp_username" label="SMTP 账号" rules={[{ required: true, message: '请填写 SMTP 账号' }]}>
            <Input placeholder="通常是邮箱地址" />
          </Form.Item>
          <Form.Item
            name="smtp_password"
            label={editing ? 'SMTP 密码（留空 = 不改）' : 'SMTP 密码'}
            rules={editing ? [] : [{ required: true, message: '请填写 SMTP 密码' }]}
          >
            <Input.Password placeholder="授权码 / 密码" autoComplete="new-password" />
          </Form.Item>
          <Form.Item
            name="from_email"
            label="发件地址"
            rules={[{ required: true, type: 'email', message: '请填写正确的发件地址' }]}
          >
            <Input placeholder="noreply@example.com" />
          </Form.Item>
          <Form.Item name="from_name" label="发件人名称（选填）">
            <Input placeholder="画布" />
          </Form.Item>
          <Form.Item name="use_tls" label="STARTTLS 加密" valuePropName="checked">
            <Switch />
          </Form.Item>
          <Form.Item name="enabled" label="启用" valuePropName="checked">
            <Switch />
          </Form.Item>
        </Form>
        {editing && (
          <Tooltip title="给这个邮箱发一封测试邮件，用于排查 SMTP 配置">
            <Button block loading={testing === editing.id} onClick={() => doTest(editing)}>
              发送测试邮件
            </Button>
          </Tooltip>
        )}
      </Drawer>
    </div>
  )
}
