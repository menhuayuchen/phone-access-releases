// update-site-1.0.27.cjs —— 官网更新到 v1.0.27（下载页 / 首页 / 更新记录 / 安卓页 / version.json）
// 每处替换都带断言：替换不到就抛错，避免"以为改了其实没改"。
// 用法：node release-tools/update-site-1.0.27.cjs
const fs = require('fs');
const path = require('path');

const SITE = 'D:/download/办共/phone-access-product/site';
const VER = '1.0.27';
const OLD = '1.0.26';
const DATE = '2026-11-20';
const SIZE_B = '94,171,903';
const SIZE_MB = '89.8 MB';
const SHA = '7446D5C4419841F7FB1060CA7CE75035DFFBB77965FE13180A873B9185626555';
const SHA8 = '7446D5C4';
const EXE = 'LightScreen-Setup-v' + VER + '-release.exe';
// APK v2.3
const APK_VER = '2.3';
const APK_B = '95,186';
const APK_KB = '93 KB';
const APK_SHA = '105A9FA4DEA3EB1EFFBD28A6233062D575275511EE18701C1B5F577E4CE18275';
const APK_FILE = 'LightScreen-Android-v2.3.apk';
const GT_APK = 'lightscreen-v2.3.apk';

let changed = 0;
function rep(file, from, to, opt) {
  const p = path.join(SITE, file);
  let t = fs.readFileSync(p, 'utf8');
  if (t.indexOf(from) < 0) {
    if (opt && opt.optional) { console.log('  [skip] ' + file + ' 找不到（可选）：' + from.slice(0, 60)); return false; }
    throw new Error('找不到要替换的片段 [' + file + ']: ' + from.slice(0, 100));
  }
  t = t.replace(from, to);
  fs.writeFileSync(p, t, 'utf8');
  changed++;
  return true;
}
function repRe(file, re, to, label) {
  const p = path.join(SITE, file);
  let t = fs.readFileSync(p, 'utf8');
  const m = t.match(re);
  if (!m) throw new Error('正则没命中 [' + file + '] ' + (label || String(re)));
  t = t.replace(re, to);
  fs.writeFileSync(p, t, 'utf8');
  changed++;
  console.log('  [ok] ' + file + ' ← ' + (label || ''));
}

// ============ 1) 下载页 light-screen/index.html ============
const dl = 'light-screen/index.html';
rep(dl, 'v' + OLD + ' · 89.4 MB', 'v' + VER + ' · ' + SIZE_MB);
rep(dl, 'v' + OLD + ' · 93,699,954 B', 'v' + VER + ' · ' + SIZE_B + ' B');
rep(dl, '轻屏 v' + OLD + ' · Windows 10 / 11 · 89.4 MB', '轻屏 v' + VER + ' · Windows 10 / 11 · ' + SIZE_MB);
// 版本摘要段（整行替换，锚点是该行开头）
repRe(dl, /<p class="note">v1\.0\.26 这版[\s\S]*?<\/p>/,
  '<p class="note">v' + VER + ' 这版把<b>画质怎么出、码率怎么调、哪台设备用哪个档</b>整套重做了一遍：默认用上自研零拷贝硬件编码器（静止桌面 CPU 0.02 核）；自动档改成按"屏幕真实能显示多大"出流，手机横屏 2560→1728 宽、41.5→11.65 Mbps、丢帧 13.9%→2.5%；码率自适应改双向（卡了能自己升回来）；能解高清的设备不再被塞进低画质备用通道；音频改独立线程并修掉爆音。</p>',
  '版本摘要');
// exe 下载按钮（Gitee 主源 + GitHub 备源；GH 那个旧链接文件名本来就是错的，一并修正）
rep(dl, 'releases/download/v' + OLD + '/PhoneAccess-Setup-v' + OLD + '-release.exe',
  'releases/download/v' + VER + '/' + EXE);
rep(dl, 'releases/download/v' + OLD + '/PhoneAccess-Setup-v1.0.25-release.exe',
  'releases/download/v' + VER + '/' + EXE);
// APK 链接（站点直链 / GitHub / Gitee）
rep(dl, 'android/LightScreen-Android-v2.2.apk', 'android/' + APK_FILE);
rep(dl, 'releases/download/v' + OLD + '/LightScreen-Android-v2.2.apk', 'releases/download/v' + VER + '/' + APK_FILE);
// 发布页 tag
rep(dl, 'releases/tag/v' + OLD, 'releases/tag/v' + VER);
// 信息表
rep(dl, '<tr><th>版本</th><td>v' + OLD + '（轻屏，完全免费）</td></tr>', '<tr><th>版本</th><td>v' + VER + '（轻屏，完全免费）</td></tr>');
rep(dl, '<tr><th>文件名</th><td>PhoneAccess-Setup-v' + OLD + '-release.exe</td></tr>', '<tr><th>文件名</th><td>' + EXE + '</td></tr>');
rep(dl, '<tr><th>大小</th><td>93,699,954 字节（约 89.4 MB）</td></tr>', '<tr><th>大小</th><td>' + SIZE_B + ' 字节（约 ' + SIZE_MB + '）</td></tr>');
repRe(dl, /<tr><th>SHA256<\/th><td class="hash">[0-9A-F]{64}<\/td><\/tr>/,
  '<tr><th>SHA256</th><td class="hash">' + SHA + '</td></tr>', 'exe SHA256');
