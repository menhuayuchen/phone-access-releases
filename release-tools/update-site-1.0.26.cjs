// 官网更新到 v1.0.26（下载页 / 首页 / 更新记录）
// 用法：node release-tools/update-site-1.0.26.mjs
// 每处替换都带 assert，替换不到就报错，避免"以为改了其实没改"。
const fs = require('fs');
const path = require('path');

const SITE = 'D:/download/办共/phone-access-product/site';
const VER = '1.0.26';
const OLD = '1.0.25';
const DATE = '2026-11-16';
const SIZE_B = '93,700,316';
const SHA = '4785322E560CD7AEE05BE7E9D643CA32C1F782FEF1E2820E4FE2CB67F6F3A130';
const SHA8 = '4785322E';
const GITEE_TAG = 'https://gitee.com/menhuayuchen/phone-access-download/releases/tag/v' + VER;
const GITEE_DL = 'https://gitee.com/menhuayuchen/phone-access-download/releases/download/v' + VER;
const GH_TAG = 'https://github.com/menhuayuchen/phone-access-releases/releases/tag/v' + VER;
const GH_DL = 'https://github.com/menhuayuchen/phone-access-releases/releases/download/v' + VER;

let changed = 0;
function rep(file, from, to, opt) {
  const p = path.join(SITE, file);
  let t = fs.readFileSync(p, 'utf8');
  if (t.indexOf(from) < 0) {
    if (opt && opt.optional) return false;
    throw new Error('找不到要替换的片段 [' + file + ']: ' + from.slice(0, 80));
  }
  // 只替换一次（避免误伤历史条目）
  t = t.replace(from, to);
  fs.writeFileSync(p, t, 'utf8');
  changed++;
  return true;
}

// ---------- 1) 下载页 ----------
const dl = 'light-screen/index.html';
rep(dl, 'v' + OLD + ' · 89.4 MB', 'v' + VER + ' · 89.4 MB');
rep(dl, 'v' + OLD + ' · 93,694,423 B', 'v' + VER + ' · ' + SIZE_B + ' B');
rep(dl, '<p class="note">v' + OLD + ' 这版修的是<b>关掉手机 App 后电脑端还在偷偷传流</b>',
  '<p class="note">v' + VER + ' 这版重做了<b>定时开关机</b>：唤醒后保持系统运行 30 分钟（屏幕仍黑，等人连上才亮），不再"醒了又睡"；时间填错会当场提醒；唤醒任务缺失有一键重建。');
rep(dl, '轻屏 v' + OLD + ' · Windows 10 / 11 · 89.4 MB', '轻屏 v' + VER + ' · Windows 10 / 11 · 89.4 MB');
rep(dl, GITEE_DL.replace(VER, OLD) + '/PhoneAccess-Setup-v' + OLD + '-release.exe', GITEE_DL + '/PhoneAccess-Setup-v' + VER + '-release.exe');
rep(dl, 'https://github.com/menhuayuchen/phone-access-releases/releases/download/v' + OLD + '/PhoneAccess',
  GH_DL + '/PhoneAccess');
rep(dl, 'https://github.com/menhuayuchen/phone-access-releases/releases/download/v' + OLD + '/LightScreen',
  GH_DL + '/LightScreen');
rep(dl, 'https://gitee.com/menhuayuchen/phone-access-download/releases/tag/v' + OLD, GITEE_TAG);
rep(dl, '<tr><th>版本</th><td>v' + OLD + '（轻屏，完全免费）</td></tr>', '<tr><th>版本</th><td>v' + VER + '（轻屏，完全免费）</td></tr>');
rep(dl, '<tr><th>文件名</th><td>PhoneAccess-Setup-v' + OLD + '-release.exe</td></tr>', '<tr><th>文件名</th><td>PhoneAccess-Setup-v' + VER + '-release.exe</td></tr>');
rep(dl, '<tr><th>大小</th><td>93,690,710 字节（约 89.4 MB）</td></tr>', '<tr><th>大小</th><td>' + SIZE_B + ' 字节（约 89.4 MB）</td></tr>');
rep(dl, '<tr><th>SHA256</th><td class="hash">A4CBB66D50DA598F85E6521CF8F7E350E08D10A1CF0DF28A534487B6CD183DDF</td></tr>',
  '<tr><th>SHA256</th><td class="hash">' + SHA + '</td></tr>');

// ---------- 2) 首页 ----------
const home = 'index.html';
rep(home, '轻屏 v' + OLD, '轻屏 v' + VER);
rep(home, 'v' + OLD + ' · 89.4 MB', 'v' + VER + ' · 89.4 MB');

// ---------- 3) 更新记录 ----------
const ver = 'versions/index.html';
// 头部（当前版本卡片）
rep(ver, '<b style="font-size:1.05rem;letter-spacing:.03em">轻屏 v' + OLD + '</b>',
  '<b style="font-size:1.05rem;letter-spacing:.03em">轻屏 v' + VER + '</b>');
