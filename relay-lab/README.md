# relay-lab —— 免费路径验证台（不碰生产代码）

> 目的：在**不花钱、不改 `app/` 下任何生产代码**的前提下，把"这台机器到底需不需要买中继"测出结论。
> 结论只有三种：① 免费直连就够 ② 需要中继但可以很小 ③ 需要中继且要稳定带宽。
> 本目录里全是新增文件；`screen-server.mjs` / `page.mjs` / 侧车一行都没改。

---

## 0. 三条免费路径的优先级（从便宜到贵）

| # | 路径 | 花钱 | 谁受益 | 什么时候用 |
|---|---|---|---|---|
| 1 | **局域网 / 热点 / USB 共享** | 0 | 同一 Wi-Fi 场景 | 已有功能（`/lan-check`），不在本台范围 |
| 2 | **IPv6 两端直连**（Tailscale 自动优先） | 0 | 4G/5G 手机、家里宽带双栈 | 先做这个：两端有 IPv6 → Tailscale 天然直连，根本不过中继 |
| 3 | **路由器 UPnP/NAT-PMP 给公网端口**（Tailscale 自动用） | 0 | 家庭宽带 + 公网 IPv4 | 第 2 条不通时再查；netcheck 的 `PortMapping` 非空就说明拿到了 |
| 4 | 自建 TURN（本目录验证的就是它） | 0（试用机）/ 45 元/月 | 公司网、对称 NAT、纯 IPv4 | 前三条都做不到时才需要 |

**先做 2 → 3，再考虑 4**。原因：2 和 3 是"让 Tailscale 自己直连"，不新增任何暴露面，也不需要运维一台公网机器。

---

## 1. 先跑 0 元、0 机器的判定（今天就能做完）

在**电脑上**（被控端）跑一次体检，拿到三个数就够了：

```powershell
$node = "$env:LOCALAPPDATA\PhoneAccess\runtime\node.exe"
cd D:\download\办共\phone-access-product
$key  = (Get-Content "$env:LOCALAPPDATA\PhoneAccess\screen.key" -Raw).Trim()

# ① 本机有没有公网 IPv6（几毫秒，不用等 netcheck）
(Invoke-WebRequest "http://127.0.0.1:8660/h264-status?k=$key" -UseBasicParsing).Content |
  ConvertFrom-Json | Select-Object ipv6

# ② UDP 出不出得去 / NAT 是否对称 / 路由器给没给端口映射（约 20 秒）
(Invoke-WebRequest "http://127.0.0.1:8660/ts-netcheck?k=$key" -UseBasicParsing).Content |
  ConvertFrom-Json | Select-Object udp,symmetric,portMapping,ipv6,nearest,hint
```

判读表：

| 拿到的结果 | 含义 | 下一步 |
|---|---|---|
| `ipv6` 有值（形如 `2409:...`） | 电脑侧具备 IPv6 直连前提 | 去手机：设置 → 移动网络 → APN → **APN 协议 = IPv4/IPv6**，飞行模式开关一次；再让人从 4G 连一次，看 HUD 是「直连」还是「中继」 |
| `ipv6` 为空 | 电脑侧没有公网 IPv6 | 去路由器开 IPv6（多数光猫/路由默认关），或找运营商确认地址是"公网 v6"而不是内网 |
| `udp=true` + `symmetric=false` | 能打洞 | 还走中继就先查防火墙/登录态 |
| `symmetric=true` | 对称 NAT（4G 常见） | 只能靠 IPv6 或中继兜底 |
| `portMapping` 非空 | 路由器给了公网端口映射 | Tailscale 会用它直连，基本不用买机器 |
| `portMapping` 为空 | 路由器没开 UPnP/NAT-PMP | 进路由器管理页开 UPnP（或手动映射 UDP 41641），重跑一次看是否变非空 |

> 这三项都是**只读诊断**，不开任何端口、不暴露任何东西。

---

## 2. 免费试用机（可选，验第 4 条路径）

试用档位与限制（官方 `cloud.tencent.com/act/pro/free`，2026-11-25 查）：

| 档 | 配置 | 能不能验码率 |
|---|---|---|
| 轻量·个人认证 | 2C2G **3Mbps** / 200G 流量 / 1 个月 | ❌ 只能验通路和延迟 |
| 轻量·个企同享 | 2C4G **5Mbps** / 500G / 1 个月 | ⚠️ 一路 1080p30 勉强 |
| 轻量·企业认证（**每日限量**） | 4C8G **12Mbps** / 2000G / 1 个月 | ✅ 唯一能凑近真实码率 |

三个硬限制：
1. **试用机不能备案**（官方要求包月 ≥3 个月才可备案）→ 只能用 `IP:端口`，正好也不用域名和 443。
2. **锐驰型（200Mbps / 不限流量）不在试用里** → 试用只能验"通路 + 延迟"，验不了"共享峰值抖动"和"不限流量"。
3. 试用到期前自己处理：要么续费（**3.5 折续的是 3Mbps 入门型，是错的产品线**），要么销毁。别让它自动续。

---

