import {
  Alert,
  Button,
  Drawer,
  Form,
  Input,
  InputNumber,
  message,
  Popconfirm,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
} from 'antd'
import { useCallback, useEffect, useRef, useState } from 'react'

import { ErrorState, PageHeader } from '../components/ui'

import {
  addProviderKey,
  createProvider,
  deleteProviderKey,
  getPlatformTemplates,
  getProviderKeys,
  getProviders,
  patchProvider,
  patchProviderKey,
  probeProvider,
  deleteProvider,
  type PlatformTemplate,
  type ProviderKeyRow,
  type ProviderRow,
} from '../api'

import { fmtTime } from '../format'

import './config-pages.css'

const ADAPTER_LABEL: Record<string, string> = {
  sapiens: 'Sapiens',
  anthropic_messages: 'Anthropic Messages',
  responses: 'Responses',
  chat_completions: 'Chat Completions',
  minimax: 'MiniMax',
  dashscope: '阿里云百炼',
  volcengine: '火山方舟',
  liblibai: 'LiblibAI（媒体编辑）',
}

type KeysPhase = 'idle' | 'loading' | 'ready' | 'error'

export default function Providers() {
  const [rows, setRows] = useState<ProviderRow[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const [editing, setEditing] = useState<ProviderRow | null>(null)
  const [creating, setCreating] = useState(false)
  const [saving, setSaving] = useState(false)
  const [form] = Form.useForm()
  const [probe, setProbe] = useState<{ name: string; ok: boolean; text: string; models: string[] } | null>(null)
  const [templates, setTemplates] = useState<PlatformTemplate[]>([])

  const [keyPanel, setKeyPanel] = useState<ProviderRow | null>(null)
  const [keys, setKeys] = useState<ProviderKeyRow[]>([])
  const [keysPhase, setKeysPhase] = useState<KeysPhase>('idle')
  const [keysError, setKeysError] = useState('')
  const [keyPending, setKeyPending] = useState(false)
  const [newKeyName, setNewKeyName] = useState('')
  const [newKeyValue, setNewKeyValue] = useState('')
  /**
   * Key 池会话代号：打开/关闭/换供应商都会 +1。
   * 它同时管住 GET 与 mutation（添加/启停/删除/解除冷却）——旧池的迟到结果
   * 既不能覆盖新池的数据，也不能清掉新池里用户正在输入的内容。
   */
  const poolGen = useRef(0)
  /**
   * 每次 loadKeys 的请求序号：同一个池里也可能有前后两次读取，
   * 只有"池会话 + 本次请求"都匹配才允许落数据/错误，
   * 否则打开 A 的初始 GET 会在"添加 Key 后的新结果"之后返回并把它覆盖掉。
   */
  const keysReq = useRef(0)
  /** 添加 Key 的同步锁：连点只发一次（state 有渲染延迟，不能当锁） */
  const keyLock = useRef(false)
  /** 表单会话代号：保存中关闭再打开另一家时，旧 save 的迟到结果不许动新表单 */
  const formGen = useRef(0)
  /** 表单提交同步锁 */
  const submitLock = useRef(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setRows(await getProviders())
      setError('')
    } catch (e) {
      // 主列表失败必须给出可重试的错误态，不能伪装成"没有供应商"
      setError((e as Error).message)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
    // 模板拉不到不该让整页静默降级：明确提示，运营才知道"快速选择平台"为什么是空的
    getPlatformTemplates()
      .then(setTemplates)
      .catch((e) => message.warning(`平台模板加载失败：${(e as Error).message}`))
  }, [load])

  async function loadKeys(p: ProviderRow, gen: number = poolGen.current) {
    const req = ++keysReq.current
    const current = () => gen === poolGen.current && req === keysReq.current
    setKeysPhase('loading')
    setKeysError('')
    setKeys([])
    try {
      const list = await getProviderKeys(p.id)
      if (!current()) return
      setKeys(list)
      setKeysPhase('ready')
    } catch (e) {
      if (!current()) return
      setKeysPhase('error')
      setKeysError((e as Error).message)
    }
  }

  function openKeys(p: ProviderRow) {
    // 换池：旧池所有在飞请求（GET 与 mutation）从此失效
    poolGen.current += 1
    setKeyPanel(p)
    setNewKeyName('')
    setNewKeyValue('')
    setKeyPending(false)
    keyLock.current = false
    void loadKeys(p, poolGen.current)
  }

  function closeKeys() {
    // 关掉就作废在飞请求，并清空未提交的新 Key 输入
    poolGen.current += 1
    keysReq.current += 1
    setKeyPanel(null)
    setKeys([])
    setKeysPhase('idle')
    setKeysError('')
    setNewKeyName('')
    setNewKeyValue('')
    setKeyPending(false)
    keyLock.current = false
  }

  async function addKey() {
    const panel = keyPanel
    const gen = poolGen.current
    if (!panel || !newKeyValue.trim() || keyLock.current) return
    keyLock.current = true
    setKeyPending(true)
    const name = newKeyName.trim() || '新 Key'
    const apiKey = newKeyValue.trim()
    try {
      await addProviderKey(panel.id, { name, api_key: apiKey })
      // 已经换池/关池：不清新池的输入、不重载、不动新池的 pending
      if (gen !== poolGen.current) return
      setNewKeyName('')
      setNewKeyValue('')
      message.success('已添加 Key')
      await loadKeys(panel, gen)
    } catch (e) {
      if (gen === poolGen.current) message.error((e as Error).message)
    } finally {
      if (gen === poolGen.current) {
        keyLock.current = false
        setKeyPending(false)
      }
    }
  }

  function applyTemplate(pid: string) {
    const t = templates.find((x) => x.id === pid)
    if (!t) return
    form.setFieldsValue({
      name: t.name,
      adapter: t.adapter,
      base_url: t.base_url,
      notes: `${t.notes}\n文档：${t.docs}`,
    })
  }

  function openCreate() {
    formGen.current += 1
    setSaving(false)
    setCreating(true)
    setEditing(null)
    form.setFieldsValue({ name: '', adapter: 'chat_completions', base_url: '', api_key: '', rpm_limit: 10, enabled: true, notes: '', bridge_url: '' })
  }

  function openEdit(row: ProviderRow) {
    formGen.current += 1
    setSaving(false)
    setEditing(row)
    setCreating(false)
    form.setFieldsValue({
      name: row.name,
      adapter: row.adapter,
      base_url: row.base_url,
      // 留空 = 不修改；不回显原始 Key
      api_key: '',
      rpm_limit: row.rpm_limit,
      enabled: row.enabled,
      bridge_url: row.bridge_url ?? '',
      notes: row.notes ?? '',
    })
  }

  function closeForm() {
    // 关闭即换代号：之后回来的旧保存结果不许再关一次、也不许 reset 新表单
    formGen.current += 1
    submitLock.current = false
    setSaving(false)
    setCreating(false)
    setEditing(null)
    form.resetFields()
  }

  async function submit() {
    if (submitLock.current) return
    submitLock.current = true
    setSaving(true)
    const gen = formGen.current
    const target = editing
    try {
      const v = await form.validateFields()
      // 期间关了表单/换了一家：旧内容不再提交
      if (gen !== formGen.current) return
      if (target) {
        await patchProvider(target.id, v)
      } else {
        await createProvider(v)
      }
      // 迟到结果只刷新列表，不关新表单、不 reset 新输入
      if (gen !== formGen.current) {
        void load()
        return
      }
      message.success(target ? '已保存' : '已添加供应商')
      closeForm()
      void load()
    } catch (e) {
      // 校验失败只是表单提示，不当成接口错误弹窗
      if (e && typeof e === 'object' && 'errorFields' in e) return
      if (gen === formGen.current) message.error((e as Error).message)
    } finally {
      if (gen === formGen.current) {
        submitLock.current = false
        setSaving(false)
      }
    }
  }

  async function runProbe(row: ProviderRow) {
    message.loading({ content: `正在测试 ${row.name}…`, key: 'probe' })
    try {
      const res = await probeProvider(row.id)
      message.destroy('probe')
      setProbe({ name: row.name, ok: res.ok, text: res.message, models: res.models })
    } catch (e) {
      message.destroy('probe')
      message.error((e as Error).message)
    }
  }

  async function toggleProvider(row: ProviderRow, next: boolean) {
    // 行内启停是即时生效的（既有合同），所以必须明确告诉运营这一下已经落库
    try {
      await patchProvider(row.id, { enabled: next })
      message.success(next ? `已启用「${row.name}」` : `已停用「${row.name}」`)
      void load()
    } catch (e) {
      message.error((e as Error).message)
    }
  }

  const formOpen = creating || Boolean(editing)

  return (
    <div className="config-page cp-providers">
      <PageHeader
        title="通道 / 密钥"
        hint="配置模型服务商与它们的 Key 池；点「测试」可验证 Key 是否可用。"
      />

      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 12, fontSize: 13 }}
        message="现在只有「供应商 + Key 轮换」，没有自动路由/权重/故障切换"
        description="同一个模型可以挂在多个供应商下，但每次生成用哪条记录由模型上架时的供应商决定；Key 池只在同一供应商内按「最久未用优先」轮换、遇到限流冷却 90 秒。测试只验证连通性，不能保证不消耗供应商额度。"
      />

      <p className="cfg-note">列表中的启停立即生效（停用前会二次确认）；编辑表单内的修改保存后生效。</p>

      <div className="cfg-toolbar">
        <Space>
          <Button type="primary" onClick={openCreate}>
            添加供应商
          </Button>
          <Button onClick={() => void load()}>刷新</Button>
        </Space>
        <span className="cfg-sub">
          {rows.length > 0 ? `共 ${rows.length} 个供应商` : ''}
        </span>
      </div>

      {error ? (
        <ErrorState error={error} onRetry={() => void load()} />
      ) : (
        <div className="cfg-table">
          <Table<ProviderRow>
            rowKey="id"
            size="small"
            loading={loading}
            dataSource={rows}
            pagination={false}
            scroll={{ x: 1320 }}
            locale={{ emptyText: '还没有配置任何供应商' }}
            columns={[
              { title: '名称', dataIndex: 'name', width: 160, ellipsis: true },
              {
                title: '调用协议',
                dataIndex: 'adapter',
                width: 160,
                render: (a: string) => <Tag>{ADAPTER_LABEL[a] ?? a}</Tag>,
              },
              {
                title: 'Base URL',
                dataIndex: 'base_url',
                width: 300,
                ellipsis: { showTitle: false },
                render: (u: string) => (
                  <Tooltip title={u} placement="topLeft">
                    <span className="cfg-mono" style={{ fontSize: 12 }}>{u}</span>
                  </Tooltip>
                ),
              },
              {
                title: 'API Key',
                dataIndex: 'api_key_masked',
                width: 200,
                ellipsis: { showTitle: false },
                render: (k: string, row) =>
                  row.has_key ? (
                    <Tooltip title="只显示脱敏值，原始 Key 不会回显" placement="topLeft">
                      <span className="cfg-mono" style={{ fontSize: 12 }}>{k}</span>
                    </Tooltip>
                  ) : (
                    <Tag color="red">未填写</Tag>
                  ),
              },
              {
                title: 'RPM 上限',
                dataIndex: 'rpm_limit',
                width: 110,
                render: (v: number) => <span className="cfg-num">{v}</span>,
              },
              {
                title: '启用',
                dataIndex: 'enabled',
                width: 90,
                render: (v: boolean, row) =>
                  v ? (
                    <Popconfirm
                      title={`停用「${row.name}」？`}
                      description="停用后，挂在这个供应商下的模型将无法发起新的生成请求。"
                      okText="确认停用"
                      cancelText="取消"
                      okButtonProps={{ danger: true }}
                      onConfirm={() => void toggleProvider(row, false)}
                    >
                      <Switch checked size="small" aria-label={`启用 ${row.name}`} />
                    </Popconfirm>
                  ) : (
                    <Switch
                      checked={false}
                      size="small"
                      aria-label={`启用 ${row.name}`}
                      onChange={() => void toggleProvider(row, true)}
                    />
                  ),
              },
              {
                title: '操作',
                width: 300,
                fixed: 'right',
                render: (_, row) => (
                  <Space size={4}>
                    <Button size="small" type="link" onClick={() => openKeys(row)}>
                      Key（多账号）
                    </Button>
                    <Button size="small" type="link" onClick={() => void runProbe(row)}>
                      测试
                    </Button>
                    <Button size="small" type="link" onClick={() => openEdit(row)}>
                      编辑
                    </Button>
                    <Popconfirm
                      title={`删除「${row.name}」？`}
                      description="如果还有模型挂在这个供应商下，会先要求你迁移模型。"
                      onConfirm={async () => {
                        try {
                          await deleteProvider(row.id)
                          message.success('已删除')
                          void load()
                        } catch (e) {
                          message.error((e as Error).message)
                        }
                      }}
                    >
                      <Button size="small" type="link" danger>
                        删除
                      </Button>
                    </Popconfirm>
                  </Space>
                ),
              },
            ]}
          />
        </div>
      )}

      {/* 表单：portal 到 body，rootClassName + config-page 才让局部样式生效 */}
      <Drawer
        open={formOpen}
        onClose={closeForm}
        rootClassName="config-portal"
        width="min(640px, 94vw)"
        title={editing ? `编辑供应商 · ${editing.name}` : '添加供应商'}
        footer={
          <div className="cfg-footer">
            <Button onClick={closeForm}>取消</Button>
            <Button type="primary" loading={saving} onClick={() => void submit()}>
              保存
            </Button>
          </div>
        }
      >
        <div className="config-page">
          <Form form={form} layout="vertical" className="cfg-form">
            <section className="cfg-section">
              <h4 className="cfg-section-title">基础连接</h4>
              {!editing && (
                <Form.Item label="快速选择平台（自动填 Base URL 与协议）">
                  <Select
                    allowClear
                    placeholder="从内置平台模板选择，或直接在下面手填"
                    onChange={(v) => v && applyTemplate(v)}
                    options={templates.map((t) => ({ value: t.id, label: `${t.name}（${t.adapter}）` }))}
                  />
                </Form.Item>
              )}
              <Form.Item name="name" label="名称" rules={[{ required: true, message: '给个便于识别的名字' }]}>
                <Input placeholder="例如：火山方舟 / 老张中转" autoComplete="off" />
              </Form.Item>
              <Form.Item
                name="adapter"
                label="调用协议"
                rules={[{ required: true }]}
                tooltip="决定用哪种接口规范去调这个供应商，与平台名称无关"
              >
                <Select
                  options={[
                    { value: 'chat_completions', label: 'Chat Completions（/chat/completions）' },
                    { value: 'anthropic_messages', label: 'Anthropic Messages（/v1/messages）' },
                    { value: 'responses', label: 'Responses（/responses）' },
                    { value: 'sapiens', label: 'Sapiens（/videos + /agnesapi）' },
                    { value: 'minimax', label: 'MiniMax（视频异步任务）' },
                    { value: 'dashscope', label: '阿里云百炼（图片/视频异步）' },
                    { value: 'volcengine', label: '火山方舟（/api/v3）' },
                    { value: 'liblibai', label: 'LiblibAI（媒体编辑：去背景/抠图/人声分离等）' },
                  ]}
                />
              </Form.Item>
              <Form.Item
                name="base_url"
                label="Base URL"
                rules={[{ required: true, message: '例如 https://api.example.com/v1' }]}
              >
                <Input placeholder="https://api.example.com/v1" autoComplete="off" />
              </Form.Item>
              <Form.Item
                name="bridge_url"
                label="网关推理域名（媒体编辑用，可空）"
                tooltip="去背景/抠图/擦除/重绘走 /gateway/*/inference；留空则回退服务端环境变量 LIBLIBAI_BRIDGE_URL"
              >
                <Input placeholder="https://bridge.example.com" autoComplete="off" />
              </Form.Item>
            </section>

            <section className="cfg-section">
              <h4 className="cfg-section-title">访问凭据</h4>
              <Form.Item
                name="api_key"
                label={editing ? 'API Key（留空表示不修改）' : 'API Key'}
                rules={editing ? [] : [{ required: true, message: '填一个可用的 Key' }]}
                extra="Key 只写不读：保存后列表只显示脱敏值，这里不会回显原始 Key。"
              >
                {/* new-password 只是降低浏览器把它当账号密码自动填充的概率，不能保证所有浏览器都禁用 */}
                <Input.Password placeholder="sk-..." autoComplete="new-password" />
              </Form.Item>
            </section>

            <section className="cfg-section">
              <h4 className="cfg-section-title">运行配置</h4>
              <Form.Item name="rpm_limit" label="每分钟请求上限（RPM）" tooltip="超过这个频率时系统会排队，而不是直接失败">
                <InputNumber min={1} max={10000} style={{ width: '100%' }} />
              </Form.Item>
              <Form.Item name="enabled" label="启用" valuePropName="checked">
                <Switch />
              </Form.Item>
              <Form.Item name="notes" label="备注">
                <Input.TextArea rows={3} placeholder="例如：POC 阶段用，正式交付换成官方渠道" />
              </Form.Item>
            </section>
          </Form>
        </div>
      </Drawer>

      <Drawer
        open={Boolean(keyPanel)}
        onClose={closeKeys}
        rootClassName="config-portal"
        width="min(680px, 94vw)"
        title={`Key 池 · ${keyPanel?.name ?? ''}`}
        footer={
          <div className="cfg-footer">
            <Button onClick={closeKeys}>关闭</Button>
          </div>
        }
      >
        <div className="config-page">
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 12, fontSize: 13 }}
            message="一个供应商可以放多条 Key"
            description="系统按「最久未用优先」轮换；某条 Key 遇到限流/余额不足会自动冷却 90 秒，期间换用其它 Key。"
          />

          {keysPhase === 'loading' && <div className="cfg-state" role="status">正在读取 Key 池…</div>}

          {keysPhase === 'error' && (
            <div className="cfg-state cfg-state--error" role="alert">
              <div>{keysError}</div>
              <Button size="small" onClick={() => keyPanel && void loadKeys(keyPanel)}>
                重试
              </Button>
            </div>
          )}

          {keysPhase === 'ready' && keys.length === 0 && (
            <div className="cfg-state">这个供应商还没有配置 Key</div>
          )}

          {keysPhase === 'ready' && keys.length > 0 && (
            <div className="cfg-table">
              <Table<ProviderKeyRow>
                rowKey="id"
                size="small"
                dataSource={keys}
                pagination={false}
                scroll={{ x: 620 }}
                columns={[
                  { title: '名称', dataIndex: 'name', width: 120, ellipsis: true },
                  {
                    title: 'Key',
                    dataIndex: 'api_key_masked',
                    width: 170,
                    ellipsis: { showTitle: false },
                    render: (v: string) => (
                      <Tooltip title="脱敏显示，原始 Key 不回显" placement="topLeft">
                        <span className="cfg-mono" style={{ fontSize: 12 }}>{v}</span>
                      </Tooltip>
                    ),
                  },
                  {
                    title: '状态',
                    width: 140,
                    render: (_, k) =>
                      !k.enabled ? (
                        <Tag>已停用</Tag>
                      ) : k.in_cooldown ? (
                        <Tag color="orange">冷却中（失败 {k.fail_count}）</Tag>
                      ) : (
                        <Tag color="green">可用</Tag>
                      ),
                  },
                  {
                    title: '最近使用',
                    dataIndex: 'last_used_at',
                    width: 170,
                    render: (v: string | null) => <span className="cfg-num">{fmtTime(v)}</span>,
                  },
                  {
                    title: '操作',
                    width: 180,
                    render: (_, k) => (
                      <Space size={4}>
                        {k.in_cooldown && (
                          <Button
                            size="small"
                            type="link"
                            onClick={async () => {
                              const panel = keyPanel
                              const gen = poolGen.current
                              if (!panel) return
                              try {
                                await patchProviderKey(panel.id, k.id, { reset_cooldown: true })
                                if (gen !== poolGen.current) return
                                message.success('已解除冷却')
                                void loadKeys(panel, gen)
                              } catch (e) {
                                if (gen === poolGen.current) message.error((e as Error).message)
                              }
                            }}
                          >
                            解除冷却
                          </Button>
                        )}
                        <Button
                          size="small"
                          type="link"
                          onClick={async () => {
                            const panel = keyPanel
                            const gen = poolGen.current
                            if (!panel) return
                            try {
                              await patchProviderKey(panel.id, k.id, { enabled: !k.enabled })
                              if (gen !== poolGen.current) return
                              void loadKeys(panel, gen)
                            } catch (e) {
                              if (gen === poolGen.current) message.error((e as Error).message)
                            }
                          }}
                        >
                          {k.enabled ? '停用' : '启用'}
                        </Button>
                        <Popconfirm
                          title="删除这条 Key？"
                          onConfirm={async () => {
                            const panel = keyPanel
                            const gen = poolGen.current
                            if (!panel) return
                            try {
                              await deleteProviderKey(panel.id, k.id)
                              if (gen !== poolGen.current) return
                              message.success('已删除')
                              void loadKeys(panel, gen)
                            } catch (e) {
                              if (gen === poolGen.current) message.error((e as Error).message)
                            }
                          }}
                        >
                          <Button size="small" type="link" danger>
                            删除
                          </Button>
                        </Popconfirm>
                      </Space>
                    ),
                  },
                ]}
              />
            </div>
          )}

          <section className="cfg-section" style={{ marginTop: 12 }}>
            <h4 className="cfg-section-title">添加 Key</h4>
            <div className="cfg-key-row">
              <label className="cfg-field">
                <span className="cfg-label">备注名</span>
                <Input
                  aria-label="新 Key 备注名"
                  placeholder="账号A"
                  value={newKeyName}
                  onChange={(e) => setNewKeyName(e.target.value)}
                  style={{ width: '100%' }}
                />
              </label>
              <label className="cfg-field cfg-field--grow">
                <span className="cfg-label">API Key（只写不回显）</span>
                <Input.Password
                  aria-label="新 Key 值"
                  placeholder="粘贴新的 API Key"
                  autoComplete="new-password"
                  value={newKeyValue}
                  onChange={(e) => setNewKeyValue(e.target.value)}
                  style={{ width: '100%' }}
                />
              </label>
              <Button
                type="primary"
                loading={keyPending}
                disabled={keyPending || !newKeyValue.trim()}
                onClick={() => void addKey()}
              >
                添加
              </Button>
            </div>
          </section>
        </div>
      </Drawer>

      <Drawer
        open={Boolean(probe)}
        onClose={() => setProbe(null)}
        rootClassName="config-portal"
        width="min(560px, 94vw)"
        title={`连通性测试 · ${probe?.name ?? ''}`}
        footer={
          <div className="cfg-footer">
            <Button onClick={() => setProbe(null)}>关闭</Button>
          </div>
        }
      >
        <div className="config-page">
          {probe && (
            <>
              <Alert
                type={probe.ok ? 'success' : 'error'}
                showIcon
                message={probe.text}
                style={{ marginBottom: 12 }}
              />
              {probe.models.length > 0 && (
                <>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    可用模型（{probe.models.length}）：
                  </Typography.Text>
                  <div className="cfg-tags">
                    {probe.models.map((m) => (
                      <Tag key={m} className="cfg-mono">{m}</Tag>
                    ))}
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </Drawer>
    </div>
  )
}
