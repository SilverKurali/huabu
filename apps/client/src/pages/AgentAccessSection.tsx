import { useCallback, useEffect, useRef, useState } from 'react'

import {
  getServerBase,
  issuePluginKey,
  listPluginKeys,
  revokePluginKey,
  rotatePluginKey,
  type PluginKeyMeta,
} from '@/api/client'
import { FormDialog } from '@/components/FormDialog'
import { currentIdentity, sessionKey } from '@/store/identity'

import './AgentAccessSection.css'

/**
 * key 明文在段落里的占位。
 *
 * 只在这一种情况下出现在命令里：内存里没有明文（刷新过、或者这把 key 是别处建的）。
 * 不能伪造一个"看起来能用"的 key —— 用户复制走会一直 401，所以占位写得一眼就知道要换。
 */
export const PLUGIN_KEY_PLACEHOLDER = 'hb_xxxxxxxxxxxxxxxx'

/** 三种壳的命令语法不同：POSIX 的 `VAR=值 cmd` 在 PowerShell / CMD 里根本跑不起来。 */
export type ShellKind = 'bash' | 'powershell' | 'cmd'

/** 下载后的默认落点（浏览器默认下载目录）；用户改过就得自己换路径，界面会提示 */
export const DEFAULT_PLUGIN_PATH = '~/Downloads/huabu-plugin.mjs'

/** 各平台的默认落点写法：Windows 没有 `~`，PowerShell 用 $env:，CMD 用 %…% */
export function defaultPluginPath(shell: ShellKind): string {
  if (shell === 'bash') return DEFAULT_PLUGIN_PATH
  if (shell === 'powershell') return '$env:USERPROFILE\\Downloads\\huabu-plugin.mjs'
  return '%USERPROFILE%\\Downloads\\huabu-plugin.mjs'
}

/** 按 UA 猜一个默认壳：Windows 给 PowerShell（Win10 起默认就有），其余给 bash */
export function detectShell(userAgent: string): ShellKind {
  return /Windows/i.test(userAgent) ? 'powershell' : 'bash'
}

