"""模型上限表（`app/model_limits.py`）与 analyze 前置闸（`prompt.py`）。

这组测试要守住三件事，按重要性排：

1. **表里只有能核实的 7 条**，每条都指得出官方文档；查不到的一律返回 `None`。
   多出来的条目会变成"猜的窗口"，猜小了就误拒用户提示词 —— 比不知道更糟。
2. **日期后缀能剥、别的后缀不能剥**。`deepseek-v4-flash-260501` 该命中；
   `agnes-2.5-pro-alpha` / `deepseek-v4-pro-0813` 必须一拍两散，
   否则"删除未核实变体"只是装饰。
3. **这道闸今天是休眠的**：7 条窗口都 ≥ 262144，而 analyze 的字符闸是 12000 字符，
   所以正常路径一个 422 都不会出现。休眠本身就是验收标准，写死在这里；
   等哪天有人上架 4K 窗口的模型，这条测试会第一个红。
"""

from __future__ import annotations

import pytest

from app import model_limits
from app.routers import prompt as prompt_mod

# ---------------------------------------------------------------- 替身（照抄 analyze 既有写法）


class FakeResult:
    def __init__(self, status, text=None, error_code=None):
        self.status = status
        self.text = text
        self.error_code = error_code


class FakeModel:
    def __init__(self, id="v1"):  # noqa: A002 - 与既有测试的命名保持一致
        self.id = id
        self.kind = "text"
        self.enabled = True


def _patch(monkeypatch, model_id, captured=None):
    """把视觉模型与上游调用都换成替身：本文件只关心闸门，不打真实网络。"""

    def fake_generate(session, model, prompt, reference_images=None):
        if captured is not None:
            captured["prompt"] = prompt
            captured["model"] = model.id
        return FakeResult("succeeded", '{"shotSize":"中景"}')

    monkeypatch.setattr(prompt_mod, "_resolve_vision_model", lambda s: FakeModel(model_id))
    monkeypatch.setattr(prompt_mod, "_generate_text", fake_generate)


def _post(client, headers, prompt):
    return client.post("/api/prompt/analyze-shot", json={"prompt": prompt}, headers=headers)


def _register_tiny(monkeypatch, model_id="tiny-4k", context_window=4096, max_tokens=2048):
    """往真表里追加一条**合成**条目：用来证明机制活着（真表里没有这么小的窗口）。"""
    rows = model_limits.CONTEXT_LIMITS + (
        model_limits.ModelLimit(model_id, context_window, max_tokens, "测试用合成条目（非真实模型）"),
    )
    monkeypatch.setattr(model_limits, "CONTEXT_LIMITS", rows)
    monkeypatch.setattr(model_limits, "_BY_NAME", model_limits._build_index(rows))


# ---------------------------------------------------------------- 1. 表本身

#: 期望值**写死在这里**，不从被测模块读 —— 否则改表会自动"通过"。
EXPECTED = {
    "deepseek-flash": (1048576, 393216),
    "deepseek-v4-flash": (1048576, 393216),
    "kimi-k3": (1048576, 1048576),
    "kimi-k2.6": (262144, 262144),
    "agnes-3.0-flash": (524288, 65536),
    "agnes-2.5-flash": (524288, 65536),
    "agnes-2.5-pro": (1048576, 65536),
}


def test_table_has_exactly_the_verified_rows():
    """表里就是这 7 条，一条不多。新增条目必须先过"官方文档哪一行"这一关。"""
    assert {row.model_id for row in model_limits.CONTEXT_LIMITS} == set(EXPECTED)


@pytest.mark.parametrize("model_id", sorted(EXPECTED))
def test_every_row_matches_the_hardcoded_expectation(model_id):
    window, max_tokens = EXPECTED[model_id]
    row = next(item for item in model_limits.CONTEXT_LIMITS if item.model_id == model_id)
    assert (row.context_window, row.max_tokens) == (window, max_tokens)
    # 顺带守住方向：输出上限不可能比总窗口还大
    assert 0 < row.max_tokens <= row.context_window


@pytest.mark.parametrize("model_id", sorted(EXPECTED))
def test_every_row_cites_a_document(model_id):
    row = next(item for item in model_limits.CONTEXT_LIMITS if item.model_id == model_id)
    assert row.source.strip(), "每条都必须写明核对来源"
    assert any(token in row.source for token in (".", "/")), "来源要具体到文档，不是一句话"


def test_normalized_names_do_not_collide():
    """两条不同的 ID 规范化后撞名 = 静默改额度，必须在建索引时就报错。"""
    assert len(model_limits._build_index(model_limits.CONTEXT_LIMITS)) == len(
        model_limits.CONTEXT_LIMITS
    )


def test_alias_table_starts_empty():
    """别名表默认为空：没有一条等价名能核实，编一条就是凭空造数字。"""
    assert model_limits.ALIASES == {}


# ---------------------------------------------------------------- 2. 匹配：精确 / 规范化

