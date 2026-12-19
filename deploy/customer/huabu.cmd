@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
docker info >nul 2>&1
if errorlevel 1 goto engine_error
docker compose version >nul 2>&1
if errorlevel 1 goto engine_error
if "%HUABU_PROJECT_PREFIX%"=="" set "HUABU_PROJECT_PREFIX=huabu"
set "action=%~1"
if "%action%"=="" set "action=demo"
if "%action%"=="stop-demo" goto stop_demo
if "%action%"=="stop-production" goto stop_production
if "%action%"=="create-admin" goto create_admin
if "%action%"=="status" goto status
if "%action%"=="demo" goto load_image
if "%action%"=="production" goto load_image
echo 用法：huabu.cmd demo^|production^|create-admin^|stop-demo^|stop-production^|status
goto failed
:load_image
docker image inspect localhost/huabu-server:0.2.0 >nul 2>&1
if not errorlevel 1 goto image_ready
docker load -i server-image.tar.gz
if errorlevel 1 goto failed
:image_ready
if "%action%"=="production" goto production
docker compose -p "%HUABU_PROJECT_PREFIX%-demo" -f compose.demo.yml up -d --wait --wait-timeout 90
if errorlevel 1 goto failed
docker compose -p "%HUABU_PROJECT_PREFIX%-demo" -f compose.demo.yml exec -T server python /delivery/demo/runtime.py credentials
if errorlevel 1 goto failed
echo 演示后台：http://127.0.0.1:8000/admin
echo 客户端服务器地址：http://127.0.0.1:8000
goto done
:production
if not exist config mkdir config
docker run --rm -v "%CD%\config:/bundle-config:Z" -v "%CD%\support:/delivery:ro,z" localhost/huabu-server:0.2.0 python /delivery/configure.py
if errorlevel 1 goto failed
docker compose --env-file config/server.env -p "%HUABU_PROJECT_PREFIX%-production" -f compose.production.yml up -d --wait --wait-timeout 90
if errorlevel 1 goto failed
echo 正式服务已启动，首次请运行 huabu.cmd create-admin。默认后台 http://127.0.0.1:8001/admin
goto done
:create_admin
docker compose --env-file config/server.env -p "%HUABU_PROJECT_PREFIX%-production" -f compose.production.yml exec server python -m app.create_admin --account admin
if errorlevel 1 goto failed
goto done
:stop_demo
docker compose -p "%HUABU_PROJECT_PREFIX%-demo" -f compose.demo.yml stop
if errorlevel 1 goto failed
goto done
:stop_production
docker compose --env-file config/server.env -p "%HUABU_PROJECT_PREFIX%-production" -f compose.production.yml stop
if errorlevel 1 goto failed
goto done
:status
docker compose -p "%HUABU_PROJECT_PREFIX%-demo" -f compose.demo.yml ps
if errorlevel 1 goto failed
if exist config\server.env docker compose --env-file config/server.env -p "%HUABU_PROJECT_PREFIX%-production" -f compose.production.yml ps
goto done
:engine_error
echo 请先安装并启动 Docker Desktop，使用 Linux containers，并确认 docker compose 可用。
:failed
echo 启动未完成，请保留上面的错误信息。现有数据没有被此脚本删除。
pause
exit /b 1
:done
pause
exit /b 0
