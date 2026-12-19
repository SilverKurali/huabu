"""供应商实价对账契约（第二轮：``app/pricing.py`` 的 ``reconcile_quote`` 可执行版本）。

契约来源：``docs/plans/team-brief-2026-11-15.md`` §4.5-②。

四条硬事实：

1. **绝不阻断下单**：``reconcile_quote`` / ``provider_balance`` 永远不抛异常，拿不到就
   返回 ``no_remote`` / ``None``；供应商没实现可选能力也一样。
2. **显著偏离必须可观测**：实价 ≥ 本地估价 2 倍时记 ``warning``（不是 debug、不是 info），
   日志里带倍数、两侧金额、原始 ``price``/``unit``/``currency`` 与模型名，供运维核对价目表。
3. **不能比就不猜**：币种/单位不认识（如 ``credits``）只记 debug 并给 ``not_comparable``，
   绝不把不可比的东西算成 match。
4. **可换算才比**：美元按 ``USD_CNY`` 折成元；``PriceQuote.amount`` 优先，没有就从
   ``price`` 串里抠第一个数字。
"""

import json
import logging

import pytest

from app import pricing
from app.providers import base
from app.providers.base import PriceQuote, PriceRequest

REQUEST = PriceRequest(kind="image", model="flux-dev", size="1024x1024")

#: 一条够长、不可猜的假密钥（本文件不校验脱敏，只确保没被当成价格）。
API_KEY = "sk-test-0123456789abcdef"


class _FakeResponse:
    def __init__(self, payload, status_code: int = 200):
        self._payload = payload
        self.status_code = status_code
        self.text = payload if isinstance(payload, str) else json.dumps(payload)

    def json(self):
        if isinstance(self._payload, Exception):
            raise self._payload
        return self._payload


class _FakeClient:
    """最小 httpx.Client 替身：只实现 ``get`` + 上下文管理，记录调用。"""

    def __init__(self, handler, calls: list):
        self._handler = handler
        self._calls = calls

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        return False

    def get(self, url, headers=None, **_kwargs):
        self._calls.append({"url": url, "headers": headers or {}})
        return self._handler(url)

    def post(self, url, headers=None, **_kwargs):  # pragma: no cover - 本文件不用
        self._calls.append({"url": url, "headers": headers or {}})
        return self._handler(url)


def _install_http(monkeypatch, module, handler) -> list:
    calls: list = []
    monkeypatch.setattr(
        module.httpx, "Client", lambda **_kwargs: _FakeClient(handler, calls), raising=True
    )
    return calls


class _BareProvider:
    """只实现生成、没有任何可选能力的老适配器。"""

    name = "bare"


class _PriceProvider(_BareProvider):
    def __init__(self, quote):
        self._quote = quote

    def get_price(self, request):
        if isinstance(self._quote, Exception):
            raise self._quote
        return self._quote


# --------------------------------------------------------------------------- #
# 1. 显著偏离：实价 ≥ 本地 2 倍要 warning
# --------------------------------------------------------------------------- #


def test_divergent_quote_logs_warning(caplog):
    """实价 1 USD(=7.2 元) 对本地 3.6 元 = 2.0 倍 → divergent + WARNING。"""
    provider = _PriceProvider(
        PriceQuote(price="$1/次", amount=1.0, unit="per_call", currency="USD")
    )
    with caplog.at_level(logging.WARNING, logger="app.pricing"):
        check = pricing.reconcile_quote(provider, REQUEST, local_yuan=3.6)

    assert check.verdict == "divergent"
    assert check.ratio == pytest.approx(2.0)
    assert check.remote_yuan == pytest.approx(7.2)
    assert "3.6000" in check.message and "2.00 倍" in check.message

    warnings = [r for r in caplog.records if r.levelno == logging.WARNING]
    assert len(warnings) == 1, caplog.records
    text = warnings[0].getMessage()
    assert "显著高于本地估价" in text
    assert "2.00x" in text
    assert "remote=7.2000 元" in text
    assert "local=3.6000 元" in text
    assert "$1/次" in text  # 原始价目串
    assert "per_call" in text and "USD" in text
    assert "flux-dev" in text  # 模型名，运维据此定位价目表条目


def test_divergent_threshold_is_two_times():
    """1.99 倍不算 divergent（不能天天误报），2.0 倍正正好要报。"""
    below = _PriceProvider(PriceQuote(price="1.99", amount=1.99, currency="CNY"))
    assert pricing.reconcile_quote(below, REQUEST, local_yuan=1.0).verdict == "remote_higher"
    at = _PriceProvider(PriceQuote(price="2", amount=2.0, currency="CNY"))
    assert pricing.reconcile_quote(at, REQUEST, local_yuan=1.0).verdict == "divergent"