@pytest.mark.parametrize("model_id", sorted(EXPECTED))
def test_exact_ids_resolve(model_id):
    window, max_tokens = EXPECTED[model_id]
    assert model_limits.find_model_context_limits(model_id) == {
        "context_window": window,
        "max_tokens": max_tokens,
    }


@pytest.mark.parametrize(
    "written",
    ["DeepSeek-V4-Flash", "deepseek_v4_flash", "deepseek v4 flash", "  deepseek-v4-flash  "],
)
def test_normalized_spellings_resolve_to_the_same_row(written):
    """管理员手填的大小写/下划线/空格差异不该让模型"失联"。"""
    assert model_limits.find_model_context_limits(written) == {
        "context_window": 1048576,
        "max_tokens": 393216,
    }


def test_dots_and_dashes_are_equivalent():
    """`kimi-k2.6` 与 `kimi-k2-6` 是同一个型号（表里写点，管理员可能写横线）。"""
    dotted = model_limits.find_model_context_limits("kimi-k2.6")
    dashed = model_limits.find_model_context_limits("kimi-k2-6")
    assert dotted == dashed == {"context_window": 262144, "max_tokens": 262144}


# ---------------------------------------------------------------- 3. 日期后缀：能剥 / 不能剥

@pytest.mark.parametrize(
    "written",
    ["deepseek-v4-flash-260501", "deepseek-v4-flash-20260501", "kimi-k3-260101"],
)
def test_date_suffix_is_stripped(written):
    """日期快照沿用基础型号的额度（Toonflow 同样允许）。"""
    expected = EXPECTED["kimi-k3"] if written.startswith("kimi") else EXPECTED["deepseek-v4-flash"]
    assert model_limits.find_model_context_limits(written) == {
        "context_window": expected[0],
        "max_tokens": expected[1],
    }, written


@pytest.mark.parametrize(
    "written",
    [
        # 日期后面还挂着东西：不是"紧贴结尾的日期"，不认
        "deepseek-v4-flash-260501-1",
        "deepseek-v4-flash-v260501",
        "agnes-2.5-pro-alpha",
        "agnes-2.5-pro-beta",
        "agnes-2.5-flash-preview",
        "deepseek-v4-pro-0813",  # 4 位，不是日期
        "deepseek-v4.1-flash-1017",
        "kimi-k2.7-code",
        "glm-5.3-flash",
        "deepseek-v4-flash-0731",
    ],
)
def test_non_date_suffix_never_inherits(written):
    """**边界测试**：非日期后缀不得继承基础型号的窗口。

    `agnes-2.5-pro-alpha` 若松一格就能命中 `agnes-2.5-pro`，
    那"删除未核实变体"就是白删的。这里是防它从后门回来。
    """
    assert model_limits.find_model_context_limits(written) is None


# ---------------------------------------------------------------- 4. 查不到就是 None

@pytest.mark.parametrize(
    "written",
    [
        # work5 里根本没有的家族（移植时整类删掉的那些）
        "gpt-6.1-sol",
        "gpt-4o",
        "claude-opus-5",
        "claude-sonnet-4-5",
        "gemini-2.5-pro",
        "qwen3.5-27b",
        "glm-5",
        "doubao-seed-1-6-250615",
        # work5 有行、但没有官方文档能指的内部别名/中转站型号
        "sensenova-6.8-flash",
        "sensenova-u1.5-lite",
        "mimo-v2.6-pro",
        "intern-s2",
        "Agents-A1",
        "Atria-Dawn",
        "Sage-A1.5",
        "minimax-m3",
        "qwen3.8-27b",
        # 空与空白
        "",
        "   ",
    ],
)
def test_unknown_models_return_none(written):
    assert model_limits.find_model_context_limits(written) is None


@pytest.mark.parametrize("written", [None, 123, b"kimi-k3"])
def test_non_string_input_returns_none(written):
    """脏输入不许炸：调用方拿 None 就退回原行为。"""
    assert model_limits.find_model_context_limits(written) is None


def test_prompt_budget_returns_none_for_unknown_model():
    assert model_limits.prompt_budget("sensenova-6.8-flash", "中" * 12000) is None


def test_prompt_budget_reports_window_and_range():
    budget = model_limits.prompt_budget("kimi-k3", "中" * 12000)
    assert budget is not None
    assert budget.context_window == 1048576
    assert (budget.low, budget.high) == (8400, 18000)


# ---------------------------------------------------------------- 5. 别名表机制（不是数据）

def test_alias_table_actually_wires_through(monkeypatch):
    """先证明没别名时查不到，再加一条别名证明它能命中 —— 测机制，不测数据。"""
    assert model_limits.find_model_context_limits("relay-kimi-flagship") is None
    monkeypatch.setitem(model_limits.ALIASES, "relay-kimi-flagship", "kimi-k3")
    assert model_limits.find_model_context_limits("relay-kimi-flagship") == {
        "context_window": 1048576,
        "max_tokens": 1048576,
    }


# ---------------------------------------------------------------- 6. token 估算：两个方向都要测

def test_estimate_pure_cjk():
    """1000 个汉字 → 0.7~1.5 token/字。"""
    assert model_limits.estimate_token_range("中" * 1000) == (700, 1500)


