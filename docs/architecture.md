# 架构与排坑原理（v2）

本文记录 `singbox-atrust-coexist` v2 在 macOS 上实现 **sing-box TUN（1.14+）+ 7890 核心 + 系统代理守卫** 与 **深信服 aTrust / Tailscale / ZeroTier** 一体化共存的核心原理、模块边界与实测坑点。

## 1. 为什么从 v1（Bash + Python + `.env`）重写为 v2（`tsn` + `nsh` + YAML）

v1 经过多轮迭代后暴露出 5 个结构性问题：
1. **双轨重复逻辑**：网络探测、路径解析、aTrust/Tailscale 识别、进程存活检查在 `scripts/*.sh`（2006 行）和 `scripts/render-config.py`（1393 行）中各实现一遍，root LaunchDaemon 下极易触发 `~/` 展开、`HOME=/var/root`、非 root `kill -0` EPERM、`/bin/chown` 路径差异等胶水坑。
2. **上下文抖动触发无意义重启**：v1 的单一指纹包含 `aTrust=online/offline`，导致在办公室连/断 aTrust 时即便生成的 `tun.json` 逐字节相同，watcher 也会停掉 TUN 重启并打断现有长连接。
3. **控制面割裂**：7890 核心的 `guard.sh` / `proxy.sh` / `profile.sh`（IPv6/IPv4 出口切换）与 TUN 的 `watch-network.sh` 互相独立，存在两套 profile 与两套轮询守护。
4. **扁平 `.env` 难以表达复杂规则**：数十个阻断域名挤在单行字符串里，缺少结构化 schema 校验。
5. **缺少直观可观测面板**：日常排错依赖记忆多个脚本入口。

v2 拆成两个极简、强类型的原生层次：
- **控制面引擎（`src/` → `tsn` 编译单二进制 `dist/singbox-coexist`）**：零外部运行时依赖，覆盖 YAML 解析/校验、网络探测、配置渲染与不变量校验、9 项门禁启停与回滚、7890 核心与 Clash API 控制、macOS 系统代理守卫、统一守护与 LaunchDaemon 托管。
- **原生桌面 UI（`app/` → `nsh` TSX 模式）**：通过 `process.run` 调用 `singbox-coexist --json`，提供 macOS 原生窗口、菜单栏托盘（`Tray.set`）与 TUI，本身保持普通用户态运行，特权操作按需走系统管理员授权。

## 2. 四栈网络隔离边界

### 2.1 TUN 路由层（`src/render.ts`）
- `auto_route: true`、`strict_route: false`、`dns_mode: "disabled"`、`stack: "gvisor"`；不替换 macOS 默认路由和 `PrimaryInterface`，不劫持 UDP/53，不动系统 DNS。
- `route_exclude_address` 强制排除：
  - RFC1918 / Loopback / Link-Local / Multicast / Reserved；
  - `2.0.0.0/16` 与 `198.18.0.0/15`（aTrust 动态 `utun` 链路与虚拟 SPA 地址段）；
  - `100.64.0.0/10`（Tailscale tailnet + MagicDNS `100.100.100.100`）；
  - 启用 IPv6 时同时排除 `fc00::/7`、`fe80::/10`、`fd7a:115c:a1e0::/48`（ZeroTier / Tailscale / aTrust ULA）；
  - 当前 `scutil --dns` 里的系统 DNS `/32` 与 `corp_public_cidrs`。
- `udp_timeout: "1m"` + `udp_nat_max: 512` 防止双进程级联时 UDP 会话堆积导致 CPU 满核。

