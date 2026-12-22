# 本地、网页与 Docker 验证

下列检查使用独立的测试目录与合成模型，不需要向真实供应商发送请求。升级前暂停计划、等待活动任务结束，备份插件和完整数据。核对发行包的 SHA-256 后再解压。

## 核对接口与计划

目录内模型有启用的 Key 和对应接口的 HTTP(S) 地址时，插件可直连。多 Key 自动目标优先匹配模型范围，没有匹配项时按配置顺序选择首个可用 Key，固定目标使用所选 Key。直连使用默认 HTTPS 证书校验。手动指定的接口保持所选协议，缺少对应直连端点时，允许走网关的标准请求使用同一协议的网关接口，固定的仅直连账号会阻止发送。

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

开发者工具中检查实际路径下的 `ui/app.js`、`ui/favorites.js`、深层共享模块和 `api/events`。事件流应为 `text/event-stream`，保持 Pending 属于正常现象。反向代理有 `/site` 等前缀时必须保留完整模块层级。

## Docker 安装与验证

运行 `docker version` 确认客户端、引擎均可用。下面使用独立容器、独立卷和只读候选挂载。保留现有容器和配置，不直接挂载正在使用的 Windows 配置。`$candidate` 是安装包解压后含 `package.json` 的现有目录，`$image` 换为本机已有或准备使用的固定版本标签或 digest。

```powershell
$candidate = (Resolve-Path 'C:\path\to\magpie-model-lab').Path
$image = 'ghcr.io/yetone/magpie@sha256:53480f94e20b76c5b86aa40f9fff1b831aa721d20da04313816f2a99d1c0c9ae'
$container = 'magpie-lab-114-check'
$volume = 'magpie-lab-114-check-data'
docker volume create $volume
docker run -d --name $container -p 127.0.0.1:3431:3430 -p 127.0.0.1:3432:3432 --mount "type=bind,source=$candidate,target=/opt/magpie-model-lab,readonly" --mount "type=volume,source=$volume,target=/config" $image serve --web=0.0.0.0:3430
docker exec $container /magpie --version
docker exec $container /magpie plugin add /opt/magpie-model-lab
docker restart $container
docker exec $container /magpie plugin list --json
docker logs --tail 80 $container
```

首次加载插件可能需要联网下载 Bun。运行数据写入 `/config`，无需暴露网关 3425 或插件 3489。网页的主机端口是 3431，3432 留给下一节夹具。打开日志给出的完整网页入口，若显示容器地址或 3430，仅将地址部分改为 `http://127.0.0.1:3431`，保留访问参数。

使用 WSL 内的 Docker 引擎时，先用 `wslpath` 将 Windows 源码路径转换为 Linux 路径。

同时打开多个独立 Magpie 网页宿主时，同一主机名的登录 Cookie 会跨端口共享。可以为 Windows 网页使用 `localhost`、容器网页使用 `127.0.0.1`，分别打开各自的完整登录链接。页面要求重新登录时使用对应实例的 Key，不修改另一实例的配置。

进入插件确认安装版本。新卷没有供应商，空目录属于预期，只能证明空目录页面可用。通过网页自行添加普通供应商后，才能测试真实生成。容器中的 `127.0.0.1` 指容器自身，访问宿主服务需用本机 Docker 支持的地址。完成上表，并重启容器复查记录、暂停计划、用量和启动日志。不能单凭容器 Running 或 HTTP 200 判定通过。

## 无供应商费用的 26 项夹具

ZIP 包含 `tests/plugin-host-web.mjs`。它在独立配置下创建 26 个合成模型、26 个收藏和 26 批动画，然后启动真实 Magpie 网页宿主。生成仅访问本地合成服务，不读取真实供应商，不改原安装，不启用计划。结束后在独立 `web-*/result.json` 写计数。

Windows 在解压目录执行，`$validationDirectory` 是已存在的可写目录。保持终端运行，打开临时入口验收，结束时按回车。

```powershell
node tests/plugin-host-web.mjs --magpie (Get-Command magpie.exe).Source --bun (bun.cmd -e 'console.log(process.execPath)') --output $validationDirectory
```

Docker 使用上一节的容器，查找宿主已下载的 Bun。若有多版，选择加载日志对应的可用版本，并用 `--version` 核实。把示例路径换为实际结果。

```powershell
docker exec $container find /config/magpie/runtimes -type f -name magpie-bun
$containerBun = '/config/magpie/runtimes/bun/1.4.2/magpie-bun'
docker exec $container $containerBun --version
docker exec $container mkdir -p /config/validation
docker exec -it $container $containerBun /opt/magpie-model-lab/tests/plugin-host-web.mjs --magpie /magpie --bun $containerBun --output /config/validation --listen 0.0.0.0:3432 --public-url http://127.0.0.1:3432/
```

从夹具临时入口进入插件，检查五页、24 + 2 分页、搜索 `sample-19`、刷新、详情和动画。创建一次测试前为 26 次，完成后为 27 次，再次打开已有结果仍为 27 次。按回车后 `subsequentRequests` 应为 1，仅浏览则为 0。`directoryReads` 单列，不作为生成请求。断线后按同一个操作 ID 查询，避免主动另开请求。

夹具只验证合成模型与网页宿主。容器真实供应商的 TLS、网络、DNS、架构、权限及模型生成需要分别验收。共享日志前移除临时访问参数、Key、私有地址和提示词。结束后可 `docker stop $container`，保留卷内证据。

## 直连边界和回退

标准直连支持 Chat Completions、Responses、Messages、Gemini。配置目录须与本机网关匹配，所选模型存在、Key 启用，且所选接口有 HTTP(S) 地址。Key 的模型列表没有勾选该模型也可直连。额外宿主行为不影响直连识别，也不在直连中自动转译。容器的 `0.0.0.0`、`[::]` 监听按同端口回环客户端核对，远程地址仍不读本机凭据。

多 Key 自动直连先按配置顺序匹配未限定模型或已勾选该模型的 Key，无匹配项时选择首个可用 Key。固定未勾选的 Key 仅可直连，缺少所选直连接口会阻止提交。Codex Responses、Claude Code Messages、Antigravity Gemini 模拟已内置，可直接选择，不需要额外预设。手动和自动请求都按目标能力选择直连或网关，缺少客户端设置的旧计划使用标准 API；升级不启用暂停计划、不补跑已认领时格。原条件复测保留历史实际通道。直连用量使用实验室账本，可能不进入 Magpie 全局账本与中间件。排队配置变化停止受影响的未发请求，不自动重试或转网关。

可在解压目录运行 `node --test tests/local-direct.test.mjs tests/gemini.test.mjs`，用本地合成上游验证三种测试的标准请求、Codex／Claude Code／Antigravity 模拟、标准对照、鉴权、固定账号、自动计划、取消、错误与核账。容器可用 Bun 执行同一测试文件；测试临时目录须可写，不需要真实供应商 Key，也不会请求付费模型。网页操作验证仍需按前文逐项检查。

回退时先结束活动任务、停用插件，另存升级后完整数据，再成套恢复旧插件与升级前数据。保留升级期间新增结果和用量，核对后从后续有效时刻恢复计划。旧数据不包含升级期间的新账目。
