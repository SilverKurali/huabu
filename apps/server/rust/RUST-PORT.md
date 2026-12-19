# Rust 加速移植：只搬慢的，不重写整个应用

分支 `rust/port`。工具：`rust-anything` 5.0.2（录原版真实行为 → 回放比对 → gate 判定）。
产物：`apps/server/rust/` 下 4 个独立 PyO3 crate，**不 fork、不改架构**，靠 `rust-anything enable/disable`
把热函数换成 native 实现，随时可一键回退。

## 1. 结论

| 单元 | crate | 移植验证 | 是否接入运行 | 依据 |
|---|---|---|---|---|
| `app/model_limits.py` 的 `estimate_token_range` / `normalize_model_id` | `rust/model-limits-rs` | gate passed，behavior **978/978**（181 行 Rust / 178 行 Python） | **已接入** | 240KB 输入 **37.05ms → 1.08ms**（约 34×），在对话请求主路径上 |
| `app/document_formats.py` 全部 6 个函数 | `rust/document-formats-rs` | gate passed，behavior **2133/2133**（521 / 235 行） | **已接入** | 5.8MB UTF-8 **55.02ms → 19.15ms**；3.8MB GB18030 **43.33ms → 16.29ms** |
| `app/clip_plan_srt.py` 的 `parse_srt` | `rust/clip-plan-srt-rs` | gate passed，behavior **255/255**（177 / 69 行） | 未接入 | 输入被 `MAX_SRT_BYTES=256KB` / `MAX_SRT_CUES=2000` 卡死，实测仅 **5.96ms**；且原异常带 `code` 字段（`srt_invalid_cue` 等）不在跨语言契约里，接入要改错误码契约 |
| `app/storyboard_split.py` 的 `build_prompt` / `parse_shots` | `rust/storyboard-split-rs` | gate passed，behavior **568/568**（419 / 143 行） | 未接入 | 8.2KB 最坏合法输入 **222µs → 118µs**，收益微秒级；且 Rust 侧返回普通 dict，调用方 `.title` 会挂 |

一句话：**后端真正的 Python 热循环只有一处（`model_limits` 的逐字符扫描），大文件路径只有一处（上传解码）；其余是 I/O、DB、渲染和 bcrypt。**

## 2. 怎么判定「值不值得搬」

用证据筛，不靠猜：

- `cProfile` 跑请求路径测试（`tests/test_prompt_optimize.py`、`tests/test_prompt_analyze_shot.py`），只看 `/app/`：
  最大项是 `app/security.py:33 hash_password` / `:41 verify_password`，每次 **230ms** —— 那是 bcrypt 的
  C 实现成本（安全设计，搬 Rust 无意义，换算法才是错的）；`schema_init._out_of_date_columns` 0.216s 只在启动期；
  `wallet.*` 全是 DB 往返。
- 前端用 vitest / node 脚本量：`validateGraph` 500 节点 **0.7ms**、`hasCycle` 0.1–0.2ms、`pruneGraph` ≤0.1ms
  （`src/store/graphCodec.ts` 已是 O(n+e) 手写实现）；5 分钟音频 `computeWaveform` **12.5ms**；
  变速重采样（逐样本循环）**94.3ms** —— 只有最后一项够格，但需要 wasm/napi 新工具链，本轮未做。
- 只搬「纯函数 + 热 + 输入规模大」三条同时成立的单元；数据表类（`node_kinds.py`、`operators.py`、`voices.py`）
  和依赖全局配置的（`pricing.py` → `config.settings`）一律不搬。

## 3. 已接入后，运行时实际走 native

```
$ PYTHONPATH=. .venv/bin/python /tmp/live_bench.py
输入 316KB
estimate_token_range  0.46ms          # 原 Python 同规模 ~37ms+
prompt_budget        4.87ms           # Python 本体未搬，但它调用的 estimate_token_range 已被重绑 → 自动走 Rust
decode_text UTF-8 7.6MB  30.2ms       # 原 Python 同规模 ~72ms
模块解析来源: model_limits_rs._native | document_formats_rs
```

