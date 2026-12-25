# 架构与排坑原理

本文记录 macOS 上 `sing-box` TUN（1.14+）与深信服 `aTrust`、`ZeroTier`、`Tailscale` 共存时实测遇到的核心机制与对应解法。

## 1. 为什么常规 TUN 配置会把 aTrust 打断

深信服 `aTrust` 在 macOS 上同时使用两套机制：

1. **动态 `utun` 路由**：连接后动态分配 `utunN`（接口号不固定），挂上 `2.0.x.y --> 2.0.0.1` 链路地址、`198.18.0.0/15` 虚拟地址段（SPA / 隧道映射）以及企业内网 `/32` 路由。
2. **PF 透明分流 DNS**：aTrust 不一定把企业 DNS 写进 `scutil --dns`，而是通过 `/etc/pf.anchors/com.sangfor.atrust*` 对发往当前系统 DNS（如 `119.29.29.29` / `223.5.5.5`）的 `UDP/53` 流量做 `route-to utunN` 透明拦截。

常规 TUN 配置常见 3 个破坏点：

- 开启 `strict_route: true` 或替换默认路由 → 覆盖 aTrust 的 `utun` 路由，或把发往系统 DNS 的 UDP/53 吸进 TUN，导致 PF 分流规则失效。
- 开启 `dns_mode: "hijack"` / `fake-ip` → 修改系统 DNS 或直接劫持 53 端口，绕过 aTrust 的企业内网解析。
- 全局打开 `route.auto_detect_interface: true`（或把 `direct` 绑定死到 `en0`）→ 本该走 `utunN` 的内网连接和内网 DNS 查询被强行钉到物理网卡 `en0`，直接超时。

## 2. 本方案的隔离边界

### 2.1 路由层（`inbounds[0]`）

- `auto_route: true` + `strict_route: false`：通过排除列表把公网地址空间拆成更细的路由前缀写入 TUN，**不改动系统 `default` 路由和 `PrimaryInterface`**。
- `dns_mode: "disabled"`：不改写 macOS 系统 DNS，不做 DNS 劫持，不使用 fake-ip。
- `route_exclude_address` 必须排除：
  - RFC1918 / CGNAT / Link-Local / Loopback / Multicast
  - `198.18.0.0/15`（aTrust 虚拟段）与 `2.0.0.0/16`（aTrust `utun` 控制链路段，避免硬编码单次连接的 `2.0.x.y/32`）
  - **当前 macOS 系统 DNS 服务器 IP `/32`**（例如 `223.5.5.5/32`、`119.29.29.29/32`），保证 UDP/53 先按物理路由出发再被 aTrust PF anchor 拦截
  - 企业公网出口段（如办公系统门户所在公网 CIDR）
- `route_exclude_address_set: ["geoip-cn"]`：国内公网 IPv4/IPv6 直接排除在 TUN 路由表之外，按系统路由直连，省去回环与用户态协议栈开销。
- IPv6 仅接管公网 `2000::/3`，保留 ZeroTier / aTrust 使用的 `fc00::/7`（ULA）与 `fe80::/10`。
- `stack: "gvisor"`：实测 macOS 下 `mixed` 协议栈在特定场景会出现 IPv4 连接卡在进程匹配并超时，`gvisor` 稳定通过。

### 2.2 出站层（`native` vs `uplink` vs `existing-core`）

| 出站 tag | 是否绑定物理网卡 | 用途 |
|---|---|---|
| `native` | **不绑定** | 跟随 macOS 目的路由表，用于私网、`198.18.0.0/15`、ULA、企业域名（自动落入 aTrust `utun` 或 ZeroTier `feth`） |
| `uplink` | **绑定 `en0`** | 绕过 TUN 直接出物理网卡，用于 `aTrust*`、`zerotier-one`、`sing-box` 自身进程以及 UDP/53 兜底 |
| `existing-core` | 指向 `127.0.0.1:7890` | 把未排除的境外公网流量送入现有代理核心做节点分流 |

### 2.3 Tailscale 的隔离方式

Tailscale 在 macOS 上使用独立的 `utun`，并安装：

- `100.64.0.0/10` 路由（tailnet 与 MagicDNS `100.100.100.100`）；
- IPv6 ULA `fd7a:115c:a1e0::/48`；
- 可选的 `0.0.0.0/1`、`128.0.0.0/1`（启用 exit node 时）。

本方案把 `100.64.0.0/10` 与 `fd7a:115c:a1e0::/48` 放进 `route_exclude_address`，因此：

