# R36 · 社区角色库（分享 + 定价兑换 + 积分分配）契约

> 把「第 3 项 全局角色库」升级为**社区化角色市场**：画布角色卡可分享到社区，
> 可设付费（免费/免费积分/付费积分），他人用积分兑换，收入按比例归分享者或捐给服务器。
> 范围经用户确认：**只做「角色」**（角色卡四件套 = 名字 + 设定 + 参考图 + 音色）。
> 本契约是实现的唯一事实源。

---

## 0. 语义决策（改动前必读）

1. **快照式**：发布时把角色卡四字段快照存进 `CharacterAsset`，兑换从快照返回。
   源角色卡节点后续改动/删除不影响已发布资产。**分享 = 创建新资产**（无更新语义，
   改了就删除重新分享）。
2. **素材复制**：`GET /api/assets/{id}` 强校验 `owner_id`，兑换者读不到分享者的图。
   所以兑换时把参考图素材**复制**成兑换者自己的 Asset（新建行 + 复制文件），
   返回新 asset_id。参考图是图片（LibraryPicker kind=image），复制成本可控。
3. **积分分配**（按 `donation_percent` 0–100 拆分，整数向下取整）：
   - 付费积分：扣兑换者 `consume`（不可透支）→ 分享者得 `adjust(+share)` 进 `users.credits`；
   - 免费积分：扣兑换者 `charge_free` → 分享者得 `credit_free(+share)` 进**当日免费桶**（午夜失效）；
   - 免费（price=0）：不扣分，`share=0`。
   - `share = price * (100 - donation_percent) // 100`，`donation = price - share`（销毁，不发任何人）。
4. **限时 / 限量**（仅对定价商品有意义，免费商品也可设）：
   - `expires_at` 非空且已过 → 拒绝兑换（详情仍可见，标「已过期」）；
   - `total_quantity` 非空且 `remaining <= 0` → 拒绝兑换（标「已售罄」）。
5. **免费积分价上限**：`currency="free"` 时 `1 <= price <= daily_grant()`（`settings.free_daily_grant`，
   默认 40，不硬编码）。站点调高每日额度后，上限自动跟着涨。
6. **分享者不能兑换自己的资产**（否则自己扣自己分再进自己钱包，无意义）。
7. **市场要求登录**（与技能库/案例库/模板市场一致）。

---

## 1. 数据模型（`apps/server/app/models.py` 新增两表）

```python
class CharacterAsset(Base):
    __tablename__ = "character_assets"

    id: uuid.UUID 主键 default uuid4
    owner_id: uuid.UUID  FK users.id  index        # 分享者
    name: str(64)                                   # 角色名
    description: str(200) default ""                # 简介
    setting: Text default ""                        # 设定正文（原 prompt）
    ref_asset_ids_json: Text default "[]"           # 参考图 asset id 列表（JSON）
    voice: str(64) default ""                       # 音色（可空）
    price: int default 0                            # 0=免费；否则积分价
    currency: str(8) default "paid"                 # "free" | "paid"（price>0 时有效）
    expires_at: datetime | None                     # 限时（可选）
    total_quantity: int | None                      # 限量（可选，None=不限）
    remaining: int | None                           # 剩余（限量时递减）
    donation_percent: int default 0                 # 给服务器百分比 0–100
    copy_count: int default 0                       # 兑换次数
    published_at: datetime default _utcnow
    created_at: datetime default _utcnow
    deleted_at: datetime | None                     # 软删（取消分享）

class CharacterRedemption(Base):
    __tablename__ = "character_redemptions"

    id: uuid.UUID 主键 default uuid4
    asset_id: uuid.UUID  FK character_assets.id  index
    buyer_id: uuid.UUID  FK users.id  index
    currency: str(8)        # "free" | "paid" | "none"
    price: int              # 实付（免费=0）
    owner_share: int        # 分享者实得
    donation: int           # 服务器实得（销毁）
    created_at: datetime default _utcnow
```

迁移：新表由 `ensure_schema`（空库）与 `migrate`（旧库）自动处理；`test_migrate.py` 的
`EXPECTED_NEW_TABLES` 需补 `character_assets` / `character_redemptions`。

