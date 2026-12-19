"""独立离线画布验收服务。

cd apps/server && .venv/bin/python scripts/mock_canvas_server.py --port 8011
账号 demo / mock1234。数据放在新的 /tmp/huabu-mock-*，不读取业务 .env。
所有出站 socket 连接被禁止；只有本地浏览器对本服务的入站访问。
"""
import argparse
import json
import os
from pathlib import Path
import socket
import sys
import tempfile

SERVER_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SERVER_ROOT))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8011)
    parser.add_argument("--delay", type=float, default=0, help="每次模拟生成延迟秒数，用于验收运行中刷新恢复")
    args = parser.parse_args()
    data_dir = Path(tempfile.mkdtemp(prefix="huabu-mock-"))
    # 在导入应用前显式覆盖配置，.env 的任何凭据都不能进入模拟服务。
    os.environ.update(DATABASE_URL=f"sqlite:///{data_dir / 'mock.db'}", ASSET_DIR=str(data_dir / "assets"),
                      JWT_SECRET="offline-mock-only-not-for-production-123456", PROVIDER_API_KEY="", AGNES_API_KEY="",
                      CORS_ORIGINS="http://127.0.0.1:5183,http://localhost:5183,http://localhost:5173,http://127.0.0.1:5173")

    import uvicorn
    from app.db import engine, SessionLocal
    from app.main import app
    from app.models import Base, User, Model, Project, Canvas, CanvasNode
    from app.security import hash_password
    import app.worker as worker
    from scripts.mock_provider import MockProvider

    Base.metadata.create_all(engine)
    provider = MockProvider(delay_seconds=args.delay)
    worker.self_provider = lambda *_: (provider, None, "")

    def deny_connection(*_args, **_kwargs):
        raise RuntimeError("离线模拟服务禁止出站网络；请勿在这里调用真实模型")

    socket.create_connection = deny_connection
    socket.socket.connect = deny_connection

    with SessionLocal() as session:
        user = User(account="demo", password_hash=hash_password("mock1234"), credits=1000, role="user")
        session.add(user)
        session.flush()
        labels = {"text": "模拟文本", "image": "模拟图片", "video": "模拟视频", "audio": "模拟配音", "transcribe": "模拟转写"}
        models = {}
        for kind, label in labels.items():
            model = Model(id=f"mock-{kind}", provider="offline-mock", display_name=label + "（离线验收）", kind=kind,
                          credit_rate=0, is_free=True, supports_reference=True, supports_image_input=True)
            session.add(model)
            session.flush()
            models[kind] = str(model.uid)
        project = Project(owner_id=user.id, name="离线模拟验收 · 不调用真实模型")
        session.add(project)
        session.flush()
        canvas = Canvas(project_id=project.id, name="文本 → 图片 → 视频", viewport_json=json.dumps({"x": 30, "y": 50, "zoom": 0.8}))
        session.add(canvas)
        session.flush()
        for index, kind in enumerate(("text", "image", "video")):
            session.add(CanvasNode(id=f"mock-{kind}", canvas_id=canvas.id, kind=kind, title=labels[kind], x=30 + index * 500, y=70,
                                   params_json=json.dumps({"model_id": models[kind], "prompt": "红色苹果的广告文案" if kind == "text" else "正方形广告图" if kind == "image" else "缓慢旋转"})))
        session.commit()

    @app.get("/api/mock/calls")
    def calls():
        return {"mode": "offline-mock", "outbound_network": "disabled", "calls": provider.calls}

    print(f"离线模拟服务：127.0.0.1:{args.port}；demo / mock1234；数据目录：{data_dir}", flush=True)
    uvicorn.run(app, host="127.0.0.1", port=args.port)


if __name__ == "__main__":
    main()
