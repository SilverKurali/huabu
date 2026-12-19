"""视频拉片 /api/prompt/analyze-shot：登录闸门、提示词长度、图片数量/体积/魔数、上游失败。

与 `test_prompt_optimize.py`、`test_describe_image.py` 同一套写法：不碰真实供应商，
把 `_resolve_vision_model` 与 `_generate_text` 换成替身。
"""

import base64

from fastapi import HTTPException

from app.routers import prompt as prompt_mod


class FakeResult:
    def __init__(self, status, text=None, error_code=None):
        self.status = status
        self.text = text
        self.error_code = error_code


class FakeModel:
    def __init__(self, id="v1"):
        self.id = id
        self.kind = "text"
        self.enabled = True


def _jpeg_b64(size=64):
    """带 JPEG 魔数的假图（内容随便，服务端只看魔数看字节数）。"""
    return base64.b64encode(b"\xff\xd8\xff" + b"\x00" * max(0, size - 3)).decode()


def _png_b64(size=64):
    return base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"\x00" * max(0, size - 8)).decode()


def _patch_model(monkeypatch):
    monkeypatch.setattr(prompt_mod, "_resolve_vision_model", lambda s: FakeModel("v1"))


def _patch_generate(monkeypatch, result, captured=None):
    def fake_generate(session, model, prompt, reference_images=None):
        if captured is not None:
            captured["prompt"] = prompt
            captured["images"] = reference_images
        return result

    monkeypatch.setattr(prompt_mod, "_generate_text", fake_generate)


def _post(client, headers, **body):
    payload = {"prompt": "分析这个镜头并输出 JSON"}
    payload.update(body)
    return client.post("/api/prompt/analyze-shot", json=payload, headers=headers)


def test_analyze_shot_success(client, auth_headers, monkeypatch):
    captured = {}
    _patch_model(monkeypatch)
    _patch_generate(monkeypatch, FakeResult("succeeded", '{"shotSize":"中景"}'), captured)

    r = _post(
        client,
        auth_headers,
        system="你是影视分镜分析师",
        prompt="分析第 1 个镜头",
        images=[_jpeg_b64(), _png_b64()],
    )

    assert r.status_code == 200
    assert r.json()["text"] == '{"shotSize":"中景"}'
    # 系统提示词与用户提示词按约定拼成一次调用，图片解码后原样传给上游
    assert captured["prompt"] == "你是影视分镜分析师\n\n分析第 1 个镜头"
    assert [len(item) for item in captured["images"]] == [64, 64]
    assert captured["images"][0].startswith(b"\xff\xd8\xff")


def test_analyze_shot_without_system_prompt(client, auth_headers, monkeypatch):
    captured = {}
    _patch_model(monkeypatch)
    _patch_generate(monkeypatch, FakeResult("succeeded", "{}"), captured)

    r = _post(client, auth_headers, prompt="  只保留用户提示词  ")

    assert r.status_code == 200
    assert captured["prompt"] == "只保留用户提示词"


def test_analyze_shot_requires_login(client, monkeypatch):
    _patch_model(monkeypatch)
    _patch_generate(monkeypatch, FakeResult("succeeded", "{}"))
    r = client.post("/api/prompt/analyze-shot", json={"prompt": "分析这个镜头"})
    assert r.status_code == 401


def test_analyze_shot_empty_prompt_rejected(client, auth_headers):
    r = _post(client, auth_headers, prompt="   ")
    assert r.status_code == 422
    assert r.json()["code"] == "empty_prompt"


def test_analyze_shot_system_too_long(client, auth_headers):
    r = _post(client, auth_headers, system="系" * 4001)
    assert r.status_code == 422
    assert r.json()["code"] == "system_too_long"


def test_analyze_shot_prompt_too_long(client, auth_headers):
    r = _post(client, auth_headers, prompt="提" * 12001)
    assert r.status_code == 422
    assert r.json()["code"] == "prompt_too_long"


def test_analyze_shot_prompt_chars_at_cap_allowed(client, auth_headers, monkeypatch):
    """系统 4000 + 用户 12000 = 16000，正好卡在上限，必须放行。"""
    _patch_model(monkeypatch)
    _patch_generate(monkeypatch, FakeResult("succeeded", "{}"))
    r = _post(client, auth_headers, system="系" * 4000, prompt="提" * 12000)
    assert r.status_code == 200


def test_analyze_shot_too_many_images(client, auth_headers, monkeypatch):
    _patch_model(monkeypatch)
    _patch_generate(monkeypatch, FakeResult("succeeded", "{}"))
    r = _post(client, auth_headers, images=[_jpeg_b64() for _ in range(4)])
    assert r.status_code == 400
    assert r.json()["code"] == "too_many_images"


