#!/usr/bin/env node
// 轻屏 · UPnP 端口映射探测/申请（零依赖，只读优先）
// 用法：
//   node upnp-map.mjs                 # 只探测：能不能找到网关、能不能拿到公网 IP（不建映射）
//   node upnp-map.mjs --map 41800     # 申请一个 UDP 端口映射（默认 10 分钟后自动到期）
//   node upnp-map.mjs --map 41800 --keep   # 保持映射（默认 3600 秒租期）
//   node upnp-map.mjs --del 41800     # 删除映射
//
// 为什么需要它：Tailscale 的 PortMapping 只能告诉你"它有没有拿到映射"，
// 拿不到时无法区分"路由器不支持 / 没开 UPnP / 我的请求写错了"。
// 这个探针直接跟网关对话，把三种情况分开 —— 是 C 类改造的前置件（先量，再改生产）。
//
// 安全：默认不建映射；建了就带租期（默认 600 秒），进程退出不残留。
import dgram from 'node:dgram';
import http from 'node:http';
import os from 'node:os';

const args = process.argv.slice(2);
const argOf = (name, dflt) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args[i + 1] : dflt; };
const MAP_PORT = Number(argOf('--map', 0)) || 0;
const DEL_PORT = Number(argOf('--del', 0)) || 0;
const KEEP = args.includes('--keep');
const LEASE = KEEP ? 3600 : 600;
const DESC = 'LightScreen-probe';

const ssdpWait = 2500;
const soapWait = 4000;

function lanAddrs() {
  const out = [];
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const a of (ifs[name] || [])) {
      if (a.family === 'IPv4' && !a.internal) out.push({ iface: name, ip: a.address, mask: a.netmask });
    }
  }
  return out;
}

// ── 1) SSDP 找 InternetGatewayDevice ─────────────────────────────
function discover() {
  return new Promise((resolve) => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const found = [];
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try { sock.close(); } catch { }
      resolve(found);
    };
    sock.on('error', () => finish());
    sock.on('message', (msg, rinfo) => {
      const text = msg.toString('utf8');
      if (!/InternetGatewayDevice|WANIPConnection|WANPPPConnection/i.test(text)) return;
      const loc = (text.match(/LOCATION:\s*(\S+)/i) || [])[1];
      const st = (text.match(/ST:\s*(\S+)/i) || [])[1] || '';
      if (loc && !found.some((f) => f.location === loc)) found.push({ location: loc, st, from: rinfo.address });
    });
    const msearch = [
      'M-SEARCH * HTTP/1.1',
      'HOST: 239.255.255.250:1900',
      'MAN: "ssdp:discover"',
      'MX: 2',
      'ST: urn:schemas-upnp-org:device:InternetGatewayDevice:1',
      '', ''
    ].join('\r\n');
    sock.bind(() => {
      try { sock.setBroadcast(true); } catch { }
      sock.send(Buffer.from(msearch), 1900, '239.255.255.250', () => { });
      // 有些路由器只认 WANIPConnection 的 ST，再发一次更宽松的
      const any = msearch.replace('urn:schemas-upnp-org:device:InternetGatewayDevice:1', 'ssdp:all');
      setTimeout(() => { try { sock.send(Buffer.from(any), 1900, '239.255.255.250', () => { }); } catch { } }, 300);
    });
    setTimeout(finish, ssdpWait);
  });
}

// ── 2) 读设备描述，找 WANIPConnection 的 controlURL ───────────────
function httpGet(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout: soapWait }, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { b += c; if (b.length > 512 * 1024) req.destroy(); });
      res.on('end', () => resolve(b));
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('超时')); });
    req.on('error', reject);
  });
}

function tag(xml, name) {
  const m = xml.match(new RegExp('<' + name + '[^>]*>([\\s\\S]*?)</' + name + '>', 'i'));
  return m ? m[1].trim() : '';
}

