"""供应商错误脱敏契约（第二轮：``app/providers/redact.py`` 的可执行版本）。

契约来源：``docs/plans/team-brief-2026-11-15.md`` §4.5-③ —— 单一实现、8 个适配器共用，
并且**必须覆盖两种凭据形态**：

* 查询参数：``https://host/v1?token=xxx`` / ``&key=xxx``；
* 路径段：``https://host/v1/<token>/images`` 这种把凭据塞进路径的网关。

除此之外还锁住：已知密钥的整串替换（含 JSON 转义 / URL 编码变体）、``Authorization`` 头、
``api_key=`` 键值对、URL userinfo、截断上限、非字符串输入，以及 ``extract_reason`` 的
"从任意畸形正文里挖可读原因"的规则。

所有断言都只依赖 ``app.providers.redact`` 的公开契约，不 mock 内部函数。
"""

import json

import httpx
import pytest

from app.providers import redact
from app.providers.redact import MASK

#: 一个形状真实（够长、不可猜）的密钥：整串替换与路径段掩码都靠它。
SECRET = "sk-live-9f2c4a1b7d8e3f5061728394"
#: 另一个独立密钥，用来验证多密钥同时生效。
OTHER_SECRET = "tp-8a1b2c3d4e5f60718293a4b5c6"

#: 纯字母数字的不透明串（路径段规则认得的那种形状）。
OPAQUE_TOKEN = "abcdefghijklmnopqrstuvwx1234567890"

#: 「像凭据但没进 secrets 列表」的长串：查询参数名规则必须靠自己把它洗掉，
#: 不能指望整串密钥替换顺手代劳（否则用例测的是 secrets，不是参数名规则）。
UNLISTED_CREDENTIAL = "zz7f4c2b9e1a8d6053f7c1b4e8a2d690"


# --------------------------------------------------------------------------- #
# 1. 形态一：查询参数 ?token=xxx / &key=xxx
# --------------------------------------------------------------------------- #


def test_query_token_is_masked():
    text = "GET https://api.example.com/v1/images?token=abc123SECRETVALUE&size=large"
    out = redact.redact(text, secrets=[SECRET])
    assert "abc123SECRETVALUE" not in out
    assert "?token=" + MASK in out
    # 路径本身保留，方便排障
    assert "api.example.com/v1/images" in out


def test_query_key_is_masked():
    text = "POST /v1/generate?key=sk-abc123&model=flux"
    out = redact.redact(text, secrets=[SECRET])
    assert "sk-abc123" not in out
    assert "?key=" + MASK in out


def test_query_value_on_second_and_later_params_is_masked():
    """``&`` 开头的参数同样要遮（不只看第一个）。"""
    text = "https://h/v1?page=1&api_key=TOPSECRET123&sig=deadbeef"
    out = redact.redact(text, secrets=[SECRET])
    assert "TOPSECRET123" not in out
    assert "deadbeef" not in out
    assert out.count(MASK) >= 2


def test_empty_query_value_does_not_break_redaction():
    assert redact.redact("https://h/v1?token=", secrets=[SECRET]) == "https://h/v1?token=" + MASK


# --------------------------------------------------------------------------- #
# 1b. 查询参数只洗凭据那一个：非敏感参数值必须原样保留
#
# 上游网关常把原因写在查询参数里（``302 …?error=invalid_api_key``、
# ``?code=rate_limit_exceeded&retry=30``）。无差别地把所有查询值换成 MASK，
# 会让 message「看起来正常但什么都看不出来」，等于换个入口回到不可读状态。
# 下面每条都**双向断言**：该洗的必须洗掉，该留的一个字都不许少。
# --------------------------------------------------------------------------- #


def test_non_sensitive_query_values_survive_but_token_is_masked():
    """``?code=rate_limit_exceeded&retry=30`` 保留，同一条里的 ``&token=`` 要洗。"""
    text = (
        "https://api.example.com/v1/t?code=rate_limit_exceeded&retry=30"
        f"&token={SECRET} got 429"
    )
    out = redact.error_message(text, secrets=[SECRET])
    assert "rate_limit_exceeded" in out
    assert "retry=30" in out
    assert "got 429" in out
    assert SECRET not in out
    assert f"&token={MASK}" in out
    # 同上：换成没进 secrets 的凭据形状长串，也必须靠参数名规则洗掉
    plain = redact.redact(f"https://h/v1/t?token={UNLISTED_CREDENTIAL}&code=ok", secrets=[])
    assert UNLISTED_CREDENTIAL not in plain
    assert "code=ok" in plain


