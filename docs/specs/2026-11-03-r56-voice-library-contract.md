# R56 · 音色库（voice library 收藏）契约

> C3（跨项目全局音色库）的收藏部分。用户收藏常用音色，跨项目复用；呼应「角色一致性」。
> 纯工程、可验证。

---

## 0. 语义决策

1. **音色来自模型的 `voices`**（动态），本卡只做**收藏**：把常用音色固定下来跨项目复用。
2. **收藏按 `(user_id, voice_id)` 唯一**，重复收藏幂等（返回已有）。
3. **voice_label 冗余存储**（模型可能下架，收藏要能显示名字）。

---

## 1. 数据模型（`models.py` 一张新表）

```python
class VoiceFavorite(Base):
    __tablename__ = "voice_favorites"
    __table_args__ = (UniqueConstraint("user_id", "voice_id"),)
    id, user_id(FK), voice_id(str64), voice_label(str64), created_at
```

迁移：新表进 `EXPECTED_NEW_TABLES`（`voice_favorites`）。

---

## 2. API 契约（`routers/voices.py`，prefix `/api/voices`）

### `POST /api/voices/favorites` — 收藏（登录）

body `{ voice_id, voice_label }`（label ≤64）。幂等（已收藏返回已有）。响应 `{ voice_id }`。

### `DELETE /api/voices/favorites/{voice_id}` — 取消收藏（登录）

未收藏 404。响应 204。

### `GET /api/voices/favorites` — 我的收藏列表（登录）

按 `created_at` 倒序，返回 `{ voice_id, voice_label, created_at }`。

---

## 3. 客户端契约

- `api/client.ts`：`favoriteVoice/unfavoriteVoice/fetchVoiceFavorites`。
- `PromptPanel`：音色选择旁加「收藏/取消收藏」小按钮。
- 侧栏（ProjectsView）加「音色库」入口 → `VoiceLibraryView`（收藏列表，可取消收藏）。

---

## 4. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/server/app/models.py` | 服务端（VoiceFavorite） |
| `apps/server/app/routers/voices.py` | 服务端（新建） |
| `apps/server/app/schemas.py` | 服务端（Voice* schema） |
| `apps/server/app/main.py` | 服务端（include） |
| `apps/server/tests/test_voices.py` | 服务端（新建） |
| `apps/server/tests/test_migrate.py` | 服务端（EXPECTED_NEW_TABLES） |
| `apps/client/src/api/client.ts` | 客户端 |
| `apps/client/src/canvas/nodes/PromptPanel.tsx` | 客户端（收藏按钮） |
| `apps/client/src/project/VoiceLibraryView.tsx` + `.css` | 客户端（新建） |
| `apps/client/src/project/store.ts` / `App.tsx` / `ProjectsView.tsx` | 客户端 |

**不碰**：`generate.py`、`canvas.py`。

---

## 5. 验收

```bash
cd apps/server && .venv/bin/python -m pytest tests/test_voices.py tests/test_migrate.py -q
npm run typecheck && npm run lint && npm run test && npm run build
```

---

## 6. 边界

1. 只做收藏，不做音色克隆/自定义（依赖 TTS 能力）。
2. 音色列表来自模型 voices（动态），收藏是静态快照。
3. voice_label 冗余存储（模型下架也能显示名字）。
