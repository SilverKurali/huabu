"""First-install production configuration; never overwrites existing settings."""
import os
from pathlib import Path
import secrets
import sys


def render_config() -> str:
    return '\n'.join([
        'JWT_SECRET=' + secrets.token_urlsafe(48),
        'PUBLIC_REGISTRATION_ENABLED=false',
        'CORS_ORIGINS=app://huabu',
        'HOST_BIND=127.0.0.1',
        'HOST_PORT=8001',
        '',
    ])


def initialize(root: Path) -> bool:
    root.mkdir(parents=True, exist_ok=True)
    target = root / 'server.env'
    if target.is_symlink():
        raise RuntimeError('配置文件不能是符号链接')
    if target.exists():
        print('保留已有正式配置，不重置密钥。')
        return False
    content = render_config()
    with os.fdopen(os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as stream:
        stream.write(content)
        stream.flush()
        os.fsync(stream.fileno())
    print('首次正式配置已生成；请启动服务后创建管理员。')
    return True


if __name__ == '__main__':
    if sys.argv[1:] == ['--stdout']:
        # For a host-side atomic write; caller must redirect, never log this output.
        sys.stdout.write(render_config())
    else:
        initialize(Path('/bundle-config'))
