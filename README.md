<p align="center">
  <img src="assets/app-icon.png" width="112" height="112" alt="SingBox Coexist App Icon" />
</p>

<h1 align="center">singbox-atrust-coexist</h1>

<p align="center">
  macOS 下 <strong>sing-box TUN（1.14+）+ 7890 核心 + 系统代理守卫</strong> 与 <strong>深信服 aTrust / Tailscale / ZeroTier</strong> 的一体化共存控制面与原生桌面端
</p>

<p align="center">
  <a href="https://github.com/yuantongkang/singbox-atrust-coexist/actions/workflows/ci.yml"><img src="https://github.com/yuantongkang/singbox-atrust-coexist/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-38bdf8?style=flat-square" alt="macOS Linux Windows" />
  <img src="https://img.shields.io/badge/backend-tsn%20AOT%20Native-10b981?style=flat-square" alt="tsn native" />
  <img src="https://img.shields.io/badge/desktop%20ui-Native%20Shell%20TSX-0d9488?style=flat-square" alt="nsh tsx" />
  <img src="https://img.shields.io/badge/license-MIT-64748b?style=flat-square" alt="MIT" />
</p>

基于 **[tsn](https://tsn.build/)**（TypeScript 原生 AOT 单二进制 CLI & 守护进程）与 **[Native Shell (nsh)](https://nsh.dev/)**（TSX 模式原生 macOS 桌面窗口 / 菜单栏托盘 / TUI），配置收口为单一声明式 `coexist.yaml`。

> [!IMPORTANT]
> 本仓库只包含通用引擎、声明式配置模板与原生桌面 UI，**不包含任何个人订阅、代理节点、企业域名或私网信息**。本地 `coexist.yaml` 与所有运行态生成物均已 gitignore。

## 导航

[核心特性](#核心特性) · [架构概览](#架构概览) · [目录结构](#目录结构) · [快速开始](#快速开始) · [声明式配置与 Profile](#声明式配置与-profile) · [CLI 命令速查](#cli-命令速查) · [原生桌面与托盘 UI](#原生桌面与托盘-ui) · [办公室阻断域名绕行](#办公室阻断域名绕行) · [测试与校验](#测试与校验)

---

## 核心特性

- **四栈共存保护**：保留 aTrust 动态 `utun` 路由与 PF split-DNS（兼容 Tailscale MagicDNS 作为主 DNS）、ZeroTier `feth*`、Tailscale `100.64.0.0/10` / ULA 与 exit node 互斥保护。
- **一体化控制面**：单二进制 `singbox-coexist` 同时托管：
  - root 侧 **TUN 生命周期 + 9 项共存门禁 + 失败自动回滚**；
  - 用户态 **7890 核心健康校验 + Clash API 策略组切换**（按 IPv6 可达性或 Profile 自动切组）；
  - **macOS 系统 HTTP/HTTPS 代理守卫**（自动跟随主服务、校验完整企业 bypass、绝不覆盖第三方 PAC/SOCKS、遵守显式暂停、自动轮转核心日志）；
  - 物理网卡 / Profile 切换时的通用 **Hook 联动**（自动输出 `core-egress.json` 并触发自定义重载命令）。
- **零中断配置差量重启（Config-Diff）**：把**有效配置哈希（`config_hash`）**与**网络观测哈希（`context_hash`）**分离。只有 `tun.json` / 阻断规则集真正发生变化才原子重启 TUN；单纯 aTrust 上下线等观测态变化**只刷新状态、绝不断流**。
- **原生双端体验**：
  - 后端零外部运行时依赖，`tsn build --release --strip` 编出独立 macOS arm64 原生可执行文件（~8.7 MB），`LaunchDaemon` 直接托管，告别 Bash/Python 双轨脚本与 PATH/HOME 坑；
  - 前端使用 `nsh` TSX 模式提供原生 AppKit 控制台、菜单栏状态托盘（`Tray.set`）与终端 TUI。

---

## 架构概览

```mermaid
flowchart LR
    subgraph UI["原生桌面 / 托盘 / TUI (nsh TSX)"]
        APP["app/App.tsx<br/>Window + Menu Bar Tray"]
    end

    subgraph CTL["singbox-coexist 原生单二进制 (tsn AOT)"]
        CFG["coexist.yaml<br/>声明式配置 + Profiles"]
        ENG["探测 · 渲染 · 不变量校验<br/>config_hash / context_hash"]
        TUNCTL["TUN 控制器<br/>9 项门禁 + 回滚"]
        CORECTL["Core & Proxy 守卫<br/>Clash API + networksetup"]
        WATCH["统一守护 (watch)<br/>LaunchDaemon"]
    end

    subgraph NET["macOS 四栈网络"]
        TUN["sing-box TUN (root, gVisor)<br/>dns_mode=disabled, strict_route=false"]
        CORE["7890 核心 (用户态)<br/>mixed + Clash API 9090"]
        VPN["aTrust utun / Tailscale utun / ZeroTier feth"]
        EN0["物理网卡 en0 直连"]
    end

    APP -->|process.run --json| CTL
    CFG --> ENG
    ENG --> TUNCTL --> TUN
    ENG --> CORECTL --> CORE
    WATCH --> ENG
    WATCH --> CORECTL
    TUN -->|私网 · 198.18/15 · 企业域名| VPN
    TUN -->|geoip-cn / UDP 53 / VPN 进程| EN0
    TUN -->|境外公网 + 办公室阻断域名| CORE
```

### 零中断切换流程

```mermaid
sequenceDiagram
    autonumber
    participant W as singbox-coexist watch
    participant N as Network Detector
    participant R as Renderer & Validator
    participant S as state/runtime.json
    participant T as sing-box TUN
    participant P as Core & Proxy Guard

    loop 每 watch.interval_sec（默认 15s）
        W->>N: 探测网卡 / 网关 / IPv6 / DNS / aTrust / Tailscale
        W->>R: 选 Profile + 渲染候选产物 + 计算 config_hash / context_hash
        W->>S: 对比上次落盘哈希
        alt config_hash 变化且连续稳定 stable_polls 次
            W->>R: 不变量校验 + sing-box check
            W->>S: 原子替换 tun.json / rulesets / state
            W->>T: 重启 TUN 并校验 9 项门禁（失败恢复旧配置）
        else config_hash 未变，仅 context_hash 变化（如 aTrust 上下线）
            W->>S: 静默更新观测态（零重启，不断现有连接）
        end
        W->>P: 系统代理守卫 + 核心日志轮转 + Clash API 出口同步
    end
```

详见 [docs/architecture.md](docs/architecture.md)。

---

## 目录结构

```text
.
├── package.json                     # tsn & nsh 常用脚本
├── tsconfig.json                    # TypeScript 严格模式配置（tsn / Node）
├── nsh.json                         # Native Shell (nsh) 桌面应用清单
├── coexist.yaml.example             # 声明式 YAML 配置模板（复制为 coexist.yaml）
├── src/                             # tsn 原生单二进制控制面源码（零外部 npm 依赖）
│   ├── cli.ts                       # 统一 CLI 入口（全部支持 --json）
│   ├── types.ts                     # 全量强类型与 JSON 契约
│   ├── yaml.ts                      # 零依赖 YAML 解析与序列化
│   ├── config.ts                    # Schema 校验、路径解析与 Profile 选择器
│   ├── network.ts                   # macOS 网卡 / 路由 / DNS / VPN 探测
│   ├── render.ts                    # TUN / Canary / 阻断规则集渲染、不变量校验与双哈希
│   ├── core.ts                      # 7890 核心身份校验、Clash API 策略组切换与重载
│   ├── proxy.ts                     # macOS 系统代理守卫、企业 bypass 与核心日志轮转
│   ├── tun.ts                       # TUN 启停、9 项门禁、自动回滚、Canary 与 config-diff 应用
│   ├── doctor.ts                    # 全链路只读体检
│   ├── watch.ts                     # 统一守护循环
│   ├── service.ts                   # macOS LaunchDaemon 安装 / 卸载 / 状态
│   └── util.ts                      # IP/CIDR 数学库、进程工具与原子文件操作
├── app/                             # Native Shell (nsh) TSX 原生桌面 + 托盘 UI
│   ├── App.tsx                      # 主窗口 + 菜单栏托盘（Tray.set）
│   ├── bridge.ts                    # 通过 nsh process.run 对接 singbox-coexist
│   ├── types.ts                     # UI 视图模型
│   ├── App.test.tsx                 # nsh 无头 UI 测试
│   └── tsconfig.json                # NSH TSX 类型配置
├── configs/                         # 通用参考模板
│   ├── core-snippet.example.json    # 7890 核心防环回 + aTrust 保护 + sniff 最小片段
│   └── single-process.example.json  # 单进程合并参考模板
├── tests/                           # Node 单元测试 + tsn 原生二进制一致性测试
└── docs/architecture.md             # 共存机制与排坑文档
```

---

## 快速开始

### 前置条件

- macOS Apple Silicon (`darwin/arm64`)
- `sing-box` 1.14+（含 `with_gvisor`）及运行中的用户态核心（默认 `127.0.0.1:7890` + Clash API `9090`）
- 构建后端二进制：[tsn](https://tsn.build/)（`curl -fsSL https://tsn.build/install.sh | sh`）
- 运行/打包原生桌面 UI：[nsh](https://nsh.dev/)（`curl -fsSL https://nsh.dev/install.sh | sh`）

### 1. 编译原生控制面 CLI

```bash
# 类型检查并编译 stripped 原生二进制 -> dist/singbox-coexist
npm run check
npm run build:release

# 可选：链接到 PATH，方便 CLI 与桌面 UI 自动发现
ln -sf "$PWD/dist/singbox-coexist" ~/.local/bin/singbox-coexist
```

### 2. 初始化并编辑 `coexist.yaml`

```bash
./dist/singbox-coexist init
# 编辑 coexist.yaml：填入真实 sing-box 路径、企业域名、网关 CIDR 与办公室阻断域名
```

### 3. 渲染、检查并启动

```bash
# 查看当前网络探测与 Profile 匹配
./dist/singbox-coexist detect

# 渲染 configs/tun.json、rulesets/*、state/runtime.json、configs/core-egress.json
./dist/singbox-coexist render

# 启动 TUN（自动执行 9 项共存门禁，任意失败自动回滚）
sudo ./dist/singbox-coexist tun up

# 一体化全链路体检（TUN + 7890 核心 + 系统代理 + aTrust + Tailscale + ZeroTier + 阻断域名）
./dist/singbox-coexist doctor

# 安装统一守护 LaunchDaemon（com.singbox.coexist.watch；加 --with-tun 同时常驻 TUN）
sudo ./dist/singbox-coexist service install --cli-bin "$PWD/dist/singbox-coexist"
```

> [!WARNING]
> **关停顺序**：完整关闭代理时，请先执行 `sudo ./dist/singbox-coexist tun down`，再停止 `7890` 核心，避免 TUN 把公网流量发往已关闭的本地端口。

---

## 声明式配置与 Profile

所有配置集中在一个 gitignored 的 `coexist.yaml`（完整字段见 [coexist.yaml.example](coexist.yaml.example)）：

| 区块 | 作用 |
|---|---|
| `singbox` / `paths` | `tun_bin`、`core_bin`、`geoip_cn_path` 与产物/日志路径 |
| `tun` | 基础（回退）TUN 策略：`uplink`、`ipv4`/`ipv6`、`geoip_cn_mode`、`system_dns`、`corp_domains`、`blocked_domains` |
| `core` | 7890 核心端口、Clash API 地址/密钥（默认自动从 `core_config` 读取）、IPv6/IPv4 自动切组策略 |
| `proxy` | macOS 系统 HTTP/HTTPS 代理守卫、完整企业 bypass 列表、显式 pause 文件、核心日志自动轮转阈值 |
| `probes` | aTrust 路由与三路 split-DNS 探测、ZeroTier/Tailscale 探针、办公室阻断域名 HTTP 探针 |
| `watch` / `hooks` | 轮询周期、稳定次数、代理守卫/核心切组开关，以及 `on_uplink_change` / `on_profile_change` 通用钩子 |
| `profiles[]` | 多场景覆盖列表（如 `home` / `office`），支持按 `gateway_cidrs`、`atrust`、`ipv6`、`default_interfaces`、`ssids` 进行 AND 匹配，高 specificity 胜出，同分报错 fail-closed |

> [!TIP]
> 办公室与家庭建议主要按 `match.gateway_cidrs` 区分，不要把会随 VPN 重连抖动的 `match.atrust` 设为必需条件。

---

## CLI 命令速查

所有命令均支持 `-c/--config <path>`、`-p/--profile <name>` 与 `--json`：

| 命令 | 说明 |
|---|---|
| `singbox-coexist status [--json]` | 一屏汇总 Profile、网络、TUN、7890 核心、系统代理、aTrust/Tailscale/ZeroTier 与 Watcher 状态 |
| `singbox-coexist detect [--json]` | 只读探测网络上下文、命中 Profile、`config_hash` 与 `context_hash` |
| `singbox-coexist render` | 渲染并校验 `tun.json`、`canary.json`、阻断规则集、`core-egress.json` 与 `state/runtime.json` |
| `singbox-coexist apply [profile] [--force] [--no-restart]` | Config-diff 应用：渲染配置不变时只更新状态不断流；有变化才重启 TUN（失败自动回滚） |
| `singbox-coexist doctor [--json]` | 运行全链路 24+ 项只读共存体检（含 aTrust 三路 split-DNS 与透明 `1.1.1.1` 穿透） |
| `sudo singbox-coexist tun up\|down\|restart\|status\|canary` | 管理 root TUN 生命周期与单 `/32` 金丝雀预演 |
| `singbox-coexist core status\|switch <auto\|ipv6\|ipv4\|组名>\|reload` | 校验 7890 核心身份、切换 Clash API 策略组或校验后热重载 |
| `singbox-coexist proxy status\|on\|off\|pause\|resume\|guard` | 管理 macOS 系统代理与企业 bypass，绝不覆盖第三方 PAC/SOCKS |
| `singbox-coexist watch [--once\|--daemon]` | 单次或常驻运行统一守护（TUN 差量切换 + 系统代理守卫 + 核心出口同步 + 日志轮转） |
| `sudo singbox-coexist service status\|install\|uninstall` | 托管 macOS LaunchDaemon（自动清理旧版 `com.singbox.tun.watch` 防止双守护冲突） |

---

## 原生桌面与托盘 UI

前端位于 `app/`，采用 [Native Shell (nsh)](https://nsh.dev/) 的 **TSX 模式**，直接通过 `process.run` 与原生 `singbox-coexist` 通信：

```bash
# 运行 macOS 原生窗口 + 菜单栏托盘
npm run ui:run

# 或以终端 TUI 模式运行同一套 TSX 代码
npm run ui:tui

# 打包为独立 macOS .app
npm run ui:package
```

界面能力（对标 Surge / Clash Verge Rev 的 macOS 原生双栏工作台）：
- **原生融合标题栏 + 双栏侧边导航**：支持深浅色主题即时切换与 `⌘1`~`⌘7` / `⌘R` 快捷键，左下角内置 Clash Verge 风格实时流量波形舱（上/下行速率、核心内存、活跃连接数）；
- **总览工作台**：原生 `<Switch>` 一键开关 TUN 与系统代理、60 秒 `<Canvas>` 双线实时流量面积图、六节点四栈共存拓扑条与快速场景切换；
- **代理节点与一键测速**：直连本机 Clash API（`127.0.0.1:9090`），支持全部策略组切换、节点搜索、按延迟排序、单节点与整组并发测速及点击秒切节点；
- **实时连接监控台**：实时展示目标主机/端口、源进程名、命中规则、代理链与上下行流量，支持搜索、排序、单条断开与一键全断；
- **规则与办公室阻断域名**：可搜索全部核心路由规则，并独立查看当前 Profile 生效的 SNI 阻断绕行域名；
- **四栈共存与体检 / 三源实时日志**：展示 aTrust / Tailscale / ZeroTier 与系统代理守卫矩阵、全链路 24 项 `doctor` 体检，以及 7890 核心 WebSocket 实时日志流 / TUN / Watcher 日志；
- **菜单栏托盘**：实时彩色圆点 + 当前 Profile 与下行速率，支持一键开窗、切节点、暂停系统代理与全链路体检；特权 TUN 启停走系统管理员授权，UI 始终用户态运行。

---

## 办公室阻断域名绕行

办公室网关按 TLS SNI / HTTP Host 拦截抖音、B 站、游戏平台时，办公室 Profile 启用 `tun.geoip_cn_mode: route`：

```mermaid
flowchart TD
    A["连接进入 TUN"] --> B{"私网 / aTrust / Tailscale CIDR"}
    B -->|命中| N["native（跟随系统路由）"]
    B -->|未命中| C{"aTrust / ZeroTier / sing-box 进程或 UDP/53"}
    C -->|命中| U["uplink（bind_interface: en0）"]
    C -->|未命中| D["action: sniff (300ms)"]
    D --> E{"命中 blocked_domains？"}
    E -->|是| P["existing-core (127.0.0.1:7890)"]
    E -->|否| F{"企业 / 本地域名？"}
    F -->|是| N
    F -->|否| G{"geoip-cn 规则集？"}
    G -->|是| U
    G -->|否| P
```

> [!CAUTION]
> - `blocked_domains` 非空时禁止 `geoip_cn_mode: exclude`，渲染器直接报错 fail-closed；
> - 7890 核心侧需具备 `action: sniff` 与对应代理规则（可用生成的 `rulesets/core-blocked-snippet.json` 一次性合并；若核心已有等价规则则无需重复配置）；
> - 本方案保持 `dns_mode: "disabled"` 以保护 aTrust PF split-DNS，针对 **SNI/Host 阻断** 生效；若遇纯 DNS 级拦截，走 7890 系统代理的应用由核心 DoH 处理不受影响。

---

## 测试与校验

```bash
# 1. tsn 编译与静态检查
npm run check
npm run build:release

# 2. 后端单元测试 + tsn 原生二进制与 Node 一致性测试
npm test

# 3. NSH TSX 类型检查与无头 UI 测试
npm run ui:check
npm run ui:test

# 4. 本机全链路只读体检
./dist/singbox-coexist doctor
```

## License

[MIT](LICENSE)
