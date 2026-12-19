# R45 · 素材库标签（tags + 筛选）契约

> 对标 LibTV `/api/library/media-asset/tags`。给素材打标签、按标签筛选，是素材管理的基础增强。
> 纯工程、可验证。

---

## 0. 语义决策

1. **标签存 JSON 数组**：`Asset.tags_json`（Text，默认 `"[]"`），复用 `member_ids_json` 的
   模式，不建关联表。
2. **约束**：单标签 ≤32 字（trim 后）、最多 10 个、去重、按加入顺序保持。
3. **标签是 owner 私有的**：只列当前用户自己素材上的标签（素材本身只列 owner）。
4. **筛选**：catalog 加 `tag` 参数，字面子串匹配（素材 tags 里任一标签包含该子串）。

---

## 1. 数据模型（`models.py` 加一列）

```python
class Asset(...):
    ...
    tags_json: Mapped[str] = mapped_column(Text, default="[]")
```

迁移：`V_NEXT_COLUMNS` 加 `"assets": frozenset({"tags_json"})`；
`test_migrate.py` 的 `EXPECTED_NEW_COLUMNS` 同步补 `assets.tags_json`。

---

## 2. API 契约（`routers/library.py` 新增）

### `PUT /api/library/{asset_id}/tags` — 设置素材标签

- owner/admin（复用现有归属校验）。body `{ tags: list[str] }`。
- trim → 去重（保持顺序）→ 截断到 10 个 → 每标签 ≤32 字（超出 422）。
- 存 `tags_json`。响应 `{ tags: list[str] }`（规范化后的）。

### `GET /api/library/tags` — 我的标签云

- 列当前用户所有素材的标签，按出现次数降序（同次数按字典序）。响应 `list[str]`。

### `GET /api/library/catalog` 加 `tag` 参数

- `tag` 非空时，只列 `tags_json` 里**任一标签包含该子串**的素材（字面子串，转义 `%`/`_`）。
- 与 `kind`/`q`/分页正交。

---

## 3. 客户端契约

- `api/client.ts`：`updateAssetTags(assetId, tags)`、`listAssetTags()`；`fetchLibraryCatalog`
  加 `tag` 参数。
- `media-library/MediaLibraryDialog.tsx`：顶部加「标签筛选」下拉（从 `listAssetTags` 拉）；
  卡片（`LibraryCard.tsx`）加标签显示 + 编辑（点标签打开小输入框）。
- `media-library/LibraryCard.tsx`：标签 chips + 编辑入口。

---

## 4. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/server/app/models.py` | 服务端（Asset.tags_json） |
| `apps/server/app/migrate.py` | 服务端（V_NEXT_COLUMNS） |
| `apps/server/app/routers/library.py` | 服务端（3 端点 + catalog tag） |
| `apps/server/app/schemas.py` | 服务端（TagsIn/TagsOut） |
| `apps/server/tests/test_library_tags.py` | 服务端（新建） |
| `apps/server/tests/test_migrate.py` | 服务端（EXPECTED_NEW_COLUMNS） |
| `apps/client/src/api/client.ts` | 客户端 |
| `apps/client/src/canvas/media-library/MediaLibraryDialog.tsx` | 客户端（筛选） |
| `apps/client/src/canvas/media-library/LibraryCard.tsx` | 客户端（标签显示/编辑） |

**不碰**：`generate.py`、`canvas.py`、上传链路（upload 不加标签，标签后置设置）。

---

## 5. 验收

```bash
cd apps/server && .venv/bin/python -m pytest tests/test_library_tags.py tests/test_migrate.py -q
npm run typecheck && npm run lint && npm run test && npm run build
```

---

## 6. 边界

1. 标签只做字面筛选（不做 AND/OR 组合、不做多选）。
2. 标签后置设置（上传时不填），不做自动打标（依赖模型）。
3. 不限制全局标签数量；`GET /tags` 只返回当前用户已用标签。
