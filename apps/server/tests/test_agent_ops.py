"""Agent op 契约：13 个新 op 齐不齐、参数边界、配对校验、轮数闸门、详情组注入。

这组测试锁的是**提示词与模型输出之间的契约**，不是业务逻辑。所以断言方式
尽量贴着"模型实际会写出来的东西"（驼峰键、多写的 note、少写的必填项、
重复的 id），而不是漂亮的 Python 对象。

为什么删除类 op 的边界要测：``delete_nodes`` 单轮 ≤10、``delete_edges`` 唯一
输入边删不掉、``asset_operator`` 的 delete 必须点名 asset_id —— 这三条一旦松掉，
模型一次幻觉就能批量毁掉用户的画布/素材，而 op 校验是最后一道能拦住的关口
（前端闸门在 canvasOps 里，服务端这道在 ops.py，两道都要有）。
"""

from __future__ import annotations

import pytest

from app.agent_tools import ops as O
from app.agent_tools import (
    ALL_OPS,
    DETAIL_GROUPS,
    LEGACY_OPS,
    MAX_ASK_ROUNDS,
    MAX_DETAIL_GROUPS,
    MAX_OPS_PER_TURN,
    MAX_TOOL_ROUNDS,
    OP_CATALOG,
    READ_OPS,
    TOOL_OPS,
    WRITE_OPS,
    OpError,
    clean_ops,
    select_detail_groups,
    validate_op,
)

# ---------------------------------------------------------------- 完备性


def test_op_sets_are_complete():
    """5 读 + 5 写 + 3 工具 + 5 老 op（含 run）一个都不能少。"""
    assert READ_OPS == {
        "get_canvas",
        "find_nodes",
        "get_nodes",
        "get_edges",
        "get_node_tools",
    }
    assert WRITE_OPS == {"move_nodes", "rename_nodes", "select_nodes", "delete_nodes", "delete_edges"}
    assert TOOL_OPS == {"web_fetch", "asset_operator", "ask_user"}
    assert LEGACY_OPS == {"add_node", "connect", "set_prompt", "set_model", "run"}
    assert ALL_OPS == READ_OPS | WRITE_OPS | TOOL_OPS | LEGACY_OPS
    # 13 = 本轮新增的读/写/工具三类之和；run 保持原样，不在新增之列
    assert len(READ_OPS | WRITE_OPS | TOOL_OPS) == 13


def test_every_new_op_is_documented_in_catalog():
    """目录里能查到每个新 op 的名字，模型才有机会知道它存在。"""
    missing = [name for name in (READ_OPS | WRITE_OPS | TOOL_OPS) if name not in OP_CATALOG]
    assert missing == []
    # 老 5 op 由 OP_SCHEMA 负责，不该在目录里重复占位
    assert "add_node{" not in OP_CATALOG


def test_catalog_carries_the_three_safety_one_liners():
    """安全条款常驻在目录里，不靠详情组兜底（详情组可能不注入）。"""
    assert "只抓公开网页" in OP_CATALOG
    assert "确认" in OP_CATALOG and "delete" in OP_CATALOG
    assert "3 轮" in OP_CATALOG


def test_catalog_carries_the_weak_model_hints():
    """弱模型实测暴露的四个坑，必须写进常驻目录（详情组可能不注入）。

    依据 `docs/plans/r2-agent-report-2026-11-15.md` §5：qwen3.8-27b 把
    `get_canvas.include` 写成字符串 `"all"`、多轮里重复新建同名节点。
    """
    # include 要写数组，别写 "all"
    assert "include[]" in OP_CATALOG
    assert "别写" in OP_CATALOG and "all" in OP_CATALOG
    # get_nodes 只暴露 node_ids/fields，高级参数点名但不列进签名
    assert "get_nodes{node_ids[],fields?}" in OP_CATALOG
    assert "data_keys" in OP_CATALOG
    # add_node 的临时 id 语义 + 别重复建同名节点
    assert "add_node 的 id 只给本批 connect 引用" in OP_CATALOG
    assert "别重复建同名节点" in OP_CATALOG


def test_catalog_stays_compact():
    """目录是常驻成本，涨到 800 字符就该回头重写了（实测 687 字符）。"""
    assert len(OP_CATALOG) <= 800


# ---------------------------------------------------------------- 参数校验


def test_camel_case_keys_are_normalized():
    op = validate_op({"op": "get_nodes", "nodeIds": ["n1"], "textLimit": 500})
    assert op["node_ids"] == ["n1"]
    assert op["text_limit"] == 500
    assert "nodeIds" not in op


def test_unknown_keys_are_ignored_not_fatal():
    """模型爱多写 note/why，为此丢掉整条 op 不划算。"""
    op = validate_op({"op": "delete_nodes", "ids": ["n1"], "why": "用户要求", "note": "x"})
    assert op["ids"] == ["n1"]


