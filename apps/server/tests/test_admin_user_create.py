"""管理员开号 + 首个管理员 CLI 的回归。

背景：公开注册生产默认关闭（防止刷每日免费额度）。关掉之后，客户必须还有两条
建号路径：
1. 管理后台「创建用户」（``POST /api/admin/users``，仅管理员，只能建普通用户）；
2. 本机 CLI ``python -m app.create_admin``（首个管理员，密码走 getpass 或
   ``--password-stdin`` 接缝，绝不进 argv/日志）。

这里全部用临时 SQLite 文件与内存库，不读 .env、不连真实库。
"""

import io
import sys

import pytest
from sqlalchemy import select

from app.config import settings
from app.create_admin import main as create_admin_main
from app.migrate import make_engine
from app.models import User
from app.security import hash_password, verify_password


def _make_admin(session_factory, account="root", password="AdminPass123"):
    with session_factory() as session:
        admin = User(
            account=account,
            password_hash=hash_password(password),
            role="admin",
            status="active",
            credits=0,
        )
        session.add(admin)
        session.commit()
        return admin.id


def _login(client, account, password):
    return client.post("/api/auth/login", json={"account": account, "password": password})


# ---------------- 管理后台开号 ----------------


def test_admin_creates_normal_user_without_phantom_credits(client, session_factory):
    """开号固定 0 余额：付费积分只能走 grantCredits（有 adjust 流水）。"""
    from app.models import Ledger

    _make_admin(session_factory)
    token = _login(client, "root", "AdminPass123").json()["token"]
    res = client.post(
        "/api/admin/users",
        headers={"Authorization": f"Bearer {token}"},
        # 即使客户端硬塞 credits，也不能变成无来源余额
        json={"account": "creator01", "password": "creator-pass", "credits": 30},
    )
    assert res.status_code == 201, res.text
    body = res.json()
    assert body["account"] == "creator01"
    assert body["role"] == "user"  # 开号不能一步造管理员
    assert body["credits"] == 0
    assert body["status"] == "active"

    with session_factory() as session:
        user = session.scalar(select(User).where(User.account == "creator01"))
        rows = session.scalars(select(Ledger).where(Ledger.user_id == user.id)).all()
    assert user.credits == 0
    # 只断言**付费**钱包没有流水。免费钱包在 07:00 之后会被服务端自动物化成一条
    # ``free_grant``（当日常规发放）——那是合法流水，既不是付费余额，也不能删掉，
    # 否则测试会在"07:00 前后"给出不同结论（凌晨跑绿、白天跑红）。
    paid_rows = [row for row in rows if row.wallet == "paid"]
    assert paid_rows == [], "开号不该产生付费流水；付费余额只能来自 grantCredits 的 adjust"
    assert {(row.wallet, row.kind) for row in rows} <= {("free", "free_grant")}

    # 开出来的号能直接登录
    login = _login(client, "creator01", "creator-pass")
    assert login.status_code == 200
    assert login.json()["user"]["credits"] == 0


def test_admin_create_then_grant_credits_is_ledger_backed(client, session_factory):
    """正确路径：先开 0 余额账号，再用既有 grantCredits 发积分（有流水）。"""
    from app.models import Ledger

    _make_admin(session_factory)
    token = _login(client, "root", "AdminPass123").json()["token"]
    headers = {"Authorization": f"Bearer {token}"}
    created = client.post(
        "/api/admin/users", headers=headers, json={"account": "ledger01", "password": "pass1234"}
    ).json()
    granted = client.post(
        f"/api/admin/users/{created['id']}/credits", headers=headers, json={"amount": 30}
    )
    assert granted.status_code == 200, granted.text
    assert granted.json()["credits"] == 30
    with session_factory() as session:
        user = session.scalar(select(User).where(User.account == "ledger01"))
        paid_kinds = [
            row.kind
            for row in session.scalars(
                select(Ledger).where(Ledger.user_id == user.id, Ledger.wallet == "paid")
            )
        ]
    assert user.credits == 30
    assert "adjust" in paid_kinds, "发积分必须留下付费钱包的 adjust 流水"


def test_admin_create_user_requires_admin(client, session_factory, auth_headers):
    res = client.post(
        "/api/admin/users",
        headers=auth_headers,
        json={"account": "sneaky", "password": "whatever"},
    )
    assert res.status_code == 403


