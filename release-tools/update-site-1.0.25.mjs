// 把官网四页 + android/version.json 从 v1.0.24 / 安卓 v2.1 升到 v1.0.25 / 安卓 v2.2。
// 每处替换都断言"找得到"，找不到直接退出（避免静默漏改，官网版本号对不上）。
import fs from 'node:fs';
import path from 'node:path';

const SITE = path.resolve(import.meta.dirname, '..', 'site');
const EXE_SHA = '81638DBB8307C35E43400D6F43D6F9B4B368EB70128ADF8D4A3C9BB2E2CDDED5';
const APK_SHA = 'DDBC988DE26E705D1CA4320494734A6BF6194CCECED9CEA527ABDD26C8543BC9';
const EXE_SIZE = '93,694,423';
const APK_SIZE = '50,130';
const GITEE_EXE = 'https://gitee.com/menhuayuchen/phone-access-download/releases/download/v1.0.25/PhoneAccess-Setup-v1.0.25-release.exe';
const GH_EXE = 'https://github.com/menhuayuchen/phone-access-releases/releases/download/v1.0.25/PhoneAccess-Setup-v1.0.25-release.exe';
const GITEE_APK = 'https://gitee.com/menhuayuchen/phone-access-download/releases/download/v1.0.25/lightscreen-v2.2.apk';
const GH_APK = 'https://github.com/menhuayuchen/phone-access-releases/releases/download/v1.0.25/LightScreen-Android-v2.2.apk';

let failed = 0;
function edit(rel, pairs) {
  const p = path.join(SITE, rel);
  let s = fs.readFileSync(p, 'utf8');
  for (const [find, rep, label] of pairs) {
    if (!s.includes(find)) {
      console.error(`[x] ${rel} 找不到: ${label || String(find).slice(0, 60)}`);
      failed++;
      continue;
    }
    s = s.split(find).join(rep);
  }
  fs.writeFileSync(p, s, 'utf8');
  console.log(`[ok] ${rel}`);
}

// ---------- 1) 下载页 light-screen/index.html ----------
edit('light-screen/index.html', [
  ['v1.0.24 · 89.4 MB', 'v1.0.25 · 89.4 MB', 'nav 版本+大小'],
  ['v1.0.24 · 93,690,710 B', `v1.0.25 · ${EXE_SIZE} B`, 'hero 规格'],
  ['轻屏 v1.0.24 · Windows 10 / 11 · 89.4 MB', '轻屏 v1.0.25 · Windows 10 / 11 · 89.4 MB', '下载区副标题'],
  [`https://gitee.com/menhuayuchen/phone-access-download/releases/download/v1.0.24/PhoneAccess-Setup-v1.0.24-release.exe`, GITEE_EXE, 'Gitee 直链'],
  [`https://github.com/menhuayuchen/phone-access-releases/releases/download/v1.0.24/PhoneAccess-Setup-v1.0.24-release.exe`, GH_EXE, 'GitHub 直链'],
  ['<tr><th>版本</th><td>v1.0.24（轻屏，完全免费）</td></tr>', '<tr><th>版本</th><td>v1.0.25（轻屏，完全免费）</td></tr>', '表格版本'],
  ['<tr><th>文件名</th><td>PhoneAccess-Setup-v1.0.24-release.exe</td></tr>', '<tr><th>文件名</th><td>PhoneAccess-Setup-v1.0.25-release.exe</td></tr>', '表格文件名'],
  ['LightScreen-Android-v2.1.apk（46,034 字节，SHA256 <span class="hash">D0B9EACEF347F3E3F0DE98ECEB64271E2151B3CB74C241697961E022B2BB437A</span>）',
    `LightScreen-Android-v2.2.apk（${APK_SIZE} 字节，SHA256 <span class="hash">${APK_SHA}</span>）`, 'APK 行'],
  ['下载后应为 <b>LightScreen-Android-v2.1.apk</b>', '下载后应为 <b>LightScreen-Android-v2.2.apk</b>', 'APK 安装提示'],
  ['轻屏 v1.0.24 · Windows 10 / 11</p>', '轻屏 v1.0.25 · Windows 10 / 11</p>', '页脚副标'],
  ['© 2026 轻器 · 轻屏 v1.0.24', '© 2026 轻器 · 轻屏 v1.0.25', '版权行'],
  // 下载区里的 APK 两个按钮
  ['https://menhuayuchen.github.io/phone-access-releases/android/LightScreen-Android-v2.1-fix2.apk', GITEE_APK, 'APK 官网直链'],
  ['https://github.com/menhuayuchen/phone-access-releases/releases/download/v1.0.23/LightScreen-Android-v2.1.apk', GH_APK, 'APK GitHub'],
  // 发布页链接
  ['releases/tag/v1.0.24" target="_blank" rel="noreferrer">GITEE', 'releases/tag/v1.0.25" target="_blank" rel="noreferrer">GITEE', '发布页 Gitee'],
  ['releases/tag/v1.0.24" target="_blank" rel="noreferrer">GITHUB', 'releases/tag/v1.0.25" target="_blank" rel="noreferrer">GITHUB', '发布页 GitHub'],
  ['<li class="mono">v1.0.24</li>', '<li class="mono">v1.0.25</li>', '侧栏版本'],
]);

