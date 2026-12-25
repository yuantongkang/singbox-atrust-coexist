# singbox-atrust-coexist

macOS 下 **sing-box TUN（1.14+）** 与 **深信服 aTrust**、**ZeroTier**、**Tailscale** 的共存配置与启动门禁脚本。

支持：

- **共存保护**：aTrust 动态 `utun` 路由与 PF split-DNS、ZeroTier `feth*`、Tailscale `100.64.0.0/10` / exit node；
- **家庭 / 办公室 Profile 自动切换**：按网关 CIDR、aTrust 在线状态、IPv6、网卡、DNS 选择 profile；
- **办公室阻断域名绕行**：按 TLS SNI / HTTP Host 嗅探抖音、游戏等域名，优先交给原 `7890` 核心走代理；
- **安全启停与回滚**：金丝雀预演、启动门禁、只读体检、LaunchDaemon 常驻与网络 watcher。

> [!IMPORTANT]
> 本仓库只包含通用配置模板、渲染器、启停与验证脚本，**不包含任何个人订阅、代理节点、企业域名或私网信息**。本地 `coexist.env`、`profiles/*.env` 与生成物均已 gitignore。

## 导航

[工作原理](#工作原理) · [目录结构](#目录结构) · [快速开始](#快速开始) · [网络 Profile 与自动切换](#网络-profile-与自动切换) · [办公室阻断域名绕行](#办公室阻断域名绕行) · [Tailscale 共存](#tailscale-共存) · [已知边界与局限](#已知边界与局限) · [本地测试与校验](#本地测试与校验)

---

## 工作原理

默认采用**权限隔离的双进程架构**（也提供[单进程合并模板](configs/single-process.example.json)）：

- 只有极简 TUN 前端以 `root` 运行；
- 原有订阅生成器、Clash API、系统代理与热重载全部留在普通用户态 `7890` 核心；
- 停止 TUN 不影响 `7890` 核心。

```mermaid
flowchart LR
    subgraph APPS[应用]
        A1["不读系统代理的应用"]
        A2["浏览器 / 读取系统代理的应用"]
    end

    subgraph TUN[sing-box TUN 前端 · root · gVisor · dns_mode=disabled]
        T0["TUN 入站路由"]
        T1["私网 · 198.18.0.0/15 · 2.0.0.0/16<br/>企业域名 · 100.64.0.0/10 · fd7a:115c:a1e0::/48"]
        T2["geoip-cn · 系统 DNS · 企业公网段<br/>（exclude 模式：排除在 TUN 外）"]
        T3["aTrust / ZeroTier / sing-box 进程<br/>UDP/53"]
        T4["其余境外公网"]
        T0 --> T1
        T0 --> T2
        T0 --> T3
        T0 --> T4
    end

    A1 --> T0
    T1 --> NATIVE["native（不绑网卡，跟随系统路由）"]
    T2 --> EN0["物理网卡 en0 直连"]
    T3 --> UPLINK["uplink（bind_interface: en0）"]
    T4 --> CORE["existing-core（SOCKS5 127.0.0.1:7890）"]
    NATIVE --> VPN["aTrust utun / ZeroTier feth / Tailscale utun"]
    A2 --> SYSPROXY["系统代理 127.0.0.1:7890"] --> CORE
    CORE --> CORE2["原 sing-box 核心（普通用户态，公网出站 bind_interface: en0）"]
```

| 出站 | 是否绑定物理网卡 | 用途 |
|---|---|---|
| `native` | 否 | 跟随 macOS 目的路由：aTrust `utun`、ZeroTier `feth*`、Tailscale `utun`、私网 |
| `uplink` | 是（`en0` / `auto`） | 绕过 TUN 直接从物理网卡发出：aTrust / ZeroTier / sing-box 进程、UDP/53 |
| `existing-core` | 否（本机 SOCKS5） | 把剩余公网流量交给原 `127.0.0.1:7890` 核心分流 |

解决的核心故障：

| 故障 | 处理方式 |
|---|---|
| aTrust `utun` 路由被 `strict_route` 或默认路由覆盖 | `strict_route: false` + 私网/`198.18.0.0/15`/`2.0.0.0/16` 排除 + 不替换默认路由 |
| aTrust PF split-DNS（UDP/53）被 TUN 劫持 | `dns_mode: disabled` + 系统 DNS `/32` 排除 + `port 53 → uplink` |
| ZeroTier `feth*` 私网 / IPv6 ULA 被吞 | `fc00::/7`、`fe80::/10`、`198.18.0.0/15` 等加入排除与 `native` 规则 |
| 双进程 TUN 级联环回与 UDP 会话堆积 | 核心公网出站 `bind_interface` + `udp_timeout: 1m` + `udp_nat_max: 512` |
| Tailscale CGNAT / MagicDNS / exit node 冲突 | 排除 `100.64.0.0/10` 与 `fd7a:115c:a1e0::/48`；检测到 exit node 拒绝启动 |
| 家庭 / 办公室网络策略相反 | `profiles/*.env` 自动匹配 + 指纹 watcher 自动切换 |
| 办公室网关按 SNI / Host 拦截抖音 / 游戏域名 | 办公室 `route` 模式：先嗅探命中域名，再交给 `existing-core` 代理 |

详见 [docs/architecture.md](docs/architecture.md)。

---

## 目录结构

```text
.
├── coexist.env.example              # 本地参数模板（复制为 gitignored 的 coexist.env）
├── profiles/
│   ├── office.env.example           # 办公室 profile：网关 CIDR + 阻断域名 + 关闭 IPv6 TUN
│   └── home.env.example             # 家庭 profile：网关 CIDR + geoip-cn 排除快路径
├── configs/
│   ├── tun.example.json             # 双进程 TUN 前端示例配置
│   ├── canary.example.json          # 单 IP /32 低风险金丝雀测试配置
│   ├── core-egress.example.json     # 原代理核心物理出口网卡 sidecar 示例
│   ├── core-snippet.example.json    # 原代理核心防环回 + aTrust 保护 + sniff 最小片段
│   └── single-process.example.json  # 单进程（mixed + tun 合并）共存示例配置
├── scripts/
│   ├── render-config.py             # 探测网络 → 选 profile → 渲染 TUN/状态/阻断规则集并校验
│   ├── apply-profile.sh             # 一键应用 profile（校验 + 替换 + 重启运行中 TUN / 回滚）
│   ├── watch-network.sh             # 轮询网络指纹，稳定变化后自动调用 apply-profile.sh auto
│   ├── try-canary.sh                # 限时 25 秒单 /32 金丝雀预演
│   ├── trial-tun.sh                 # 临时启停 TUN（不装自启；门禁失败自动回滚）
│   ├── verify-tun.sh                # 只读共存体检（路由 / aTrust / DNS / 阻断域名探针 / 透明穿透）
│   ├── install-tun.sh               # 安装/卸载 LaunchDaemon（含网络 watcher）
│   └── common.sh                    # 公共脚本函数（env / runtime state / 探测解析）
├── docs/architecture.md             # 共存机制、UDP/CPU 排坑、profile 路由顺序与边界
└── tests/test_coexistence.py        # 离线单元测试
```

gitignored 生成物：

- `configs/tun.json`：渲染后的 TUN 前端配置
- `configs/canary.json`：金丝雀配置
- `configs/runtime.env`：当前激活 profile、网络上下文、解析后的网卡/DNS/IPv6、指纹
- `rulesets/blocked-domains.json`：办公室阻断域名 source 规则集（office 写入域名，home/base 写成空规则）
- `rulesets/core-blocked-snippet.json`：给 `7890` 核心合并的阻断域名路由片段

---

## 快速开始

### 前置条件

- macOS + `sing-box` 1.14+（需含 `with_gvisor`，如 Homebrew `sing-box` 或官方 release）
- 已有在 `127.0.0.1:7890` 监听的代理核心（`mixed` 或 `socks` inbound）
- `jq`、`python3`（macOS 自带）

### 1. 配置原代理核心（必做，防双进程环回）

完整最小结构见 [configs/core-snippet.example.json](configs/core-snippet.example.json)：

- 所有**公网代理节点**和**公网 `direct`** 设置 `"bind_interface": "en0"`（换网卡时同步；也可用 `--core-egress-output configs/core-egress.json` 生成 sidecar 给核心生成器消费）；
- 新增不绑网卡的 `direct-native`：`198.18.0.0/15`、`2.0.0.0/16`、企业域名、`aTrust`/`ZeroTier` 进程、`resolve` 后 `ip_is_private: true` 都走它；
- 保持 `"auto_detect_interface": false`；
- 核心 DNS 把企业域名后缀路由给 `type: "local"`（系统解析器），公网域名走 DoH/DoT；
- 核心 `route.rules` 靠前位置加入 `{"action": "sniff", "timeout": "300ms"}`：TUN 经 SOCKS 转交的是目标 IP，核心需要靠嗅探恢复域名才能命中域名规则。

### 2. 生成本地配置

```bash
cp coexist.env.example coexist.env
# 按实际网络填写网关 CIDR 与阻断域名
cp profiles/office.env.example profiles/office.env
cp profiles/home.env.example profiles/home.env

# 自动探测当前网络并选择 profile，渲染 TUN / runtime.env / 阻断规则集
python3 scripts/render-config.py --core-egress-output configs/core-egress.json

# 校验生成的 TUN 配置
sing-box check -c configs/tun.json
```

> [!TIP]
> 建议把 SagerNet 官方 `geoip-cn.srs` 下载到本地，在 `coexist.env` 填写 `GEOIP_CN_PATH`，实现零延迟离线启动；留空时默认使用官方 `remote` 规则集并通过 `existing-core` 下载。相对路径按仓库根目录解析并以绝对路径写入配置；文件不存在时渲染直接失败。

`render-config.py` 常用参数：

| 参数 | 作用 |
|---|---|
| `--profile auto\|base\|<name>` | 覆盖 `COEXIST_PROFILE`，强制指定 profile |
| `--detect-json` | 打印当前网络上下文、命中的 profile、指纹（不改配置） |
| `--detect-profile` | 只打印当前选中的 profile 名 |
| `--fingerprint` | 打印当前有效配置指纹（watcher 使用） |
| `--auto-detect-dns` | 把当前 `scutil --dns` 额外并入排除列表 |
| `--check-only <config.json>` | 只校验已渲染配置的共存不变量 |
| `--blocked-ruleset-output` / `--core-blocked-snippet-output` | 覆盖阻断规则集 / 核心片段输出路径 |

### 3. 可选：25 秒单 IP 金丝雀预演

只接管 1 个公网 `/32`，25 秒自动退出并验证路由复原：

```bash
./scripts/try-canary.sh https://your-intranet-endpoint.corp.example.com
```

### 4. 临时开启 TUN（带自动回滚门禁）

```bash
sudo ./scripts/trial-tun.sh start
./scripts/trial-tun.sh status
./scripts/verify-tun.sh
sudo ./scripts/trial-tun.sh stop
```

`trial-tun.sh start` 依次校验以下门禁，**任意一项失败自动停止 TUN 并恢复系统路由**：

1. `default` 路由和 macOS `PrimaryInterface` 仍停留在物理网卡 `en*`；
2. 若基线检测到 aTrust 在线：TUN 不与 aTrust 冲突，`2.0.0.1`、`198.18.0.2` 及 `ATRUST_PROBE_IPS` 全部保持走原 aTrust `utun`；若配置了 `ATRUST_DNS_*`，同时验证直查、PF 拦截与 `dscacheutil` 三路解析一致；
3. 系统 DNS 服务器路由保持不进入 TUN；
4. 已配置的 `ZEROTIER_PROBE_IPS` 保持在原 `feth*` 接口；
5. `1.1.1.1` 走 TUN 且 `curl --noproxy '*' https://1.1.1.1/cdn-cgi/trace` 返回 `200`；
6. 国内直连及可选 `CORP_HTTP_URLS` 保持直连可用；
7. 若 Tailscale 在线：`100.100.100.100`、在线 peer 与可选 `TAILSCALE_PROBE_IPS` 仍走 Tailscale `utun`，且 exit node 未启用；
8. 若当前 profile 配置了 `BLOCKED_HTTP_URLS`（办公室阻断域名）：经上游 `7890` 核心访问必须返回 2xx/3xx；
9. 若已有 `configs/runtime.env`，启动前重新计算网络指纹；网络变了但未重新渲染 profile 时直接拒绝启动，提示先执行 `./scripts/apply-profile.sh auto`。

启动过程有互斥锁；验证期间 Ctrl-C、SIGTERM 或未预期错误也会触发回滚；停止时只终止命令行与当前配置完全匹配的 sing-box 进程。

### 5. 安装为 LaunchDaemon 常驻（可选）

```bash
sudo ./scripts/install-tun.sh install
./scripts/verify-tun.sh

# 停用并移除开机自启
sudo ./scripts/install-tun.sh uninstall
```

安装前会校验配置不变量、`sing-box check`、上行网卡、上游核心监听、默认路由/`PrimaryInterface`、Tailscale exit node 以及 runtime 指纹新鲜度。失败会卸载服务并删除 plist；配置与日志保留在 `/Library/Application Support/sing-box-tun`。

> [!NOTE]
> `install-tun.sh install` 默认同时安装网络 watcher LaunchDaemon `com.singbox.tun.watch`（`WATCH_NETWORK=0` 可关闭）。默认每 15 秒采样、连续 2 次稳定才切换；日志在 `/Library/Application Support/sing-box-tun/watch-network.log`。手动立即切换：`./scripts/apply-profile.sh auto`。

> [!WARNING]
> **关停顺序**：关闭整个代理时，务必**先停止 / 卸载 TUN，再停止 7890 核心**，避免 TUN 把公网流量发往已关闭的 `127.0.0.1:7890`。

---

## 网络 Profile 与自动切换

家庭与办公室的网络策略正好相反：

| 维度 | 家庭 profile（`home`） | 办公室 profile（`office`） |
|---|---|---|
| aTrust | 通常离线 | 在线，必须保护 `utun` 路由与 PF 分流 DNS |
| IPv6 | 通常有公网 IPv6 | 多数没有，`TUN_IPV6=""` 避免 IPv6 黑洞 |
| 国内流量 | `GEOIP_CN_MODE="exclude"`：`geoip-cn` 排除在 TUN 外，零额外跳数 | `GEOIP_CN_MODE="route"`：接管全部公网，再按域名 / GeoIP 分流 |
| 抖音 / 游戏域名 | 正常直连 / 代理 | 网关按 TLS SNI / Host 拦截；嗅探后先于 `geoip-cn` 送入 `existing-core` |
| 网卡 / DNS | `UPLINK_INTERFACE="auto"`、`SYSTEM_DNS_IPS="auto"` | 同上，跟随切网后的默认网卡与系统 DNS |

### 自动切换流程

```mermaid
flowchart LR
    N["网络变化"] --> D["探测上下文<br/>默认网卡 / 网关 · aTrust · IPv6 · DNS · SSID"]
    D --> M{"匹配 profiles/*.env<br/>全部 MATCH_* 条件为 AND<br/>specificity 最高者胜出"}
    M -->|命中| P["应用 profile 覆盖"]
    M -->|无匹配| B["回退 base；<br/>PROFILE_REQUIRE_MATCH=1 时失败"]
    M -->|同分多个| X["报错 fail-closed"]
    P --> R["解析 auto 参数<br/>UPLINK_INTERFACE / SYSTEM_DNS_IPS / TUN_IPV6"]
    B --> R
    R --> W["watch-network.sh<br/>每 15 秒计算指纹"]
    W --> S{"新指纹连续稳定 2 次？"}
    S -->|否| W
    S -->|是| A["apply-profile.sh auto<br/>渲染 → 校验 → 原子替换 → 重启 TUN"]
    A -->|门禁失败| RB["恢复旧文件并重启旧配置"]
    A -->|成功| OK["新 profile 生效"]
```

```mermaid
sequenceDiagram
    autonumber
    participant W as watch-network.sh
    participant R as render-config.py
    participant S as configs/runtime.env
    participant A as apply-profile.sh
    participant T as trial TUN / LaunchDaemon

    loop 每 WATCH_INTERVAL（默认 15 秒）
        W->>R: --fingerprint
        R-->>W: SHA-256 指纹（profile + 网络上下文 + 有效 env）
        W->>S: 读取 COEXIST_FINGERPRINT
    end
    Note over W: 新指纹连续稳定 WATCH_STABLE_POLLS（默认 2）次
    W->>A: apply-profile.sh auto
    A->>R: 渲染到临时目录
    A->>A: --check-only + sing-box check
    A->>S: 原子替换 tun.json / runtime.env / rulesets
    A->>T: 重启并执行共存门禁
    alt 门禁通过
        T-->>A: running
    else 门禁失败
        A->>S: 恢复旧文件并重启旧配置
    end
```

### 1. 填写 profile

```bash
cp profiles/office.env.example profiles/office.env
cp profiles/home.env.example profiles/home.env
# 把 MATCH_GATEWAY_CIDR 占位网段换成真实网关网段，并在 office 的 BLOCKED_DOMAINS 补上游戏域名
```

`profiles/*.env` 覆盖 `coexist.env` 同名项；支持的全部匹配条件（均为 AND，可任选若干项）：

| 条件 | 取值 | 说明 |
|---|---|---|
| `MATCH_ATRUST` | `online` / `offline` / `any` | 是否存在不是 Tailscale 的 aTrust `utun` 路由（查 `2.0.0.1`、`198.18.0.2`、`ATRUST_PROBE_IPS`） |
| `MATCH_GATEWAY_CIDR` | 若干 CIDR（空格分隔） | 当前 IPv4 默认网关落在任一 CIDR 内 |
| `MATCH_IPV6` | `yes` / `no` / `any` | 默认物理网卡是否有全局 IPv6 且 IPv6 默认路由走同一网卡 |
| `MATCH_DEFAULT_INTERFACE` | 若干 `en*` | 当前默认出口网卡 |
| `MATCH_SSID` | 若干 Wi-Fi 名称 | 可选；需要定位权限，可能为空 |

选择规则：

- 条件全部满足才算匹配；**匹配条件数量最多**的 profile 胜出；
- 同优先级多个 profile 匹配会报错（fail-closed），避免静默选错；
- 没有任何 profile 匹配时回退 `coexist.env` 基础配置（`profile=base`）；可设 `PROFILE_REQUIRE_MATCH=1` 强制失败提醒补 profile；
- 示例 profile 只按 `MATCH_GATEWAY_CIDR` 区分：aTrust 在线状态会在重连时抖动，不建议作为必需条件；确需更细粒度再叠加 `MATCH_IPV6` / `MATCH_DEFAULT_INTERFACE` / `MATCH_SSID`；
- 手动覆盖：`COEXIST_PROFILE=office` 或 `./scripts/apply-profile.sh office`（`--profile base` 跳过 profile）。

每个 profile 可覆盖 `UPLINK_INTERFACE="auto"`、`SYSTEM_DNS_IPS="auto"`、`TUN_IPV6="auto"|""|显式 /126`、`GEOIP_CN_MODE`、`BLOCKED_DOMAINS`、`BLOCKED_HTTP_URLS` 等。渲染写入 `configs/runtime.env`，脚本读取优先级：

```text
调用方显式环境变量  >  configs/runtime.env  >  coexist.env
```

### 2. 切换与调试命令

| 命令 | 用途 |
|---|---|
| `./scripts/apply-profile.sh auto` | 检测当前网络 → 选 profile → 渲染 + 校验 + 原子替换 → 重启运行中 TUN（失败回滚旧配置） |
| `./scripts/apply-profile.sh office --force` | 强制指定并重渲染；`--no-restart` 只落盘不重启 |
| `python3 scripts/render-config.py --detect-json` | 查看当前网络上下文、命中 profile、指纹（只读） |
| `python3 scripts/render-config.py --detect-profile` | 只打印当前选中的 profile 名（只读） |
| `python3 scripts/render-config.py --fingerprint` | 打印当前有效配置指纹（只读，watcher 使用） |
| `./scripts/watch-network.sh --once` | 单次检查并在变化时应用，不常驻 |
| `sudo ./scripts/watch-network.sh --daemon --interval 15 --stable 2` | trial 模式下常驻监听网络变化 |

- **临时 trial 模式**：watcher 把实时 `--fingerprint` 与 `configs/runtime.env` 比较，变化且连续稳定达到 `--stable` 次后才调用 `apply-profile.sh auto`；Wi-Fi 掉线 / 无默认路由 / 匹配歧义等瞬态只记日志不切换。
- **LaunchDaemon 模式**：`sudo ./scripts/install-tun.sh install` 默认同时安装 `com.singbox.tun.watch`；切换时由 `apply-profile.sh auto` 调用 `install-tun.sh reapply` 更新 `/Library/Application Support/sing-box-tun/config.json` 并 kickstart 重启，失败自动回滚。
- **物理网卡切换**：TUN 侧 `UPLINK_INTERFACE="auto"` 自动更新；原 `7890` 核心的 `bind_interface` 仍需通过 `--core-egress-output` sidecar 驱动生成器并重载核心。

---

## 办公室阻断域名绕行

办公室网关按 TLS SNI / Host 拦截抖音、B 站、游戏平台等域名。`GEOIP_CN_MODE="route"` 下的 TUN 分流顺序（由 `render-config.py` 生成并由 `--check-only` 强制校验）：

```mermaid
flowchart TD
    A["公网连接进入 TUN"] --> B{"私网 / aTrust / Tailscale 等 ip_cidr"}
    B -->|命中| N["native（跟随系统路由）"]
    B -->|未命中| C{"aTrust / ZeroTier / sing-box 进程<br/>或 UDP/53"}
    C -->|命中| U["uplink（bind_interface: en0）"]
    C -->|未命中| D["action: sniff<br/>TLS SNI / HTTP Host"]
    D --> E{"域名命中 BLOCKED_DOMAINS？"}
    E -->|是| P["existing-core（SOCKS5 127.0.0.1:7890）"]
    E -->|否| F{"企业 / 本地域名？"}
    F -->|是| N
    F -->|否| G{"geoip-cn 规则集？"}
    G -->|是| U
    G -->|否| P
    P --> CORE["7890 核心 sniff + 规则 / 代理出口"]
```

1. 私网 / aTrust / Tailscale 等强制段 → `native`（跟随系统路由，保住 aTrust `utun`）
2. `aTrust*` / `zerotier*` / `sing-box` 进程与 UDP/53 → `uplink`（绑物理网卡）
3. `action: sniff`（取 TLS SNI / HTTP Host）
4. `BLOCKED_DOMAINS` 域后缀 → `existing-core`
5. 企业 / 本地域名 → `native`
6. `geoip-cn` 其余国内 IP → `uplink`（**不能用不绑网卡的 `native`**，否则在 route 模式下环回 TUN）
7. 其余公网 → `existing-core`

> [!CAUTION]
> `BLOCKED_DOMAINS` 在 `GEOIP_CN_MODE="exclude"` 下会直接报错：被排除在 TUN 路由外的国内 IP 永远不会经过嗅探规则，静默放行只会造成“配置了却没生效”的假象。

### 原 7890 核心侧一次性接入（必做）

TUN 的 `sniff` 只负责选路，不改写目标地址；转发到 `existing-core` 时核心收到的是目标 IP。因此核心也要有 sniff + 阻断域名规则，才能把连接交给可绕开办公室网关的代理出口：

1. `render-config.py` 在 `rulesets/` 生成（gitignored）：
   - `rulesets/blocked-domains.json`：sing-box `source` 规则集（`version: 3`）。办公室 profile 写入 `BLOCKED_DOMAINS`；家庭 / 基础 profile 写成空 `rules: []`，同一条核心规则自动 no-op，无需反复改核心；
   - `rulesets/core-blocked-snippet.json`：可合并到核心 `route` 的片段（`rule_set` + `sniff` + `rule_set blocked-domains` → `CORE_BLOCKED_OUTBOUND`，默认 tag `proxy`）。
2. 在核心配置里合并一次：
   - 把 snippet 的 `route.rule_set` 项加入核心 `route.rule_set`；
   - 把 snippet 的两条 `route.rules` 放到核心路由规则靠前位置（至少在订阅直连 / GeoIP 规则之前），把 `outbound` 改成可用代理出站或策略组 tag（或在 `coexist.env` 设 `CORE_BLOCKED_OUTBOUND` 后重新 `apply-profile.sh`）；
   - 核心原有 `bind_interface`、`direct-native`、企业域名 DNS 保护保持不变。
3. 校验：`sing-box check -c <core-config>` 后重载核心；`./scripts/verify-tun.sh` 的 `Blocked-domain Proxy Probes` 与 `trial-tun.sh start` 第 8 条门禁会用 `BLOCKED_HTTP_URLS` 经 `7890` 实测，失败回滚 TUN。

> [!NOTE]
> **核心侧已有等价规则时可不重复合并**：如果核心配置已经包含 `sniff` 且已有对应域名规则（或兜底走代理），只要 `BLOCKED_HTTP_URLS` 探针和透明访问实测通过即可。

> [!WARNING]
> **DNS 级拦截边界**：以上链路覆盖“DNS 能解析、但办公室网关按 TLS SNI / Host 阻断连接”的场景（实测抖音 / B 站属于此类）。如果办公室直接拦截某域名的 DNS 解析，本方案保持 `dns_mode: "disabled"` 以保护 aTrust PF 分流 DNS，**不读系统代理的纯 TUN 应用仍无法解析该域名**；浏览器等走 `7890` 系统代理的应用由核心 DoH 解析不受影响。需要透明应用也绕开 DNS 拦截时，应另做仅针对阻断域名的本地 DNS / fake-ip 分流，不要全局开启 TUN DNS 劫持。域名规则只能匹配可嗅探出域名的流量（TLS SNI / HTTP Host / QUIC SNI）；不带域名的自定义 UDP 游戏协议需在核心按 IP / 端口规则处理。

---

## Tailscale 共存

Tailscale 在 macOS 上使用独立的 `utun`，默认 tailnet-only 模式与 sing-box TUN 可以同时运行：

- **路由隔离**：`route_exclude_address` 已包含 Tailscale `100.64.0.0/10` 与 ULA `fd7a:115c:a1e0::/48`；`100.100.100.100`（MagicDNS）和 `100.x` peer 继续走 Tailscale `utun`。
- **控制面**：Tailscale control / DERP 公网流量默认**不**走 `uplink` 进程绕行，允许继续走 `existing-core`（`127.0.0.1:7890`）；若网络可直连 controlplane，可在 `coexist.env` 的 `EXTRA_PROCESS_NAMES` 加入 `Tailscale tailscaled` 改为直连。
- **DNS**：启用 Tailscale DNS 时系统首选服务器可能变为 `100.100.100.100`。aTrust 分流探针跟随当前系统 DNS；启用企业 DNS 校验后，解析结果不符合预期仍会回滚。
- **exit node 不支持同时开启**：exit node 会安装 `0.0.0.0/1` / `128.0.0.0/1` 默认路由，与全局 TUN 争抢。`trial-tun.sh start` 检测到 exit node 直接拒绝启动。
- **子网路由**：若 tailnet 广告了非 RFC1918 的 CIDR，IPv4 加入 `CORP_PUBLIC_CIDRS`，IPv6 加入 `TAILSCALE_IPV6_EXCLUDES`。

可选验证项（写入 `coexist.env`）：

```bash
TAILSCALE_PROBE_IPS="100.x.y.z"          # 任意在线 peer
TAILSCALE_DNS_NAME="host.tailnet.ts.net"
TAILSCALE_DNS_EXPECTED_IP="100.x.y.z"
```

---

## 已知边界与局限

1. **被污染域名在无代理模式下仍可能超时**：为保护 aTrust PF 分流 DNS，必须保持 `dns_mode: "disabled"`；sing-box 1.14 的 `action: sniff` 不再覆盖目标 IP（`sniff_override_destination` 已移除）：
   - 走 `127.0.0.1:7890` 系统代理的应用（浏览器 / 读取 `HTTP_PROXY` 的工具）正常；
   - 不读系统代理的应用可透明穿透未污染域名与境外 IP（如 `1.1.1.1`、GitHub），但若本地明文 DNS 返回假 IP，仍需走 `7890` 代理或自建兼容 aTrust 的本地 DNS 转发；
   - 办公室阻断域名的 TUN 路由还需配合核心侧 sniff + 规则（或已有等价规则），否则核心收到 IP 后无法命中域名规则。
2. **切换物理网卡需同步核心侧 `bind_interface`**：TUN 侧 `UPLINK_INTERFACE="auto"` 自动跟随默认 `en*` 重渲染；但原 `7890` 核心的公网节点 / 公网 `direct` 的 `bind_interface` 仍需通过 `--core-egress-output` sidecar 或核心生成器同步更新并重载。
3. **规则集更新**：使用本地 `geoip-cn.srs` 时，更新文件后需重启 TUN 使排除路由生效。
4. **未覆盖的长期场景**：macOS 睡眠唤醒、aTrust 断线重连后的长时间稳态建议先用 `trial-tun.sh` 实测后再装 LaunchDaemon。
5. **Tailscale exit node 与全局 TUN 互斥**：两者都接管默认路由；本方案只支持 tailnet-only。需要 exit node 时停 TUN，或放到另一台设备 / 网络命名空间。
6. **Profile 匹配不要依赖会抖动的信号**：`MATCH_ATRUST` 会在 aTrust 重连时短暂 offline；示例 profile 只按网关 CIDR 匹配，避免切 profile 重启 TUN。`MATCH_SSID` 受 macOS 定位权限影响，生产匹配建议以网关 CIDR 为主。

---

## 本地测试与校验

```bash
# 运行离线单元测试（配置不变量、profile 匹配、路径解析、脚本语法、脱敏检查）
python3 -m unittest discover -s tests -v

# 用 sing-box 校验所有示例配置
for f in configs/tun.example.json configs/canary.example.json configs/core-snippet.example.json configs/single-process.example.json; do
  sing-box check -c "$f"
done

# 只读运行态体检
./scripts/verify-tun.sh
```

## License

[MIT](LICENSE)
