# R58 · 开放平台 API Key 契约

> E3（开放平台 OpenAPI）。开发者用 API Key 调用平台能力；本卡做 Key 管理 + 一个
> 用 Key 认证的验证接口。纯工程、可验证。

---

## 0. 语义决策

1. **Key 只在创建时明文返回一次**，落库只存 SHA-256 摘要（不可逆）。
2. **Key 形如 `hb_` + 40 位随机 hex**，带 4 位前缀用于列表识别。
3. **消费接口用 `X-API-Key` 头认证**（不做 OAuth 签名）。

---

## 1. 数据模型（`models.py` 一张新表）

```python
class ApiKey(Base):
    __tablename__ = "api_keys"
    id, user_id(FK), name(str64), key_hash(str64 唯一), prefix(str4),
    created_at, last_used_at(nullable)
```

迁移：新表进 `EXPECTED_NEW_TABLES`（`api_keys`）。

---

## 2. API 契约（`routers/openapi.py`，prefix `/api/openapi`）

### `POST /api/openapi/keys` — 创建 Key（登录）

body `{ name }`。返回 `{ id, name, prefix, key, created_at }`（`key` 只此一次）。

### `GET /api/openapi/keys` — 列表（登录）

返回 `{ id, name, prefix, created_at, last_used_at }`（**不含明文/摘要**）。

### `DELETE /api/openapi/keys/{key_id}` — 删除（登录，owner）

204。

### `GET /api/openapi/me` — 用 Key 认证（`X-API-Key` 头）

返回 `{ user_id, account }`，并刷新 `last_used_at`。

---

## 3. 客户端契约

- `api/client.ts`：`createApiKey/listApiKeys/deleteApiKey`。
- 设置页（或账户区）加「API Key」管理：列表 + 创建（弹出明文一次）+ 删除。

---

## 4. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/server/app/models.py` | 服务端（ApiKey） |
| `apps/server/app/routers/openapi.py` | 服务端（新建） |
| `apps/server/app/schemas.py` | 服务端（ApiKey* schema） |
| `apps/server/app/main.py` | 服务端（include） |
| `apps/server/tests/test_openapi_keys.py` | 服务端（新建） |
| `apps/server/tests/test_migrate.py` | 服务端（EXPECTED_NEW_TABLES） |
| `apps/client/src/api/client.ts` | 客户端 |
| `apps/client/src/...` 设置区 | 客户端（API Key 管理） |

**不碰**：`generate.py`、`canvas.py`。

---

## 5. 验收

```bash
cd apps/server && .venv/bin/python -m pytest tests/test_openapi_keys.py tests/test_migrate.py -q
npm run typecheck && npm run lint && npm run test && npm run build
```

---

## 6. 边界

1. Key 明文只创建时返回一次，列表/详情永不返回。
2. 只做 Key 管理 + 一个 `/me` 验证接口，不接真实生成 API（后续）。
3. 不做 OAuth / 签名 / 权限 scope（后续）。