def test_error_query_value_survives_but_api_key_is_masked():
    """``?error=invalid_model&model=flux`` 保留，同一条里的 ``&api_key=`` 要洗。"""
    text = f"https://api.example.com/v1/t?error=invalid_model&model=flux&api_key={SECRET} got 400"
    out = redact.error_message(text, secrets=[SECRET])
    assert "invalid_model" in out
    assert "model=flux" in out
    assert "got 400" in out
    assert SECRET not in out
    assert f"&api_key={MASK}" in out
    plain = redact.redact(f"https://h/v1/t?api_key={UNLISTED_CREDENTIAL}&error=ok", secrets=[])
    assert UNLISTED_CREDENTIAL not in plain
    assert "error=ok" in plain


def test_trace_and_msg_query_values_survive_but_signature_is_masked():
    """``?trace=abc123&msg=bad+request`` 保留，同一条里的 ``&signature=`` 要洗。"""
    text = f"https://api.example.com/v1/t?trace=abc123&msg=bad+request&signature={SECRET} failed"
    out = redact.error_message(text, secrets=[SECRET])
    assert "abc123" in out
    assert "bad+request" in out
    assert "failed" in out
    assert SECRET not in out
    assert f"&signature={MASK}" in out
    # signature 是长词，别名表里的短写 sig 也要独立成立（不靠 secrets 代劳）
    plain = redact.redact(f"https://h/v1/t?sig={UNLISTED_CREDENTIAL}&trace=abc123", secrets=[])
    assert UNLISTED_CREDENTIAL not in plain
    assert "trace=abc123" in plain


@pytest.mark.parametrize(
    "name", ["token", "api_key", "apikey", "api-key", "access_token", "secret", "signature",
             "sig", "sign", "key", "password", "pwd", "passwd", "auth", "session", "sessionid",
             "credential", "Authorization"]
)
def test_credential_looking_query_names_are_masked(name):
    """名字像凭据的查询参数一律洗值（含 ``?sig=`` / ``?key=`` 这类缩写）。

    刻意用**不在 secrets 列表里**的值：否则整串密钥替换会替这里把活干完，
    这条用例就变成了「secrets 生效」的重复覆盖，删掉别名表也不会红（变异测试查出来的坑）。
    """
    unlisted = UNLISTED_CREDENTIAL
    out = redact.redact(f"https://h/v1?{name}={unlisted}&size=large", secrets=[])
    assert unlisted not in out
    assert MASK in out
    assert "size=large" in out


@pytest.mark.parametrize(
    "name", ["code", "error", "retry", "model", "size", "trace", "msg", "page", "task_id", "status"]
)
def test_plain_query_names_are_never_masked(name):
    """诊断用的普通参数名一律不动（这是本轮 QA 抓到的过宽正则的正面保护）。"""
    text = f"https://h/v1/t?{name}=invalid_model&retry=30"
    assert redact.redact(text, secrets=[SECRET]) == text


# --------------------------------------------------------------------------- #
# 2. 形态二：路径段 /path/<token>/
# --------------------------------------------------------------------------- #


def test_opaque_path_segment_is_masked():
    """没有键名可依的路径段凭据：靠"不透明串"形状识别。"""
    text = f"GET https://api.example.com/v1/{OPAQUE_TOKEN}/images -> 401"
    out = redact.redact(text, secrets=[SECRET])
    assert OPAQUE_TOKEN not in out
    assert f"https://api.example.com/v1/{MASK}/images" in out


def test_sk_prefixed_path_segment_is_masked():
    token = "sk-" + "abcdefghijklmnopqrstuvwx"  # sk- + 24 位纯字母数字
    text = f"https://api.example.com/v1/{token}/result"
    out = redact.redact(text, secrets=[SECRET])
    assert token not in out
    assert f"/v1/{MASK}/result" in out