def test_unknown_op_is_rejected():
    with pytest.raises(OpError):
        validate_op({"op": "delete_everything"})


def test_duplicate_ids_are_deduped():
    op = validate_op({"op": "delete_nodes", "ids": ["n1", "n1", "n2"]})
    assert op["ids"] == ["n1", "n2"]


def test_delete_nodes_rejects_more_than_ten_ids():
    """单轮 ≤10 的删除闸门在服务端也要有（前端 canvasOps 还有一道）。"""
    op = validate_op({"op": "delete_nodes", "ids": [f"n{i}" for i in range(10)]})
    assert len(op["ids"]) == 10
    with pytest.raises(OpError) as err:
        validate_op({"op": "delete_nodes", "ids": [f"n{i}" for i in range(11)]})
    assert "10" in str(err.value)


def test_delete_edges_requires_edge_ids():
    """缺键报错；空数组是合法 no-op（不该因此丢掉整条 op）。"""
    with pytest.raises(OpError):
        validate_op({"op": "delete_edges"})
    assert validate_op({"op": "delete_edges", "edge_ids": []})["edge_ids"] == []


def test_write_ops_accept_op_id_and_cap_its_length():
    op = validate_op({"op": "move_nodes", "op_id": "op-1", "moves": [{"id": "n1", "x": 10, "y": 20}]})
    assert op["op_id"] == "op-1"
    with pytest.raises(OpError):
        validate_op({"op": "select_nodes", "op_id": "x" * 65, "ids": []})


def test_int_fields_reject_bool_and_strings():
    """``True`` 不算 1：模型把 limit 写成 true 时必须报错而不是当 1。"""
    with pytest.raises(OpError):
        validate_op({"op": "get_canvas", "limit": True})
    with pytest.raises(OpError):
        validate_op({"op": "get_canvas", "limit": "5"})


def test_int_bounds_are_enforced():
    with pytest.raises(OpError):
        validate_op({"op": "get_edges", "limit": 0})
    with pytest.raises(OpError):
        validate_op({"op": "get_edges", "limit": 201})


def test_path_rules():
    """path 首段必须是投影字段，否则模型能借此读出任意属性。"""
    ok = validate_op({"op": "get_nodes", "node_ids": ["n1"], "path": ["data", "ratio"]})
    assert ok["path"] == ["data", "ratio"]
    with pytest.raises(OpError):
        validate_op({"op": "get_nodes", "node_ids": ["n1"], "path": ["__class__"]})
    # offset > 0 必须有 path，否则"从第几段开始"没有主语
    with pytest.raises(OpError):
        validate_op({"op": "get_nodes", "node_ids": ["n1"], "text_offset": 5})


def test_ask_user_choice_question_needs_options():
    with pytest.raises(OpError):
        validate_op(
            {
                "op": "ask_user",
                "questions": [{"field": "ratio", "title": "什么比例", "type": "radio"}],
            }
        )
    ok = validate_op(
        {
            "op": "ask_user",
            "questions": [
                {"field": "ratio", "title": "什么比例", "type": "radio", "options": ["9:16", "16:9"]}
            ],
        }
    )
    assert ok["questions"][0]["options"] == ["9:16", "16:9"]


def test_ask_user_caps_question_count():
    with pytest.raises(OpError):
        validate_op(
            {
                "op": "ask_user",
                "questions": [
                    {"field": f"f{i}", "title": "t", "type": "input"} for i in range(5)
                ],
            }
        )


# ---------------------------------------------------------------- 素材 op


def test_asset_actions_cover_read_and_delete():
    assert O.ASSET_ACTIONS == ("list", "get", "get_url", "rename", "tag", "delete")


def test_asset_read_is_aliased_to_get():
    """简报里叫 read，实现里叫 get；别名归一后两者等价。"""
    assert validate_op({"op": "asset_operator", "action": "read", "asset_id": "a1"})["action"] == "get"


@pytest.mark.parametrize("action", ["get", "get_url", "rename", "tag", "delete"])
def test_asset_id_required_for_single_asset_actions(action):
    payload = {"op": "asset_operator", "action": action}
    if action == "rename":
        payload["filename"] = "x.png"
    if action == "tag":
        payload["tags"] = ["人物"]
    with pytest.raises(OpError):
        validate_op(payload)


def test_asset_delete_rejects_batch_without_id():
    """delete 必须点名删哪一个：没 asset_id 的 delete 一律拒。"""
    with pytest.raises(OpError) as err:
        validate_op({"op": "asset_operator", "action": "delete", "confirm": True})
    assert "asset_id" in str(err.value)