---

## 2. 积分原语（`wallet.py` 新增一个函数）

```python
def credit_free(session, user_id, amount, ref_type, ref_id) -> Ledger:
    """免费积分收入：+amount 进**当日免费桶**（午夜失效），幂等。
    与 charge_free 对称：只加不减，ref 唯一防重复入账。"""
```

付费积分给分享者复用现有 `ledger.adjust(session, owner, +share, ref_type, ref_id)`（正数直接加）。

---

## 3. API 契约（`routers/characters.py`，prefix `/api/community/characters`）

全部端点 `get_current_user`。错误沿用既有约定（`{code, message}` 中文，404/403/400/422）。

### 3.1 `POST /api/community/characters` — 分享角色

body（`CharacterShareIn`）：
```jsonc
{ "name": "小满", "description": "…", "setting": "外貌/性格…",
  "ref_asset_ids": ["uuid"], "voice": "冰糖",
  "price": 0, "currency": "paid",          // price=0 → 免费
  "expires_at": "ISO|null", "total_quantity": null,
  "donation_percent": 0 }
```
校验：
- `name.strip()` 空 → 400 `invalid_name`；
- `currency` 只允许 `"free" | "paid"`；`price > 0` 时：`currency="free"` 要求 `price <= daily_grant()`，否则 400 `price_too_high`；
- `donation_percent` 0–100，越界 400 `invalid_donation`；
- `total_quantity` 非空要求 ≥1，否则 400；`remaining` 初始 = `total_quantity`；
- `expires_at` 已过 → 400 `already_expired`；
- `ref_asset_ids` 中的素材必须归当前用户所有（`owner_id == user.id`），否则 400 `foreign_asset`（防拿别人素材冒充自己的参考图）。
响应 `CharacterAssetOut`。

### 3.2 `GET /api/community/characters` — 市场列表

query：`q`（≤60，匹配 name/description）、`page`（≥1）、`page_size`（1..48）。
排序 `copy_count desc, published_at desc, id asc`。只返回未软删。
响应 `CharacterAssetPage`：`{ items: [CharacterAssetSummary], total, page, page_size }`。
`CharacterAssetSummary` 含 `status`（`available | sold_out | expired`，服务端算，前端直接展示）。

### 3.3 `GET /api/community/characters/{id}` — 详情

响应 `CharacterAssetDetail`（summary 字段 + `owner_id` + `setting` + `ref_asset_ids` + `voice`
+ `remaining` + `donation_percent` + `owned`）。

### 3.4 `POST /api/community/characters/{id}/redeem` — 兑换

- 不存在/软删 → 404；`owned`（分享者自己）→ 400 `cannot_redeem_own`；
- 限时/限量检查 → 400 `expired` / `sold_out`；
- 扣分：`currency="paid"` → `consume(buyer, price)`（不足 400 `insufficient_credits`）；
  `currency="free"` → `charge_free(buyer, price)`（不足/窗口未开 → 400 `insufficient_free_credits`）；
  `price=0` → 不扣；
- 按 §0.3 拆 `owner_share` / `donation`；`owner_share > 0` 时入账分享者（付费→`adjust`，免费→`credit_free`）；
- 素材复制：每个 `ref_asset_id` 读原文件 → `save_asset` 写新 key → 新建 `Asset(owner_id=buyer)` → 收集新 asset_id；
- 写 `CharacterRedemption` 记录；`copy_count += 1`；限量时 `remaining -= 1`。
响应 `CharacterRedeemOut`：`{ name, setting, ref_asset_ids: [新id], voice, redemption_id }`。

### 3.5 `DELETE /api/community/characters/{id}` — 取消分享（软删）

不存在/软删 → 404；非 owner 且非 admin → 403。写 `deleted_at`，兑换记录与快照不动。

---

## 4. 客户端契约

### 4.1 `api/client.ts`

DTO：`CharacterAssetSummary` / `CharacterAssetDetail` / `CharacterAssetPage` / `CharacterRedeemOut`
/ `CharacterShareBody`。
函数：`shareCharacter(body)`、`fetchCharacterCatalog(q,page,pageSize)`、`fetchCharacterDetail(id)`、
`redeemCharacter(id)`、`unshareCharacter(id)`。

