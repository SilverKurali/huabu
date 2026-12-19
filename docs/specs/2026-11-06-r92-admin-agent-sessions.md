# R92 · 管理 Agent 会话系统：上下文持久化 / 历史对话 / 清除对话

日期：2026-11-06
关联：R91（管理 Agent 全功能化）

## 0. 用户诉求

「应该加一个上下文系统，还有清除对话系统，还有历史对话系统——它应该更像一个 Agent。」此前"上下文"只是前端内存里最近 6 条：刷新即丢、不能回看、不能多线并行。

## 1. 数据模型（迁移自动建表）

`app/admin_control_models.py` 新增两表（EXPECTED_NEW_TABLES 同步）：

- `admin_agent_sessions`：id / actor_id / title（首条消息前 60 字）/ created_at / updated_at；(actor_id, updated_at) 索引。
- `admin_agent_messages`：id / session_id / role(user|assistant) / content / data_json（查询表格回看不丢）/ created_at；(session_id, created_at) 索引。

提案与审计不挂在会话上（独立留痕），删会话不影响审计。

## 2. 服务端

- `POST /chat` 加 `session_id`（空=新会话）。**history 以库里消息为准**（尾部 MAX_HISTORY=6 条），前端传回的 history 仅在会话无消息时兜底——前端上下文不可信。
- 每轮成功对话落 user+assistant 两条消息（查询表格进 data_json），touch updated_at。
- **上游 502 回滚空会话**：新建会话在上游失败时删除（实测抓到"列表里留一个永远没有回复的空会话"）。
- 新端点：`GET /sessions`（本人最近 100 个，概要）、`GET /sessions/{id}/messages`（全量含表格）、`DELETE /sessions/{id}`（连同消息）。属主隔离：不存在/别人的一律 404，不泄漏存在性。

## 3. admin 前端

- 左侧「历史对话」栏：新对话按钮 + 会话列表（当前高亮）+ 单会话删除。
- 切换会话拉全量消息渲染（查询表格照常显示）；提案卡片不回放（口令一次性，刷新即失效，历史里只有文本与表格）。
- 发送带 `session_id`，响应回填并刷新侧栏。

## 4. 测试

`tests/test_admin_agent_sessions.py`（5 用例）：建会话落消息/标题、**伪造 history 不进 prompt（库里为准）**、消息回读含表格、删除清消息、管理员间隔离。既有 68 个 Agent 用例保持绿（chat 向后兼容：不传 session_id 行为不变）。

## 5. 边界

- 会话消息只存文本与查询表格；提案详情/执行结果看「Agent 操作记录」页（审计）。
- 标题取首条消息前 60 字，暂不做改名。
- 会话上限列表 100 条，更早的仍在库里（可按需分页）。
