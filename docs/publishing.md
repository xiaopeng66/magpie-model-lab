# 发布与 Magpie 插件发现

本指南依据 [Magpie 官方插件文档](https://usemagpie.ai/docs/plugins#publish) 和上游发现实现核对，查询日期为 **2026-11-14**。发现规则可能随宿主更新而变化。

## 正式包与升级演练

每个版本只上传一个完整安装包 `magpie-pelican-bench-<版本>.zip` 和对应的 `.zip.sha256` 校验文件。安装包包含插件、文档、Docker 启动文件、工具和测试。用户安装、升级演练和发布验收使用同一份 ZIP，不再单独生成或上传其他安装包。

包名保持为 `magpie-pelican-bench`。发布前在干净的源码目录运行下方的文件检查和测试，再生成独立 ZIP 和校验文件。版本号取自 `package.json`。

```powershell
$version = (Get-Content -Raw -Encoding UTF8 package.json | ConvertFrom-Json).version
powershell -NoProfile -File tools/package.ps1 -OutputDirectory "dist/release-$version"
powershell -NoProfile -File tools/check-package.ps1 -Archive "dist/release-$version/magpie-pelican-bench-$version.zip"
```

工具按同一份文件清单打包并逐项核对源码摘要。将 ZIP 解压到空目录，使用上一正式版的完整源码副本和解压目录做升级演练。`--output` 指向已有的验证目录。脚本在其中创建独立子目录，使用本地合成网关，保留升级前、升级后、恢复后三份数据与 `result.json`。

```powershell
node tests/upgrade-rehearsal.mjs --previous $previousSource --candidate $extractedCandidate --output $validationDirectory
```

插件核对所属本机配置中的 Key 与所选接口地址后，可直连标准 API，或选择内置 Codex Responses、Claude Code Messages、Antigravity Gemini 模拟，无需额外预设。未提供可用 Key／接口地址的订阅等目标仍经网关。旧计划缺省标准 API，后续按当前目标能力选择通道；原条件复测保留历史实际通道。Linux 需要 util-linux 提供的 `flock`，用于数据目录的内核锁。Windows 网页宿主和真实 Docker 的历史验证范围见[部署验证](runtime-verification.md)。

## 推荐渠道

**先发布公开 GitHub 仓库并设置 `magpie-plugin` 主题。** 不需要先发布 npm，也不需要先获得社区 registry 合并，就能进入“插件 → 发现 → GitHub 非官方插件”。

| 渠道 | 条件 | Magpie 中的表现 |
| --- | --- | --- |
| GitHub 主题收录 | 公开、非 fork、未归档的仓库；topic 为 `magpie-plugin`；根目录有有效 `package.json`，声明的入口真实存在 | 在 GitHub 非官方区发现，可从仓库直接安装 |
| npm | 发布公开包，保留正确的 `repository` | 可按包名安装；GitHub 卡片确认 npm 仓库归属一致后，优先使用 npm 版本 |
| 社区 registry | 向 `magpie-community/plugins` 的 `registry.json` 提交条目并获合并 | 自有仓库的条目可被名称、简介或发布者搜索，不自动成为官方社区推荐 |

Magpie 的普通 npm 搜索当前主要筛选 OpenCode 供应商插件和 pi provider 包。仅增加 `magpie-plugin` **npm keyword** 不等于进入发现；GitHub **topic** 是另一个设置。本插件依赖 Magpie 页面与网关，保持真实分类，不添加无关的 OpenCode 登录插件标签。

## 发行说明与插件内更新日志

后续发行说明从版本日志数据导出，以一句总述开头，按「更新、优化、修复」组织条目，标题使用版本号。插件内的离线更新日志使用同一份数据。历史版本沿用原有栏目和发布时间，日期按北京时间显示，新版本发布后回读 GitHub `published_at` 核对日期。[版本日志数据](../ui/release-notes.mjs)

更新内容以该版本最终实现与上一正式版本的差异为依据，历史版本保留各自发布时的实际更新。

先在数据中核对版本内容和已发布状态，再生成单个版本的说明文件：

```powershell
node tools/release-notes.mjs 1.1.4 dist/release-notes-v1.1.4.md
```

导出器只写本地 Markdown，不执行发布或远端修改。本地开发条目不允许作为正式说明导出；准备已授权的正式发布时，在最终交付文件中设置版本日期和发行链接，去掉本地标记，完成检查后发布，再回读标签、资产、日期与内容。修改已有 GitHub 说明应先备份原正文，用 `--notes-file` 或 JSON 文件传入真实换行，并重新读取确认；标签、资产和原发布时间继续保留。

## 1.0.9 正式更新

正式标签为 `v1.0.9`，附件为 `magpie-pelican-bench-1.0.9.zip` 及其 `.zip.sha256`。新增动画 GIF 导出，并修复异常退出、更新中断、参考库和配置迁移等稳定性问题。更新中断恢复在下次调用完整替换或恢复工具时执行，单独恢复保持插件停用。完整变化见[更新记录](../CHANGELOG.md)。

## 1.0.8 正式更新

正式标签为 `v1.0.8`，附件为 `magpie-pelican-bench-1.0.8.zip` 及其 `.zip.sha256`。普通供应商的多个 API Key 可按账号分别测试；供应商和模型列表每 5 分钟自动刷新。完整变化见[更新记录](../CHANGELOG.md)。

## 1.0.7 正式更新

本次正式标签和 Release 为 `v1.0.7`，独立资产为 `magpie-pelican-bench-1.0.7.zip` 与 `.zip.sha256`。详情直接填写备注，历史筛选移除标签输入与匹配；修复备注清空后的重连冲突、异常写入与保存确认。每日用量新增输入、输出、缓存读取、缓存写入和命中率，按接口提供的有效明细统计。结果卡片在普通和触屏布局下保持状态／日期与操作同一行，本地替换工具严格核验退出码并兼容 Windows PowerShell 的正常诊断输出。公开文件仍由白名单 ZIP 生成，排除内部规划、运行数据与验证截图。

## 1.0.6 正式更新

本次 GitHub 发布版本为 **1.0.6**，正式标签和 Release 为 `v1.0.6`，独立资产为 `magpie-pelican-bench-1.0.6.zip` 与 `.zip.sha256`。新增模式参数记忆、常用参数方案、多账号与多轮测试、历史标注及保留策略、请求控制、每日用量、配置迁移和离线更新日志。保持五页结构、紧凑字号及明暗主题，改进固定顶栏、长名称和窄窗口显示。发布采用白名单 ZIP 的解压文件，公开源码不含内部规划、运行数据或验证截图。

## 1.0.5 正式更新

1.0.5 的正式标签和 Release 为 `v1.0.5`，独立资产为 `magpie-pelican-bench-1.0.5.zip` 与 `.zip.sha256`。该版本补齐可调生成超时，覆盖手动测试、指纹采样、自动参数、历史复测与趋势条件；默认 600 秒，0 为不设插件侧超时。历史正文按需读取，单批 JSON 导出采用 16 MiB 预算。发布前完成 Node 22、Node 26、Bun 测试及静态、打包检查；旧标签和资产继续保留。

## 1.0.3 历史更新

1.0.3 的标签和 Release 为 `v1.0.3`，独立资产为 `magpie-pelican-bench-1.0.3.zip` 与校验文件。保留已有发布和本地试用包；重新打包时选择新的输出目录。后续发布递增版本，不覆盖旧标签或资产。

清单的中英文简介及 keywords 包含 AI 模型评测、模型对比、推理能力、智商／智力趣味测试、鹈鹕动画、模型指纹和定时监控。`magpie.summary` 每种语言均须保持在宿主允许的 300 UTF-8 字节以内，否则该语言简介会被忽略。发布同步 GitHub 仓库简介为 `模型实验室 Model Lab for Magpie：AI 模型评测与对比、糖果推理和智商趣味测试、鹈鹕动画、模型指纹、定时自动测试。`，并增加 `model-evaluation`、`model-comparison`、`reasoning-benchmark`、`iq-style-test` 等主题。检索仍受 GitHub 索引和宿主缓存影响。

## 1.0.0 首次发布信息

- 展示名称：**模型实验室 · Model Lab**。
- 版本：**1.0.0**。
- 包名：`magpie-pelican-bench`，保留以兼容已有安装与数据。
- 仓库：[xiaopeng66/magpie-model-lab](https://github.com/xiaopeng66/magpie-model-lab)。
- GitHub 简介：`模型实验室 Model Lab for Magpie：鹈鹕动画、模型指纹、糖果推理与按模型自动测试。`
- topics：`magpie-plugin`、`magpie`、`model-lab`、`llm`、`benchmark`。
- 标签：`v1.0.0`；Release 标题：`模型实验室 Model Lab 1.0.0`。
- Release 正文使用 [更新记录](../CHANGELOG.md)，首页介绍使用 [README](../README.md)。

仓库地址已写入包的 `repository`、`homepage` 和 `bugs`。发布渠道为 GitHub，npm 暂未上线。`magpie.icon` 内嵌现有 PNG 图标，发现卡片不依赖外部图片地址。维护分支或自行分发时，请同步仓库字段和安装示例后重新打包。

## 文件准备与检查

公开源码目录应包含：

```text
package.json  index.mjs  serve.mjs
lib/  page/  ui/  vendor/
docs/usage.md  docs/favorites-guide.md  docs/publishing.md  docs/runtime-verification.md
tools/  tests/
README.md  CHANGELOG.md  LICENSE  THIRD_PARTY_NOTICES.md  .gitignore  .gitattributes
```

`index.mjs` 和页面文件可直接加载，无需构建；Magpie 安装时不运行依赖的安装脚本，不能依赖 `postinstall` 临时生成入口。

开发工作目录还保留内部设计与验证材料。发布时使用白名单生成的 ZIP 解压目录作为 Git 仓库来源，避免直接把整个开发目录推上网。安装包不含运行数据、自动计划、参考库缓存、烟雾测试结果或内部验证报告。npm 包只包含运行文件与公开文档；ZIP 另含开发工具及测试。

运行测试与打包工具回归；完成后使用文首命令生成安装包。

```powershell
node --test --test-concurrency=1 tests/*.test.mjs
bun test --max-concurrency=1 ./tests
bun tools/check-static.mjs
npm pack --dry-run --json
powershell -NoProfile -File tests/tools-regression.ps1
```

打包先写唯一临时 ZIP，逐文件核验成功后才生成最终文件名；失败不留下半包，补齐文件后可在同一目录重试。脚本拒绝覆盖已经存在的同名 ZIP；需要再次构建时通过 `-OutputDirectory` 指定新目录。`tools/package.ps1` 输出 ZIP 路径和 SHA-256，不会单独写校验文件。文首第二条脚本 `tools/check-package.ps1` 不带 `-VerifyOnly` 时才会生成 `.zip.sha256` 和 `.test-data/` 下的核对报告。发布前确认输出目录只有完整 ZIP 和与其匹配的校验文件。

## 可选签署 Windows 辅助文件

普通发布直接使用 `tools/package.ps1` 生成安装包，并按 SHA-256 清单核验辅助文件。

准备好正式版的代码和版本号后，在支持 PowerShell Authenticode 命令的 Windows 机器上运行签名脚本，无需另装 Windows SDK SignTool。代码签名证书需在当前用户或本机的个人证书库中可用，并能访问对应私钥。公开分发应使用目标 Windows 设备信任的证书。

```powershell
.\tools\sign-windows-helpers.ps1 -CertificateThumbprint '<代码签名证书指纹>' -OutputDirectory dist/release-1.1.3-signed
```

本机证书库使用 `-CertificateStore LocalMachine`。脚本通过 PowerShell `Set-AuthenticodeSignature` 写入 SHA-256 签名，`-TimestampUrl` 可指定与该命令兼容的时间戳服务。脚本检查 Windows 返回的签名状态及时间戳证书，不单独验证时间戳协议。

只检查当前源码中的两个辅助脚本时，运行 `.\tools\sign-windows-helpers.ps1 -VerifyOnly`，无需传入证书指纹或输出目录。该检查要求两个脚本有有效签名、时间戳且签名者一致；未签名的普通包不会通过这个可选检查。

脚本在临时目录给 `SaveFile.ps1` 和 `CopyGif.ps1` 签名。两个签名均须通过 Windows 验证、带时间戳并对应所选证书。随后按签名后的文件重算 `vendor/windows-helpers.json`，生成核验后的 ZIP 和 `.zip.sha256`。

Magpie 的 GitHub 更新从插件仓库取文件。将签名 ZIP 解压作为正式发布源码，两个助手、哈希清单及 `.gitattributes` 应随同一提交进入默认分支。保留包名和仓库地址。提交后可再对发布源码运行 `tools/check-package.ps1 -Archive <签名ZIP路径> -RequireWindowsSignatures`。签名后应保留两个文件的原始字节，尤其是 `CopyGif.ps1` 的换行和编码。

## 本地替换与中断恢复

本地替换使用 `tools/replace-local.ps1` 的 `Invoke-LabLocalReplacement`，先验证 ZIP、暂存目录与原目录，再关闭插件并验证端口释放，最后切换全部目标并开启。需先完整备份数据。每个安装父目录持有系统排他文件锁；同父目录的替换和旧备份清理不会并发执行。

工具在首次移动前原子保存并刷新事务日志 `.magpie-model-lab-update-<目标集合摘要>.json`，每个父目录保存 `.magpie-model-lab-update.pending.json` 引用。下次使用同一完整目标集合执行时先恢复；单独恢复命令如下，路径替换为实际安装目录，端口与插件选项一致：

```powershell
. ./tools/replace-local.ps1
$targets = @('C:/actual/plugin-installation/magpie-pelican-bench')
Repair-LabLocalReplacement -Targets $targets -MagpieExe 'C:/actual/Magpie/magpie.com' -PluginSpec 'github:xiaopeng66/magpie-model-lab' -Port 3489
```

恢复先关闭插件并核对所有目录清单、哈希和路径，再进行任何目录移动。启用前中断恢复全部旧目录，进入启用阶段后的中断保留全部经验证新版；两者均保持停用。重复恢复可安全执行，恢复过程再次被强杀也可续接。单独恢复完成后核对数据与代码，再执行完整替换或开启插件。已成功的替换保留本次各目标回滚副本与父目录最近一份旧备份。

部分目标、并发替换、外部修改、链接路径或损坏／缺失事务会拒绝操作并保留现场。不能删除引用或事务后强行继续；它们属于更新恢复所需证据。进程强杀可能使目录暂时缺失，恢复在下次调用工具时发生；工具不安装常驻恢复进程，也不承诺断电或存储硬件故障后的文件系统原子性。

## GitHub 首次发布步骤（1.0.0 历史记录）

以下为首次发布时使用的流程，现有仓库无需重新创建。后续更新提交新源码并递增标签和 Release 版本，不重跑旧版本发布命令：

```powershell
git init -b main
git add .
git commit -m "Release Model Lab 1.0.0"
gh repo create xiaopeng66/magpie-model-lab --public --source . --remote origin --push --description '模型实验室 Model Lab for Magpie：鹈鹕动画、模型指纹、糖果推理与按模型自动测试。'
gh repo edit xiaopeng66/magpie-model-lab --add-topic magpie-plugin --add-topic magpie --add-topic model-lab --add-topic llm --add-topic benchmark
git tag v1.0.0
git push origin v1.0.0
gh release create v1.0.0 --repo xiaopeng66/magpie-model-lab --verify-tag --title '模型实验室 Model Lab 1.0.0' --notes-file CHANGELOG.md
```

随后在该 Release 上传验证后的 `magpie-pelican-bench-1.0.0.zip` 和 `.zip.sha256`。GitHub 自带源码压缩包也可安装，但独立 ZIP 直接包含插件根目录，便于本地添加。

用户可使用 `magpie plugin add github:xiaopeng66/magpie-model-lab` 安装默认分支，或附加 `#v1.1.4` 固定安装 v1.1.4。后续发布保留同一仓库和包名，并递增版本。

## 验证发现

1. 确认 GitHub 仓库为 public、不是 fork、没有归档，topics 中确实包含 `magpie-plugin`。
2. 确认默认分支根目录存在 `package.json`，其中 `main` 指向仓库内的 `index.mjs`，页面和依赖文件均已提交。
3. 在 GitHub 搜索 `topic:magpie-plugin user:xiaopeng66`，确认仓库被 GitHub 索引。
4. 在 Magpie“插件 → 发现”的 GitHub 非官方区查找 `magpie-model-lab` 或发布者 `xiaopeng66`，查看图标、简介及版本。
5. 在隔离的 Magpie 配置环境中实际安装，打开页面并确认版本，再验收发现卡片的安装按钮。

上游源码将 GitHub 发现缓存设置为 **10 分钟**；新仓库还受 GitHub 索引、网络与 raw 文件缓存影响，因此不是添加 topic 后立刻显示的保证。发现功能被关闭、GitHub 访问失败或版本过旧时，也可能暂时看不到。无需为了触发收录反复改名或发版本。

Magpie 自有社区栏目与 GitHub 非官方栏目不同；加 topic 不代表官方背书或安全审核。

## npm 与社区搜索（可选）

如需增加 npm 渠道，先用有发布权限的 npm 账号登录并确认包名可用。包名查询时不存在，不代表名称已被预留。下面仅为 1.0.6 的可选 npm 发布示例；本次只发布 GitHub，不执行这些命令。

```powershell
npm login --registry https://registry.npmjs.org
npm whoami --registry https://registry.npmjs.org
npm publish ./dist/magpie-pelican-bench-1.0.6.tgz --access public --registry https://registry.npmjs.org
```

发布已检查的 `.tgz`，可确保上传的正是检查过的文件。npm 同名同版本不能覆盖重发；需要修正时发布新版本。登录、双重验证与包名权限以 npm 实际提示为准。

npm 上线后，如希望进一步通过社区 registry 搜索，可向 [registry.json](https://github.com/magpie-community/plugins/blob/main/registry.json) 提交下列条目。合并由维护者决定，且有最长约 6 小时的宿主列表缓存：

```json
{
  "package": "magpie-pelican-bench",
  "name": "Model Lab · 模型实验室",
  "kind": "page",
  "icon": "https://raw.githubusercontent.com/xiaopeng66/magpie-model-lab/main/page/icon.png",
  "summary": {
    "en": "Compare AI models with reasoning puzzles, IQ-style fun tests, HTML animations and model fingerprints, with scheduled monitoring. Puzzle results are not formal IQ scores.",
    "zh": "AI 模型能力评测与对比：糖果推理、智商趣味测试、鹈鹕动画和模型指纹；支持定时自动测试。趣味结果不等同于正式智商评分。"
  }
}
```

自有仓库条目省略 `community`，不要标成 `true`。本项目通过 GitHub topic 发现；registry 收录需另行提交 PR 并由维护者审核。

## 依据

- [Magpie：Publishing and listing](https://usemagpie.ai/docs/plugins#publish)
- [GitHub topic 发现、10 分钟缓存及入口检查](https://github.com/yetone/magpie/blob/27c998aba0a730be431aa8addb5f2c9bba6869eb/internal/plugin/github.go)
- [npm 搜索、元数据与 registry 规则](https://github.com/yetone/magpie/blob/27c998aba0a730be431aa8addb5f2c9bba6869eb/internal/plugin/market.go)
- [Magpie 社区插件仓库](https://github.com/magpie-community/plugins)
