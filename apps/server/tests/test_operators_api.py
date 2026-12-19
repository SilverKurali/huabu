"""算子报价查询接口（GET /api/operators）契约测试。"""

from app.operators import OPERATORS


def test_list_operators_requires_auth(client):
    resp = client.get("/api/operators")
    assert resp.status_code == 401


def test_list_operators_matches_server_catalog(client, auth_headers):
    resp = client.get("/api/operators", headers=auth_headers)
    assert resp.status_code == 200
    expected = [
        {"key": key, "label": spec["label"], "credit_rate": int(spec["credit_rate"])}
        for key, spec in OPERATORS.items()
    ]
    assert resp.json() == expected
