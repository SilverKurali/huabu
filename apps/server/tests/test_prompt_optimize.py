"""提示词优化：成功、空 prompt、无模型、上游失败。"""

from fastapi import HTTPException

from app.routers import prompt as prompt_mod


def _register(client, account):
    client.post("/api/auth/register", json={"account": account, "password": "secret123"})
    token = client.post(
        "/api/auth/login", json={"account": account, "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


class FakeResult:
    def __init__(self, status, text=None, error_code=None):
        self.status = status
        self.text = text
        self.error_code = error_code


class FakeProvider:
    def __init__(self, result):
        self._result = result
        self.last_prompt = None

    def generate_text(self, model, prompt):
        self.last_prompt = prompt
        return self._result


class FakeModel:
    def __init__(self, id="m1"):
        self.id = id
        self.kind = "text"
        self.enabled = True


def test_optimize_success(auth_headers, client, monkeypatch):
    monkeypatch.setattr(prompt_mod, "_resolve_text_model", lambda s, mid: FakeModel("m1"))
    monkeypatch.setattr(
        prompt_mod, "_generate_text",
        lambda s, m, p: FakeResult("succeeded", "一只橘猫坐在窗台上，暖黄夕阳光"),
    )

    r = client.post("/api/prompt/optimize", json={"prompt": "一只猫"}, headers=auth_headers)
    assert r.status_code == 200
    assert r.json()["optimized"] == "一只橘猫坐在窗台上，暖黄夕阳光"


def test_empty_prompt_rejected(auth_headers, client):
    assert client.post("/api/prompt/optimize", json={"prompt": "  "}, headers=auth_headers).status_code == 422


def test_upstream_failure(auth_headers, client, monkeypatch):
    monkeypatch.setattr(prompt_mod, "_resolve_text_model", lambda s, mid: FakeModel("m1"))
    monkeypatch.setattr(
        prompt_mod, "_generate_text", lambda s, m, p: FakeResult("failed", error_code="upstream_error")
    )
    r = client.post("/api/prompt/optimize", json={"prompt": "x"}, headers=auth_headers)
    assert r.status_code == 502
    assert r.json()["code"] == "upstream_error"


def test_no_text_model(auth_headers, client, monkeypatch):
    def raise_no_model(_s, _mid):
        raise HTTPException(status_code=400, detail={"code": "no_text_model", "message": "没有文本模型"})

    monkeypatch.setattr(prompt_mod, "_resolve_text_model", raise_no_model)
    assert client.post("/api/prompt/optimize", json={"prompt": "x"}, headers=auth_headers).status_code == 400
