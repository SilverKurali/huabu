"""接口文档默认关闭 + 后台安全响应头。

两条都是「不需要改业务代码、只需要别把门开着」的事，所以各配一组断言：

1. ``/docs``、``/redoc``、``/openapi.json`` 默认**不存在**（不需要登录就能拿到全部
   路由与字段，等于把攻击面地图送出去）；需要时用 ``API_DOCS_ENABLED=1`` 打开。
2. ``/admin`` 的响应必须带 ``X-Frame-Options: DENY`` 与 ``Content-Security-Policy:
   frame-ancestors 'none'``（防点击劫持）以及 ``Referrer-Policy: no-referrer``
   （防后台 URL 里的 id 通过 Referer 泄漏）；全站都要有 ``nosniff``。
"""

from __future__ import annotations

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.main import app, docs_paths


def _client() -> TestClient:
    return TestClient(app)


def test_docs_paths_default_off() -> None:
    """不给开关时必须三个都是 None —— 这是 `api_docs_enabled` 默认 False 的落点。"""
    assert docs_paths(False) == {"docs_url": None, "redoc_url": None, "openapi_url": None}


def test_docs_paths_can_be_enabled() -> None:
    """联调时能打开，且三件套齐全（少了 openapi_url 时 Swagger UI 会白屏）。"""
    assert docs_paths(True) == {"docs_url": "/docs", "redoc_url": "/redoc", "openapi_url": "/openapi.json"}


def test_running_app_does_not_serve_docs() -> None:
    """真正在跑的 app（默认配置）不许响应这三个路径。"""
    client = _client()
    for path in ("/docs", "/redoc", "/openapi.json"):
        assert client.get(path).status_code == 404, f"{path} 仍然可访问"


def test_fresh_app_with_docs_enabled_serves_them() -> None:
    """开着的时候确实能拿到 schema（证明开关不是"假装关掉"）。"""
    enabled = FastAPI(**docs_paths(True))
    client = TestClient(enabled)
    assert client.get("/openapi.json").status_code == 200
    assert client.get("/docs").status_code == 200


def test_admin_html_carries_clickjacking_and_referrer_headers() -> None:
    """后台任意页面（含 SPA 兜底路由）都要带那三件头。"""
    client = _client()
    resp = client.get("/admin")
    assert resp.status_code == 200
    assert resp.headers["x-frame-options"] == "DENY"
    assert "frame-ancestors 'none'" in resp.headers["content-security-policy"]
    assert resp.headers["referrer-policy"] == "no-referrer"
    assert resp.headers["x-content-type-options"] == "nosniff"


def test_admin_deep_link_also_carries_headers() -> None:
    """SPA 深链接走的是同一个兜底路由，头不能只在 /admin 根路径上。"""
    client = _client()
    resp = client.get("/admin/some/deep/link")
    assert resp.status_code == 200
    assert resp.headers["x-frame-options"] == "DENY"


def test_api_responses_stay_framable_but_get_nosniff() -> None:
    """API 不该被嵌 iframe 规则误伤（它本来也不该被嵌），但 nosniff 要全站生效。"""
    client = _client()
    resp = client.get("/api/health")
    assert resp.status_code == 200
    assert resp.headers["x-content-type-options"] == "nosniff"
    assert "x-frame-options" not in resp.headers


def test_lookalike_path_is_not_treated_as_admin() -> None:
    """``/administrator`` 不是后台路径 —— 前缀匹配必须按路径段，不能按字符串。"""
    client = _client()
    resp = client.get("/administrator")
    assert "x-frame-options" not in resp.headers