## 3. 在试用机上把 TURN 跑起来（5 步）

前提：Debian 12 / Ubuntu 22.04，能 SSH，控制台已放行端口。

```bash
# 0) 把本目录传上去（在 Windows 上执行）
scp -r .\relay-lab root@<试用机IP>:/root/

# 1) 一键装（apt 装 coturn，写配置，开端口，起服务）
cd /root/relay-lab && sudo bash install.sh <你的公网IP>

# 2) 起临时凭据服务（0 依赖 Node，仅用 http/crypto）
TURN_SECRET=<install.sh 打印的那个> node auth-server.mjs 8790

# 3) 在同机自检（不出网）：看 coturn 有没有在听
ss -lunpt | grep 3478

# 4) 回 Windows 验：TCP + UDP + 凭据三层
cd D:\download\办共\phone-access-product\relay-lab
powershell -NoProfile -ExecutionPolicy Bypass -File verify.ps1 <试用机IP> 8790

# 5) 真机（唯一算数的）
#    手机 4G → 打开产品页 → 加 ?rtc264=relay → 看 HUD
```

**最容易踩的坑**：TURN 的中继端口段（`49160-49200/udp`）不放行，信令全通但画面永远不来。`install.sh` 会一起开，云厂商控制台的**安全组/防火墙还要再开一次**（两套防火墙）。

---

## 4. 判据（先写死，不靠感觉）

| 指标 | 通过线 | 怎么读 |
|---|---|---|
| 首帧 | ≤ 3.5 s | 页面 HUD / `?rtc264=relay` 首次出画 |
| 端到端延迟 | ≤ 80 ms（4G） | HUD 的「缓XXms」/ 现有延迟探针 |
| 连续 5 分钟 drop | 0 | `smoke.mjs` / `/h264-status` 的 drops |
| 服务端 CPU 增量 | < 0.3 核 | `smoke.mjs --cpu` |
| 中继档实际码率 | 能稳定 ≥ 4 Mbps | 试用 12M 档才能验 |

全过 → 证明"自建 TURN 这条路成立"，再花 45 元/月 买锐驰型正式落地（月付，别年付）。
有一条不过 → 0 元止损，回去做第 1 节的 IPv6 / UPnP。

---

## 5. 从试用机迁到正式机

同一套 `turnserver.conf`，只改两处：

- `--external-ip=<新公网IP>/<新内网IP>`（腾讯云轻量是 1:1 NAT，**这行不写就一定连不通**）
- `TURN_SECRET` 换新

其余（端口、auth-server、判据）原样复用，等于免费机把脚本和流程都练了一遍。

---

## 6. 本目录明确不做的事

- ❌ 不改 `app/` 下任何文件（生产代码零改动）
- ❌ 不 deploy、不重启生产服务
- ❌ 不对外开公网端口做"人人可用"的中继（不鉴权的 3478 半天就被扫成公共中继，那才是云厂商风控真正会盯的东西）
- ❌ 不做域名 + 443（要备案；正式落地再说）

## 文件清单

| 文件 | 作用 |
|---|---|
| `install.sh` | Debian/Ubuntu 一键装 coturn + 开端口 + 打印密钥与公网/内网 IP |
| `coturn/turnserver.conf` | coturn 配置（REST 鉴权、限速、端口段） |
| `auth-server.mjs` | 临时凭据签发（`turn:<ip>:3478` 的 username/credential），零依赖 |
| `stun-check.mjs` | 从 Windows 发 STUN Binding，证明 **UDP 真的通**（不是只看 TCP 监听） |
| `verify.ps1` | 三层验证：凭据接口 / TCP 3478 / UDP STUN |

## 已验证到什么程度（2026-11-25）

| 件 | 验证方式 | 结果 |
|---|---|---|
| `auth-server.mjs` | 起服务 + 独立 HMAC 复算 + 端到端调接口 | ✅ 凭据算法与 coturn REST 规范一致 |
| `stun-check.mjs` | 真打 `stun.l.google.com:19302` | ✅ 解析出本机 WAN 映射（`219.142.55.9:xxxxx`） |
| `verify.ps1` | 自测模式（127.0.0.1）+ 语法解析 | ✅ 0 错误；回环目标收敛为"不作数"、exit 2 |
| `install.sh` | `bash -n` 语法 | ⚠ 未在真实 Linux 上跑过（本机是 Windows） |
| coturn 本体 | — | ⚠ 未跑过：要等试用机 |

> **两个已修的假通陷阱**：① 本机侧车自带 TURN 也监听 UDP 3478 → 探针打回环会「假通」，现已判"不作数"；
> ② `edit` 工具会把 `.ps1` 的 BOM 吃掉 → PS 5.1 按 ANSI 读，中文变乱码、语法直接崩。**改完 .ps1 必须补 BOM**：
> ```powershell
> $p = "…\relay-lab\verify.ps1"
> [System.IO.File]::WriteAllText($p, [System.IO.File]::ReadAllText($p, [Text.Encoding]::UTF8), (New-Object Text.UTF8Encoding($true)))
> ```