### 4.2 `store/canvas.ts` 或 `store` 复用

兑换后「应用到画布」：新建一个 `character` 节点（复用 `applyOperations` 的 `add_node`，
kind=`character`，title=name，prompt=setting，refAssetIds=新 id，voice）。**不新增 store 方法**，
组件里调 `useCanvasStore.getState().applyOperations([{op:'add_node', kind:'character', ...}])`
或等价既有入口。

### 4.3 新组件

- `canvas/character/CharacterShareDialog.tsx` + `.css`：分享对话框（角色名/描述/定价币种/价格/
  限时/限量/贡献比例下拉）。从 `CharacterPanel` 的「分享到社区」按钮打开。
- `project/CharacterMarketView.tsx` + `.css`：社区角色市场页（搜索 + 卡片网格 + 详情弹窗 +
  「兑换到画布」按钮；卡片标 status：可兑换/已售罄/已过期）。
- `CharacterPanel.tsx`：角色卡加「分享到社区」按钮。

### 4.4 导航

`view` 联合类型加 `'characters'`；`goCharacters()` / `backToProjects()`；
`App.tsx` 加分支；`ProjectsView.tsx` 侧栏加「角色社区」入口。

### 4.5 交互细节

- 兑换成功：`applyOperations` 在当前画布新建角色卡节点（若不在画布视图，提示后回画布）。
- 兑换中/分享中按钮禁用防双击；失败提示中文原因。
- 贡献比例 UI 用下拉（0/10/20/30/50/100），默认 0（全额归分享者）。

---

## 5. 文件所有权

| 文件 | 归属 | 说明 |
|---|---|---|
| `apps/server/app/models.py` | 服务端 | 追加两表 |
| `apps/server/app/wallet.py` | 服务端 | 追加 `credit_free` |
| `apps/server/app/schemas.py` | 服务端 | 追加 Character* schema |
| `apps/server/app/routers/characters.py` | 服务端 | 新建 |
| `apps/server/app/main.py` | 服务端 | import + include |
| `apps/server/tests/test_characters.py` | 服务端 | 新建 |
| `apps/server/tests/test_migrate.py` | 服务端 | `EXPECTED_NEW_TABLES` 补两表 |
| `apps/client/src/api/client.ts` | 客户端 | 追加 DTO + 函数 |
| `apps/client/src/canvas/character/CharacterPanel.tsx` | 客户端 | 加分享按钮 |
| `apps/client/src/canvas/character/CharacterShareDialog.tsx` + `.css` | 客户端 | 新建 |
| `apps/client/src/project/CharacterMarketView.tsx` + `.css` | 客户端 | 新建 |
| `apps/client/src/project/store.ts` | 客户端 | view + goCharacters |
| `apps/client/src/App.tsx` | 客户端 | 分支 |
| `apps/client/src/project/ProjectsView.tsx` | 客户端 | 侧栏入口 |

**不得改动**：`generate.py`、`library.py`、`upload.py`、`storage.py`（素材复制只**调用**其现有函数）、
`ledger.py`、`settlement.py`、`store/canvas.ts`（只调用其既有 `applyOperations`）。

---

## 6. 验收命令

```bash
cd apps/server && .venv/bin/python -m pytest tests/test_characters.py tests/test_migrate.py -q
cd apps/client && pnpm vitest run src/project src/canvas/character
npm run typecheck && npm run lint && npm run test && npm run build   # lint/build 分开
```

---

## 7. 边界 / 风险（诚实标注）

1. **免费积分收入午夜失效**：分享者收到的免费积分进当日桶，次日清零，这是免费积分的天然属性，
   界面要在分享对话框写明「免费积分收入当天有效」。
2. **素材复制成本**：参考图是图片（小），复制可控；若未来支持大体积参考物需另议。
3. **捐赠销毁**：`donation` 部分直接不发任何人（等价销毁），不建「服务器账户」。
4. **不做**：点赞/评论/关注/榜单、角色编辑（改=删了重发）、跨租户、音色独立市场。