- Tailscale 的 `utun` 路由优先于 TUN 的 `0.0.0.0/0` / `2000::/3`，tailnet peer 和 MagicDNS 不会被 TUN 吞掉；
- Tailscale 的 control/DERP 公网流量默认仍走 `existing-core`，保留“控制面需要代理”的环境下的可用性；
- exit node 会新增 `0.0.0.0/1` / `128.0.0.0/1`，与 TUN 的默认路由争抢，因此启动脚本在检测到 exit node 时 fail-closed；
- 如果 tailnet 广告了非 RFC1918 的子网，需要把该 CIDR 显式加入排除列表，否则仍可能被 TUN 接管。

Tailscale 启用 DNS 后，aTrust 可能将 PF 重定向目标更新为当前系统 DNS。启动检查因此查询 `scutil --dns` 报告的首个非接口限定 IPv4 DNS，并同时验证企业 DNS 直查与系统域名解析；MagicDNS 的路由应保持在 Tailscale `utun`，不要求它走物理网卡。

## 3. 关键坑点：双进程环回与 UDP/CPU 饱和

采用「TUN 前端 → `127.0.0.1:7890` 原代理核心」双进程架构时，若原代理核心未绑定物理出口网卡，会出现严重的二次穿越问题：

1. 应用发起公网连接 → 进入 TUN（gVisor）→ 经 `127.0.0.1:7890` 交给核心。
2. 核心向代理节点或公网直连地址发起连接 → 因未绑定物理网卡，系统路由又把该连接送回 TUN。
3. 叠加无回包 UDP 会话（如部分系统服务 IPv6 UDP）与 sing-box 默认 5 分钟 UDP 超时后，核心与 TUN 的 UDP 会话数可膨胀到数千条，双进程 CPU 接近满核，首字节延迟升至 10 秒以上。

**根治手段（两项必须同时到位）**：

1. **核心侧拆分出口**（见 [configs/core-egress.example.json](../configs/core-egress.example.json) 与 [configs/core-snippet.example.json](../configs/core-snippet.example.json)）：
   - 所有**公网代理节点**和**公网 `direct`** 显式设置 `"bind_interface": "en0"`（与当前物理网卡一致）。
   - 保留一个**不绑定网卡**的 `direct-native`，把企业域名、aTrust/ZeroTier 进程、`198.18.0.0/15` 以及 `resolve` 后的 `ip_is_private: true` 路由到 `direct-native`。
   - 保持 `"auto_detect_interface": false`。
2. **TUN 侧加 UDP 保护**：
   - 设置 `"udp_timeout": "1m"` 与 `"udp_nat_max": 512`（达到上限淘汰最久未用会话，防止内存/CPU 雪崩）。

## 4. 双进程 vs 单进程怎么选

| 维度 | 双进程（本仓库默认脚本） | 单进程（见 `configs/single-process.example.json`） |
|---|---|---|
| 权限面 | 仅极简 TUN 前端跑 `root`；订阅核心、Clash API、脚本留在普通用户态 | 整个核心必须以 `root` 运行（`LaunchDaemon`） |
| 订阅更新兼容性 | `update` / `SIGHUP` 改主配置不影响 TUN，停 TUN 不断 7890 | 需要把 `SIGHUP`、日志与 `cache.db` 权限适配到 `root` |
| 转发跳数与内存 | 多 1 跳 `127.0.0.1:7890`，额外 ~50 MiB RSS | 零本机回环，少一份内存 |
| 共存规则要求 | 相同（核心仍需 `bind_interface: en0` + `direct-native`） | 相同（仍需 `bind_interface: en0` + `direct-native`） |

## 5. sing-box 1.14 的 `sniff` 与 DNS 污染边界

为保护 aTrust 的 PF 分流 DNS，本方案采用 `dns_mode: "disabled"`，系统应用默认使用操作系统配置的 DNS。

在 sing-box 1.12+（含 1.14）中，`sniff_override_destination` 已被移除，`{"action": "sniff"}` **只填充 `metadata.Domain` 供规则匹配，不会改写连接的目标 IP**。因此：

- **走 `127.0.0.1:7890` 系统代理的应用**（浏览器、读取 `HTTP_PROXY` / `ALL_PROXY` 的 CLI）：域名交给核心的 DoH 解析，访问被污染域名完全正常。
- **不读系统代理的应用（纯 TUN 透明代理）**：
  - 访问未被污染的境外域名和境外直连 IP（如 `1.1.1.1`、GitHub 等）可透明穿透。
  - 访问被本地明文 DNS 污染返回假 IP 的域名（如部分 Google / OpenAI 域名）时，由于内核已把目标 IP 解析成假 IP，且 TUN 不会重写目标地址，纯无代理连接仍可能超时——这类应用仍建议走 `7890` 代理，或单独引入兼顾 aTrust 分流的本地 DNS 转发层。

## 6. 网络 Profile 与办公室阻断域名

家庭/办公室双网络的关键不是“多写一套配置”，而是**让同一份模板随网络上下文解析出安全且正确的策略**：

