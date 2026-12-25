<p align="center">
  <img src="assets/app-icon.png" width="112" height="112" alt="SingBox Coexist App Icon" />
</p>

<h1 align="center">SingBox Coexist</h1>

<p align="center">
  在 macOS 上让 <strong>sing-box</strong> 与 <strong>深信服 aTrust / Tailscale / ZeroTier</strong> 稳定共存的网络控制台
</p>

<p align="center">
  <a href="https://github.com/yuantongkang/singbox-atrust-coexist/actions/workflows/ci.yml"><img src="https://github.com/yuantongkang/singbox-atrust-coexist/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <img src="https://img.shields.io/badge/CI-macOS%20%7C%20Linux%20%7C%20Windows-38bdf8?style=flat-square" alt="CI: macOS | Linux | Windows" />
  <img src="https://img.shields.io/badge/CLI-tsn%20AOT%20Native-10b981?style=flat-square" alt="tsn native" />
  <img src="https://img.shields.io/badge/Desktop-Native%20Shell%20TSX-0d9488?style=flat-square" alt="nsh tsx" />
  <img src="https://img.shields.io/badge/License-MIT-64748b?style=flat-square" alt="MIT" />
</p>

SingBox Coexist 是一套面向 macOS 的网络控制面与原生桌面应用。它把 **sing-box TUN**、**用户态代理内核**、**macOS 系统代理**，以及 **aTrust / Tailscale / ZeroTier** 的共存策略统一收口到一份声明式 `coexist.yaml` 中，由单个原生二进制 `singbox-coexist` 负责网络探测、配置渲染、安全切换、健康检查与失败回滚，并附带一个原生 macOS 桌面工作台。

> [!NOTE]
> **为什么需要它**：同一台 Mac 上同时启用多个 VPN 与代理客户端时，各客户端都会创建虚拟网卡、修改路由、接管 DNS 或设置系统代理。直接开启全局 TUN 常见的结果是内网系统打不开、VPN 重连导致代理反复重启，或者系统代理设置被意外覆盖。本项目用一套可验证的规则处理这些冲突，而不是靠手工切换脚本。

> [!IMPORTANT]
> 本仓库只包含通用引擎、声明式配置模板与原生桌面 UI，**不包含任何个人订阅、代理节点、企业域名或私网信息**。本地 `coexist.yaml` 与所有运行态生成物均已加入 `.gitignore`。

## 目录

