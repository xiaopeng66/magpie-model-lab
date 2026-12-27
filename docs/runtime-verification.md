# 本地、网页与 Docker 验证

下列检查使用独立的测试目录与合成模型，不需要向真实供应商发送请求。升级前暂停计划、等待活动任务结束，备份插件和完整数据。核对发行包的 SHA-256 后再解压。

## 核对接口与计划

目录内模型有启用的 Key 和对应接口的 HTTP(S) 地址时，插件可直连。多 Key 自动目标优先匹配模型范围，没有匹配项时按配置顺序选择首个可用 Key，固定目标使用所选 Key。直连使用默认 HTTPS 证书校验；为避免 API key 明文传输，远程 HTTP 端点会被拒绝，HTTP 仅允许 `localhost`、`127.0.0.0/8` 和 `[::1]`，远程端点请使用 HTTPS。手动指定的接口保持所选协议，缺少对应直连端点时，允许走网关的标准请求使用同一协议的网关接口，固定的仅直连账号会阻止发送。

直连 Responses、Messages、Gemini 分别支持 Codex、Claude Code、Antigravity。网关与 Chat 使用标准 API，所有目标都只能使用标准 API 时不能选择「按接口匹配」。最大输出填 0 时，Messages 请求包含 `max_tokens: 64000`，其他接口不指定输出上限。供应商仍可能限制或拒绝请求。

发送前核对模型、账号、接口和预估请求数。用本地合成服务测试停止和超时，确认没有新增请求且原连接已关闭。确认暂停计划在重启后仍暂停、已认领时刻不补跑，跨午夜时按账本日期分开核对用量。

Linux 依赖 `util-linux` 的 `flock` 保护结果目录。异常退出后应先核实没有活动写入者，不能手动删除锁文件。GIF 渲染及系统文件操作仅在 Windows 上可用。

崩溃恢复可能只保留较早的 `reserved` 结果快照。此时显示「发送待核对」，诊断中的发送状态为未知；不会根据旧快照认定未发送。已持久化的账本计数继续保留，重开测试前先核对历史和用量。

## 网页版

替换本地插件后，在 PowerShell 运行下列命令。3430 被占用时改用空闲端口。终端输出的完整链接含临时访问参数，仅用于本机浏览器。

```powershell
magpie.com --version
magpie.com plugin list --json
magpie.com web --addr 127.0.0.1:3430 --no-open
```

从网页侧栏进入「模型实验室」，确认页面版本与安装包一致。网页通过宿主代理访问插件，不需要暴露 3489。主页面能打开不代表插件已加载，应完成下表。

| 操作 | 通过条件 |
| --- | --- |
| 鹈鹕动画、模型指纹、糖果测试、自动测试、历史记录 | 五页可切换，本地设置中的每日用量可打开；控制台无模块加载失败，JavaScript 为 200 且类型正确 |
| 搜索、选中模型、刷新目录 | 搜索有效，刷新后保留相同模型账号目标 |
| 展开发送预估 | 接口、通道、客户端、份数、最多请求数明确。有可用 Key 与所选接口 HTTP(S) 地址可直连；其余目标使用网关 |
| 一次短动画测试 | 只点一次开始，进度更新，可播放动画、查看源码和详情，往返历史仍可播放 |
| 原有数据 | 历史、收藏、备注、保护和暂停计划保留，更换客户端不重发已认领分钟 |
| 自动测试 26 个收藏 | 第一页 24 项、第二页 2 项，可往返翻页、保存编辑并重载 |
| 刷新与断线恢复 | 原任务与结果可查，不因刷新多出批次或用量。不确定时先核对历史 |
| 核账 | 直连也增加实验室账本。已有动画的查看和重播不增加请求，Magpie 全局账本可能不包含直连 |

### 网页故障排查

