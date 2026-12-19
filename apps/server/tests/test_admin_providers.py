"""供应商管理端点的回归（2026-11-06 实测新增）。"""

import pytest
from sqlalchemy import select

from app.models import Model, Provider, ProviderKey, User


@pytest.fixture(autouse=True)
def fk_on(session_factory):
    """与生产 engine 同口径打开外键（本模块测的就是外键删除顺序）。

    全局开会让历史 fixture 的孤儿行（tasks 引用不存在的 canvas）炸掉，
    所以只在这里开：删供应商前必须先清 Key 池，否则 FOREIGN KEY 500
    （2026-11-06 实测抓到）。
    """
    from sqlalchemy import event

    from app.db import engine as prod_engine  # noqa: F401  确保模块已载入

    event.listens_for(session_factory().get_bind(), "connect")(
        lambda dbapi_conn, _: dbapi_conn.cursor().execute("PRAGMA foreign_keys=ON")
    )


@pytest.fixture()
def admin_headers(client, session_factory):
    client.post("/api/auth/register", json={"account": "root", "password": "secret123"})
    with session_factory() as s:
        u = s.query(User).filter(User.account == "root").one()
        u.role = "admin"
        s.commit()
    token = client.post(
        "/api/auth/login", json={"account": "root", "password": "secret123"}
    ).json()["token"]
    return {"Authorization": f"Bearer {token}"}




def test_delete_provider_removes_its_keys(client, admin_headers, session_factory):
    """带 Key 的供应商必须能删（2026-11-06 实测抓到 FOREIGN KEY 500）。"""
    with session_factory() as s:
        p = Provider(name="待删", adapter="chat_completions",
                     base_url="http://127.0.0.1:9/v1", api_key="sk-del-000000")
        s.add(p)
        s.flush()
        s.add(ProviderKey(provider_id=p.id, name="k1", api_key="sk-del-000001"))
        s.commit()
        pid = p.id
    r = client.delete(f"/api/admin/providers/{pid}", headers=admin_headers)
    assert r.status_code == 204, r.text
    with session_factory() as s:
        assert s.get(Provider, pid) is None
        assert list(s.scalars(select(ProviderKey).where(ProviderKey.provider_id == pid))) == []


def test_backfill_model_params_only_fills_null_generation_models(client, admin_headers, session_factory):
    """R90 补漏：一键回填只补 supported_params 为 NULL 的生成模型。

    - 图片/视频按模型名自动匹配出比例/分辨率（视频加时长）；
    - 文本/音频/语音识别无可调参数 → 空 dict（表示"明确无参数"）；
    - 媒体编辑能力行（media_operation 非空）不动；
    - 已手动填过的行不覆盖。
    """
    with session_factory() as s:
        p = Provider(name="回填测试", adapter="chat_completions",
                     base_url="http://127.0.0.1:9/v1", api_key="sk-bf-000000")
        s.add(p)
        s.flush()
        s.add_all([
            Model(id="seedream-4", provider="回填测试", provider_id=p.id,
                  display_name="图", kind="image", credit_rate=10),
            Model(id="agnes-video-25-flash", provider="回填测试", provider_id=p.id,
                  display_name="视频", kind="video", credit_rate=60),
            Model(id="gpt-5", provider="回填测试", provider_id=p.id,
                  display_name="文本", kind="text", credit_rate=2),
            # 已手动填过：回填不能覆盖
            Model(id="flux-2", provider="回填测试", provider_id=p.id,
                  display_name="手动", kind="image", credit_rate=10,
                  supported_params={"ratios": ["1:1"], "resolutions": [512], "durations": []}),
            # 媒体编辑能力行：不走生成参数，必须保持 NULL
            Model(id="matting-sam", provider="回填测试", provider_id=p.id,
                  display_name="抠图", kind="image", credit_rate=10,
                  media_operation="matting"),
        ])
        s.commit()

    r = client.post("/api/admin/models/backfill-params", headers=admin_headers)
    assert r.status_code == 200, r.text
    assert r.json()["updated"] == 3

    with session_factory() as s:
        def params(model_id):
            return s.scalar(select(Model).where(Model.id == model_id)).supported_params

        assert params("seedream-4")["resolutions"] == [1024, 1280, 1536, 2048]
        assert params("seedream-4")["durations"] == []
        assert params("agnes-video-25-flash")["durations"] == [4, 8, 12]
        assert params("gpt-5") == {}
        assert params("flux-2") == {"ratios": ["1:1"], "resolutions": [512], "durations": []}
        assert params("matting-sam") is None

    # 幂等：第二次再跑没有可回填的行
    r2 = client.post("/api/admin/models/backfill-params", headers=admin_headers)
    assert r2.status_code == 200, r2.text
    assert r2.json()["updated"] == 0
