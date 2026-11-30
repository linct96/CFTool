# cftool 桌面版

Tauri 2 + Rust，前端使用 React、TypeScript、Vite。界面参考 Cota：Tailwind CSS v4、shadcn/ui 的 Base UI / Mira / Neutral 预设、Inter，以及随系统切换的浅色和石墨深色主题。macOS 窗口采用自定义拖拽标题栏，保留原生红绿灯按钮，不显示应用名或版本号。

## 本地开发

桌面目标为 macOS Apple Silicon（macOS 13.3 或更新版本）和 Debian 13 x86_64。开发需要 [Rustup](https://rustup.rs/)、[fnm](https://github.com/Schniz/fnm) 和 pnpm。macOS 还需要 [Xcode Command Line Tools](https://v2.tauri.app/start/prerequisites/#macos)。`.node-version` 指定 Node.js 26，`package.json` 指定 pnpm 版本，`rust-toolchain.toml` 锁定 Rust。运行桌面测速不需要 Python；后端由 Rust 调用应用内附带的 CFST、Xray，并通过系统的 `/usr/bin/curl` 拉取订阅和执行 Xray HTTPS 复测。

在项目根目录运行（先按 fnm 文档初始化当前 Shell）：

```sh
fnm install
fnm use
pnpm install --frozen-lockfile
pnpm dev
```

`pnpm dev` 启动 Tauri 桌面窗口，`pnpm dev:web` 只启动 Vite。开发模式可用 React Grab：指向界面元素，按住 `⌘C`（或 `Ctrl+C`）复制组件和源码位置；生产构建不加载它。不要分享含真实节点信息的选取结果。

- `pnpm lint`：Oxlint 类型感知检查，沿用 Cota 的 TanStack、React Hooks 和可访问性规则。
- `pnpm format` / `pnpm format:check`：用 Oxfmt 格式化 / 检查。
- `pnpm typecheck`：TypeScript 类型检查。
- `pnpm build`：先运行 lint 和类型检查，再构建前端。GitHub Actions 在 macOS ARM64 和 Debian 13 x86_64 上运行关键回归，并构建、核验 Debian 安装包。
- 发布标签 `vX.Y.Z` 必须与 `src-tauri/tauri.conf.json` 的桌面版本一致。发新版本前同步更新 `package.json`、`src-tauri/Cargo.toml` 和 `src-tauri/Cargo.lock` 的应用版本。标签 CI 另提供 `cftool-macos-arm64`（`.app` zip），并核对两种包的版本和内置组件。它们是 Actions 构建产物，不会自动创建 GitHub Release；macOS 包未做分发签名或公证。

构建本机调试用的 `cftool.app`：

```sh
pnpm tauri build --debug --target aarch64-apple-darwin --bundles app -- --locked
```

产物：`src-tauri/target/aarch64-apple-darwin/debug/bundle/macos/cftool.app`。未做分发签名或公证。

### Debian 13 x86_64

在 Debian 13 上按上面的步骤准备 Rustup、Node.js 和 pnpm，然后在项目根目录执行：

```sh
sudo apt update
sudo apt install build-essential ca-certificates curl file git iproute2 libdbus-1-dev libwebkit2gtk-4.1-dev pkg-config
pnpm install --frozen-lockfile
pnpm tauri build --bundles deb -- --locked
sudo apt install ./src-tauri/target/release/bundle/deb/*.deb
```

也可从 GitHub Actions 下载 `cftool-debian-amd64` 构建产物。安装后从应用菜单启动，测速不需要 root 或额外安装 CFST / Xray。Linux 使用原生标题栏；内置组件随 `.deb` 更新，设置页仅展示版本。内置组件来源见 [第三方许可](src-tauri/resources/licenses/NOTICE.txt)。

Linux 上，手填 IP 使用 `ip route get` 查询实际出口；订阅下载前检查 IPv4 / IPv6 路由表和已知隧道接口，并检查代理环境变量。预检无法保证直连，也不能识别所有透明代理。数据沿用 Tauri 的 XDG 路径：`$XDG_DATA_HOME/com.cfspeed.desktop/`（默认为 `~/.local/share/com.cfspeed.desktop/`）。

## 当前范围

- `src/App.tsx`：左侧导航切换「优选」和「设置」，切页不会清空输入或中断测速。
- `src/SettingsPage.tsx`：「设置」页包含「常规」「Xray 参数」「CFST 参数」和「依赖工具」。「常规」可切换跟随系统、浅色或深色模式，并独立选择两种模式的配色预设；选择即时生效并保存在本地。
- `src/CfstPage.tsx`：在「自定义列表」填写候选 IP 后，点击工具栏的「开始初筛」进行 CFST 测速。
- `src/XrayPage.tsx`：在「Xray 测速输入」填写待测目标和 VLESS 节点。VLESS 节点支持带 `ech` 参数的 edgetunnel VLESS + WebSocket + TLS 分享链接，输入框失焦时自动保存到 `~/Library/Application Support/com.cfspeed.desktop/nodes.txt`（仅当前用户可读写），重启时自动恢复，包括清空后的状态。
- CFST 初筛完成后，当前结果和历史回放都可对单个 `IP:端口` 执行「重测延迟」或「重测下载」。「重测延迟」不测下载；「重测下载」即使首轮没开启下载也可用，只更新下载速度。两者沿用原记录的其他参数，结果写回同一条历史；取消、失败或未通过时保留旧成绩。
- CFST 初筛结果可勾选入口并「加入 Xray 列表」；「送入并立即测速」只测本次所选的 `IP:端口`，不拉取列表里无关的订阅，也不重跑 CFST。发起的是独立 Xray 轮次，它与 CFST 分别归档。Xray 结果可勾选目标批量重测或逐节点单行重测，更新原 Xray 历史，保留未勾选的成绩；整轮暂停或中断后可续测。
- Xray 批量测速在同一个进程内并行。Xray 结果页逐行点击「重测 Xray」也可并行，每行可独立取消，只更新原历史中对应节点和入口的成绩。两种方式均使用 Xray 参数中的并发上限（默认 4），不会同时运行。测速完成后，可从当前结果或历史回放删除单条「节点 + 目标」结果，删除会写回原历史，不改待测目标列表或收藏。Xray 测量连通性和延迟，不测下载速度。
- CFST 每次新开测都使用「自定义列表」：手填 IP 或 CIDR 网段、从 IP 库导入，或填写 HTTPS 订阅链接。列表为空时不能开测；历史续测与重测沿用原候选。
- 自定义 IP 列表在输入框失焦时保存，导入或清空时立即保存。列表存放于 `~/Library/Application Support/com.cfspeed.desktop/ip-list.txt`（仅当前用户可读写）。读取或保存失败会提示重试。
- IP 列表也可每行填写一个 HTTPS 订阅链接，与手填 IP 混用。仅在开始测速时拉取，原链接仍保存在本地，返回内容不会写回列表。订阅必须是 UTF-8 纯文本，每行一个公网 IPv4/IPv6 地址（可带端口和 `#` 备注）；不能嵌套订阅或使用 CIDR。链接不跟随重定向，应填写最终地址；最多同时填写 8 个不同链接，每个响应限 128 KiB / 1024 条。下载或格式错误会提示所在行并停止本轮测速。
- Xray「待测目标」可混填 IP、`域名[:端口][#备注]` 和 HTTPS 纯文本订阅链接（如 [BestCF 迷你版](https://bestcf.pages.dev/domain/mini.txt)）。新一轮测速时读取订阅中的公网 IP 和有效域名，保留端口与备注；未指定端口时沿用节点端口。请只使用可信订阅，订阅中的域名由系统或引擎解析。暂停后从历史继续时沿用已解析的目标列表，不重新下载。
- `src/ip-library.ts`：包含与 [EdgeTunnel 在线优选面板](https://edt-pages.github.io/admin) 同名同源的 7 个 IP 库（CF 官方、CM 优选及 AS13335 / AS209242），以及「天诚-新加坡」。自定义列表的 IP 库只在点击导入时拉取；IP 源导入保存具体地址及 `#` 后的完整备注，CIDR 源导入原样保存有效网段。不同备注可以对应同一个 IP 和端口，但测速只测一次。测速结果和历史回放的「机房」列仅显示 CFST 实测机房代号（如 `NRT`），未返回机房时显示 `—`。新开测时按实际 IP 与端口去重，优先保留列表中的具体 IP，再从 CIDR 和订阅补齐。可在「自定义列表 → 高级设置」调整每轮候选 IP 上限（默认 256，范围 1–1024），不改写原列表。
- `src/CfstSettings.tsx`：「设置」页的 CFST 参数用于下一次通过输入抽屉发起的测速。桌面版会将有效修改自动保存到 `~/Library/Application Support/com.cfspeed.desktop/config.json` 的 `cfst` 字段，重启自动恢复。前端用 TanStack Form 和 Zod 校验并就地显示错误；启用 HTTPing 或下载测速时，自定义地址必须为不含账号密码的 HTTP / HTTPS URL，留空使用默认地址。「自定义列表 → 高级设置」可为未带端口的候选指定自定义端口；留空则为每个 IP 独立从所选 HTTP / HTTPS 端口池抽取（默认 HTTPS）。显式端口优先；CFST 按实际端口分批，历史续测使用原端口。端口池不改变测速 URL；使用 HTTPing 或下载测速时请选用与待测端口协议相符的 URL。Xray 直接使用所勾选入口的端口。
- 关闭主窗口或正常退出时会先提交输入并等待本地写入；失败时可返回编辑、重试或明确放弃后退出。无效的 CFST 参数不会覆盖上次有效配置。强制终止进程不经过该流程。
- 「收藏」可从 Xray 结果保存目标和节点成绩，并独立批量测量收藏的入口。记录保留节点指纹，单行重测不会按同名节点或显示序号替换原线路。旧收藏缺少指纹时仍可查看；选中入口重新执行 Xray 测速即可按当前节点重新建立关联。
- `src/styles.css`：界面主题 token；`components.json` 固定 shadcn/ui 预设。
- `src-tauri/`：Rust 后端打包并调用 CFST 和 Xray，使用固定 IPC 启动、确认或取消测速，不开放通用 shell 权限。点击开始测速后，先校验候选 IP 和订阅链接，再检查 TUN/VPN 路由与代理设置。检测到风险或无法确认时，须确认后才创建任务、拉取订阅并启动 CFST。仅有订阅链接时，开测前通过本机路由表判断隧道风险，不提前下载订阅。候选列表校验完成后才写入可续测的历史。候选 IP 文件和 Xray 配置只在临时目录使用。
- macOS 上，「依赖工具」首次打开只读取本地版本和 3 天内的检查缓存。点击「检查更新」会检查 CFST 和 Xray 的官方 GitHub 稳定版，并复用 60 秒内的成功结果；缓存保存在 `~/Library/Application Support/com.cfspeed.desktop/cache/`，可跨重启保留。有新版时点击版本按钮会重新核对 GitHub 发布信息并下载 macOS ARM64 发布包，校验 SHA-256、架构和版本后安装到 `~/Library/Application Support/com.cfspeed.desktop/engines/`，不改写 `.app`。下一轮测速自动使用比内置版更新的已下载版本；可点击「恢复内置版本」删除对应下载。测速过程中不能安装或恢复组件。正常退出时会取消尚未完成的组件更新并清理其临时文件；未完成替换时保留原有组件。
- 「测速历史 → 查看」在「优选」主界面回放原结果，可返回当前结果。每轮在 `~/Library/Application Support/com.cfspeed.desktop/history/` 中保存一个版本化 JSON，记录当时的生效参数、已展开的候选、任务状态和结果。CFST 原生 CSV 只作临时输入。已完成记录可单行重测并覆盖对应的历史结果。历史时间按 UTC 显示。旧版 JSON 记录保留原文件，可按初筛和 Xray 分别只读回放，不支持在应用内删除或继续执行旧计划。更早的 CSV 历史不会加载或迁移。
- 暂停或中断后，从历史选择「继续测速」，沿用原计划，只执行未保存为完成的任务。CFST 按实际端口分组，每个端口的未完成候选一次跑完并保存结果。每次调用 CFST 的并发线程数取当前批次 IP 数和设定上限中的较小值。Xray 按节点与入口保存完整复测结果。节点列显示 VLESS 链接 `#` 后的名称，未命名时显示编号。历史保存节点名称和配置指纹，不保存 VLESS 链接或凭据；缺少原节点时，需先恢复本地节点配置。

改名后仍沿用原应用标识 `com.cfspeed.desktop`，已有节点和组件无需搬迁。

[`other/`](other/README.md) 的 Python CLI 仅作归档，不再维护，也不在 Debian 支持范围内。节点、订阅和结果文件不随应用打包。

## 官方参考

- [Tauri 项目模板](https://v2.tauri.app/start/create-project/) · [Vite 集成](https://v2.tauri.app/start/frontend/vite/)
- [Tauri Capabilities](https://v2.tauri.app/security/capabilities/) · [CSP](https://v2.tauri.app/security/csp/) · [macOS 应用包](https://v2.tauri.app/distribute/macos-application-bundle/)
- [Tailwind CSS + Vite](https://tailwindcss.com/docs/installation/using-vite) · [shadcn/ui + Vite](https://ui.shadcn.com/docs/installation/vite)
