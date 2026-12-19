"""`provider_no_image` 不许把模型正文当失败原因（审计 5-2）。

真实库里的历史数据长这样：`error_message` = 「好的，我已经将图片放大并显著提升了清晰度…
请看：」—— 这是模型的自夸话术，不是失败原因。它对用户没有可行动信息，对运营也没有排查
价值（真正的排查线索是上游返回了什么，那应该进日志、不该进任务记录）。

这里用假 HTTP 层直接打两个适配器的出图路径，钉住三件事：
1. `error_code` 仍是 `provider_no_image`（下游翻译表与前端都按它分发）
2. `error_message` 是固定中文，**不含**模型正文
3. 原始正文脱敏后进了日志（不是被悄悄丢掉）
"""

import logging

import httpx
import pytest

from app.providers.agnes import AgnesProvider
from app.providers.laozhang import LaozhangProvider

MODEL_PROSE = "好的，我已经将图片放大并显著提升了清晰度，细节更清晰。请看："


def _response(payload: dict) -> httpx.Response:
    return httpx.Response(200, json=payload, request=httpx.Request("POST", "http://test/v1"))


def _chat_body(content: str) -> dict:
    return {"choices": [{"message": {"content": content}}]}


def test_laozhang_no_image_message_is_stable(monkeypatch, caplog):
    provider = LaozhangProvider(base_url="http://test/v1", api_key="sk-REAL-KEY-123")
    monkeypatch.setattr(provider, "_post", lambda *a, **k: _response(_chat_body(MODEL_PROSE)))

    with caplog.at_level(logging.WARNING):
        result = provider.generate_image("img-model", "画一条街", reference_images=[b"\x89PNG-fake"])

    assert result.status == "failed"
    assert result.error_code == "provider_no_image"
    assert result.error_message == "模型没有返回图片（只回了文字）"
    assert "清晰度" not in result.error_message
    # 正文脱敏后进了日志，排查线索没丢
    logged = "\n".join(record.getMessage() for record in caplog.records)
    assert "provider_no_image" in logged
    assert "清晰度" in logged
    # 密钥永远不许出现在任何一处
    assert "sk-REAL-KEY-123" not in result.error_message
    assert "sk-REAL-KEY-123" not in logged


def test_agnes_no_image_message_is_stable(monkeypatch, caplog):
    provider = AgnesProvider(base_url="http://test/v1", api_key="sk-REAL-KEY-456")
    monkeypatch.setattr(provider, "_post", lambda *a, **k: _response(_chat_body(MODEL_PROSE)))

    with caplog.at_level(logging.WARNING):
        result = provider.generate_image("img-model", "画一条街", reference_images=[b"\x89PNG-fake"])

    assert result.status == "failed"
    assert result.error_code == "provider_no_image"
    assert result.error_message == "模型没有返回图片（只回了文字）"
    assert "清晰度" not in result.error_message
    logged = "\n".join(record.getMessage() for record in caplog.records)
    assert "provider_no_image" in logged
    assert "sk-REAL-KEY-456" not in logged


@pytest.mark.parametrize("content", [
    "",                       # 完全空正文
    "抱歉，我无法生成图片",     # 拒答话术
])
def test_no_image_code_is_stable_for_any_prose(monkeypatch, content):
    """不管正文是什么（空、拒答、自夸），错误码都不能变 —— 前端按码分发文案。"""
    provider = LaozhangProvider(base_url="http://test/v1", api_key="sk-X")
    monkeypatch.setattr(provider, "_post", lambda *a, **k: _response(_chat_body(content)))

    result = provider.generate_image("img-model", "画一条街", reference_images=[b"\x89PNG-fake"])

    assert result.error_code == "provider_no_image"
    assert result.error_message == "模型没有返回图片（只回了文字）"