rep(dl, 'LightScreen-Android-v2.2.apk（50,130 字节，SHA256 <span class="hash">DDBC988DE26E705D1CA4320494734A6BF6194CCECED9CEA527ABDD26C8543BC9</span>',
  APK_FILE + '（' + APK_B + ' 字节，SHA256 <span class="hash">' + APK_SHA + '</span>');
rep(dl, '下载后应为 <b>LightScreen-Android-v2.2.apk</b>', '下载后应为 <b>' + APK_FILE + '</b>');
rep(dl, '<li class="mono">93,690,710 B</li>', '<li class="mono">' + SIZE_B + ' B</li>', { optional: true });

// ============ 2) 首页 index.html ============
const home = 'index.html';
rep(home, '轻屏 v' + OLD, '轻屏 v' + VER, { optional: true });
rep(home, 'v' + OLD + ' · 89.4 MB', 'v' + VER + ' · ' + SIZE_MB, { optional: true });

// ============ 3) 安卓页 android/index.html ============
const an = 'android/index.html';
rep(an, '轻屏安卓 App v2.2：50 KB 的小壳子', '轻屏安卓 App v2.' + APK_VER + '：' + APK_KB + ' 的小壳子');
rep(an, 'Android v2.2 · 50 KB', 'Android v2.' + APK_VER + ' · ' + APK_KB);
rep(an, 'APK v2.2 · 50,130 B · ANDROID 8+', 'APK v2.' + APK_VER + ' · ' + APK_B + ' B · ANDROID 8+');
rep(an, 'v2.2 改了什么（2026-11-14）', 'v2.' + APK_VER + ' 改了什么（' + DATE + '）');
rep(an, '轻屏安卓 App v2.2 · Android 8.0 及以上 · 50 KB', '轻屏安卓 App v2.' + APK_VER + ' · Android 8.0 及以上 · ' + APK_KB);
rep(an, 'android/LightScreen-Android-v2.2.apk', 'android/' + APK_FILE);
rep(an, 'releases/download/v1.0.25/LightScreen-Android-v2.2.apk', 'releases/download/v' + VER + '/' + APK_FILE);
rep(an, 'releases/download/v1.0.25/lightscreen-v2.2.apk', 'releases/download/v' + VER + '/' + GT_APK);
rep(an, '安卓 App v2.2（跟随轻屏 v1.0.25 发布）', '安卓 App v2.' + APK_VER + '（跟随轻屏 v' + VER + ' 发布）');
rep(an, 'LightScreen-Android-v2.2.apk', APK_FILE);
rep(an, '50,130 字节（约 50 KB）', APK_B + ' 字节（约 ' + APK_KB + '）');
rep(an, 'DDBC988DE26E705D1CA4320494734A6BF6194CCECED9CEA527ABDD26C8543BC9', APK_SHA);
rep(an, '安卓 App v2.2 · Android 8+', '安卓 App v2.' + APK_VER + ' · Android 8+');
rep(an, 'APK v2.2', 'APK v2.' + APK_VER);
rep(an, '50,130 B', APK_B + ' B');
rep(an, '安卓 App v2.2', '安卓 App v2.' + APK_VER);

// ============ 4) 更新记录 versions/index.html ============
const ver = 'versions/index.html';
rep(ver, '当前 v' + OLD + '（2026-11-16）', '当前 v' + VER + '（' + DATE + '）');
rep(ver, '每个版本改了什么、修了什么。当前 v' + OLD + '。', '每个版本改了什么、修了什么。当前 v' + VER + '。');
rep(ver, '<i class="dot" aria-hidden="true"></i>v' + OLD + '</span>', '<i class="dot" aria-hidden="true"></i>v' + VER + '</span>');
rep(ver, '轻屏 v' + OLD + '</b>', '轻屏 v' + VER + '</b>');
rep(ver, '<span class="mono dim">2026-11-16</span>', '<span class="mono dim">' + DATE + '</span>');
rep(ver, '<b>v' + OLD + '</b><span>版本</span>', '<b>v' + VER + '</b><span>版本</span>');
rep(ver, '<b>89.4 MB</b><span>安装包大小</span>', '<b>' + SIZE_MB + '</b><span>安装包大小</span>');
rep(ver, '<b>54DA2293…</b><span>SHA256 前 8 位</span>', '<b>' + SHA8 + '…</b><span>SHA256 前 8 位</span>');
rep(ver, 'releases/download/v' + OLD + '/PhoneAccess-Setup-v' + OLD + '-release.exe',
  'releases/download/v' + VER + '/' + EXE);

// 4a) 先把原来的"当前"条目降级
rep(ver, `      <article class="ver ver--now">
        <div class="ver__rail">
          <span class="ver__date">2026-11-16</span>
          <span class="ver__tag">当前</span>
        </div>`, `      <article class="ver">
        <div class="ver__rail">
          <span class="ver__date">2026-11-16</span>
          <span class="ver__tag">旧版归档</span>
        </div>`, { optional: false });