def test_admin_create_user_requires_login(client):
    res = client.post("/api/admin/users", json={"account": "sneaky", "password": "whatever"})
    assert res.status_code == 401


def test_admin_create_user_rejects_duplicate(client, session_factory, auth_headers):
    _make_admin(session_factory)
    token = _login(client, "root", "AdminPass123").json()["token"]
    headers = {"Authorization": f"Bearer {token}"}
    assert (
        client.post(
            "/api/admin/users", headers=headers, json={"account": "dup01", "password": "pass1234"}
        ).status_code
        == 201
    )
    again = client.post(
        "/api/admin/users", headers=headers, json={"account": "dup01", "password": "pass1234"}
    )
    assert again.status_code == 400
    assert again.json()["code"] == "account_exists"
    # 公开注册同名冲突的码保持一致（客户端只有一套处理）
    assert client.post("/api/auth/register", json={"account": "dup01", "password": "pass1234"}).json()[
        "code"
    ] == "account_exists"


def test_admin_create_user_validates_password_length(client, session_factory):
    _make_admin(session_factory)
    token = _login(client, "root", "AdminPass123").json()["token"]
    res = client.post(
        "/api/admin/users",
        headers={"Authorization": f"Bearer {token}"},
        json={"account": "shortpw", "password": "123"},
    )
    assert res.status_code == 422


def test_admin_can_create_user_while_public_registration_closed(
    client, session_factory, monkeypatch
):
    monkeypatch.setattr(settings, "public_registration_enabled", False)
    _make_admin(session_factory)
    token = _login(client, "root", "AdminPass123").json()["token"]
    res = client.post(
        "/api/admin/users",
        headers={"Authorization": f"Bearer {token}"},
        json={"account": "closed-ok", "password": "pass1234"},
    )
    assert res.status_code == 201, res.text
    # 公开注册仍然关着：客户不能自助建号，但管理员开的号能用
    assert client.post(
        "/api/auth/register", json={"account": "selfserve", "password": "pass1234"}
    ).json()["code"] == "registration_disabled"
    assert _login(client, "closed-ok", "pass1234").status_code == 200


# ---------------- 首个管理员 CLI ----------------


def _db_url(tmp_path):
    return f"sqlite:///{tmp_path / 'cli.db'}"


def test_cli_creates_first_admin_from_stdin_seam(tmp_path, monkeypatch, capsys):
    url = _db_url(tmp_path)
    password = "stdin-secret-9f2a"
    monkeypatch.setattr(sys, "stdin", io.StringIO(password + "\n"))
    code = create_admin_main(["--account", "root", "--password-stdin", "--database-url", url])
    assert code == 0
    out = capsys.readouterr()
    # 密码绝不回显（stdout/stderr 都不许出现）
    assert password not in out.out and password not in out.err

    engine = make_engine(url)
    try:
        with engine.connect() as connection:
            row = connection.execute(select(User).where(User.account == "root")).first()
        assert row is not None
        assert row.role == "admin"
        assert verify_password(password, row.password_hash)
    finally:
        engine.dispose()


def test_cli_refuses_existing_account_without_touching_it(tmp_path, monkeypatch, capsys):
    url = _db_url(tmp_path)
    monkeypatch.setattr(sys, "stdin", io.StringIO("first-pass\n"))
    assert create_admin_main(["--account", "root", "--password-stdin", "--database-url", url]) == 0

    monkeypatch.setattr(sys, "stdin", io.StringIO("second-pass\n"))
    code = create_admin_main(["--account", "root", "--password-stdin", "--database-url", url])
    assert code == 2
    assert "已存在" in capsys.readouterr().err

    engine = make_engine(url)
    try:
        with engine.connect() as connection:
            row = connection.execute(select(User).where(User.account == "root")).first()
        assert verify_password("first-pass", row.password_hash)  # 旧密码没被改
    finally:
        engine.dispose()


def test_cli_interactive_getpass_path(tmp_path, monkeypatch, capsys):
    url = _db_url(tmp_path)
    answers = iter(["typed-pass", "typed-pass"])
    monkeypatch.setattr("app.create_admin.getpass.getpass", lambda *_a, **_k: next(answers))
    code = create_admin_main(["--account", "root", "--database-url", url])
    assert code == 0
    assert "typed-pass" not in capsys.readouterr().out