def test_analyze_shot_empty_image(client, auth_headers, monkeypatch):
    _patch_model(monkeypatch)
    _patch_generate(monkeypatch, FakeResult("succeeded", "{}"))
    r = _post(client, auth_headers, images=["   "])
    assert r.status_code == 422
    assert r.json()["code"] == "empty_image"


def test_analyze_shot_data_url_without_base64(client, auth_headers, monkeypatch):
    _patch_model(monkeypatch)
    _patch_generate(monkeypatch, FakeResult("succeeded", "{}"))
    r = _post(client, auth_headers, images=["data:image/jpeg;raw,abcdef"])
    assert r.status_code == 422
    assert r.json()["code"] == "invalid_image"


def test_analyze_shot_data_url_prefix_accepted(client, auth_headers, monkeypatch):
    _patch_model(monkeypatch)
    _patch_generate(monkeypatch, FakeResult("succeeded", "{}"))
    r = _post(client, auth_headers, images=[f"data:image/jpeg;base64,{_jpeg_b64()}"])
    assert r.status_code == 200


def test_analyze_shot_broken_base64(client, auth_headers, monkeypatch):
    _patch_model(monkeypatch)
    _patch_generate(monkeypatch, FakeResult("succeeded", "{}"))
    r = _post(client, auth_headers, images=["这不是 base64!!"])
    assert r.status_code == 422
    assert r.json()["code"] == "invalid_image"


def test_analyze_shot_unsupported_magic(client, auth_headers, monkeypatch):
    _patch_model(monkeypatch)
    _patch_generate(monkeypatch, FakeResult("succeeded", "{}"))
    gif = base64.b64encode(b"GIF89a" + b"\x00" * 16).decode()
    r = _post(client, auth_headers, images=[gif])
    assert r.status_code == 415
    assert r.json()["code"] == "unsupported_image"


def test_analyze_shot_single_image_too_large(client, auth_headers, monkeypatch):
    _patch_model(monkeypatch)
    _patch_generate(monkeypatch, FakeResult("succeeded", "{}"))
    r = _post(client, auth_headers, images=[_jpeg_b64(1024 * 1024 + 1)])
    assert r.status_code == 413
    assert r.json()["code"] == "image_too_large"


def test_analyze_shot_total_images_too_large(monkeypatch):
    """合计超 2500KiB：三张各 860KB（单张都不超 1MiB）。这里直接测解码闸，
    避免为了 3.4MB 的请求体去撞 ASGI 的 4MiB body 上限。
    """
    images = [_jpeg_b64(860_000) for _ in range(3)]
    try:
        prompt_mod._decode_analysis_images(images)
    except HTTPException as error:
        assert error.status_code == 413
        assert error.detail["code"] == "images_too_large"
    else:
        raise AssertionError("预期合计体积超限被拒")


def test_analyze_shot_no_vision_model(client, auth_headers, monkeypatch):
    def raise_no_model(_s):
        raise HTTPException(
            status_code=400, detail={"code": "no_vision_model", "message": "没有可用的视觉模型"}
        )

    monkeypatch.setattr(prompt_mod, "_resolve_vision_model", raise_no_model)
    r = _post(client, auth_headers)
    assert r.status_code == 400
    assert r.json()["code"] == "no_vision_model"


def test_analyze_shot_upstream_failure(client, auth_headers, monkeypatch):
    _patch_model(monkeypatch)
    _patch_generate(
        monkeypatch, FakeResult("failed", error_code="provider_bad_response")
    )
    r = _post(client, auth_headers)
    assert r.status_code == 502
    assert r.json()["code"] == "provider_bad_response"


def test_analyze_shot_unknown_upstream_code_is_sanitized(client, auth_headers, monkeypatch):
    """供应商内部错误码不外泄：白名单外的码一律回落成 analyze_upstream_error。"""
    _patch_model(monkeypatch)
    _patch_generate(monkeypatch, FakeResult("failed", error_code="secret_internal_thing"))
    r = _post(client, auth_headers)
    assert r.status_code == 502
    assert r.json()["code"] == "analyze_upstream_error"


def test_analyze_shot_empty_text(client, auth_headers, monkeypatch):
    _patch_model(monkeypatch)
    _patch_generate(monkeypatch, FakeResult("succeeded", "   "))
    r = _post(client, auth_headers)
    assert r.status_code == 502
    assert r.json()["code"] == "analyze_empty"


def test_analyze_shot_text_truncated_to_16000(client, auth_headers, monkeypatch):
    _patch_model(monkeypatch)
    _patch_generate(monkeypatch, FakeResult("succeeded", "x" * 20000))
    r = _post(client, auth_headers)
    assert r.status_code == 200
    assert len(r.json()["text"]) == prompt_mod.ANALYZE_MAX_TEXT_CHARS == 16000