rep(ver, '<h2 class="ver__h">v' + OLD + ' <span class="badge">最新</span></h2>',
  '<h2 class="ver__h">v' + OLD + ' <span class="badge">旧版归档</span></h2>');

// 4b) 在时间线最前面插入新条目
const NEW_ENTRY = `      <article class="ver ver--now">
        <div class="ver__rail">
          <span class="ver__date">${DATE}</span>
          <span class="ver__tag">当前</span>
        </div>
        <div class="ver__body">
          <span class="ver__dot" aria-hidden="true"></span>
          <h2 class="ver__h">v${VER} <span class="badge">最新</span></h2>
          <p class="ver__sub">把「画质怎么出、码率怎么调、哪台设备用哪个档」整套重做：画面更清楚、流量更省、电脑更空；并补上几种以前会黑屏 / 降级 / 互相拖累的场景。</p>
          <ul class="ver__list">
            <li><b>默认用上自研零拷贝硬件编码器</b>：抓屏 → GPU 缩放 → 直接喂硬件编码器，不经过内存拷贝。静止桌面 CPU 从约 5~6 核降到 <b>0.02 核</b>。没有硬件编码的机器由「设备审查」自动降档，不会黑屏。</li>
            <li><b>自动档按「屏幕真实能显示多大」出流</b>：以前按产品上限 2560 出流，可手机横屏只显示得下 1728 宽，多出来的白编白传。现在先算屏幕能显示多大，再按面积同步收缩码率 —— 实测出流 2560→<b>1728</b>、码率 41.5→<b>11.65 Mbps</b>、丢帧 13.9%→<b>2.5%</b>、画质只降 0.6 dB。分辨率档位扩到 20 档（640~2560）。</li>
            <li><b>码率自适应改双向</b>：跟不上就降（不重启编码器）、连续 15 秒零空档才升一档；短暂卡顿后软上限按「这次卡了多久」过期 —— 实测 80 秒从 17 Mbps 恢复 39 Mbps，旧逻辑要等 3 分钟。换档热更新不断流，新设备连入立刻出关键帧。</li>
            <li><b>多设备不再互相拖累</b>：修掉「一台在用高清，后面连的全被降级」—— 以前第二台会被塞进 1920×1200 且只能 H.264 的备用通道，而且回不来。现在能解高清的设备直接共享主通道，实测两台同时连都是 2368×1480 高清。</li>
            <li><b>声音</b>：音频改到独立的 AudioWorklet 线程；修掉「偶尔爆音 / 连续咔哒」（真因是播放端缓冲反复被饿空，实测每秒 15~20 次）和左右声道错位导致的「声音变形」。</li>
            <li><b>兼容性与安装</b>：混合显卡机器硬件编码初始化失败自动回落软件编码（不再黑屏）；AMD / Intel 通路已探通但默认关闭；默认 <b>60fps</b>（设置里可选 90/120/240）；安装器不再静默失败。</li>
          </ul>
          <div class="ver__aside">
            <span class="mono">APK v${APK_VER} · ${APK_B} B · Android 8+</span>
            <a class="ver__dl" href="https://menhuayuchen.github.io/phone-access-releases/android/${APK_FILE}">下载 APK ↓</a>
          </div>
          <div class="ver__links">
            <a href="https://gitee.com/menhuayuchen/phone-access-download/releases/tag/v${VER}" target="_blank" rel="noreferrer">GITEE 发布页</a>
            <a href="https://github.com/menhuayuchen/phone-access-releases/releases/tag/v${VER}" target="_blank" rel="noreferrer">GITHUB</a>
          </div>
        </div>
      </article>

`;
rep(ver, '    <div class="timeline">\n', '    <div class="timeline">\n' + NEW_ENTRY);

// ============ 5) 安卓 version.json（壳层更新检查读它） ============
const vj = path.join(SITE, 'android', 'version.json');
const obj = {
  versionCode: 300,
  versionName: APK_VER,
  size: 95186,
  sha256: APK_SHA,
  url: 'https://gitee.com/menhuayuchen/phone-access-download/releases/download/v' + VER + '/' + GT_APK,
  notes: '修好 App 内「传文件 → 选择文件」点了没反应；默认回到网页版播放器，原生播放器降为实验选项；按屏幕比例出流不再有黑边；原生界面随画面缩放。',
};
fs.writeFileSync(vj, JSON.stringify(obj, null, 2) + '\n', 'utf8');
changed++;
console.log('  [ok] android/version.json 已重写');

// ============ 6) 把新 APK 复制进站点 ============
const srcApk = 'D:/download/办共/phone-access-product/dist/android/' + APK_FILE;
const dstApk = path.join(SITE, 'android', APK_FILE);
fs.copyFileSync(srcApk, dstApk);
console.log('  [ok] 站点已放入 ' + APK_FILE + '（' + fs.statSync(dstApk).size + ' B）');

console.log('\n[OK] 官网更新到 v' + VER + '，共 ' + changed + ' 处替换');