def test_estimate_pure_latin():
    """700 个 ASCII → 7 字符/token（下界 100）到 3 字符/token（上界 234）。"""
    assert model_limits.estimate_token_range("a" * 700) == (100, 234)


def test_estimate_mixes_both_classes_by_summing():
    """混合文本 = 两类分别求和，不是整体套一个平均系数。"""
    mixed = "中" * 100 + "a" * 700
    assert model_limits.estimate_token_range(mixed) == (70 + 100, 150 + 234)


def test_estimate_empty_text():
    assert model_limits.estimate_token_range("") == (0, 0)


def test_estimate_punctuation_counts_as_latin_class():
    """标点/空白归拉丁类（不假装它们不吃 token，只是假设很省）。"""
    assert model_limits.estimate_token_range(" " * 7) == (1, 3)


@pytest.mark.parametrize(
    "text",
    ["", "中", "hello", "中" * 500, "a" * 1000, "混合 mixed 文本 123 !@#", "\n\t  \n"],
)
def test_estimate_lower_bound_never_exceeds_upper(text):
    low, high = model_limits.estimate_token_range(text)
    assert 0 <= low <= high


def test_latin_lower_bound_stays_optimistic():
    """**防误拒的方向测试**：12000 字符英文的下界必须远小于字符数。

    如果哪天有人把口径改成"1 字符 = 1 token"，长英文提示词就会在小窗口模型上
    被误拒 —— 这条会立刻红。
    """
    low, _high = model_limits.estimate_token_range("a" * 12000)
    assert low == 1715
    assert low < 12000 / 6


def test_cjk_lower_bound_is_not_optimistic():
    """反方向：中文 1 字约 1 token，下界不该低于 0.7 倍。"""
    low, _high = model_limits.estimate_token_range("中" * 12000)
    assert low == 8400
    assert low > 12000 / 2


# ---------------------------------------------------------------- 7. analyze 闸门：休眠 + 机制

def test_dormant_with_real_catalog_model(client, auth_headers, monkeypatch):
    """**休眠测试**：12000 字（字符闸的顶格）+ 真表里的模型 → 一个 422 都不能有。

    这条就是本轮交付的验收标准本身：闸门存在、但今天不改变任何行为。
    等有人上架 4K 窗口的模型时，它会第一个红。
    """
    captured: dict = {}
    _patch(monkeypatch, "kimi-k3", captured)

    r = _post(client, auth_headers, "中" * 12000)

    assert r.status_code == 200
    assert r.json()["text"] == '{"shotSize":"中景"}'
    assert len(captured["prompt"]) == 12000  # 没有被截断，也没有被拦


def test_dormant_when_model_is_not_in_the_table(client, auth_headers, monkeypatch):
    """analyze 现在真正在用的视觉模型不在表里 → 完全退回旧行为。"""
    captured: dict = {}
    _patch(monkeypatch, "sensenova-6.8-flash", captured)

    r = _post(client, auth_headers, "中" * 12000)

    assert r.status_code == 200
    assert len(captured["prompt"]) == 12000


def test_small_window_model_rejects_with_both_numbers(client, auth_headers, monkeypatch):
    """**机制测试**：合成一条 4096 窗口的条目 → 必须 422，且正文点出两个数字。"""
    _register_tiny(monkeypatch, context_window=4096)
    _patch(monkeypatch, "tiny-4k")

    r = _post(client, auth_headers, "中" * 12000)

    assert r.status_code == 422
    # 该应用的 HTTPException 处理器把 detail 摊平到顶层（与既有 prompt 测试一致）
    body = r.json()
    assert body["code"] == "prompt_exceeds_context"
    assert "4096" in body["message"]
    assert "8400" in body["message"]


def test_small_window_lets_short_prompt_through(client, auth_headers, monkeypatch):
    """同一扇门的另一侧：4000 字中文（下界 2800 ≤ 4096）必须放行。"""
    captured: dict = {}
    _register_tiny(monkeypatch, context_window=4096)
    _patch(monkeypatch, "tiny-4k", captured)

    r = _post(client, auth_headers, "中" * 4000)

    assert r.status_code == 200
    assert len(captured["prompt"]) == 4000


def test_small_window_does_not_reject_long_english(client, auth_headers, monkeypatch):
    """**不许误拒英文**：12000 字符英文的下界是 1715 token，4096 窗口装得下。"""
    captured: dict = {}
    _register_tiny(monkeypatch, context_window=4096)
    _patch(monkeypatch, "tiny-4k", captured)

    r = _post(client, auth_headers, "a" * 12000)

    assert r.status_code == 200
    assert len(captured["prompt"]) == 12000


def test_existing_char_gate_still_wins(client, auth_headers, monkeypatch):
    """老闸门在前：12001 字符先撞 `prompt_too_long`，轮不到 token 闸。"""
    _register_tiny(monkeypatch, context_window=4096)
    _patch(monkeypatch, "tiny-4k")

    r = _post(client, auth_headers, "中" * 12001)

    assert r.status_code == 422
    assert r.json()["code"] == "prompt_too_long"
