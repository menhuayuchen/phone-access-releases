// update-site-1.0.29.cjs —— 官网更新到 v1.0.29（下载页 / 首页 / 更新记录 / 安卓页 / version.json 已单独改）
// 每处替换都带断言：替换不到就抛错，避免"以为改了其实没改"。
// 用法：node release-tools/update-site-1.0.29.cjs
const fs = require('fs');
const path = require('path');

const SITE = 'D:/download/办共/phone-access-product/site';
const VER = '1.0.29';
const OLD = '1.0.28';
const DATE = '2026-11-29';
const SIZE_B = '98,900,791';
const SIZE_MB = '94.3 MB';
const SHA = 'EEB4BB90F740930547F9AE160DAA9538B1F7336E5CF3129130196C5776116ABB';
const SHA8 = 'EEB4BB90';
const EXE = 'PhoneAccess-Setup-v' + VER + '-release.exe';
// APK v2.5
const APK_VER = '2.5';
const APK_B = '152,530';
const APK_KB = '149 KB';
const GT_APK = 'lightscreen-v2.5.apk';

let n = 0;
function read(f) { return fs.readFileSync(path.join(SITE, f), 'utf8'); }
function write(f, t) { fs.writeFileSync(path.join(SITE, f), t, 'utf8'); }
function rep(f, from, to, optional) {
  let t = read(f);
  if (t.indexOf(from) < 0) {
    if (optional) { console.log('  [skip] ' + f + '：' + from.slice(0, 60)); return; }
    throw new Error('找不到片段 [' + f + ']: ' + from.slice(0, 110));
  }
  write(f, t.split(from).join(to));
  n++; console.log('  [ok] ' + f + ' ← ' + from.slice(0, 56));
}

// ---------- 1) 下载页 ----------
rep('light-screen/index.html', 'v' + OLD + ' · ' + SIZE_MB, 'v' + VER + ' · ' + SIZE_MB);
rep('light-screen/index.html', 'v' + OLD + ' · 98,916,598 B', 'v' + VER + ' · ' + SIZE_B + ' B');
rep('light-screen/index.html', '轻屏 v' + OLD + ' · Windows 10 / 11 · ' + SIZE_MB, '轻屏 v' + VER + ' · Windows 10 / 11 · ' + SIZE_MB);
rep('light-screen/index.html', OLD, VER, true); // 兜底：剩余版本号（含下载链接）
rep('light-screen/index.html', 'PhoneAccess-Setup-v' + OLD + '-release.exe', EXE, true);

// ---------- 2) 首页 ----------
rep('index.html', '轻屏 v' + OLD, '轻屏 v' + VER);
rep('index.html', 'v' + OLD + ' · ' + SIZE_MB, 'v' + VER + ' · ' + SIZE_MB);

// ---------- 3) 更新记录页 ----------
rep('versions/index.html', '当前 v' + OLD + '（2026-11-28）', '当前 v' + VER + '（' + DATE + '）');
rep('versions/index.html', '当前 v' + OLD + '。', '当前 v' + VER + '。', true);
rep('versions/index.html', '<i class="dot" aria-hidden="true"></i>v' + OLD + '</span>', '<i class="dot" aria-hidden="true"></i>v' + VER + '</span>');

// 3a) 顶部"当前版本"卡
rep('versions/index.html', '<b style="font-size:1.05rem;letter-spacing:.03em">轻屏 v' + OLD + '</b>', '<b style="font-size:1.05rem;letter-spacing:.03em">轻屏 v' + VER + '</b>');
rep('versions/index.html', '<span class="mono dim">2026-11-28</span>', '<span class="mono dim">' + DATE + '</span>');
rep('versions/index.html', '<div class="vhead__c"><b>v' + OLD + '</b><span>版本</span></div>', '<div class="vhead__c"><b>v' + VER + '</b><span>版本</span></div>');
rep('versions/index.html', '<div class="vhead__c"><b>1CBEB44C…</b><span>SHA256 前 8 位</span></div>', '<div class="vhead__c"><b>' + SHA8 + '…</b><span>SHA256 前 8 位</span></div>');
rep('versions/index.html', 'releases/download/v' + OLD + '/PhoneAccess-Setup-v' + OLD + '-release.exe', 'releases/download/v' + VER + '/' + EXE);