1. **网络上下文检测**（`render-config.py`，只读）：
   - 默认出口网卡与网关：`route -n get default`；
   - 是否在线 aTrust：目标 `2.0.0.0/16` 探测点（`2.0.0.1`、`198.18.0.2`、`ATRUST_PROBE_IPS`）的路由接口是 `utunN` 且不等于 Tailscale 的 `utun`（持有 `100.64.0.0/10` 地址）；
   - IPv6：默认物理网卡持有全局 IPv6 地址，且 `route -n get -inet6 default` 也走同一网卡；
   - 系统 DNS：`scutil --dns` 的公共 IPv4；
   - 可选 SSID：`networksetup -getairportnetwork <default_if>`（受权限影响，非必需）。
2. **Profile 选择**：`profiles/*.env` 内 `MATCH_*` 条件为 AND；按条件数量（specificity）取最高者，同分报错；无匹配回退 `coexist.env`（`PROFILE_REQUIRE_MATCH=1` 时直接失败）。profile 覆盖基础 env 后，`UPLINK_INTERFACE=auto`、`SYSTEM_DNS_IPS=auto`、`TUN_IPV6=auto` 按上下文解析。
3. **为什么办公室必须用 `GEOIP_CN_MODE=route`**：
   - `exclude` 模式把 `geoip-cn` 从 TUN 路由表排除，国内 CDN IP 根本不进入 sing-box，嗅探规则无法触发；抖音/游戏域名解析到国内 IP 时只能直连撞上办公室网关的 SNI/Host 阻断。
   - `route` 模式接管全部公网流量，在**嗅探之后、geoip-cn 规则之前**放 `BLOCKED_DOMAINS` → `existing-core`，被阻断域名优先走代理；其余 `geoip-cn` 流量经 `uplink`（绑定物理网卡）直连。不能用不绑网卡的 `native`：在 route 模式下 `0.0.0.0/0` 路由在 TUN，`native` 会把直连流量再次送回 TUN 形成环回。
   - `validate_tun_config` 强制这些不变量：域名规则必须在 sniff 之后、阻断规则必须在 `geoip-cn` 路由之前、`geoip-cn` 路由只能到 `uplink`、有阻断规则时禁止把 `geoip-cn` 放进 `route_exclude_address_set`、有 IPv6 路由必须有 IPv6 地址且保留 Tailscale ULA 排除。
4. **核心侧为什么也要 sniff**：sing-box 1.14 的 `action: sniff` 只填充 `metadata.Domain` 供路由匹配，不改写目标地址；TUN 经 SOCKS5 把连接交给 `existing-core` 时，核心收到的是目标 IP。核心 `route.rules` 前置 `sniff` 后才能用 `domain_suffix` 命中 `rulesets/blocked-domains.json` 并选到可绕开办公室网关的代理出口。家庭 profile 会把该规则集写成空 `rules: []`，因此核心侧只需合并一次。
5. **切网执行与安全**：
   - `apply-profile.sh auto` 先渲染到临时目录并跑 `--check-only` + `sing-box check`，通过后才替换 `configs/tun.json`、`configs/runtime.env`、`rulesets/*`；若运行中的 trial TUN 或 LaunchDaemon 重启失败，则恢复旧文件并重启旧配置。
   - `watch-network.sh` 轮询 `render-config.py --fingerprint`（对 profile、网络上下文、解析后有效 env 做 SHA-256）；只有新指纹连续 `--stable` 次稳定才触发切换，网络瞬态/渲染失败只记日志，不带着半成品切换。
   - `trial-tun.sh start` / `install-tun.sh install|reapply` / `verify-tun.sh` 用 `runtime_freshness` 校验 `configs/runtime.env` 的指纹；网络已变但 profile 未重渲染时 fail-closed，避免办公室网络误用家庭 `exclude` 快路径。
   - 脚本侧读取配置的优先级为：显式环境变量 > `configs/runtime.env` > `coexist.env`。
6. **边界**：本策略解决 SNI/Host 类域名阻断，且只能匹配可嗅探出域名的流量（TLS SNI / HTTP Host / QUIC SNI）；不带域名的自定义 UDP 游戏协议需在核心按 IP/端口处理。办公室 DNS 级拦截对不读系统代理的 TUN 透明应用仍需额外的按域名本地 DNS/fake-ip 方案（与 aTrust split-DNS 隔离），当前未内置。核心侧 `bind_interface` 仍由用户核心生成器随物理网卡切换同步。

## 7. 实测验证环境参考

- 平台：macOS (Apple Silicon `darwin/arm64`)
- sing-box：`v1.14.4` / `v1.14.8`（编译带 `with_gvisor`）
- VPN：Sangfor aTrust（`utun` + PF anchor UDP/53 split-DNS）+ ZeroTier（`feth*`）
- 典型稳态资源占用：TUN 前端 ~48–52 MiB RSS / <1% CPU，核心 UDP fd 保持个位数。
