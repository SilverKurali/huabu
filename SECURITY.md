# 安全策略（Security Policy）

## 支持版本（Supported Versions）

仅对当前最新小版本及默认主分支提供安全修复与补丁支持：

| 版本 | 是否提供安全更新 |
|---|---|
| `0.3.x` / 主分支 | ✅ 支持 |
| `< 0.3.0` | ❌ 不再维护 |

---

## 私有漏洞上报方式（Reporting a Vulnerability）

**请勿通过公开 Issue、Pull Request 或公开讨论区披露未修复的安全漏洞。**

如您在画布（`huabu`）的服务端、客户端、管理后台、CLI/MCP 插件或部署脚本中发现安全问题，请通过 **GitHub Security Advisories** 或官方安全联系邮箱私下提交报告：

- 私有上报入口：<https://github.com/SilverKurali/huabu/security/advisories/new>
- 安全联系邮箱：`silverkurali@outlook.com`

提交时建议尽量包含以下信息，便于我们快速复现与评估影响：

1. 受影响的模块、文件路径、API 端点或版本号；
2. 最小复现步骤、请求样例或概念验证（PoC）；
3. 潜在影响评估（如越权、积分/账本异常、凭据泄露、SSRF、XSS、路径穿越等）；
4. 如已有初步修复或缓解思路，欢迎一并附上。

### 响应与披露流程

- **初步确认**：我们通常在收到报告后的 **72 小时内** 予以响应并确认收悉；
- **评估与修复**：确认有效漏洞后，我们将与报告者同步修复进度与预计发布时间；
- **协调披露**：在补丁发布并给予自建站点合理升级窗口前，请对漏洞细节保持保密。

---

## 部署与开发安全红线

- **供应商 Key 永不出服务端**：客户端不持有任何供应商 API Key，不参与积分扣费与结算；管理 Agent 的对话、提案与审计日志均严格脱敏 Key 明文与 `password_hash`。
- **禁止提交敏感文件**：绝不向版本库提交 `.env`、`*.db`、`*.sqlite*`、`*.pem`、`*.key`、`token.json`、`plugin-key.json` 等真实凭据或业务数据库。
- **生产默认 fail-closed**：`JWT_SECRET` 必须为 ≥ 32 字符的强随机密钥（占位符或过短将拒绝启动）；`docker-compose.yml` 默认仅绑定 `127.0.0.1:8000`；默认关闭公开注册（`PUBLIC_REGISTRATION_ENABLED=false`）；前置反向代理须显式配置 `TRUSTED_PROXIES`。
- **桌面更新源校验**：桌面客户端增量更新源仅接受 `https://` 或本机回环 `http://` 地址，私有 GitHub Token 绝不落日志或回显到渲染层。

---

## English Summary

Please **do not** report security vulnerabilities through public GitHub issues or pull requests. Instead, submit a private report via **GitHub Security Advisories** or by email:

- GitHub Security Advisories: <https://github.com/SilverKurali/huabu/security/advisories/new>
- Security Contact Email: `silverkurali@outlook.com`

Include the affected component/version, reproduction steps, and impact assessment. We aim to acknowledge reports within 72 hours and coordinate disclosure once a fix is released. Never commit `.env` files, API keys, database files, or private tokens to the repository.