/** 插件下载地址：唯一来源是服务端，桌面端不再随安装包带一份 */
export function pluginDownloadUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/download/huabu-plugin.mjs`
}

/** 掩码后缀：只在 prefix 后面补点，不参与任何请求 */
const MASK_DOTS = '••••••••'

/**
 * 明文 key 的唯一存放处：这个 JS 上下文的内存。
 *
 * 刻意不放 localStorage / sessionStorage / IndexedDB / 磁盘，也不进 zustand 持久化：
 * 刷新或关掉窗口就没了，重进只剩 prefix 掩码。模块级变量因此也是"全局单例"，
 * 同一次会话里从别的页签切回来还能看到自己刚生成的明文。
 */
let sessionPlaintext: string | null = null
/** 明文属于哪个登录身份（服务地址 + 用户 id）。见 readPluginKeyPlaintext 的注释。 */
let sessionPlaintextOwner: string | null = null

/** 当前登录身份的隔离键；拿不到（未登录/存储被禁）时返回 null */
function ownerKey(): string | null {
  const identity = currentIdentity()
  return identity ? sessionKey(identity) : null
}

/** 写入 / 清空内存里的明文 key（revoke、登出、切账号都必须清空） */
export function holdPluginKeyPlaintext(key: string | null): void {
  sessionPlaintext = key
  sessionPlaintextOwner = key ? ownerKey() : null
}

/**
 * 读当前会话里是否还留着明文。
 *
 * **必须核对属主**：同一台机器上换账号登录是常见操作，而这个变量是模块级单例——
 * 不核对的话，A 生成 key 后登出、B 登录进来，B 在「Agent 接入」里点「显示」就能看到
 * A 的明文凭据（界面上那把 key 确实属于上一个登录身份）。所以属主不一致就直接丢弃。
 */
export function readPluginKeyPlaintext(): string | null {
  if (sessionPlaintext === null) return null
  if (ownerKey() !== sessionPlaintextOwner) {
    sessionPlaintext = null
    sessionPlaintextOwner = null
    return null
  }
  return sessionPlaintext
}

/** hb_abcd → hb_abcd•••••••• */
export function maskPluginKey(prefix: string): string {
  const clean = (prefix ?? '').replace(/[•*.\s]+$/u, '')
  return clean ? `${clean}${MASK_DOTS}` : MASK_DOTS
}

/**
 * 可复制命令的两种形态。key 用环境变量传，不用 --key：
 * 明文出现在 ps / shell 历史里等于泄露，环境变量至少不会进进程列表。
 */
export function buildAgentCommands(
  key: string,
  baseUrl: string,
  pluginPath: string = DEFAULT_PLUGIN_PATH,
  shell: ShellKind = 'bash',
): { cli: string; mcp: string } {
  // 用 `node <文件>` 而不是裸 `huabu-plugin`：插件不再随桌面安装包走，用户手上就是
  // 一个下载下来的 .mjs 文件，PATH 里没有这个命令。写清楚路径比让人猜"command not found"强。
  const safePath = shell === 'bash' && !pluginPath.includes(' ')
    ? pluginPath
    : `"${pluginPath}"`;
  const argv = `node ${safePath} canvas list`
  const cli =
    shell === 'bash'
      ? `HUABU_KEY=${key} HUABU_BASE_URL=${baseUrl} ${argv}`
      : shell === 'powershell'
        ? `$env:HUABU_KEY="${key}"; $env:HUABU_BASE_URL="${baseUrl}"; ${argv}`
        : `set "HUABU_KEY=${key}" && set "HUABU_BASE_URL=${baseUrl}" && ${argv}`;
  const mcp = JSON.stringify(
    {
      mcpServers: {
        huabu: {
          // MCP 客户端的工作目录不一定是家目录，command 要绝对路径；这里给的是示意，
          // 界面上的说明会点明"换成你机器上的真实绝对路径"。
          command: 'node',
          args: [pluginPath, 'mcp'],
          env: { HUABU_KEY: key, HUABU_BASE_URL: baseUrl },
        },
      },
    },
    null,
    2,
  )
  return { cli, mcp }
}

type LoadState = 'loading' | 'ready' | 'update-required' | 'offline'

type ConfirmKind = 'rotate' | 'revoke'

/**
 * 把失败翻译成运营口径：不出现接口路径、不出现堆栈。
 * 服务端还没上接口（404 / 405 / 501）单独一档，其余都算连不上。
 */
function degradeOf(cause: unknown): LoadState {
  const status = (cause as { status?: unknown } | null)?.status
  if (typeof status === 'number' && (status === 404 || status === 405 || status === 501)) {
    return 'update-required'
  }
  return 'offline'
}

function messageOf(cause: unknown, fallback: string): string {
  return cause instanceof Error && cause.message ? cause.message : fallback
}

/** 2026-11-30T10:20:00Z → 2026-11-30 18:20（本地时区）；解析不了就不显示 */
function formatKeyTime(iso?: string | null): string {
  if (!iso) return ''
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return ''
  const at = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(
    at.getMinutes(),
  )}`
}