def test_asset_confirm_is_only_an_intent_flag():
    """模型写 confirm:true 只表示意图，服务端不据此授权（见 assets.py）。"""
    op = validate_op({"op": "asset_operator", "action": "delete", "asset_id": "a1", "confirm": True})
    assert op["confirm"] is True
    with pytest.raises(OpError):
        validate_op({"op": "asset_operator", "action": "delete", "asset_id": "a1", "confirm": "yes"})


def test_asset_rename_requires_filename_and_tag_requires_tags():
    with pytest.raises(OpError):
        validate_op({"op": "asset_operator", "action": "rename", "asset_id": "a1"})
    with pytest.raises(OpError):
        validate_op({"op": "asset_operator", "action": "tag", "asset_id": "a1"})


def test_web_fetch_only_takes_a_url():
    assert validate_op({"op": "web_fetch", "url": "https://example.com"})["url"] == "https://example.com"
    with pytest.raises(OpError):
        validate_op({"op": "web_fetch"})
    with pytest.raises(OpError):
        validate_op({"op": "web_fetch", "url": "h" * 2049})


# ---------------------------------------------------------------- clean_ops 闸门


def test_legacy_ops_pass_through_untouched():
    """老 5 op 行为不能变：不校验字段、不改一个字节。"""
    legacy = [
        {"op": "add_node", "kind": "text", "title": "x", "whatever": 1},
        {"op": "run", "node_ids": ["n1"]},
    ]
    kept, dropped = clean_ops(legacy)
    assert kept == legacy
    assert dropped == []


def test_bad_ops_are_dropped_with_reasons():
    kept, dropped = clean_ops(
        [
            {"op": "delete_nodes"},  # 缺必填 ids
            {"op": "nope"},
            "not-a-dict",
            {"op": "select_nodes", "ids": ["n1"]},
        ]
    )
    assert [o["op"] for o in kept] == ["select_nodes"]
    assert len(dropped) == 3
    assert all(d["reason"] for d in dropped)


def test_tool_round_cap_drops_tool_ops_but_keeps_canvas_ops():
    kept, dropped = clean_ops(
        [{"op": "web_fetch", "url": "https://example.com"}, {"op": "select_nodes", "ids": []}],
        tool_round=MAX_TOOL_ROUNDS,
    )
    assert [o["op"] for o in kept] == ["select_nodes"]
    assert dropped[0]["op"] == "web_fetch"


def test_ask_round_cap_drops_the_fourth_ask_user():
    one = [{"op": "ask_user", "questions": [{"field": "f", "title": "t", "type": "input"}]}]
    kept, dropped = clean_ops(one, ask_round=MAX_ASK_ROUNDS - 1)
    assert len(kept) == 1
    kept, dropped = clean_ops(one, ask_round=MAX_ASK_ROUNDS)
    assert kept == []
    assert "上限" in dropped[0]["reason"]


def test_single_turn_op_cap():
    ops = [{"op": "select_nodes", "ids": []} for _ in range(MAX_OPS_PER_TURN + 3)]
    kept, dropped = clean_ops(ops)
    assert len(kept) == MAX_OPS_PER_TURN
    assert "最多" in dropped[-1]["reason"]


def test_clean_ops_tolerates_non_list():
    assert clean_ops(None) == ([], [])
    assert clean_ops({"op": "get_canvas"}) == ([], [])


# ---------------------------------------------------------------- 详情组注入


def test_read_group_always_injected_even_with_zero_keyword_hit():
    """安全默认：一句话都没命中关键词时也必须注入读组。

    没有这条，Agent 会在"看不见画布"的状态下瞎猜 —— 所以宁可多花提示词。
    用一句故意不含任何关键词的短话锁住它。
    """
    groups = select_detail_groups("帮我把第二镜改一下")
    assert groups == ["read"]
    assert "读画布规则" in DETAIL_GROUPS["read"]


@pytest.mark.parametrize(
    "message",
    [
        "帮我找一下主角的图片素材",
        "去这个网址抓一下参考",
        "画布上有哪些节点",
        "",  # 空消息也不能裸奔
    ],
)
def test_read_group_is_first_in_every_selection(message):
    groups = select_detail_groups(message)
    assert groups and groups[0] == "read"


def test_detail_group_budget_is_one():
    """典型消息只注入一组：两组实测把提示词顶到 ~1.27k tokens，超预算。"""
    assert MAX_DETAIL_GROUPS == 1
    # 就算同时命中工具/写组关键词，也只返回一组
    assert len(select_detail_groups("看一下画布，再上网查资料，然后删几个节点")) == 1


def test_keyword_falls_back_to_read_when_budget_would_drop_it():
    """预算是 1 组时，命中的工具/写组被截掉，读组仍在 —— 不允许出现空列表。"""
    for message in ["查一下网页", "改一下画布", "素材库里有啥"]:
        assert select_detail_groups(message) == ["read"]