1. **先核对页面版本，不只看插件列表。** 旧服务和旧标签页可能仍在运行。关掉旧页面，重启使用该插件的 Magpie 实例，从侧栏重新打开。用相同浏览器分别测试受信任的本机直连和原访问入口。不要为排查而把实例暴露到公网。
2. **页面有内容，但点不动。** 在浏览器开发者工具检查 `page/boot.js` 和 `service/`。若没有 `api/bootstrap` 请求，先看控制台第一条脚本、MIME 或 CSP 报错。Bun 下网页入口默认把脚本合入 HTML，每份页面有独立的 CSP nonce；不再出现 `service/ui/app.js` 和 `.mjs` 请求是正常的。Node 或内存打包失败时会回退到相对模块，`.js` 和 `.mjs` 均须返回 JavaScript 类型，不能返回下载流或登录页。
3. **出现连接提示。** `api/bootstrap` 应返回 200 和 JSON；`api/events` 应返回 `text/event-stream`，长时间 Pending 正常。反代须保留路径前缀、`/_magpie/service/` 末尾斜杠、相对资源层级和查询参数，转发 GET、POST、OPTIONS，事件流不要缓冲。不要缓存带访问参数的页面或接口，不改写 Magpie 的 CSP、CORS 和认证头。
4. **只在反代下失败。** Magpie 的插件在隔离框架内运行，可能发出 `Origin: null` 且不带外层登录 Cookie。前置登录若重定向或拒绝插件请求，页面内重试本身无法解决。请按宿主与反代的认证方案排查，修正后点「重试连接」。不要全局允许 `null` 来源或关闭鉴权。
5. **反馈时只发必要信息。** 请提供 Magpie 镜像标签、CPU 架构、插件页面版本、浏览器版本、直连与代理结果、是否有 NAS／HTTPS／前置登录，以及脱敏后的第一条控制台报错和上述请求的状态码、Content-Type。不要贴完整 URL、路径中的票据、原始日志、Cookie、Key 或请求正文。

## Docker 安装与验证

### 新建独立试用环境

需要 Linux 容器引擎、Docker Compose v2、可写的 `/config` 卷和现代浏览器。使用官方 `ghcr.io/yetone/magpie:0.1.7211`，以镜像默认非 root 用户运行，内含 `flock`。在 ZIP 解压后含 `package.json` 的目录执行：

```sh
docker version
docker compose version
docker compose -f tools/compose.yaml up -d
docker compose -f tools/compose.yaml logs --tail 60 magpie
```

- 默认项目名 `magpie-model-lab-check`，插件文件只读挂载，配置和数据保存在该项目独立的 `lab-config` 卷。若同名项目已存在，给本节每条 `docker compose` 命令加同一个 `-p 新项目名`。如 3431 被占用，先设置环境变量 `MAGPIE_LAB_PORT` 为空闲端口。
- 首次需能拉取 GHCR 镜像、访问 `registry.npmjs.org`。启动脚本按架构下载 `@oven` 的 Linux Bun 1.5.0（x64 baseline 或 aarch64），同一次启动中下载中断会尝试续传，最多重试两次。核对固定 SHA-512 后只解出可执行文件，不运行 npm 安装脚本。运行时和自动生成的网页登录 key 保存在卷中；未显式设置 `MAGPIE_WEB_KEY` 时，key 写入 `/config/model-lab-runtime/web-key` 并在重启后复用，符号链接会被拒绝。每次启动都会核验现有 `plugins.json` 中的启用状态：有效但缺少模型实验室条目时自动登记；配置损坏、不可读或条目被停用时明确失败，先修复配置再重启。启动时只回收 `model-lab-runtime` 下名称为 `download.*` 且超过 7 天的普通文件，避免硬中断残留无限累积。等待日志出现网页入口，勿公开此日志。
- 在 Docker 主机本机浏览器打开日志中带访问参数的完整链接。若地址是容器地址或 3430，**仅**将地址部分替换为 `http://127.0.0.1:3431`，保留登录参数。只发布回环 Web 端口，不发布网关 3425 和插件 3489。远程 NAS 请通过受保护的管理通道访问该回环端口。多个实例在同一主机名下可能共用登录 Cookie，测试时可用独立浏览器配置。
- 从侧栏打开「模型实验室」。核对顶部版本、五个页签和 `api/bootstrap`、`api/events`。空卷无供应商是正常的，**验证按钮和分页不需要真实 Key**。真实生成需自行在 Magpie 配置可用供应商，可能消耗额度。容器内 `127.0.0.1` 指容器自身。
- `docker compose -f tools/compose.yaml restart magpie` 后复查；`docker compose -f tools/compose.yaml down` 可停止并保留卷。不要用 `down -v` 清理有用数据。使用 WSL 内的 Docker 时，应在该发行版中进入解压目录执行以上命令。

