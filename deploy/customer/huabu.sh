#!/usr/bin/env bash
# Container engine and Compose must already be installed. No host dependencies are installed.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
docker info >/dev/null
docker compose version >/dev/null
project_prefix="${HUABU_PROJECT_PREFIX:-huabu}"
action="${1:-demo}"
case "$action" in
  demo|production|create-admin|stop-demo|stop-production|status) ;;
  *) echo '用法：bash huabu.sh demo|production|create-admin|stop-demo|stop-production|status' >&2; exit 2 ;;
esac
if [[ "$action" == demo || "$action" == production ]]; then
  docker image inspect localhost/huabu-server:0.2.0 >/dev/null 2>&1 || docker load -i server-image.tar.gz
fi
case "$action" in
  demo)
    docker compose -p "${project_prefix}-demo" -f compose.demo.yml up -d --wait --wait-timeout 90
    docker compose -p "${project_prefix}-demo" -f compose.demo.yml exec -T server python /delivery/demo/runtime.py credentials
    echo '演示后台：http://127.0.0.1:8000/admin；客户端服务器地址：http://127.0.0.1:8000'
    ;;
  production)
    mkdir -p config
    [[ ! -L config/server.env ]] || { echo '配置文件不能是符号链接' >&2; exit 2; }
    if [[ ! -e config/server.env ]]; then
      # Host creates the file: works with both rootful and rootless engines.
      # Hard-link publication refuses to overwrite a concurrent initializer.
      umask 077
      config_temp=$(mktemp "$PWD/config/.server-env-XXXXXX")
      trap 'rm -f -- "$config_temp"' EXIT
      docker run --rm -v "$PWD/support:/delivery:ro,z" localhost/huabu-server:0.2.0 python /delivery/configure.py --stdout > "$config_temp"
      ln -- "$config_temp" config/server.env
      rm -- "$config_temp"
      trap - EXIT
    fi
    docker compose --env-file config/server.env -p "${project_prefix}-production" -f compose.production.yml up -d --wait --wait-timeout 90
    echo '正式服务已启动。首次运行请执行 bash huabu.sh create-admin；默认后台 http://127.0.0.1:8001/admin'
    ;;
  create-admin)
    docker compose --env-file config/server.env -p "${project_prefix}-production" -f compose.production.yml exec server python -m app.create_admin --account admin
    ;;
  stop-demo)
    docker compose -p "${project_prefix}-demo" -f compose.demo.yml stop
    ;;
  stop-production)
    docker compose --env-file config/server.env -p "${project_prefix}-production" -f compose.production.yml stop
    ;;
  status)
    docker compose -p "${project_prefix}-demo" -f compose.demo.yml ps
    if [[ -f config/server.env ]]; then docker compose --env-file config/server.env -p "${project_prefix}-production" -f compose.production.yml ps; fi
    ;;
esac
