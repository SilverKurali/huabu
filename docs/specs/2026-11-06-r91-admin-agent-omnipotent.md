# R91 · 管理 Agent 全功能化：查询工具 + 全量运营动作

日期：2026-11-06
关联：管理 Agent MVP（提案-确认-审计管线）、R90（supported_params）

## 0. 用户诉求

「后台管理页面我根本不需要去看，我只需要让 AI 干活：想看什么让它告诉我，想改什么让它改，想添加什么让它添加。」

## 1. 不变的安全骨架

提案 → 一次性确认口令 → 服务端原子执行 → 审计，这条管线原样保留。所有新动作同享：

- 聊天**永不直接写**业务配置；
- 确认前重读不变量（recheck），目标被别人动过就 409 拒绝；
- 执行与审计同一事务（审计失败整体回滚）；
- 白名单是代码常量，模型说"调 sql"结构上不可达。

## 2. 查询工具（只读，不提案、不审计）

新模块 `app/admin_queries.py`：`QUERIES` 白名单 12 个查询，`run_query` 统一执行（默认 20 行、上限 50）。

| 查询 | 用途 | 关键脱敏 |
|---|---|---|
| overview | 用户/任务/失败/待审充值/累计发放总览 | — |
| users / user | 用户列表/详情（双钱包+流水） | 无 password_hash / email |
| models / model_detail | 目录/单条详情（详情才有 uid） | 列表不带 uid |
| providers | 供应商 + Key 池计数 | **无 Key 明文** |
| tasks / ledger | 任务/流水 | — |
| recharges | 充值工单（ID 前 8 位） | — |
| audit / announcements / feedback | 审计/公告/反馈 | — |

chat 协议（`routers/admin_agent.py`）：模型输出 `{"tool":"query.xxx"}` → 服务端执行 → 数据拼回 prompt **再调一次模型**（上限 2 轮重入）→ 基于真实数据回答或出提案。前端拿 `data:{columns,rows}` 渲染表格，运营直接看原文。白名单外查询名 → 失败信息回灌给模型，不执行。

## 3. 动作工具（写，全走提案确认审计）

TOOL_ACTIONS 从 2 个扩到 10 个：

| 工具 | 说明 | 关键防线 |
|---|---|---|
| model.update | 8 字段 + **supported_params**（R90 补齐） | uid 精确；参数键白名单 |
| model.create | 上架模型（supported_params 缺省自动匹配） | 同供应商同名拒绝；停用供应商拒绝 |
| model.delete | 删除模型行 | uid 精确；recheck 查存在 |
| wallet.adjust | 加/扣付费积分 | 必填原因；扣穿拒绝；幂等 ref=提案 id；**确认前余额变了 → 409** |
| user.update | status/role | **不能改自己**；role 变更摘要高危提示 |
| recharge.approve | 审批充值 | 与人工端点同口径（ledger kind=recharge + 工单终态）；重复处理拒绝 |
| recharge.reject | 驳回充值 | 必填原因；已终态拒绝 |
| announcement.create/delete | 站内公告 CRUD | 标题 1..100 / 内容 ≤2000；前缀 ≥6 位唯一匹配 |
| settings.update_notice | 客户端横幅（原有） | ≤300 字 |

工程注记：

- `validate_supported_params` 从 `routers/admin.py` 抽到 `admin_actions`（改抛 `ProposalError`，人工端点转译 HTTPException）。
- `_apply_changes` 签名扩为 `(session, action, changes, actor, proposal_id)`：调账/审批要 operator，调账幂等键用提案 id。
- `_recheck_before` 按动作分派不变量：改值类比对字段、创建类比对"仍不存在"、审批类比对"仍 pending"。

## 4. 刻意不做的（写进 prompt 硬规则 + 代码白名单缺席）

- **Key 池读写**：密钥明文不进对话/提案/审计，仍只在后台 Key 池页人工维护；
- 改密码、邮箱 SMTP 配置（含授权码）、SQL/命令执行。

## 5. 前端（apps/admin Agent 页）

- 消息结构带 `data`：assistant 消息下方渲染查询结果表格（表头+行+note）；
- 发给后端的 history 仍只送 role/content（表格不回灌历史，第二轮 prompt 里已有）；
- 空态示例与页头提示更新为"问答 + 改动"双能力描述。

## 6. 测试

`tests/test_admin_agent_r91.py`（18 用例）：查询重入（两轮/三跳 query→detail→提案）、未知查询拒绝、密钥零泄漏（响应+prompt）、模型建删（自动匹配参数/重复拒绝/审计）、调账（账本 note/无原因拒绝/余额变化 409）、用户封禁与自改防护、充值审批（发放积分/重复审批拒绝/驳回必填原因）、公告增删、supported_params 更新与非法键拒绝。既有 61 个管理 Agent 回归全部保持绿。

## 7. 边界

- 查询是"喂给模型的摘要"，限 50 行；要全量导出仍去后台页面。
- `query.*` 结果不进对话历史（history 只存文本），刷新后表格消失——审计页可查执行过的动作，但查询本身不留痕（只读不审计是刻意的）。
- 供应商 CRUD（非 Key）与反馈管理留作下一批。
