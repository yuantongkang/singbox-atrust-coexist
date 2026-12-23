# singbox-atrust-coexist

macOS 下 **sing-box TUN（1.14+）** 与 **深信服 aTrust**、**ZeroTier**、**Tailscale** 共存配置与门禁脚本。

解决开启 sing-box TUN 后常见的 5 类故障：
1. aTrust `utun` 路由被 `strict_route` 或默认路由覆盖，内网失联；
2. aTrust 依赖 macOS PF 拦截系统 DNS（UDP/53）实现的 split-DNS 被 TUN 劫持失效；
3. ZeroTier `feth*` 私网 / IPv6 ULA 路由被吞；
4. 双进程 TUN 级联时，原核心公网出站二次落入 TUN，叠加 UDP 会话堆积导致双进程满核卡顿。
5. Tailscale 的 `100.64.0.0/10`、MagicDNS 或 exit node 与 TUN 默认路由互抢。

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

为什么拆成两个进程？详见 [docs/architecture.md](docs/architecture.md)。核心收益是：只有极简 TUN 前端用 `root` 跑，原有订阅生成器、Clash API、系统代理与热重载全留在普通用户态；停掉 TUN 也不影响 `7890` 核心。

---

## 目录结构

```text
.
├── coexist.env.example              # 本地参数模板（复制为 gitignored 的 coexist.env 使用）
├── configs/
│   ├── tun.example.json             # 双进程 TUN 前端示例配置（可直接 sing-box check）
│   ├── canary.example.json          # 单 IP /32 低风险金丝雀测试配置
│   ├── core-egress.example.json     # 原代理核心物理出口网卡 sidecar 示例
│   ├── core-snippet.example.json    # 原代理核心防环回 + aTrust 保护最小片段示例
│   └── single-process.example.json  # 单进程（mixed + tun 合并）共存示例配置
├── scripts/
│   ├── render-config.py             # 按 coexist.env 渲染 configs/tun.json 并校验共存不变量
│   ├── try-canary.sh                # 限时 25 秒、仅接管 1 个公网 /32 的金丝雀预演
│   ├── trial-tun.sh                 # 临时启停 TUN（不装自启；任一共存门禁失败自动回滚）
│   ├── verify-tun.sh                # 只读共存体检（路由 / aTrust / 系统 DNS / ZeroTier / 透明穿透）
│   ├── install-tun.sh               # 可选：安装或卸载 macOS LaunchDaemon 常驻服务
│   └── common.sh                    # 公共脚本函数
├── docs/architecture.md             # 共存机制、UDP/CPU 排坑与边界说明
└── tests/test_coexistence.py        # 离线单元测试（配置不变量、边界校验、脚本语法）
```

---

## 快速开始

### 前置条件

- macOS + `sing-box` 1.14+（需含 `with_gvisor` 编译标签，如 Homebrew `sing-box` 或官方 release）
- 已有在 `127.0.0.1:7890` 监听的代理核心（`mixed` 或 `socks` inbound），且能正常代理公网流量
- `jq`、`python3`（macOS 自带）

### 1. 配置原代理核心的物理出口绑定（必做，防双进程环回）

启用全量 TUN 前，必须先让原 `7890` 核心区分**公网出口**与**内网/VPN 出口**（完整最小结构见 [configs/core-snippet.example.json](configs/core-snippet.example.json)）：

- 所有**公网代理节点**和**公网 `direct`** 设置 `"bind_interface": "en0"`（换有线网卡则改对应 `enX`）；
- 新增不绑网卡的 `direct-native`，将 `198.18.0.0/15`、`2.0.0.0/16`、企业域名、`aTrust`/`ZeroTier` 进程以及 `resolve` 后的 `ip_is_private: true` 路由到 `direct-native`；
- 保持 `"auto_detect_interface": false`；
- 核心 DNS 将企业域名后缀路由给 `type: "local"`（系统解析器），公网域名走 DoH/DoT。

### 2. 生成本地配置

```bash
cp coexist.env.example coexist.env
# 按你的实际环境编辑 coexist.env（物理网卡、系统 DNS、企业域名/公网段、可选探针）

# 渲染 coexist.env 中 TUN_CONFIG / CANARY_CONFIG 指定的路径（默认 configs/tun.json）
# 自动校验共存不变量，可选 --auto-detect-dns 自动读取 scutil --dns
python3 scripts/render-config.py --auto-detect-dns \
  --core-egress-output configs/core-egress.json

# 用 sing-box 校验生成的配置
sing-box check -c configs/tun.json
```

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

安装前会校验配置不变量、`sing-box check`、上行网卡、上游核心监听、默认路由/`PrimaryInterface` 以及 Tailscale exit node。启动后若服务未保持运行、TUN 未出现或默认路由发生变化，会卸载服务并删除 plist；配置与日志仍保留在 `/Library/Application Support/sing-box-tun` 便于排查。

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

## 已知边界与局限

1. **被污染域名在无代理模式下仍可能超时**：为保护 aTrust 的 PF 分流 DNS，本方案必须保持 `dns_mode: "disabled"`。而 sing-box 1.14 的 `action: sniff` 不再覆盖目标 IP（`sniff_override_destination` 已移除），因此：
   - 走 `127.0.0.1:7890` 系统代理的应用（浏览器 / 读取 `HTTP_PROXY` 的工具）一切正常；
   - 不读系统代理的应用可以透明穿透未污染域名与境外 IP（如 `1.1.1.1`、GitHub），但若本地明文 DNS 返回假 IP，仍需走 `7890` 代理或自建兼容 aTrust 的本地 DNS 转发。
2. **切换物理网卡需同步修改 `bind_interface`**：同一 Wi-Fi 网卡切换不同 SSID 无需修改；从 `en0` 切到有线/USB 网卡（如 `en7`）时，需同步更新 `coexist.env` 的 `UPLINK_INTERFACE`、核心侧 `bind_interface`，重新渲染并重启 TUN。
3. **规则集更新**：使用本地 `geoip-cn.srs` 时，更新文件后需重启 TUN 使排除路由生效。
4. **未覆盖的长期场景**：macOS 睡眠唤醒、aTrust 断线重连后的长时间稳态建议先用 `trial-tun.sh` 实测后再装 LaunchDaemon。
5. **Tailscale exit node 与全局 TUN 互斥**：两者都要接管默认路由；本方案只支持 tailnet-only。需要 exit node 时请停 TUN，或把 exit node 放在另一台设备/另一个网络命名空间。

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
