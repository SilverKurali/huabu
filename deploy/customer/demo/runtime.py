"""Explicit offline demo entrypoint. Production never imports this module."""
from __future__ import annotations

import ipaddress
import json
import os
from pathlib import Path
import secrets
import socket
import sys


def prepare_data(root: Path) -> dict:
    root = Path(root)
    if root.is_symlink():
        raise RuntimeError('演示数据目录不能是符号链接')
    root.mkdir(parents=True, exist_ok=True)
    marker = root / 'demo-state.json'
    if marker.is_symlink() or (root / 'demo.db').is_symlink():
        raise RuntimeError('拒绝通过符号链接读取演示配置或数据库')
    if marker.exists():
        state = json.loads(marker.read_text())
        if (state.get('kind') != 'huabu-local-demo/1'
                or not isinstance(state.get('jwt_secret'), str)
                or len(state['jwt_secret']) < 48
                or not isinstance(state.get('password'), str)
                or len(state['password']) < 16):
            raise RuntimeError('数据目录不属于本演示包，拒绝修改')
        return state
    entries = list(root.iterdir())
    # A fresh named volume copies /data/assets from the image. Only that empty
    # directory is legitimate first-boot content; never adopt existing media.
    if any(entry.name != 'assets' or entry.is_symlink() or not entry.is_dir()
           or any(entry.iterdir()) for entry in entries):
        raise RuntimeError('演示首次启动必须使用全新数据卷；不会覆盖现有数据库')
    state = {'kind': 'huabu-local-demo/1', 'jwt_secret': secrets.token_urlsafe(48),
             'password': secrets.token_urlsafe(18)}
    with os.fdopen(os.open(marker, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as stream:
        json.dump(state, stream)
        stream.flush()
        os.fsync(stream.fileno())
    return state


def install_network_guard() -> None:
    def denied(*_args, **_kwargs):
        raise RuntimeError('演示模式禁止出站网络；仅提供离线模拟结果')
    original_lookup = socket.getaddrinfo

    def local_lookup(host, *args, **kwargs):
        if host not in (None, 'localhost', b'localhost'):
            try:
                ipaddress.ip_address(host.decode() if isinstance(host, bytes) else host)
            except ValueError:
                return denied()
        return original_lookup(host, *args, **kwargs)

    socket.create_connection = denied
    socket.socket.connect = denied
    socket.socket.connect_ex = denied
    socket.getaddrinfo = local_lookup


def configure(root: Path, state: dict) -> None:
    # Override any inherited environment before importing the application settings.
    os.environ.update(
        DATABASE_URL='sqlite:///' + str(root / 'demo.db'), ASSET_DIR=str(root / 'assets'),
        JWT_SECRET=state['jwt_secret'], PUBLIC_REGISTRATION_ENABLED='false',
        PROVIDER_API_KEY='', AGNES_API_KEY='',
        CORS_ORIGINS='app://huabu,http://127.0.0.1:8000,http://localhost:8000',
        JOB_IDLE_SLEEP_SECONDS='0.2', JOB_RECOVER_INTERVAL_SECONDS='2',
    )
    sys.path.insert(0, str(Path.cwd()))


def seed_demo(state: dict) -> None:
    from sqlalchemy import select
    from app import main as _main  # registers all schema tables before ensure_schema
    from app.db import SessionLocal
    from app.schema_init import ensure_schema
    from app.models import AppSetting, Canvas, CanvasEdge, CanvasNode, Model, Project, User
    from app.ledger import adjust
    from app.security import hash_password

    ensure_schema()
    with SessionLocal() as session:
        if session.scalar(select(User.id).limit(1)) is not None:
            return  # Never refill wallets or reset edited examples on restart.
        accounts = []
        for name, role in [('admin', 'admin'), ('demo', 'user')]:
            user = User(account=name, role=role, password_hash=hash_password(state['password']), credits=0)
            session.add(user)
            session.flush()
            adjust(session, user, 1000, 'demo-initial', str(user.id))
            accounts.append(user)
        labels = {'text': '文本', 'image': '图片', 'video': '视频', 'audio': '配音', 'transcribe': '转写'}
        models = {}
        for kind, label in labels.items():
            model = Model(id='demo-' + kind, provider='offline-mock',
                          display_name='离线模拟' + label + '（非真实模型）', kind=kind,
                          credit_rate=1, is_free=False, cost_unit='per_request',
                          supports_reference=True, supports_image_input=True)
            session.add(model)
            session.flush()
            models[kind] = str(model.uid)
        project = Project(owner_id=accounts[1].id, name='演示模式 · 模拟模型创作流程')
        session.add(project)
        session.flush()
        canvas = Canvas(project_id=project.id, name='模拟文案 → 图片 → 视频',
                        viewport_json=json.dumps({'x': 20, 'y': 40, 'zoom': 0.7}))
        session.add(canvas)
        session.flush()
        for index, kind in enumerate(('text', 'image', 'video')):
            session.add(CanvasNode(id='demo-' + kind, canvas_id=canvas.id, kind=kind,
                title='模拟' + labels[kind], x=40 + index * 460, y=100,
                params_json=json.dumps({'model_id': models[kind], 'prompt': '演示创作：一只小机器人探索城市'}, ensure_ascii=False)))
        session.add_all([
            CanvasEdge(id='demo-text-image', canvas_id=canvas.id, source='demo-text', target='demo-image'),
            CanvasEdge(id='demo-image-video', canvas_id=canvas.id, source='demo-image', target='demo-video'),
            AppSetting(key='feature_video', value='true'),
        ])
        session.commit()


def main() -> int:
    if os.environ.get('HUABU_DEMO_MODE') != '1':
        raise RuntimeError('必须显式启用HUABU_DEMO_MODE=1；此入口不能用于正式环境')
    command = sys.argv[1] if len(sys.argv) > 1 else 'api'
    if command not in ('init', 'api', 'worker', 'credentials'):
        raise RuntimeError('未知演示命令')
    root = Path(os.environ.get('HUABU_DEMO_DATA', '/data')).absolute()
    if command != 'api' and command != 'init' and not (root / 'demo-state.json').is_file():
        raise RuntimeError('先启动演示API以初始化独立数据卷')
    state = prepare_data(root)
    if command == 'credentials':
        print('仅本机演示使用，不适用于正式环境。')
        print('管理后台账号：admin；体验客户端账号：demo')
        print('本机首次启动生成的密码：' + state['password'])
        return 0
    configure(root, state)
    if command in ('api', 'init'):
        seed_demo(state)
    if command == 'init':
        print('演示数据已就绪；重启不会重置账号、余额或画布。')
        return 0
    install_network_guard()
    if command == 'api':
        import uvicorn
        from app.main import app

        @app.get('/api/demo/info')
        def info():
            return {'mode': 'offline-demo', 'outbound': 'disabled', 'real_model': False}

        uvicorn.run(app, host='0.0.0.0', port=8000)
    else:
        import mock_provider
        from app import worker
        from app.queue_worker import main as run_worker
        mock_provider.FIXTURES = Path(__file__).parent / 'fixtures'
        provider = mock_provider.MockProvider(delay_seconds=0.5)

        def only_demo(_session, reference):
            if reference != 'offline-mock':
                raise worker.ProviderUnavailable('演示模式只允许离线模拟模型')
            return provider, None, ''

        worker.self_provider = only_demo
        return run_worker(sys.argv[2:])
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