def test_divergent_custom_ratio():
    provider = _PriceProvider(PriceQuote(price="5", amount=5.0, currency="CNY"))
    check = pricing.reconcile_quote(provider, REQUEST, local_yuan=1.0, divergent_ratio=5.0)
    assert check.verdict == "divergent"
    assert check.ratio == pytest.approx(5.0)


def test_divergent_uses_injected_logger():
    """允许注入 logger（便于把对账写进独立通道），注入后不再用模块 logger。"""
    records: list[str] = []
    collector = logging.Logger("test.reconcile")
    collector.warning = lambda msg, *a, **_k: records.append(msg % a if a else msg)  # type: ignore[method-assign]
    provider = _PriceProvider(PriceQuote(price="9", amount=9.0, currency="CNY"))
    check = pricing.reconcile_quote(provider, REQUEST, local_yuan=1.0, logger=collector)
    assert check.verdict == "divergent"
    assert records and "显著高于本地估价" in records[0]


# --------------------------------------------------------------------------- #
# 2. 其它结论：match / remote_lower / remote_higher
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize(
    "remote, local, expected",
    [
        (1.0, 1.0, "match"),
        (1.2, 1.0, "match"),  # +20% 以内算一致
        (0.8, 1.0, "match"),
        (1.21, 1.0, "remote_higher"),
        (1.9, 1.0, "remote_higher"),
        (0.5, 1.0, "remote_lower"),  # 恰好一半：也算显著便宜
        (0.1, 1.0, "remote_lower"),
    ],
)
def test_verdict_matrix(remote, local, expected):
    provider = _PriceProvider(PriceQuote(price=str(remote), amount=remote, currency="CNY"))
    assert pricing.reconcile_quote(provider, REQUEST, local_yuan=local).verdict == expected


def test_lower_verdict_does_not_warn(caplog):
    provider = _PriceProvider(PriceQuote(price="0.1", amount=0.1, currency="CNY"))
    with caplog.at_level(logging.WARNING, logger="app.pricing"):
        check = pricing.reconcile_quote(provider, REQUEST, local_yuan=10.0)
    assert check.verdict == "remote_lower"
    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []


# --------------------------------------------------------------------------- #
# 3. 拿不到 / 比不了：一律降级，绝不抛
# --------------------------------------------------------------------------- #


def test_provider_without_price_capability_is_no_remote():
    check = pricing.reconcile_quote(_BareProvider(), REQUEST, local_yuan=1.0)
    assert check.verdict == "no_remote"
    assert check.remote is None
    assert check.local_yuan == 1.0


def test_provider_returning_none_is_no_remote():
    check = pricing.reconcile_quote(_PriceProvider(None), REQUEST, local_yuan=1.0)
    assert check.verdict == "no_remote"


def test_provider_raising_never_breaks_the_caller():
    """供应商接口炸了也只能降级：对账绝不能把下单流程带崩。"""
    check = pricing.reconcile_quote(_PriceProvider(RuntimeError("boom")), REQUEST, local_yuan=1.0)
    assert check.verdict == "no_remote"


def test_unknown_currency_is_not_comparable_and_logs_debug(caplog):
    provider = _PriceProvider(
        PriceQuote(price="100 credits", amount=100.0, unit="credit", currency="credits")
    )
    with caplog.at_level(logging.DEBUG, logger="app.pricing"):
        check = pricing.reconcile_quote(provider, REQUEST, local_yuan=1.0)
    assert check.verdict == "not_comparable"
    assert check.remote is not None  # 原始报价保留下来给日志/后台看
    assert check.remote_yuan is None
    assert any("无法换算" in r.getMessage() for r in caplog.records)
    # 不可比不是告警
    assert [r for r in caplog.records if r.levelno >= logging.WARNING] == []


@pytest.mark.parametrize("local", [None, 0, -5])
def test_missing_local_price_is_not_comparable(local):
    provider = _PriceProvider(PriceQuote(price="1", amount=1.0, currency="CNY"))
    check = pricing.reconcile_quote(provider, REQUEST, local_yuan=local)
    assert check.verdict == "not_comparable"
    assert check.remote_yuan == pytest.approx(1.0)


def test_unparseable_price_is_not_comparable():
    provider = _PriceProvider(PriceQuote(price="面议", amount=None, currency="CNY"))
    assert pricing.reconcile_quote(provider, REQUEST, local_yuan=1.0).verdict == "not_comparable"


# --------------------------------------------------------------------------- #
# 4. 换算细节
# --------------------------------------------------------------------------- #


def test_usd_is_converted_with_rate():
    provider = _PriceProvider(PriceQuote(price="$0.1", amount=0.1, currency="usd"))
    check = pricing.reconcile_quote(provider, REQUEST, local_yuan=0.72)
    assert check.remote_yuan == pytest.approx(0.1 * pricing.USD_CNY)
    assert check.verdict == "match"