### 2.2 出站分层
| Outbound | 网卡绑定 | 用途 |
|---|---|---|
| `native` | 不绑定 | 跟随 macOS 目的路由表，将私网、`198.18.0.0/15`、企业域名自然落入 aTrust `utun` / ZeroTier `feth` / Tailscale `utun` |
| `uplink` | 绑定物理 `en*` | 绕过 TUN 直接出物理网卡，用于 `aTrust*` / `zerotier-one` / `sing-box` 进程、UDP/53 兜底，以及 `route` 模式下的 `geoip-cn` |
| `existing-core` | 本机 SOCKS5 | 将境外公网与办公室阻断域名送入用户态 `127.0.0.1:7890` 核心 |

### 2.3 aTrust + Tailscale MagicDNS 实测要点
- 当 Tailscale 启用 MagicDNS 时，macOS 首选 resolver 为 `100.100.100.100`（走 `utun11`），次级为 `119.29.29.29` / `223.5.5.5`（走 `en0`）。
- 实测 aTrust PF anchor 会随当前系统首选 DNS 拦截发往 `100.100.100.100` 的企业域名查询并返回内网 IP；因此 `doctor` 与 `tun up` 门禁将 `100.100.100.100` 校验为走 Tailscale `utun`，将其余公网 DNS 校验为走默认物理网卡 `en0`，绝不强行要求 MagicDNS 走物理网卡。

## 3. Config-Diff 零中断机制（`config_hash` vs `context_hash`）

`renderArtifacts()` 显式产出两个 SHA-256 哈希：
- `config_hash`：仅对规范化后的 `tun_config` 与 `blocked_ruleset` 计算；
- `context_hash`：对当前 Profile、网卡、网关、IPv6、aTrust 在线态、Tailscale 接口、系统 DNS 计算。

`watch` 与 `apply` 的决策规则：
1. `config_hash` 变化且连续稳定 `watch.stable_polls` 次 → 校验 `validateTunConfig` + `sing-box check` → 备份旧文件 → 原子落盘 → 重启 TUN 并跑 9 项门禁（任一失败恢复旧文件并拉回旧 TUN）→ 按需触发 `hooks.on_uplink_change` / `hooks.on_profile_change`。
2. `config_hash` 不变但 `context_hash` 变化（例如在办公室连上或断开 aTrust）→ **仅更新 `state/runtime.json`，不重启 TUN**，保证现有长连接零中断。

## 4. 一体化 7890 核心与系统代理守卫

- **核心身份校验（`src/core.ts`）**：通过 `lsof` + `ps` 校验 `7890` 与 `9090` 同属本配置 `sing-box` 进程，并通过直连（`--noproxy '*'`）请求 Clash API `/version` 确认健康；按 `core.auto_switch_group` 与公网 IPv6 实际连通性（`ping6`）切换策略组并回读确认。
- **系统代理守卫（`src/proxy.ts`）**：纯状态机 `computeGuardDecision` 产出 7 种明确决策（`ok` / `repair` / `off` / `paused` / `inactive` / `foreign-proxy` / `unhealthy-or-foreign-core`），保证：
  - 核心健康且未暂停时自动对齐当前主网络服务的 HTTP/HTTPS 代理与完整企业 bypass；
  - 核心掉线时只撤销本工具挂载的 `127.0.0.1:7890` 代理；
  - 检测到第三方 PAC / SOCKS / 外部代理时绝不覆盖；
  - 遵守用户显式暂停文件；
  - 核心日志超过 `max_core_log_bytes` 时以复制+截断方式轮转，不重启核心。

## 5. 已知边界

- **DNS 级拦截**：为保护 aTrust PF split-DNS，TUN 保持 `dns_mode: "disabled"`；办公室阻断绕行覆盖 SNI/Host 级拦截。浏览器等走 7890 系统代理的应用由核心 DoH 解析，不受影响。
- **Tailscale Exit Node**：与全局 TUN 争抢默认路由，互斥；检测到 exit node 时 `tun up` 拒绝启动。
- **非域名 UDP 协议**：`action: sniff` 仅覆盖 TLS/HTTP/QUIC SNI；纯 IP/自定义 UDP 协议需在 7890 核心按 IP/端口规则处理。
