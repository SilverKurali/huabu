"""MiniMax 供应商禁止上架 audio 品类模型 + 语音兜底错误文案测试。"""

from sqlalchemy import select

from app.models import Model, Provider, User
from app.providers.minimax import MinimaxProvider


def _admin_headers(client, session_factory):
    client.post("/api/auth/register", json={"account": "root", "password": "secret123"})
    with session_factory() as s:
        u = s.query(User).filter(User.account == "root").one()
        u.role = "admin"
        s.commit()
    token = client.post(
        "/api/auth/login", json={"account": "root", "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}


def _seed_minimax_provider(session_factory) -> str:
    with session_factory() as s:
        p = Provider(
            name="MiniMax 测试",
            adapter="minimax",
            base_url="https://api.minimaxi.com/v1",
            api_key="sk-minimax-000000",
        )
        s.add(p)
        s.commit()
        return str(p.id)


def test_minimax_rejects_audio_model_on_create(client, session_factory):
    headers = _admin_headers(client, session_factory)
    provider_id = _seed_minimax_provider(session_factory)

    r = client.post(
        "/api/admin/models",
        json={
            "id": "speech-02-hd",
            "provider_id": provider_id,
            "display_name": "MiniMax Speech",
            "kind": "audio",
            "credit_rate": 5,
        },
        headers=headers,
    )
    assert r.status_code == 400, r.text
    assert r.json()["code"] == "adapter_kind_unsupported"


def test_minimax_allows_video_and_text_models_on_create(client, session_factory):
    headers = _admin_headers(client, session_factory)
    provider_id = _seed_minimax_provider(session_factory)

    r_video = client.post(
        "/api/admin/models",
        json={
            "id": "MiniMax-Hailuo-02",
            "provider_id": provider_id,
            "display_name": "海螺视频 02",
            "kind": "video",
            "credit_rate": 60,
        },
        headers=headers,
    )
    assert r_video.status_code == 201, r_video.text

    r_text = client.post(
        "/api/admin/models",
        json={
            "id": "MiniMax-Text-01",
            "provider_id": provider_id,
            "display_name": "MiniMax 文本",
            "kind": "text",
            "credit_rate": 2,
        },
        headers=headers,
    )
    assert r_text.status_code == 201, r_text.text


def test_minimax_bulk_skips_audio_and_creates_video(client, session_factory):
    headers = _admin_headers(client, session_factory)
    provider_id = _seed_minimax_provider(session_factory)

    r = client.post(
        "/api/admin/models/bulk",
        json={
            "provider_id": provider_id,
            "models": [
                {
                    "id": "speech-02-turbo",
                    "display_name": "MiniMax Speech Turbo",
                    "kind": "audio",
                    "credit_rate": 5,
                },
                {
                    "id": "MiniMax-Hailuo-02",
                    "display_name": "海螺视频 02",
                    "kind": "video",
                    "credit_rate": 60,
                },
            ],
        },
        headers=headers,
    )
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["created"] == 1
    assert body["skipped"] == 1
    assert [m["id"] for m in body["models"]] == ["MiniMax-Hailuo-02"]

    with session_factory() as s:
        rows = list(s.scalars(select(Model)))
        assert [row.id for row in rows] == ["MiniMax-Hailuo-02"]


def test_minimax_provider_generate_audio_returns_user_friendly_error():
    provider = MinimaxProvider(base_url="https://api.minimaxi.com/v1", api_key="sk-test")
    res = provider.generate_audio(model="speech-02-hd", text="你好")
    assert res.status == "failed"
    assert res.error_code == "provider_unsupported"
    assert "/v1/t2a_v2" not in res.error_message
