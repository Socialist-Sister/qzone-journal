# 空间备份（QZone Journal）

一款本地优先的 QQ 空间个人动态备份桌面应用。它通过 QQ 官方登录页面建立本机会话，将可读取的个人空间内容整理为版本化本地档案，并可接入用户自己的 OpenAI 兼容模型生成回顾。

> [!WARNING]
> 当前版本为 `v0.8.0`，主要支持本人说说备份。QQ 空间没有面向本项目的稳定公开导出 API，采集能力可能因 QQ 页面或接口变化而失效。首次使用前请阅读下方“当前边界”，不要把它作为唯一备份。

## 已实现

- Windows 桌面应用、安装版与免安装版。
- QQ 官方页面扫码登录；登录会话只在本次采集中临时使用，并在完成、失败或取消后自动清除。
- 顶部账号入口以本人头像、昵称和完整 QQ 号区分不同本地档案，并可经二次确认将某个账号的全部本地数据移入系统回收站。
- 独立 Utility Process 按“说说”分类分页采集本人内容，禁止扫描好友动态流；保存正文、时间、配图、QQ 原生上传视频、转发外链、页面内嵌评论和可见点赞者。
- 图片与原生视频下载、媒体去重、稳定条目 ID、每页恢复点和带新增/更新/跳过统计的增量备份；视频不可取时会明确保留封面记录。
- 版本化本地目录、原子 JSON 写入、旧记录修订、完整性检查、损坏隔离与脱敏诊断信息。
- 档案搜索、分类、详情、QQ 风格图片网格、全屏图片查看器，以及说说正文中的 QQ 表情显示。
- 面向大档案的增量汇总索引、分页读取和虚拟时间线；已加入 1 万条动态、5 万个媒体引用的压力回归。
- 评论/点赞采用 QQ 返回的总数，并与当前响应中可见的人员详情分开展示。
- 将当前本地档案导出为单文件离线 HTML、A4 PDF 或 DOCX；支持全部档案、当前筛选、日期范围、原图/压缩图/无图策略以及互动信息匿名化。
- 采集结果会标明适配器为正常、兼容模式或部分完成，避免把截断内容误报为完整备份。
- 多个 OpenAI 兼容模型服务、模型自动检测、连接测试、AI 回顾与限定档案范围的追问。
- API Key 使用 Electron `safeStorage` 加密；Cookie 不进入 React 页面或归档文件。
- 主窗口默认拒绝摄像头、定位、通知等非必要权限，内部导航使用精确来源校验；媒体下载会复验最终域名和类型，并限制单图 80 MB、单视频 256 MB。
- 设置页可检查 GitHub 最新版本；更新仍由用户手动下载和安装，不会静默替换本地程序。

## 当前边界

- 相册专项分页和独立日志接口尚未实现；当前视频支持仅覆盖“说说”分类接口返回的原生上传视频，不能视为完整视频库备份。
- QQ 兼容路径有时只返回视频封面而没有可下载的 MP4；此时档案会保留并标明封面，但无法离线播放原视频。
- 评论和点赞详情取决于 QQ 页面当时实际展开的内容，人员列表可能少于 QQ 显示的总数。
- 原图导出可能生成很大的文件；对外分享前建议使用压缩副本并保持“匿名化好友”开启。
- 本地档案是普通 JSON 和媒体文件，不进行额外加密。请将备份目录放在可信磁盘和受保护的系统账户中。
- AI 回顾和追问会把当前档案最近至多 300 条记录中的文字和互动摘要发送到用户配置的模型服务，可能产生费用。更改服务地址后，需要重新填写 API Key。
- 当前只提供可信版本检查，没有自动安装或自动回滚；请从 GitHub Releases 手动下载并核对 SHA-256。
- 本地构建没有商业代码签名证书；SmartScreen 信誉与真实 Windows 10、WPS 兼容性仍属于发布前人工门槛。

## 从 v0.7.0-alpha 升级

首次打开旧档案时会在本地重建搜索索引，原记录和媒体保留。查找评论无需重新扫码。点赞名单仍默认勾选，首次补充可能耗时较长。详见[更新说明](docs/releases/v0.8.0.md)和[导入性能记录](docs/import-performance.md)。

## 安装