def test_known_secret_in_path_segment_is_masked_even_with_hyphen():
    """已知密钥出现在路径段时必须按整串命中（哪怕它带连字符，形状规则不认）。"""
    text = f"download failed: https://cdn.example.com/files/{SECRET}/out.png"
    out = redact.redact(text, secrets=[SECRET])
    assert SECRET not in out
    assert f"https://cdn.example.com/files/{MASK}/out.png" in out


def test_bare_absolute_path_segment_is_masked():
    """有些日志只有绝对路径，没有 scheme。"""
    text = f"open /srv/keys/{OPAQUE_TOKEN}/cert.pem failed"
    out = redact.redact(text, secrets=[SECRET])
    assert OPAQUE_TOKEN not in out
    assert f"/srv/keys/{MASK}/cert.pem" in out


def test_human_readable_and_short_segments_are_preserved():
    """误伤检查：UUID、slug、短 ID 不该被抹——否则日志没法排查。"""
    uuid_segment = "inv_8f14e45f-ceea-467a-9c1a-0a1b2c3d4e5f"
    text = f"https://h/v1/{uuid_segment}/image-generation/run?x=1"
    out = redact.redact(text, secrets=[SECRET])
    assert uuid_segment in out
    assert "image-generation" in out


def test_multiple_secrets_are_all_masked():
    text = f"https://h/v1/{SECRET}/x and {OTHER_SECRET} and /v1/{OPAQUE_TOKEN}/y"
    out = redact.redact(text, secrets=[SECRET, OTHER_SECRET])
    for needle in (SECRET, OTHER_SECRET, OPAQUE_TOKEN):
        assert needle not in out


# --------------------------------------------------------------------------- #
# 3. Authorization 头 / 键值对 / userinfo
# --------------------------------------------------------------------------- #


def test_bearer_header_is_masked():
    out = redact.redact(f"upstream rejected Bearer {SECRET} for model flux")
    assert SECRET not in out
    assert "Bearer " + MASK in out


def test_authorization_header_is_fully_masked():
    """带 ``Authorization:`` 前缀时键值对规则会连方案名一起遮——仍然不漏，只是更狠。"""
    out = redact.redact(f"Authorization: Bearer {SECRET}")
    assert SECRET not in out
    assert "Bearer" not in out
    assert out.startswith("Authorization: ")


def test_basic_header_is_masked():
    out = redact.redact("Authorization: Basic dXNlcjpwYXNzd29yZA==")
    assert "dXNlcjpwYXNzd29yZA==" not in out


def test_key_value_assignment_is_masked():
    out = redact.redact(f'payload {{"api_key": "{SECRET}", "model": "flux"}}')
    assert SECRET not in out
    assert "flux" in out  # 非凭据字段保留


def test_url_userinfo_is_masked():
    out = redact.redact("https://alice:hunter2@api.example.com/v1/images")
    assert "hunter2" not in out
    assert f"https://{MASK}@api.example.com/v1/images" in out


# --------------------------------------------------------------------------- #
# 4. 已知密钥的变体形态（JSON 转义 / URL 编码 / Bearer 前缀）
# --------------------------------------------------------------------------- #


def test_json_escaped_secret_is_masked():
    secret = 'sk-"quoted"\\slash'
    text = json.dumps({"error": f"bad key {secret}"})
    out = redact.redact(text, secrets=[secret])
    assert "quoted" not in out


def test_url_encoded_secret_is_masked():
    secret = "sk-a+b/c=d"
    from urllib.parse import quote

    text = f"https://h/v1?token={quote(secret, safe='')}"
    out = redact.redact(text, secrets=[secret])
    assert quote(secret, safe="") not in out


def test_bearer_prefixed_secret_config_is_split():
    """配置里常写成 ``"Bearer sk-xxx"``：token 部分也要能命中。"""
    out = redact.redact("upstream said: bad sk-abcdef123456", secrets=["Bearer sk-abcdef123456"])
    assert "sk-abcdef123456" not in out


def test_short_secrets_are_ignored_to_avoid_massacring_text():
    """短串不参与整串替换，否则 ``secrets=["a"]`` 会把正文毁掉。"""
    out = redact.redact("aaa banana", secrets=["a"])
    assert out == "aaa banana"


# --------------------------------------------------------------------------- #
# 5. 边界：截断 / 非字符串 / 空 / 幂等
# --------------------------------------------------------------------------- #


