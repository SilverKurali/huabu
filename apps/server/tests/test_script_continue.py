"""剧本续写：成功、空内容、上游失败。"""

from app.routers import prompt as prompt_mod


class FakeResult:
    def __init__(self, status, text=None, error_code=None):
        self.status = status
        self.text = text
        self.error_code = error_code


class FakeProvider:
    def __init__(self, result):
        self._result = result

    def generate_text(self, model, prompt):
        return self._result


class FakeModel:
    def __init__(self, id="m1"):
        self.id = id
        self.kind = "text"
        self.enabled = True


def _patch(monkeypatch, text):
    monkeypatch.setattr(prompt_mod, "_resolve_text_model", lambda s, mid: FakeModel("m1"))
    monkeypatch.setattr(prompt_mod, "_generate_text", lambda s, m, p: FakeResult("succeeded", text))


def test_continue_success(auth_headers, client, monkeypatch):
    _patch(monkeypatch, "第二场：天台\n她终于说出了真相")
    r = client.post(
        "/api/prompt/expand-script", json={"content": "第一场：雨夜的巷口"}, headers=auth_headers
    )
    assert r.status_code == 200
    assert r.json()["continuation"] == "第二场：天台\n她终于说出了真相"


def test_continue_empty_content(auth_headers, client):
    assert client.post(
        "/api/prompt/expand-script", json={"content": "  "}, headers=auth_headers
    ).status_code == 422


def test_continue_upstream_failure(auth_headers, client, monkeypatch):
    monkeypatch.setattr(prompt_mod, "_resolve_text_model", lambda s, mid: FakeModel("m1"))
    monkeypatch.setattr(
        prompt_mod, "_generate_text",
        lambda s, m, p: FakeResult("failed", error_code="provider_bad_response"),
    )
    r = client.post(
        "/api/prompt/expand-script", json={"content": "第一场"}, headers=auth_headers
    )
    assert r.status_code == 502