// 下载页那段"这版修的是什么"整段替换
edit('light-screen/index.html', [
  ['<p class="note">v1.0.24 这版修的是<b>1.0.23 里手机端工具条消失</b>的严重 bug（只看到画面、点不了声音/控制/更多）；同时在「设置 → 画质与流量」里加了<b>HEVC 状态与「重试 HEVC」按钮</b>，并把弱网下的解码器重建问题修掉（3% 丢包掉帧 11% → 6.9%）。改动明细都在<a href="../versions/">更新记录</a>里。</p>',
    '<p class="note">v1.0.25 这版修的是<b>关掉手机 App 后电脑端还在偷偷传流</b>（白耗电、白跑流量、风扇一直转）：现在切后台 2 分钟内回来画面不断，超过 2 分钟自动停编码、会话释放，回 App 几秒恢复；同时修好<b>「小窗提示已开启却看不见窗口」</b>（横屏坐标用到竖屏上，窗口跑到屏幕外）。改动明细都在<a href="../versions/">更新记录</a>里。</p>', '本版说明'],
]);

// ---------- 2) 更新记录 versions/index.html ----------
const oldArticleHead = `      <article class="ver ver--now">
        <div class="ver__rail">
          <span class="ver__date">2026-11-14</span>
          <span class="ver__tag">当前</span>
        </div>`;
const newArticle = `      <article class="ver ver--now">
        <div class="ver__rail">
          <span class="ver__date">2026-11-14</span>
          <span class="ver__tag">当前</span>
        </div>
        <div class="ver__body">
          <span class="ver__dot" aria-hidden="true"></span>
          <h2 class="ver__h">v1.0.25 <span class="badge">最新</span></h2>
          <p class="ver__sub">关掉手机 App 后不再偷偷传流；小窗"提示已开启却看不见"修好；弱网更稳。</p>
          <ul class="ver__list">
            <li><b>关掉 App 后不再继续传流</b>：以前切后台或随手关掉，电脑端还在编码、手机还在解码 —— 白耗电白跑流量。现在后台 2 分钟内回来不重连；超过 2 分钟电脑端自动停编码、会话释放；回到 App 几秒内自动恢复。小窗 / 画中画不受影响。</li>
            <li><b>修好「小窗提示已开启、但看不见窗口」</b>：横屏点小窗时窗口坐标按横屏算，退到竖屏桌面后落到屏幕外（画面也被一起搬走了）。现在按屏幕实际方向校正，窗口一定在屏幕内，顶部拖动条可正常拖动。</li>
            <li><b>断流恢复更干净</b>：修掉"恢复时连发两次协商"导致画面被切到 H.264 第二路的问题。</li>
            <li><b>弱网压测</b>：8 档网络矩阵（0%~30% 丢包）实测，0%~15% 丢包下最长帧间隔仅 16~29ms，不再出现"等关键帧长停"；解码器不再反复重建。</li>
            <li><b>安卓 App 升到 v2.2</b>（${APK_SIZE} 字节）：小窗位置校正、从最近任务划掉即真正退出（不再后台偷偷传流）。</li>
          </ul>
          <div class="ver__aside">
            <span class="mono">APK v2.2 · ${APK_SIZE} B · Android 8+</span>
            <a class="ver__dl" href="${GITEE_APK}">下载 APK ↓</a>
          </div>
          <div class="ver__links">
            <a href="https://gitee.com/menhuayuchen/phone-access-download/releases/tag/v1.0.25" target="_blank" rel="noreferrer">GITEE 发布页</a>
            <a href="https://github.com/menhuayuchen/phone-access-releases/releases/tag/v1.0.25" target="_blank" rel="noreferrer">GITHUB</a>
          </div>
        </div>
      </article>

      <article class="ver">
        <div class="ver__rail">
          <span class="ver__date">2026-11-14</span>
          <span class="ver__tag">旧版归档</span>
        </div>`;
