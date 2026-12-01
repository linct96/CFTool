# Product

<!-- impeccable:product-schema 1 -->

## Platform

desktop — Windows x64, macOS Apple Silicon (13.3+), and Debian 13 x86_64

## Users

Desktop power users on Windows, macOS, and Debian who tune Cloudflare CDN edge IPs and optional VLESS + Xray proxy routes. Their primary workflow is iterative comparison and tuning: editing candidate IP lists and CFST parameters, running repeated probes, comparing latency/loss/speed across candidates, retesting individual rows, and occasionally checking archived probe history.

## Product Purpose

CFTool is a local desktop utility for screening Cloudflare candidate IPs with CFST and optionally verifying the top candidates end-to-end through user-provided VLESS nodes via Xray. Success means rapidly adjusting inputs and parameters, seeing active probe configuration and progress clearly, and confidently picking the best IP/node combinations inside a compact desktop window.

## Positioning

Unlike CLI-only scripts or bloated proxy clients, CFTool pairs local CFST scanning and multi-round Xray HTTPS 204 retesting in one focused, private desktop tool—preserving local inputs, auto-saving validated parameters, showing original IP remarks inline, and letting users retest single rows without polluting saved history.

## Operating Context

- Runs as a Tauri 2 desktop app (`920×600` default window, `640×440` minimum). macOS uses an overlay titlebar with native traffic lights. Windows and Debian use native titlebars.
- Tech stack stays consistent: Tauri 2 + Rust, React 19, TypeScript, Vite, Tailwind CSS v4, shadcn/ui (Base UI), TanStack Form + Zod.
- Outer window chrome & sidebar layout are preserved: 44px drag header + 48px left icon navigation rail (`优选` at top, `设置` at bottom) + rounded top-left `<main>` container (`rounded-tl-2xl border-t border-l`).
- Two top-level pages are preserved: **优选 (CFST 初筛 / Xray 测速 / 收藏)** and **设置 (常规 / Xray 参数 / CFST 参数 / 依赖工具)**, keeping drafts and in-flight probes or engine updates mounted across page switches.
- Local-first persistence: `cfst-input-groups.json`, `xray-targets.txt`, `nodes.txt`, `config.json`, `favorites.json`, and versioned `history/<id>.json` in per-user app data. macOS engine updates are stored outside the application bundle. Windows and Debian update engines through their installation packages.

## Brand Commitments

- **Preserved outer frame**: Keep the existing `App.tsx` outer shell and slim left icon sidebar layout.
- **Preserved color system**: Keep the existing shadcn/ui Mira / Neutral (light) and Graphite Studio (dark) color tokens in `src/styles.css`, keeping automatic light/dark polarity.
- **Refactor focus**: Completely redesign the `<main>` content area's internal visual hierarchy, spatial layout, and interaction ergonomics for both `优选` and `设置`.

## Capabilities and Constraints

- Must preserve the two-page top-level architecture (`优选` and `设置`), while completely redesigning internal page layout, information hierarchy, and visual system.
- Must work comfortably at `920×600` default and down to `640×440` minimum without cramped split panes or awkward clipping, while respecting the macOS overlay traffic lights (`x: 16, y: 20`).
- Must support both light and dark modes automatically following system appearance (`prefers-color-scheme`).
- Copy discipline: zero filler, zero permanent business-rule prose; every visible label, badge, or feedback line must directly assist the current task, data reading, or next action.
- Core flows: IP list editing, HTTPS subscriptions and importable IP libraries; CFST screening; selected CFST endpoint handoff to separate Xray verification; VLESS node and target editing; TUN/VPN confirmation, progress and cancellation; history replay and resume; row-level CFST latency/download retests and single/bulk Xray retests written back to the corresponding history. Preserve remarks, node identities and favorites. Validate probe settings with mode-dependent fields. macOS supports engine update and restore.

## Product Principles

- **Comparison-first density**: In a compact desktop window, candidate metrics and active probe state should command the primary visual real estate, while input editors and secondary panels stay accessible without permanently choking the results table.
- **At-a-glance configuration awareness**: Key active probe parameters (mode, port, download test, colo filter, VLESS mode) should be immediately legible from the Probe workspace so iterative tuning does not require blind tab-switching.
- **Zero-fluff operational clarity**: Enforce constraints through disabled states, inline validation, pre-run confirmation, and concise status output rather than explanatory paragraphs.
- **System-native dual polarity**: Both light and dark themes must feel intentionally crafted—never an inverted afterthought—fitting naturally into macOS desktop ergonomics.
