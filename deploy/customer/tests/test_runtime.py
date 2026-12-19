"""Bundle entrypoints must preserve customer data and never use paid providers in demo."""
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys

import pytest

ROOT = Path(__file__).resolve().parents[3]
RUNTIME = ROOT / 'deploy/customer/demo/runtime.py'


def runtime():
    spec = importlib.util.spec_from_file_location('delivery_runtime', RUNTIME)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_restart_keeps_random_credentials_and_session_secret(tmp_path):
    module = runtime()
    first = module.prepare_data(tmp_path)
    again = module.prepare_data(tmp_path)
    other = module.prepare_data(tmp_path / 'other')
    assert first == again
    assert len(first['jwt_secret']) >= 48
    assert first['jwt_secret'] != other['jwt_secret']
    assert first['password'] != other['password']
    assert len(first['password']) >= 16


def test_unmarked_existing_database_is_preserved_and_rejected(tmp_path):
    db = tmp_path / 'demo.db'
    db.write_bytes(b'customer-data-must-not-be-opened-or-replaced')
    before = db.read_bytes()
    with pytest.raises(RuntimeError):
        runtime().prepare_data(tmp_path)
    assert db.read_bytes() == before
    assert not (tmp_path / 'demo-state.json').exists()


def test_unrecognized_existing_data_is_not_turned_into_demo(tmp_path):
    (tmp_path / 'huabu.db').write_bytes(b'production')
    with pytest.raises(RuntimeError):
        runtime().prepare_data(tmp_path)
    assert (tmp_path / 'huabu.db').read_bytes() == b'production'


def test_image_initialized_empty_asset_directory_can_boot(tmp_path):
    (tmp_path / 'assets').mkdir()
    assert runtime().prepare_data(tmp_path)['kind'] == 'huabu-local-demo/1'
    assert (tmp_path / 'assets').is_dir()


def test_existing_asset_is_not_adopted_into_new_demo(tmp_path):
    (tmp_path / 'assets').mkdir()
    media = tmp_path / 'assets/customer.png'
    media.write_bytes(b'preserve-existing-asset')
    with pytest.raises(RuntimeError):
        runtime().prepare_data(tmp_path)
    assert media.read_bytes() == b'preserve-existing-asset'
    assert not (tmp_path / 'demo-state.json').exists()


def test_symlink_state_is_not_overwritten(tmp_path):
    original = tmp_path / 'original'
    original.write_text('keep')
    root = tmp_path / 'demo'
    root.mkdir()
    (root / 'demo-state.json').symlink_to(original)
    with pytest.raises(RuntimeError):
        runtime().prepare_data(root)
    assert original.read_text() == 'keep'


def test_wrong_marker_never_seeds_or_rewrites(tmp_path):
    state = tmp_path / 'demo-state.json'
    state.write_text('{"kind":"other-customer-data"}')
    with pytest.raises(RuntimeError):
        runtime().prepare_data(tmp_path)
    assert state.read_text() == '{"kind":"other-customer-data"}'


def test_demo_rejects_outbound_connect_and_dns_in_child_process():
    code = f'''
import runpy, socket
module = runpy.run_path({str(RUNTIME)!r})
module['install_network_guard']()
for operation in [lambda: socket.create_connection(('127.0.0.1', 9)), lambda: socket.socket().connect_ex(('127.0.0.1', 9)), lambda: socket.getaddrinfo('paid-provider.invalid', 443)]:
    try: operation()
    except RuntimeError: pass
    else: raise AssertionError('outbound operation was allowed')
print('outbound-denied')
'''
    proc = subprocess.run([sys.executable, '-c', code], capture_output=True, text=True, timeout=10)
    assert proc.returncode == 0, proc.stderr
    assert 'outbound-denied' in proc.stdout


def test_demo_initialization_is_atomic_and_idempotent(tmp_path):
    environment = {**os.environ, 'HUABU_DEMO_DATA': str(tmp_path), 'HUABU_DEMO_MODE': '1'}
    command = [sys.executable, str(RUNTIME), 'init']
    proc = subprocess.run(command, cwd=ROOT / 'apps/server', env=environment, capture_output=True, text=True, timeout=20)
    assert proc.returncode == 0, proc.stderr
    db = sqlite3.connect(tmp_path / 'demo.db')
    assert db.execute('SELECT account,role,credits FROM users ORDER BY account').fetchall() == [('admin', 'admin', 1000), ('demo', 'user', 1000)]
    assert db.execute('SELECT count(*) FROM models').fetchone()[0] == 5
    assert db.execute('SELECT count(*) FROM canvas_nodes').fetchone()[0] == 3
    assert db.execute('SELECT count(*) FROM canvas_edges').fetchone()[0] == 2
    assert db.execute('SELECT count(*) FROM ledgers WHERE wallet="paid" AND kind="adjust"').fetchone()[0] == 2
    db.execute('UPDATE users SET credits=777 WHERE account="demo"')
    db.commit()
    state = (tmp_path / 'demo-state.json').read_text()
    again = subprocess.run(command, cwd=ROOT / 'apps/server', env=environment, capture_output=True, text=True, timeout=20)
    assert again.returncode == 0, again.stderr
    assert db.execute('SELECT credits FROM users WHERE account="demo"').fetchone()[0] == 777
    assert db.execute('SELECT count(*) FROM projects').fetchone()[0] == 1
    assert (tmp_path / 'demo-state.json').read_text() == state
    assert json.loads(state)['kind'] == 'huabu-local-demo/1'


def test_demo_requires_explicit_mode_before_writing(tmp_path):
    environment = {**os.environ, 'HUABU_DEMO_DATA': str(tmp_path), 'HUABU_DEMO_MODE': '0'}
    proc = subprocess.run([sys.executable, str(RUNTIME), 'init'], cwd=ROOT / 'apps/server', env=environment, capture_output=True, text=True, timeout=10)
    assert proc.returncode != 0
    assert list(tmp_path.iterdir()) == []


def test_production_config_can_be_generated_without_a_writable_container_bind(tmp_path):
    spec = importlib.util.spec_from_file_location('delivery_configure', ROOT / 'deploy/customer/configure.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    first = dict(line.split('=', 1) for line in module.render_config().splitlines() if line)
    second = dict(line.split('=', 1) for line in module.render_config().splitlines() if line)
    assert len(first['JWT_SECRET']) >= 48
    assert first['JWT_SECRET'] != second['JWT_SECRET']
    assert first['PUBLIC_REGISTRATION_ENABLED'] == 'false'
    module.initialize(tmp_path)
    saved = (tmp_path / 'server.env').read_bytes()
    module.initialize(tmp_path)
    assert (tmp_path / 'server.env').read_bytes() == saved