edit('versions/index.html', [
  [oldArticleHead, newArticle, '插入 v1.0.25 条目并降级 v1.0.24'],
  ['<h2 class="ver__h">v1.0.24 <span class="badge">最新</span></h2>', '<h2 class="ver__h">v1.0.24 <span class="badge">旧版归档</span></h2>', 'v1.0.24 标记'],
  ['当前 v1.0.24（2026-11-14）', '当前 v1.0.25（2026-11-14）', 'meta 描述'],
  ['每个版本改了什么、修了什么。当前 v1.0.24。', '每个版本改了什么、修了什么。当前 v1.0.25。', 'og 描述'],
  ['<i class="dot" aria-hidden="true"></i>v1.0.24</span>', '<i class="dot" aria-hidden="true"></i>v1.0.25</span>', 'nav 版本'],
  ['<b style="font-size:1.05rem;letter-spacing:.03em">轻屏 v1.0.24</b>', '<b style="font-size:1.05rem;letter-spacing:.03em">轻屏 v1.0.25</b>', 'hero 标题'],
  ['<div class="vhead__c"><b>v1.0.24</b><span>版本</span></div>', '<div class="vhead__c"><b>v1.0.25</b><span>版本</span></div>', 'vhead 版本'],
  ['<div class="vhead__c"><b>A4CBB66D…</b>', '<div class="vhead__c"><b>81638DBB…</b>', 'vhead SHA'],
  ['releases/download/v1.0.24/PhoneAccess-Setup-v1.0.24-release.exe', 'releases/download/v1.0.25/PhoneAccess-Setup-v1.0.25-release.exe', 'hero 下载按钮'],
]);

// ---------- 3) 首页 index.html ----------
edit('index.html', [
  ['v1.0.24', 'v1.0.25', '首页版本号'],
  ['93,690,710', EXE_SIZE, '首页大小'],
  ['A4CBB66D', '81638DBB', '首页 SHA'],
]);

// ---------- 4) 安卓页 android/index.html ----------
edit('android/index.html', [
  ['安卓 App v2.1：46 KB', '安卓 App v2.2：50 KB', 'meta 描述'],
  ['Android v2.1 · 50 KB', 'Android v2.2 · 50 KB', 'nav'],
  ['APK v2.1 · 50,130 B', 'APK v2.2 · 50,130 B', 'hero 规格'],
  ['v2.1 改了什么（2026-11-14）', 'v2.2 改了什么（2026-11-14）', '改动标题'],
  ['轻屏安卓 App v2.1 · Android 8.0 及以上 · 50 KB', '轻屏安卓 App v2.2 · Android 8.0 及以上 · 50 KB', '下载区副标'],
  ['https://menhuayuchen.github.io/phone-access-releases/android/LightScreen-Android-v2.1-fix2.apk', GITEE_APK, 'APK 主按钮'],
  ['https://github.com/menhuayuchen/phone-access-releases/releases/download/v1.0.24/lightscreen-v2.1c.apk', GH_APK, 'APK GitHub'],
  ['https://gitee.com/menhuayuchen/phone-access-download/releases/download/v1.0.24/lightscreen-v2.1c.apk', GITEE_APK, 'APK Gitee'],
  ['releases/tag/v1.0.24" target="_blank" rel="noreferrer">GITEE', 'releases/tag/v1.0.25" target="_blank" rel="noreferrer">GITEE', '发布页 Gitee'],
  ['releases/tag/v1.0.24" target="_blank" rel="noreferrer">GITHUB', 'releases/tag/v1.0.25" target="_blank" rel="noreferrer">GITHUB', '发布页 GitHub'],
  ['<tr><th>版本</th><td>安卓 App v2.1（跟随轻屏 v1.0.24 发布）</td></tr>', '<tr><th>版本</th><td>安卓 App v2.2（跟随轻屏 v1.0.25 发布）</td></tr>', '表格版本'],
  ['<tr><th>文件名</th><td>LightScreen-Android-v2.1.apk</td></tr>', '<tr><th>文件名</th><td>LightScreen-Android-v2.2.apk</td></tr>', '表格文件名'],
  ['D0B9EACEF347F3E3F0DE98ECEB64271E2151B3CB74C241697961E022B2BB437A', APK_SHA, '表格 SHA'],
  ['轻屏 v1.0.24</a> 一起发布，建议电脑端也升到 v1.0.24', '轻屏 v1.0.25</a> 一起发布，建议电脑端也升到 v1.0.25', 'FAQ 版本'],
  ['安卓 App v2.1 · Android 8+</p>', '安卓 App v2.2 · Android 8+</p>', '页脚副标'],
  ['<li class="mono">APK v2.1</li>', '<li class="mono">APK v2.2</li>', '侧栏'],
  ['© 2026 轻器 · 安卓 App v2.1', '© 2026 轻器 · 安卓 App v2.2', '版权行'],
]);

// ---------- 5) android/version.json ----------
const vj = {
  versionCode: 219,
  versionName: '2.2',
  size: Number(APK_SIZE.replace(/,/g, '')),
  sha256: APK_SHA,
  url: GITEE_APK,
  notes: '关掉 App 后不再后台传流（划掉任务即真正退出）；小窗窗口位置按屏幕方向校正，提示已开启就能看见、可拖动；断流恢复不再被切到 H.264 第二路。',
};
fs.writeFileSync(path.join(SITE, 'android', 'version.json'), JSON.stringify(vj, null, 2) + '\n', 'utf8');
console.log('[ok] android/version.json');

if (failed) { console.error(`\n[FAIL] ${failed} 处没找到，先修脚本再部署`); process.exit(1); }
console.log('\n[OK] 官网 4 页 + version.json 全部更新');