def test_message_is_truncated_to_limit():
    out = redact.redact("x" * 5000, limit=100)
    assert len(out) == 100


def test_default_limit_matches_contract():
    assert redact.MAX_MESSAGE_CHARS == 4000
    assert len(redact.redact("y" * 5000)) == 4000


@pytest.mark.parametrize("value", [None, 0, 3.5, True, b"bytes body"])
def test_non_string_input_never_raises(value):
    out = redact.redact(value)
    assert isinstance(out, str)


def test_empty_input_returns_empty():
    assert redact.redact("") == ""
    assert redact.redact(None) == ""


def test_redaction_is_idempotent():
    once = redact.redact(f"https://h/v1?token={SECRET} Bearer {SECRET}", secrets=[SECRET])
    twice = redact.redact(once, secrets=[SECRET])
    assert once == twice


def test_redaction_keeps_chinese_text_intact():
    text = f"生成失败：余额不足 Bearer {SECRET}"
    out = redact.redact(text, secrets=[SECRET])
    assert "生成失败：余额不足" in out
    assert SECRET not in out


def test_secrets_from_config_walks_nested_structure():
    config = {
        "provider": {
            "api_key": SECRET,
            "nested": [{"access_token": OTHER_SECRET}, {"model": "flux"}],
        },
        "site": {"name": "work5"},
    }
    found = redact.secrets_from_config(config)
    assert SECRET in found
    assert OTHER_SECRET in found
    assert "flux" not in found
    assert "work5" not in found


def test_secrets_from_config_respects_depth_cap():
    node: dict = {"api_key": SECRET}
    for _ in range(10):
        node = {"child": node}
    assert redact.secrets_from_config(node) == []


# --------------------------------------------------------------------------- #
# 6. extract_reason：从畸形正文里挖可读原因
# --------------------------------------------------------------------------- #


def test_extract_reason_plain_string():
    assert redact.extract_reason("  boom  ") == "boom"


def test_extract_reason_nested_json_string():
    """网关常把 JSON 再包一层字符串。"""
    body = json.dumps({"error": {"message": "model overloaded"}})
    assert redact.extract_reason(body) == "model overloaded"


def test_extract_reason_html_is_discarded():
    assert redact.extract_reason("<!DOCTYPE html><html><body>502</body></html>") == ""
    assert redact.extract_reason("<html><body>x</body></html>") == ""


def test_extract_reason_list_is_joined_and_deduped():
    value = [{"message": "a"}, {"message": "b"}, {"message": "a"}]
    assert redact.extract_reason(value) == "a；b"


def test_extract_reason_uses_fixed_key_priority():
    """键序固定：``failReason`` 优先于 ``error``，``error`` 优先于 ``message``。"""
    value = {"message": "third", "error": "second", "failReason": "first"}
    assert redact.extract_reason(value).splitlines() == ["first", "second", "third"]


def test_extract_reason_object_only_keys_need_object_or_array():
    """``data``/``task`` 是标量时不硬挖（否则会把无关数字当原因）。"""
    assert redact.extract_reason({"data": 12345}) == ""
    assert redact.extract_reason({"data": {"message": "real reason"}}) == "real reason"


def test_extract_reason_handles_none_and_bytes():
    assert redact.extract_reason(None) == ""
    assert redact.extract_reason(b" \xe4\xb8\xad boom") .endswith("boom")


def test_extract_reason_depth_cap_returns_empty():
    node: dict = {"message": "deep"}
    for _ in range(10):
        node = {"error": node}
    assert redact.extract_reason(node) == ""


# --------------------------------------------------------------------------- #
# 7. error_message：一步到位（提取 + 脱敏 + 截断）
# --------------------------------------------------------------------------- #


def test_error_message_accepts_httpx_response_json():
    resp = httpx.Response(
        400,
        json={"error": {"message": f"invalid api key {SECRET}", "type": "auth"}},
    )
    out = redact.error_message(resp, secrets=[SECRET])
    assert out == "invalid api key " + MASK


def test_error_message_falls_back_to_response_text():
    resp = httpx.Response(502, text=f"upstream panic token={SECRET}")
    out = redact.error_message(resp, secrets=[SECRET], limit=200)
    assert SECRET not in out
    assert "upstream panic" in out


