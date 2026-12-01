# 技术架构

## 前后端职责

- [前端](../../src/) 使用 React、TypeScript、Vite、Tailwind CSS 和 shadcn/ui。测速参数通过 TanStack Form 与 Zod 校验，由 [Tauri 接口](../../src/desktop/) 发起任务、接收进度和结果。页面切换保留输入与运行状态。
- [Rust 后端](../../src-tauri/src/) 校验参数，执行网络预检，展开候选、调度引擎及写入历史。Tauri 注册专用命令处理测速、确认、取消和持久化。[窗口权限](../../src-tauri/capabilities/default.json)用于拖拽和切换最大化。
- Rust 调用内置 CFST 和 Xray 完成测速，通过系统 curl 拉取订阅和测量 Xray HTTP 请求。Windows 从系统目录调用 `curl.exe`，macOS 和 Debian 使用 `/usr/bin/curl`。两款引擎的出处见[第三方许可](../../src-tauri/resources/licenses/NOTICE.txt)。

## 测速执行

1. **输入校验与网络预检。** 后端先校验候选和订阅链接，再检查隧道路由及代理配置。风险提示需确认后才继续。Windows 通过 IP Helper 查询已知 IP 的出口及活动隧道接口，通过 WinHTTP 读取当前用户的代理配置。Debian 使用 `ip route get` 查询已知 IP 的出口，对待解析目标检查 IPv4 / IPv6 路由表和已知隧道接口。预检结果只能作为提示，透明代理可能绕过这些检查。
2. **准备计划。** 程序下载订阅并展开候选，完成校验后才写入可续测的历史。Xray 订阅中的域名由系统或引擎在使用时解析。展开后的目标保存在本轮计划中，输入文件保存原链接。
3. **调度 CFST。** 按实际端口将候选分批，每个端口的未完成候选一次调用。实际线程数取当前批次 IP 数和配置上限的较小值。候选文件与 CFST 原生 CSV 均为临时文件。
4. **调度 Xray。** 每个批次在一个 Xray 进程中按并发限制执行，通过相应 VLESS 线路发起 HTTP 请求。实际拨号地址和端口取自待测目标，WebSocket 和 TLS 设置来自节点。进度按节点与入口写入对应的历史，运行用的 Xray 配置保存在临时目录。

[候选解析](../../src-tauri/src/candidates.rs) · [任务编排](../../src-tauri/src/probe.rs) · [Xray 执行](../../src-tauri/src/xray.rs)

## 本地数据

应用标识沿用 `com.cfspeed.desktop`。应用数据目录由 Tauri 按平台解析。

- Windows 使用 `%APPDATA%\com.cfspeed.desktop\`。
- macOS 使用 `~/Library/Application Support/com.cfspeed.desktop/`。
- Debian 使用 `$XDG_DATA_HOME/com.cfspeed.desktop/`，默认位于 `~/.local/share/com.cfspeed.desktop/`。

| 文件或目录                      | 保存内容                                                                                                    |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `cfst-input-groups.json`        | CFST 输入组、每组的候选文本和当前选中的组。                                                                 |
| `xray-targets.txt`、`nodes.txt` | Xray 目标和原始 VLESS 链接。Windows 继承用户数据目录的权限，macOS 和 Debian 使用 `0600`。                   |
| `config.json`                   | `cfst`、`xray` 两个配置节。后端加锁更新文件，保留其他配置节。外观偏好由前端保存于 WebView 的本地存储。      |
| `favorites.json`                | 收藏目标、节点成绩及用于关联线路的配置指纹。                                                                |
| `history/<id>.json`             | 版本化的参数快照、已展开目标、执行状态和结果。CFST 和 Xray 独立归档，历史使用节点名和配置指纹引用本机节点。 |
| `cache/`、`engines/`            | macOS 上的组件更新检查缓存与下载的可执行文件。                                                              |

需要原始节点链接时，程序通过配置指纹匹配 `nodes.txt` 中的本机节点。旧版混合 JSON 可以分别在 CFST 和 Xray 历史中只读回放，原文件保留。更早的 CSV 历史不进入应用历史列表。

## macOS 组件更新

组件页首次打开时读取本地版本及 3 天内的检查缓存。「检查更新」查询 CFST 和 Xray 的官方 GitHub 稳定版，60 秒内的成功结果可复用。安装前重新获取发布信息，校验下载包的 SHA-256 与二进制架构和版本后原子替换。下一轮测速优先使用比内置版新的已下载组件。

正常退出会等待测速和组件更新退出并清理临时文件。下载在替换之前取消时，已安装的组件保留。组件更新实现见 [engines.rs](../../src-tauri/src/engines.rs)。