本次公开版本为 `v0.8.0`，下载见 [GitHub Release](https://github.com/Socialist-Sister/qzone-journal/releases/tag/v0.8.0)。发行资产包括：

- `QZoneJournal-0.8.0-x64.exe`：Windows 当前用户安装版，不要求管理员权限。
- `QZoneJournal-0.8.0-portable.zip`：解压后直接运行的免安装版。
- `SHA256SUMS.txt`、`SBOM.cdx.json`、`THIRD_PARTY_LICENSES.json`：完整性校验、软件物料清单和生产依赖许可。

当前安装包尚未进行商业代码签名，Windows 可能显示 SmartScreen 提示。请只从本仓库 Release 下载并核对 SHA-256。

## 版本规则

版本号采用 `v主版本.功能版本.修复版本[-alpha]`：第二位表示功能性更新，第三位表示 Bug 修复等小更新；带 `-alpha` 的版本不保证正常使用，不带 `-alpha` 的版本基本保证承诺范围内的核心流程可以正常完成。完整约定见 [VERSIONING.md](VERSIONING.md)。

## 本地开发

建议使用 Node.js 22 和 pnpm 9.15.0：

```bash
pnpm install --frozen-lockfile
pnpm dev:desktop
```

浏览器界面调试可运行 `pnpm dev`。浏览器模式不会连接真实 QQ 账号。

## 构建与测试

```bash
pnpm run build
pnpm run test:archive
pnpm run test:export
pnpm run test:collector
pnpm run test:session
pnpm run test:desktop
pnpm run test:ai-compat
pnpm run test:sites
pnpm run test:security
pnpm run desktop:dist
```

桌面壳采用隔离的 preload 桥接层：渲染页面不能直接访问 Node.js、Cookie 或任意文件系统。真实采集器位于独立进程，只接收主进程校验后的任务参数。归档和采集边界分别见 [`desktop/archive/README.md`](desktop/archive/README.md) 与 [`desktop/collector/README.md`](desktop/collector/README.md)。

## 隐私与安全

- 项目不会要求或保存 QQ 密码；登录发生在 QQ 官方页面。
- QQ Cookie 仅存在于 Electron 的临时隔离会话中，不发送到渲染界面，也不写入归档；采集结束后会自动清除。
- 删除账号时，应用只允许处理已授权备份目录内且带有效 QQ 空间归档标识的目录，并优先移入系统回收站。
- 脱敏诊断包采用字段白名单，不包含 Cookie、完整 QQ 号、API Key、绝对路径、档案正文或原始 QQ 响应。
- 备份位置由桌面主进程和系统目录选择器管理，渲染界面不能传入任意写入路径。
- 媒体只允许从明确的 QQ 空间图片域名下载，重定向后会再次校验；响应会在读取前检查声明大小，并在流式读取时执行硬上限。
- Release 工作流会生成安装版、免安装版、SHA-256、CycloneDX SBOM 与依赖许可清单；代码签名仅在仓库配置有效签名证书后启用。
- 请不要在公开 Issue 中粘贴 Cookie、API Key、QQ 号、私人动态或归档诊断文件。安全问题请参阅 [`SECURITY.md`](SECURITY.md)。

## 免责声明

本项目与腾讯及 QQ 空间没有隶属、授权或合作关系，仅用于备份用户本人有权访问的个人内容。使用者应遵守所在地法律、QQ 服务条款及相关内容权利，不得用于绕过访问控制或采集他人空间。

## 许可证

代码以 [MIT License](LICENSE) 发布。项目内图片素材与第三方依赖可能适用各自许可；发布或再分发时请保留对应说明。

QQ 表情编号语义参考 [Koishi QFace](https://github.com/koishijs/QFace) 校验。应用内按原始 `[em]eNNN[/em]` 编号读取腾讯官方资源，资源不可用时使用本地图标兜底；离线 HTML、PDF、DOCX 导出则使用 `/捂脸`、`/比心` 等文字名称。项目不打包 QFace 或腾讯的表情素材，相关表情素材版权归腾讯所有。

## 代码结构

页面与状态逻辑按功能位于 `src/features/`，Electron IPC 与服务分别位于 `desktop/ipc/` 和 `desktop/services/`。模块职责、数据边界及验证方式见 [架构说明](docs/architecture.md)。

导入调度优化与离线对照方法见 [导入性能说明](docs/import-performance.md)。点赞记录默认开启，首次逐条补充大量名单仍可能耗时较长。
