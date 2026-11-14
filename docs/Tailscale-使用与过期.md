# Tailscale：HTTPS 地址与设备过期（用户支持手册）

> 轻屏只对 Tailscale 网络（tailnet）开放，**同一 Wi-Fi 也必须装 Tailscale 并登录同一个账号**。
> 原因：服务只监听 `127.0.0.1` 和本机 tailnet IP，局域网 IP 不监听（安全设计，避免同网任何人拿到密钥就能看屏幕）。

## 1. 手机应该用哪个地址（HTTPS）

格式：

```
https://<电脑名>.<你的 tailnet>.ts.net/?k=<密钥>
```

- 电脑名与 tailnet 名可以在这台电脑上执行 `tailscale status` 看到（第一列就是 `电脑名`，域名形如 `xxx.tailb9b4f0.ts.net`）。
- 安装器（`app\https-setup.ps1`）默认会自动执行一次：

```
tailscale serve --bg --https=443 http://127.0.0.1:8660
```

  这条命令让 `https://<电脑名>.<tailnet>.ts.net`（443）反代到轻屏的 8660 端口，并用 Let's Encrypt 签正式证书（手机不会有"不安全"提示）。
- 查看当前映射：`tailscale serve status`（应该能看到 `https://<电脑名>.<tailnet>.ts.net` → `http://127.0.0.1:8660`，后面标注 `(tailnet only)`）。
- 如果安装器没开成功，手动补一次上面的命令即可；关掉用 `tailscale serve --https=443 off`。
- 备选（不推荐）：用 IP 直接打开 `https://100.x.x.x:8660` 会走自签证书，手机会提示"不安全"，需要点「高级 → 继续前往」。

## 2. 设备过期（key expiry）

Tailscale 的每台设备都有一个 **key expiry（密钥有效期）**，默认 **约 180 天**。到期后：
- 该设备显示 `Expired` / 手机 App 里提示 key expired；
- 轻屏会突然"连不上"（地址还在，就是不通）。

**处理（网页后台，最稳）**
1. 打开 <https://login.tailscale.com/admin/machines>（用装 Tailscale 时的账号登录）；
2. 找到这台电脑和手机；
3. 点设备行右边的 `…` →
   - 选 **Disable key expiry**：这台设备**永久不过期**（推荐给"自己的电脑/手机"）；
   - 或者选 **Extend key expiry**：续期 90 天（适合临时设备）。

**命令行**（在电脑上）
```
tailscale status          # 看每台设备是否 expired
tailscale up              # 重新认证（会给出登录链接）
```

> 建议：装好当天就去后台把**自己的电脑和手机**都设成 Disable key expiry，避免半年后突然失联。

## 3. 排查顺序（连不上时）

1. 手机 Tailscale 图标是否绿色、账号是否同一个；
2. `tailscale status` 里这台电脑在线、没有 expired；
3. `tailscale serve status` 里 443 映射还在；
4. 电脑上轻屏服务是否在跑（托盘/桌面「轻屏」文件夹 → 启动）；
5. 还不行：桌面「轻屏」文件夹 → 自查，把报告发给卖家。