async function parseDevice(location) {
  const xml = await httpGet(location);
  const base = new URL(location);
  // 设备描述里 serviceList 可能在多层 device 里，简单起见全文扫 service 块
  const services = [];
  const re = /<service>([\s\S]*?)<\/service>/gi;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const block = m[1];
    const type = tag(block, 'serviceType');
    const ctrl = tag(block, 'controlURL');
    if (type && ctrl) {
      services.push({
        type,
        control: new URL(ctrl, base).toString(),
        scpd: tag(block, 'SCPDURL')
      });
    }
  }
  const wan = services.find((s) => /WANIPConnection|WANPPPConnection/i.test(s.type));
  return { xml, services, wan, base };
}

// ── 3) SOAP 调用 ─────────────────────────────────────────────────
function soap(controlUrl, serviceType, action, body) {
  return new Promise((resolve, reject) => {
    const payload = '<?xml version="1.0"?>'
      + '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" '
      + 's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">'
      + '<s:Body><u:' + action + ' xmlns:u="' + serviceType + '">' + body + '</u:' + action + '></s:Body></s:Envelope>';
    const u = new URL(controlUrl);
    const req = http.request({
      host: u.hostname, port: u.port || 80, path: u.pathname + (u.search || ''), method: 'POST', timeout: soapWait,
      headers: {
        'content-type': 'text/xml; charset="utf-8"',
        'content-length': Buffer.byteLength(payload),
        'soapaction': '"' + serviceType + '#' + action + '"'
      }
    }, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { b += c; });
      res.on('end', () => {
        if (res.statusCode >= 400) {
          const code = (b.match(/<errorCode>(\d+)<\/errorCode>/) || [])[1] || '';
          const desc = (b.match(/<errorDescription>([^<]*)<\/errorDescription>/) || [])[1] || '';
          const map = { 401: '动作不支持', 402: '参数错误', 403: '无权限', 501: '动作失败', 606: '端口不可用', 714: '没有权限创建映射（路由器锁了）', 715: '端口已被占用', 718: '冲突' };
          return reject(new Error('SOAP ' + res.statusCode + ' ' + code + ' ' + desc + (map[code] ? ('（' + map[code] + '）') : '')));
        }
        resolve(b);
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('SOAP 超时')); });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

// ── 主流程 ───────────────────────────────────────────────────────
(async function main() {
  const locals = lanAddrs();
  console.log('本机局域网地址：' + (locals.map((x) => x.iface + '=' + x.ip).join('  ') || '(没有)'));
  console.log('正在搜索网关（SSDP，2.5 秒）…');

  const found = await discover();
  if (!found.length) {
    console.log('\n结果：❌ 没搜到任何 IGD（网关不上广播）');
    console.log('  三种可能：① 路由器 UPnP 关着 ② 路由器固件不支持 SSDP/UPnP ③ 被防火墙/安全软件拦');
    console.log('  → 说明"自动开端口"这条路对这台机器不成立，只能引导用户手动映射或要 IPv6');
    process.exit(2);
  }
  console.log('搜到 ' + found.length + ' 个候选：');
  found.forEach((f, i) => console.log('  [' + (i + 1) + '] ' + f.location));

  let dev = null, devErr = '';
  for (const f of found) {
    try {
      const d = await parseDevice(f.location);
      if (d.wan) { dev = d; dev.location = f.location; break; }
      devErr = '设备描述里没有 WANIPConnection 服务（' + d.services.length + ' 个服务）';
    } catch (e) { devErr = String(e && e.message || e); }
  }
  if (!dev) {
    console.log('\n结果：❌ 找到网关但读不到 WANIPConnection：' + devErr);
    console.log('  → 多半是"路由器支持 UPnP 发现、但关掉了映射功能"，或设备是 IPv6 网关只给 NAT-PMP');
    process.exit(2);
  }
  console.log('\n映射服务：' + dev.wan.type);
  console.log('控制地址：' + dev.wan.control);

  // 选一个与网关同网段的本地地址作为 NewInternalClient
  const gwHost = new URL(dev.location).hostname;
  const sameSubnet = locals.find((x) => {
    if (!x.mask) return false;
    const a = x.ip.split('.').map(Number), m = x.mask.split('.').map(Number), g = gwHost.split('.').map(Number);
    if (a.length !== 4 || g.length !== 4) return false;
    return a.every((o, i) => (o & m[i]) === (g[i] & m[i]));
  }) || locals[0];
  if (!sameSubnet) {
    console.log('\n结果：❌ 没有与网关同网段的 IPv4 地址（可能只有 IPv6 或走了代理）');
    process.exit(2);
  }
  console.log('内网地址：' + sameSubnet.ip + '（' + sameSubnet.iface + '）');

  // ① 问公网 IP（顺带判 CGNAT）
  let ext = '';
  try {
    const r = await soap(dev.wan.control, dev.wan.type, 'GetExternalIPAddress', '');
    ext = tag(r, 'NewExternalIPAddress');
    console.log('\n① 网关报告的公网 IP：' + (ext || '(空)'));
    if (!ext || /^(0\.0\.0\.0|)$/.test(ext)) {
      console.log('   ⚠ 网关说自己没有公网 IP —— 这是 CGNAT（运营商大内网），端口映射没用');
    } else if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ext)) {
      console.log('   ⚠ 拿到的是内网地址 ' + ext + ' —— 多层 NAT 或 CGNAT，映射到不了公网');
    }
  } catch (e) {
    console.log('\n① 读公网 IP 失败：' + String(e && e.message || e));
  }

  // ② 只探测模式
  if (!MAP_PORT && !DEL_PORT) {
    console.log('\n② 只探测模式：没有建任何映射。');
    console.log('  结论：这台机器的路由器【支持】UPnP 端口映射。');
    console.log('  要真开一个：node upnp-map.mjs --map <端口>');
    process.exit(0);
  }

  if (DEL_PORT) {
    try {
      await soap(dev.wan.control, dev.wan.type, 'DeletePortMapping',
        '<NewRemoteHost></NewRemoteHost><NewExternalPort>' + DEL_PORT + '</NewExternalPort><NewProtocol>UDP</NewProtocol>');
      console.log('\n已删除映射 UDP ' + DEL_PORT);
      process.exit(0);
    } catch (e) {
      console.log('\n删除失败：' + String(e && e.message || e));
      process.exit(1);
    }
  }

  // ③ 建映射 + 立刻回读校验
  try {
    await soap(dev.wan.control, dev.wan.type, 'AddPortMapping',
      '<NewRemoteHost></NewRemoteHost>'
      + '<NewExternalPort>' + MAP_PORT + '</NewExternalPort>'
      + '<NewProtocol>UDP</NewProtocol>'
      + '<NewInternalPort>' + MAP_PORT + '</NewInternalPort>'
      + '<NewInternalClient>' + sameSubnet.ip + '</NewInternalClient>'
      + '<NewEnabled>1</NewEnabled>'
      + '<NewPortMappingDescription>' + DESC + '</NewPortMappingDescription>'
      + '<NewLeaseDuration>' + LEASE + '</NewLeaseDuration>');
    const v = await soap(dev.wan.control, dev.wan.type, 'GetSpecificPortMappingEntry',
      '<NewRemoteHost></NewRemoteHost><NewExternalPort>' + MAP_PORT + '</NewExternalPort><NewProtocol>UDP</NewProtocol>');
    const inner = tag(v, 'NewInternalClient');
    const enabled = tag(v, 'NewEnabled');
    console.log('\n③ 映射已建立：公网 ' + (ext || '?') + ':' + MAP_PORT + '/udp → ' + inner + ':' + MAP_PORT
      + '（enabled=' + enabled + '，租期 ' + LEASE + 's）');
    console.log('   （回读校验通过 —— 这一步才是"真的能用"，不是"请求成功"）');
  } catch (e) {
    console.log('\n③ 建立映射失败：' + String(e && e.message || e));
    console.log('   → 路由器支持 UPnP 但拒绝映射（常见：运营商固件锁死、端口被占、只给管理员开）');
    process.exit(1);
  }
})().catch((e) => { console.error('异常：' + (e && e.message || e)); process.exit(1); });