`prompt_budget` 留 Python 的原因：它返回 `ContextBudget` 数据类，且体内引用模块全局 `estimate_token_range`。
只重绑后者 → 收益照样拿到，返回类型与调用方断言不动。

回归：`pytest tests/test_model_limits.py tests/test_document_upload.py tests/test_clip_plan_srt.py tests/test_prompt_optimize.py tests/test_prompt_analyze_shot.py` → **164 passed，退出码 0**。

## 4. 接入时踩到的三个真问题（后续每个单元都会遇到）

1. **模块级可变状态会打断测试改写**。`model_limits` 全量 enable 后，`test_alias_table_actually_wires_through`
   失败：测试用 `monkeypatch.setitem(model_limits.ALIASES, …)` 改表，而 Rust 侧别名表编译进二进制。
   解法：只 `--only` 无状态纯函数。
2. **类 / 异常的同一性**。enable 后调用方仍按原模块的类捕获。`document_formats` 全量 enable 后
   `tests/test_document_upload.py` 挂 2 例 —— `app/routers/upload.py:598` 捕的是
   `document_formats.DocumentDecodeError`，而抛的是 `document_formats_rs.DocumentDecodeError`。
   解法：crate 的 `python/document_formats_rs/__init__.py` 里加延迟导入 `_app_classes()`，
   运行时取 `app.document_formats` 的原类（拿不到就退回本包类）。同源问题让 `clip-plan-srt-rs`
   与 `storyboard-split-rs` 停在「已验证不接入」：前者异常缺 `code` 字段，后者返回普通 dict 而调用方要 `.title`。
3. **enable 会让 gate 的 recording 检查变红**（原文件哈希变了）。正确顺序是
   `RUST_ANYTHING_MODE=old rust-anything record <crate> --from-tests -- .venv/bin/python -m pytest <test> -q`
   重录「真原版」行为，再 gate。

## 5. 复现 / 维护

```bash
cd apps/server
# 记录原版行为（从原测试套件抓调用）
rust-anything record rust/model-limits-rs --from-tests -- .venv/bin/python -m pytest tests/test_model_limits.py -q
# 统一验证
rust-anything build rust/model-limits-rs && rust-anything diff rust/model-limits-rs && rust-anything gate rust/model-limits-rs
# 接入 / 回退
rust-anything enable  --only estimate_token_range --only normalize_model_id rust/model-limits-rs
rust-anything disable rust/model-limits-rs
# 单次运行临时跑原版（不改文件）
RUST_ANYTHING_MODE=old         python -m app.main
RUST_ANYTHING_UNIT_X=original  python -m app.main
```

当前 gate 状态（真实输出）：`model-limits-rs` Gate passed（978/978）、`document-formats-rs` Gate passed（2133/2133）、
`clip-plan-srt-rs` Gate passed（255/255）、`storyboard-split-rs` Gate passed（568/568）。

⚠️ 四个 crate 的 `src/lib.rs` 由 `refresh` / `build` 重新生成，以下手写补丁必须在 refresh 后重贴：
`use serde_json::Value;`（工具漏生成 import）、`create_exception!`（自定义异常类型）、
`fn error()` 里对应异常名的转换分支。`python/*/__init__.py` 尾部的类归一化补丁同理。

## 6. 下一步候选（按性价比排序，均未做）

1. 前端音频变速重采样搬 wasm（5 分钟约 94ms，需装 `wasm32-unknown-unknown` + wasm-bindgen）。
2. 上传大文件走 `decode_text` 之外的分块并行解码（当前已是 19ms/5.8MB，边际收益小）。
3. 对话流式 SSE 逐 token 解析搬 Rust —— 单条只有几百字节，预计无收益，先不碰。