// 3b) 旧条目降级为归档 + 插入新条目
let vt = read('versions/index.html');
const oldNow = '<article class="ver ver--now">';
if (vt.indexOf(oldNow) < 0) throw new Error('versions：找不到 ver--now 条目');
vt = vt.replace(oldNow, '<article class="ver">');
vt = vt.replace('<span class="ver__tag">当前</span>', '<span class="ver__tag">归档</span>');
vt = vt.replace('v' + OLD + ' <span class="badge">最新</span>', 'v' + OLD);

const block = `
      <article class="ver ver--now">
        <div class="ver__rail">
          <span class="ver__date">${DATE}</span>
          <span class="ver__tag">当前</span>
        </div>
        <div class="ver__body">
          <span class="ver__dot" aria-hidden="true"></span>
          <h2 class="ver__h">v${VER} <span class="badge">最新</span></h2>
          <p class="ver__sub">只做一件事，但做穿了：把「每 1~2 秒画面糊一下 / 闪一下」从根上修掉（真根因是每 2 秒一个全帧内关键帧，这类手机解码合成跟不上）。</p>
          <ul class="ver__list">
            <li><b>原生编码器改「滚动刷新」</b>：不再整帧重来，每帧只刷新一小条、0.5 秒轮完一整屏 —— 没有"每 2 秒的重帧"。同一画面录屏对比：我们锐度极差 <b>0.6%</b>（修前 9.2%~56%），同类产品（UU）是 0.3%。</li>
            <li><b>顺带更快</b>：丢包 / 新观众加入后的恢复时间从「最多等 2 秒」缩到 <b>0.5 秒</b>；起播仍会立刻补关键帧，速度和以前一致。</li>
            <li><b>码率升上去画面却被压</b>：单帧上限原来只在启动那一刻算一次（调到 100M 实际只跑 24Mbps），现在跟随码率实时重算。</li>
            <li><b>服务重启后「全手动」不再变回「全自动」</b>：页面每次连接补报一次你选的档位。</li>
            <li><b>分辨率不再自己来回换</b>：静止降帧不会再把分辨率预算拖低；有人进/出也不会被设备记忆反向拉回一档。</li>
            <li><b>配置复位</b>：默认 2560×1600 / 60fps / 100Mbps 上限，并启用滚动刷新（0.5 秒一轮）。</li>
            <li><b>安卓壳 v${APK_VER}</b>：只加了一个默认关闭的调试开关，功能不变（画质修复全在电脑端，装不装都能生效）。</li>
          </ul>
        </div>
      </article>
`;
const anchor = '      <article class="ver">';
const ai = vt.indexOf(anchor);
if (ai < 0) throw new Error('versions：找不到插入锚点');
vt = vt.slice(0, ai) + block.trimStart() + vt.slice(ai);
write('versions/index.html', vt);
n++; console.log('  [ok] versions/index.html ← 插入 v' + VER + ' 条目，旧条目改归档');

// ---------- 4) 安卓页 ----------
rep('android/index.html', '轻屏安卓 App v2.4', '轻屏安卓 App v' + APK_VER, true);
rep('android/index.html', 'ANDROID v2.4 · 149 KB', 'ANDROID v' + APK_VER + ' · ' + APK_KB, true);
rep('android/index.html', 'APK v2.4 · 152,530 B', 'APK v' + APK_VER + ' · ' + APK_B + ' B', true);
rep('android/index.html', 'APK v2.4', 'APK v' + APK_VER, true);
rep('android/index.html', 'v2.4 改了什么', 'v' + APK_VER + ' 改了什么', true);
rep('android/index.html', 'Android v2.4 · 149 KB', 'Android v' + APK_VER + ' · ' + APK_KB, true);
rep('android/index.html', 'LightScreen-Android-v2.4.apk', 'LightScreen-Android-v' + APK_VER + '.apk', true);
rep('android/index.html', 'lightscreen-v2.4.apk', GT_APK, true);

console.log('\n共 ' + n + ' 处替换完成。');
console.log('提醒：Gitee 发行版要挂 ' + EXE + ' 与 ' + GT_APK + '；SHA256=' + SHA);