[核心特性](#核心特性) · [架构概览](#架构概览) · [目录结构](#目录结构) · [快速开始](#快速开始) · [声明式配置与 Profile](#声明式配置与-profile) · [CLI 命令速查](#cli-命令速查) · [原生桌面端](#原生桌面端) · [办公室阻断域名绕行](#办公室阻断域名绕行) · [跨平台 CI 与发布](#跨平台-ci-与发布) · [开发与测试](#开发与测试)

---

## 核心特性

- **多 VPN 共存**：保留 aTrust 动态 `utun` 路由与 PF split-DNS（兼容 Tailscale MagicDNS 作为首选 DNS），排除 ZeroTier `feth*`、Tailscale `100.64.0.0/10` 与 ULA 网段；检测到 Tailscale Exit Node 与全局 TUN 冲突时拒绝启动。
- **声明式 Profile 自动切换**：按网关 CIDR、aTrust 状态、IPv6 能力、默认接口与 SSID 等条件自动匹配家庭 / 办公室场景；多个 Profile 匹配度并列时直接报错（fail-closed），不会静默误切。
- **避免无谓重启的配置切换**：将实际渲染配置哈希（`config_hash`）与网络观测哈希（`context_hash`）分离。只有 `tun.json` 或阻断规则集真正变化时才重启 TUN；aTrust 上下线等仅影响观测态的变化只刷新 `state/runtime.json`，不中断现有连接。
- **代理内核与系统代理守卫**：校验用户态 sing-box 进程身份与 Clash API 健康状态，支持策略组切换与热重载；自动维护 macOS 系统 HTTP/HTTPS 代理及企业 bypass 列表，检测到第三方 PAC / SOCKS 时绝不覆盖，支持显式暂停与日志轮转。
- **原生双端体验**：CLI 由 [tsn](https://tsn.build/) 编译为独立原生二进制（无 Node / Python 运行时依赖），可直接运行或交由 `launchd` 托管；桌面端由 [Native Shell (nsh)](https://nsh.dev/) 的 TSX 模式构建，提供原生窗口、菜单栏托盘与 TUI。

---

## 架构概览

```mermaid
flowchart LR
    subgraph UI["桌面工作台 / 菜单栏托盘 / TUI (app/)"]
        APP["Native Shell TSX"]
    end

    subgraph CTL["singbox-coexist 原生控制面 (tsn AOT)"]
        CFG["coexist.yaml<br/>声明式配置 + Profiles"]
        ENG["网络探测 · 配置渲染 · 不变量校验<br/>config_hash / context_hash"]
        TUNCTL["TUN 控制<br/>9 项共存门禁 + 自动回滚"]
        CORECTL["代理内核与系统代理<br/>Clash API + networksetup"]
        WATCH["watch 守护进程<br/>LaunchDaemon"]
    end

    subgraph NET["macOS 网络栈"]
        TUN["sing-box TUN (root)<br/>gVisor · dns_mode=disabled · strict_route=false"]
        CORE["用户态代理内核 (sing-box)<br/>127.0.0.1:7890 · Clash API :9090"]
        VPN["aTrust / Tailscale / ZeroTier"]
        EN0["物理网卡 en0"]
    end

    APP -->|process.run --json| CTL
    CFG --> ENG
    ENG --> TUNCTL --> TUN
    ENG --> CORECTL --> CORE
    WATCH --> ENG
    WATCH --> CORECTL
    TUN -->|私网 · 198.18.0.0/15 · 企业域名| VPN
    TUN -->|geoip-cn / UDP 53 / VPN 进程| EN0
    TUN -->|境外公网 · 办公室阻断域名| CORE
```

### 一次切换如何避免断流

```mermaid
sequenceDiagram
    autonumber
    participant W as singbox-coexist watch
    participant N as 网络探测
    participant R as 渲染与校验
    participant S as state/runtime.json
    participant T as sing-box TUN
    participant P as 代理内核与系统代理

    loop 每 watch.interval_sec（默认 15s）
        W->>N: 探测网卡 / 网关 / IPv6 / DNS / aTrust / Tailscale
        W->>R: 选择 Profile + 渲染候选产物 + 计算 config_hash / context_hash
        W->>S: 对比上次落盘哈希
        alt config_hash 变化且连续稳定 stable_polls 次
            W->>R: 不变量校验 + sing-box check
            W->>S: 原子替换 tun.json / rulesets / state
            W->>T: 重启 TUN 并执行 9 项门禁（失败恢复旧配置）
        else config_hash 未变，仅 context_hash 变化（如 aTrust 上下线）
            W->>S: 静默更新观测态（不重启 TUN）
        end
        W->>P: 系统代理守卫 + 代理内核日志轮转 + Clash API 出口同步
    end
```

更详细的隔离边界、路由规则与实测注意事项见 [docs/architecture.md](docs/architecture.md)。

---

## 目录结构

```text
.
├── src/                             # 控制面源码（零外部 npm 依赖）
│   ├── cli.ts                       # 统一 CLI 入口（全部命令支持 --json）
│   ├── types.ts                     # 强类型与 JSON 契约
│   ├── yaml.ts                      # 零依赖 YAML 解析与序列化
│   ├── config.ts                    # Schema 校验、路径解析与 Profile 选择
│   ├── network.ts                   # macOS 网卡 / 路由 / DNS / VPN 探测
│   ├── render.ts                    # TUN / 金丝雀 / 阻断规则集渲染与双哈希
│   ├── core.ts                      # 代理内核健康校验与 Clash API 策略组切换
│   ├── proxy.ts                     # macOS 系统代理守卫、企业 bypass 与日志轮转
│   ├── tun.ts                       # TUN 生命周期、9 项门禁、回滚与配置差量应用
│   ├── doctor.ts                    # 全链路只读体检
│   ├── watch.ts                     # 统一守护循环
│   ├── service.ts                   # macOS LaunchDaemon 安装 / 卸载 / 状态
│   └── util.ts                      # IP / CIDR 数学、进程与原子文件工具
├── app/                             # Native Shell (nsh) TSX 原生桌面端
│   ├── App.tsx                      # 主窗口、应用菜单、快捷键与菜单栏托盘
│   ├── bridge.ts                    # 通过 process.run 调用 singbox-coexist --json
│   ├── views/                       # 7 个功能视图
│   ├── components/                  # 图标、按钮、开关等通用组件
│   ├── App.test.tsx                 # 无头 UI 测试
│   └── types.ts / format.ts
├── assets/                          # App 图标、托盘模板图标与 14 个界面 SVG 图标
├── configs/                         # 代理内核与单进程模式的参考配置片段
├── tests/                           # Node 单元测试与原生二进制一致性测试
├── docs/architecture.md             # 共存原理、模块边界与已知限制
├── .github/workflows/               # macOS / Linux / Windows CI 与 Release 流水线
├── coexist.yaml.example             # 声明式配置模板（复制为 coexist.yaml）
├── nsh.json                         # NSH 桌面应用清单与权限声明
├── package.json                     # tsn / nsh 常用脚本
└── tsconfig.json
```

---

## 快速开始

### 前置条件

- **运行环境**：macOS（Apple Silicon）。aTrust 探测、`networksetup`、`launchd` 等能力依赖 macOS 系统组件。
- **sing-box 1.14+**（构建时包含 `with_gvisor`）：
  - 一个由 root 运行的 TUN 实例（本项目负责渲染配置并启停）；
  - 一个用户态代理内核实例，默认监听 `127.0.0.1:7890` 并提供 Clash API `127.0.0.1:9090`（地址、端口与配置路径均可在 `coexist.yaml` 中修改）。
- **构建工具**：
  - [tsn](https://tsn.build/)：`curl -fsSL https://tsn.build/install.sh | sh`
  - [nsh](https://nsh.dev/)（仅桌面端需要）：`curl -fsSL https://nsh.dev/install.sh | sh`

### 1. 编译原生 CLI

```bash
git clone https://github.com/yuantongkang/singbox-atrust-coexist.git
cd singbox-atrust-coexist

# 类型检查并编译 stripped 原生二进制 -> dist/singbox-coexist
npm run check
npm run build:release

# 可选：链接到 PATH，便于 CLI 与桌面端自动发现
ln -sf "$PWD/dist/singbox-coexist" ~/.local/bin/singbox-coexist
```

### 2. 初始化并编辑 `coexist.yaml`

```bash
./dist/singbox-coexist init
# 编辑 coexist.yaml：填入 sing-box 路径、物理网卡 / 网关、企业域名与办公室阻断域名
```

### 3. 探测、渲染并启动

```bash
# 只读探测当前网络、命中的 Profile 与两个配置哈希
./dist/singbox-coexist detect

# 渲染 tun.json、rulesets/*、state/runtime.json 与 configs/core-egress.json
./dist/singbox-coexist render

# 启动 TUN（执行 9 项共存门禁，任意失败自动回滚）
sudo ./dist/singbox-coexist tun up

# 全链路只读体检（TUN、代理内核、系统代理、aTrust、Tailscale、ZeroTier、阻断域名）
./dist/singbox-coexist doctor

# 安装统一守护 LaunchDaemon（com.singbox.coexist.watch；加 --with-tun 同时常驻 TUN）
sudo ./dist/singbox-coexist service install --cli-bin "$PWD/dist/singbox-coexist"
```

> [!WARNING]
> **关停顺序**：完整关闭代理时，请先执行 `sudo ./dist/singbox-coexist tun down`，再停止用户态代理内核；否则 TUN 会把公网流量转发到已关闭的本地端口。

### 4. 启动桌面端（可选）

```bash
npm run ui:run      # macOS 原生窗口 + 菜单栏托盘
npm run ui:tui      # 终端 TUI 模式
npm run ui:package  # 打包为独立 macOS .app
```

---

## 声明式配置与 Profile

所有配置集中在一个被 git 忽略的 `coexist.yaml` 中，完整字段与注释见 [coexist.yaml.example](coexist.yaml.example)：

| 区块 | 作用 |
|---|---|
| `singbox` / `paths` | `tun_bin`、`core_bin`、`geoip_cn_path`，以及产物、日志与代理内核配置路径 |
| `tun` | 基础（回退）TUN 策略：`uplink`、`ipv4` / `ipv6`、`geoip_cn_mode`、`system_dns`、`corp_domains`、`blocked_domains` |
| `core` | 用户态代理内核的监听端口、Clash API 地址与密钥（默认从 `core_config` 自动读取）、IPv4 / IPv6 策略组与自动切组策略 |
| `proxy` | macOS 系统 HTTP/HTTPS 代理守卫、企业 bypass 列表、显式暂停文件与代理内核日志轮转阈值 |
| `probes` | aTrust 路由与三路 split-DNS 探针、ZeroTier / Tailscale 探针、办公室阻断域名 HTTP 探针 |
| `watch` / `hooks` | 轮询周期、稳定次数、系统代理守卫 / 策略组同步开关，以及 `on_uplink_change` / `on_profile_change` 钩子 |
| `profiles[]` | 多场景覆盖列表（如 `home` / `office`），支持按 `gateway_cidrs`、`atrust`、`ipv6`、`default_interfaces`、`ssids` 进行 AND 匹配 |

**Profile 匹配规则**：所有条件按 AND 计算，匹配度最高（specificity）的 Profile 生效；多个 Profile 并列最高时直接报错，不会猜测。办公室与家庭场景建议以 `gateway_cidrs` 为主要依据，不要把会随 VPN 重连抖动的 `atrust` 设为必需条件。

---

## CLI 命令速查

所有命令均支持 `-c/--config <path>`、`-p/--profile <name>` 与 `--json`：

| 命令 | 说明 |
|---|---|
| `singbox-coexist init [--force]` | 从 `coexist.yaml.example` 创建本地 `coexist.yaml` |
| `singbox-coexist status` | 汇总 Profile、网络、TUN、代理内核、系统代理、VPN 与守护进程状态 |
| `singbox-coexist detect` | 只读探测网络上下文、命中 Profile、`config_hash` 与 `context_hash` |
| `singbox-coexist render` | 渲染并校验 `tun.json`、`canary.json`、阻断规则集、`core-egress.json` 与 `state/runtime.json` |
| `singbox-coexist apply [profile] [--force] [--no-restart]` | 配置差量应用：渲染结果不变时只更新状态；有变化才重启 TUN，失败自动回滚 |
| `singbox-coexist doctor` | 运行全链路只读共存体检（含 aTrust 三路 split-DNS 与透明 `1.1.1.1` 穿透） |
| `sudo singbox-coexist tun up\|down\|restart\|status\|canary` | 管理 root TUN 生命周期与单 `/32` 金丝雀预演 |
| `singbox-coexist core status\|switch <auto\|ipv6\|ipv4\|组名>\|reload\|api` | 校验代理内核健康、切换 Clash API 策略组、校验后热重载，或输出桌面端直连 Clash API 所需的连接信息 |
| `singbox-coexist proxy status\|on\|off\|pause\|resume\|guard` | 管理 macOS 系统代理与企业 bypass，不覆盖第三方 PAC / SOCKS |
| `singbox-coexist watch [--once\|--daemon]` | 单次或常驻运行统一守护（TUN 差量切换 + 系统代理守卫 + 策略组同步 + 日志轮转） |
| `sudo singbox-coexist service status\|install\|uninstall` | 托管 macOS LaunchDaemon（安装时自动清理旧版 `com.singbox.tun.watch`，避免双守护冲突） |
| `singbox-coexist logs [tun\|core\|watch] [--lines N]` | 输出 TUN、代理内核或守护进程的最近日志 |
| `singbox-coexist blocked` | 输出当前 Profile 生效的阻断域名与 HTTP 探针 URL |

---

## 原生桌面端

桌面端位于 `app/`，使用 [Native Shell (nsh)](https://nsh.dev/) 的 **TSX 模式**，通过 `process.run` 调用 `singbox-coexist --json` 获取状态，并直连本机 Clash API 获取实时流量、连接、节点与日志。桌面端自身以普通用户态运行，特权 TUN 启停通过系统管理员授权完成。

**7 个功能视图**（`⌘1` ~ `⌘7` 切换，`⌘R` 刷新）：

| 视图 | 能力 |
|---|---|
| **总览** | 一键开关 TUN 与系统代理、60 秒实时流量图、四栈共存状态条、当前 Profile 与快捷操作 |
| **代理节点** | 查看 Clash API 策略组与节点，支持搜索、按延迟排序、单节点 / 整组测速与点击切换 |
| **实时连接** | 展示目标主机 / 端口、源进程、命中规则、代理链与上下行流量，支持过滤、排序、断开单条与全部断开 |
| **规则与阻断** | 搜索代理内核路由规则，并查看当前 Profile 生效的阻断域名 |
| **四栈共存** | aTrust / Tailscale / ZeroTier / 系统 DNS / 系统代理守卫矩阵，以及全链路 `doctor` 体检结果 |
| **运行日志** | 代理内核实时日志（Clash API WebSocket）、TUN 日志与守护进程日志 |
| **偏好设置** | 浅色 / 深色 / 跟随系统主题、出口模式（自动 / IPv6 / IPv4）、校验并重载代理内核、立即同步 Profile |

**菜单栏托盘**：显示状态圆点、当前 Profile 与下行速率，可快速打开主窗口、选择代理节点、运行全链路体检、暂停 / 恢复系统代理、自动同步 Profile 或退出。

**应用图标与界面素材**：App 图标（`assets/app-icon.png`，1024×1024 RGBA 透明通道，符合 macOS HIG 824px 超椭圆安全边距）、菜单栏模板图标（`assets/tray-icon.svg`）与 14 个统一线宽 SVG 图标（`assets/icons/`）均随应用打包。

---

## 办公室阻断域名绕行

部分办公室网关会按 TLS SNI / HTTP Host 拦截视频、游戏等域名。办公室 Profile 启用 `tun.geoip_cn_mode: route` 后，TUN 会先嗅探域名，把命中 `blocked_domains` 的连接送入本地代理内核（默认 `127.0.0.1:7890`）绕开拦截，其余流量按规则走直连或原生路由：

```mermaid
flowchart TD
    A["连接进入 TUN"] --> B{"私网 / aTrust / Tailscale CIDR"}
    B -->|命中| N["native 出站<br/>跟随系统路由"]
    B -->|未命中| C{"aTrust / ZeroTier / sing-box 进程<br/>或 UDP/53"}
    C -->|命中| U["uplink 出站<br/>绑定物理网卡 en0"]
    C -->|未命中| D["action: sniff"]
    D --> E{"命中 blocked_domains？"}
    E -->|是| P["existing-core 出站<br/>本地代理内核 127.0.0.1:7890"]
    E -->|否| F{"企业 / 本地域名？"}
    F -->|是| N
    F -->|否| G{"geoip-cn 规则集？"}
    G -->|是| U
    G -->|否| P
```

> [!CAUTION]
> - `blocked_domains` 非空时仅允许 `geoip_cn_mode: route`，配置为 `exclude` 会在渲染阶段直接报错（fail-closed）；
> - 用户态代理内核需要启用 `action: sniff` 与对应代理规则，可参考渲染生成的 `rulesets/core-blocked-snippet.json` 一次性合并；若内核已有等价规则则无需重复配置；
> - 为保护 aTrust 的 PF split-DNS，TUN 保持 `dns_mode: "disabled"`，本方案针对 **TLS SNI / HTTP Host 级阻断** 生效；通过系统代理访问的应用由代理内核的 DoH 解析，不受影响；纯 IP / 自定义 UDP 协议需在代理内核中按 IP / 端口规则处理。

---

## 跨平台 CI 与发布

**CI**（[.github/workflows/ci.yml](.github/workflows/ci.yml)，在 `push` / `pull_request` 到 `main` 及手动触发时运行）：

| 任务 | 平台 | 内容 |
|---|---|---|
| `Node Tests` | macOS / Linux / Windows | `node --test tests/*.test.ts` |
| `tsn Native CLI` | macOS arm64 / Linux x86_64 | `tsn check`、`tsn build --release --strip`、`REQUIRE_NATIVE_PARITY=1` 一致性测试，并上传原生 CLI 产物 |
| `NSH Desktop App` | macOS / Linux / Windows | `nsh check` / `nsh test` / `nsh build` / `nsh package`，并上传三平台桌面打包产物 |

> [!NOTE]
> 上游 `tsn` 目前未提供 Windows 预编译包，因此 Windows 运行 Node 单元测试与 NSH 桌面端打包，不构建原生 CLI。实际的 aTrust / `networksetup` / `launchd` 集成仍仅在 macOS 上运行。

**Release**（[.github/workflows/release.yml](.github/workflows/release.yml)，推送 `v*` tag 或手动触发）：自动构建 macOS / Linux 原生 CLI 归档与三平台桌面安装包，生成 `SHA256SUMS.txt` 并发布 GitHub Release。

---

## 开发与测试

```bash
npm run check          # tsn 类型检查
npm run build:release  # 编译 release 原生二进制
npm test               # 后端单元测试 + tsn 原生二进制与 Node 一致性测试
npm run ui:check       # NSH TSX 类型检查
npm run ui:test        # NSH 无头 UI 测试
```

更多资料：

- [架构与实现原理](docs/architecture.md)
- [声明式配置模板](coexist.yaml.example)
- [代理内核参考片段](configs/core-snippet.example.json)
- [单进程合并参考模板](configs/single-process.example.json)

## License

[MIT](LICENSE)