def test_error_message_accepts_exception():
    exc = RuntimeError(f"connect failed for Bearer {SECRET}")
    out = redact.error_message(exc, secrets=[SECRET], limit=200)
    assert SECRET not in out
    assert "connect failed" in out


def test_error_message_accepts_bytes_and_plain_str():
    assert redact.error_message(b"plain bytes boom") == "plain bytes boom"
    assert redact.error_message("plain str boom") == "plain str boom"


def test_error_message_html_response_yields_empty():
    """HTML 错误页 → 空串（调用方据此走兜底文案）。"""
    resp = httpx.Response(500, text="<html><body>internal error</body></html>")
    assert redact.error_message(resp, limit=200) == ""


def test_error_message_masks_path_segment_credential():
    """主用例：路径段里的 token 走 error_message 也一样被遮。"""
    resp = httpx.Response(401, text=f"GET https://api.example.com/v1/{SECRET}/images rejected")
    out = redact.error_message(resp, secrets=[SECRET])
    assert SECRET not in out
    assert MASK in out


# --------------------------------------------------------------------------- #
# 8. 语义保真：脱敏只洗凭据，不许把上游要传达的意思洗掉
#
# §4.5-③ 的核心约束：用户必须能看懂"余额不足""参数不支持""内容违规"这些原文，
# 否则他会以为是我们这边故障。所以脱敏只允许动**凭据形状的子串**，
# 普通错误文案必须逐字保留；结果也不许退化成空串或固定兜底文案。
# --------------------------------------------------------------------------- #

#: 这些是上游真正想告诉用户的话，一个词都不许少。
PLAIN_MESSAGES = (
    "bad request: model not found",
    "bad",
    "invalid api key",
    "insufficient balance",
    "balance not enough",
    "content policy violation",
    "unsupported parameter: seed",
    "upstream returned 500 server error",
    "任务失败：参数 bad 不支持",
    "余额不足，请充值",
)


@pytest.mark.parametrize("message", PLAIN_MESSAGES)
def test_plain_error_wording_is_preserved_verbatim(message):
    """③ 普通错误文案（含 bad / invalid / insufficient / balance）必须原样保留。"""
    assert redact.redact(message) == message
    assert redact.error_message(message) == message


@pytest.mark.parametrize("message", PLAIN_MESSAGES)
def test_redacted_message_never_degrades(message):
    """④ 脱敏后不得为空串、不得退化成固定文案、不得把整条消息抹掉。"""
    out = redact.redact(message, secrets=[SECRET])
    assert out.strip(), f"{message!r} 被洗成了空串"
    assert out == message, f"{message!r} 被改写成了 {out!r}"
    assert MASK not in out, f"{message!r} 里没有凭据，却被塞了掩码"


def test_query_credential_redaction_keeps_surrounding_text():
    """① 只洗 token 的值，前后的文本一个字符都不动。"""
    text = "upstream 401: token=sk-abc123 denied for model flux"
    assert redact.redact(text) == "upstream 401: token=" + MASK + " denied for model flux"


def test_query_string_credential_keeps_prompt_semantics():
    text = "https://api.test/v1/images?token=sk-abc123&prompt=naked%20woman"
    out = redact.redact(text)
    assert "?token=" + MASK in out
    # 查询值一律遮蔽（宁可多遮），但 URL 与路径必须还在
    assert "https://api.test/v1/images" in out


def test_path_credential_redaction_keeps_surrounding_text():
    """② 只洗那一段路径凭据，前后的路径与状态码都保留。"""
    text = f"POST https://api.test/v1/{SECRET}/images -> 500 server error"
    out = redact.redact(text, secrets=[SECRET])
    assert out == f"POST https://api.test/v1/{MASK}/images -> 500 server error"


def test_opaque_path_credential_keeps_surrounding_text():
    text = f"GET https://api.test/v1/{OPAQUE_TOKEN}/result -> bad gateway"
    out = redact.redact(text)
    assert out == f"GET https://api.test/v1/{MASK}/result -> bad gateway"


def test_dashscope_output_envelope_reason_is_extracted():
    """上游把原因藏在 ``{"output": {... "message": ...}}`` 信封里时也要挖出来。"""
    body = {"output": {"task_status": "FAILED", "message": "bad"}}
    assert redact.extract_reason(body) == "bad"
    assert redact.error_message(body) == "bad"
