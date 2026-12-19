# R57 · 产物评分（rating）契约

> D3（产物库 + 评分）的评分部分。对生成产物打分（1–5 星），用于标记/筛选优质产物。
> 纯工程、可验证。

---

## 0. 语义决策

1. **评分对象 = 自己的素材/产物**（`Asset`），按 `(asset_id, user_id)` 唯一，重复评分 = 更新分数。
2. **评分范围 1–5**（整数）。
3. **平均分冗余在 Asset 上**（`rating` + `rating_count`），列表直接读，不每次聚合。

---

## 1. 数据模型（`models.py` 两张）

```python
class Asset(Base):
    rating: Mapped[float] = mapped_column(Float, default=0)      # 平均分
    rating_count: Mapped[int] = mapped_column(Integer, default=0)  # 评分人数

class AssetRating(Base):
    __tablename__ = "asset_ratings"
    __table_args__ = (UniqueConstraint("asset_id", "user_id"),)
    id, asset_id(FK assets), user_id(FK users), score(int), created_at
```

迁移：`V_NEXT_COLUMNS` 加 `assets.rating/rating_count`；新表 `asset_ratings` 进 `EXPECTED_NEW_TABLES`。

---

## 2. API 契约（`routers/library.py` 新增）

### `POST /api/library/{asset_id}/rate` — 评分（登录，body `{ score: 1..5 }`）

- 素材 owner 才能评（素材是自己的）。重复评分 = 更新。
- 更新 `Asset.rating`（重算平均）+ `rating_count`。
- 响应 `{ rating, rating_count }`。

### `GET /api/library/catalog` 的 `LibraryItem` 加 `rating` + `rating_count`。

---

## 3. 客户端契约

- `api/client.ts`：`rateAsset(assetId, score)`；`LibraryItem` 加 `rating/rating_count`。
- `LibraryCard`：显示评分（星数），点击评分（1–5 选择）。

---

## 4. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/server/app/models.py` | 服务端（Asset.rating/rating_count + AssetRating） |
| `apps/server/app/migrate.py` | 服务端（V_NEXT_COLUMNS） |
| `apps/server/app/routers/library.py` | 服务端（rate 端点 + LibraryItem 字段） |
| `apps/server/app/schemas.py` | 服务端（RateIn） |
| `apps/server/tests/test_asset_rating.py` | 服务端（新建） |
| `apps/server/tests/test_migrate.py` | 服务端（列 + 表） |
| `apps/client/src/api/client.ts` | 客户端 |
| `apps/client/src/canvas/media-library/LibraryCard.tsx` | 客户端（评分显示 + 点击） |

**不碰**：`generate.py`、`canvas.py`。

---

## 5. 验收

```bash
cd apps/server && .venv/bin/python -m pytest tests/test_asset_rating.py tests/test_migrate.py -q
npm run typecheck && npm run lint && npm run test && npm run build
```

---

## 6. 边界

1. 只评自己的素材（产物），不评别人的。
2. 平均分冗余在 Asset 上，不每次聚合（列表直接读）。
3. 只做评分，不做「按评分排序/筛选」（后续）。
