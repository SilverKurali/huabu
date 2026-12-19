#!/usr/bin/env python3
"""Run the actual shipped Linux launcher against disposable demo and production projects.

Requires Docker CLI/Compose and a running Docker-compatible engine. Only the unique
proof projects/volumes created by this invocation are removed. No browser automation.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[1]


def free_port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--archive', required=True)
    parser.add_argument('--json-out', required=True)
    args = parser.parse_args()
    temporary = Path(tempfile.mkdtemp(prefix='huabu-shipped-proof-'))
    prefix = 'huabu-proof-' + secrets.token_hex(5)
    demo_port, production_port = free_port(), free_port()
    while demo_port == production_port:
        production_port = free_port()
    environment = {**os.environ, 'HUABU_PROJECT_PREFIX': prefix,
                   'DEMO_PORT': str(demo_port), 'HOST_PORT': str(production_port)}
    result = {'kind': 'huabu-shipped-fullstack-proof/1', 'checks': [],
              'engine': 'Docker CLI / Compose against engine described by serverVersion',
              'windowsHostTested': False, 'browserTested': False}
    bundle = None

    def command(argv, input=None, timeout=120):
        completed = subprocess.run(argv, cwd=bundle, env=environment, input=input,
                                   capture_output=True, text=True, timeout=timeout)
        if completed.returncode:
            # Do not echo launcher output: it contains disposable local credentials.
            raise RuntimeError(f'Command failed ({completed.returncode}): {argv}; stderr={completed.stderr[-2500:]}')
        return completed.stdout

    def compose(mode, *arguments, input=None):
        argv = ['docker', 'compose']
        if mode == 'production':
            argv += ['--env-file', 'config/server.env']
        return command(argv + ['-p', prefix + '-' + mode, '-f', f'compose.{mode}.yml', *arguments], input=input)

    def http(port, path, token=None, payload=None, method=None, expected=200):
        headers = {'Origin': 'app://huabu'}
        if token:
            headers['Authorization'] = 'Bearer ' + token
        if payload is not None:
            headers['Content-Type'] = 'application/json'
        request = urllib.request.Request(f'http://127.0.0.1:{port}' + path,
            data=json.dumps(payload).encode() if payload is not None else None,
            headers=headers, method=method)
        try:
            response = urllib.request.urlopen(request, timeout=10)
        except urllib.error.HTTPError as exc:
            response = exc
        with response:
            body = response.read()
            assert response.status == expected, (path, response.status, body[:200])
            if expected == 200:
                assert response.headers.get('Access-Control-Allow-Origin') == 'app://huabu'
            return json.loads(body) if 'application/json' in response.headers.get('Content-Type', '') else body

    def check(name, detail):
        result['checks'].append({'name': name, 'pass': True, 'detail': detail})
        print(json.dumps(result['checks'][-1], ensure_ascii=False), flush=True)

    def task(token, node, model, prompt, references=()):
        submitted = http(demo_port, '/api/nodes/' + node + '/generate', token,
            {'model_id': model, 'prompt': prompt, 'reference_asset_ids': list(references)})
        task_id = submitted['task_id']
        return task_id

    def finish(token, task_id, status='succeeded'):
        deadline = time.monotonic() + 25
        while time.monotonic() < deadline:
            record = http(demo_port, '/api/tasks/' + task_id, token)
            if record['status'] in ('succeeded', 'failed'):
                assert record['status'] == status, record
                return record
            time.sleep(0.2)
        raise RuntimeError('task did not finish within 25 seconds: ' + task_id)

    try:
        with zipfile.ZipFile(args.archive) as archive:
            for item in archive.infolist():
                target = (temporary / item.filename).resolve()
                assert target.is_relative_to(temporary.resolve())
            archive.extractall(temporary)
        folders = [p for p in temporary.iterdir() if p.is_dir()]
        assert len(folders) == 1
        bundle = folders[0]
        for item in json.loads((bundle / 'manifest.json').read_text()):
            source = bundle / item['path']
            with source.open('rb') as stream:
                assert hashlib.file_digest(stream, 'sha256').hexdigest() == item['sha256']
        result['bundle'] = json.loads((bundle / 'build-info.json').read_text())
        result['serverVersion'] = command(['docker', 'info', '--format', '{{.ServerVersion}}']).strip()
        result['composeVersion'] = command(['docker', 'compose', 'version', '--short']).strip()
        command(['bash', 'huabu.sh', 'demo'])
        state = json.loads(compose('demo', 'exec', '-T', 'server', 'cat', '/data/demo-state.json'))
        login = http(demo_port, '/api/auth/login', payload={'account': 'demo', 'password': state['password']})
        token = login['token']
        admin = http(demo_port, '/api/auth/login', payload={'account': 'admin', 'password': state['password']})
        assert admin['user']['role'] == 'admin'
        assert http(demo_port, '/api/demo/info') == {'mode': 'offline-demo', 'outbound': 'disabled', 'real_model': False}
        page = http(demo_port, '/admin')
        script = re.search(rb'src="(/admin/assets/[^\"]+\.js)"', page).group(1).decode()
        assert len(http(demo_port, script)) > 1000
        models = {m['kind']: m['uid'] for m in http(demo_port, '/api/models', token)}
        assert set(models) == {'text', 'image', 'video', 'audio', 'transcribe'}
        projects = http(demo_port, '/api/projects', token)
        assert len(projects) == 1
        graph = http(demo_port, '/api/projects/' + projects[0]['id'] + '/canvas', token)
        assert len(graph['nodes']) == 3 and len(graph['edges']) == 2
        check('archive manifest, launcher, admin and CORS', {'modelKinds': list(models), 'initialNodes': 3, 'worker': 'independent compose service'})
        expected_source = {str(p.relative_to(ROOT / 'apps/server')): hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted((ROOT / 'apps/server/app').rglob('*.py'))}
        comparison = "import sys,json,pathlib,hashlib; source=json.load(sys.stdin); bad=[p for p,h in source.items() if hashlib.sha256(pathlib.Path('/app',p).read_bytes()).hexdigest()!=h]; print(json.dumps({'files':len(source),'mismatch':bad})); assert not bad"
        source_result = json.loads(compose('demo', 'exec', '-T', 'server', 'python', '-c', comparison, input=json.dumps(expected_source)))
        check('image contains current production source', source_result)
        invalid = {**graph, 'edges': graph['edges'] + [graph['edges'][0]]}
        http(demo_port, '/api/canvases/' + graph['canvas_id'], token, invalid, method='PUT', expected=400)
        assert http(demo_port, '/api/canvases/' + graph['canvas_id'], token) == graph
        check('duplicate graph rejected before mutation', {'status': 400})
        graph['nodes'] += [
            {'id': 'proof-audio', 'kind': 'audio', 'title': '配音验收', 'x': 100, 'y': 600, 'params': {}},
            {'id': 'proof-transcribe', 'kind': 'transcribe', 'title': '转写验收', 'x': 600, 'y': 600, 'params': {}},
        ]
        http(demo_port, '/api/canvases/' + graph['canvas_id'], token, graph, method='PUT')
        text = finish(token, task(token, 'demo-text', models['text'], '小机器人演示文案'))
        image = finish(token, task(token, 'demo-image', models['image'], '演示图片', [text['asset_id']]))
        video = finish(token, task(token, 'demo-video', models['video'], '演示视频', [image['asset_id']]))
        audio = finish(token, task(token, 'proof-audio', models['audio'], '演示配音', [text['asset_id']]))
        transcription = finish(token, task(token, 'proof-transcribe', models['transcribe'], '演示转写', [audio['asset_id']]))
        text_bytes = http(demo_port, '/api/assets/' + text['asset_id'], token)
        image_bytes = http(demo_port, '/api/assets/' + image['asset_id'], token)
        video_bytes = http(demo_port, '/api/assets/' + video['asset_id'], token)
        audio_bytes = http(demo_port, '/api/assets/' + audio['asset_id'], token)
        assert '模拟' in text_bytes.decode()
        assert image_bytes.startswith(b'\x89PNG\r\n\x1a\n')
        assert video_bytes[4:8] == b'ftyp'
        assert len(audio_bytes) > 100
        assert transcription['asset_id']
        assert http(demo_port, '/api/me', token)['credits'] == 995
        check('five model kinds execute through real API and worker', {'textBytes': len(text_bytes), 'imageBytes': len(image_bytes), 'videoBytes': len(video_bytes), 'audioBytes': len(audio_bytes), 'paidBalance': 995})
        failed = finish(token, task(token, 'demo-text', models['text'], '[fail]'), 'failed')
        assert failed['error_code'] == 'mock_failure'
        assert http(demo_port, '/api/me', token)['credits'] == 995
        check('failed synthetic model refunds', {'balanceAfterRefund': 995})
        compose('demo', 'stop', 'worker')
        pending_id = task(token, 'demo-text', models['text'], '重启继续排队任务')
        assert http(demo_port, '/api/tasks/' + pending_id, token)['status'] == 'pending'
        command(['bash', 'huabu.sh', 'stop-demo'])
        command(['bash', 'huabu.sh', 'demo'])
        again = json.loads(compose('demo', 'exec', '-T', 'server', 'cat', '/data/demo-state.json'))
        assert again == state
        finish(token, pending_id)
        assert http(demo_port, '/api/me', token)['credits'] == 994
        retained = http(demo_port, '/api/canvases/' + graph['canvas_id'], token)
        assert len(retained['nodes']) == 5
        check('stop and restart retain credentials, edits and queued task', {'taskIdPreserved': True, 'paidBalance': 994, 'nodes': 5})
        command(['bash', 'huabu.sh', 'production'])
        counts = json.loads(compose('production', 'exec', '-T', 'server', 'python', '-c', "import sqlite3,json; c=sqlite3.connect('/data/huabu.db'); print(json.dumps({t:c.execute('SELECT count(*) FROM '+t).fetchone()[0] for t in ['users','models','projects','tasks']}))"))
        assert counts == {'users': 0, 'models': 0, 'projects': 0, 'tasks': 0}
        http(production_port, '/admin')
        http(production_port, '/api/demo/info', expected=404)
        production_password = secrets.token_urlsafe(18)
        compose('production', 'exec', '-T', 'server', 'python', '-m', 'app.create_admin', '--account', 'admin', '--password-stdin', input=production_password + '\n')
        formal = http(production_port, '/api/auth/login', payload={'account': 'admin', 'password': production_password})
        assert formal['user']['credits'] == 0
        assert http(production_port, '/api/models', formal['token']) == []
        settings_hash = hashlib.sha256((bundle / 'config/server.env').read_bytes()).hexdigest()
        command(['bash', 'huabu.sh', 'stop-production'])
        command(['bash', 'huabu.sh', 'production'])
        assert hashlib.sha256((bundle / 'config/server.env').read_bytes()).hexdigest() == settings_hash
        assert http(production_port, '/api/me', formal['token'])['credits'] == 0
        check('production is separate empty install with persistent configuration', {'initialCounts': counts, 'adminInitialCredits': 0, 'demoRouteStatus': 404})
        result['ok'] = True
    except BaseException as exc:
        result['ok'] = False
        result['error'] = repr(exc)
        raise
    finally:
        cleanup = []
        if bundle:
            for mode in ['demo', 'production']:
                if mode == 'production' and not (bundle / 'config/server.env').exists():
                    continue
                try:
                    compose(mode, 'down', '-v', '--remove-orphans')
                    cleanup.append(mode)
                except Exception as exc:
                    result.setdefault('cleanupErrors', []).append(str(exc))
        result['proofProjectsRemoved'] = cleanup
        if not result.get('cleanupErrors'):
            shutil.rmtree(temporary)
        Path(args.json_out).write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')


if __name__ == '__main__':
    main()