export function AgentAccessSection() {
  const [state, setState] = useState<LoadState>('loading')
  const [keys, setKeys] = useState<PluginKeyMeta[]>([])
  const [plaintext, setPlaintext] = useState<string | null>(() => readPluginKeyPlaintext())
  const [revealed, setRevealed] = useState(false)
  const [issuing, setIssuing] = useState(false)
  const [tip, setTip] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)
  const [confirm, setConfirm] = useState<ConfirmKind | null>(null)
  const [copied, setCopied] = useState<'cli' | 'mcp' | null>(null)
  // 默认壳按 UA 猜，但必须能手动切：网页版用户常常是"在 A 机器上看、粘到 B 机器上用"。
  const [shell, setShell] = useState<ShellKind>(() =>
    detectShell(typeof navigator === 'undefined' ? '' : navigator.userAgent),
  )
  const copyTimer = useRef<number | null>(null)
  const alive = useRef(true)

  const load = useCallback(async () => {
    setState('loading')
    setTip(null)
    try {
      const items = await listPluginKeys()
      if (!alive.current) return
      setKeys(Array.isArray(items) ? items : [])
      setState('ready')
    } catch (cause) {
      if (!alive.current) return
      setKeys([])
      setState(degradeOf(cause))
    }
  }, [])

  useEffect(() => {
    alive.current = true
    void load()
    return () => {
      alive.current = false
    }
  }, [load])

  useEffect(
    () => () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
    },
    [],
  )

  const copy = useCallback(async (id: 'cli' | 'mcp', text: string) => {
    let ok = false
    try {
      await navigator.clipboard.writeText(text)
      ok = true
    } catch {
      // Electron 里剪贴板权限被拒、或非安全上下文时会走到这里：退回选中复制
      try {
        const area = document.createElement('textarea')
        area.value = text
        area.setAttribute('readonly', '')
        area.style.position = 'fixed'
        area.style.opacity = '0'
        document.body.appendChild(area)
        area.select()
        ok = document.execCommand('copy')
        document.body.removeChild(area)
      } catch {
        ok = false
      }
    }
    if (!ok) {
      setTip({ kind: 'err', text: '复制失败，请手动选中后复制' })
      return
    }
    setCopied(id)
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
    copyTimer.current = window.setTimeout(() => {
      copyTimer.current = null
      setCopied(null)
    }, 2000)
  }, [])

  const handleIssue = useCallback(async () => {
    if (issuing) return
    setIssuing(true)
    setTip(null)
    try {
      const result = await issuePluginKey()
      if (!alive.current) return
      if (result.meta) setKeys([result.meta])
      if (result.key) {
        holdPluginKeyPlaintext(result.key)
        setPlaintext(result.key)
        setRevealed(true)
        setTip({
          kind: 'ok',
          text: result.created
            ? 'key 已生成。明文只显示这一次，现在就把它粘到 AI 助手里。'
            : '这个账号已经有一把 key，这里只显示它当前的明文，请尽快保存。',
        })
      } else if (result.meta) {
        // 幂等命中：服务端说已有 key 但不回明文，掩码行照常显示
        setTip({
          kind: 'ok',
          text: '这个账号已经有一把 key，服务端不再回显明文。需要换新的请点「重新生成」。',
        })
      } else {
        setTip({
          kind: 'ok',
          text: '服务端说这个账号已有 key，但没有给出它的信息。请刷新页面重试；还是这样就联系管理员。',
        })
        void load()
      }
    } catch (cause) {
      if (!alive.current) return
      setTip({ kind: 'err', text: messageOf(cause, '生成失败，请稍后再试') })
      if (degradeOf(cause) === 'update-required') setState('update-required')
    } finally {
      if (alive.current) setIssuing(false)
    }
  }, [issuing, load])

  const handleRotate = useCallback(async () => {
    const result = await rotatePluginKey()
    if (!result.key) throw new Error('服务端没有返回新的 key，请稍后再试')
    holdPluginKeyPlaintext(result.key)
    setPlaintext(result.key)
    setRevealed(true)
    if (result.meta) setKeys([result.meta])
    setTip({ kind: 'ok', text: '已生成新 key，旧 key 立即失效。请把新 key 换到 AI 助手里。' })
    setConfirm(null)
  }, [])

  const handleRevoke = useCallback(async () => {
    const target = keys[0]
    if (!target?.id) throw new Error('这把 key 缺少编号，暂时无法吊销，请联系管理员处理')
    await revokePluginKey(target.id)
    holdPluginKeyPlaintext(null)
    setPlaintext(null)
    setRevealed(false)
    setKeys([])
    setTip({ kind: 'ok', text: 'key 已吊销，旧 key 立即失效；需要时再生成一把新的。' })
    setConfirm(null)
  }, [keys])

  const current = keys[0] ?? null
  const hasKey = current !== null || plaintext !== null
  // 服务端没回元信息（只回了明文）时，用明文前 10 位兜一个掩码，别让用户只看到一串点
  const maskPrefix = current?.prefix ?? (plaintext ? plaintext.slice(0, 10) : '')
  const pluginPath = defaultPluginPath(shell)
  const commands = buildAgentCommands(
    plaintext ?? PLUGIN_KEY_PLACEHOLDER,
    getServerBase(),
    pluginPath,
    shell,
  )
  const createdAt = formatKeyTime(current?.created_at)
  const lastUsedAt = formatKeyTime(current?.last_used_at)

  return (
    <>
      <p className="aa-intro">把这个粘贴到你的 AI 助手里，它就能帮你操作画布。</p>

      {state === 'loading' && <div className="pv-hint">正在读取接入信息…</div>}

      {(state === 'update-required' || state === 'offline') && (
        <div className="aa-notice" role="status">
          <div className="aa-notice-title">
            {state === 'update-required' ? '接入功能需要更新服务端' : '暂时连不上服务端'}
          </div>
          <div className="pv-hint">
            {state === 'update-required'
              ? '当前服务端还没有开通 Agent 接入。请把客户端与服务端升级到同一版本，或联系管理员开通。'
              : '请检查网络与服务器地址后重试；如果其它功能都正常，也可能接入服务正在升级。'}
          </div>
          <div className="pv-field-row">
            <button type="button" className="pv-btn" onClick={() => void load()}>
              重试
            </button>
          </div>
        </div>
      )}

      {state === 'ready' && (
        <div className="aa-step" data-testid="aa-step-download">
          <div className="aa-step-title">1 · 下载插件（一次性，公开可下）</div>
          <div className="pv-field-row">
            <a
              className="pv-btn"
              href={pluginDownloadUrl(getServerBase())}
              download
              data-testid="aa-download"
            >
              下载 huabu-plugin.mjs
            </a>
          </div>
          <div className="pv-hint">
            插件只有服务端这一份，不随桌面安装包发 —— 这样不会出现"打包一份、下载一份"的版本漂移。
            下载后下面命令里的 <code>{pluginPath}</code> 如果和你的实际落点不一致，换成真实路径即可；
            MCP 配置里必须写**绝对路径**。
          </div>
          <div className="pv-hint" data-testid="aa-base-url">
            当前服务地址：<code>{getServerBase()}</code>
          </div>
        </div>
      )}

      {state === 'ready' && !hasKey && (
        <>
          <div className="pv-field-row">
            <button
              type="button"
              className="pv-btn pv-btn--cta"
              onClick={() => void handleIssue()}
              disabled={issuing}
              data-testid="aa-generate"
            >
              {issuing ? '生成中…' : '生成我的 key'}
            </button>
          </div>
          <div className="pv-hint">
            生成后立刻显示明文和可复制的命令；明文只显示这一次，关掉页面就只剩掩码。
          </div>
        </>
      )}

      {state === 'ready' && hasKey && (
        <>
          <div className="aa-key">
            <div className="aa-key-head">
              <span className="pv-label">我的 key</span>
              {plaintext ? (
                <span className="aa-key-tag">本次会话明文可用</span>
              ) : (
                <span className="aa-key-tag">仅掩码</span>
              )}
              {createdAt && <span className="pv-hint">创建于 {createdAt}</span>}
              {lastUsedAt && <span className="pv-hint">上次使用 {lastUsedAt}</span>}
            </div>
            <div className="aa-key-row">
              <code className="aa-key-value" data-testid="aa-key-value">
                {revealed && plaintext ? plaintext : maskPluginKey(maskPrefix)}
              </code>
              <div className="pv-field-row">
                <button
                  type="button"
                  className="pv-btn"
                  onClick={() => setRevealed((value) => !value)}
                  disabled={!plaintext}
                  data-testid="aa-toggle"
                >
                  {revealed && plaintext ? '隐藏' : '显示'}
                </button>
                <button
                  type="button"
                  className="pv-btn"
                  onClick={() => setConfirm('rotate')}
                  data-testid="aa-rotate"
                >
                  重新生成
                </button>
                <button
                  type="button"
                  className="pv-btn pv-btn--danger"
                  onClick={() => setConfirm('revoke')}
                  disabled={!current?.id}
                  data-testid="aa-revoke"
                >
                  吊销
                </button>
              </div>
            </div>
            <div className="pv-hint">
              {plaintext
                ? '明文只存在这个窗口的内存里，刷新、关窗或退出登录后不再显示，现在复制走保管好。'
                : '明文只在生成时显示一次，服务端只留哈希：这里只能看到前缀。换新的请点「重新生成」。'}
            </div>
          </div>

          <div className="aa-shells" role="group" aria-label="选择你的终端">
            {(
              [
                ['bash', 'macOS / Linux'],
                ['powershell', 'Windows PowerShell'],
                ['cmd', 'Windows CMD'],
              ] as const
            ).map(([kind, label]) => (
              <button
                key={kind}
                type="button"
                className={kind === shell ? 'pv-btn pv-btn--on' : 'pv-btn'}
                aria-pressed={kind === shell}
                onClick={() => setShell(kind)}
                data-testid={`aa-shell-${kind}`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="aa-block">
            <div className="aa-block-head">
              <span className="pv-label">方式一 · 命令行一行</span>
              <button
                type="button"
                className="pv-btn"
                onClick={() => void copy('cli', commands.cli)}
                data-testid="aa-copy-cli"
              >
                {copied === 'cli' ? '已复制' : '复制'}
              </button>
            </div>
            <pre className="aa-code" data-testid="aa-cli">
              {commands.cli}
            </pre>
          </div>

          <div className="aa-block">
            <div className="aa-block-head">
              <span className="pv-label">方式二 · MCP 配置</span>
              <button
                type="button"
                className="pv-btn"
                onClick={() => void copy('mcp', commands.mcp)}
                data-testid="aa-copy-mcp"
              >
                {copied === 'mcp' ? '已复制' : '复制'}
              </button>
            </div>
            <pre className="aa-code" data-testid="aa-mcp">
              {commands.mcp}
            </pre>
          </div>

          <div className="pv-hint">
            方式一适合终端和 Codex 这类能跑命令的助手；方式二是 Claude Desktop、Cursor、Cherry Studio
            通用的 mcpServers 片段，合并进已有配置里即可。
          </div>
        </>
      )}

      {tip && (
        <div
          className={tip.kind === 'ok' ? 'pv-tip pv-tip--ok' : 'pv-tip pv-tip--err'}
          role={tip.kind === 'err' ? 'alert' : 'status'}
        >
          {tip.text}
        </div>
      )}

      {confirm === 'rotate' && (
        <FormDialog
          mode="confirm"
          title="重新生成 key？"
          description="旧 key 会立即失效：已经粘到 Claude Desktop、Cursor、Cherry Studio、Codex 里的配置，要全部换成新的，否则那边的调用会一律失败。"
          confirmLabel="重新生成"
          busyLabel="生成中…"
          errorFallback="重新生成失败，请稍后再试"
          onClose={() => setConfirm(null)}
          onSubmit={handleRotate}
        />
      )}

      {confirm === 'revoke' && (
        <FormDialog
          mode="confirm"
          title="吊销 key"
          description="这把 key 会立即失效：所有用它的 AI 助手都连不上画布，直到你生成新的 key。这一步不能撤销。"
          confirmLabel="吊销"
          busyLabel="吊销中…"
          errorFallback="吊销失败，请稍后再试"
          onClose={() => setConfirm(null)}
          onSubmit={handleRevoke}
        />
      )}
    </>
  )
}
