# 开发与交付

## 本地开发

安装 Rustup、fnm 和 pnpm。Node.js 版本由 [`.node-version`](../../.node-version) 指定，pnpm 由 [`package.json`](../../package.json) 的 `packageManager` 指定，Rust 由 [`rust-toolchain.toml`](../../rust-toolchain.toml) 锁定。

- Windows x64 使用 MSVC Rust 工具链、Microsoft C++ Build Tools 的「使用 C++ 的桌面开发」工作负载，以及 Microsoft Edge WebView2 Runtime。在 Windows PowerShell 中运行开发命令。[Tauri Windows 前置要求](https://v2.tauri.app/zh-cn/start/prerequisites/#windows)
- macOS Apple Silicon 安装 Xcode Command Line Tools（`xcode-select --install`）。
- Debian 13 x86_64 安装下列系统依赖，与 [CI 配置](../../.github/workflows/ci.yml) 使用同一组包。

```sh
sudo apt update
sudo apt install build-essential ca-certificates curl file git iproute2 libdbus-1-dev libwebkit2gtk-4.1-dev pkg-config
```

初始化当前 Shell 的 fnm 后，在仓库根目录运行。

```sh
fnm install
fnm use
pnpm install --frozen-lockfile
pnpm dev
```

`pnpm dev` 启动 Tauri 桌面窗口，`pnpm dev:web` 只启动 Vite。开发模式加载 React Grab，可按 `⌘C` 或 `Ctrl+C` 获取界面元素对应的组件和源码位置。分享定位结果前先检查其中是否含节点信息。

| 命令                                | 用途                                 |
| ----------------------------------- | ------------------------------------ |
| `pnpm lint`                         | 运行 Oxlint 检查。                   |
| `pnpm typecheck`                    | 检查 TypeScript 类型。               |
| `pnpm format` / `pnpm format:check` | 用 Oxfmt 格式化或检查格式。          |
| `pnpm build`                        | 先运行 lint 和类型检查，再构建前端。 |

提交和本地验证要求见 [AGENTS.md](../../AGENTS.md)。

## 生成安装包

Windows x64 NSIS 安装包

```powershell
pnpm tauri build --target x86_64-pc-windows-msvc --bundles nsis -- -- --locked
```

产物位于 `src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/`。

macOS Apple Silicon 本机调试包

```sh
pnpm tauri build --debug --target aarch64-apple-darwin --bundles app -- -- --locked
```

产物位于 `src-tauri/target/aarch64-apple-darwin/debug/bundle/macos/cftool.app`。生成发布构建时去掉 `--debug`。

Debian 13 x86_64 构建与安装

```sh
pnpm tauri build --bundles deb -- -- --locked
sudo apt install ./src-tauri/target/release/bundle/deb/*.deb
```

也可对从 Actions 下载的 `.deb` 执行 `sudo apt install ./包名.deb`，安装后从应用菜单启动。测速以普通用户权限运行。

## CI 产物与发布

GitHub Actions 在发往 `main` 的 PR、`main` 推送及 `v` 开头的标签推送时运行。公共 `check` 先在 Ubuntu 上执行前端检查、Rust 格式检查和发布标签校验（仅标签）。通过后，`macos`、`debian`、`windows` 并行执行各自的 Rust 检查和回归测试；公共检查失败时跳过这三个任务。

Debian 任务每次都构建并核验安装包。Windows 和 macOS 只在标签构建时生成并核验安装包。

| Actions 产物          | 内容                                             |
| --------------------- | ------------------------------------------------ |
| `cftool-windows-x64`  | 标签构建生成的 x64 NSIS 安装程序，未做分发签名。 |
| `cftool-debian-amd64` | Debian 13 x86_64 `.deb`。                        |
| `cftool-macos-arm64`  | 标签构建生成的 `.app` zip，未做分发签名或公证。  |

在对应的 Actions 运行详情中下载产物。工作流只上传 Actions 产物，GitHub Release 需另行创建。

发布新版本时，以最近版本为基线按语义化版本规则递增，同步更新 [`package.json`](../../package.json)、[`tauri.conf.json`](../../src-tauri/tauri.conf.json)、[`Cargo.toml`](../../src-tauri/Cargo.toml) 和 [`Cargo.lock`](../../src-tauri/Cargo.lock) 中的应用版本。提交版本变更后，在该提交上创建并推送匹配的 `vX.Y.Z` 标签。CI 会校验标签与桌面版本是否一致。重新发布时，按 [AGENTS.md](../../AGENTS.md#产品发布) 重建并推送同名标签。

[归档的 Python CLI](../../other/README.md)已停止维护。当前桌面应用运行时无需 Python。
