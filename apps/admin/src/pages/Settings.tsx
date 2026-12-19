import { Alert, Button, Input, message, Space, Switch, Tag } from 'antd'
import { useCallback, useEffect, useState } from 'react'

import { getSettings, saveSettings, type AppSettings } from '../api'
import { ErrorState, KeyValue, PageHeader } from '../components/ui'
import { fmtTime } from '../format'

import './operations-pages.css'

const EMPTY: AppSettings = {
  feature_video: false,
  feature_recharge: true,
  client_notice: '',
  desktop_update_url: '',
}

function normalizeSettings(s: Partial<AppSettings>): AppSettings {
  return {
    ...EMPTY,
    ...s,
    desktop_update_url: typeof s.desktop_update_url === 'string' ? s.desktop_update_url : '',
  }
}

/**
 * 公告与开关。
 *
 * 管理 Agent 能改公告，改完运营必须能在这里"回读"确认——
 * 所以保存后不是只弹一句"已保存"，而是重新 GET 一次，把服务器真实值贴在页面上。
 * 这样即使有人（或 Agent）在你编辑期间又改了一遍，也能一眼看出差异。
 */
export default function Settings() {
  const [server, setServer] = useState<AppSettings | null>(null)
  const [draft, setDraft] = useState<AppSettings>(EMPTY)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [readback, setReadback] = useState<{ at: string; value: AppSettings } | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const s = await getSettings()
      const value = normalizeSettings(s)
      setServer(value)
      setDraft(value)
      setError('')
      return value
    } catch (e) {
      setError((e as Error).message)
      return null
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  async function save() {
    setSaving(true)
    try {
      await saveSettings({
        feature_video: draft.feature_video,
        feature_recharge: draft.feature_recharge,
        client_notice: draft.client_notice,
        desktop_update_url: draft.desktop_update_url.trim(),
      })
      // 回读：PUT 的返回不算证据，重新 GET 一次才是运营看到的真实状态
      const fresh = await getSettings()
      const value = normalizeSettings(fresh)
      setServer(value)
      setDraft(value)
      setReadback({ at: new Date().toISOString(), value })
      message.success('已保存，服务器配置已重新读取')
    } catch (e) {
      message.error((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  const dirty = Boolean(
    server &&
      (draft.feature_video !== server.feature_video ||
        draft.feature_recharge !== server.feature_recharge ||
        draft.client_notice !== server.client_notice ||
        draft.desktop_update_url !== server.desktop_update_url),
  )

  return (
    <div className="ops-page cp-settings">
      <PageHeader
        title="公告与开关"
        hint="客户端可见的系统配置：功能开关、公告与桌面端增量更新源。保存后会重新读取服务器值，方便确认 Agent 改的内容已生效。"
        extra={
          <Button size="small" onClick={() => void load()} loading={loading}>
            重新读取
          </Button>
        }
      />

      {error && <ErrorState error={error} onRetry={() => void load()} />}

      {dirty && (
        <div className="ops-notice ops-notice-bar" role="status">
          <span>有未保存修改：点击「保存设置」后生效，离开或刷新将丢失草稿。</span>
          <Button size="small" onClick={() => server && setDraft(server)}>
            撤销修改
          </Button>
        </div>
      )}

      <section className="ops-panel">
        <div className="ops-panel-head">
          <h4 className="ops-panel-title">功能开关</h4>
        </div>
        {loading && !server ? (
          <div className="ops-state" role="status">
            正在读取服务器配置…
          </div>
        ) : (
          <div className="ops-setting-list">
            <div className="ops-setting-row">
              <div className="ops-setting-info">
                <div className="ops-setting-title">视频节点</div>
                <div className="ops-setting-desc">
                  关闭后客户端不显示视频入口。视频链路目前只做过模拟验收，未接真实供应商。
                </div>
              </div>
              <Switch
                aria-label="视频节点开关"
                checked={draft.feature_video}
                onChange={(v) => setDraft({ ...draft, feature_video: v })}
              />
            </div>
            <div className="ops-setting-row">
              <div className="ops-setting-info">
                <div className="ops-setting-title">充值入口</div>
                <div className="ops-setting-desc">
                  关闭后用户无法自助提交充值工单，只能由管理员人工发积分。
                </div>
              </div>
              <Switch
                aria-label="充值入口开关"
                checked={draft.feature_recharge}
                onChange={(v) => setDraft({ ...draft, feature_recharge: v })}
              />
            </div>
          </div>
        )}
      </section>

      <section className="ops-panel">
        <div className="ops-panel-head">
          <h4 className="ops-panel-title">客户端公告</h4>
        </div>
        <Input.TextArea
          aria-label="客户端公告"
          value={draft.client_notice}
          onChange={(e) => setDraft({ ...draft, client_notice: e.target.value })}
          rows={3}
          maxLength={300}
          showCount
          placeholder="留空则不显示。例如：内测阶段生成失败不扣积分，遇到问题请联系管理员。"
        />
      </section>

      <section className="ops-panel">
        <div className="ops-panel-head">
          <label htmlFor="desktop-update-url-input" className="ops-panel-title">
            桌面端增量更新源
          </label>
        </div>
        <div className="ops-field">
          <Input
            id="desktop-update-url-input"
            aria-label="桌面端增量更新源"
            value={draft.desktop_update_url}
            onChange={(e) => setDraft({ ...draft, desktop_update_url: e.target.value })}
            maxLength={512}
            allowClear
            placeholder="https://updates.example.com/huabu"
          />
          <span className="ops-sub">
            留空则使用客户端默认源；填写企业静态服务器地址后，桌面客户端将自动从该地址拉取
            latest*.yml 与 .blockmap 增量更新。
          </span>
        </div>
      </section>

      <div className="ops-setting-actions">
        <Button type="primary" onClick={() => void save()} loading={saving}>
          保存设置
        </Button>
        <span className="ops-sub">客户端下次拉取配置时生效，不需要重启服务。</span>
      </div>

      <section className="ops-panel">
        <div className="ops-panel-head">
          <h4 className="ops-panel-title">当前服务器值</h4>
        </div>
        {server ? (
          <Space direction="vertical" size={6} style={{ width: '100%' }}>
            <KeyValue label="公告">
              {server.client_notice ? server.client_notice : <span>（空，客户端不显示）</span>}
            </KeyValue>
            <KeyValue label="视频节点">
              <Tag color={server.feature_video ? 'green' : 'default'}>
                {server.feature_video ? '开' : '关'}
              </Tag>
            </KeyValue>
            <KeyValue label="充值入口">
              <Tag color={server.feature_recharge ? 'green' : 'default'}>
                {server.feature_recharge ? '开' : '关'}
              </Tag>
            </KeyValue>
            <KeyValue label="桌面端更新源">
              {server.desktop_update_url ? (
                <span className="ops-mono">{server.desktop_update_url}</span>
              ) : (
                <span>（空，使用客户端默认源）</span>
              )}
            </KeyValue>
            {readback && (
              <Alert
                type="success"
                showIcon
                style={{ marginTop: 8, fontSize: 12 }}
                message={`已回读（${fmtTime(readback.at)}）`}
                description={
                  <span>
                    公告：{readback.value.client_notice || '（空）'} · 视频：
                    {readback.value.feature_video ? '开' : '关'} · 充值：
                    {readback.value.feature_recharge ? '开' : '关'} · 桌面端更新源：
                    {readback.value.desktop_update_url || '（默认源）'}
                  </span>
                }
              />
            )}
          </Space>
        ) : (
          <span className="ops-sub">还没有读到服务器配置。</span>
        )}
      </section>
    </div>
  )
}