def test_cli_interactive_password_mismatch_creates_nothing(tmp_path, monkeypatch, capsys):
    url = _db_url(tmp_path)
    answers = iter(["aaaaaa", "bbbbbb"])
    monkeypatch.setattr("app.create_admin.getpass.getpass", lambda *_a, **_k: next(answers))
    code = create_admin_main(["--account", "root", "--database-url", url])
    assert code == 2
    assert "不一致" in capsys.readouterr().err
    # 连库文件都不该被创建（读密码/校验在开库之前）
    assert not (tmp_path / "cli.db").exists()


def test_cli_rejects_short_password_and_bad_account(tmp_path, monkeypatch, capsys):
    url = _db_url(tmp_path)
    monkeypatch.setattr(sys, "stdin", io.StringIO("123\n"))
    assert create_admin_main(["--account", "root", "--password-stdin", "--database-url", url]) == 2
    assert "至少" in capsys.readouterr().err

    monkeypatch.setattr(sys, "stdin", io.StringIO("long-enough-pass\n"))
    assert create_admin_main(["--account", "ab", "--password-stdin", "--database-url", url]) == 2


def test_cli_password_never_appears_in_argv(tmp_path, monkeypatch, capsys):
    """硬性约束：命令行里不存在 --password 选项，密码只能走 getpass/stdin。"""
    import argparse

    url = _db_url(tmp_path)
    with pytest.raises(SystemExit):
        create_admin_main(["--password", "oops-in-argv", "--database-url", url])
    # argparse 会把未知参数判成错误并退出 2
    assert "unrecognized arguments" in capsys.readouterr().err
    assert argparse  # 保持 import 使用，说明这是"选项不存在"而不是拼错


# ---------------- 定向复核：长度按字节、哨兵不能吃掉合法密码 ----------------


def test_cli_accepts_password_literally_named_mismatch(tmp_path, monkeypatch, capsys):
    """真实密码可以正好是 "mismatch"：不能用字符串哨兵判"两次不一致"。"""
    url = _db_url(tmp_path)
    monkeypatch.setattr(sys, "stdin", io.StringIO("mismatch\n"))
    assert create_admin_main(["--account", "root", "--password-stdin", "--database-url", url]) == 0
    engine = make_engine(url)
    try:
        with engine.connect() as connection:
            row = connection.execute(select(User).where(User.account == "root")).first()
        assert verify_password("mismatch", row.password_hash)
    finally:
        engine.dispose()


def test_cli_interactive_literal_mismatch_twice_is_accepted(tmp_path, monkeypatch, capsys):
    url = _db_url(tmp_path)
    answers = iter(["mismatch", "mismatch"])
    monkeypatch.setattr("app.create_admin.getpass.getpass", lambda *_a, **_k: next(answers))
    assert create_admin_main(["--account", "root", "--database-url", url]) == 0
    engine = make_engine(url)
    try:
        with engine.connect() as connection:
            row = connection.execute(select(User).where(User.account == "root")).first()
        assert verify_password("mismatch", row.password_hash)
    finally:
        engine.dispose()


def test_cli_rejects_password_over_bcrypt_byte_limit(tmp_path, monkeypatch, capsys):
    """bcrypt 的上限是 72 **字节**：24 个汉字 = 72 字节可以，25 个 = 75 字节拒绝。"""
    url = _db_url(tmp_path)
    ok_password = "汉" * 24
    monkeypatch.setattr(sys, "stdin", io.StringIO(ok_password + "\n"))
    assert create_admin_main(["--account", "root", "--password-stdin", "--database-url", url]) == 0

    url2 = f"sqlite:///{tmp_path / 'cli2.db'}"
    too_long = "汉" * 25
    monkeypatch.setattr(sys, "stdin", io.StringIO(too_long + "\n"))
    assert create_admin_main(["--account", "root", "--password-stdin", "--database-url", url2]) == 2
    err = capsys.readouterr().err
    assert "字节" in err
    assert too_long not in err
    assert not (tmp_path / "cli2.db").exists()


def test_admin_create_user_rejects_password_over_bcrypt_bytes(client, session_factory):
    _make_admin(session_factory)
    token = _login(client, "root", "AdminPass123").json()["token"]
    res = client.post(
        "/api/admin/users",
        headers={"Authorization": f"Bearer {token}"},
        json={"account": "cjkcrate", "password": "汉" * 25},  # 75 字节
    )
    assert res.status_code == 400, res.text
    assert res.json()["code"] == "password_too_long"
    assert "汉" * 25 not in res.text