def test_price_string_is_parsed_when_amount_missing():
    provider = _PriceProvider(PriceQuote(price="0.35 元/张", amount=None, currency="CNY"))
    check = pricing.reconcile_quote(provider, REQUEST, local_yuan=0.35)
    assert check.remote_yuan == pytest.approx(0.35)
    assert check.verdict == "match"


@pytest.mark.parametrize(
    "text, expected", [("0.35 元/张", 0.35), ("$12", 12.0), ("面议", None), ("", None), (None, None)]
)
def test_first_number(text, expected):
    assert pricing._first_number(text) == expected


# --------------------------------------------------------------------------- #
# 5. 真适配器：laozhang 的 get_price / get_balance（off 网，桩掉 httpx）
# --------------------------------------------------------------------------- #


def test_laozhang_get_price_reads_public_price_table(monkeypatch):
    from app.providers import laozhang as laozhang_mod

    payload = {
        "data": [
            {"model_name": "other-model", "model_price": 9},
            {"model_name": "flux-dev", "model_price": 0.35},
        ]
    }
    calls = _install_http(monkeypatch, laozhang_mod, lambda url: _FakeResponse(payload))
    adapter = laozhang_mod.LaozhangProvider(base_url="https://api.test", api_key=API_KEY)

    quote = adapter.get_price(REQUEST)
    assert quote is not None
    assert quote.amount == pytest.approx(0.35)
    assert quote.unit == "per_call"
    assert quote.currency == "USD"
    assert calls[0]["url"] == "https://api.test/api/pricing"
    assert calls[0]["headers"]["Authorization"] == f"Bearer {API_KEY}"

    # 对账链路：供应商实价 0.35 USD ≈ 2.52 元，本地估价 2.6 元 → 一致
    check = pricing.reconcile_quote(adapter, REQUEST, local_yuan=2.6)
    assert check.verdict == "match"


def test_laozhang_get_price_token_billed_model_returns_none(monkeypatch):
    """``model_price`` 为 0 表示按 token 计费：单次价不可比，必须放弃而不是乱报。"""
    from app.providers import laozhang as laozhang_mod

    payload = {"data": [{"model_name": "flux-dev", "model_price": 0}]}
    _install_http(monkeypatch, laozhang_mod, lambda url: _FakeResponse(payload))
    adapter = laozhang_mod.LaozhangProvider(base_url="https://api.test", api_key=API_KEY)
    assert adapter.get_price(REQUEST) is None


def test_laozhang_get_price_survives_http_failure(monkeypatch):
    from app.providers import laozhang as laozhang_mod

    def boom(_url):
        raise RuntimeError("network down")

    _install_http(monkeypatch, laozhang_mod, boom)
    adapter = laozhang_mod.LaozhangProvider(base_url="https://api.test", api_key=API_KEY)
    assert adapter.get_price(REQUEST) is None

    _install_http(monkeypatch, laozhang_mod, lambda url: _FakeResponse({}, status_code=500))
    assert adapter.get_price(REQUEST) is None

    _install_http(monkeypatch, laozhang_mod, lambda url: _FakeResponse({"data": "nope"}))
    assert adapter.get_price(REQUEST) is None


def test_laozhang_get_balance_reads_credit_grants(monkeypatch):
    from app.providers import laozhang as laozhang_mod

    payload = {"total_available": 12.5, "total_granted": 30, "total_used": 17.5}
    calls = _install_http(monkeypatch, laozhang_mod, lambda url: _FakeResponse(payload))
    adapter = laozhang_mod.LaozhangProvider(base_url="https://api.test", api_key=API_KEY)

    balance = adapter.get_balance()
    assert balance is not None
    assert balance.balance == pytest.approx(12.5)
    assert balance.unit == "USD"
    assert balance.total_consumption == pytest.approx(17.5)
    assert balance.total_recharge == pytest.approx(30)
    assert calls[0]["url"] == "https://api.test/dashboard/billing/credit_grants"


def test_laozhang_get_balance_degrades_on_garbage(monkeypatch):
    from app.providers import laozhang as laozhang_mod

    _install_http(monkeypatch, laozhang_mod, lambda url: _FakeResponse({"nothing": 1}))
    adapter = laozhang_mod.LaozhangProvider(base_url="https://api.test", api_key=API_KEY)
    assert adapter.get_balance() is None


def test_optional_capability_detection():
    """``supports_price`` / ``supports_balance`` 只认真的实现了方法的适配器。"""
    assert base.supports_price(_PriceProvider(None)) is True
    assert base.supports_balance(_PriceProvider(None)) is False
    assert base.supports_price(_BareProvider()) is False
    assert base.query_price(_BareProvider(), REQUEST) is None
    assert base.query_balance(_BareProvider()) is None
    assert pricing.provider_balance(_BareProvider()) is None
    assert pricing.provider_balance(_PriceProvider(RuntimeError("x"))) is None
