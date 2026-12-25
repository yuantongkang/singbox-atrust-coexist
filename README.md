# singbox-atrust-coexist

macOS 下 **sing-box TUN（1.14+）** 与 **深信服 aTrust**、**ZeroTier**、**Tailscale** 共存配置与门禁脚本。

解决开启 sing-box TUN 后常见的 5 类故障：
1. aTrust `utun` 路由被 `strict_route` 或默认路由覆盖，内网失联；
2. aTrust 依赖 macOS PF 拦截系统 DNS（UDP/53）实现的 split-DNS 被 TUN 劫持失效；
3. ZeroTier `feth*` 私网 / IPv6 ULA 路由被吞；
4. 双进程 TUN 级联时，原核心公网出站二次落入 TUN，叠加 UDP 会话堆积导致双进程满核卡顿。
5. Tailscale 的 `100.64.0.0/10`、MagicDNS 或 exit node 与 TUN 默认路由互抢。

另外提供 **家庭 / 办公室网络 Profile 自动切换** 与 **办公室阻断域名绕行**：
按当前默认网关 / aTrust 在线状态 / IPv6 / DNS 自动选择 profile（家庭保持 `geoip-cn` 排除快路径，办公室改为嗅探后把被阻断域名交给原 7890 核心代理，并关闭办公室无 IPv6 时的 TUN IPv6 路由）。详见[家庭 / 办公室网络切换](#家庭--办公室网络切换与阻断域名profile-自动切换)。

> 本仓库只包含通用配置模板、渲染器、安全启停与验证脚本，**不包含任何个人订阅、代理节点、企业域名或私网信息**。

---

## 工作方式

默认采用 **权限隔离的双进程架构**（也附带 [单进程合并模板](configs/single-process.example.json) 供按需选择）：

```text
不读系统代理的应用 ──▶ sing-box TUN (root, utunX, gvisor, dns_mode=disabled)
                           ├── 私网 / 198.18.0.0/15 / 2.0.0.0/16 / 企业域名 ──▶ native (系统路由 → aTrust utun / ZeroTier feth)
                           ├── 100.64.0.0/10 / fd7a:115c:a1e0::/48 ──▶ native (系统路由 → Tailscale utun)
                           ├── geoip-cn / 系统 DNS / 企业公网段 ──▶ 排除在 TUN 路由外 (直连物理网卡 en0)
                           ├── aTrust / ZeroTier / sing-box 进程 & UDP/53 ──▶ uplink (bind_interface: en0)
                           └── 其余境外公网流量 ──▶ existing-core (127.0.0.1:7890 SOCKS5)
                                                        └── 原 sing-box 核心 (普通用户态, 公网出站 bind_interface: en0)
```

办公室 profile 下（`GEOIP_CN_MODE=route`）改为先接管全部公网流量，再按以下顺序分流：

```text
sniff(SNI/Host) ──▶ BLOCKED_DOMAINS(抖音/游戏等) ──▶ existing-core (由核心 sniff + 代理组绕开办公室拦截)
                ├── 企业域名 / 本地域名 ──▶ native
                ├── geoip-cn 其余国内 IP ──▶ uplink (物理网卡直连，避免 native 环回 TUN)
                └── 其余公网 ──▶ existing-core
```

家庭 profile 保留上面的 `exclude` 快路径（`geoip-cn` 不进 TUN），切换网络后由 profile 重新渲染配置。

为什么拆成两个进程？详见 [docs/architecture.md](docs/architecture.md)。核心收益是：只有极简 TUN 前端用 `root` 跑，原有订阅生成器、Clash API、系统代理与热重载全留在普通用户态；停掉 TUN 也不影响 `7890` 核心。

---

## 目录结构

```text
.
├── coexist.env.example              # 本地参数模板（复制为 gitignored 的 coexist.env 使用）
├── profiles/
│   ├── office.env.example           # 办公室 profile 示例（aTrust 在线 + 网关网段 + 阻断域名 + 关闭 IPv6 TUN）
│   └── home.env.example             # 家庭 profile 示例（aTrust 离线 + 家用网段 + geoip-cn 排除快路径）
├── configs/
│   ├── tun.example.json             # 双进程 TUN 前端示例配置（可直接 sing-box check）
│   ├── canary.example.json          # 单 IP /32 低风险金丝雀测试配置
│   ├── core-egress.example.json     # 原代理核心物理出口网卡 sidecar 示例
│   ├── core-snippet.example.json    # 原代理核心防环回 + aTrust 保护 + sniff 最小片段示例
│   └── single-process.example.json  # 单进程（mixed + tun 合并）共存示例配置
├── scripts/
│   ├── render-config.py             # 探测网络 → 选 profile → 渲染 TUN/运行时状态/阻断规则集并校验不变量
│   ├── apply-profile.sh             # 一键应用当前网络 profile（校验 + 原子替换 + 运行中 TUN 重启/回滚）
│   ├── watch-network.sh             # 轮询网络指纹，变化稳定后自动调用 apply-profile.sh auto
│   ├── try-canary.sh                # 限时 25 秒、仅接管 1 个公网 /32 的金丝雀预演
│   ├── trial-tun.sh                 # 临时启停 TUN（不装自启；任一共存门禁失败自动回滚）
│   ├── verify-tun.sh                # 只读共存体检（路由 / aTrust / 系统 DNS / 阻断域名代理探针 / 透明穿透）
│   ├── install-tun.sh               # 可选：安装或卸载 macOS LaunchDaemon（含网络 watcher）
│   └── common.sh                    # 公共脚本函数（env / runtime state / 探测解析）
├── docs/architecture.md             # 共存机制、UDP/CPU 排坑、profile 路由顺序与边界说明
└── tests/test_coexistence.py        # 离线单元测试（配置不变量、profile 匹配、边界校验、脚本语法）

# 生成物（gitignored）：
# configs/tun.json、configs/canary.json、configs/runtime.env
# rulesets/blocked-domains.json、rulesets/core-blocked-snippet.json
```

---

## 快速开始

### 前置条件

- macOS + `sing-box` 1.14+（需含 `with_gvisor` 编译标签，如 Homebrew `sing-box` 或官方 release）
- 已有在 `127.0.0.1:7890` 监听的代理核心（`mixed` 或 `socks` inbound），且能正常代理公网流量
- `jq`、`python3`（macOS 自带）

### 1. 配置原代理核心的物理出口绑定（必做，防双进程环回）

启用全量 TUN 前，必须先让原 `7890` 核心区分**公网出口**与**内网/VPN 出口**（完整最小结构见 [configs/core-snippet.example.json](configs/core-snippet.example.json)）：

- 所有**公网代理节点**和**公网 `direct`** 设置 `"bind_interface": "en0"`（`UPLINK_INTERFACE="auto"` 切换物理网卡时需同步更新；也可用 `--core-egress-output configs/core-egress.json` 生成 sidecar 给核心生成器消费）；
- 新增不绑网卡的 `direct-native`，将 `198.18.0.0/15`、`2.0.0.0/16`、企业域名、`aTrust`/`ZeroTier` 进程以及 `resolve` 后的 `ip_is_private: true` 路由到 `direct-native`；
- 保持 `"auto_detect_interface": false`；
- 核心 DNS 将企业域名后缀路由给 `type: "local"`（系统解析器），公网域名走 DoH/DoT；
- 在路由规则靠前位置加一条 `{"action": "sniff", "timeout": "300ms"}`（[core-snippet.example.json](configs/core-snippet.example.json) 已包含），否则 TUN 经 SOCKS 中继过来的 IP 流量无法在核心侧按域名分流；办公室 profile 的阻断域名规则依赖这条 sniff。

### 2. 生成本地配置

```bash
cp coexist.env.example coexist.env
# 可选：按你的实际网络复制并编辑 profiles/office.env、profiles/home.env（占位网段必须替换）
cp profiles/office.env.example profiles/office.env
cp profiles/home.env.example profiles/home.env

# 按当前网络自动选择 profile 并渲染 TUN / runtime.env / 阻断规则集
python3 scripts/render-config.py --core-egress-output configs/core-egress.json

# 用 sing-box 校验生成的配置
sing-box check -c configs/tun.json
```

> 默认 `COEXIST_PROFILE="auto"`：`profiles/*.env` 存在时按当前网络（默认网关 CIDR、aTrust 在线状态、IPv6、网卡、可选 SSID）自动匹配最具体的 profile；没有匹配则回退 `coexist.env` 基础配置（`PROFILE_REQUIRE_MATCH=1` 可改为 fail-closed）。`UPLINK_INTERFACE` / `SYSTEM_DNS_IPS` / `TUN_IPV6` 支持 `auto`。渲染器同时写出 gitignored 的 `configs/runtime.env`、`rulesets/blocked-domains.json`、`rulesets/core-blocked-snippet.json`。`--auto-detect-dns` 仍可用于把当前 `scutil --dns` 额外并入排除列表。

> 建议把 SagerNet 官方 `geoip-cn.srs` 下载到本地，在 `coexist.env` 中填写 `GEOIP_CN_PATH`，可实现零延迟离线启动；留空时默认使用官方 `remote` 规则集并通过 `existing-core` 下载。相对路径按仓库根目录解析，并会以绝对路径写入配置，避免 LaunchDaemon 因工作目录不同而找不到规则集；文件不存在时渲染器会直接失败。

### 3. （可选）先做 25 秒单 IP 金丝雀预演

全量开启前，可以先只接管 1 个公网 `/32` 地址，限时 25 秒自动退出并验证路由完全复原：

```bash
./scripts/try-canary.sh https://your-intranet-endpoint.corp.example.com
```

### 4. 临时开启 TUN（带自动回滚门禁，不装开机自启）

```bash
sudo ./scripts/trial-tun.sh start
```

启动后会自动依次校验：
1. `default` 路由和 macOS `PrimaryInterface` 仍停留在物理网卡 `en*`；
2. 若基线检测到 aTrust 在线：TUN 不与 aTrust 冲突，`2.0.0.1`、`198.18.0.2` 及 `ATRUST_PROBE_IPS` 全部保持走原 aTrust `utun`；若配置了 `ATRUST_DNS_*`，同时验证直查、PF 拦截与 `dscacheutil` 三路解析一致；
3. 系统 DNS 服务器路由保持走物理网卡，不被 TUN 吞掉；
4. 已配置的 `ZEROTIER_PROBE_IPS` 保持在原 `feth*` 接口；
5. `1.1.1.1` 走 TUN 且 `curl --noproxy '*' https://1.1.1.1/cdn-cgi/trace` 返回 `200`；
6. 国内直连及可选 `CORP_HTTP_URLS` 保持直连可用。
7. 若 Tailscale 在线：`100.100.100.100`、在线 peer 与可选 `TAILSCALE_PROBE_IPS` 仍走 Tailscale `utun`，且 exit node 未启用。
8. 若当前 profile 配置了 `BLOCKED_HTTP_URLS`（办公室阻断域名）：经上游 `7890` 核心访问必须返回 2xx/3xx，确保核心已合并阻断规则且代理出口可用。
9. 若已有 `configs/runtime.env`，启动前会重新计算网络指纹；网络变了但未重新渲染 profile 时直接拒绝启动（提示先执行 `./scripts/apply-profile.sh auto`）。

**任意一项门禁不通过，脚本自动停止 TUN 并恢复系统路由。** 启动过程有互斥锁；验证期间发生 Ctrl-C、SIGTERM 或任意未预期错误也会触发回滚，停止时只终止命令行与当前配置完全匹配的 sing-box 进程。

查看状态 / 只读体检 / 关闭临时 TUN：

```bash
./scripts/trial-tun.sh status
./scripts/verify-tun.sh
sudo ./scripts/trial-tun.sh stop
```

### 5. （可选）安装为 LaunchDaemon 常驻

确认临时试跑稳定后，再按需安装开机服务：

```bash
sudo ./scripts/install-tun.sh install
./scripts/verify-tun.sh

# 停用并移除开机自启
sudo ./scripts/install-tun.sh uninstall
```

安装前会校验配置不变量、`sing-box check`、上行网卡、上游核心监听、默认路由/`PrimaryInterface`、Tailscale exit node 以及 runtime 指纹新鲜度。启动后若服务未保持运行、TUN 未出现或默认路由发生变化，会卸载服务并删除 plist；配置与日志仍保留在 `/Library/Application Support/sing-box-tun` 便于排查。

安装成功后同时安装网络 watcher LaunchDaemon `com.singbox.tun.watch`（默认每 `WATCH_INTERVAL=15` 秒采样、连续 `WATCH_STABLE_POLLS=2` 次指纹稳定才切换；日志 `/Library/Application Support/sing-box-tun/watch-network.log`）；设置 `WATCH_NETWORK=0` 可跳过 watcher。切换网络后 `apply-profile.sh auto` 会重渲染配置，并调用 `install-tun.sh reapply` 重启常驻 TUN（失败自动回滚旧配置）。手动立即切换：

```bash
./scripts/apply-profile.sh auto
./scripts/apply-profile.sh auto --force   # 即使指纹未变也强制重渲染/重启
```

> **关停顺序提醒**：关闭整个代理时，务必**先停止/卸载 TUN，再停止 7890 核心**，避免 TUN 把公网流量发往已关闭的 `127.0.0.1:7890`。

---

## Tailscale 共存

Tailscale 在 macOS 上使用独立的 `utun`，默认 tailnet-only 模式与 sing-box TUN 可以同时运行：

- **路由隔离**：TUN 的 `route_exclude_address` 已包含 Tailscale 的 `100.64.0.0/10` 与 IPv6 ULA `fd7a:115c:a1e0::/48`；`100.100.100.100`（MagicDNS）和 `100.x` peer 继续走 Tailscale `utun`。
- **控制面**：Tailscale 的 control/DERP 公网流量默认**不**加入 `uplink` 进程绕行，允许它继续走 `existing-core`（`127.0.0.1:7890`）。在控制面被墙、需要代理才能登录/保活的环境中，这比强制直连更稳。若你的网络可直连 controlplane，可在 `coexist.env` 的 `EXTRA_PROCESS_NAMES` 加入 `Tailscale tailscaled` 改为直连。
- **DNS**：启用 Tailscale DNS 时，系统首选服务器可能变为 `100.100.100.100`。aTrust 分流探针跟随当前系统 DNS，而不是固定查询物理网卡的 DNS；启用企业 DNS 校验后，解析结果不符合预期仍会回滚。
- **exit node 不支持同时开启**：Tailscale exit node 会安装 `0.0.0.0/1` / `128.0.0.0/1` 默认路由，与全局 TUN 争抢。`trial-tun.sh start` 检测到 exit node 会直接拒绝启动；需要 exit node 时先停 TUN，或只在不用 sing-box TUN 的设备上使用。
- **子网路由**：若 tailnet 广告了非 RFC1918 的 CIDR，把 IPv4 加入 `CORP_PUBLIC_CIDRS`，IPv6 加入 `TAILSCALE_IPV6_EXCLUDES`，避免被 TUN 接管。

可选验证项：

```bash
# coexist.env
TAILSCALE_PROBE_IPS="100.x.y.z"          # 任意在线 peer
TAILSCALE_DNS_NAME="host.tailnet.ts.net"
TAILSCALE_DNS_EXPECTED_IP="100.x.y.z"
```

---

## 家庭 / 办公室网络切换与阻断域名（Profile 自动切换）

笔记本在家庭 Wi-Fi 与办公室网络间移动时，两类环境的策略正好相反：

| 维度 | 家庭 profile（`home`） | 办公室 profile（`office`） |
|---|---|---|
| aTrust | 通常离线 | 在线，必须保护 `utun` 路由与 PF 分流 DNS |
| IPv6 | 通常有公网 IPv6 | 多数没有公网 IPv6，TUN 不接管 IPv6 避免黑洞 |
| 国内流量 | `GEOIP_CN_MODE="exclude"`，`geoip-cn` 排除在 TUN 外，零额外跳数 | `GEOIP_CN_MODE="route"`，先接管全部公网，再按域名/GeoIP 分流 |
| 抖音 / 游戏域名 | 正常直连/代理 | 网关按 TLS SNI / Host 拦截；嗅探后先于 `geoip-cn` 送入 `existing-core` |
| DNS / 网卡 | `UPLINK_INTERFACE="auto"`、`SYSTEM_DNS_IPS="auto"` | 同上，跟随切网后的默认网卡与系统 DNS |

### 1. 复制并填写 profile

```bash
cp profiles/office.env.example profiles/office.env
cp profiles/home.env.example profiles/home.env
# 把 MATCH_GATEWAY_CIDR 占位网段换成你真实网关所在网段，并在 office 的 BLOCKED_DOMAINS
# 里补上被办公室拦截的游戏域名。
```

`profiles/*.env` 会覆盖 `coexist.env` 同名项，支持的全部匹配条件（均为 AND，可任选若干项）：

| 条件 | 取值 | 说明 |
|---|---|---|
| `MATCH_ATRUST` | `online` / `offline` / `any` | 是否存在不是 Tailscale 的 aTrust `utun` 路由（查 `2.0.0.1`、`198.18.0.2`、`ATRUST_PROBE_IPS`） |
| `MATCH_GATEWAY_CIDR` | 若干 CIDR（空格分隔） | 当前 IPv4 默认网关落在任一 CIDR 内 |
| `MATCH_IPV6` | `yes` / `no` / `any` | 默认物理网卡是否有全局 IPv6 且 IPv6 默认路由走同一网卡 |
| `MATCH_DEFAULT_INTERFACE` | 若干 `en*` | 当前默认出口网卡 |
| `MATCH_SSID` | 若干 Wi-Fi 名称 | 可选；需要定位权限，建议优先用网关 CIDR + aTrust 状态 |

选择规则：

- 条件全部满足才算匹配；**匹配条件数量最多**的 profile 胜出；
- 同优先级多个 profile 匹配会报错（fail-closed），避免静默选错；
- 没有任何 profile 匹配时回退到 `coexist.env` 基础配置（`profile=base`）；办公室场景建议在 `coexist.env` 设 `PROFILE_REQUIRE_MATCH=1` 强制失败提醒你补 profile；
- 示例 profile 只按 `MATCH_GATEWAY_CIDR` 区分家庭/办公室：aTrust 在线状态会随重连抖动，不建议单独作为必需条件；确需更细分时可叠加 `MATCH_ATRUST` / `MATCH_IPV6` / `MATCH_DEFAULT_INTERFACE` / `MATCH_SSID`；
- 手动覆盖：`COEXIST_PROFILE=office` 或 `./scripts/apply-profile.sh office`（`--profile base` 跳过 profile）。

每个 profile 都可覆盖 `UPLINK_INTERFACE="auto"`、`SYSTEM_DNS_IPS="auto"`、`TUN_IPV6="auto"|""|显式 /126`、`GEOIP_CN_MODE`、`BLOCKED_DOMAINS`、`BLOCKED_HTTP_URLS` 等。渲染结果会写入 gitignored 的 `configs/runtime.env`（含当前 profile、网络指纹、解析后的网卡/DNS/IPv6），shell 脚本优先级为：**调用方显式环境变量 > runtime.env > coexist.env**。

### 2. 办公室阻断域名的生效链路

`GEOIP_CN_MODE="route"` 下的 TUN 路由顺序（`render-config.py` 生成并由 `--check-only` 强制校验）：

1. 私网 / aTrust / Tailscale 等强制段 → `native`（跟随系统路由，保住 aTrust `utun`）
2. `aTrust*` / `zerotier*` / `sing-box` 进程与 UDP/53 → `uplink`（绑物理网卡）
3. `action: sniff`（取 TLS SNI / HTTP Host）
4. `BLOCKED_DOMAINS` 域后缀 → `existing-core`（`127.0.0.1:7890`）
5. 企业/本地域名 → `native`
6. `geoip-cn` 其余国内 IP → `uplink`（**不能**用不绑网卡的 `native`，否则在 route 模式下会环回 TUN）
7. 其余公网 → `existing-core`

`BLOCKED_DOMAINS` 在 `GEOIP_CN_MODE="exclude"` 下会直接报错：被排除在 TUN 路由外的国内 IP 永远不会经过嗅探规则，静默放行只会造成“配置了却没生效”的假象。

#### 原 7890 核心侧一次性接入（必做）

TUN 的 `sniff` 只负责选路，不会改写目标地址；转发到 `existing-core` 时核心收到的是目标 IP。因此核心也要有 sniff + 阻断域名规则，才能把这条连接交给可绕开办公室网关的代理出口：

1. `render-config.py` 会在 `rulesets/` 生成（gitignored）：
   - `rulesets/blocked-domains.json`：sing-box `source` 规则集（`version: 3`），办公室 profile 写入 `BLOCKED_DOMAINS`，家庭/基础 profile 写成空 `rules: []`（同一条核心规则自动变 no-op，无需反复改核心）；
   - `rulesets/core-blocked-snippet.json`：可直接合并到核心 `route` 的片段（`rule_set` + `sniff` + `rule_set blocked-domains` 路由到 `CORE_BLOCKED_OUTBOUND`，默认 tag `proxy`）。
2. 在你的核心配置里合并一次：
   - 把 snippet 的 `route.rule_set` 项加入核心 `route.rule_set`（路径为绝对路径，输出目录固定后不变）；
   - 把 snippet 的两条 `route.rules` **放到核心路由规则靠前位置**（至少在订阅直连/GeoIP 规则之前），并把 `outbound` 改成你的可用代理出站或策略组 tag（或在 `coexist.env` 设 `CORE_BLOCKED_OUTBOUND` 后重新 `apply-profile.sh`）；
   - 核心原有 `bind_interface`、`direct-native`、企业域名 DNS 保护保持不变。
3. 校验：`sing-box check -c <core-config>` 后重载核心；`./scripts/verify-tun.sh` 的 `Blocked-domain Proxy Probes` 以及 `trial-tun.sh start` 的第 8 条门禁会用 `BLOCKED_HTTP_URLS` 经 `7890` 实测，失败会回滚 TUN。

> **DNS 级拦截边界**：以上链路覆盖“DNS 能解析、但办公室网关按 TLS SNI / Host 阻断连接”的场景（实测抖音/B 站属于此类）。如果办公室直接拦截了某域名的 DNS 解析，本方案保持 `dns_mode: "disabled"` 以保护 aTrust PF 分流 DNS，**不读系统代理的纯 TUN 应用仍无法解析该域名**；浏览器等走 `7890` 系统代理的应用由核心 DoH 解析不受影响。需要透明应用也绕开 DNS 拦截时，应另做仅针对阻断域名的本地 DNS/fake-ip 分流，不要全局开启 TUN DNS 劫持。此外域名规则只能匹配可嗅探出域名的流量（TLS SNI / HTTP Host / QUIC SNI）；不带域名的自定义 UDP 游戏协议需要在核心按 IP/端口规则处理。

### 3. 切换与自动切换

```bash
# 手动：检测当前网络 → 选 profile → 渲染 + 校验 + 原子替换 → 重启运行中的 TUN（失败回滚旧配置）
./scripts/apply-profile.sh auto
./scripts/apply-profile.sh office --force     # 强制指定并重渲染；--no-restart 只落盘不重启

# 调试：只看当前网络指纹/命中的 profile，不改任何配置
python3 scripts/render-config.py --detect-json
python3 scripts/render-config.py --detect-profile
python3 scripts/render-config.py --fingerprint
```

- **临时 trial 模式**：可前台/后台跑 `sudo ./scripts/watch-network.sh --daemon --interval 15 --stable 2`（或 `--once` 单次检查）。它把实时 `--fingerprint` 与 `configs/runtime.env` 比较，变化且连续稳定达到 `--stable` 次后才调用 `apply-profile.sh auto`；Wi-Fi 掉线/无默认路由/匹配歧义等瞬态只记日志不切换。
- **LaunchDaemon 模式**：`sudo ./scripts/install-tun.sh install` 默认同时安装 `com.singbox.tun.watch`（`WATCH_NETWORK=0` 可关闭），由 `apply-profile.sh auto` 调用 `install-tun.sh reapply` 更新 `/Library/Application Support/sing-box-tun/config.json` 并 kickstart 重启，默认路由/`PrimaryInterface`/TUN 接口任一校验失败自动回滚上一次配置。
- `trial-tun.sh start` / `install-tun.sh install|reapply` 以及 `verify-tun.sh` 都会检查 runtime 指纹新鲜度：网络已经变了但还没重新渲染时不会带着旧 profile 启动，而是提示先执行 `./scripts/apply-profile.sh auto`。
- 物理网卡从 `en0` 切到 `en7` 时，TUN 配置会随 `UPLINK_INTERFACE="auto"` 自动更新；**原 7890 核心的 `bind_interface` 仍需同步**（用 `--core-egress-output` 生成的 sidecar 驱动你的核心配置生成器并在切换后重载核心）。

---

## 已知边界与局限

1. **被污染域名在无代理模式下仍可能超时**：为保护 aTrust 的 PF 分流 DNS，本方案必须保持 `dns_mode: "disabled"`。而 sing-box 1.14 的 `action: sniff` 不再覆盖目标 IP（`sniff_override_destination` 已移除），因此：
   - 走 `127.0.0.1:7890` 系统代理的应用（浏览器 / 读取 `HTTP_PROXY` 的工具）一切正常；
   - 不读系统代理的应用可以透明穿透未污染域名与境外 IP（如 `1.1.1.1`、GitHub），但若本地明文 DNS 返回假 IP，仍需走 `7890` 代理或自建兼容 aTrust 的本地 DNS 转发；
   - 办公室阻断域名（`BLOCKED_DOMAINS`）的 TUN 路由还必须配合核心侧合并 `rulesets/core-blocked-snippet.json`（核心 sniff + 代理出口），否则核心收到 IP 后无法命中阻断域名规则；DNS 级拦截见上文边界说明。
2. **切换物理网卡需同步核心侧 `bind_interface`**：TUN 侧 `UPLINK_INTERFACE="auto"` 会跟随当前默认 `en*` 自动重渲染；但原 7890 核心的公网节点/公网 `direct` 的 `bind_interface` 仍需通过 `--core-egress-output` sidecar 或核心生成器同步更新并重载，否则双进程环回风险仍在。
3. **规则集更新**：使用本地 `geoip-cn.srs` 时，更新文件后需重启 TUN 使排除路由生效。
4. **未覆盖的长期场景**：macOS 睡眠唤醒、aTrust 断线重连后的长时间稳态建议先用 `trial-tun.sh` 实测后再装 LaunchDaemon。
5. **Tailscale exit node 与全局 TUN 互斥**：两者都要接管默认路由；本方案只支持 tailnet-only。需要 exit node 时请停 TUN，或把 exit node 放在另一台设备/另一个网络命名空间。
6. **Profile 匹配不要依赖会抖动的信号**：`MATCH_ATRUST` 会在 aTrust 重连时短暂 offline；示例 profile 只按网关 CIDR 匹配，避免切 profile 重启 TUN。需要更细粒度时可叠加 `MATCH_DEFAULT_INTERFACE` / `MATCH_SSID`；`MATCH_SSID` 受 macOS 定位权限影响，生产匹配建议以网关 CIDR 为主。

---

## 本地测试与校验

```bash
# 运行离线单测（配置不变量、路径解析、Tailscale/ZeroTier JSON 解析、脚本语法、脱敏检查）
python3 -m unittest discover -s tests -v

# 用 sing-box 校验所有示例配置
for f in configs/tun.example.json configs/canary.example.json configs/core-snippet.example.json configs/single-process.example.json; do
  sing-box check -c "$f"
done
```

## License

[MIT](LICENSE)