rep(ver, '<div class="vhead__c"><b>v' + OLD + '</b><span>版本</span></div>', '<div class="vhead__c"><b>v' + VER + '</b><span>版本</span></div>');
rep(ver, '<div class="vhead__c"><b>81638DBB…</b><span>SHA256 前 8 位</span></div>',
  '<div class="vhead__c"><b>' + SHA8 + '…</b><span>SHA256 前 8 位</span></div>');
rep(ver, 'releases/download/v' + OLD + '/PhoneAccess-Setup-v' + OLD + '-release.exe">下载最新版</a>',
  'releases/download/v' + VER + '/PhoneAccess-Setup-v' + VER + '-release.exe">下载最新版</a>');
// 头部日期
rep(ver, '<span class="mono dim">2026-11-14</span>', '<span class="mono dim">' + DATE + '</span>');
// meta 描述
rep(ver, '当前 v' + OLD + '（2026-11-14）', '当前 v' + VER + '（2026-11-16）');
rep(ver, '每个版本改了什么、修了什么。当前 v' + OLD + '。', '每个版本改了什么、修了什么。当前 v' + VER + '。');
rep(ver, '<span class="nav__stat"><i class="dot" aria-hidden="true"></i>v' + OLD + '</span>',
  '<span class="nav__stat"><i class="dot" aria-hidden="true"></i>v' + VER + '</span>');

// 把旧的"当前"条目降级为旧版归档，并在它前面插入新条目
const oldNow = `      <article class="ver ver--now">
        <div class="ver__rail">
          <span class="ver__date">2026-11-14</span>
          <span class="ver__tag">当前</span>
        </div>
        <div class="ver__body">
          <span class="ver__dot" aria-hidden="true"></span>
          <h2 class="ver__h">v1.0.25 <span class="badge">最新</span></h2>`;
if (fs.readFileSync(path.join(SITE, ver), 'utf8').indexOf(oldNow) < 0) throw new Error('更新记录里找不到 v1.0.25 的"当前"条目');

const newEntry = `      <article class="ver ver--now">
        <div class="ver__rail">
          <span class="ver__date">${DATE}</span>
          <span class="ver__tag">当前</span>
        </div>
        <div class="ver__body">
          <span class="ver__dot" aria-hidden="true"></span>
          <h2 class="ver__h">v${VER} <span class="badge">最新</span></h2>
          <p class="ver__sub">定时开关机大改：唤醒后保持系统运行 30 分钟不再"醒了又睡"，时间填错当场提醒，唤醒任务缺失可一键重建。</p>
          <ul class="ver__list">
            <li><b>唤醒后不再"醒了又睡"</b>：以前唤醒任务只把电脑叫醒一秒就结束，系统立刻睡回去；加了三个兜底触发点就变成"醒一下、睡、醒一下、睡"。现在唤醒后保持系统运行 30 分钟（默认，可在页面上调到 12 小时），<b>屏幕仍然是黑的</b>，等你连上来或碰一下键鼠才亮。</li>
            <li><b>时间填错会当场提醒</b>：填"23:00 睡 / 07:30 醒"会明确写出"唤醒在次日、实际睡 8 小时 30 分钟"；睡太短（5 分钟内）、睡太久（超 16 小时）、离触发太近都会提示。只提醒，不拦着保存。</li>
            <li><b>唤醒任务有体检和一键修复</b>：页面会显示上次应用的结果（成功 / 没建成唤醒任务 / 失败原因），检测到唤醒任务缺失时直接给一个"一键重建"按钮。</li>
            <li><b>修掉两个让"保持唤醒"完全失效的 bug</b>：保持脚本的类型转换报错、唤醒任务缺执行策略参数（系统身份下脚本被拒）—— 这两条是实测发现的，之前看着配好了其实一次都没生效。</li>
          </ul>
          <div class="ver__aside">
            <span class="mono">APK v2.2 · 50,130 B · Android 8+</span>
            <a class="ver__dl" href="https://menhuayuchen.github.io/phone-access-releases/android/LightScreen-Android-v2.2.apk">下载 APK ↓</a>
          </div>
          <div class="ver__links">
            <a href="${GITEE_TAG}" target="_blank" rel="noreferrer">GITEE 发布页</a>
            <a href="${GH_TAG}" target="_blank" rel="noreferrer">GITHUB</a>
          </div>
        </div>
      </article>

      <article class="ver">
        <div class="ver__rail">
          <span class="ver__date">2026-11-14</span>
          <span class="ver__tag">旧版归档</span>
        </div>
        <div class="ver__body">
          <span class="ver__dot" aria-hidden="true"></span>
          <h2 class="ver__h">v1.0.25 <span class="badge">旧版归档</span></h2>`;

rep(ver, oldNow, newEntry);

console.log('[OK] 官网三个页面已更新到 v' + VER + '，共 ' + changed + ' 处替换');
console.log('  下载页/首页/更新记录 均已改；更新记录里 v1.0.25 已降级为「旧版归档」');
