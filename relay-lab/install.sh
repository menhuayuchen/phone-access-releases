#!/usr/bin/env bash
# 轻屏 · 自建 TURN 验证台 · 一键安装（Debian 12 / Ubuntu 22.04+）
# 用法：sudo bash install.sh <公网IP>
# 说明：纯 apt 安装，不引入 docker（少一层 NAT，少一个坑）
set -euo pipefail

PUBLIC_IP="${1:-}"
CONF_SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/coturn/turnserver.conf"
CONF_DST=/etc/turnserver.conf
KEYFILE=/root/relay-lab-secret.txt

say() { printf '\n\033[1;36m== %s\033[0m\n' "$*"; }
die() { printf '\n\033[1;31m!! %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -u)" = "0" ] || die "要用 root 跑：sudo bash install.sh <公网IP>"
[ -f "$CONF_SRC" ] || die "找不到 $CONF_SRC（要把整个 relay-lab 目录传上来）"
[ -n "$PUBLIC_IP" ] || die "缺公网 IP：sudo bash install.sh 1.2.3.4"

# 内网 IP：云主机上唯一那个非 lo 的私有地址
PRIVATE_IP="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src"){print $(i+1); exit}}')"
[ -n "$PRIVATE_IP" ] || die "取不到本机内网 IP"

say "公网 IP = $PUBLIC_IP    内网 IP = $PRIVATE_IP"
if [ "$PUBLIC_IP" = "$PRIVATE_IP" ]; then
  echo "  ⚠ 公网 IP 与内网 IP 相同：这台机器可能是公网直绑（或你填错了）。"
  echo "    如果是 1:1 NAT 的云主机，请填控制台上显示的公网 IP。"
fi

say "1/5 安装 coturn"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq coturn curl >/dev/null
turnserver --version 2>/dev/null | head -1 || true

# 1:1 NAT 的云主机（腾讯云/阿里云轻量）公网 IP 不在网卡上，必须显式告诉 coturn；
# 如果公网 IP 就绑在网卡上（同一台裸机/独立服务器），则只给一个地址。
if [ "$PUBLIC_IP" = "$PRIVATE_IP" ]; then
  EXTERNAL_ARG="--external-ip=${PUBLIC_IP}"
else
  EXTERNAL_ARG="--external-ip=${PUBLIC_IP}/${PRIVATE_IP}"
fi

say "2/5 写配置"
cp "$CONF_SRC" "$CONF_DST"
# 密钥只生成一次，重复执行安装不会把已有密钥覆盖掉（生产/试用都靠它）
if [ -f "$KEYFILE" ]; then
  SECRET="$(cat "$KEYFILE")"
  echo "  复用已有密钥"
else
  SECRET="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  printf '%s' "$SECRET" > "$KEYFILE"
  chmod 600 "$KEYFILE"
fi

# 用 systemd 直接带参数启动（比改 /etc/default/coturn 的拼接方式更可控）
cat > /etc/systemd/system/coturn.service <<EOF
[Unit]
Description=coturn (LightScreen relay-lab)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/bin/turnserver -c ${CONF_DST} --static-auth-secret=${SECRET} ${EXTERNAL_ARG}
Restart=always
RestartSec=2
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
EOF

say "3/5 开本机防火墙（ufw 存在才开）"
if command -v ufw >/dev/null 2>&1; then
  ufw allow 3478/udp  >/dev/null 2>&1 || true
  ufw allow 3478/tcp  >/dev/null 2>&1 || true
  ufw allow 49160:49200/udp >/dev/null 2>&1 || true
  echo "  ufw: 3478/udp, 3478/tcp, 49160-49200/udp 已放行"
else
  echo "  没有 ufw，跳过（云控制台的安全组仍要单独放行）"
fi

say "4/5 启动"
systemctl daemon-reload
systemctl enable --now coturn >/dev/null 2>&1
sleep 1
systemctl is-active coturn || die "coturn 起不来：journalctl -u coturn -n 50 --no-pager"

say "5/5 自检"
ss -lunpt 2>/dev/null | grep -E ':(3478|4916[0-9]|491[7-9][0-9]|49200)\b' || echo "  （没看到监听行，检查 journalctl -u coturn）"

cat <<EOF

────────────────────────────────────────────────────────────
装好了。三件事记下来：

  公网 IP      ${PUBLIC_IP}
  内网 IP      ${PRIVATE_IP}
  TURN 密钥    ${SECRET}
               （存于 ${KEYFILE}，迁到正式机时换新，别外传）

云端控制台还要再开一次（这层不归脚本管）：
  UDP 3478、TCP 3478、UDP 49160-49200

下一步（本机起凭据服务）：
  cd /root/relay-lab
  TURN_SECRET=${SECRET} nohup node auth-server.mjs 8790 >/tmp/turn-auth.log 2>&1 &

回家在 Windows 上验：
  powershell -NoProfile -ExecutionPolicy Bypass -File verify.ps1 ${PUBLIC_IP} 8790
────────────────────────────────────────────────────────────
EOF