### 无法在线下载 Bun

`added` 或容器 `healthy` 不能证明插件已就绪。若日志出现 `Bun runtime not ready`，短命令可能只完成登记就已结束，未下载完整的运行时；打开插件时 `service/` 可能返回 502。先确认 `/config` 可写、Bun 能运行、`flock` 可用。不要反复执行 `plugin add`。

已有镜像时，可以从可信渠道准备与 Linux 容器架构匹配的 [Bun 1.5.0](https://github.com/oven-sh/bun/releases/tag/bun-v1.5.0)，按官方校验值核对后解压，确保容器用户可读、可执行。用下面的覆盖文件跳过 Bun 下载。`MAGPIE_LAB_BUN` 是 Docker 主机上的**绝对文件路径**，不是目录、压缩包或 Windows `bun.exe`。Linux 示例：

```sh
export MAGPIE_LAB_BUN=/opt/bun-linux-x64-baseline/bun
docker compose -f tools/compose.yaml -f tools/compose.bun.yaml up -d
docker compose -f tools/compose.yaml -f tools/compose.bun.yaml exec -T magpie /opt/magpie-bun --version
```

后续管理同一试用环境也带上这两个 `-f` 参数。覆盖文件只读挂载该文件并设置容器内的 `MAGPIE_BUN`；它不代替镜像下载和真实供应商网络。

### 升级已有容器

不要把现有 `/config` 接入试用环境。先暂停计划、等待任务结束，停用旧插件并备份原插件和完整配置卷。已使用本地目录安装时，停止容器后在原挂载路径替换为解压后的版本，保留原数据和自定义选项，再启动并启用插件。若原来从 GitHub 安装，先停用旧入口，把解压目录以只读方式挂到原服务的 `/opt/magpie-model-lab`，保留原 `/config`，按原部署方式重建容器后再执行：

```sh
docker exec 容器名 /magpie plugin add /opt/magpie-model-lab
docker restart 容器名
```

确认只启用一个模型实验室，核对**页面顶部**版本、数据、计划和选项。若版本仍旧，先检查挂载路径和共享同一数据目录的其他宿主。Linux 不调用 Windows PowerShell 保存脚本，不需要 Wine；系统文件窗口、GIF 等 Windows 专属能力不在验证范围。

### 手动启动测试容器（可选）

不用 Compose 时，可以在 PowerShell 中指定独立容器和独立卷，另预留回环 3432 给下一节夹具。`$candidate` 只使用干净 ZIP 的解压目录，不挂载含私有配置的工作区；`$bun` 指向已核验的 Linux 可执行文件。确认下列容器名、卷名和端口未使用。

```powershell
$candidate = (Resolve-Path 'C:\path\to\magpie-model-lab').Path
$bun = (Resolve-Path 'C:\path\to\bun-linux-x64-baseline\bun').Path
$image = 'ghcr.io/yetone/magpie:0.1.7211'
$container = 'magpie-lab-manual-check'
$volume = 'magpie-lab-manual-check-data'
docker volume create $volume
docker run -d --name $container -p 127.0.0.1:3431:3430 -p 127.0.0.1:3432:3432 --mount "type=bind,source=$candidate,target=/opt/magpie-model-lab,readonly" --mount "type=bind,source=$bun,target=/opt/magpie-bun,readonly" -e MAGPIE_BUN=/opt/magpie-bun --mount "type=volume,source=$volume,target=/config" $image serve --web=0.0.0.0:3430
docker exec $container /magpie --version
docker exec $container /magpie plugin add /opt/magpie-model-lab
docker restart $container
docker exec $container /magpie plugin list --json
docker logs --tail 80 $container
```

检查网页和插件的步骤同上。使用 WSL 内的 Docker 引擎时，先用 `wslpath` 将挂载源换成 Linux 路径。

## 无供应商费用的 26 项夹具

ZIP 包含 `tests/plugin-host-web.mjs`。它在独立配置下创建 26 个合成模型、26 个收藏和 26 批动画，然后启动真实 Magpie 网页宿主。生成仅访问本地合成服务，不读取真实供应商，不改原安装，不启用计划。结束后在独立 `web-*/result.json` 写计数。

Windows 在解压目录执行，`$validationDirectory` 是已存在的可写目录。保持终端运行，打开临时入口验收，结束时按回车。

```powershell
node tests/plugin-host-web.mjs --magpie (Get-Command magpie.exe).Source --bun (bun.cmd -e 'console.log(process.execPath)') --output $validationDirectory
```

Docker 使用上一节**手动启动**的测试容器。默认 Compose 不挂载测试代码，也不发布 3432。

```powershell
$containerBun = '/opt/magpie-bun'
docker exec $container $containerBun --version
docker exec $container mkdir -p /config/validation
docker exec -it $container $containerBun /opt/magpie-model-lab/tests/plugin-host-web.mjs --magpie /magpie --bun $containerBun --output /config/validation --listen 0.0.0.0:3432 --public-url http://127.0.0.1:3432/
```

从夹具临时入口进入插件，检查五页、24 + 2 分页、搜索 `sample-19`、刷新、详情和动画。创建一次测试前为 26 次，完成后为 27 次，再次打开已有结果仍为 27 次。按回车后 `subsequentRequests` 应为 1，仅浏览则为 0。`directoryReads` 单列，不作为生成请求。断线后按同一个操作 ID 查询，避免主动另开请求。

本地测试版在 Linux amd64 上用 `0.1.7211` 做了空卷安装和重启验证，在 `0.1.6157`、`0.1.7211` 上用 Chromium 和 WebKit 验证了合成数据切页、分页与反代加载。模拟代理把 `.mjs` 改为 `application/octet-stream` 可复现旧版按钮无响应，但不能据此判断其他部署的实际原因。ARM64、真实供应商和具体 NAS／认证代理需另行验收。结束后可 `docker stop $container`，保留卷内证据。

## 直连边界和回退

标准直连支持 Chat Completions、Responses、Messages、Gemini。配置目录须与本机网关匹配，所选模型存在、Key 启用，且所选接口有 HTTP(S) 地址。Key 的模型列表没有勾选该模型也可直连。额外宿主行为不影响直连识别，也不在直连中自动转译。容器的 `0.0.0.0`、`[::]` 监听按同端口回环客户端核对，远程地址仍不读本机凭据；若远程端点需要发送 Key，必须使用 HTTPS。

多 Key 自动直连先按配置顺序匹配未限定模型或已勾选该模型的 Key，无匹配项时选择首个可用 Key。固定未勾选的 Key 仅可直连，缺少所选直连接口会阻止提交。Codex Responses、Claude Code Messages、Antigravity Gemini 模拟已内置，可直接选择，不需要额外预设。手动和自动请求都按目标能力选择直连或网关，缺少客户端设置的旧计划使用标准 API；升级不启用暂停计划、不补跑已认领时格。原条件复测保留历史实际通道。直连用量使用实验室账本，可能不进入 Magpie 全局账本与中间件。排队配置变化停止受影响的未发请求，不自动重试或转网关。

可在解压目录运行 `node --test tests/local-direct.test.mjs tests/gemini.test.mjs`，用本地合成上游验证三种测试的标准请求、Codex／Claude Code／Antigravity 模拟、标准对照、鉴权、固定账号、自动计划、取消、错误与核账。容器可用 Bun 执行同一测试文件；测试临时目录须可写，不需要真实供应商 Key，也不会请求付费模型。网页操作验证仍需按前文逐项检查。

回退时先结束活动任务、停用插件，另存升级后完整数据，再成套恢复旧插件与升级前数据。保留升级期间新增结果和用量，核对后从后续有效时刻恢复计划。旧数据不包含升级期间的新账目。
