#!/usr/bin/env python3
"""Export a frozen image and allowlisted delivery support files; never copy local data."""
import argparse
import gzip
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
TEMPLATE_IMAGE = 'localhost/huabu-server:0.2.0'


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--engine', choices=['podman', 'docker'], default='podman')
    parser.add_argument('--out', required=True)
    args = parser.parse_args()
    commit = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip()
    if subprocess.check_output(['git', 'status', '--porcelain', '--', 'apps/server/app', 'apps/admin', 'deploy/customer', 'scripts/build-customer-server.py'], cwd=ROOT, text=True).strip():
        raise RuntimeError('先提交运行源码和打包脚本再生成交付物')
    image = TEMPLATE_IMAGE + '-' + commit[:12]
    assert re.fullmatch(r'[a-z0-9./:-]+', image)
    subprocess.run([args.engine, 'image', 'inspect', image], check=True, stdout=subprocess.DEVNULL)
    destination = Path(args.out).absolute()
    if destination.exists():
        raise RuntimeError('输出目录已存在，拒绝覆盖可能已使用的客户配置或数据')
    destination.parent.mkdir(parents=True, exist_ok=True)
    stage = Path(tempfile.mkdtemp(prefix='.huabu-server-stage-', dir=destination.parent))
    try:
        for name in ['compose.demo.yml', 'compose.production.yml', 'huabu.sh', 'huabu.cmd', 'README.md']:
            text = (ROOT / 'deploy/customer' / name).read_text()
            text = text.replace(TEMPLATE_IMAGE, image)
            if name.endswith('.cmd'):
                text = text.replace('\n', '\r\n')
            (stage / name).write_bytes(text.encode('utf-8'))
        (stage / 'support/demo/fixtures').mkdir(parents=True)
        (stage / 'config').mkdir()
        for source, target in [
            (ROOT / 'deploy/customer/configure.py', stage / 'support/configure.py'),
            (ROOT / 'deploy/customer/demo/runtime.py', stage / 'support/demo/runtime.py'),
            (ROOT / 'apps/server/scripts/mock_provider.py', stage / 'support/demo/mock_provider.py'),
            (ROOT / 'apps/server/tests/fixtures/mock-video.mp4', stage / 'support/demo/fixtures/mock-video.mp4'),
            (ROOT / 'apps/server/tests/fixtures/mock-audio.mp3', stage / 'support/demo/fixtures/mock-audio.mp3'),
        ]:
            shutil.copyfile(source, target)
        (stage / 'huabu.sh').chmod(0o755)
        command = [args.engine, 'save']
        if args.engine == 'podman':
            command += ['--format', 'docker-archive']
        process = subprocess.Popen(command + [image], stdout=subprocess.PIPE)
        try:
            with (stage / 'server-image.tar.gz').open('wb') as output:
                with gzip.GzipFile(fileobj=output, mode='wb', mtime=0) as compressed:
                    shutil.copyfileobj(process.stdout, compressed)
            process.stdout.close()
            if process.wait(timeout=60) != 0:
                raise RuntimeError('镜像导出失败')
        finally:
            if process.poll() is None:
                process.terminate()
                process.wait(timeout=10)
        inspected = json.loads(subprocess.check_output([args.engine, 'image', 'inspect', image], text=True))[0]
        info = {'kind': 'huabu-fullstack-container-bundle/1', 'commit': commit, 'image': image,
                'imageId': inspected['Id'], 'architecture': inspected['Architecture'],
                'os': inspected['Os'], 'clientSourceCommit': '42ebfff3272ec34c7270748ee29ec8aea5107d0b',
                'nativeWindowsTested': False, 'browserAcceptanceComplete': False}
        (stage / 'build-info.json').write_text(json.dumps(info, ensure_ascii=False, indent=2) + '\n')
        files = sorted(p for p in stage.rglob('*') if p.is_file())
        manifest = [{'path': p.relative_to(stage).as_posix(), 'bytes': p.stat().st_size, 'sha256': digest(p)} for p in files]
        (stage / 'manifest.json').write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + '\n')
        with (stage / 'SHA256SUMS.txt').open('w') as stream:
            for record in manifest:
                stream.write(record['sha256'] + '  ' + record['path'] + '\n')
        stage.rename(destination)
        archive = destination.parent / '画布-0.2.0-服务端与管理后台.zip'
        if archive.exists():
            raise RuntimeError('归档已存在，拒绝覆盖')
        with zipfile.ZipFile(archive, 'w', compression=zipfile.ZIP_STORED) as zipped:
            for path in sorted(destination.rglob('*')):
                if path.is_file():
                    zipped.write(path, Path(destination.name) / path.relative_to(destination))
        print(json.dumps({'directory': str(destination), 'archive': str(archive), 'sha256': digest(archive), **info}, ensure_ascii=False))
    finally:
        if stage.exists():
            shutil.rmtree(stage)


if __name__ == '__main__':
    main()
