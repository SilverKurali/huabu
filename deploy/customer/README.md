# 画布 0.2.0 · 服务端、管理后台和离线演示

本目录是已经构建好的完整服务包，包含API、管理后台、独立任务worker及运行依赖。另附的两个Windows客户端exe与本目录一起交付。无需客户安装Node、Python或从源码构建。

**运行前提：** Windows电脑需先安装并启动Docker Desktop，使用Linux containers；Linux服务器需Docker Engine及Compose插件。容器引擎不随包安装。Windows系统、WSL/虚拟化要求及Docker Desktop商用适用条件，以[Docker官方安装说明](https://docs.docker.com/desktop/setup/install/windows-install/)为准。Linux见[官方Compose安装说明](https://docs.docker.com/compose/install/linux/)。本包为Linux amd64镜像，不支持ARM或Windows containers模式。

本版仍待最终页面与Windows真机验收，不能把容器命令通过当作Windows GUI已验收。

## Windows：先看产品效果

1. 将整个服务端zip解压到普通本地目录；不要直接在压缩包中运行。
2. 确认Docker Desktop已运行且是Linux containers模式。
3. 双击`huabu.cmd`，默认启动演示。首次会从本地`server-image.tar.gz`导入镜像，不下载模型或运行依赖。
4. 成功后窗口会显示本机生成的密码。浏览器打开`http://127.0.0.1:8000/admin`，账号`admin`，用显示的密码登录。
5. 打开另附Windows客户端，在登录页「服务器设置」填`http://127.0.0.1:8000`。用账号`demo`及同一密码登录。
6. 打开「演示模式 · 模拟模型创作流程」，选择现有文案→图片→视频画布，点顶栏「运行全部」，可看到节点依次完成和生成素材。
7. 可以进入图片编辑台、视频剪辑台编辑生成的合成素材，默认中文；它们属于客户端内置功能。

演示模型返回的是固定合成图片/短视频/音频及模拟文案，**不能代表真实模型画质或速度**。模型列表会显示「离线模拟…（非真实模型）」。演示API和worker禁止出站连接，管理后台的真实供应商测试、管理Agent模型调用也不会连通；需体验真实模型请使用正式部署。

两个演示账号各有1000合成付费积分，按1分/次展示扣款账本；免费积分仍按产品的北京时间规则显示。演示余额与真实钱款无关。提示词包含`[fail]`会模拟失败，可观察报错及退款。重启不重置账号、余额、画布或任务。

## Linux：本机演示

在解压目录执行：

```bash
bash huabu.sh demo
```

地址和账号与上面一致。默认只在服务器自身的127.0.0.1监听；远程体验建议使用SSH本地转发，例如`ssh -L 8000:127.0.0.1:8000 用户@服务器`，再在Windows客户端填`http://127.0.0.1:8000`。

## 正式服务：空库部署

演示与正式使用不同Compose项目、不同命名卷和不同入口。正式服务不包含演示账号、模型、积分或画布，后台已内置在`/admin`；API与worker都必须运行。

Windows命令提示符：

```bat
huabu.cmd production
huabu.cmd create-admin
```

Linux：

```bash
bash huabu.sh production
bash huabu.sh create-admin
```

首次会在`config/server.env`生成随机JWT密钥；以后保留原文件，不会重置。创建管理员使用现有交互CLI，输入密码两次，终端不回显。已有admin账号不会被覆盖。后台默认`http://127.0.0.1:8001/admin`，客户端服务器地址相应填`http://127.0.0.1:8001`。

登录后台后，管理员创建普通账号、配置客户自己的供应商/密钥、上架模型并定价；发积分走后台记账操作。公开注册默认关闭。**此时的真实生成可能产生客户供应商费用**，不使用演示积分结算。

Linux远程正式部署请由管理员配置HTTPS域名和反向代理，代理指向本机8001，保留`CORS_ORIGINS`中的`app://huabu`，如果还有Web域名再添加精确来源。容器内部端口是8000，宿主默认8001；可在`config/server.env`调整`HOST_BIND`和`HOST_PORT`。服务器的非localhost明文HTTP地址可能被桌面安全上下文限制，不建议作为客户正式地址。

## 停止、查看状态和数据

```bash
bash huabu.sh stop-demo
bash huabu.sh stop-production
bash huabu.sh status
```

Windows用相同参数，例如`huabu.cmd stop-demo`。停止不会删除卷；再次启动读取原数据。演示卷为Compose项目`huabu-demo`下的`demo-data`，正式卷为`huabu-production`下的`production-data`。镜像或客户端文件不包含这些运行数据，备份时还需单独备份数据卷和正式配置。

若改演示宿主端口，可在启动前设置环境变量`DEMO_PORT`，脚本末尾打印的默认URL仍需自行改成实际端口。命名项目仅适合单套部署；同机多套请管理员另定Compose项目名、端口和备份策略。

升级已有正式系统必须先停止worker和API、备份，再用新镜像执行显式迁移；**本启动脚本只针对首次安装和相同版本重启，不替客户自动升级旧库**。不要删除卷重建来解决旧schema错误，不要把正式卷挂到演示编排。演示入口会拒绝没有本演示标记的已有数据。

## 故障定位与验证范围

- Docker未启动或Compose不可用：先启动/安装容器运行环境。
- 端口被占用：保留原服务，改本包端口，不要关闭未知进程。
- 任务一直排队：`docker compose -p huabu-demo -f compose.demo.yml ps`确认worker也在运行，查看对应logs。
- 正式服务schema过旧：停止，备份，按版本部署说明显式迁移。
- 查演示密码：`docker compose -p huabu-demo -f compose.demo.yml exec -T server python /delivery/demo/runtime.py credentials`。
- 完整性：`SHA256SUMS.txt`记录包内文件哈希，`manifest.json`包含字节数，`build-info.json`包含冻结源码及镜像ID。

客户端包未签名；Windows原生安装、GUI和卸载清理仍待真机复核。浏览器工具权限受阻期间，不能把HTTP接口和容器运行证据说成页面操作验收。本交付仍标为待验收版本。
