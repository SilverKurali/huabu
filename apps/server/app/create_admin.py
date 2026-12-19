"""首个管理员 CLI：``python -m app.create_admin --account admin``。

为什么需要它
------------
``PUBLIC_REGISTRATION_ENABLED`` 生产默认 **false**（公开注册会被人用来刷每日免费
额度），但"注册关掉"不能变成"客户连第一个管理员都建不出来"。所以首个管理员
走这条**本机命令行**路径：不经过 HTTP、不依赖任何前端页面、也不需要先有账号。

安全约束（每条都是有意的）
--------------------------
1. 密码**不接受命令行参数**：``ps``/``/proc/<pid>/cmdline``/shell history/工单
   截图都会泄露它。默认走 ``getpass``（不回显、不落终端记录）；
2. 自动化/测试用 ``--password-stdin`` 显式接缝：从 stdin 读**一行**密码，
   同样不进 argv、不进日志；
3. 全程不打印密码，只打印账号、用户 id 和结论；
4. 目标库只由 ``--database-url`` 或 ``DATABASE_URL`` 给出（与 ``app.migrate``
   同一套解析），不会去连"默认那个真实库"；
5. 目标库由 ``ensure_schema`` 准备：空库建表，旧库自动迁移（复用 ``app.migrate`` 的
   fail-closed 校验 + 备份 + 原子 DDL），坏库/无关库照旧拒绝；
6. 本 CLI 不校验 JWT 密钥：离线/迁移场景不该被运行期配置卡住（启动校验在 API 与
   worker 的运行入口）。

用法::

    sudo /opt/huabu/venv/bin/python -m app.create_admin --account admin
    printf '%s\\n' "$ADMIN_PASSWORD" | ... --account admin --password-stdin   # 仅自动化
"""

from __future__ import annotations

import argparse
import getpass
import sys
import uuid

from sqlalchemy import insert, select

from .migrate import make_engine, resolve_database_url
from .models import User
from .schema_init import ensure_schema
from .security import MAX_PASSWORD_BYTES, hash_password

#: 与 ``schemas.RegisterIn`` 保持一致，避免 CLI 造出登录页拒绝的账号
MIN_PASSWORD_LENGTH = 6
MAX_PASSWORD_LENGTH = 72
MIN_ACCOUNT_LENGTH = 3
MAX_ACCOUNT_LENGTH = 64

PROG = "python -m app.create_admin"


class _PasswordMismatch(Exception):
    """交互两次输入不一致。

    刻意用异常而不是返回字符串哨兵：真实密码完全可能是 "mismatch"，
    用字符串比较会把这种合法输入误判成"不一致"。
    """


def _fail(message: str) -> int:
    print(f"[huabu-create-admin] {message}", file=sys.stderr)
    return 2


def _read_password(from_stdin: bool) -> str | None:
    """读密码。返回 None 表示没读到（空输入）；两次不一致抛 ``_PasswordMismatch``。"""
    if from_stdin:
        line = sys.stdin.readline()
        # 只去掉行尾换行，保留密码里的空格；空行视为未提供
        return line.rstrip("\r\n") or None
    first = getpass.getpass("管理员密码：")
    if not first:
        return None
    second = getpass.getpass("再输一次：")
    if first != second:
        raise _PasswordMismatch
    return first


def create_admin(
    database_url: str | None = None,
    account: str | None = None,
    password: str | None = None,
) -> int:
    """库函数入口（测试直接调）。返回进程退出码。"""
    url = resolve_database_url(database_url)
    engine = make_engine(url)
    try:
        ensure_schema(engine)
        with engine.begin() as connection:
            existing = connection.execute(
                select(User.id).where(User.account == (account or "").strip())
            ).first()
            if existing is not None:
                return _fail(
                    f"账号 {account!r} 已存在：本工具只负责建首个管理员，不做提权。"
                    " 如需把已有账号设为管理员，请在管理后台用户页改角色。"
                )
            user_id = uuid.uuid4()
            connection.execute(
                insert(User.__table__).values(
                    id=user_id,
                    account=(account or "").strip(),
                    password_hash=hash_password(password or ""),
                    role="admin",
                    credits=0,
                    status="active",
                )
            )
        print("[huabu-create-admin] 已创建管理员")
        print(f"  账号：{(account or '').strip()}")
        print(f"  用户 id：{user_id}")
        print("  密码：已按输入写入（此处不回显）")
        print("  下一步：用该账号登录管理后台 /admin")
        return 0
    finally:
        engine.dispose()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog=PROG,
        description="创建首个管理员账号（生产默认关闭公开注册时使用）",
    )
    parser.add_argument("--account", default=None, help="管理员账号名（3-64 字符）")
    parser.add_argument(
        "--password-stdin",
        action="store_true",
        help="从 stdin 读一行密码（自动化/测试接缝；密码绝不走 argv）",
    )
    parser.add_argument(
        "--database-url",
        default=None,
        help="目标库（默认取 DATABASE_URL，其次 ./data/huabu.db）",
    )
    args = parser.parse_args(argv)

    account = (args.account or "").strip()
    if not account:
        try:
            account = input("管理员账号：").strip()
        except EOFError:
            return _fail("没有提供账号（用 --account 指定）")
    if not MIN_ACCOUNT_LENGTH <= len(account) <= MAX_ACCOUNT_LENGTH:
        return _fail(f"账号长度需在 {MIN_ACCOUNT_LENGTH}-{MAX_ACCOUNT_LENGTH} 字符之间")

    try:
        password = _read_password(args.password_stdin)
    except _PasswordMismatch:
        return _fail("两次输入的密码不一致")
    if password is None:
        return _fail("没有读到密码（空输入不被接受）")
    if len(password) < MIN_PASSWORD_LENGTH:
        return _fail(f"密码至少 {MIN_PASSWORD_LENGTH} 个字符")
    if len(password.encode("utf-8")) > MAX_PASSWORD_BYTES:
        # 与 bcrypt 的硬上限一致：按**字节**判，绝不截断
        return _fail(f"密码不能超过 {MAX_PASSWORD_BYTES} 字节（一个汉字占 3 字节）")

    return create_admin(args.database_url, account, password)


if __name__ == "__main__":  # pragma: no cover - 入口
    sys.exit(main())
