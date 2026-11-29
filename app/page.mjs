const PAGE_HTML = String.raw`<!doctype html>
<html lang="zh"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover">
<!-- 访问密钥在页面 URL 的 ?k= 里：任何外链都不能把整条 URL 当 Referer 带出去。
     Chrome 默认 strict-origin-when-cross-origin 只发 origin，但老浏览器/WebView 不一定，
     这里显式声明，配合外链上的 rel="noreferrer" 双保险。 -->
<meta name="referrer" content="strict-origin-when-cross-origin">
<!-- 2026-11-08：别把页面里的数字/邮箱自动识别成电话号码链接——iOS 上长按这类链接会弹系统菜单，抢掉我们的右键手势 -->
<meta name="format-detection" content="telephone=no,email=no,address=no">
<title>电脑画面</title>
<!-- 改动（第二轮 P0-1 / H1-r1）：清单地址由服务端渲染时现签注入（占位符见下行 href）。
     为什么不能写死 /manifest.json：浏览器取清单时**不带 cookie**（实测 Chrome 156），
     所以清单必须靠页面里签出来的短时 token 过鉴权；裸 GET /manifest.json 仍然是 401。
     原来的 ?v=2 作用不变：把手机上缓存过的旧清单（带过密钥、max-age=86400）换成新 URL。 -->
<link rel="manifest" href="__MANIFEST_HREF__">
<!-- 2026-11-12：浏览器标签图标改成**与官网一致的品牌标志**（2x2 四块）。
     图形与配色照抄官网 favicon（menhuayuchen.github.io/phone-access-releases/light-screen/）：
     底色 #05070A，左上象牙实心、右上与左下 30%、右下青绿 #0BD8B6。
     用 data: SVG 内联，不额外发请求，也不占服务端路由。 -->
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' fill='%2305070A'/%3E%3Crect x='11' y='11' width='19' height='19' fill='%23EEEEEC'/%3E%3Crect x='34' y='11' width='19' height='19' fill='%23EEEEEC' opacity='.3'/%3E%3Crect x='11' y='34' width='19' height='19' fill='%23EEEEEC' opacity='.3'/%3E%3Crect x='34' y='34' width='19' height='19' fill='%230BD8B6'/%3E%3C/svg%3E">
<meta name="theme-color" content="#0A0B0D">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<link rel="apple-touch-icon" href="/icon-192.png">
<style>
:root { color-scheme: dark;
        /* 2026-11-08 UI 改版第 1 批：安全区变量。iOS 独立模式给真实值（顶部 59 / 底部 34），
           安卓 WebView 经常返回 0，所以文件末尾 @media (display-mode: standalone) 里还有保底值。 */
        --sa-t: env(safe-area-inset-top, 0px);
        --sa-b: env(safe-area-inset-bottom, 0px);
        --sa-l: env(safe-area-inset-left, 0px);
        --sa-r: env(safe-area-inset-right, 0px); }
* { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
/* 2026-11-08 UI 改版第 1 批：iOS 上「长按 = 右键」会被系统抢走 —— Safari 先在长按处弹
   「拷贝 / 全选 / 共享」并把文字选中（用户 iPhone 17 真机实测到了）。根因是
   -webkit-touch-callout 与 user-select，跟 contextmenu 事件没关系，所以必须在这一层压死。
   输入区在紧跟着的一行里单独放行，否则键盘栏 / 命令行里连字都选不了、光标也点不准。 */
html, body { -webkit-touch-callout:none; -webkit-user-select:none; user-select:none; -webkit-user-drag:none; }
#stage, #overlay, #vid, #img, #loadOv, #note, #blk, #hud, #stat, #hint, header,
.ripple, .cursorDot { -webkit-touch-callout:none; -webkit-user-select:none; user-select:none; -webkit-user-drag:none; }
img, #img, #vid { -webkit-user-drag:none; user-drag:none; }
input, textarea, select, [contenteditable="true"], #kbtext, #cmdtext, #cmdout {
  -webkit-user-select:text; user-select:text; -webkit-touch-callout:default; }
body { margin:0; background:#0b0b0d; color:#c9ccd1; font:14px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;
       /* 2026-11-18（UI 微调·用户要求"去掉上下黑边"）：
          2026-11-08 改版后**没有 <header> 了**（顶栏是 #paTop 浮动胶囊 + #paDock 底部条，见 L91 注释）。
          真正吃掉画面高度的是老的 #hint 那条说明文字（已删）+ #stage 原来还是 flex 子项。
          现在 #stage 改成 fixed 铺满整屏 → 2560x1600(1.6) 屏放 2368x1480(1.6) 画面正好铺满，零黑边。 */
       display:block; height:100dvh; overflow:hidden; overscroll-behavior:none; }
header { display:flex; gap:6px; align-items:center; background:#15161a; flex-wrap:wrap;
         border-bottom:1px solid #24262b;
         padding: calc(6px + var(--sa-t)) calc(8px + var(--sa-r)) 6px calc(8px + var(--sa-l)); }
/* 2026-11-18（用户：弹窗要跟画面大小匹配 + 加明显关闭键）：尺寸全改 clamp/比例，不再写死 px。 */
/* 2026-11-27（用户要求把「缩放」搬进抽屉）：原来的落点是算 headerEl 的位置、贴在顶栏按钮下方，
   而 <header> 从 2026-11-08 起就不存在了（headerEl 恒为 null）→ 这段定位其实是死代码，
   弹层一直落在「静态流位置」。现在改成固定锚在工具条上方，从哪个入口点开都一样。 */
#zoomPop { position:fixed; right:8px; bottom:calc(84px + var(--sa-b)); top:auto; z-index:40; display:none;
           width:min(340px, 92vw); max-height:calc(100dvh - 180px); overflow-y:auto;
           background:#1b1d23; border:1px solid #3a3e4a; border-radius:clamp(10px, 1.8vh, 18px);
           padding:clamp(8px, 1.6vh, 13px);
           box-shadow:0 10px 30px rgba(0,0,0,.55); }
#zoomPop.on { display:block; }
#zoomPop .zpTitle { font-size:clamp(12px, 1.9vh, 13.5px); font-weight:600; color:#e8eaee; margin:0 0 clamp(6px, 1.2vh, 9px); padding-right:32px; }
#zoomPop .zpOpt { display:block; width:100%; text-align:left; margin-top:clamp(5px, 1.1vh, 8px); background:#242730;
                  color:#c9ccd1; border:1px solid #343842; border-radius:clamp(8px, 1.4vh, 11px);
                  padding:clamp(6px, 1.2vh, 10px) clamp(8px, 1.5vw, 12px);
                  font-size:clamp(12px, 1.8vh, 14px); line-height:1.4; cursor:pointer; }
#zoomPop .zpOpt.on { background:rgba(47,111,235,.22); color:#8fb6ff; border-color:#3f6fd0; }
#zoomPop .zpOpt small { display:block; color:#868c96; font-size:clamp(10px, 1.5vh, 11.5px); margin-top:2px; }
#zoomPop .zpNote { color:#6b7078; font-size:clamp(10.5px, 1.55vh, 12px); line-height:1.6; margin-top:clamp(6px, 1.2vh, 9px); }
button { background:#24262b; color:#c9ccd1; border:1px solid #33363d; border-radius:8px; padding:6px 9px;
         font:inherit; cursor:pointer; }
button.on { background:#2f6f3f; border-color:#3f8f53; color:#e8ffe9; }
button:active { transform:scale(0.97); }
select { background:#24262b; color:#c9ccd1; border:1px solid #33363d; border-radius:8px; padding:6px; font:inherit;
         max-width:34vw; }
/* 2026-11-08：#spacer 元素随旧顶栏一起删掉了，这条 flex 占位规则一起清理 */
#stat { color:#7d838c; font-size:12px }
#hud { color:#7d838c; font-variant-numeric:tabular-nums; font-size:12px }
#blk { position:absolute; left:50%; top:10px; transform:translateX(-50%); display:none;
       background:rgba(120,32,32,0.92); color:#ffe9e9; border:1px solid #b04a4a; border-radius:10px;
       padding:8px 12px; font-size:13px; z-index:8; max-width:90vw; line-height:1.45; }
#blk b { color:#fff }
#blk button { margin-left:8px; background:#ffe9e9; color:#7a1f1f; border:0; border-radius:7px;
              padding:5px 9px; font:inherit; font-weight:600; }
#stage { position:fixed; inset:0; overflow:hidden; background:#000; touch-action:none; }
/* 2026-11-08：原「左边缘全屏按钮 #fsBtn」的整套定位 + body.fs 全屏模式样式已删除（功能已下线）。 */
#img, #vid { position:absolute; inset:0; width:100%; height:100%; object-fit:contain; display:none; background:#000; }
#img.show, #vid.show { display:block; }
/* 2026-11-13 v2.0：小窗 / 画中画模式（App 壳调 window.paMini(true)，或视口很小自动进入）。
   把界面元素全部藏起来，只留画面（画布/视频 object-fit:contain，所以"整个远程屏幕"都看得到）。
   ⚠ 别再按 <header> 写：2026-11-08 UI 改版后顶栏拆成了 #paTop（状态胶囊）+ #paDock（底部工具条）
   + #paSheet（更多抽屉）+ #paHandle（右边缘把手）。按旧选择器写等于没生效 ——
   实测画中画里还留着"「全自动」·WebRTC264 HEVC 直连…"那一行，说的就是这个 bug。 */
body.mini #paTop, body.mini #paDock, body.mini #paHandle, body.mini #paSheet,
body.mini #srcSheet, body.mini #zoomPop, body.mini #kbbar, body.mini #hint,
body.mini #blk, body.mini #note, body.mini #viewReset, body.mini #loadOv,
body.mini .paRing,
/* 2026-11-19（用户现场：小窗里"加减重置"那排还在）：#zoomCtl 是**动态创建**的浮条，
   原来没列进这份手写清单 → 小窗模式照样显示、还把画面挡住。这里补上，连实验浮层一起隐藏。 */
body.mini #zoomCtl, body.mini #expOcrBadge, body.mini #expTextLayer,
body.mini #paBtns { display:none !important; }
/* 2026-11-26【小窗模式的光标】：原清单把 #expCursor 和 .cursorDot(#dot) 也藏了 ——
   但**光标不是 UI，是指针反馈**：小窗里藏掉真光标/黄点，再叠上"物理指针时保留本机光标"，
   就变成"用鼠标完全看不到指针"。所以小窗只隐藏浮条/面板，三种光标照常工作。 */
/* 兜底（这才是根治）：小窗模式只留画面 #stage、触摸层 #overlay 与三种光标层，其它顶层 UI 一律隐藏。 */
body.mini > div:not(#stage):not(#overlay):not(#expCursor):not(#dot):not(#mcur) { display:none !important; }
body.mini { background:#000; }
body.mini #stage { position:fixed; inset:0; flex:none; }
#overlay { position:absolute; inset:0; z-index:5; touch-action:none; }
#viewReset { position:absolute; left:8px; top:50%; transform:translateY(-50%); z-index:8; display:none;
             background:rgba(18,20,25,.92); color:#e8eaee; border:1px solid #4a4f5c; border-radius:18px;
             padding:7px 10px; font-size:12px; line-height:1.2; cursor:pointer; touch-action:manipulation;
             box-shadow:0 3px 12px rgba(0,0,0,.45); }
#overlay.off { pointer-events:none; }
#note { position:absolute; left:50%; top:50%; transform:translate(-50%,-50%); color:#8b9099; font-size:13px;
        text-align:center; pointer-events:none; z-index:6; }
.ripple { position:absolute; width:34px; height:34px; margin:-17px 0 0 -17px; border-radius:50%;
          border:2px solid #6ee7a0; opacity:0.9; pointer-events:none; z-index:7;
          animation: rip 420ms ease-out forwards; }
@keyframes rip { to { transform:scale(1.9); opacity:0; } }
/* 长按进度环（2026-11-09）：按住时转满 550ms，转满变绿。rAF 驱动，见 startLongRing */
.paRing { position:absolute; width:40px; height:40px; margin:-20px 0 0 -20px;
          pointer-events:none; z-index:8; }
.paRing svg { width:100%; height:100%; display:block; }
.paRing.ok .paRingArc { stroke:#6EE7A0; }
.paRing.ok { animation: paRingOk .3s ease-out forwards; }
@keyframes paRingOk { to { transform:scale(1.6); opacity:0; } }
.cursorDot { position:absolute; width:10px; height:10px; margin:-5px 0 0 -5px; border-radius:50%;
             background:#ffd166; box-shadow:0 0 6px #000; pointer-events:none; z-index:7; display:none; }
#hint { display:none !important; }   /* 2026-11-18（UI 微调·用户要求）：底部操作说明常驻占一条，去掉 */
/* 2026-11-18（用户：键盘弹窗也要跟画面大小匹配 + 加明显关闭键）：尺寸全改 clamp/比例。 */
#kbbar { position:absolute; left:0; right:0; bottom:0; z-index:9; display:none; gap:clamp(5px, 1vh, 8px);
         padding:clamp(6px, 1.2vh, 10px);
         background:#181a1f; border-top:1px solid #2b2e35; }
#kbbar.on { display:flex; }
#kbtext { flex:1; min-height:clamp(34px, 7vh, 44px); max-height:clamp(80px, 18vh, 120px); background:#22252b; color:#e6e8eb;
          border:1px solid #34383f; border-radius:clamp(7px, 1.2vh, 10px);
          padding:clamp(6px, 1.2vh, 9px); font-size:clamp(12px, 2.6vmin, 15px); font-family:inherit; resize:none; }
#kbsend { align-self:flex-end; height:clamp(34px, 7vh, 44px); padding:0 clamp(10px, 2vw, 16px);
          border-radius:clamp(7px, 1.2vh, 10px); font-size:clamp(12px, 2.5vmin, 14px); }
/* 2026-11-18：键盘栏自己的关闭键（用户要求"加一个较明显的关闭键"）。 */
#kbClose { align-self:flex-end; height:clamp(34px, 7vh, 44px); width:clamp(34px, 7vh, 44px);
           display:flex; align-items:center; justify-content:center; flex:0 0 auto;
           background:rgba(255,255,255,.08); border:1px solid rgba(255,255,255,.16); color:#C6CCD4;
           border-radius:50%; font-size:clamp(15px, 2.4vh, 18px); line-height:1; cursor:pointer; }
#kbClose:active { background:rgba(255,255,255,.18); transform:scale(.93); }
/* 追加：特殊键按钮行的布局。kbbar 允许换行后，原来 textarea + 发送 仍占第一行，
   #keysrow 和 #keynote 用 flex-basis:100% 各自独占一整行，不影响原有排版 */
#kbbar { flex-wrap: wrap; }
/* 2026-11-27（用户：「修」）：原来 9 个特殊键是 flex:1 1 auto 换行 —— 393px 宽的屏上
   第 8/9 个（↓ →）会被拉成半屏宽、撤销再独占一行，键盘区看着是碎的。
   改成 5 列等宽 grid：退格/删除/回车/Esc/Tab 一排，←/↑/↓/→ 一排，撤销正好落在第 10 格，
   两排齐平；格子等宽，不再随文字长度变形。 */
#keysrow { flex:0 0 100%; display:grid; grid-template-columns:repeat(5, minmax(0, 1fr));
           gap:clamp(4px, 0.9vh, 7px); }
#keysrow .kbtn { min-width:0; padding:clamp(6px, 1.2vh, 10px) 2px;
                 font-size:clamp(11px, 2.4vmin, 13px); touch-action:manipulation;
                 white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
#keysrow .kbtn.down { background:#31527a; border-color:#4a7cb0; color:#eaf3ff; transform:scale(0.97); }
/* 撤销现在是普通格子（第 10 格）：原来 flex 1 1 100% 独占整行，在 grid 里不生效也没必要 */
#keysrow .kundo { background:#3a2f24; border-color:#5c4a38; color:#ffd9b0; }
#keysrow .kundo.down { background:#5b452f; border-color:#8a6a48; }
#keynote { flex:0 0 100%; color:#6b7079; font-size:clamp(10px, 1.6vh, 11.5px); line-height:1.35; }
/* 2026-11-27（用户要求：「把命令与键盘融合，键盘占大部分、命令占小部分」）：
   两个小页签（键盘 / 命令）—— 键盘栏里它们是整行宽度里的第一行，命令栏里单独一行回收起。
   页签本身很小（22px 高、11px 字），不抢键盘的视觉重心。 */
.paBarTabs { display:flex; gap:6px; align-items:center; margin:0 0 3px; }
#kbbar .paBarTabs { flex:0 0 100%; }
#cmdbar .paBarTabs { flex:0 0 auto; }
.paBarTabs button { height:22px; padding:0 10px; font-size:11px; line-height:1; border-radius:11px;
                    background:transparent; border:1px solid transparent; color:#7d838c; }
.paBarTabs button.on { background:rgba(var(--accent-rgb),.16); border-color:rgba(var(--accent-rgb),.45); color:#8CF6E9; }
.paBarTabs button:active { background:rgba(255,255,255,.08); }
#cmdClose { flex:0 0 auto; width:26px; height:26px; padding:0; border-radius:50%;
            background:rgba(255,255,255,.08); border:1px solid rgba(255,255,255,.16); color:#C6CCD4;
            font-size:14px; line-height:1; display:flex; align-items:center; justify-content:center; }
#cmdClose:active { background:rgba(255,255,255,.18); }
#stage:focus { outline:none; }
#cmdbar { position:absolute; left:0; right:0; bottom:0; z-index:10; display:none; flex-direction:column; gap:6px;
          padding:8px; background:#181a1f; border-top:1px solid #2b2e35; }
#cmdbar.on { display:flex; }
#cmdtext { width:100%; min-height:48px; max-height:140px; background:#22252b; color:#e6e8eb;
           border:1px solid #34383f; border-radius:8px; padding:8px; font:inherit; resize:none; }
#cmdrow { display:flex; gap:6px; align-items:center; }
#cmdrun { flex:0 0 auto; }
#cmdhint { color:#6b7079; font-size:11px; flex:1; }
#cmdout { max-height:38vh; overflow:auto; margin:0; padding:8px; background:#0e1013; color:#c9d1d9;
          border:1px solid #2b2e35; border-radius:8px; display:none;
          font:12px/1.45 ui-monospace,Consolas,monospace; white-space:pre-wrap; word-break:break-all; }
#cmdout.on { display:block; }
/* 2026-11-07：真光标/外接鼠标模式下隐藏系统光标，只显示我们自己画的光标 */
/* 2026-11-23【线上事故修复】：**电脑浏览器一律不隐藏本地光标**。
   真光标是靠 CSS 隐藏本地光标 + overlay 重画跨网络回来的光标位图；PC 的鼠标是绝对定位、
   本该即时跟手，overlay 一旦滞后或没收到位图，用户看到的就是"光标不见了 / 点不准"
   （客户 PC 控 PC 的真实事故）。用 body.pa-desktop 排除。 */
body.mouse-real:not(.pa-desktop) #overlay, body.mouse-real:not(.pa-desktop) #vid,
body.mouse-real:not(.pa-desktop) #stage, body.mouse-real:not(.pa-desktop) canvas { cursor: none !important; }
/* 2026-11-21（用户反馈"像两个指针在抢鼠标"）：游戏鼠标开着时把本机指针也藏掉 */
/* 2026-11-23：同上 —— 电脑浏览器不藏（游戏模式在桌面已被禁用，这里再兜一层） */
body.gm-on:not(.pa-desktop), body.gm-on:not(.pa-desktop) *,
html.gm-on:not(.pa-desktop), html.gm-on:not(.pa-desktop) * { cursor: none !important; }
/* 2026-11-21：真实光标叠加层在用时，旧的 #mcur / 黄点一律不显示（避免"两个光标"） */
body.mouse-real #mcur, body.mouse-real #dot, body.gm-on #mcur, body.gm-on #dot { display: none !important; }
@media (max-width: 960px) {
  #hint { display: none !important; }
  #hud { font-size: 11px !important; }
  #stage { border-radius: 0 !important; }
}
@media (max-width: 960px) {
  #hint { display: none !important; }
  #hud { font-size: 11px !important; }
}
@media (max-width: 960px) {
  /* 2026-11-17（数值显示不全）：原来 nowrap + ellipsis 会把长数值截成 "…"，
     而且 #stat 被隐藏后模式标签也看不到。改成允许换行（通常仍是一行），
     每个模式的 HUD 自己带"模式+编码"前缀。 */
  #hud { white-space: normal; overflow: visible; text-overflow: clip; line-height: 1.35; }
}
@media (max-width: 960px) {
  /* 2026-11-05 修：原来是 flex-wrap:nowrap + overflow:visible，窄屏（手机竖屏）时
     顶栏按钮会一路挤出屏幕右侧、点不到（用户实测截图）。改成允许换行，
     同时把占位的 spacer 隐藏（#stat 已隐藏、#hud 已 fixed），避免多余空行。 */
  #stat { display: none !important; }
  #hint { display: none !important; }
  #hud { position: fixed; left: 8px; bottom: 8px; z-index: 9998; max-width: 92vw; overflow: visible; text-overflow: clip; white-space: normal; line-height: 1.35; font-size: 10px !important; background: rgba(0,0,0,.55); padding: 3px 6px; border-radius: 6px; }
}
@media (max-width: 480px) {
  /* 更窄的竖屏手机：按钮和间距再收一点，保证两行内放得下 */
}
/* 设置里的折叠窗：标题可点，内容收起。
   2026-11-27（用户：「很多折叠窗栏很长，实际上没必要这样，可以更紧凑一点，更人性化一点」）：
   ① 卡头从 11px 上下内距压到 7px，卡间距 12px → 8px（17 张卡时省下近一屏的空白）；
   ② 标题右侧加一行「里面有什么」的摘要（.secSub，来自 SEC_SUB 表），
      收起状态也能看出该不该点开 —— 这才是「人性化」的那一半。 */
.setSec { margin-top:8px; background:#1a1c22; border:1px solid #292c35; border-radius:10px; overflow:hidden; }
.secHead { display:flex; align-items:center; gap:7px; padding:7px 12px; cursor:pointer; user-select:none; -webkit-tap-highlight-color:transparent; }
.secHead:active { background:#20232b; }
.secTitle { color:#c9ccd1; font-size:12.5px; font-weight:700; letter-spacing:.04em; flex:0 0 auto; }
.secSub { flex:1 1 auto; min-width:0; text-align:right; color:#6b7078; font-size:11px;
          white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.secChev { color:#6b7078; font-size:12px; transition:transform .18s; flex-shrink:0; }
.setSec.closed .secChev { transform:rotate(-90deg); }
.setSec.closed .secBody { display:none; }
.secBody { padding:2px 12px 11px; border-top:1px solid #22242b; }

/* ===== 2026-11-08 UI 改版第 2 批：视觉皮肤（A 案 · 近黑 + 冷青）=====
   这一批只换外观：颜色 / 圆角 / 描边 / 交互色。**不动任何元素的尺寸和位置**，
   所以触控坐标换算（toScreen / toPage / contentBox / videoSourceSize）完全不受影响。
   玻璃拟态（backdrop-filter）这批先不加：顶栏现在还在布局流里、不压在画面上，
   加了看不出效果，反而给低端安卓白搭一层合成开销。等第 3 批工具条浮起来再加。 */
:root {
  --bg:#0A0B0D; --s1:#12141A; --s2:#181B22; --s3:#212530;
  --stroke:rgba(255,255,255,.09); --stroke-2:rgba(255,255,255,.055);
  --tx:#E8EAEE; --tx2:#9AA1AB; --tx3:#697079;
  --accent:#35D6C4; --accent-rgb:53,214,196; --accent-soft:rgba(var(--accent-rgb),.15); --accent-line:rgba(var(--accent-rgb),.40);
}
body { background: var(--bg); color: var(--tx); }
header { background: #101217; border-bottom: 1px solid var(--stroke-2); }
button {
  background: var(--s3); color: #C6CCD4; border: 1px solid var(--stroke); border-radius: 11px;
}
/* 这里故意不写 transition：给 button 加 color/background 过渡后，页面启动时
   JS 补上 .on 的那一瞬间，Chrome 的过渡会「卡在起点」不前进（实测：等 10 秒
   仍然是未激活底色，getAnimations() 里 6 条 CSSTransition 一直 running，
   把 transition 临时设成 none 才立刻跳到正确颜色）。手机上本来也没有 hover，
   过渡没有收益，去掉最稳。 */
@media (hover: hover) { button:hover { background: #262B38; } }
button.on {
  background: rgba(var(--accent-rgb),.22); border-color: rgba(var(--accent-rgb),.62); color: #8CF6E9;
  box-shadow: 0 0 14px rgba(var(--accent-rgb),.14), inset 0 0 0 1px rgba(var(--accent-rgb),.10);
}
select { background: var(--s3); color:#C6CCD4; border:1px solid var(--stroke); border-radius:11px; }
#stat { color: var(--tx2); }
#hud { color: #7D848E; }
#hint { color: var(--tx3); background: #0F1115; }
#note { color: #8B9099; }
.ripple { border-color: var(--accent); }
#blk { border-radius: 12px; }

/* 2026-11-08：左边缘全屏把手的皮肤已随全屏功能一起删除 */
/* 恢复画面大小 */
#viewReset { background: rgba(20,22,28,.94); border: 1px solid var(--stroke); color: var(--tx); }

/* 键盘栏 / 命令行栏 */
#kbbar, #cmdbar { background: #101217; border-top: 1px solid var(--stroke-2); }
#kbtext, #cmdtext { background: #1A1D25; border: 1px solid var(--stroke); border-radius: 12px; color: var(--tx); }
#keysrow .kbtn { border-radius: 12px; }
#keysrow .kbtn.down { background: rgba(var(--accent-rgb),.18); border-color: var(--accent-line); color: #86F5E7; }
#keysrow .kundo { background: #2A2530; border-color: #4A3F58; color: #E4CDF2; }
#keynote, #cmdhint { color: var(--tx3); }
#cmdout { background: #0B0D11; border: 1px solid var(--stroke-2); color: #C9D1D9; }

/* 缩放方式面板 */
#zoomPop { background: rgba(20,22,28,.98); border: 1px solid var(--stroke); border-radius: 18px;
           box-shadow: 0 24px 64px rgba(0,0,0,.68); }
#zoomPop .zpTitle { color: #F0F2F5; }
#zoomPop .zpOpt { background: #1C2029; border: 1px solid var(--stroke); border-radius: 12px; color: #C6CCD4; }
#zoomPop .zpOpt.on { background: var(--accent-soft); border-color: var(--accent-line); color: #86F5E7; }
#zoomPop .zpOpt small, #zoomPop .zpNote { color: var(--tx3); }

/* 画面来源面板 */
#srcPanel { background: #12141A; border: 1px solid var(--stroke); border-radius: 20px 20px 0 0; }
#srcPanel h3 { color: var(--tx); }
.srcHead { color: var(--tx3); }
.srcRow { color: #C6CCD4; border-radius: 12px; }
.srcRow:active { background: #1C2029; }
.srcRow.cur { background: var(--accent-soft); color: #86F5E7; }
.srcRow.cur small { color: #57C0B2; }
#srcSheet .srcBtns button { border-radius: 12px; }

/* 设置面板里的折叠卡 */
.setSec { background: #14161C; border: 1px solid var(--stroke-2); border-radius: 14px; }
.secHead:active { background: #1A1D25; }
.secTitle { color: var(--tx); }
.secChev { color: var(--tx3); }

/* ===== 2026-11-08 UI 改版第 4 批：设置面板外壳（底部全屏面板 + 四个页签）===== */
.paSetHead {
  position: sticky; top: 0; z-index: 3;
  display: flex; align-items: center; justify-content: space-between;
  margin: 0 -16px 6px; padding: 14px 16px 10px;
  background: #0F1116; border-bottom: 1px solid rgba(255,255,255,.06);
}
.paSetTitle { font-size: 17px; font-weight: 600; color: #F0F2F5; letter-spacing: .01em; }
.paSetX {
  width: 32px; height: 32px; border-radius: 50%; padding: 0;
  display: flex; align-items: center; justify-content: center;
  background: rgba(255,255,255,.09); border: 0; color: #B7BDC6;
  font-size: 20px; line-height: 1; cursor: pointer;
}
.paSetX:active { background: rgba(255,255,255,.16); }

.paTabs {
  position: sticky; top: 57px; z-index: 2;
  display: flex; gap: 6px; margin: 0 0 10px; padding: 6px 0 8px;
  background: #0F1116;
}
.paTabs button {
  flex: 1; height: 36px; border-radius: 10px;
  background: #1A1D25; border: 1px solid rgba(255,255,255,.07);
  color: #A8B0BA; font-size: 13px; cursor: pointer;
}
.paTabs button.on {
  background: rgba(var(--accent-rgb),.18); border-color: rgba(var(--accent-rgb),.45); color: #7FF0D8;
}

/* 老代码把这些颜色写死在字符串的 style 里，只能靠 !important 才压得住 */
.paSetBox a { color: var(--accent) !important; }
.paSetBox button[style*="2f6feb"] {
  background: var(--accent) !important; color: #06201C !important;
  border-color: var(--accent) !important; font-weight: 600;
}
.paSetBox button[style*="2a2d36"] {
  background: #212530 !important; color: #E8EAEE !important;
  border-color: rgba(255,255,255,.09) !important;
}
.paSetBox input[type="text"], .paSetBox input:not([type]), .paSetBox textarea, .paSetBox select {
  background: #171A21 !important; color: #E8EAEE !important;
  border: 1px solid rgba(255,255,255,.09) !important; border-radius: 9px !important;
}
.paSetBox code { background: #171A21 !important; border-color: rgba(255,255,255,.08) !important; color: #C6CCD4 !important; }
.paSetBox input[type="checkbox"] { accent-color: var(--accent); width: 16px; height: 16px; }

/* 小屏帧率浮层 */
@media (max-width: 960px) {
  #hud { background: rgba(12,14,18,.74); border: 1px solid var(--stroke-2); border-radius: 8px; }
}

/* ===== 2026-11-08 UI 改版第 1 批：安全区适配 =====
   刘海 / 灵动岛 / 挖孔 / home 指示条 / 安卓手势条。
   注意：原来这里有一条 body > header 的顶部内边距补丁，第 3 批把旧顶栏整个删掉之后
   它已经没有作用对象了，一并清理；现在顶部让位由 #paTop 自己算。 */
/* 底部三条：临时提示 / 键盘栏 / 命令行栏 —— 不能被 home 指示条或安卓手势条压住 */
#hint { padding: 5px calc(10px + var(--sa-r)) calc(5px + var(--sa-b)) calc(10px + var(--sa-l)); }
#kbbar { padding: 8px calc(8px + var(--sa-r)) calc(8px + var(--sa-b)) calc(8px + var(--sa-l)); }
#cmdbar { padding: 8px calc(8px + var(--sa-r)) calc(8px + var(--sa-b)) calc(8px + var(--sa-l)); }
/* 右下角 / 左下角浮层 */
#hud { bottom: calc(8px + var(--sa-b)); }
#zoomPop { right: calc(8px + var(--sa-r)); }
#viewReset { left: calc(8px + var(--sa-l)); }
/* 来源选择面板（底部 sheet）的按钮行同样要躲开指示条 */
#srcSheet .srcBtns { padding-bottom: calc(16px + var(--sa-b)); }
/* 安卓 WebView / 部分国产浏览器在独立模式下 env() 返回 0，顶栏会直接钻进摄像头孔下面。
   给保底：顶部不少于 32px、底部不少于 16px；iOS 独立模式 env() = 59/34 时 max() 取真实值。 */
@media (display-mode: standalone) {
  :root { --sa-t: max(env(safe-area-inset-top, 0px), 32px);
          --sa-b: max(env(safe-area-inset-bottom, 0px), 16px); }
}

/* ===== 2026-11-08 UI 改版第 3 批：结构（顶部状态胶囊 + 底部 5 键工具条 + 更多抽屉）=====
   原来的 <header> 不再存在：画面不再被顶栏往下挤，stage 直接吃满整屏（手机上的黑边会少一大截）。
   所有按钮 id 保持不变，JS 的 getElementById 引用照旧。 */

/* --- 顶部状态胶囊：不吃触摸，纯显示 --- */
#paTop {
  position: fixed; z-index: 9000; display: inline-flex; align-items: center; gap: 8px;
  left: calc(10px + var(--sa-l)); top: calc(8px + var(--sa-t));
  max-width: calc(100vw - 20px - var(--sa-l) - var(--sa-r));
  padding: 6px 12px; border-radius: 14px;
  background: rgba(16,18,23,.93); border: 1px solid rgba(255,255,255,.07);
  /* 2026-11-08：去掉毛玻璃，见文件头说明 */
  font-size: 11.5px; color: #9AA4B0; line-height: 1.3;
  white-space: nowrap; overflow: hidden; pointer-events: none;
}
#paDot { width:6px; height:6px; border-radius:50%; background:var(--accent); flex:0 0 auto;
         box-shadow: 0 0 8px rgba(var(--accent-rgb),.8); }
#paTop #stat, #paTop #hud { overflow: hidden; text-overflow: ellipsis; }
#paTop #hud { color: #6E7681; }

/* --- 底部 5 键工具条 --- */
#paDock {
  position: fixed; z-index: 9001; left: 50%; transform: translateX(-50%);
  bottom: calc(10px + var(--sa-b));
  display: flex; align-items: center; gap: 2px; padding: 6px; border-radius: 26px;
  background: rgba(16,18,23,.93); border: 1px solid rgba(255,255,255,.09);
  
  box-shadow: 0 12px 38px rgba(0,0,0,.55), inset 0 1px 0 rgba(255,255,255,.07);
}
/* 2026-11-08：全屏按钮已下线，这里只剩工具条按钮本身的样式 */
#paDock button {
  position: static; left: auto; top: auto; transform: none; opacity: 1;
  width: auto; min-width: 52px; height: 46px; padding: 0 10px;
  /* 2026-11-27（工具条加了 4 个字的「播放来源」）：不写 nowrap 的话，固定定位的容器
     只有半屏可用宽度（left:50%），flex 会把按钮压到 min-width，中文就在词中间折行 ——
     实测「播放/来源」竖排成两行。工具条的按钮一律不许折行。 */
  white-space: nowrap; flex: 0 0 auto;
  display: flex; align-items: center; justify-content: center;
  border-radius: 20px; border: 1px solid transparent;
  background: transparent; color: #C6CCD4; font-size: 12.5px; line-height: 1;
  cursor: pointer; -webkit-tap-highlight-color: transparent;
  /* #fsBtn 原来是贴左边缘的独立把手，带着 backdrop-filter 和 box-shadow；
     不清掉的话它在工具条里会自作主张糊掉底下的画面，看起来像"按下的深色块" */
  backdrop-filter: none; -webkit-backdrop-filter: none; box-shadow: none;
}
#paDock button.on {
  background: rgba(var(--accent-rgb),.18); border-color: rgba(var(--accent-rgb),.45); color: #7FF0D8;
}
#paDock button:active { background: rgba(255,255,255,.08); transform: scale(.94); }

/* --- 工具条收起 / 拉出（用户反馈底部工具条挡画面）---
   把手在左边缘，点一下工具条滑出来，点画面任意处收回。
   这里可以放心加过渡：第 2 批踩的坑是「元素首屏就带着目标 class」，属于一次性渲染；
   这里走的是用户点击后的真实状态切换，transition 正常生效。 */
/* 注意：这里**不能**用 transition 做 opacity 过渡。
   实测：带 backdrop-filter 的元素（工具条就是）在 Chrome 上切 class 后
   opacity 会卡在起点不推进——class 明明加上了，元素却一直透明。
   改用一次性 @keyframes 动画（浏览器主动驱动，不受这个坑影响）。 */
/* 2026-11-08 最终决定：入场不用 CSS 动画。
   试过 transition 和 @keyframes 两种，实测在后台标签页 / 无头环境里动画时钟不推进，
   动画会卡在 from 帧，元素就一直透明——真机上万一撞到同样情况，工具条会直接看不见，
   这个代价太大。改成瞬时切换：可见性 100% 可靠；手感靠按钮的 :active 缩放补。 */
body.uiopen #paDock {
  opacity: 1; pointer-events: auto;
  transform: translateX(-50%) translateY(0);
}
body:not(.uiopen) #paDock {
  opacity: 0; pointer-events: none;
  transform: translateX(-50%) translateY(10px);
}
#paHandle {
  position: fixed; z-index: 9003;
  /* 2026-11-08：把手挪到左边缘。右侧原来挤着缩放浮层和设置/套餐/关于三个圆钮，
     把手放那儿就叠在一起了（用户横屏截图里的"最右边一堆东西"）。 */
  left: var(--sa-l); right: auto; top: 50%; transform: translateY(-50%);
  width: 26px; height: 66px; padding: 0;
  border-radius: 0 13px 13px 0;
  background: rgba(16,18,23,.88); border: 1px solid rgba(255,255,255,.10); border-left: 0;
  
  color: rgba(255,255,255,.6); font-size: 13px; line-height: 1;
  display: flex; align-items: center; justify-content: center;
  cursor: pointer; opacity: .8;
}
#paHandle:active { opacity: 1; background: rgba(30,36,46,.9); transform: translateY(-50%) scale(.95); }
body.uiopen #paHandle { opacity: 0; pointer-events: none; }
/* 2026-11-08 个性化：把手可以放右边（设置 → 常用 → 界面） */
body.ha-right #paHandle {
  left: auto; right: var(--sa-r);
  border-radius: 13px 0 0 13px;
  border-left: 1px solid rgba(255,255,255,.10); border-right: 0;
}

/* --- 更多抽屉 ---
   同样不用 transition / visibility：抽屉也带 backdrop-filter，opacity 过渡会卡住。
   用 @keyframes 做入场，命中判断交给 pointer-events。 */
#paSheet {
  position: fixed; z-index: 9002;
  opacity: 0; pointer-events: none;
  transform: translateY(18px) scale(.985);
  left: calc(9px + var(--sa-l)); right: calc(9px + var(--sa-r));
  bottom: calc(10px + var(--sa-b) + 62px);
  /* 2026-11-18（用户：手机上抽屉把画面全挡住了）：所有尺寸改成**跟视口比例**，不再写死 px。
     手机上（CSS 约 672x309）按钮明显小于平板（1600x1006），不再占满屏幕。 */
  padding: clamp(6px, 1.5vh, 13px) clamp(8px, 1.6vw, 12px);
  border-radius: clamp(14px, 2.2vh, 24px);
  background: rgba(14,16,21,.97); border: 1px solid rgba(255,255,255,.09);
  /* 2026-11-16 修：横屏/短视口下抽屉内容会超出屏幕（顶排按钮被挤出），
     这里给最大高度 + 滚动，并在短视口用紧凑排版，保证所有按钮都在屏内。 */
  max-height: calc(100dvh - 10px - var(--sa-b) - 62px - 12px);
  overflow-y: auto; overscroll-behavior: contain; -webkit-overflow-scrolling: touch;
  
  box-shadow: 0 -10px 48px rgba(0,0,0,.62), inset 0 1px 0 rgba(255,255,255,.06);
}
#paSheet.on {
  opacity: 1; pointer-events: auto;
  transform: translateY(0) scale(1);
}
/* 2026-11-18：抽屉自己的关闭键（用户要求"加一个较明显的关闭键"）。
   原来只能点外面或再点一次"更多"，手机上很难摸到。 */
.paClose {
  position: absolute; top: clamp(4px, 1vh, 8px); right: clamp(4px, 1vw, 8px);
  width: clamp(26px, 4.4vh, 34px); height: clamp(26px, 4.4vh, 34px);
  display: flex; align-items: center; justify-content: center;
  border-radius: 50%; border: 1px solid rgba(255,255,255,.14);
  background: rgba(255,255,255,.07); color: #C6CCD4;
  font-size: clamp(14px, 2.2vh, 17px); line-height: 1;
  cursor: pointer; z-index: 3;
}
.paClose:active { background: rgba(255,255,255,.16); transform: scale(.93); }
.paGrab { width: clamp(28px, 5vw, 36px); height: 4px; border-radius: 2px; background: rgba(255,255,255,.2); margin: 0 auto clamp(6px, 1.3vh, 10px); }
.paGrid { display: grid; grid-template-columns: repeat(3, 1fr); gap: clamp(4px, 1vh, 7px); }
.paGrid button {
  /* 高度跟视口高度成比例：手机横屏 309px → 约 33px；平板 1006px → 46px（上限） */
  height: clamp(30px, 7.2vh, 46px); border-radius: clamp(9px, 1.5vh, 14px); padding: 0 clamp(4px, 1vw, 6px);
  background: #1A1D25; border: 1px solid rgba(255,255,255,.07);
  color: #C6CCD4; font-size: clamp(11px, 1.65vh, 12.5px); cursor: pointer;
}
.paGrid button.on {
  background: rgba(var(--accent-rgb),.18); border-color: rgba(var(--accent-rgb),.45); color: #7FF0D8;
}
.paGrid button:active { background: #232833; }
/* 抽屉底部一行次级操作（目前只有「重新连接」） */
.paSheetFoot {
  display: flex; gap: clamp(4px, 1vh, 6px); margin-top: clamp(6px, 1.3vh, 9px); padding-top: clamp(6px, 1.3vh, 9px);
  border-top: 1px solid rgba(255,255,255,.07);
}
.paSheetFoot button {
  flex: 1; height: clamp(28px, 6.2vh, 40px); border-radius: clamp(9px, 1.4vh, 12px);
  background: transparent; border: 1px solid rgba(255,255,255,.09);
  color: #9AA1AB; font-size: clamp(11px, 1.6vh, 12.5px); cursor: pointer;
}
.paSheetFoot button:active { background: rgba(255,255,255,.06); }
/* 2026-11-08：抽屉格子 / 抽屉页签 / 设置页签按下去有点「回弹」，手感不生硬 */
.paGrid button, #paBtns > button, .paTabs button, .paSetX, .xbtn {
  transition: transform .09s ease, background .12s ease;
}
.paGrid button:active, #paBtns > button:active, .paTabs button:active { transform: scale(.95); }
/* 原来的三个圆形浮钮（设置/套餐/关于）现在住在抽屉里，改成和功能格一致的方块样式 */
#paBtns > button {
  width: auto; min-width: 0; height: clamp(30px, 7.2vh, 46px); border-radius: clamp(9px, 1.5vh, 14px);
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px;
  background: #1A1D25; border: 1px solid rgba(255,255,255,.07); color: #C6CCD4;
  box-shadow: none; backdrop-filter: none; -webkit-backdrop-filter: none;
}
#paBtns > button:active { background: #232833; }
#paBtns > button span { font-size: clamp(9px, 1.3vh, 10.5px); line-height: 1; color: #A8B0BA; }
/* 宽屏（平板横屏 / 桌面）：抽屉别拉满整屏，居中限宽。
   这里用 margin auto 居中，**不能**再用 transform: translateX(-50%)——
   那会和 #paSheet.on 的 transform 抢同一个属性，导致展开动画和位置算错。 */
@media (min-width: 600px) {
  /* 2026-11-18（用户：手机上抽屉按钮"大小很奇怪"）：根因是抽屉太宽 ——
     手机 672px 视口下 70vw=470px，3 列每列 152px，而按钮被 clamp 到 30px 高 → 5.1:1 极扁；
     平板是 169x46 = 3.68:1 所以看着正常。
     精确解算：54vw = 363px → 每列 (363-26-8)/3 = 109.7px → 109.7/30 = 3.66:1，与平板几乎完全一致。
     同时这也直接让抽屉不再"挡住大半个画面"（宽 54%、高约 50%）。 */
  #paSheet { left: 0; right: 0; margin: 0 auto; width: min(520px, 50vw); }
}

/* 2026-11-16：短视口（横屏手机 / 小窗）把抽屉压紧，避免按钮出屏。
   2026-11-18 修：这两段原来**被误嵌在上面的 min-width 查询里**（少了闭合括号），
   导致窄屏+短视口时完全不生效。现在各自独立。 */
@media (max-height: 460px) {
  #paSheet { padding: 7px 10px 10px; }
  .paGrab { margin-bottom: 7px; }
}

/* 2026-11-16：更矮的视口（如 2354x1080 横屏手机，CSS 高约 309px）再压一档 */
@media (max-height: 360px) {
  #paSheet { padding: 6px 8px 8px; border-radius: 18px; }
  .paGrab { margin-bottom: 5px; }
  .paGrid { gap: 4px; }
  .paSheetFoot { margin-top: 5px; padding-top: 5px; }
  .paSheetFoot button { height: 30px; font-size: 11.5px; }
}

/* --- 全屏模式已下线，下面这段原来控制 body.fs 的显隐，已删除 --- */

/* --- 覆盖旧规则：小屏原来把 #stat 和 #hud 藏了 / 钉到底部，现在它们住在顶部胶囊里 --- */
@media (max-width: 960px) {
  #stat { display: inline !important; }
  /* 2026-11-17（数值显示不全）：原来这里把 #hud 藏了，以为 #stat 会带着数值 ——
     但 #stat 只有模式名，分辨率/帧率/码率全在 #hud 里，结果手机上**一个数字都没有**。
     现在 #hud 一律显示；顶部胶囊改成可换行（最多两行），长数值不会被截断。 */
  #hud { display: inline !important; }
  #paTop { white-space: normal !important; flex-wrap: wrap !important; row-gap: 2px !important; }
  #paTop #stat, #paTop #hud { overflow: visible !important; text-overflow: clip !important; }
  #hud {
    position: static !important; left: auto !important; bottom: auto !important;
    max-width: none !important; background: none !important;
    border: 0 !important; border-radius: 0 !important;
    padding: 0 !important; font-size: 11.5px !important;
    white-space: nowrap !important; text-align: left !important;
  }
}
</style>
<style>
/* 选择显示来源：手机上原生 <select> 弹层会截断长列表，改成全屏底部面板 */
#srcSheet { position:fixed; inset:0; z-index:10002; background:rgba(0,0,0,.55); display:none; }
#srcSheet.show { display:flex; align-items:flex-end; }
#srcPanel { width:100%; max-height:84vh; background:#141519; border:1px solid #262932; border-bottom:0;
            border-radius:16px 16px 0 0; display:flex; flex-direction:column; box-shadow:0 -12px 30px rgba(0,0,0,.5); }
#srcPanel h3 { margin:0; padding:14px 16px 6px; font-size:15px; color:#e8eaee; font-weight:600; }
#srcList { overflow-y:auto; -webkit-overflow-scrolling:touch; padding:0 10px 8px; }
.srcHead { padding:12px 12px 4px; color:#7d838d; font-size:11.5px; font-weight:700; letter-spacing:.06em; }
.srcRow { display:flex; flex-direction:column; gap:2px; padding:11px 12px; margin:2px 0; border-radius:10px;
          color:#c9ccd1; font-size:13.5px; cursor:pointer; }
.srcRow:active { background:#22242b; }
.srcRow small { color:#6b7078; font-size:11.5px; }
.srcRow.cur { background:#1d2a3f; color:#cfe1ff; }
.srcRow.cur small { color:#8fa9c9; }
#srcSheet .srcBtns { display:flex; gap:10px; padding:10px 16px 16px; }
#srcSheet .srcBtns button { flex:1; border-radius:10px; padding:11px; font-size:13px; cursor:pointer; }
</style>
</head>
<body>
<!-- 2026-11-08 UI 改版第 3 批：结构改造。
     原来的 <header> 占了 60–130px 高度、把画面往下挤，而且 12 个按钮在手机上要折两行。
     现在拆成三层：顶部只留一条状态胶囊（不吃触摸）、底部 5 个常驻高频操作、其余全部进抽屉。
     所有按钮的 id 一个都没改，JS 里的 getElementById 引用全部照旧。 -->
<div id="paTop" aria-hidden="true">
  <span id="paDot"></span>
  <span id="stat">连接中…</span>
  <span id="hud"></span>
</div>

<div id="paDock">
  <button id="kbBtn" title="输入文字">键盘</button>
  <!-- 2026-11-09：声音从抽屉搬回常驻工具条。state.audio 默认 false（移动端有声音的视频
       不能自动播放），但按钮原来藏在抽屉里，用户根本想不到要先去点一下，体感就是"没声音"。 -->
  <button id="snd" title="传输电脑声音">声音</button>
  <button id="ctl" title="控制开关">控制</button>
  <!-- 2026-11-27（用户要求）：播放来源从抽屉搬上工具条 —— 它是"看哪块屏"的高频入口，
       藏在抽屉里每次都要两步。id 仍是 srcBtn，事件绑定与 syncSrcBtn 一个字没改。
       缩放则相反（低频，一年调一次），搬进抽屉。 -->
  <button id="srcBtn" title="播放来源：点这里切换屏幕/窗口">播放来源</button>
  <button id="moreBtn" title="更多功能">更多</button>
</div>
<!-- 右边缘把手：工具条收起后点它拉出来，平时只占 26px 宽，几乎不挡画面 -->
<button id="paHandle" title="显示工具条" aria-label="显示工具条">〈</button>

<div id="paSheet" role="dialog" aria-label="更多功能">
  <div class="paGrab"></div>
  <div class="paGrid">
    <!-- 2026-11-27（用户要求「抽屉合并」）：原来的「清晰 / 流畅」两格合成一个可切换的「画质」。
         两个老按钮留在 DOM 里当状态载体（:1703 读 btnCrisp 的 class、:6337 / :9690 直接
         btnCrisp.click()、:5599 / :9896 直接 btnSmooth.click()）—— 拆掉会连带 10 个调用点，
         所以这里只把它们隐藏，另加一个可见代理按钮（JS 见 qualityBtn 那段）。 -->
    <button id="qualityBtn" title="画质：当前清晰（HEVC 高清）；点一下切到流畅">画质：清晰</button>
    <button id="mCrisp" style="display:none">清晰</button>
    <button id="mSmooth" style="display:none">流畅</button>
    <button id="deskBtn" title="最小化所有窗口，露出桌面">桌面</button>
    <!-- 2026-11-27（用户要求「命令并进键盘，键盘为主、命令为辅」）：命令不再占抽屉一格，
         入口改成键盘栏里的一个小页签（见 #kbbar 顶部）。这里保留按钮本身但隐藏 ——
         JS 里 btnCmd.classList.toggle('on') 等语句直接引用它，摘掉会报错。 -->
    <button id="cmdBtn" style="display:none">命令</button>
    <!-- 2026-11-21：游戏适配 —— 相对鼠标（3D 视角）。开启后拖动=转动视角（走真光标的相对位移），
         点=左键、长按=右键、两指=滚轮；这条路径**不使用**页面自绘的虚拟光标。 -->
    <button id="gmBtn" title="游戏鼠标：拖动=转视角（真光标相对位移），点=左键，长按=右键">游戏鼠标</button>
    <button id="gmRightBtn" title="游戏鼠标的右键语义：按住=松开就结束（默认）；开关=点一下保持，适合边瞄准边开火">右键：按住</button>
    <!-- 2026-11-27（用户要求）：虚拟触控板 —— 像笔记本触摸板一样用"相对位移"控制电脑光标。
         面板内滑动=移光标（不再"手指挡着目标"）、轻点=左键、两指上下滑=滚轮、两指轻点=右键、
         长按后拖动=按住左键拖拽；浮窗可拖顶部横条自由移动、拖右下角改大小，白色半透明。 -->
    <button id="padBtn" title="虚拟触控板：面板内滑动=相对移动电脑光标，轻点=左键，两指滑动=滚轮，两指轻点=右键，长按后拖动=拖拽。浮窗可拖动/改大小">触控板</button>
    <!-- 2026-11-11：全屏常驻入口。真机实测：全屏**不会**提高刷新率（raf 仍 60），
         但能去掉浏览器工具栏、多出显示面积、锁横屏 —— 对远控观看本身就是体验提升。 -->
    <button id="fsBtn" title="全屏观看（隐藏浏览器工具栏，多一点画面面积）">全屏</button>
    <!-- 2026-11-27（用户要求）：缩放从工具条搬进抽屉（一年调一次的低频项）；
         工具条上那个位置换成高频的「播放来源」。id 仍是 zoomBtn，绑定不变。 -->
    <button id="zoomBtn" title="三指及以上手势的缩放方式">缩放</button>
    <!-- 2026-11-12：**只在 Android 壳（APK）里显示**：修改电脑地址。
         浏览器里没有 window.paAppBridge，这个按钮保持隐藏（下面有 JS 控制）。
         用户要求：不要 App 上的浮层按钮，入口要放进页面自己的「更多」里。 -->
    <button id="appAddrBtn" style="display:none" title="修改电脑地址">改地址</button>
    <!-- 2026-11-13 v2.0：小窗模式（App 专属入口；浏览器里若能开 documentPictureInPicture 也能用）。
         用户要求：入口放在页面自己的「更多」里，不要 App 浮层按钮。 -->
    <button id="appMiniBtn" style="display:none" title="小窗模式：缩成悬浮窗，边看边操作别的 App">小窗</button>
  </div>
  <select id="src" style="display:none"><option value="m-1">全部屏幕</option></select>
  <!-- 2026-11-09：断线时原来只能刷新页面；给一个明确入口 -->
  <div class="paSheetFoot">
    <button id="paReconnect" type="button" title="重新建立连接">重新连接</button>
    <button id="paSelfTest" type="button" title="连接自检：依次测 HTTP 通路 / WebSocket 握手 / 服务端编码器状态，并把结论显示出来（不上报、不改任何设置）">连接自检</button>
  </div>
</div>
<div id="srcSheet" role="dialog" aria-label="选择显示来源">
  <div id="srcPanel">
    <h3>选择显示来源</h3>
    <div id="srcList"></div>
    <div class="srcBtns">
      <button id="srcClose" style="background:#212530;color:#E8EAEE;border:1px solid rgba(255,255,255,.09)">关闭</button>
      <button id="srcReload" style="background:var(--accent);color:#06201C;border:0;font-weight:600">刷新列表</button>
    </div>
  </div>
</div>
<div id="zoomPop" role="dialog" aria-label="缩放方式">
  <div class="zpTitle">三指及以上缩放</div>
  <button class="zpOpt" data-m="system">系统缩放<small>Ctrl+滚轮，电脑里的软件自己放大</small></button>
  <button class="zpOpt" data-m="view">画面缩放<small>只放大手机画面，光标跟手心</small></button>
  <div class="zpNote">放大后用右侧的 ＋ / － 调大小、⟳ 还原；点 × 会收起那排按钮并同时切到「系统缩放」。<br>三指没反应时先看这一条：很多系统会占用三指手势（三指截屏 / 分屏），被占用时纯 App 抢不回来 —— 改用右侧按钮或本面板。</div>
</div>
<!-- tabindex="-1"：画面区作为「焦点回收站」，点完特殊键按钮把焦点收回到这里，
     否则焦点留在按钮上，物理键盘按空格/回车会再次触发那个按钮 -->
<div id="stage" tabindex="-1">
  <img id="img" alt="" draggable="false">
  <video id="vid" playsinline autoplay muted></video>
  <!-- 首帧前的占位：避免"黑屏很久像卡死"，画面一到就把这层藏起来 -->
  <div id="loadOv" style="position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;background:#000;color:#9aa0aa;font-size:13px;z-index:5;pointer-events:none">
    <div style="width:34px;height:34px;border:3px solid #232832;border-top-color:var(--accent);border-radius:50%;animation:paSpin .9s linear infinite"></div>
    <div style="letter-spacing:.08em">正在连接画面…</div>
  </div>
  <style>@keyframes paSpin{to{transform:rotate(360deg)}}</style>
  <!-- 2026-11-19（用户要求："根据画面大小实时改变按钮大小，像现在这块平板的比例就比较好"）：
       UI 缩放只用一个 CSS 变量 --uis 驱动，JS 按视口算出来（见 paApplyUiScale）。
       这样：小屏手机按钮跟着变小、大平板/桌面跟着变大，比例一致；改动集中在一处，不会散落。 -->
  <style>
    :root { --uis: 1; }
    #paDock { padding: calc(6px * var(--uis)); gap: calc(2px * var(--uis)); border-radius: calc(26px * var(--uis)); }
    #paDock button { min-width: calc(52px * var(--uis)); height: calc(46px * var(--uis));
                     font-size: calc(12.5px * var(--uis)); border-radius: calc(20px * var(--uis)); }
    #paTop { font-size: calc(11.5px * var(--uis)); padding: calc(6px * var(--uis)) calc(12px * var(--uis));
             gap: calc(8px * var(--uis)); border-radius: calc(14px * var(--uis)); }
    #paHandle { font-size: calc(12px * var(--uis)); padding: calc(5px * var(--uis)) calc(9px * var(--uis)); }
    #paSheet button, #paSheet .row, #srcSheet button { font-size: calc(13px * var(--uis)); }
    #zoomCtl button { font-size: calc(14px * var(--uis)); }
    #note { font-size: calc(13px * var(--uis)); }
  </style>
  <!-- 2026-11-27：虚拟触控板浮窗（白色半透明）。
       用户原话："让人看到舒服的白色透明" —— 所以不是纯白色块，是越看越软的毛玻璃：
       白底 58% + 背景模糊 + 一圈白色描边（高光）+ 一层很淡的点阵，暗画面上一眼就能看清边界，
       又不至于抢走画面的注意力。JS 只负责显隐和几何，外观全在这里，改样子不用碰逻辑。 -->
  <style>
    #paPad { position: fixed; left: 0; top: 0; z-index: 9990; display: none; box-sizing: border-box;
             border-radius: calc(20px * var(--uis)); overflow: hidden; color: #2a3441;
             /* 2026-11-27 真机外观第一版返工：原来只写 rgba(255,255,255,.58)，
                压在黑色画面上实测是"灰板子"（58% 白 + 黑 = 中灰），一点不白。
                2026-11-27 下午（用户真机截图："特意仿照苹果那种很好的透明"）第二版返工：
                苹果的玻璃**不是白漆，是"重模糊 + 轻白纱"** —— 关键三味：
                  ① blur 30px：背后的内容只剩色块和光，不再有可辨认的细节；
                  ② saturate(.95)（不是 >1！）：采过一轮 1.8，彩色壁纸会"透出来喊"，降饱和才像玻璃；
                  ③ 白纱只 55%→38%：再高就变死白（第一版 72% 的毛病），再低字就压不住。
                文字相应加实 + 一道白色描边光，靠这点保住可读性（见下面 X/S/Hint 三行）。 */
             --padA1: .55; --padA2: .45; --padA3: .38;
             background: linear-gradient(170deg, rgba(255,255,255,var(--padA1)) 0%, rgba(250,252,255,var(--padA2)) 58%, rgba(245,249,255,var(--padA3)) 100%);
             -webkit-backdrop-filter: blur(30px) saturate(.95) brightness(1.08);
             backdrop-filter: blur(30px) saturate(.95) brightness(1.08);
             border: 1px solid rgba(255,255,255,.92);
             box-shadow: 0 calc(10px * var(--uis)) calc(28px * var(--uis)) rgba(6,10,18,.34),
                         inset 0 1px 0 rgba(255,255,255,.78);
             font: 500 calc(12px * var(--uis))/1.3 system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
             touch-action: none; user-select: none; -webkit-user-select: none; -webkit-tap-highlight-color: transparent; }
    /* 玻璃反光：左上角一道很淡的斜向白光（和 iOS/macOS 的材质同一路子，一眼就像"一块玻璃"而不是"一块白板"） */
    #paPad::after { content: ''; position: absolute; inset: 0; pointer-events: none; z-index: 2;
                    background: linear-gradient(142deg, rgba(255,255,255,.34) 0%, rgba(255,255,255,.06) 38%, rgba(255,255,255,0) 62%); }
    /* 2026-11-27（真机实测：WebView 认 backdrop-filter 却采不到硬件解码的视频帧）→ **模糊自己画**。
       每 100ms 把面板覆盖的那块画面缩到 1/4 画进这张小 canvas（几万像素/次，开销极小），
       再交给 CSS blur（元素滤镜，兼容性远好于 backdrop-filter）糊开 —— 不依赖任何 backdrop 能力。 */
    /* ⚠ canvas 是**替换元素**：光写 inset:0 不会拉伸它（会按 canvas 的固有像素尺寸渲染，
       实测只有 108×69 贴在左上角）。必须显式给 width/height 100%。 */
    #paPadGlass { position: absolute; inset: 0; width: 100%; height: 100%;
                  z-index: 0; pointer-events: none; display: none;
                  filter: blur(11px) saturate(.88) brightness(1.1);
                  transform: scale(1.08); transform-origin: 50% 50%; }
    #paPad.glass-on { background: transparent;
                      -webkit-backdrop-filter: none; backdrop-filter: none; }
    #paPad.glass-on #paPadGlass { display: block; }
    /* 白纱必须压在图**上面**（元素自己的 background 在子节点下面，会被 canvas 盖住）→ 改成独立一层 */
    #paPad.glass-on::before { content: ''; position: absolute; inset: 0; z-index: 1; pointer-events: none;
      background: linear-gradient(170deg, rgba(255,255,255,var(--padA1)) 0%, rgba(250,252,255,var(--padA2)) 58%, rgba(245,249,255,var(--padA3)) 100%); }
    #paPad.on { display: block; }
    /* 2026-11-27 第二版兜底（用户真机截图暴露）：**没有毛玻璃就不许装白墙**。
       旧兜底写的是 rgba(255,255,255,.92) —— 那等于"完全不透明"，用户看到的是一块白板。
       现在：模糊不可用时走"雾面模式"（#paPad.noblur，由 JS 用 CSS.supports 实测后加），
       白纱由 JS 缩到 0.6 倍（约 33%），另外给每一个"有字的小块"自己背一层白 —— 可读性靠局部，不靠整面白墙。 */
    #paPad.noblur #paPadHint { background: rgba(255,255,255,.66); border-radius: 99px;
                               padding: calc(2px * var(--uis)) calc(9px * var(--uis));
                               left: calc(38px * var(--uis)); right: calc(38px * var(--uis)); }
    #paPad.noblur #paPadX, #paPad.noblur #paPadS { border-radius: 99px; background: rgba(255,255,255,.6);
                                                   width: calc(24px * var(--uis)); height: calc(24px * var(--uis));
                                                   top: calc(0px * var(--uis)); }
    #paPad.noblur #paPadX { right: calc(4px * var(--uis)); }
    #paPad.noblur #paPadS { right: calc(30px * var(--uis)); }
    /* 设置页字多且小，雾面模式下必须自己背一层更实的白（面积小，不影响"面板透"的整体观感） */
    #paPad.noblur #paPadSet { background: rgba(255,255,255,.82); border-radius: calc(16px * var(--uis));
                              border: 1px solid rgba(255,255,255,.85); }
    #paPad.noblur::after { background: linear-gradient(142deg, rgba(255,255,255,.18) 0%, rgba(255,255,255,0) 55%); }
    /* 雾面模式没有模糊做"衬底"，压在白窗口上时白描边会看丢 → 补一道很淡的深色内细线，任何背景上都认得出边界 */
    #paPad.noblur { box-shadow: 0 calc(10px * var(--uis)) calc(28px * var(--uis)) rgba(6,10,18,.30),
                                 inset 0 0 0 1px rgba(28,42,58,.18); }
    @supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
      /* 纯 CSS 兜底（万一 JS 那条没跑）：至少别退成实白 */
      #paPad { background: rgba(255,255,255,.33); }
    }
    /* 拖拽中只加"被按住"的观感（描边+内阴影），不再改底色 —— 否则会和用户设的透明度抢 */
    #paPad.pad-drag { border-color: rgba(255,255,255,1);
                       box-shadow: 0 calc(10px * var(--uis)) calc(28px * var(--uis)) rgba(6,10,18,.40),
                                   inset 0 1px 0 rgba(255,255,255,.9); }
    #paPadGrab { position: absolute; left: 0; right: 0; top: 0; height: calc(24px * var(--uis)); z-index: 3;
                 display: flex; align-items: center; justify-content: center; cursor: grab; touch-action: none; }
    #paPadGrab::after { content: ''; width: calc(40px * var(--uis)); height: calc(5px * var(--uis));
                        border-radius: 99px; background: rgba(58,70,86,.24); }
    /* 顶部两个小按钮：压在彩色画面上也要看得清 → 颜色更实 + 白色描边光 */
    #paPadX, #paPadS { position: absolute; top: 0; z-index: 3; width: calc(30px * var(--uis)); height: calc(24px * var(--uis));
                       padding: 0; border: 0; background: transparent; cursor: pointer;
                       color: rgba(26,38,52,.86); font-size: calc(14px * var(--uis)); line-height: 1;
                       text-shadow: 0 1px 0 rgba(255,255,255,.55);
                       -webkit-tap-highlight-color: transparent; }
    #paPadS { right: calc(28px * var(--uis)); font-size: calc(13px * var(--uis)); }
    #paPadX { right: calc(2px * var(--uis)); }
    #paPadX:active, #paPadS:active, #paPadS.on { color: rgba(12,20,30,.98); }
    /* 设置页：盖住触摸面（不是 #paPadBody 的子节点，所以调参数时不会顺手推光标） */
    #paPadSet { position: absolute; left: 0; right: 0; top: calc(24px * var(--uis)); bottom: 0; z-index: 3;
                display: none; padding: calc(8px * var(--uis)) calc(11px * var(--uis)); box-sizing: border-box; }
    #paPadSet.on { display: block; }
    .padRow { display: flex; align-items: center; gap: calc(7px * var(--uis));
              height: calc(34px * var(--uis)); }
    .padLbl { flex: 1 1 auto; font-size: calc(12.5px * var(--uis)); color: rgba(26,38,52,.84); }
    .padStep { width: calc(32px * var(--uis)); height: calc(27px * var(--uis)); padding: 0;
               border-radius: calc(9px * var(--uis)); border: 1px solid rgba(58,74,94,.18);
               background: rgba(255,255,255,.62); color: #243040; cursor: pointer;
               font-size: calc(15px * var(--uis)); line-height: 1;
               -webkit-tap-highlight-color: transparent; }
    .padStep:active { background: rgba(255,255,255,.95); }
    .padVal { min-width: calc(56px * var(--uis)); text-align: center; font-weight: 600;
              font-size: calc(12.5px * var(--uis)); color: #121b26; }
    .padSetNote { margin-top: calc(6px * var(--uis)); font-size: calc(10.5px * var(--uis));
                  line-height: 1.5; color: rgba(30,42,56,.62); }
    .padReset { margin-top: calc(7px * var(--uis)); width: 100%; height: calc(30px * var(--uis));
                border-radius: calc(10px * var(--uis)); border: 1px solid rgba(58,74,94,.16);
                background: rgba(255,255,255,.55); color: rgba(38,52,68,.86); cursor: pointer;
                font-size: calc(11.5px * var(--uis)); -webkit-tap-highlight-color: transparent; }
    .padReset:active { background: rgba(255,255,255,.95); }
    #paPadBody { position: absolute; left: 0; right: 0; top: calc(24px * var(--uis)); bottom: 0; z-index: 3;
                 touch-action: none; }
    /* 2026-11-27：**删掉原来的点阵**（用户真机截图："特意仿照苹果"）——
       苹果的材质是纯玻璃、没有纹理；点阵压在彩色壁纸上会显得像"网格贴纸"，也挡视线。 */
    #paPadHint { position: absolute; left: calc(36px * var(--uis)); right: calc(36px * var(--uis));
                 bottom: calc(7px * var(--uis)); text-align: center; white-space: nowrap; overflow: hidden;
                 color: rgba(28,40,54,.66); font-size: calc(10.5px * var(--uis)); letter-spacing: 0;
                 text-shadow: 0 1px 0 rgba(255,255,255,.5);
                 pointer-events: none; transition: opacity .45s; }
    #paPadRipple { position: absolute; left: 0; top: 0; width: 0; height: 0; border-radius: 50%;
                   border: 2px solid rgba(56,110,196,.50); transform: translate(-50%, -50%);
                   opacity: 0; pointer-events: none; }
    #paPadRipple.go { animation: paPadRip .34s ease-out; }
    @keyframes paPadRip { from { width: 6px; height: 6px; opacity: .8; } to { width: calc(72px * var(--uis)); height: calc(72px * var(--uis)); opacity: 0; } }
    /* 两个拉伸角：右下（改宽高）+ 左下（用户要求补的，改宽高时右边固定、向左长） */
    #paPadCorner, #paPadCornerL { position: absolute; bottom: 0; z-index: 3; width: calc(32px * var(--uis)); height: calc(32px * var(--uis));
                                  touch-action: none; }
    #paPadCorner { right: 0; cursor: nwse-resize; }
    #paPadCornerL { left: 0; cursor: nesw-resize; }
    #paPadCorner::after, #paPadCornerL::after { content: ''; position: absolute; bottom: calc(7px * var(--uis));
                                                width: calc(11px * var(--uis)); height: calc(11px * var(--uis));
                                                border-bottom: 2px solid rgba(46,60,78,.38); }
    #paPadCorner::after { right: calc(7px * var(--uis)); border-right: 2px solid rgba(46,60,78,.38);
                          border-bottom-right-radius: calc(6px * var(--uis)); }
    #paPadCornerL::after { left: calc(7px * var(--uis)); border-left: 2px solid rgba(46,60,78,.38);
                           border-bottom-left-radius: calc(6px * var(--uis)); }
  </style>
  <div id="blk"></div>
  <div id="overlay"></div>
  <button id="viewReset" title="恢复画面原始大小">恢复原大小</button>
  <div class="cursorDot" id="dot"></div>
  <div id="mcur" style="position:fixed;left:0;top:0;width:16px;height:22px;pointer-events:none;z-index:9999;display:none;background:no-repeat url('data:image/svg+xml;utf8,<svg xmlns=%22http://www.w3.org/2000/svg%22 width=%2216%22 height=%2222%22 viewBox=%220 0 16 22%22><path d=%22M1 1 L1 17 L5 13 L8 21 L11 20 L8 12 L14 12 Z%22 fill=%22%23fff%22 stroke=%22%23000%22 stroke-width=%221%22/></svg>');transform:translate(-1px,-1px)"></div>
  <div id="note"></div>
  <div id="kbbar">
    <!-- 2026-11-27（用户要求）：命令并进键盘栏 —— 键盘是主、命令是次。
         这两个小页签只做「转发点击」给原来的 #kbBtn / #cmdBtn，显示/隐藏的状态机一个字没改；
         命令面板本身还是原来那块 #cmdbar，一次只显示一个。 -->
    <div class="paBarTabs">
      <button type="button" data-pa-tab="kb" class="on">键盘</button>
      <button type="button" data-pa-tab="cmd">命令</button>
    </div>
    <textarea id="kbtext" rows="1" placeholder="在这里打字，发到电脑…" autocapitalize="off" autocomplete="off" spellcheck="false"></textarea>
    <button id="kbsend">发送</button>
<!-- 2026-11-18：键盘栏的明显关闭键（用户要求：只有键盘要 ✕，抽屉和缩放不要） -->
<button id="kbClose" aria-label="关闭键盘" title="关闭键盘">✕</button>
    <!-- 特殊键按钮：接物理键盘之前也能敲退格/删除/方向键。
         按下发 key down、抬起发 key up；data-vk 是 Windows 虚拟键码 -->
    <div id="keysrow">
      <button class="kbtn" data-vk="8">退格</button>
      <button class="kbtn" data-vk="46">删除</button>
      <button class="kbtn" data-vk="13">回车</button>
      <button class="kbtn" data-vk="27">Esc</button>
      <button class="kbtn" data-vk="9">Tab</button>
      <button class="kbtn" data-vk="37" title="左方向键">←</button>
      <button class="kbtn" data-vk="38" title="上方向键">↑</button>
      <button class="kbtn" data-vk="40" title="下方向键">↓</button>
      <button class="kbtn" data-vk="39" title="右方向键">→</button>
      <!-- 2026-11-27（用户：「修」）：格子从"独占一整行"改成 5 列 grid 的第 10 格，
           文字「撤销(Ctrl+Z)」在 1/5 宽的格子里放不下 → 按钮只写「撤销」，含义放进 title，
           下面 #keynote 那段本来就是完整解释（它是承诺的边界，不能删）。 -->
      <button class="kbtn kundo" id="kbundo" title="撤销 = 给电脑发一次 Ctrl+Z（由电脑上的软件执行）">撤销</button>
    </div>
    <!-- 这一行必须写清楚：说成「撤回」就是假承诺。发出去的字是模拟键盘敲进电脑前台窗口的，
         系统层面收不回来；Ctrl+Z 只是让电脑上的软件自己撤销，能不能撤由那个软件决定 -->
    <div id="keynote">撤销 = 给电脑发一次 Ctrl+Z，由电脑上的软件自己执行，只对支持撤销的窗口有效（记事本/Word/浏览器）；已经敲进去的文字系统层面收不回来。</div>
  </div>
  <div id="cmdbar">
    <!-- 2026-11-27：和键盘栏同一套页签（键盘是主、命令是次），返回键盘点左边那个 -->
    <div class="paBarTabs">
      <button type="button" data-pa-tab="kb">键盘</button>
      <button type="button" data-pa-tab="cmd" class="on">命令</button>
    </div>
    <textarea id="cmdtext" rows="2" placeholder="PowerShell 命令，在这台电脑上执行…（Ctrl+Enter 运行）" autocapitalize="off" autocomplete="off" spellcheck="false"></textarea>
    <div id="cmdrow">
      <button id="cmdrun">执行</button>
      <button id="cmdclr">清空</button>
      <span id="cmdhint">结果只回显最后 20000 字符</span>
      <button id="cmdClose" aria-label="关闭命令栏" title="关闭命令栏">✕</button>
    </div>
    <pre id="cmdout"></pre>
  </div>
</div>
<div id="hint"></div>
<script>
const KEY = "__KEY__";
  // 2026-11-07：页面版本。Service Worker 会把页面外壳缓存起来，切网/断网时会回落到缓存，
  // 结果是"修复前的旧页面又跑起来了"。这个标记会显示在「关于」面板里，一眼就能判断是不是旧缓存。
  const PA_PAGE_VER = '2026-11-29.01';
  const SID = Math.random().toString(36).slice(2, 10);   // 本页会话 id：服务端按它统计丢帧，互不干扰
const stage = document.getElementById('stage');
let img = document.getElementById('img');
const vid = document.getElementById('vid');
// 2026-11-13：首开时不要立刻把 <video> 亮出来。以前视频轨一到就 vid.classList.add('show')，
// 但 WebCodecs 画布随后接管、<video> 拿不到解码权，Chrome 会在空视频上画一个巨大的
// “播放”占位（用户截图就是它），要杀进程重开才恢复。现在统一由这个函数判断：
//   · WebCodecs 画布已接管 → 永远不亮 <video>；
//   · <video> 真解出画面（videoWidth>0）→ 才显示；
//   · 还没画面 → 保持隐藏，让首帧 loading 占位/黑底显示，绝不出现播放按钮。
function showVideoWhenReady(tag) {
  try {
    const wc = window.__wc264;
    if (wc && wc.on) { vid.classList.remove('show'); return; }
    if (vid && vid.videoWidth > 0 && vid.srcObject) {
      vid.classList.add('show');
      vid.style.opacity = '1';
      try { const img = document.getElementById('img'); if (img) img.classList.remove('show'); } catch (e) { }
      return;
    }
  } catch (e) { }
  try {
    if (vid && vid.srcObject) setTimeout(function () { showVideoWhenReady(tag); }, 150);
  } catch (e) { }
}
function hideVideoPlaceholder() {
  try {
    // 保持 display:block 让浏览器继续解码 MediaStream（display:none 会让部分机型不再解），
    // 只用 opacity 藏起来：既不会露出空 <video> 的巨大播放占位，也不影响后续出帧。
    vid.classList.add('show');
    vid.style.opacity = '0';
  } catch (e) { }
}

// ===== 2026-11-08 个性化：强调色 / 工具条把手位置 =====
// 存 localStorage，页面一加载就应用（写 inline style，优先级高于 :root 里的默认值）。
// 强调色的半透明层（激活态、状态点光晕）全部走 var(--accent-rgb)，所以只改两个变量就整体跟着变。
function paHexToRgb(h) {
  const s = String(h || '').replace('#', '');
  if (!/^[0-9a-fA-F]{6}$/.test(s)) return '53,214,196';
  return parseInt(s.slice(0, 2), 16) + ',' + parseInt(s.slice(2, 4), 16) + ',' + parseInt(s.slice(4, 6), 16);
}
function applyAccent(c) {
  if (!/^#[0-9a-fA-F]{6}$/.test(String(c || ''))) return;
  try {
    document.documentElement.style.setProperty('--accent', c);
    document.documentElement.style.setProperty('--accent-rgb', paHexToRgb(c));
  } catch (e) { }
}
function applyHandleSide(side) {
  try { document.body.classList.toggle('ha-right', side === 'right'); } catch (e) { }
}
(function paApplyPrefs() {
  try {
    const a = localStorage.getItem('pa.accent');
    if (a) applyAccent(a);
    const s = localStorage.getItem('pa.handleSide');
    if (s === 'right') applyHandleSide('right');
  } catch (e) { }
})();
// 本次会话的开始时间：设置面板里显示「本次已连接多久」（比"最近连接"更实用，我们没有设备列表首页）
window.__paStart = Date.now();

// 2026-11-08：全屏功能已删除（用户判断"没什么意义了"）。
// 理由：第 3 批之后画面本来就铺满整屏（顶栏已去掉），工具条又能收进左边缘，
// 再套一层 fullscreen 只会在手机上触发浏览器 UI 变化、且退出路径不明显。
// 原来这里有 fsBtn / setFsOn / fullscreenchange 一整段，连同 body.fs 的样式一起清掉了。

// ---- 游戏模式：一键深链到 Moonlight（硬核玩家用 Sunshine+Moonlight）----
// ---- 游戏模式：深链到 Moonlight（入口在 设置 → 高性能模式，不占主界面）----
// Android 用 intent 打开 Moonlight 包；其它平台先试 moonlight://（没装就什么都不会发生）。
function moonDeepLink() {
  const ua = navigator.userAgent || '';
  if (/Android/i.test(ua)) return 'intent://#Intent;package=com.limelight;end';
  return 'moonlight://';
}

// ---- 画面缩放（只放大手机上的显示，不动电脑）--------------------------------
// 系统缩放 = 三指及以上发 Ctrl+滚轮，由电脑里的软件自己缩放；
// 画面缩放 = 只对 #img/#vid 做 CSS transform，电脑端完全不知道。
// 两种模式用设置里的按钮切换，偏好存 localStorage（默认系统缩放，保持老手感）。
const viewReset = document.getElementById('viewReset');
const ZOOM_MODE_KEY = 'zoomMode';
// 2026-11-19（用户反馈："多指缩放没生效 / 中心没改"）：
// 默认改成**画面缩放**（view）——三指直接放大缩小这一块画面，看得见摸得着；
// 「系统缩放」仍然保留（缩放弹窗里可选），那是把 Ctrl+滚轮发给电脑、缩放**远端应用**用的。
let zoomMode = 'view';
// 2026-11-19（真机/浏览器双重复现）：只把 localStorage 里的 'view' 读回来是不够的 ——
// 旧版本默认是 'system'，很多人（包括我自己测试用的桌面 Chrome）早就把 'system' 存进去了，
// 于是升级后三指还是只给电脑发 Ctrl+滚轮，**本机画面一动不动**（用户看到的"多指缩放没生效"）。
// 现在做一次性迁移：把历史的 'system' 改成 'view'（用户想要系统缩放，可在缩放弹窗里重新选）。
try {
  if (localStorage.getItem('zoomModeMigratedV2') !== '1') {
    localStorage.setItem(ZOOM_MODE_KEY, 'view');
    localStorage.setItem('zoomModeMigratedV2', '1');
  }
  if (localStorage.getItem(ZOOM_MODE_KEY) === 'system') zoomMode = 'system';
} catch (e) {}
const view = { scale: 1, tx: 0, ty: 0 };
let viewPan = null;
// 2026-11-21：放大态单指平移的 **touch 通道兜底**。
// 手机端常见 pointerdown 建了 viewPan、但 pointermove 被浏览器吞掉（pointercancel / 系统手势接管），
// 单指拖动就完全不动。touch 通道一定存在，这里用同一套钳制逻辑接管平移。
let touchPan = null;
const activePtr = new Map();
let scrollAnchor = null;
let wheelAccP = 0;
function applyView() {
  const on = view.scale > 1.0001;
  const tf = on ? 'translate(' + view.tx + 'px,' + view.ty + 'px) scale(' + view.scale + ')' : '';
  try {
    img.style.transformOrigin = '0 0';
    img.style.transform = tf;
    vid.style.transformOrigin = '0 0';
    vid.style.transform = tf;
    const cvEl = document.getElementById('wccv');
    if (cvEl) { cvEl.style.transformOrigin = '0 0'; cvEl.style.transform = tf; }
    // 2026-11-10：WebCodecs 自研接收端的 canvas 也要跟着缩放，
    // 否则双指放大后画面不动、坐标映射（toScreen/toPage 会按 view.scale 反算）却按放大算了，点哪都偏。
    const cvEl2 = document.getElementById('wc264c');
    if (cvEl2) { cvEl2.style.transformOrigin = '0 0'; cvEl2.style.transform = tf; }
  } catch (e) {}
  if (viewReset) viewReset.style.display = 'none';   // 改用右侧 +/−/⟳ 按钮，左侧恢复按钮不再显示
}
function resetView() {
  view.scale = 1; view.tx = 0; view.ty = 0;
  applyView();
}
// 以"手指中心"为锚点缩放 + 平移（**手势与 ＋/− 按钮共用这一套**，保证两个控制源永远一致）
// 2026-11-19（用户反馈"中心没改"）：旧实现是每一帧拿当前手心当不动点重算，
// 结果中心会漂（手指在动、画面也在动，两次误差叠加）。现在改成"起始锚点跟着手心走"：
//   记下手势开始时的 scale/tx/ty、起始手心位置、起始张开度；
//   之后每帧：s = startScale * (当前张开度 / 起始张开度)，再把"起始手心下那个内容点"钉到当前手心上。
// 这样既缩放、又跟随手心平移，数学上只有一次累积误差。
function viewApplyGesture(g) {
  const r = stage.getBoundingClientRect();
  // 2026-11-21（放大后触屏偏移）：transform 是加在**画面元素**上的（origin 0 0），
  // 所以 tx/ty 的原点必须是画面内容框 contentBox() 的左上角，不是 stage ——
  // contain 有黑边 / cover 被裁时，两者差的正是那条黑边，锚点就跟着偏。
  const cb = contentBox();
  const k = Math.max(1, Math.min(5, g.startScale * (g.dist / Math.max(1, g.startDist))));
  if (k <= 1.0001) { view.scale = 1; view.tx = 0; view.ty = 0; applyView(); return; }
  const ax = g.startC.x - cb.left, ay = g.startC.y - cb.top;
  const cx = g.curC.x - cb.left, cy = g.curC.y - cb.top;
  // 起始手心下对应的内容坐标（内容坐标系 = 未变换的 stage 坐标）
  const px = (ax - g.startTx) / g.startScale;
  const py = (ay - g.startTy) / g.startScale;
  view.scale = k;
  view.tx = cx - px * k;
  view.ty = cy - py * k;
  view.tx = Math.min(0, Math.max(cb.width * (1 - k), view.tx));
  view.ty = Math.min(0, Math.max(cb.height * (1 - k), view.ty));
  applyView();
}
// 以 (cx,cy) 为不动点缩放画面（按钮用；走同一套数学，锚点=点击位置/画面中心）
function zoomViewAt(cx, cy, factor) {
  const g = {
    startScale: view.scale, startTx: view.tx, startTy: view.ty,
    startDist: 1, dist: Math.max(0.2, factor),
    startC: { x: cx, y: cy }, curC: { x: cx, y: cy }
  };
  viewApplyGesture(g);
}
// 2026-11-09：画面缩放模式下常驻的缩放浮条（＋ － ⟳ ×）。
// 实测第一版太糟：bottom:130px 正好压在底部工具条上、38px 按钮又大又不透明、× 和别的按钮一样大。
// 现在：抬到工具条上方更远处、按钮 28px、整体半透明（opacity .5）、× 单独 22px。
function updateZoomCtl() {
  let el = document.getElementById('zoomCtl');
  if (!el) {
    el = document.createElement('div');
    el.id = 'zoomCtl';
    el.style.cssText = 'position:fixed;right:6px;bottom:clamp(96px,210px,calc(100dvh - 150px));z-index:9997;display:none;flex-direction:column;gap:3px;background:rgba(20,22,26,.22);border:1px solid rgba(255,255,255,.08);border-radius:18px;padding:3px;opacity:.5;transition:opacity .15s';
    el.addEventListener('pointerdown', function () { el.style.opacity = '.95'; });
    el.addEventListener('pointerleave', function () { el.style.opacity = '.5'; });
    // × ：关掉浮条并自动切回「系统缩放」
    const items = [['＋', 1.25], ['－', 0.8], ['⟳', 0], ['×', -1]];
    items.forEach(function (it) {
      const b = document.createElement('button');
      b.textContent = it[0];
      // × 额外小一号（用户要求）
      if (it[0] === '×') {
        b.style.cssText = 'width:22px;height:22px;border-radius:11px;background:transparent;color:rgba(230,232,235,.72);border:0;font-size:12px;line-height:1;align-self:center';
      } else {
        b.style.cssText = 'width:28px;height:28px;border-radius:14px;background:transparent;color:rgba(230,232,235,.92);border:0;font-size:15px;line-height:1';
      }
      b.addEventListener('click', function (e) {
        e.stopPropagation();
        // × ：关掉浮条并自动切回系统缩放（同时会复位画面）
        if (it[1] === -1) {
          setZoomMode('system');
          // 2026-11-21（用户反馈"三指突然不管用了"）：这一步原来是**完全静默**的 ——
          // 用户以为只是"把浮条关掉"，实际上同时切成了「系统缩放」：
          //   · 三指不再放大手机画面，改成给电脑发 Ctrl+滚轮（画面一动不动，看起来像坏了）；
          //   · 浮条自己也消失，想改回来不知道去哪点。
          // 这里补一个 2 秒的小提示，把后果和回来的路都说清楚（纯文字，不改任何行为）。
          try { setNote('已收起缩放按钮，并切到「系统缩放」（三指＝Ctrl+滚轮给电脑）；点「缩放」可切回画面缩放', 2000); } catch (e2) { }
          return;
        }
        if (it[1] === 0) { resetView(); return; }
        const r = stage.getBoundingClientRect();
        zoomViewAt(r.left + r.width / 2, r.top + r.height / 2, it[1]);
      });
      el.appendChild(b);
    });
    document.body.appendChild(el);
  }
  // 2026-11-09：画面缩放模式常驻显示；系统缩放模式隐藏（点 × 会切回系统缩放，浮条随之消失）
  el.style.display = (zoomMode === 'view') ? 'flex' : 'none';
}
// 2026-11-19：删掉「桌面强制 system」这一句（原本 2026-11-07 为"电脑浏览器不需要双指放大画面"加的）。
// 但它会把鼠标设备的默认值**硬写**成 system：同一台机器在平板/桌面间切换时，三指缩放又变成
// 「只发 Ctrl+滚轮、本机画面不动」——用户看到的就是"多指缩放没生效"。
// 想用系统缩放的人在缩放弹窗里手选即可（选择会被 localStorage 记住）。
function setZoomMode(m) {
  zoomMode = (m === 'view') ? 'view' : 'system';
  try { localStorage.setItem(ZOOM_MODE_KEY, zoomMode); } catch (e) {}
  // 2026-11-09：切回系统缩放时自动复位画面（原来什么都不做，用户会以为已复位）
  if (zoomMode === 'system') { resetView(); }
  updateZoomCtl();
}
if (viewReset) viewReset.addEventListener('click', (e) => { e.stopPropagation(); resetView(); });

// ---- 顶部「缩放」折叠窗 -----------------------------------------------------
const zoomBtn = document.getElementById('zoomBtn');
updateZoomCtl();
const zoomPop = document.getElementById('zoomPop');
const headerEl = document.querySelector('header');
function paintZoomPop() {
  if (!zoomPop) return;
  try { const vb = zoomPop.querySelector('.zpOpt[data-m="view"]'); if (vb && IS_DESKTOP) vb.style.display = 'none'; } catch (e) { }
  [...zoomPop.querySelectorAll('.zpOpt')].forEach((b) => {
    b.classList.toggle('on', b.dataset.m === zoomMode);
  });
}
function setZoomPop(open) {
  if (!zoomPop || !zoomBtn) return;
  if (open && headerEl) {
    const r = headerEl.getBoundingClientRect();
    // 手机：按钮在底部抽屉里，弹层若贴着按钮会掉到屏幕外 → 固定显示在屏幕中上部
    const inSheet = !!(zoomBtn.closest && zoomBtn.closest('#mobSheet'));
    zoomPop.style.top = (inSheet ? Math.max(70, Math.round(window.innerHeight * 0.28)) : (r.bottom + 6)) + 'px';
  }
  zoomPop.classList.toggle('on', open);
  zoomBtn.classList.toggle('on', open);
  if (open) paintZoomPop();
}
if (zoomBtn) {
  zoomBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    // 2026-11-27：缩放搬进「更多」抽屉后，点它要先把抽屉收起来 ——
    // 否则弹层（z-index 10001）压在抽屉上，两层浮层打架，关掉一个还剩一个。
    try { if (window.paCloseSheet) window.paCloseSheet(); } catch (e0) { }
    setZoomPop(!zoomPop.classList.contains('on'));
  });
}
if (zoomPop) {
  zoomPop.addEventListener('click', (e) => e.stopPropagation());
  [...zoomPop.querySelectorAll('.zpOpt')].forEach((b) => {
    b.addEventListener('click', () => {
      setZoomMode(b.dataset.m);
      paintZoomPop();
      setZoomPop(false);
      setNote(zoomMode === 'view' ? '已切换：画面缩放（只放大手机画面）' : '已切换：系统缩放（Ctrl+滚轮）', 2200);
    });
  });
}
document.addEventListener('click', () => { if (zoomPop && zoomPop.classList.contains('on')) setZoomPop(false); });
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && zoomPop && zoomPop.classList.contains('on')) setZoomPop(false);
});
addEventListener('resize', () => setZoomPop(false));
// 2026-11-18（用户：只有键盘要 ✕，抽屉和缩放点屏幕关闭即可）：只保留键盘栏的关闭键。
try {
  var _kc = document.getElementById('kbClose');
  if (_kc) _kc.addEventListener('click', function (e) {
    e.preventDefault(); e.stopPropagation();
    try {
      var _kb = document.getElementById('kbbar');
      if (_kb) _kb.classList.remove('on');
      var _kbtn = document.getElementById('kbBtn');
      if (_kbtn) _kbtn.classList.remove('on');
    } catch (e2) { }
  });
} catch (e) { }
// 流畅模式的真实帧率只能在客户端数：视频元素每解出一帧就回调一次
let vfcCount = 0, vfcLast = 0, vfcAt = 0, vfcFps = 0;
if (vid.requestVideoFrameCallback) {
  const tick = () => { vfcCount++; vid.requestVideoFrameCallback(tick); };
  vid.requestVideoFrameCallback(tick);
}
function videoFrameCount() {
  if (vid.requestVideoFrameCallback) return vfcCount;
  try { const q = vid.getVideoPlaybackQuality ? vid.getVideoPlaybackQuality() : null; return q ? q.totalVideoFrames : 0; } catch (e) { return 0; }
}
const overlay = document.getElementById('overlay');
const dot = document.getElementById('dot');
const note = document.getElementById('note');
const stat = document.getElementById('stat');
const hud = document.getElementById('hud');
const blk = document.getElementById('blk');
let lastBlk = -1, blkAt = 0;
const hint = document.getElementById('hint');
const btnCrisp = document.getElementById('mCrisp');
const btnSmooth = document.getElementById('mSmooth');

const srcSel = document.getElementById('src');
const srcBtn = document.getElementById('srcBtn');
const srcSheet = document.getElementById('srcSheet');
const srcList = document.getElementById('srcList');
// 选择显示来源：把原生下拉（手机上会截断长列表）换成分组、可滚动的底部面板
function openSrcSheet() {
  try { loadSources(false); } catch (e) { }
  const rows = [];
  const add = (value, label, sub, cur) => {
    rows.push('<div class="srcRow' + (cur ? ' cur' : '') + '" data-v="' + value + '">'
      + '<span>' + escHtml(label) + (cur ? ' ✓' : '') + '</span>'
      + (sub ? '<small>' + escHtml(sub) + '</small>' : '')
      + '</div>');
  };
  const cur = state.window ? 'w' + state.window : 'm' + (state.monitor >= 0 ? state.monitor : -1);
  add('m-1', '全部屏幕', '主屏', cur === 'm-1');
  for (const m of (state.monitors || [])) {
    add('m' + m.i, '显示器 ' + (m.i + 1) + '（' + m.w + '×' + m.h + '）', m.i === 0 ? '主屏' : '副屏', cur === 'm' + m.i);
  }
  if ((state.windows || []).length) {
    rows.push('<div class="srcHead">窗口（' + state.windows.length + '）</div>');
    for (const w of state.windows) {
      const cx = w.x + w.w / 2, cy = w.y + w.h / 2;
      let mon = '';
      for (const m of (state.monitors || [])) {
        if (cx >= m.x && cx < m.x + m.w && cy >= m.y && cy < m.y + m.h) { mon = '显示器 ' + (m.i + 1); break; }
      }
      add('w' + w.hwnd, String(w.title == null ? '' : w.title), mon + ' · ' + w.w + '×' + w.h, cur === 'w' + w.hwnd);
    }
  } else {
    rows.push('<div class="srcHead">窗口（0）</div>');
    rows.push('<div class="srcRow" data-v="">没有可选的窗口（打开一个软件再刷新）</div>');
  }
  srcList.innerHTML = rows.join('');
  srcSheet.classList.add('show');
  srcList.querySelectorAll('.srcRow[data-v]').forEach((el) => {
    el.addEventListener('click', () => {
      const v = el.getAttribute('data-v');
      if (!v) return;
      if ([...srcSel.options].some((o) => o.value === v)) {
        srcSel.value = v;
        srcSel.dispatchEvent(new Event('change'));
      }
      srcSheet.classList.remove('show');
    });
  });
}
if (srcBtn) srcBtn.addEventListener('click', openSrcSheet);
if (srcSheet) {
  srcSheet.addEventListener('click', (e) => { if (e.target === srcSheet) srcSheet.classList.remove('show'); });
  const sc = document.getElementById('srcClose');
  if (sc) sc.addEventListener('click', () => srcSheet.classList.remove('show'));
  const sr = document.getElementById('srcReload');
  if (sr) sr.addEventListener('click', async () => {
    sr.textContent = '刷新中…';
    try { await loadSources(true); } catch (e) { }
    sr.textContent = '刷新列表';
    openSrcSheet();
  });
}
const btnSnd = document.getElementById('snd');
const btnCtl = document.getElementById('ctl');
const btnDesk = document.getElementById('deskBtn');
const btnKb = document.getElementById('kbBtn');
// 2026-11-07：电脑浏览器适配——有精确指针且没有触摸设备 = 桌面
const IS_DESKTOP = (function () {
  try {
    // 2026-11-23【线上事故修复】：加 UA 兜底。
    // 老判定只看 (pointer: fine) 且非 (pointer: coarse) —— **带触摸屏的 Windows 笔记本**
    // 可能两条都命中（主指针被报成 coarse），于是被当成手机；电脑上的"游戏鼠标(pointer lock)"
    // 就不会被禁用，结果是：锁一开光标消失、又点不到任何按钮，而电脑没有触屏可以替代。
    const ua = navigator.userAgent || '';
    if (/Android|iPhone|iPad|iPod|Mobile|HarmonyOS|MicroMessenger/i.test(ua) && !/Windows NT/i.test(ua)) return false;
    if (/Windows NT|Macintosh|X11|CrOS|Linux x86_64/i.test(ua)) return true;
    // 主指针是精确指针（鼠标/触控板）且不是触摸主指针 = 电脑浏览器。
    // 注意不能用 any-pointer: coarse —— 带触屏的电脑会同时命中，会被误判成手机。
    return window.matchMedia('(pointer: fine)').matches
      && !window.matchMedia('(pointer: coarse)').matches;
  } catch (e) { return false; }
})();
// 2026-11-23【线上事故修复】：标记"电脑浏览器"。CSS 用它排除「隐藏本地光标」的规则 ——
// PC 上隐藏系统光标、靠 overlay 重画远程光标位图，一旦滞后就是"光标看不见/点不准"。
if (IS_DESKTOP) {
  try { document.body.classList.add('pa-desktop'); document.documentElement.classList.add('pa-desktop'); } catch (e) { }
}
function hintText() {
  return IS_DESKTOP
    ? '鼠标：点=左键 · 拖动=拖拽 · 双击=双击 · 右键=右键 · 滚轮=滚动 · Ctrl+滚轮=缩放'
    : '点哪指哪：黄点跟着手指走 · 单击=左键 · 拖动=拖拽 · 双击=双击 · 长按=右键 · 双指滑=滚轮（光标固定） · 三指及以上捏合=缩放';
}
// 2026-11-28（用户：「还原出来」）：电脑浏览器**也显示「键盘」**。
// 原来这里在 IS_DESKTOP 时把键盘按钮藏了（理由：电脑有物理键盘），
// 但命令面板这一版住在键盘栏里，藏掉键盘 = 电脑上连命令也点不到；
// 用户明确要求网页版该有的都要有，所以恢复显示。
// 注意：电脑上点键盘栏 → 文字是发到这台电脑的（等于自己给自己敲），这是预期行为。
try { const h = document.getElementById('hint'); if (h) h.textContent = hintText(); } catch (e) { }
const kbbar = document.getElementById('kbbar');
const kbtext = document.getElementById('kbtext');
const kbsend = document.getElementById('kbsend');
const btnCmd = document.getElementById('cmdBtn');
const cmdbar = document.getElementById('cmdbar');
const cmdtext = document.getElementById('cmdtext');
const cmdrun = document.getElementById('cmdrun');
const cmdclr = document.getElementById('cmdclr');
const cmdout = document.getElementById('cmdout');

const state = {
  mode: 'mjpeg', monitor: -1, window: 0, lowBw: false,
  control: localStorage.getItem('ctl') !== '0',   // 默认开启：点屏幕就该有反应
  audio: false, rect: null, monitors: [], windows: []
};
let stopped = document.hidden, lowTimer = null, pc = null, ws = null, statsTimer = null, noteTimer = null, rtcRetry = 0, videoWatch = null, gotVideo = false;
// 视频类模式（WebRTC 流畅 / H.264 高清）：坐标换算都按 <video> 的实际像素算
const isVideoMode = () => (state.mode === 'raw' || state.mode === 'h264');
function videoSourceSize() {
  // 2026-11-10：WebCodecs 接收端启用时，<video> 拿不到解码权（RTP 被 transform 拦走），
  // vid.videoWidth 恒为 0，后面的分支也拿不到真实尺寸，最后会掉到 16x9 兜底。
  // 而实际画面是 16:10（1920x1200）—— contentBox 按 16:9 算宽，比真实画面宽 11%，
  // 结果就是触屏点哪都偏、越靠边越偏（中间几乎不偏）。这里优先用 canvas 的真实尺寸。
  try {
    if (window.__wc264 && window.__wc264.on && window.__wc264.canvas &&
        window.__wc264.canvas.width > 0 && window.__wc264.canvas.height > 0) {
      return { w: window.__wc264.canvas.width, h: window.__wc264.canvas.height };
    }
  } catch (e) { }
  if (state.mode === 'h264') {
    // 2026-11-06 触屏偏移的真正根因：<video> 里只要有画面（不管走 track 还是 MSE/WebCodecs 喂流），
    // videoWidth/videoHeight 就是**最终解码尺寸**，一律优先用它。
    // 原来只在 h264.useTrack 为真时才用；MSE 路径下 useTrack=false、streamW 也没设，
    // 于是掉到 16:9 占位（16x9），而实际画面是 16:10（2560x1600 → 1920x1200）：
    // contentBox 按 16:9 算宽，比真实画面宽 11%，结果点哪都偏、越靠边越偏（中间几乎不偏）。
    if (vid.videoWidth && vid.videoHeight) return { w: vid.videoWidth, h: vid.videoHeight };
    if (h264.useTrack && vid.videoWidth) return { w: vid.videoWidth, h: vid.videoHeight };
    if (h264.streamW) return { w: h264.streamW, h: h264.streamH };
    const cv = h264.canvas || document.getElementById('wccv');
    return { w: (cv && cv.width) || 16, h: (cv && cv.height) || 9 };
  }
  if (state.mode === 'raw') return { w: vid.videoWidth || 16, h: vid.videoHeight || 9 };
  return { w: img.naturalWidth || 16, h: img.naturalHeight || 9 };
}
const h264 = { ws: null, ms: null, sb: null, queue: [], mime: null, okAt: 0, failTimer: null, appended: 0, supported: null, jumpTimer: null, codec: 'h264' };
let srcTimer = null, srcSig = '';
// 2026-11-21（用户实测「换网后画面卡三四秒」）：WS 链路没有断线检测。
// 换网时旧 TCP 常变成僵尸（readyState 还是 OPEN，但一帧都不来），浏览器要等内核超时才发现 ——
// 实测换网后 3~4 秒才恢复，最坏能十几秒。这里兜一层：可见 + 清晰模式 + WS 还开着但 2.5 秒没新帧
// → 主动重连（限流 10 秒一次，避免重启风暴）。服务端会在新观众连入时立刻给 IDR，恢复很快。
try {
  setInterval(function () {
    try {
      if (state.mode !== 'h264' || document.hidden) return;
      const w = h264.ws;
      // 2026-11-21（用户实测「切网后画面至少 6 秒才回」）：换网后新 WS 会卡在 CONNECTING（TCP 挂住），
      // 原来这里直接 return → 一直等到内核超时。给 CONNECTING 加 2 秒上限：超时就强关重来。
      if (w && w.readyState === 0) {
        if (!h264.connAt) h264.connAt = Date.now();
        if (Date.now() - h264.connAt > 2000) {
          h264.connAt = 0;
          try { console.log("h264: WS CONNECTING 卡了 >2s → 重来"); } catch (e1) { }
          try { w.close(); } catch (e2) { }
          try { restartH264(); } catch (e3) { }
        }
        return;
      }
      h264.connAt = 0;
      if (!w || w.readyState !== 1) return;
      const _nowWd = Date.now();
      const _dataAt = h264.lastMsgAt || h264.lastFrameAt || 0;
      if (!_dataAt) return;
      // 2026-11-21（实测纠正·局域网「反复重启」）：原判据是「2.5 秒没出帧就重连」。
      // 但解不出帧的原因很多（分辨率太大、解码器卡住），此时连接是好的 —— 重连只会让服务端
      // 每 2.5 秒重建一次编码器，画面就成「一下好一下坏」。现在分两种：
      //   ① 2.5 秒没有任何数据进来 = 僵尸连接（换网最常见）→ 主动重连；
      //   ② 数据在来、只是 10 秒没出帧 = 解码问题 → 不重连，交给页面的回落/解码器自愈。
      if (_nowWd - _dataAt <= 2500) return;
      // 2026-11-21（用户实测「切网后画面 7~8 秒才回来」）：原限流 10 秒太粗 ——
      // 2.5 秒那次重连时网络往往还没恢复，失败后要等到 12.5 秒才再试。
      // 改成：每次触发就给 2.5 秒宽限、限流 2.5 秒 → 网络一回来最多再等 2.5 秒就重连上。
      if (Date.now() - (h264.wdAt || 0) <= 2500) return;
      h264.wdAt = Date.now();
      h264.lastMsgAt = Date.now();        // 给这一轮 2.5 秒宽限，避免同一次卡顿里连环触发
      // 2026-11-21（实测纠正）：**千万不要在这里重建音频链**。第一版这么干 → 卡顿期间每 2.5 秒
      // 就把 AudioContext 销毁重建一次 → 日志里 st 在 suspended/running 间反复跳，起来时缓冲是空的
      // （ms=2、ur/sk 疯涨、hd 118）→ 恢复后几秒严重变调。音频要不要重连由 /ws-audio 自己的 onclose 决定。
      try { console.log('h264: WS 2.5 秒没有任何数据（僵尸连接）→ 主动重连'); } catch (e1) { }
      try { restartH264(); } catch (e2) { }
    } catch (e) { }
  }, 1000);
} catch (e) { }
// 2026-11-13（C 方案）：主路主人心跳。见 hbTick() 的注释。
var hbTimer = null;
// 2026-11-13（双路高危项）：**所有改画质的请求都必须带 client**。
// 服务端靠 client 判断"是不是主路主人"；不带 client 的请求以前会被当成合法改档 ——
// 于是弱网里的第二路设备一触发 AUTOQ/降档，就把别人正在看的主路画质也改了（还会重启编码器）。
// 这里统一补 client；如果在第二路（stream=2）再带上 stream，让改动只作用于自己那一路。
// 2026-11-27【F46】：设备指纹（UA + 屏幕 + DPR 的简单哈希）—— 只用来在服务端认"同一台设备"，
// 不含任何个人信息，也不跨设备共享。
function paFp() {
  try {
    var s = (navigator.userAgent || "") + "|" + (screen.width || 0) + "x" + (screen.height || 0) + "|" + (window.devicePixelRatio || 1);
    var h = 5381;
    for (var i = 0; i < s.length; i++) { h = ((h << 5) + h + s.charCodeAt(i)) & 0x7fffffff; }
    return "fp" + h.toString(36);
  } catch (e) { return ""; }
}
function _qBody(obj) {
  var b = {};
  try { for (var k in obj) { if (Object.prototype.hasOwnProperty.call(obj, k)) b[k] = obj[k]; } } catch (e) { }
  // 自己取 client id（不依赖 paClientId 是否在同一个 script 块里可见 —— 实测跨块调用会抛错，
  // 结果 client 丢了、请求被服务端拒掉，页面启动时的自动画质预设就悄悄失效了）
  var cid = '';
  try { if (typeof paClientId === 'function') cid = paClientId() || ''; } catch (e) { }
  // 2026-11-19（A 方案）：把**本机屏幕/视口比例**一起报上去 —— 服务端据此让出流比例贴合本机，
  // 这样客户端 object-fit:contain 就正好满屏（无黑边），且画面是"保比例裁剪"而不是拉伸。
  // 用 visualViewport 优先（地址栏收起/展开都算实际可见区），拿不到才退 innerWidth/Height。
  try {
    var vw = 0, vh = 0;
    if (window.visualViewport) { vw = window.visualViewport.width; vh = window.visualViewport.height; }
    if (!(vw > 0 && vh > 0)) { vw = window.innerWidth; vh = window.innerHeight; }
    if (vw > 0 && vh > 0) { b.vw = Math.round(vw); b.vh = Math.round(vh); }
  } catch (e) { }
  if (!cid) { try { cid = localStorage.getItem('pa-client') || ''; } catch (e) { } }
  if (!cid) {
    try {
      cid = 'c' + Math.random().toString(36).slice(2, 12);
      localStorage.setItem('pa-client', cid);
    } catch (e) { cid = 'c-nostore'; }
  }
  try { b.client = cid; } catch (e) { }
  try { if (typeof RTC264 !== 'undefined' && RTC264 && RTC264.stream === 2) b.stream = 2; } catch (e) { }
  // 2026-11-16（P0-1）：把本机解码能力一起带给服务端 —— 服务端据此算这台设备的上限并记住
  // （P0-3 阶梯降级也用同一份数据）。没探测完不带，服务端按老逻辑处理。
  try {
    if (typeof __devCapDev === 'function') {
      var _dc = __devCapDev();
      if (_dc && _dc.done) b.devCap = _dc;
    }
  } catch (e) { }
  return b;
}
function hbTick() {  var cid = '';
  try { cid = (typeof paClientId === 'function') ? paClientId() : ''; } catch (e) { }
  if (!cid) return;
  fetch('/hb?k=' + encodeURIComponent(KEY) + '&client=' + encodeURIComponent(cid), { cache: 'no-store' })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      if (!j || !j.ok) return;
      var r = (typeof RTC264 !== 'undefined' && RTC264) ? RTC264 : null;
      if (!r) return;
      // 服务端每次心跳都会回"我现在是不是主路主人"（原来页面只在分流那一刻记一次，
      // 主人租约转移后页面一直以为自己还是主人，改档被拒还莫名其妙）
      if (typeof j.owner === 'boolean') r.ownsPrimary = j.owner;
      if (j.ownerHeld && !j.owner) {
        if (!r._ownerHinted) {
          r._ownerHinted = 1;
          try { setNote('主路画质现在由另一台设备控制；本机看的是同一路画面', 8000); } catch (e) { }
        }
      } else if (j.owner) {
        r._ownerHinted = 0;
      }
    })
    .catch(function () { });
}

// 2026-11-08：状态文字做「显示层压缩」。
// 原始文案太长（WebRTC264 直连 · 1920x1200 · 58.4 fps · 11.6 Mbps · 缓12ms · 帧806/解804 · 收15624KB），
// 402 宽的屏放不下，后面的延迟会被省略号吃掉——而延迟恰恰是最该看的。
// 这里统一砍掉连接方式前缀、帧计数和累计流量，只留「分辨率 · 帧率 · 码率 · 延迟」四段。
// 只影响显示，不动任何内部状态，也不改调用方。
function setStat(t) {
  let s = String(t == null ? '' : t);
  s = s.replace(/^WebRTC264\s*直连\s*·\s*/, '');
  s = s.replace(/^WebRTC264\s*/, '');
  s = s.replace(/\s*·\s*帧\s*\d+\s*\/\s*解\s*\d+/g, '');
  s = s.replace(/\s*·\s*收\s*[\d.]+\s*[KMG]?B?/g, '');
  s = s.replace(/\s*·\s*上限\s*[\d.]+\s*/g, ' · ');
  s = s.replace(/\s*·\s*抓屏\s*[\d.]+\s*/g, '');
  stat.textContent = s;
}
// 居中的临时提示：显示 ms 毫秒后自动消失（默认 5 秒），避免"已切换来源"一直挡在画面中间
function setNote(t, ms) {
  note.textContent = t || '';
  if (noteTimer) { clearTimeout(noteTimer); noteTimer = null; }
  if (!t) return;
  noteTimer = setTimeout(() => {
    note.textContent = '';
    noteTimer = null;
  }, ms || 5000);
}
function buzz(ms) { try { if (navigator.vibrate) navigator.vibrate(ms); } catch (e) {} }

// ---- 来源列表 --------------------------------------------------------------
// 实时刷新：每 2 秒拉一次 /sources，只有列表真的变了才重建 <option>（不闪、不打断选择）。
// 用户正拉开下拉框时不重建，等下一次轮询再补上。
// （2026-11-06 清理：原来的 sourcesSig() 已无人调用，签名比较已在 loadSources 里内联。）

// HTML 转义。窗口标题、前台窗口名这些内容来自电脑上**任意程序**（任何网页都能改自己
// 的标题），属于不可信输入。凡是必须拼进 innerHTML 的地方一律先过这个函数。
// 事故背景（独立审查 H2）：标题原来直接拼进 innerHTML，恶意网页把自己的标题设成
// <img src=x onerror="fetch('/licence')..."> 之类的字符串，就能在手机页面上执行脚本，
// 进而窃取访问密钥 → 完全接管这台电脑。
function escHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

function rebuildSourceOptions() {
  // 这里刻意改用 DOM API 而不是 innerHTML：option 的文字用 textContent 写入，
  // 浏览器会把任何 < > & 当普通字符处理，从根上不存在注入的可能（比转义更稳）。
  const addOpt = (value, label) => {
    const o = document.createElement('option');
    o.value = value;
    o.textContent = label;
    srcSel.appendChild(o);
  };
  while (srcSel.firstChild) srcSel.removeChild(srcSel.firstChild);
  addOpt('m-1', '全部屏幕');
  for (const m of state.monitors) {
    addOpt('m' + m.i, '显示器 ' + (m.i + 1) + '（' + m.w + '×' + m.h + '）');
  }
  for (const w of state.windows) {
    addOpt('w' + w.hwnd, '窗口：' + String(w.title == null ? '' : w.title).slice(0, 30));
  }
  const cur = state.window ? 'w' + state.window : 'm' + (state.monitor >= 0 ? state.monitor : -1);
  if ([...srcSel.options].some((o) => o.value === cur)) srcSel.value = cur;
  syncSrcBtn();
  applyRect();
}
function syncSrcBtn() {
  if (!srcBtn) return;
  const o = [...srcSel.options].find((x) => x.value === srcSel.value);
  let t = o ? o.textContent : '全部屏幕';
  t = String(t).replace(/^窗口：/, '');
  if (t.length > 12) t = t.slice(0, 11) + '…';
  // 2026-11-22 用户要求：菜单里这一项统一叫「播放来源」（它是个入口，不是当前状态）。
  // 当前在播什么放进 title，并保留原来的省略长度（手机菜单一行放不下长名字）。
  srcBtn.textContent = '播放来源';
  try { srcBtn.title = '播放来源：' + t + '（点这里切换屏幕/窗口）'; } catch (e) { }
}

async function loadSources(force) {
  try {
    const r = await fetch('/sources', { cache: 'no-store' });
    const j = await r.json();
    const nextMonitors = j.monitors || [];
    const nextWindows = j.windows || [];
    const nextSig = nextMonitors.map((x) => x.i + ':' + x.x + ',' + x.y + ':' + x.w + 'x' + x.h).join('|')
      + '#' + nextWindows.map((x) => x.hwnd + ':' + x.x + ',' + x.y + ':' + x.w + 'x' + x.h + ':' + x.title).join('|');
    if (!force && nextSig === srcSig) { state.monitors = nextMonitors; state.windows = nextWindows; return; }
    state.monitors = nextMonitors;
    state.windows = nextWindows;
    srcSig = nextSig;
    // 下拉框正开着就别重建（会把列表关掉），下一轮再说
    if (document.activeElement === srcSel && !force) return;
    rebuildSourceOptions();
    try { if (win264On() && state.window) refreshWinRect(); } catch (e) { }
    try { if (state.mode === 'h264') sendCaptureArgs(false); } catch (e) { }
    // 选中的窗口已经关掉了 → 自动切回"全部屏幕"，别让画面停在不存在的东西上
    if (state.window && !state.windows.some((x) => x.hwnd === state.window)) {
      state.window = 0; state.monitor = -1; applyRect();
      postMode({ monitor: -1, window: 0 });
      setNote('来源窗口已关闭，已切回全部屏幕');
      if (state.mode === 'mjpeg') startMjpeg();
    }
  } catch (e) { console.log('sources failed', e); }
}

function startSourcesPolling() {
  if (srcTimer) clearInterval(srcTimer);
  srcTimer = setInterval(() => { if (!stopped) loadSources(false); }, 2000);
  // 2026-11-13（C 方案）：主路主人心跳，3 秒一次、响应只有几十字节。
  // 续租约 + 把"我是不是主人"刷成实时的（见 hbTick）。
  if (hbTimer) clearInterval(hbTimer);
  hbTimer = setInterval(function () { try { hbTick(); } catch (e) { } }, 3000);
  try { hbTick(); } catch (e) { }
}

// 「全部屏幕」时整块虚拟桌面就是抓屏矩形；以前这里返回 null，
// 坐标换算就会退化成「按视频像素算」，流畅模式帧是 1280 宽，点位直接缩到一半 —— 触屏全错。
function desktopRect() {
  const ms = state.monitors || [];
  if (!ms.length) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const m of ms) {
    x0 = Math.min(x0, m.x); y0 = Math.min(y0, m.y);
    x1 = Math.max(x1, m.x + m.w); y1 = Math.max(y1, m.y + m.h);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
function currentRect() {
  // 单窗口采集（PrintWindow 客户区）：画面是「客户区」，输入换算必须用客户区屏幕矩形，
  // 用窗口矩形会整体偏一个标题栏+边框的高度（用户反馈的"单窗口坐标不准"）。
  if (win264On() && state.window && state.winRect && state.winRect.w > 0) return state.winRect;
  if (state.window) {
    const w = (state.windows || []).find((x) => x.hwnd === state.window);
    if (w) return { x: w.x, y: w.y, w: w.w, h: w.h };
  }
  if (state.monitor >= 0 && state.monitors[state.monitor]) {
    const m = state.monitors[state.monitor];
    return { x: m.x, y: m.y, w: m.w, h: m.h };
  }
  return desktopRect();   // 全部屏幕（monitor=-1, window=0）
}
// 2026-11-16 触控偏移修复：记住上一次成功的采集矩形（采集坐标）；state.rect 缺失时优先用它
var PA_LAST_SRC = null;
function applyRect() { state.rect = currentRect(); if (state.rect) { try { PA_LAST_SRC = state.rect; } catch (e) { } } }
// 单窗口采集时向服务端要「客户区屏幕矩形」，窗口移动/改大小时跟着更新
function refreshWinRect() {
  if (!win264On() || !state.window) { if (state.winRect) { state.winRect = null; applyRect(); } return; }
  fetch('/h264-status?k=' + encodeURIComponent(KEY), { cache: 'no-store' })
    .then((r) => r.json())
    .then((j) => {
      const wr = j && j.winRect;
      if (!wr || !(wr.w > 0)) { if (state.winRect) { state.winRect = null; applyRect(); } return; }
      const a = state.winRect || {};
      if (a.x !== wr.x || a.y !== wr.y || a.w !== wr.w || a.h !== wr.h) {
        state.winRect = { x: wr.x, y: wr.y, w: wr.w, h: wr.h };
        applyRect();
      }
    })
    .catch(() => { });
}

// 非安全上下文（http）提示：画面/触控照常走 WebRTC264（2026-11-06 起 http 也能低延迟），
// 但有几样浏览器只给安全上下文：装成 App（Service Worker）、WebCodecs 备用高清通道、声音的 AudioWorklet。
// 所以只做一句轻提示，不吓人；想全功能还是用 https 地址（桌面「轻屏 → 离线模式」会自动给出）。
try {
  if (!window.isSecureContext) {
    setTimeout(function () {
      try { setNote('当前是 http 打开：画面/触控正常（走低延迟通道），但装不了 App、声音会用兼容模式。想要全部功能，用 https 地址。', 12000); } catch (e) { }
    }, 3500);
  }
} catch (e) { }

srcSel.addEventListener('change', async () => {
  const v = srcSel.value;
  if (v.startsWith('m')) { state.monitor = Number(v.slice(1)); state.window = 0; }
  else if (v.startsWith('w')) { state.window = Number(v.slice(1)); state.monitor = -1; }
  applyRect();
  try { syncSrcBtn(); } catch (e) { }
  await postMode({ monitor: state.monitor, window: state.window });
  try {
    if (win264On() && state.window) setTimeout(refreshWinRect, 900);
    else { state.winRect = null; applyRect(); }
  } catch (e) { }
  setNote('已切换来源');
  buzz(8);
  try { syncWin264(); } catch (e) { }
  if (state.mode === 'mjpeg') startMjpeg(); else if (state.mode === 'h264') { h264.graceUntil = Date.now() + 4000; try { sendCaptureArgs(true); } catch (e) { } setTimeout(function () { if (state.mode === 'h264') restartH264(); }, 250); } else restartRtc();
});

async function postMode(patch) {
  Object.assign(state, patch);
  try {
    await fetch('/mode', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'mjpeg', monitor: state.monitor, window: state.window,
        width: isVideoMode() ? 1280 : 2560 }) });
  } catch (e) { console.log('mode failed', e); }
}

// ---- 清晰模式（MJPEG）------------------------------------------------------
// 省流量：每 500ms 拉一张缩小+低质量的 JPEG（/frame.jpg?w=&q=），不再走 MJPEG 流。
// 全分辨率一张约 390KB、2 帧/秒 = 780KB/s；1280 宽 q45 只有几十 KB，省一个数量级。
// 省流量的轮询间隔（毫秒）。HUD 文案引用它，避免改了间隔界面还骗人。
const LOWBW_MS = 200;
let lowBwErrs = 0;   // 2026-11-23：/frame.jpg 连续失败计数（防黑屏：要能看到提示并自动重试）
function lowBwWidth() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const cssW = window.innerWidth || 1280;
  return Math.max(480, Math.min(1280, Math.round(cssW * dpr)));
}
function lowBwUrl() {
  return '/frame.jpg?k=' + encodeURIComponent(KEY) + '&w=' + lowBwWidth() + '&q=45&t=' + Date.now();
}
// ---- 清晰模式的带宽自适应 ---------------------------------------------------
// 远处（4G / Tailscale 中继）推不动 2560×1600 全帧：一帧约 190KB，24fps ≈ 36Mbps，
// 服务端只能不停丢帧，表现为"越来越卡、延迟越来越大"。这里按服务端回报的丢帧数
// 和排队帧数自动降档（1280 宽一帧约 45KB），带宽够了再自己升回去。
// 默认就是 2560 满清晰，只有连续两次真的塞满才退到 1920（60 秒内不再升回，避免来回跳）
let streamW = 2560;   // 默认满清晰（Wi-Fi 直连实测 24.5fps 0 丢帧）
// 往返延迟：直接量 /health 的往返时间。局域网 2~5ms；Tailscale 中继（DERP）200~500ms。
// 这个数决定"要不要压码率/是否该改用流畅模式"，HUD 里也直接显示。
let rttMs = 0;
let rttHist = [];
let advisedSlow = false;
// 调试用：?rtt=300 可以假装链路延迟是 300ms，用来验证降码率/降档逻辑（正常访问不带即可）
const rttForce = Number(new URLSearchParams(location.search).get('rtt') || 0);

function stopLowBw() {
  if (lowTimer) { clearTimeout(lowTimer); clearInterval(lowTimer); lowTimer = null; }
}
function startLowBw() {
  stopLowBw();
  if (!img.classList.contains('show')) return;
  // 2026-11-23（防黑屏）：/frame.jpg 连续拉不到时不能静默留一块黑屏。
  // 客户现场就是"低频画面 + 怎么操作都不动"，我们连"拉不到帧"都没有任何提示。
  try {
    img.onerror = function () {
      try {
        lowBwErrs = (lowBwErrs || 0) + 1;
        if (lowBwErrs >= 3) {
          setStat('低频画面拉不到画面（连续 ' + lowBwErrs + ' 次）：正在自动重试…');
          if (lowBwErrs >= 6) { lowBwErrs = 0; setTimeout(function () { if (state.mode === 'mjpeg') startLowBw(); }, 1500); }
        }
      } catch (e) { }
    };
    img.onload = function () { try { lowBwErrs = 0; } catch (e) { } };
  } catch (e) { }
  img.src = lowBwUrl();
  // 2026-11-17（用户反馈"兜底很卡"）：改成**动态帧率**。
  //   静止：5fps（省流量，跟以前一样）
  //   刚有操作（2 秒内）：12fps —— 点东西时画面跟得上，落点看得清
  // 原来固定 5fps 的问题：手指有点下去，画面要 200ms 才动，感觉"点不动"。
  lowTimer = setTimeout(function tickLowBw() {
    if (stopped || state.mode !== 'mjpeg') return;
    img.src = lowBwUrl();
    var active = (Date.now() - (window.__paLastInputAt || 0)) < 2000;
    var ms = active ? 80 : LOWBW_MS;
    lowTimer = setTimeout(tickLowBw, ms);
  }, LOWBW_MS);
}
// 中止当前 MJPEG 请求。注意：实测**换 <img> 元素不会**中止旧的流，旧连接会一直挂在
// 服务端（viewers 涨、浏览器每域 6 条连接被占满，之后所有请求都卡住）。
// 可靠做法是清掉 src，让浏览器主动断开这条响应。
function abortStream() {
  try { img.removeAttribute('src'); } catch (e) {}
}

// ---- 高清模式（H.264 / WebCodecs，2026-11-04）------------------------------
// 服务端用 ffmpeg 把画面编成 H.264，这里优先走 B 方案（Pion WebRTC264），
// 不可用时回落到 WebCodecs 解码，再不行才回落到低频 /frame.jpg。
function h264Supported() {
  if (h264.supported !== null) return h264.supported;
  // 用 WebCodecs 能力判断（真实播放路径），不依赖 MSE 的 codec 列表
  h264.supported = !!(window.VideoDecoder && window.EncodedVideoChunk);
  return h264.supported;
}
// 2026-11-08：清晰模式可用性看门狗（常驻 interval，只在“清晰”灯亮着时检查）。
// 背景：清晰模式在虚拟机/远程桌面/锁屏时可能起不来；原有兜底会先切到低频 mjpeg 但按钮还亮着，
// 用户看到的仍是“清晰点了没反应”。这里一旦服务端报 capable=false 就自动切回流畅并说明原因。
// 用常驻 interval 而不是 setTimeout 链：stopH264()/原有兜底会清掉一次性定时器。
function startH264AvailabilityWatch() {
  if (window.__paH264Watch) return;
  let lastKick = 0;
  window.__paH264Watch = setInterval(async () => {
    try {
      if (!btnCrisp.classList.contains('on')) return;        // 用户已在流畅：不用管
      if (Date.now() - lastKick < 15000) return;             // 切过之后 15 秒内不重复操作
      const hs = await (await fetch('/h264-status?k=' + encodeURIComponent(KEY), { cache: 'no-store' })).json();
      if (hs && hs.capable === false && Number(hs.retryInMs) > 0) {
        lastKick = Date.now();
        const waitTxt = (hs.retryInMs > 0) ? ('（约 ' + Math.ceil(hs.retryInMs / 1000) + ' 秒后自动重试）') : '';
        try { btnSmooth.click(); } catch (e) { }
        setTimeout(function () { setNote('清晰模式暂时不可用：' + (hs.reason || '桌面复制采集不可用') + waitTxt + '，已切回流畅模式', 15000); }, 900);
      }
    } catch (e) { }
  }, 2500);
}
function stopH264() {
  h264.gen = (h264.gen || 0) + 1;
  if (h264.availTimer) { clearTimeout(h264.availTimer); h264.availTimer = null; }
  if (h264.failTimer) { clearTimeout(h264.failTimer); h264.failTimer = null; }
  if (h264.jumpTimer) { clearInterval(h264.jumpTimer); h264.jumpTimer = null; }
  if (h264.ws) {
    try { h264.ws.onclose = null; h264.ws.onerror = null; h264.ws.onmessage = null; h264.ws.close(); } catch (e) { }
    h264.ws = null;
  }
  h264.sb = null; h264.ms = null; h264.queue = []; h264.appended = 0; h264.okAt = 0; h264.configured = false;
  try { vid.removeAttribute('src'); } catch (e) { }
  try { vid.srcObject = null; } catch (e) { }
}
// ---- B 方案：Pion WebRTC H.264（?rtc264=1；?rtc264=relay 强制中继测试）-----
// 稳定性要点（2026-11-05）：
//  1. 每次连接都向侧车要一条新会话（新 PC + sid），刷新/切网/断线后能立刻重连；
//  2. ICE failed 或 12 秒没画面自动重试 2 次，还不行回落现有 WS 解码链路，不黑屏；
//  3. TURN 凭据由服务端下发（每次启动随机），手机在运营商 NAT 后面也能靠中继连上；
//  4. 回前台时如果连接已经死了，自动重连一次（手机锁屏再解锁的常见场景）。
let rtc264Gen = 0;
const RTC264 = { pc: null, sid: '', watchdog: null, statsTimer: null, attempts: 0, startedAt: 0, firstVideo: false, busy: false };

// ============================================================================
// 2026-11-12（透明化：画质模式）
//
// 规则（用户拍板）：
//   ① 每次打开页面 **默认"自动"** —— 第一印象要像大厂那样顺，但绝不偷偷改用户的选择；
//   ② 用户一旦显式选档 = 手动；手动档位永远优先，系统只能**临时**降档，而且必须
//      在画面角上的徽标里写清楚"你选的是 X、现在实际 Y、为什么"；
//   ③ 自动调整**永不落盘**（服务端 auto:true 不写状态文件），用户的选择才落盘；
//   ④ 想跨会话固定手动，必须显式点「固定我的选择」（hqPin=1），否则下次打开还是自动。
// 与服务端的约定：GET /h264-quality 返回 req（用户意图）/ auto（最近一次自动降档）/ caps（设备上限）。
// ============================================================================
var HQMODE = {
  mode: 'auto', pin: false,
  // 2026-11-12（按参数自动）：两个维度各自可选
  //   autoFps   = 帧率由系统按设备能力/解码情况自动调
  //   autoKbps  = 码率由系统按丢包情况自动调（AUTOQ）
  // 默认两个都自动（"全自动"），每次打开页面都回到这个状态，除非用户点了"固定"。
  autoFps: true, autoKbps: true,
  lastFps: 0, lastKbps: 0,
  effFps: 0, effKbps: 0, reqFps: 0, reqKbps: 0,
  autoFrom: 0, autoTo: 0, autoAt: 0,
  capFps: 0, capKbps: 0, level: 0,
  // 2026-11-16（弱设备适配 P0-1）：autoStartW = 自动画质的**发送宽度**（以前只有帧率/码率，
  // 宽度永远沿用服务端上次的值 —— 平板因此一直吃 2560）。0 表示"这个页面没定过宽度"。
  autoStartFps: 120, autoStartKbps: 20000, autoStartW: 0,
  // 服务端按终端能力记的档位（P0-3 阶梯降级的结果）：{w,h,fps,kbps,step} 或 null
  srvProf: null, srvProfAppliedAt: 0,
};
var _hqBadgeEl = null;
try { window.__hqm = HQMODE; } catch (e) { }   // 诊断/自动化测试用
function _hqLs(k, d) { try { var v = localStorage.getItem(k); return (v === null) ? d : v; } catch (e) { return d; } }
// 2026-11-17（默认档改"跟随屏幕"）：**一次性**作废旧默认值 120fps。
// 为什么需要这一步：默认档从 120 改成"跟随屏幕刷新率"（平板 90Hz → 90fps）后，
// 老用户 localStorage 里还存着 'hqFps=120'（那时候 120 就是默认，不是用户主动选的），
// 不清掉的话新默认永远不会生效。
// 只作废"没真正固定过"或"刚好等于旧默认 120"的情况；之后任何手动选择（包括 120）都照常保存、照常生效。
// 不锁死：这里只清一次，不是每次启动都强制。
try {
  if (localStorage.getItem('hqDefaultV2') !== '1') {
    var _pinned = localStorage.getItem('hqPin') === '1';
    var _f0 = Number(localStorage.getItem('hqFps') || 0);
    if (!_pinned || _f0 === 120) {
      try { localStorage.removeItem('hqFps'); localStorage.removeItem('hqKbps'); localStorage.removeItem('hqPin'); } catch (e0) { }
    }
    localStorage.setItem('hqDefaultV2', '1');
  }
} catch (e) { }
function hqModeLoad() {
  try {
    HQMODE.pin = _hqLs('hqPin', '0') === '1';
    HQMODE.lastFps = Number(_hqLs('hqFps', '0')) || 0;
    HQMODE.lastKbps = Number(_hqLs('hqKbps', '0')) || 0;
    // 固定的组合：hqAutoFps/hqAutoKbps 各 '1'/'0'；没固定过就是全自动
    HQMODE.autoFps = _hqLs('hqAutoFps', '1') !== '0';
    HQMODE.autoKbps = _hqLs('hqAutoKbps', '1') !== '0';
    if (!HQMODE.pin) { HQMODE.autoFps = true; HQMODE.autoKbps = true; }   // 每次打开默认全自动
    HQMODE.mode = (HQMODE.autoFps && HQMODE.autoKbps) ? 'auto' : (HQMODE.autoFps || HQMODE.autoKbps ? 'mixed' : 'manual');
  } catch (e) { }
}
async function hqGet() {
  try {
    // 2026-11-16（P0-3）：带上 client —— 服务端会按这台设备"上次失败的档位"回一个上限 prof，
    // 页面据此把自动起步档压下来（平板设 2560 → 黑屏重连 → 下次直接落在低一档）。
    var cid = '';
    try { if (typeof paClientId === 'function') cid = paClientId() || ''; } catch (e) { }
  // 2026-11-19（A 方案）：把**本机屏幕/视口比例**一起报上去 —— 服务端据此让出流比例贴合本机，
  // 这样客户端 object-fit:contain 就正好满屏（无黑边），且画面是"保比例裁剪"而不是拉伸。
  // 用 visualViewport 优先（地址栏收起/展开都算实际可见区），拿不到才退 innerWidth/Height。
  try {
    var vw = 0, vh = 0;
    if (window.visualViewport) { vw = window.visualViewport.width; vh = window.visualViewport.height; }
    if (!(vw > 0 && vh > 0)) { vw = window.innerWidth; vh = window.innerHeight; }
    if (vw > 0 && vh > 0) { b.vw = Math.round(vw); b.vh = Math.round(vh); }
  } catch (e) { }
    var u = '/h264-quality?k=' + encodeURIComponent(KEY) + (cid ? ('&client=' + encodeURIComponent(cid)) : '');
    return await (await fetch(u, { cache: 'no-store' })).json();
  } catch (e) { return null; }
}
function hqApply(j) {
  // 2026-11-19（可显示宽度的几何前提）：把服务端当前的"流宽高比"学下来，_dispCapW() 用它把
  // 屏幕物理像素换算成"实际能显示的宽度"。**不写死 16:10** —— 换一台 16:9 或带鱼屏的电脑，
  // 这里会自动跟着变；桌面浏览器窗口最大化/还原也会在下次 GET 时更新。
  try { if (j && Number(j.height) > 0 && Number(j.width) > 0) PA_STREAM_ASPECT = Number(j.width) / Number(j.height); } catch (eA) { }
  // 2026-11-18（收敛闭环·最后一环）：记下服务端给出的"这台设备实测过的上限"。
  // 服务端 devProfNoteOk 能在实测稳定 120 秒后把上限从 1920 提到 2368，
  // 但页面原本只信自己的 isConfigSupported（报 1920）→ 闭环断在页面这一侧。
  // __devCapPick() 里会取 max(探测值, 这个值)，让"实测结论"真正生效。
  try { if (j && Number(j.provenW) > 0) window.__paProvenW = Number(j.provenW); } catch (e0) { }
  // 2026-11-18：服务端可能把编码格式从 HEVC 切成 H.264（单设备回落），
  // 而 HUD 的模式徽标只在连接时写一次 —— 这里跟着状态刷新，别再显示错的格式。
  try {
    // 2026-11-19：**第二路不看这个字段**。j.codec 是服务端「主路」的编码，而第二路可能是另一种
    // （主 HEVC + 第二路 H.264）。照它同步会把第二路的徽标改回 HEVC（真机实测踩到）。
    // 第二路的真实编码以 WS 的 h264-init 为准（见 init 处理里按 codec 更新徽标）。
    if (Number(h264.stream) !== 2) {
      var __c = (j && j.codec) ? String(j.codec).toLowerCase() : '';
      if (__c && __c !== String(h264.codec || '').toLowerCase()) {
        h264.codec = __c;
        try { setStat('高清 · ' + (__c === 'hevc' ? 'HEVC' : 'H.264') + '（WebSocket·页面解码）'); } catch (e1) { }
      }
    }
  } catch (e) { }
  // 2026-11-23【超级兜底·告知用户】：服务端发现"手动设的档位超出这台设备/网络能力、一直黑屏"
  // 会自动降一档。降档必须告诉用户，否则他会以为"我自己改的怎么被改了"。
  try {
    if (j && Number(j.rescueAt) > 0 && Number(j.rescueAt) !== Number(window.__paLastRescueAt || 0)) {
      window.__paLastRescueAt = Number(j.rescueAt);
      if (Date.now() - Number(j.rescueAt) < 120000) {
        setNote('你的画质设置超出这台设备/网络的能力，已自动降到当前可用档位'
          + '（设置里仍可手动改回去；也可以先选「全自动」让它自己找最优）', 14000);
      }
    }
  } catch (eR) { }
  // 2026-11-26【兜底编码被压档·告知用户】：服务端走到 ffmpeg 兜底（零拷贝/核显硬编没起来）时，
  // 宽会被压到 1600 / 30fps。原来这是**静默**的 —— 用户选了 2560、画面却是 1600×686，面板还显示 2560
  // （现场视频：用户以为是"配置档位坏了"，还被人指成 HDR 的锅）。这里在"真的被压"时提示一次并说明原因。
  try {
    HQMODE.fbCap = (j && j.fallbackCap) || null;
    var _fb = HQMODE.fbCap;
    if (_fb && _fb.capped === true && Number(_fb.at) > 0 && Number(_fb.at) !== Number(window.__paLastFbCapAt || 0)) {
      window.__paLastFbCapAt = Number(_fb.at);
      setNote('这台电脑现在走的是兜底编码（' + String(_fb.enc || 'ffmpeg') + '）：最高 ' + (Number(_fb.width) || 1600)
        + ' 宽 / ' + (Number(_fb.fps) || 30) + 'fps，你选的 ' + (Number(_fb.askedW) || '') + ' 宽会被压回来。'
        + '原因：' + String(_fb.why || '零拷贝编码后端没起来'), 20000);
    }
  } catch (eFb) { }
  if (!j || !j.ok) return;
  HQMODE.effFps = Number(j.fps) || 0; HQMODE.effKbps = Number(j.kbps) || 0;
  // 2026-11-17（换档提示）：记住服务端**实际发送宽度**，切档前用来判断"这次会不会真的变档"。
  try { HQMODE.effW = Number(j.width) || 0; } catch (e) { }
  // 2026-11-13：把服务端实际帧率上报给 Android 壳（paAppBridge），让壳按 60/90/120 切屏幕刷新；
  // 浏览器里没有这个桥，调用直接跳过。
  // 2026-11-20（撤回一个基于错误前提的改动）：本来想按 __devCap.hz 把报给壳的刷新率"夹到面板能力"，
  // 理由是"120 会让 90Hz 面板掉到 60"。但 2026-11-20 实测推翻了这个前提：
  //   手机请求 120fps 后 sf-jank 读到 refreshMs=8.33ms（面板确实进了 120Hz 档）。
  // 而且 __devCap.hz 是页面 rAF 的实测值（解码忙时会读到 55），**不代表面板能力** ——
  // 用它夹取只会把刷新率夹低（自我实现的降级）。所以恢复成直接上报实际帧率。
  try { if (window.paAppBridge && paAppBridge.setFps) paAppBridge.setFps(Math.round(HQMODE.effFps || 0)); } catch (e) { }
  var r = j.req || {}; HQMODE.reqFps = Number(r.fps) || 0; HQMODE.reqKbps = Number(r.kbps) || 0;
  // 2026-11-19（用户原则：**不锁死上限**，设备能承受就该允许）：
  // 原来这里把"宽度 >= 2300"的帧率硬收成 90，连用户手动选的 120 也覆盖掉。
  // 真机 2368x1480@120 确实会持续掉帧 —— 但正确做法是让**自适应阶梯**去降档，
  // 而不是提前把上限锁死。现在只提示一次，绝不改进值。
  try {
    // 2026-11-29【用实测数字说话，不改任何设置】用户原则：手动档尽量跑配置值，所以这里**只提示不夹取**。
    // 判据从"宽度>=2300 且 fps>90"扩展成两条事实驱动：
    //   ① 宽 >=2300 且请求 >90fps（老判据，真机 2560x1600@120 实测只上屏 66~85%）；
    //   ② 本次实测上屏帧率 < 请求的 85%（任何分辨率都适用 —— 换一台设备/换一档都自动成立）。
    try {
      const _reqF = Number(HQMODE.lastFps) || 0;
      const _pr = Number(h264.dispFps) || 0;
      const _wire = Number(j.width) || 0;
      const _lowPresent = (_reqF > 0 && _pr > 5 && _pr < _reqF * 0.85);
      if (((_wire >= 2300 && _reqF > 90) || _lowPresent) && !HQMODE._hiFpsHint) {
        HQMODE._hiFpsHint = 1;
        if (typeof setNote === 'function') {
          setNote('这台设备在 ' + (_wire > 0 ? (_wire + ' 宽 / ') : '') + _reqF + 'fps 下画不满'
            + (_pr > 5 ? ('（实测上屏约 ' + Math.round(_pr) + 'fps）') : '')
            + '，系统会照你选的档位送流、不会偷偷改；想稳可以选低一档帧率或分辨率', 8000);
        }
      }
    } catch (eP) { }
  } catch (e) { }
  var a = j.auto || {}; HQMODE.autoFrom = Number(a.from) || 0; HQMODE.autoTo = Number(a.to) || 0; HQMODE.autoAt = Number(a.at) || 0;
  var c = j.caps || {}; var cc = c.caps || {};
  HQMODE.capFps = Number(cc.maxFps || c.fps) || 0;
  HQMODE.capKbps = Number(cc.maxKbps || c.kbps) || 0;
  HQMODE.level = Number(c.level) || 0;
  // 2026-11-16（P0-3）：服务端按这台设备记的档位上限（没有就是 null）。
  try { HQMODE.srvProf = (j.prof && typeof j.prof === 'object') ? j.prof : null; } catch (e) { HQMODE.srvProf = null; }
  hqBadgePaint();
  // 设置面板里的那一行也要跟着刷新（自动降档/回升时不能只更新角标）
  try { if (typeof window.__hqPaintModeRow === 'function') window.__hqPaintModeRow(); } catch (e) { }
}
function hqBadgeText() {
  // 2026-11-12（按参数自动）：逐项说明"哪一项自动、哪一项是你选的、实际多少"
  var want = HQMODE.lastFps || HQMODE.reqFps || 0;
  var eff = HQMODE.effFps || 0;
  var effK = Math.round((HQMODE.effKbps || 0) / 1000) || 0;
  // ① 帧率手动但被系统临时降过档 → 说清楚"你选的多少、现在多少、为什么"
  if (!HQMODE.autoFps && HQMODE.autoFrom && HQMODE.autoTo && HQMODE.autoTo < HQMODE.autoFrom) {
    return { t: '手动 ' + HQMODE.autoFrom + ' → 实际 ' + HQMODE.autoTo + 'fps（手机解码跟不上） · ' + effK + 'Mbps', warn: true };
  }
  // ② 手动帧率超过这台设备上限 → 明确说是设备上限，不是我们偷偷降
  if (!HQMODE.autoFps && want && HQMODE.capFps && want > HQMODE.capFps) {
    return { t: '手动 ' + want + 'fps · 设备上限 ' + HQMODE.capFps + 'fps（实际 ' + (eff || HQMODE.capFps) + '）', warn: true };
  }
  var fpsTxt = HQMODE.autoFps ? ('帧率自动 ' + (eff || '?') + 'fps') : ('帧率 ' + (want || eff || '?') + 'fps');
  var kTxt = HQMODE.autoKbps ? ('码率自动 ' + (effK || '?') + 'Mbps') : ('码率 ' + (effK || '?') + 'Mbps');
  return { t: fpsTxt + ' · ' + kTxt, warn: false };
}
function hqBadgePaint() {
  try {
    if (!_hqBadgeEl) return;
    var x = hqBadgeText();
    _hqBadgeEl.textContent = x.t;
    _hqBadgeEl.style.color = x.warn ? '#ffd08a' : '#c9ccd1';
    _hqBadgeEl.style.background = x.warn ? 'rgba(58,40,12,.82)' : 'rgba(20,22,28,.72)';
    _hqBadgeEl.title = (HQMODE.mode === 'auto'
      ? '自动模式：帧率按设备能力、码率按丢包自适应；每次打开默认自动。'
      : '手动模式：你选的档位优先，系统只会临时降档并在这里说明原因。')
      + '\n点这里打开设置。';
  } catch (e) { }
}
// 2026-11-12：把一句话显示到设置面板的提示区（找不到就安静跳过）
function _hqSay(t, c) {
  try {
    var el = document.getElementById('hqMsg');
    if (el) { el.textContent = String(t || ''); el.style.color = c || '#868c96'; }
  } catch (e) { }
}
// 2026-11-12（按参数自动）：把"自动"拆成两个维度，用户可选：
//   hqApplyMode(true,  true )  全自动（帧率 + 码率都由系统调）
//   hqApplyMode(true,  false)  帧率自动、码率手选
//   hqApplyMode(false, true )  帧率手选、码率自动
//   hqApplyMode(false, false)  全手动
// 帧率自动 = 按设备能力起步（≤120）并由自适应升降；码率自动 = AUTOQ 按丢包 6~20Mbps 调。
// 2026-11-19（视觉容量上限）：自动档的发送宽度不该超过"这台设备真正显示得出来"的宽度。
// 几何：桌面按 contain 贴合屏幕，实际呈现宽度 = min(屏幕物理宽, 屏幕物理高 x 采集比例)。
// 例：1080x2354 手机横屏 + 16:10 桌面 -> 高度限死 1080*1.6 = 1728 宽，
// 送 2560 的那部分像素用户在屏幕上根本看不见（2026-11-19 实测：画面 PSNR 只差 0.6dB，
// 但 NVENC 占用从 6~7% 涨到 12~15%）。
// 只在自动档生效；用户手动选档仍然优先（他想放大看细节，就该给他能力上限）。
// 下限 1280：避免桌面小窗口把画质压过头。
var PA_STREAM_ASPECT = 1.6;
function _dispCapW() {
  try {
    var vw = 0, vh = 0;
    if (window.visualViewport) { vw = window.visualViewport.width; vh = window.visualViewport.height; }
    if (!(vw > 0 && vh > 0)) { vw = window.innerWidth; vh = window.innerHeight; }
    if (!(vw > 0 && vh > 0)) return 0;
    var dpr = Number(window.devicePixelRatio) || 1;
    var pw = Math.round(vw * dpr), ph = Math.round(vh * dpr);
    var asp = (PA_STREAM_ASPECT > 0.5 && PA_STREAM_ASPECT < 4) ? PA_STREAM_ASPECT : 1.6;
    var w = Math.min(pw, Math.round(ph * asp));
    w = Math.round(w / 8) * 8;
    if (w < 1280) w = 1280;
    // 2026-11-19：下限也不能超过屏幕物理宽 —— 竖屏手机 pw=1080 时，1280 的下限会多送 18%，
    // 而这部分同样看不见。只在"物理宽确实更小"时才下压。
    if (pw > 0 && w > pw) w = Math.floor(pw / 8) * 8;
    if (w < 640) w = 640;
    try { console.log('hq: 可显示宽度上限 ' + w + '（屏 ' + pw + 'x' + ph + ' dpr=' + dpr + ' 比例 ' + (Math.round(asp * 1000) / 1000) + '）'); } catch (e1) { }
    return w;
  } catch (e) { return 0; }
}
async function hqApplyMode(autoFps, autoKbps, fps, kbps, noPersist, explicitDown) {
  HQMODE.autoFps = !!autoFps;
  HQMODE.autoKbps = !!autoKbps;
  // mode 只是内部状态：只有"两项都自动"才叫 auto；把 autoFps=true + autoKbps=false
  // 误标成 auto 会让"固定"逻辑把它当成全自动（实测踩过：勾了固定却被自动取消）。
  HQMODE.mode = (HQMODE.autoFps && HQMODE.autoKbps) ? 'auto' : ((HQMODE.autoFps || HQMODE.autoKbps) ? 'mixed' : 'manual');
  // 2026-11-27【F44「固定」真正生效】：原来只有"勾选固定"那一刻才写 hqAutoFps/hqAutoKbps，
  // 之后再点模式（比如从全自动切帧率自动）不写回 → 下次打开又变回全自动（用户看到的就是"固定不生效"）。
  // 现在：只要处于固定状态，每次模式变化都同步写回，并记住这次选的帧率/码率。
  try {
    if (HQMODE.pin) {
      localStorage.setItem('hqAutoFps', HQMODE.autoFps ? '1' : '0');
      localStorage.setItem('hqAutoKbps', HQMODE.autoKbps ? '1' : '0');
      if (Number(fps) > 0) localStorage.setItem('hqFps', String(Math.round(Number(fps))));
      if (Number(kbps) > 0) localStorage.setItem('hqKbps', String(Math.round(Number(kbps))));
    }
  } catch (ePin) { }
  var j = await hqGet();
  var jc = (j && j.caps) || {}, jcc = jc.caps || {};
  // 2026-11-18（用户反馈：自动档太小）：自动档的**目标**以配置文件为准（j.target），
  // 设备审计上限只作为物理硬约束（取两者较小值），不再用探测猜测值。
  var _tg = (j && j.target) || null;
  var capF = Math.min(Number(jcc.maxFps || jc.fps) || 120, (Number(_tg && _tg.fps) > 0 ? Number(_tg.fps) : 120)) || 120;
  var capK = Math.min(Number(jcc.maxKbps || jc.kbps) || 20000, (Number(_tg && _tg.kbps) > 0 ? Number(_tg.kbps) : 100000)) || 20000;
  var capW = (Number(_tg && _tg.width) > 0) ? Math.min(Number(jcc.maxWidth) || 99999, Number(_tg.width)) : (Number(jcc.maxWidth) || 0);
  // 2026-11-16（P0-1）：这台设备的解码能力（宽 × 高 × 帧率）；没探测出来就是 null。
  var _dev = (typeof __devCapPick === 'function') ? __devCapPick(capF, capK, capW) : null;
  // 2026-11-16（P0-3）：服务端记住的档位（这台设备上次失败过 → 上限更低）。
  var _sp = HQMODE.srvProf;
  if (HQMODE.autoFps) {
    // 2026-11-13：切到自动时不要无视当前实际档位直接拉到 120。用户从手动 60 切自动，
    // 原来立刻 60→120，手机吃不下又降回 90，白白重启编码器/卡两次。现在从“当前实际”
    // 起步（首次打开服务端实际是多少就从多少开始），之后自动只降不升（见下面恢复路径）。
    const _curF = Number(HQMODE.effFps) || Number(HQMODE.reqFps) || Number(fps) || 120;
    var _f = Math.max(30, Math.min(capF, 120, _curF));
    // 2026-11-16（P0-1）：设备能力只降不升 —— 平板探到 60fps 就不能再起步 120。
    if (_dev && Number(_dev.fps) > 0 && Number(_dev.fps) < _f) _f = Math.max(30, Number(_dev.fps));
    if (_sp && Number(_sp.fps) > 0 && Number(_sp.fps) < _f) _f = Math.max(30, Number(_sp.fps));
    // 2026-11-17（真机实测，取代上一版的"追屏幕刷新率"）：
    // 一开始我以为 90Hz 屏就该发 90fps（60fps 在 90Hz 上是 1.5 倍，节拍会 1-2-1-2）。
    // 但用 rVFC 在平板上量出来的事实是：**这台设备的呈现上限约 76fps**，
    // 与分辨率无关（1920x1200 / 1600x1000 / 1280x800 都是 75~76），而它解码没问题（87fps）。
    // 于是 90fps 内容只有 85% 真的画到屏上（15% 的帧被丢），60fps 内容能画到 97%。
    // 所以自动档不再往上追刷新率，改成**只修"被降过头"**：低于 60 时抬到设备能到的档（60 起）。
    // 用户仍可在设置里手动选 90/120（手动优先，这里只在自动档生效）。
    if (HQMODE.autoFps && _f > 0 && _f < 60) {
      var _capF = Math.min(capF || 120, 120, (Number(_dev && _dev.fps) > 0 ? Number(_dev.fps) : 60));
      if (_capF > _f) { _f = Math.max(60, _capF); try { console.log('hq: 自动档起步 ' + _f + 'fps（原 ' + _curF + '，设备可到 ' + _capF + '）'); } catch (e1) { } }
    }
    HQMODE.autoStartFps = _f;
    // 发送宽度：第一版自动画质**只管帧率/码率，宽度沿用上次**（平板因此一直是 2560）。
    // 现在跟着设备能力一起定（只在这里下发，用户手动选宽度仍然优先）。
    if (_dev && Number(_dev.w) > 0) {
      var _w = Number(_dev.w);
      if (capW && _w > capW) _w = capW;
      if (_sp && Number(_sp.w) > 0 && Number(_sp.w) < _w) _w = Number(_sp.w);
      var _dcw1 = _dispCapW();
      if (_dcw1 > 0 && _w > _dcw1) _w = _dcw1;
      HQMODE.autoStartW = Math.round(_w);
      HQMODE.baseW = Math.round(_w);   // 未降档的基准，供拥塞阶梯用（防止连乘）
    }
  } else {
    HQMODE.lastFps = Math.max(30, Math.min(240, Math.round(Number(fps) || HQMODE.lastFps || 120)));
  }
  // 2026-11-17（画质根因修复·关键）：**发送宽度不属于"用户手动项"**。
  // 原来宽度只在"帧率自动"分支里算，一旦用户手动定了帧率（平板就是手动 120），宽度就再也不下发，
  // 服务端一直用上次的值（1920）——平板把 1920 放大 1.29 倍显示，这就是画质差距一直修不掉的原因。
  // 现在的语义：宽度 = 设备解码能力（自动，页面唯一权威）；帧率/码率 = 用户的显式选择优先。
  try {
    var _wAlways = 0;
    if (_dev && Number(_dev.w) > 0) _wAlways = Number(_dev.w);
    if (capW && _wAlways > capW) _wAlways = capW;
    if (_sp && Number(_sp.w) > 0 && Number(_sp.w) < _wAlways) _wAlways = Number(_sp.w);
    var _dcw2 = _dispCapW();
    if (_dcw2 > 0 && _wAlways > _dcw2) _wAlways = _dcw2;
    if (_wAlways > 0) {
      HQMODE.autoStartW = Math.round(_wAlways);
      HQMODE.baseW = Math.round(_wAlways);   // 未降档的基准，供拥塞阶梯用（防止连乘）
      // 2026-11-19（用户原则）：**不再因为宽度大就把帧率改回 90**。
      // 高分辨率 + 高帧率确实容易画不满，但那由自适应阶梯（画不出就降一档）负责，
      // 不该在用户手动选了 120/240 时偷偷改回去。
    }
  } catch (e) { }
  if (HQMODE.autoKbps) {
    // 2026-11-17（配置不锁死·用户反馈）：原来这里写死 Math.min(capK, 20000)，
    // 等于自动档永远只能到 20Mbps —— 配置里 screen.h264.kbps=50000、服务端 caps.maxKbps=100000 全白配。
    // 现在自动档上限 = 服务端上报的 caps.maxKbps（也就是产品配置的上限），只保留物理下限 6000。
    var _k = Math.max(6000, Math.min(capK || 100000, 100000));
    // 2026-11-19（宽度与码率必须成对动）：上面把发送宽度按"可显示宽度"压小之后，
    // 如果码率上限不动，ABR 会按同样的**比特密度**把码率顶上去 ——
    // 实测：1728 档 ABR 爬到 69~77Mbps，反而把链路灌满，jank 从 14% 涨到 30%。
    // 所以按**面积比**缩码率上限：(1728/2560)^2 = 0.456 -> ~45M，
    // 这个区间实测 jank 14%、画质 27.4dB（仍高于 UU 的 25.5dB）。
    try {
      var _capWk = Number(capW) || 0;
      var _aw = Number(HQMODE.autoStartW) || 0;
      if (_capWk > 0 && _aw > 0 && _aw < _capWk) {
        var _ratio = (_aw / _capWk) * (_aw / _capWk);
        _k = Math.max(6000, Math.round(_k * _ratio));
        try { console.log('hq: 码率上限按面积比 ' + (Math.round(_ratio * 1000) / 1000) + ' 收到 ' + _k); } catch (e2) { }
      }
    } catch (e1) { }
    // 2026-11-18：自动档码率不再按 devCap 猜测值压到 20M（用户说的"自动太小"），
    // 只受配置上限与证据降档(step>0)约束。
    if (_sp && Number(_sp.kbps) > 0) _k = Math.max(6000, Math.min(_k, Number(_sp.kbps)));
    HQMODE.autoStartKbps = _k;
  } else {
    HQMODE.lastKbps = Math.max(6000, Math.min(100000, Math.round(Number(kbps) || HQMODE.lastKbps || 20000)));
  }
  try {
    if (HQMODE.autoKbps) { if (typeof AUTOQ === 'object' && AUTOQ) { AUTOQ.on = true; AUTOQ.kbps = HQMODE.autoStartKbps; } }
    else { if (typeof AUTOQ === 'object' && AUTOQ) AUTOQ.on = false; }
    localStorage.setItem('hqAuto', HQMODE.autoKbps ? '1' : '0');
    if (!HQMODE.autoFps) localStorage.setItem('hqFps', String(HQMODE.lastFps));
    if (!HQMODE.autoKbps) localStorage.setItem('hqKbps', String(HQMODE.lastKbps));
  } catch (e) { }
  var useF = HQMODE.autoFps ? HQMODE.autoStartFps : HQMODE.lastFps;
  var useK = HQMODE.autoKbps ? HQMODE.autoStartKbps : HQMODE.lastKbps;
  // 2026-11-14：改画质请求一律带 client（默认"全自动"以前不带 → 被服务端守卫拒绝，自动画质永远设不上）；
  // 第二路时 _qBody 会自动补 stream:2，只改自己那一路。
  // 2026-11-27【F36】：按维度上报 —— 帧率自动/码率自动是两种不同的自动，服务端要分别知道。
  var body = _qBody({ fps: useF, kbps: useK, auto: HQMODE.autoFps && HQMODE.autoKbps, autoFps: !!HQMODE.autoFps, autoKbps: !!HQMODE.autoKbps, pin: HQMODE.pin ? 1 : 0, fp: paFp() });
  // 2026-11-18（"总是复现"根因之一）：启动时回放历史偏好 ≠ 用户此刻改档。
  // 带 persist:false 让服务端**只改运行时不写配置文件** —— 否则临时降档会被固化成永久配置。
  try { if (noPersist) body.persist = false; } catch (e) { }
  // 2026-11-19（修 bug：用户降不了档）：服务端护栏要求"用户显式降档"必须带 explicitDown:true，
  // 否则任何低于当前值的请求都会被改回原值（日志 [persist-guard] 拒绝把配置宽度 2560 降成 1920）。
  // 只在**用户主动改档**时带；启动回放（noPersist=true）不带，护栏因此仍能挡住过期记忆。
  try { if (explicitDown) body.explicitDown = true; } catch (e) { }
  // 2026-11-19（R2 红线：自动值绝不能落盘）：宽度是**页面自动算出来的**（可显示尺寸/设备能力），
  // 但它会跟着一个 auto:false 的请求发出去（比如码率是手动状态），服务端就把它当"用户选择"写进
  // product.config.json —— 实测：这台手机自动收到 1728 后，配置被改成 width=1728，
  // 会连带把平板等其它设备一起永久降档。
  // 规则收敛为：**只有用户主动改档（explicitDown=true）才允许落盘**，其余一律 persist:false。
  try { if (!explicitDown) body.persist = false; } catch (e) { }
  // 2026-11-16（P0-1）：**宽度也一起下发**（原来自动画质只管帧率/码率，宽度永远沿用上一次的
  // 2560 —— 平板设 2560 后反复黑屏重连的直接原因就在这里）。
  try {
    // 2026-11-19（手动宽度必须能记住）：用户在设置面板里显式选过的宽度存在 localStorage.hqW。
    // 有它就优先 —— 用户想放大看细节时，不能被"自动按可显示尺寸收敛"顶掉；
    // 点了"全自动"会清掉这个键，回到自动收敛。
    var _hqW = Number(localStorage.getItem('hqW') || 0);
    if (_hqW >= 640) {
      var _hqWc = _hqW;
      if (capW && _hqWc > capW) _hqWc = capW;
      // 2026-11-29【手动选的宽度不许被"设备档案"压回去】用户定：手动档尽量跑配置值。
      // 原来这里还夹了一层 _sp.w（服务端 device-profiles 的档位记忆）—— 那条记忆一旦被超载打低
      // （step>=1），用户在面板里明明选了 2560，发出去的却是 1728，而且这条请求是"用户动作"，
      // 会被服务端写进 product.config.json（实测连续 6 次「已写回配置文件 → 1728x1080@…（设置面板）」），
      // 于是之后每次重规划都被配置宽度 1728 拉回去 = "手动档分辨率一直被拉回 1728"。
      // 现在：只有"自动选出来的宽度"才吃设备档案上限，用户显式选的宽度只受物理采集宽 capW 约束。
      HQMODE.autoStartW = Math.round(_hqWc);
    }
  } catch (e) { }
  try {
    // 2026-11-19（AP 拥塞阶梯降档）：拥塞时按档位系数再缩一档。
    // 与上面的 hqW 互斥 —— 用户手动选了宽度，就绝不让自动阶梯去改它。
    var _hqWm = Number(localStorage.getItem('hqW') || 0);
    var _ws = Number(WSTEP.step) | 0;
    var _wBase = Number(HQMODE.baseW) || Number(HQMODE.autoStartW) || 0;
    if (_hqWm < 640 && _ws > 0 && _wBase > 0) {
      var _WRAT = [1, 0.86, 0.74, 0.62];
      var _rf = _WRAT[Math.min(_ws, _WRAT.length - 1)];
      // 关键：乘以**基准宽度**而不是上一次的结果，否则会连乘（实测 1496→1288→1104→928）。
      var _w3 = Math.round((_wBase * _rf) / 8) * 8;
      if (_w3 < 640) _w3 = 640;
      HQMODE.autoStartW = _w3;
      try { console.log('hq: 拥塞降档 step=' + _ws + ' base=' + _wBase + ' -> ' + _w3 + ' 宽'); } catch (e3) { }
    }
  } catch (e2) { }
  try {
    // 2026-11-17（画质根因修复）：宽度**始终**下发（跟设备解码能力走），不再只在自动帧率时才发。
    // 否则手动帧率的设备永远停在服务端上次的宽度（平板 = 1920，放大 1.29 倍，画质差距修不掉）。
    if (Number(HQMODE.autoStartW) > 0) body.width = Math.round(HQMODE.autoStartW);
  } catch (e) { }
  // 2026-11-18：forcew 是**显式实验开关** —— 在所有夹取之后再覆盖一次 body.width。
  // 实测：caps(target.width) / device-profiles(_sp) / 页面记忆 三层会把它一路压回 1920，
  // 只改其中一层会退到下一层。这里放在"发出前最后一刻"，保证实验开关真的能用。
  try {
    var _fwv0 = Number(new URLSearchParams(location.search).get('forcew') || 0);
    if (_fwv0 >= 640) {
      body.width = Math.round(Math.min(_fwv0, PA_MAX_W));
      // 2026-11-19（当天实测踩到）：forcew 是**实验开关**，绝不允许落盘。
      // 现象：打开 ?forcew=2560 做能力验证 → 服务端把它当"手动改档"写进 product.config.json，
      // 之后所有设备默认都吃 2560（平板解不动）。实验开关必须自带 persist:false。
      body.persist = false;
    }
  } catch (e) { }
  // 2026-11-17（真机实验）：?forcew=2560 时把意图也告诉服务端，
  // 否则服务端会按"设备能力上限"把 2560 压回 1920，实验就做不成。
  try {
    var _fwv = Number(new URLSearchParams(location.search).get('forcew') || 0);
    if (_fwv >= 640) body.forceW = Math.round(_fwv);
  } catch (e) { }
  // 2026-11-17（换档不断流的体验层）：这次如果**真的会换档**（帧率或宽度与当前实际不同），
  // 先弹一句提示 —— 换档会重建编码器、画面冻结 1~2 秒（会话/解码器不会重协商，已实测），
  // 有这句话用户就不会以为"卡死了"。纯文案，失败也不影响链路。
  try {
    var _wNow = Number(HQMODE.effW) || 0;
    var _fNow = Number(HQMODE.effFps) || 0;
    var _willSwitch = (Number(body.fps) && _fNow && Number(body.fps) !== _fNow)
      || (Number(body.width) && _wNow && Number(body.width) !== _wNow);
    if (_willSwitch && typeof setNote === 'function') setNote('正在切换画质…（画面会停 1 秒左右）', 2600);
  } catch (e) { }

  // 2026-11-26【自动收敛 · 上报本机面板刷新率】：服务端自动升档（[auto-up]）原来只看"上屏帧率/丢帧/空档"
  // 和原生播放器才有的 decPix，网页端从来没报过设备能力，于是能把 2K 档一路升到 120fps（=491 Mpix/s），
  // 而手机面板只有 90Hz —— 多出来的帧既显示不了、又白吃码率和电。
  // 这里把 __devCap.hz（页面自己用 rAF 实测的刷新率）随改档请求发给服务端，服务端**只在自动升档**时用它
  // 夹"标准档"，手动档完全不受影响（用户选了 120 就还是 120，符合"手动档不被强制改"的宗旨）。
  try {
    var _hzDev = Number((window.__devCap && window.__devCap.hz) || 0);
    // 只认"标准面板档"，并把实测值吸附到最近一档（±12% 内）；tick 在负载下会抖出 232Hz 这种怪值，
    // 直接把怪值发给服务端会让"标准档"判定失真 —— 宁可这次不报，也不报错数。
    var _STD_HZ = [30, 60, 90, 120, 144, 165, 240];
    var _hzSnap = 0;
    for (var _hi = 0; _hi < _STD_HZ.length; _hi++) {
      var _hs = _STD_HZ[_hi];
      if (_hzDev >= 30 && Math.abs(_hzDev - _hs) / _hs < 0.12) _hzSnap = _hs;
    }
    if (_hzSnap > 0) body.maxFps = _hzSnap;
  } catch (eHz) { }

  var rj = null;
  try { rj = await (await fetch('/h264-quality', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json(); } catch (e) { }
  if (rj && rj.shared === true) _hqSay(rj.message || '当前与他人共享主路画质，这台设备的档位不会影响别人', '#ffb454');
  else if (rj && rj.ok === false) _hqSay('改档失败：' + String(rj.error || rj.message || '服务端拒绝'), '#ff6b6b');
  // 2026-11-17：超出这台设备硬解上限的档位会被服务端压回来，明确告诉用户（否则会以为点了没用）
  else if (rj && rj.capped === true) _hqSay('这台设备最高只能 ' + rj.width + ' 宽 ' + rj.fps + 'fps（硬件解码上限），已自动压回', '#ffb454');
  // 2026-11-17：像素率上限把帧率压下来时，说清楚原因（否则用户看到下拉框自己跳回 120 会以为坏了）
  else if (rj && rj.fpsCapped === true && rj.fpsCapTo > 0) _hqSay('这个分辨率下最高 ' + rj.fpsCapTo + 'fps（像素率上限：' + (rj.width || '') + ' 宽），已自动调整', '#ffb454');
  hqApply(await hqGet());
  if (typeof window.__hqPaintModeRow === 'function') { try { window.__hqPaintModeRow(); } catch (e) { } }
  return rj;
}
// 2026-11-29【档位在服务重启后会丢】：页面只在 boot 时调一次 hqApplyMode 上报档位，
// 而服务端重启/自愈时页面**不重载**、只重连 WS → 服务端 H264_MODE_AUTO 回到默认 true，
// 用户选的「全手动」静默变回「全自动」（现场：面板全手动，/h264-status mode=auto，
// 于是自动档按内容降帧、按像素率压码率 → 画面自己变）。这里暴露一个"重报一次"的入口，
// 由 WS 每次连接成功时调用；noPersist=true：只是回放偏好，绝不许写进 product.config.json。
try {
  window.__hqReassertMode = function () {
    try { hqApplyMode(HQMODE.autoFps, HQMODE.autoKbps, HQMODE.lastFps, HQMODE.lastKbps, true); } catch (e) { }
  };
} catch (e) { }
// 顶部数值显示里的画质标签（短）：[全自动] / [帧率自动] / [码率自动] / [手动]
function hqHudTag() {
  try {
    if (HQMODE.autoFrom && HQMODE.autoTo && HQMODE.autoTo < HQMODE.autoFrom && !HQMODE.autoFps) {
      return '[手动 ' + HQMODE.autoFrom + '→' + HQMODE.autoTo + ']';
    }
    if (HQMODE.autoFps && HQMODE.autoKbps) return '[全自动]';
    if (HQMODE.autoFps) return '[帧率自动]';
    if (HQMODE.autoKbps) return '[码率自动]';
    return '[手动]';
  } catch (e) { return ''; }
}
async function hqModeBoot() {
  try {
    hqModeLoad();
    // 2026-11-27【F46】：本地没固定过，但服务端按指纹记着 → 采纳（换入口/清缓存也不会丢）
    try {
      if (!HQMODE.pin && typeof paFp === "function") {
        const _pf = paFp();
        if (_pf) {
          const _pj = await (await fetch("/h264-quality?k=" + encodeURIComponent(KEY) + "&fp=" + encodeURIComponent(_pf), { cache: "no-store" })).json();
          if (_pj && _pj.pinMode) {
            const pm = _pj.pinMode;
            HQMODE.pin = true;
            HQMODE.autoFps = Number(pm.f) === 1;
            HQMODE.autoKbps = Number(pm.k) === 1;
            if (Number(pm.fps) > 0) HQMODE.lastFps = Number(pm.fps);
            if (Number(pm.kbps) > 0) HQMODE.lastKbps = Number(pm.kbps);
            try {
              localStorage.setItem("hqPin", "1");
              localStorage.setItem("hqAutoFps", HQMODE.autoFps ? "1" : "0");
              localStorage.setItem("hqAutoKbps", HQMODE.autoKbps ? "1" : "0");
              localStorage.setItem("hqFps", String(HQMODE.lastFps || 0));
              localStorage.setItem("hqKbps", String(HQMODE.lastKbps || 0));
            } catch (eS) { }
          }
        }
      }
    } catch (ePf) { }
    // 2026-11-16（P0-1）：起步档要用**终端解码能力**的结果，先等探测跑完（最多 1.2 秒）。
    // 探测本身就 500ms（量刷新率）+ 若干次 isConfigSupported，正常会在 1 秒内完成。
    try { if (typeof waitDevCap === 'function') await waitDevCap(1800); } catch (e) { }
    // 2026-11-18（配置权威）：**开机先以服务端为准**。
    // 以前客户端把自己 localStorage 的 hqFps/hqKbps 发上去 —— 用户手改配置文件后，
    // 客户端一连就把改动覆盖回去（"配置改了没反应"的又一条路径）。
    // 现在开机先读服务端当前值写回 localStorage，让配置成为唯一权威。
    try {
      const _q0 = await hqGet();
      if (_q0 && _q0.ok && Number(_q0.fps) > 0) {
        HQMODE.lastFps = Number(_q0.fps);
        if (Number(_q0.kbps) > 0) HQMODE.lastKbps = Number(_q0.kbps);
        try {
          localStorage.setItem('hqFps', String(HQMODE.lastFps));
          localStorage.setItem('hqKbps', String(HQMODE.lastKbps));
        } catch (e1) { }
      }
    } catch (e0) { }
    if (HQMODE.pin) {
      // 用户固定过：按固定的组合启动（可能是全自动、也可能是某几项自动）
      // 2026-11-18：这里**必须** noPersist=true —— 这是"回放历史偏好"，不是"用户此刻改档"。
      // 不加的话，服务端临时降档后的值会被当成用户选择写进 product.config.json 并永久生效。
      await hqApplyMode(HQMODE.autoFps, HQMODE.autoKbps, HQMODE.lastFps, HQMODE.lastKbps, true);
    } else {
      // 默认：全自动（每次打开都回到这个状态）
      HQMODE.autoFps = true; HQMODE.autoKbps = true;
      await hqApplyMode(true, true);
    }
    hqApply(await hqGet());
  } catch (e) { }
  try {
    setInterval(function () {
      hqGet().then(function (j) {
        hqApply(j);
        // 2026-11-16（P0-3）：服务端如果按"这台设备解码端没帧"把档位降了一档，
        // 这里跟着落下来（只降不升、60 秒最多一次），否则黑屏重连会一直循环。
        try { __hqFollowSrvProf(); } catch (e) { }
      });
    }, 8000);
  } catch (e) { }
}
// 2026-11-16（P0-3）：跟随服务端记住的档位上限（阶梯降级的结果）。
// 规则：① 只在"帧率自动"时动手 —— 用户手动选的档位永远不擅自改；② 只降不升；
//       ③ 每次改动至少间隔 60 秒（改档要重启编码器，代价很高，不能变成"降档风暴"）。
function __hqFollowSrvProf() {
  try {
    var p = HQMODE.srvProf;
    if (!p || HQMODE.autoFps !== true) return;
    var f = Number(p.fps) || 0, w = Number(p.w) || 0;
    if (!f && !w) return;
    var eff = Number(HQMODE.effFps) || 0;
    var effW = Number(HQMODE.autoStartW) || 0;
    var lowerF = (f > 0 && eff > 0 && f < eff);
    var lowerW = (w > 0 && effW > 0 && w < effW);
    if (!lowerF && !lowerW) return;
    var now = Date.now();
    if (now - (Number(HQMODE.srvProfAppliedAt) || 0) < 60000) return;
    HQMODE.srvProfAppliedAt = now;
    // 2026-11-27【F40】：原来写死 auto:true —— 会把服务端模式覆盖回「全自动」
    // （实测：切到帧率自动后又被这条请求翻回去，status 里两维度都变成 1）。改为按维度上报。
    // 2026-11-29：这是"自动跟随服务端档位"，**不是用户改档** → 必须 persist:false，
    // 否则会把运行时的临时降档写进 product.config.json（每次超载都会永久压低一档）。
    var b = { fps: lowerF ? f : (eff || f), auto: (!!HQMODE.autoFps && !!HQMODE.autoKbps), autoFps: !!HQMODE.autoFps, autoKbps: !!HQMODE.autoKbps, persist: false };
    if (lowerW) b.width = w;
    _hqSay('这台设备解码跟不上，自动降到 ' + (lowerW ? (w + '×') : '') + (b.fps || '') + '…', '#ffb454');
    try { console.log('devcap: 跟随服务端档位 → ' + (lowerW ? (w + 'x') : '') + b.fps + '@' + (Number(p.kbps) || '?')); } catch (e) { }
    fetch('/h264-quality', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(_qBody(b)) })
      .then(function (r) { return r.json(); }).then(function (j2) { hqApply(j2); }).catch(function () { });
  } catch (e) { }
}
try { setTimeout(function () { hqModeBoot(); }, 1800); } catch (e) { }

// 2026-11-10：WebCodecs 自研接收端（可选路径）。
// 目的：绕过浏览器 jitter buffer —— 它在零丢包/零抖动/速率匹配的情况下仍会缓慢膨胀，
// 且 jitterBufferTarget/playoutDelayHint 实测被 Chrome 无视，页面侧没有任何 API 能压住。
// 做法：RTCRtpScriptTransform 把 RTP 交给 Worker 自己解包 + VideoDecoder 解码 + Canvas 渲染。
// 不支持 RTCRtpScriptTransform 的老浏览器（部分旧 iOS）自动回退到原来的 <video> 路径。
// 2026-11-10：尝试启用 WebCodecs 接收端。receivers 刚创建时 track 可能还没绑，轮询几次。
function tryStartWC264(pc) {
  let tries = 0;
  const attempt = function () {
    tries++;
    try {
      if (WC264.on) return;
      const rxs = pc.getReceivers ? pc.getReceivers().filter(function (r) { return r.track && r.track.kind === 'video'; }) : [];
      if (rxs.length && WC264.start(pc, (window.__rtc264 && window.__rtc264.codec) || 'h264')) return;
    } catch (e) { }
    if (tries < 20) setTimeout(attempt, 100);
  };
  attempt();
}
// ---- 2026-11-11：展示节奏调度（frame pacing）--------------------------------
// 问题（已量化，见 screen-server 的 feedCad 与 diag 的 cad=）：
//   编码器产帧是**成簇**的 —— 本机实测 120fps 下相邻帧到达间隔 p50=5.2ms、p90=15.4ms、
//   max=52ms（理论 8.33ms）。而原来是"解码出一帧就立刻 drawImage"，于是 120Hz 屏上必然
//   出现"有的 vsync 挤两帧、有的空一帧" → 用户看到的那一点点**间断感**。
//   这也解释了为什么 240fps 反而更顺：帧更密，每个 vsync 都必有新帧。
// 做法：解码帧进小队列，按 worker 合成的**均匀时间戳**用 requestAnimationFrame 逐帧呈现。
//   成簇到达被缓成均匀播放；代价约 1~2 帧延迟（120fps 下 8~16ms）。
//   积压超上限丢最旧的（宁可跳帧也不能越拖越久）；连续欠载时把缓冲从 2 帧加到最多 4 帧。
// 第二版（2026-11-11 晚）：**不再依赖 worker 的合成时间戳**，直接按**实测到达速率**定呈现周期。
// 为什么改：第一版用合成时间戳当播放时钟，而它的步长来自 fpsHint；实测切档（120→90 自动降档）
// 时 worker 还按旧步长累加，播放时钟整体跑偏，只能靠"追上/对齐"硬纠正，纠正瞬间又造成新抖动
// （实测 240 个采样里 82 个是超长间隔）。到达速率本身就是内容帧率最可靠的来源，1 秒内自动跟随。
const PQ = { q: [], playing: false, raf: 0, drawn: 0, arrived: 0, under: 0, over: 0, periodUs: 8333, nextAt: 0, arrSum: 0, arrN: 0, lastArr: 0, di: [], lastDrawAt: 0, boost: 0, drawMs: 0,
  // 2026-11-12：**呈现循环的分账计数器**。查"解码 120 只画 95"时必须知道帧去哪了：
  //   ticks=rAF 次数、notDue=还没到呈现时刻、starveN=队列空（没东西可画）、
  //   skipN=被"按比例抽帧"静默丢掉、capDrop=队列超上限被动丢、rateN/rateAt=到达速率估计窗口
  ticks: 0, notDue: 0, starveN: 0, skipN: 0, capDrop: 0, rateN: 0, rateAt: 0, bufSince: 0 };
try { window.__pq = PQ; } catch (e) { }

// 2026-11-12（傍晚）：判断"浏览器是否把我们节流了"。
// 依据两条之一：页面不可见（document.hidden），或实测 rAF 明显低于稳定刷新率（<60%）。
// 为什么不能用"有没有画帧"来判断：节流时 rAF 本身就慢（1~30Hz），画不出帧是浏览器的行为，
// 不是链路坏了；把它当停摆会触发重建接收端 + 自动降档，反而把好好的流打断。
function _pqThrottled() {
  try {
    if (typeof document !== 'undefined' && document && document.hidden) return true;
    if (typeof _rafHz === 'number' && _rafHz > 0 && typeof _dispRate === 'number' && _dispRate >= 60) {
      return _rafHz < _dispRate * 0.6;
    }
  } catch (e) { }
  return false;
}

function pqStop() {
  const q = PQ.q;
  PQ.q = [];
  for (let i = 0; i < q.length; i++) { try { q[i].frame.close(); } catch (e) { } }
  PQ.playing = false; PQ.nextAt = 0; PQ.lastDrawAt = 0;
  if (PQ.raf) { try { cancelAnimationFrame(PQ.raf); } catch (e) { } try { clearTimeout(PQ.raf); } catch (e) { } PQ.raf = 0; }
}

// 缓冲延迟：2 个帧周期，夹在 [10ms, 45ms]。按时间而非帧数 ——
// 固定 2 帧的缓冲在 120fps 是 16.7ms（刚好）、30fps 变成 66ms（延迟白白翻四倍）。
// boost 是欠载时自动加深的补偿（弱网/弱机），上限 +2 帧。
function pqDelayMs(periodUs) {
  const us = periodUs * (2 + Math.max(0, Math.min(2, PQ.boost)));
  return Math.max(10, Math.min(60, us / 1000));
}

function pqSchedule() {
  if (PQ.raf) return;
  // 2026-11-13 v2.0：小窗 / 画中画里页面可能是 hidden —— 浏览器会把 rAF 降到 1Hz 甚至停掉，
  // 画面就冻住（今天实测过的那类"小窗里不动"）。hidden 时改用 setTimeout 兜底驱动，
  // 16ms ≈ 60fps；只有小窗模式会走这条，正常前台仍是 rAF（保持和 vsync 对齐）。
  var hidden = false;
  try { hidden = !!(typeof document !== 'undefined' && document && document.hidden); } catch (e) { }
  try {
    if (hidden) {
      PQ.raf = setTimeout(function () {
        PQ.raf = 0;
        try { pqTick(performance.now()); } catch (e) { }
      }, 16);
    } else {
      PQ.raf = requestAnimationFrame(pqTick);
    }
  } catch (e) { }
}

// 2026-11-12：**端到端跟手度探针**（用户反馈"画面不跟手"）。
// 量的是"手指按下/拖动"到"之后画出的第 2 帧"的时间 —— 这才是用户真实感受到的延迟：
// 触屏上报 + 服务端应用输入 + 编码 + 传输 + 解码 + 呈现，全部包含在内。
// 只统计每个动作一次（同一段拖动不重复计）。
try {
  window.addEventListener('pointerdown', function () { PQ.touchAt = performance.now(); PQ.touchSkip = 0; }, { passive: true });
  window.addEventListener('pointermove', function () {
    // 拖动：每 200ms 取一次样本，避免高频事件把数组刷爆
    if (!PQ.touchAt || performance.now() - PQ.touchAt > 200) { PQ.touchAt = performance.now(); PQ.touchSkip = 0; }
  }, { passive: true });
} catch (e) { }

function pqPush(frame, ts) {
  const w = window.__wc264;
  if (!w || !w.canvas || !w.ctx) { try { frame.close(); } catch (e) { } return; }
  const now = performance.now();
  // 2026-11-12：**内容帧率估计改为"窗口内到达帧数 / 窗口时长"**。
  //
  // 原来用"相邻帧到达间隔的 EMA"，看起来更直接，实测却是**错得最厉害**的地方：
  // 解码帧是**成簇**到达的（同一个解码批次两三帧几乎同时 postMessage 出来），
  // 于是相邻间隔一半是 <0.3ms（被 d>0.3 这个下限过滤掉、根本不计入），另一半是 16~30ms，
  // EMA 只往大间隔收敛 —— 实测 120fps 被估成 **80fps（periodUs=12.47ms）**。
  // 后果（线上与离线都能复现）：调度器按 12.5ms 排帧 → 每秒只画 80 帧 →
  // 队列一路涨到我们自己的 8 帧安全上限 → **32% 的帧被自己丢掉**：
  // diag 分账 = arr=3780 drew=2465 超限=1223 未到点=4730，画/解只有 65%。
  //
  // 窗口计数对"成簇"和"偶发断档"都无偏（断档期间没送达的帧会在断档结束时成批补上），
  // 1 秒窗口 + 半衰平滑，切档后 1~2 秒跟上。
  if (!PQ.rateAt) { PQ.rateAt = now; PQ.rateN = 0; } else { PQ.rateN++; }
  const _rdt = now - PQ.rateAt;
  if (_rdt >= 1000) {
    const _fps = (PQ.rateN * 1000) / _rdt;
    if (_fps >= 5 && _fps <= 500) {
      const _us = Math.max(1000, Math.min(200000, 1e6 / _fps));
      PQ.periodUs = PQ.periodUs * 0.5 + _us * 0.5;
    }
    PQ.rateAt = now;
    PQ.rateN = 0;
  }
  PQ.lastArr = now;
  // 2026-11-12（傍晚）：**先判断"是不是浏览器把我们节流了"**。
  //
  // 线上实测（120fps 真机压测）：手机屏幕变暗/切后台时浏览器把 rAF 降到 1~30Hz，
  // 于是"超过 1 秒没画过"每隔 1.18 秒就触发一次 → 停摆计数成串 → 一分钟内 3 次雪崩
  // → rtc264Retry('avalanche') 重建接收端 → **编码器重启 + 页面自动降档到 90fps**。
  // 一次客户端节流被放大成整段质量下降，这是设计缺陷：**不是我们的链路坏了**。
  // 现在区分三种情况：
  //   ① 节流（document.hidden 或实测 rAF 低于稳定刷新率的 60%）→ 只记数，不动任何自愈；
  //   ② 有帧但画不出来（队列非空）→ 真·呈现停摆 → 重锚 + 计数；
  //   ③ 队列空（没帧可画）→ 断流（网络/编码器），只记数，不重锚不重建。
  PQ.throttled = _pqThrottled();
  if (PQ.lastDrawAt && (now - PQ.lastDrawAt) > 1000) {
    if (PQ.throttled) {
      PQ.thrGaps = (PQ.thrGaps || 0) + 1;
      PQ.lastDrawAt = now;    // 同一段节流只记一次，别每帧刷
    } else if (PQ.q.length >= 1) {
      // 真·呈现停摆：有帧却画不出来 → 重锚（原来的逻辑）
      PQ.playing = false;
      PQ.nextAt = 0;
      PQ.emptySince = 0;
      PQ.stalls = (PQ.stalls || 0) + 1;
      PQ.stallGaps = PQ.stallGaps || [];
      PQ.stallGaps.push(Math.round(now - PQ.lastDrawAt));
      if (PQ.stallGaps.length > 12) PQ.stallGaps.shift();
      console.log('[pq] 呈现停摆 ' + Math.round(now - PQ.lastDrawAt) + 'ms，强制重锚');
    } else {
      // 断流：队列空，没东西可画。不是呈现层的问题，只记数并重置计时，避免误判雪崩。
      PQ.starveLong = (PQ.starveLong || 0) + 1;
      PQ.lastDrawAt = now;
    }
  }
  // 2026-11-12（画质压测后加）：**缓冲雪崩看门狗**。
  // 压测实测：120fps 档跑两分钟后 解=0 画=0、缓冲估到 1.5 秒 → 7.8 秒，画面彻底定住且不恢复。
  // 300ms 那条自愈不够用：它只重锚，积压的帧还在、解码器继续灌，于是"重锚→又堆满→再重锚"循环。
  // 升级为：① 停摆超 2.5 秒 → 丢掉所有旧帧只留最新（把延迟强制拉回当前）；
  //        ② 一分钟内连续 3 次 → 判定接收端不可用，整条重建（rtc264Retry）；
  //        ③ 计数进 diag（avalanches=），以后能直接看还发不发生。
  // 2026-11-12 追加：只在**真的有问题**时才动它 —— 节流期间不记；队列空（断流）不记。
  if (!PQ.throttled && PQ.lastDrawAt && (now - PQ.lastDrawAt) > 2500 && PQ.q.length >= 1) {
    PQ.avalanches = (PQ.avalanches || 0) + 1;
    if (!PQ.firstAvalancheAt || now - PQ.firstAvalancheAt > 60000) PQ.firstAvalancheAt = now;
    while (PQ.q.length > 1) {
      const old2 = PQ.q.shift();
      PQ.over++;
      try { old2.close(); } catch (e) { }
    }
    PQ.playing = false;
    PQ.nextAt = 0;
    PQ.emptySince = 0;
    console.log('[pq] 缓冲雪崩（第 ' + PQ.avalanches + ' 次，停摆 ' + Math.round(now - PQ.lastDrawAt) + 'ms），丢旧帧重锚');
    if (PQ.avalanches >= 3) {
      PQ.avalanches = 0;
      PQ.firstAvalancheAt = 0;
      console.log('[pq] 一分钟内连续 3 次雪崩 → 重建接收端');
      try { rtc264Retry('avalanche'); } catch (e) { }
    }
  }
  PQ.q.push(frame);
  PQ.arrived++;   // 到达计数（= 解码帧率）。HUD 用它算"流有多少帧"，不拿画到屏幕的帧数冒充
  // 安全上限：积压太多说明播放侧跟不上（例如页面切后台），丢最旧的，别让延迟无上限增长。
  // 2026-11-12：8 → 5。120fps 内容 + 120Hz 屏时，每一帧都只能靠一个 vsync 画，
  // 队列深到 8 帧意味着**多背 66ms 延迟**；实测 buf 常年在 2~10ms，说明平时根本用不到这么深，
  // 只有解码成批输出时才短暂堆几帧 —— 5 帧（约 42ms）足够吸收，且丢帧时刻更早、延迟更低。
  while (PQ.q.length > 5) {
    const old = PQ.q.shift();
    PQ.over++;
    PQ.capDrop++;
    try { old.close(); } catch (e) { }
  }
  pqSchedule();
}

function pqTick() {
  PQ.raf = 0;
  PQ.ticks++;
  const w = window.__wc264;
  if (!w || !w.canvas || !w.ctx) { pqStop(); return; }
  const q = PQ.q;
  const now = performance.now();
  // 注意单位：periodUs 是**微秒**（来自到达间隔统计），performance.now() 是**毫秒**。
  // 这里统一换成毫秒再用，否则 nextAt 会被一次加进 8333ms，表现就是"画两帧后彻底不动"。
  // 2026-11-12：呈现周期取「内容周期」与「屏幕周期」的**较大者**。
  // 手机上常见的是屏幕 60Hz + 内容 120fps：原来仍按 8.3ms 排，但 rAF 只给 16.7ms，
  // 结果队列积压、随机丢帧（PQ.over 一直涨），观感就是细微不均匀。
  // 按较大者排 = 主动按屏幕能力**均匀抽帧**，队列保持浅、不丢、节奏稳。
  // 用**稳定后的屏幕频率**（_dispRate），不要用瞬时 _rafHz——
  // APK 的 WebView 实测 rAF 在 77~120 之间乱跳，直接用瞬时值会让周期忽长忽短。
  const _rHz = (typeof _dispRate === 'number' && _dispRate > 20) ? _dispRate : 60;
  const _dispMs = 1000 / _rHz;
  const periodMs = Math.max(PQ.periodUs / 1000, _dispMs);
  if (!PQ.playing) { PQ.nextAt = now + pqDelayMs(PQ.periodUs); PQ.playing = true; PQ.emptySince = 0; }
  if (!q.length) {
    // 队列空：**短暂**空（不到 2 个周期）保持节奏继续等，别重锚 ——
    // 低帧率下来不及攒帧，一空就重锚会每帧多等一个 delay，节奏被打断
    // （离线实测：30fps 容差内只有 50%、p90 出现 58ms 的翻倍间隔）。
    // 真断流（超过 2 个周期）才重置，等重新攒够缓冲再播。
    PQ.starveN++;
    if (!PQ.emptySince) PQ.emptySince = now;
    else if (now - PQ.emptySince > periodMs * 2) { PQ.playing = false; PQ.emptySince = 0; PQ.under++; }
    PQ.starved = true;
    pqSchedule();
    return;
  }
  PQ.emptySince = 0;
  // 2026-11-12（v2）：内容帧率 ≥ 屏幕帧率时（常见：120fps 内容 + 120Hz 屏），
  // **每个 rAF 就该画一帧**，不再做"到点没到点"的判断。
  //
  // 为什么：那个 judgement 依赖 nextAt 的累加，一旦因为周期估计跳动/丢帧而漂到未来，
  // 就会出现 diag 里那种「解=120 画=0/17」—— 解码满、屏幕满，但我们自己在空转。
  // 用户实测显示只有 ~100 而不是 120，主要就是这里少画了。
  const _cMs = PQ.periodUs / 1000;
  // 2026-11-12：容差改成**相对**屏幕周期（原来绝对 1.2ms：240fps 内容 + 240Hz 屏时
  // _cMs=5.4 而 _dispMs=4.17，差 1.23ms 就被判成"内容比屏幕慢"→ 走排程 → rAF 粒度
  // 4.17ms 下 5.4ms 的周期实际变成"隔一个 tick 才画"= 8.34ms，240fps 档掉到 147fps）。
  const _everyTick = _cMs <= (_dispMs * 1.45 + 0.8);
  // 2026-11-12：**队列深了就立刻消耗**（不排程）。
  // 起因（离线实测 240fps 档）：内容 199 帧/秒、按到达速率估出来的周期只有 185 帧/秒，
  // 排程永远是"慢一点点"→ 队列涨到 8 帧上限 → 4 秒里自己丢了 196 帧（画出只剩 150/s）。
  // 规则：队列深过 3 帧 = 我们落后了，这一拍不等排程，直接画（靠 rAF 上限自然限速），
  // 排程逻辑只在"队列很浅"时才用来控制节奏。
  const _deep = PQ.q.length > 3;
  if (!_everyTick && !_deep && now + 0.4 < PQ.nextAt) { PQ.notDue++; pqSchedule(); return; }   // 还没到点：保持当前画面，不重画
  // 落后超过 2 个周期（切后台/卡顿回来）→ 直接对齐，不做"追赶播放"：
  // 追赶会连着吐出几帧，反而更抖。
  if (now - PQ.nextAt > periodMs * 2) PQ.nextAt = now;
  // 2026-11-12：内容帧率高于屏幕时（如 60Hz 屏播 120fps），**按比例均匀抽帧**：
  // 一次呈现之间该跳过几帧就算几帧，直接丢掉；否则队列会一路涨到上限再被动丢，
  // 丢的时刻不均匀，观感就是细微卡顿。
  const _contentMs = PQ.periodUs / 1000;
  const _skip = Math.max(0, Math.round(periodMs / Math.max(0.5, _contentMs)) - 1);
  for (let i = 0; i < _skip && q.length > 1; i++) {
    const sk = q.shift();
    PQ.skipN++;
    try { sk.close(); } catch (e) { }
  }
  // 2026-11-12（v5）：**每个 vsync 画最新的那一帧，而不是最旧的**。
  //
  // 实测（画质压测 + 用户反馈"画面很不连贯"）：帧是**成簇到达**的
  // （到达间隔 p90 15.4ms，理想 8.3ms），有时两三帧一起来、有时空一拍。
  // 原来取最旧的帧画，簇里多出来的就被积压逻辑丢掉；而空拍时又没东西可画 →
  // 结果"画出帧数"只有解码帧数的 65~80%，观感就是一卡一卡。
  //
  // 屏幕一次刷新只能显示一帧，所以**最新的那帧永远是最该显示的**：
  // 每次 rAF 取队尾，把中间的全关掉。这样每个 vsync 都有新内容，簇不再造成丢帧。
  // 2026-11-13 灰度（?pacer=cadence）——**显示节拍锁定**。
  // 离线模型（release-tools/pacer-cadence.mjs）实测：120Hz 屏上 60fps 内容从「容差内 72%」
  // 提到「节拍严格度 99%」，30fps 从 76% → 97%，间隔 p50/p90 都等于 step×屏幕周期。
  // 思路：节拍不匀的根因不是"没缓冲"，而是**用到达间隔估周期 + 到达驱动**——内容一成簇，
  // 估出来的周期就抖，于是"该画时没到（空拍）/ 堆满了丢（超限）"。
  // 这里改成：按「屏幕周期的整数倍」锁相位（step = round(内容周期/屏幕周期)），
  // 每格到点就取**最新已到达的那帧**，没到就保持上一帧，**宁可少画一帧也不打乱相位**。
  // 默认关闭：PQ.cad 为 false 时这段什么也不做，旧逻辑一行未改。
  try {
    if (PQ.cad == null) {
      let _on = false;
      try { _on = new URLSearchParams(location.search).get('pacer') === 'cadence'; } catch (e0) { }
      if (!_on) PQ.cad = false;
      else {
        const _hz = (typeof _dispRate === 'number' && _dispRate > 20) ? _dispRate : 60;
        const _step = Math.max(1, Math.round((PQ.periodUs / 1000) / (1000 / _hz)));
        PQ.cad = { step: _step, ms: _step * (1000 / _hz), next: 0 };
        try { console.log('pacer: cadence 模式 step=' + _step + ' 节拍=' + PQ.cad.ms.toFixed(2) + 'ms 屏幕=' + _hz + 'Hz'); } catch (e1) { }
      }
    }
    if (PQ.cad) {
      const C = PQ.cad;
      if (!C.next) C.next = now + C.ms;
      // 还没到这一格：保持当前画面，绝不打乱相位
      if (now + 0.4 < C.next) { PQ.notDue++; pqSchedule(); return; }
      // 帧没到：同样保持，不重锚（重锚会打乱节拍，这正是旧逻辑的病根之一）
      if (!q.length) { PQ.starveN++; PQ.starved = true; pqSchedule(); return; }
      // 到点：只留**最新**那一帧，中间的全关掉（成簇时跳帧不影响节拍）
      while (q.length > 1) { try { q.shift().close(); } catch (e2) { } PQ.skipN++; }
      C.next += C.ms;
      if (now - C.next > C.ms * 2) C.next = now + C.ms;   // 长时间停摆（切后台）后重锚
    }
  } catch (e) { }
  const f = q.shift();   // 2026-11-12 回滚：试过"每个 vsync 取最新帧"，离线测试把 120Hz/120fps 从 120/s 打掉一半，退回原逻辑，改法待重做。
  PQ.lastDrawAt = now;
  // 跟手度结算：触摸后画出的第 2 帧作为样本（第 1 帧多半还是触摸前的旧内容）
  try {
    if (PQ.touchAt) {
      PQ.touchSkip = (PQ.touchSkip || 0) + 1;
      if (PQ.touchSkip >= 2) {
        const _vis = now - PQ.touchAt;
        if (_vis >= 0 && _vis < 3000) {
          PQ.touchVis = PQ.touchVis || [];
          PQ.touchVis.push(Math.round(_vis));
          if (PQ.touchVis.length > 40) PQ.touchVis.shift();
        }
        PQ.touchAt = 0; PQ.touchSkip = 0;
      }
    }
  } catch (e) { }
  const _drawT0 = performance.now();
  try {
    const c = w.canvas, x = w.ctx;
    if (c.width !== f.displayWidth || c.height !== f.displayHeight) { c.width = f.displayWidth; c.height = f.displayHeight; }
    x.drawImage(f, 0, 0);
    w.frames++; w.lastFrameAt = Date.now();
    // 出帧 = 活着：清连续失败计数并解除冷却（看门狗逻辑不变，改由调度器在呈现时更新）
    if (w.restarts) w.restarts = 0;
    w.gaveUp = false;
    PQ.drawn++;
    // 呈现间隔采样（最近 240 个）：这是"画得匀不匀"的客观证据
    try {
      const _pd = performance.now();
      if (PQ.lastDrawAt) {
        const _pi = _pd - PQ.lastDrawAt;
        if (_pi > 0 && _pi < 500) { PQ.di.push(Math.round(_pi * 10) / 10); if (PQ.di.length > 240) PQ.di.shift(); }
      }
      PQ.lastDrawAt = _pd;
      // 2026-11-11：记录**每帧绘制耗时**（EMA）。这是区分两种"只画 60"的关键：
      //   · 耗时 ~1-2ms 且 raf=60  → 是浏览器/屏幕只给 60Hz，与我们无关；
      //   · 耗时 ~8-16ms 且 raf=60 → 是我们画得太重，Chrome 把合成降到 60Hz（rAF 跟着降）。
      try { const _dm = _pd - _drawT0; PQ.drawMs = PQ.drawMs ? (PQ.drawMs * 0.9 + _dm * 0.1) : _dm; } catch (e) { }
    } catch (e) { }
  } catch (e) { }
  try { f.close(); } catch (e) { }
  // 2026-11-11：排下一帧的时刻。
  // ① 欠载过（队列空过）→ 从**现在重新起算一个完整周期**：此时 nextAt 已经落后，
  //    若还按"最小间隔 0.6 周期"排就会提前，30fps 下变成 5 tick 而不是 8 tick
  //    （离线实测容差内只有 2%）。
  // ② 没欠载 → 正常 +1 周期，但禁止累积欠账：一旦某次晚了几毫秒，欠账会让接下来
  //    连续几个 rAF 都"到点"→ 出现 4.17ms 连发（离线实测 90fps 下 83 个过挤间隔）。
  if (PQ.starved) { PQ.nextAt = now + periodMs; PQ.starved = false; }
  else PQ.nextAt = Math.max(PQ.nextAt + periodMs, now + periodMs * 0.6);
  // 欠载时自动加深缓冲（上限 +2 帧），减少后续空 vsync；恢复顺畅后不自动回退，避免振荡
  if (!PQ.q.length) {
    const t = Date.now();
    if (t - (PQ.lastUnderAt || 0) > 1500) { PQ.lastUnderAt = t; if (PQ.boost < 2) PQ.boost++; }
  }
  pqSchedule();
}

// 2026-11-11：worker 的合成时间戳步长 = 1/fpsHint，但它只在 start() 时同步过一次。
// 帧率一改（本机设置面板 / 另一台设备改共享主路 / 服务端自动降档），worker 还按旧步长
// 累加时间戳 → 播放时钟和实际到达速度对不上 → 队列堆积、丢帧（实测 30→60fps 时
// 播放时钟只有一半速度，240 个采样里 82 个是超长间隔）。
// 这里每 5 秒校准一次（一个小 GET），任何来源的帧率变化都能在 5 秒内跟上。
let _fpsSyncAt = 0, _fpsSyncLast = 0;
setInterval(function () {
  const w = window.__wc264;
  if (!w || !w.on || !w.worker) return;
  const now = Date.now();
  if (now - _fpsSyncAt < 5000) return;
  _fpsSyncAt = now;
  try {
    fetch('/h264-quality', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (j) {
      if (!j || !j.fps) return;
      const f = Number(j.fps);
      if (!(f > 0) || f === _fpsSyncLast) return;
      _fpsSyncLast = f;
      try { if (w.worker) w.worker.postMessage({ type: 'fps', fps: f }); } catch (e) { }
    }).catch(function () { });
  } catch (e) { }
}, 1000);

// 2026-11-11：手机端**真实刷新节奏**探针。
// 用途：用户报"解码 120 但屏幕只画 60"时，一锤定音区分两种情况：
//   · raf=60  → 浏览器/系统只给了 60Hz（屏幕刷新率设置、Chrome 限制），与我们无关；
//   · raf=120 而 drawn=60 → 是我们渲染太重（画布 drawImage + 合成）跟不上。
// 只做计数，代价可忽略；随 [wc264-diag] 每 30 秒上报一次。
let _rafCount = 0, _rafHz = 0, _rafLastAt = performance.now();
// 2026-11-12：**稳定后的屏幕刷新率**，给调度器用（pqTick 不再直接用瞬时 _rafHz）。
//
// 为什么需要：APK 的 WebView 实测 rAF 在 77~120Hz 之间乱跳（系统在不同显示模式间抖），
// 而调度器的呈现周期直接取瞬时值 → 周期一会儿 8.3ms 一会儿 12.9ms，
// 结果 over=101 under=127（一会被迫丢帧、一会饿死），观感就是"不稳定"。
//
// 做法：量化到常见档位 + 滞后确认（连续 3 秒稳定在新档位才切），避免来回抖。
let _dispRate = 60;
let _dispCand = 0, _dispCandCount = 0;
const _RATE_BUCKETS = [60, 72, 90, 120, 144, 165, 240];
function _quantizeRate(hz) {
  let best = _RATE_BUCKETS[0], bd = 1e9;
  for (let i = 0; i < _RATE_BUCKETS.length; i++) {
    const d = Math.abs(_RATE_BUCKETS[i] - hz);
    if (d < bd) { bd = d; best = _RATE_BUCKETS[i]; }
  }
  return best;
}
(function rafProbe() {
  // 最近 8 秒的 rAF 采样。用**最高值**当作"屏幕能力上限"，而不是平均值：
  // APK 实测 rAF 在 60~120 之间来回切（系统省电策略），平均会落到 ~91Hz，
  // 平均/直接量化都会把目标定成 90，于是"屏幕明明 120 却只画 90"。
  // 取最高值 = 按屏幕真实能力排；只有当系统**持续**压低（8 秒内最高也只有 60）
  // 才真的降档，避免被短暂降频误伤。
  const _ring = [];
  function tick() {
    _rafCount++;
    const n = performance.now();
    if (n - _rafLastAt >= 1000) {
      _rafHz = Math.round(_rafCount * 1000 / (n - _rafLastAt));
      _rafCount = 0; _rafLastAt = n;
      _ring.push(_rafHz);
      if (_ring.length > 8) _ring.shift();
      let cap = 0;
      for (let i = 0; i < _ring.length; i++) if (_ring[i] > cap) cap = _ring[i];
      const q = _quantizeRate(cap);
      // 滞后：同一个量化档位连续 3 次（≈3 秒）才真正切换
      if (q === _dispRate) { _dispCand = 0; _dispCandCount = 0; }
      else if (q === _dispCand) {
        _dispCandCount++;
        if (_dispCandCount >= 3) { _dispRate = q; _dispCand = 0; _dispCandCount = 0; }
      } else { _dispCand = q; _dispCandCount = 1; }
    }
    try { requestAnimationFrame(tick); } catch (e) { }
  }
  try { requestAnimationFrame(tick); } catch (e) { }
})();

// 2026-11-11：两个排查/突破用的 URL 开关（不改任何现有 UI）
//
// ① ?fs=1 —— 首次触摸自动进全屏。
//    Chrome on Android 对普通标签页常把合成钉在 60Hz；全屏（尤其接近视频播放的形态）
//    才可能放开到屏幕原生刷新率。全屏本身对远控也是体验提升（面积更大、藏掉浏览器栏）。
// ② ?wc=0 —— 强制走浏览器 <video> 解码，而不是 WebCodecs + canvas。
//    用来判断"限制来自 canvas 合成"还是"屏幕/浏览器整体"：
//    如果 <video> 能到 120Hz 而 canvas 只有 60Hz，那就说明有得绕。
(function () {
  try {
    if (!/[?&]fs=1(&|$)/.test(location.search)) return;
    let tries = 0;
    window.__paFsTries = 0;
    window.__paFsErr = '';
    const cleanup = function () {
      try { document.removeEventListener('pointerdown', go, true); } catch (e) { }
      try { document.removeEventListener('touchend', go, true); } catch (e) { }
    };
    const go = function () {
      if (document.fullscreenElement) { window.__paFsTries = tries; cleanup(); return; }
      tries++;
      window.__paFsTries = tries;
      try {
        const el = document.documentElement;
        if (!el.requestFullscreen) { window.__paFsErr = 'no-api'; return; }
        const p = el.requestFullscreen();
        if (p && p.catch) p.catch(function (e) { window.__paFsErr = String((e && e.name) || e); });
      } catch (e) { window.__paFsErr = String((e && e.message) || e); }
      try { if (screen.orientation && screen.orientation.lock) screen.orientation.lock('landscape').catch(function () { }); } catch (e) { }
    };
    // 2026-11-11：**每次点击都重试**，直到真的进了全屏才解绑。
    // 原来只试一次就解绑 —— 第一次点击如果因为"没有用户手势/被页面 preventDefault"被拒，
    // 后面就再也不会有反应，从日志里只能看到 全屏=0，无法判断是没点到还是被拒。
    document.addEventListener('pointerdown', go, true);
    document.addEventListener('touchend', go, true);
  } catch (e) { }
})();

const WC264 = {
  on: false, worker: null, canvas: null, ctx: null, stats: null, frames: 0,
  // 2026-11-11：初值给"现在"，不要给 0。
  // 看门狗的外层条件是 lastFrameAt 存在；给 0 的话，**不支持 WebCodecs 的浏览器永远进不去**
  // 那段逻辑，连"浏览器解码这条兜底路也死了"的检测都没有 —— 那才是真的没人管。
  lastFrameAt: Date.now(), lastErr: "",
  // 2026-11-10：卡死自愈用。gaveUp=彻底放弃（回退 <video>）；restarts=已经重建过几次接收端。
  gaveUp: false, restarts: 0, restarting: false,
  supported() {
    try {
      // 2026-11-11：?wc=0 强制走浏览器 <video> 解码路径（A/B 实验用）。
      // 目的：如果 <video> 那条路在手机上能拿到 120Hz 合成而 canvas 只有 60Hz，
      // 就说明限制来自"canvas 合成"而不是屏幕，我们就有办法绕。
      if (/[?&]wc=0(&|$)/.test(location.search)) return false;
      return typeof RTCRtpScriptTransform !== "undefined" && typeof VideoDecoder !== "undefined";
    } catch (e) { return false; }
  },
  start(pc, codec) {
    if (this.on || !pc) return false;
    if (!this.supported()) { this.lastErr = "no-rtp-tf"; return false; }
    this.lastErr = "";
    this.codec = (codec === "hevc") ? "hevc" : "h264";
    this.hevcFallbackDone = false;
    this.restarting = false;
    try {
      const rxs = pc.getReceivers ? pc.getReceivers().filter(function (r) { return r.track && r.track.kind === "video"; }) : [];
      if (!rxs.length) { this.lastErr = "no-video-receiver"; return false; }
      const w = new Worker("/wc264-worker.js");
      const self_ = this;
      w.onmessage = function (e) { self_.onMsg(e.data); };
      w.onerror = function (e) { self_.lastErr = "worker:" + (e && e.message); };
      // 2026-11-12 HEVC P1：把这次会话的 codec 告诉 worker。必须在 transform 挂上之前发，
      // 保证第一帧编码帧到达时 worker 已经知道该按 H.264 还是 H.265 切 NAL/建解码器。
      try { w.postMessage({ type: "codec", codec: this.codec }); } catch (e) { }
      for (let i = 0; i < rxs.length; i++) { rxs[i].transform = new RTCRtpScriptTransform(w); }
      this.worker = w;
      // 告诉 Worker 当前的编码帧率：合成时间戳和"时间戳跳档=缺帧"的判定都要用它。
      // 注意 H264_FPS 这个变量在页面里**并不存在**（历史遗留，typeof 永远 undefined），
      // 所以以前一直按 60 在算 —— 90fps 的流上，缺口判定和帧间隔全错。现在直接问服务端要。
      try {
        w.postMessage({ type: "fps", fps: 60 });
        fetch('/h264-quality?k=' + encodeURIComponent(KEY), { cache: 'no-store' })
          .then(function (r) { return r.json(); })
          .then(function (j) { if (j && j.fps) { try { w.postMessage({ type: "fps", fps: Number(j.fps) }); } catch (e0) { } } })
          .catch(function () { });
      } catch (e) { }
      let c = document.getElementById("wc264c");
      if (!c) {
        c = document.createElement("canvas");
        c.id = "wc264c";
        // 2026-11-10：必须加 object-fit（contain 或 cover）。
        // 原来只有 width:100%;height:100%，canvas 会被拉伸铺满（变形），
        // 而 <video> 一直是 contain（保持比例+黑边），坐标映射也按 contain 算 ——
        // 两者不一致就是"触屏有偏移"和"画面显示不一样"的直接原因。
        // 2026-11-18：跟随用户的「铺满/完整」选择（paFill），否则重连后铺满会被重置回 contain。
        c.style.cssText = "position:absolute;inset:0;width:100%;height:100%;object-fit:"
          + paFitMode()
          + ";background:#000;display:block;z-index:3;";
        const st = document.getElementById("stage") || document.body;
        st.appendChild(c);
      }
      c.style.display = "block";
      // 2026-11-13：画布接管后不再显示 <video>（否则空视频会露出巨大的播放按钮）。
      try { hideVideoPlaceholder(); } catch (e) { }
      this.canvas = c;
      // 2026-11-13（"屏幕上有彩色横条闪烁、截图和录屏却抓不到"的根因）：
      // 原来这里是 getContext("2d", { alpha: false, desynchronized: true })。
      // desynchronized:true 就是"低延迟画布"：它**允许浏览器不等垂直同步就提交画布**，
      // 也就是允许撕裂（tearing）。手机 60Hz 屏 + 60fps 流一旦相位漂了，屏幕上就会出现
      // 一条**会来回跳动的横向撕裂带**；带子两侧分别是上一帧和这一帧，颜色不同 → 看着就是
      // "彩色横条在闪"。而截图/录屏读的是**完整的一帧缓冲**，所以永远抓不到；
      // 也跟分辨率/码率无关（降 2560→1920 没变化），流畅模式走 img/video 不经过这块画布，所以正常。
      // 去掉 desynchronized 后由合成器按 vsync 提交，代价约 0~16ms 延迟，换来不撕裂。
      // **不要为了省延迟再把它加回来**——那会把上面的现象带回来。
      this.ctx = c.getContext("2d", { alpha: false });
      this.on = true;
      // 2026-11-11（关键修正）：重建接收端之后必须把"上一次出帧时间"重置到现在。
      // 原来没重置 → 看门狗拿着**重建前**的旧时间戳，1.2 秒后立刻又判"还在卡"，
      // 3 次重建名额在约 5 秒内烧光 → 过早 gaveUp → 之后只能整页重连才恢复。
      // 这就是"画面静止 + 不停重新连接"的直接成因。
      this.lastFrameAt = Date.now();
      // 2026-11-12 HEVC P1：新接收端已接管（画布沿用旧的那一块），回落保留帧的窗口到此结束
      try { if (window.__rtc264) window.__rtc264.keepFrameUntil = 0; } catch (e) { }
      this.frames = 0;
      this.stats = null;
      this._lastDec = undefined;
      this._lastRtp = undefined;
      this._vidFramesLast = undefined;
      this._vidStallSince = 0;
      setStat("WebCodecs 接收端已启用");
      return true;
    } catch (e) {
      this.lastErr = String((e && e.message) || e);
      this.stop();
      return false;
    }
  },
  onMsg(m) {
    if (!m) return;
    if (m.type === "frame") {
      // 2026-11-11：不再"一到就画" —— 交给展示节奏调度（见 PQ 上方注释）。
      pqPush(m.frame, m.ts);
    } else if (m.type === "stats") {
      this.stats = m.stats;
    } else if (m.type === "reconfig") {
      // 2026-11-10：编码器换了参数集（切分辨率/切窗口/崩溃重启），Worker 正在重建解码器。
      // 这里只记一笔，画布保留最后一帧（比黑屏好看），新解码器配置好后第一帧就会覆盖它。
      this.cfg = m.cfg; this.spsChanges = m.spsChanges;
      try { console.log("wc264: 参数集变化 #" + m.spsChanges + "，正在重建解码器（cfg#" + m.cfg + "）"); } catch (e) { }
    } else if (m.type === "resync") {
      // 2026-11-10：Worker 发现解码队列堆积（画面越拖越远），主动重建解码器清空积压。
      // 这里累计次数，rtc264Stats 里据此判断"这台设备吃不下当前帧率"并自动降档。
      this.resyncs = m.resyncs || ((this.resyncs || 0) + 1);
      this.lastQueue = m.queue || 0;
      try { console.log("wc264: 解码队列堆积 " + (m.queue || '?') + " 帧，已重建解码器等关键帧（第 " + this.resyncs + " 次）"); } catch (e) { }
    } else if (m.type === "backlog") {
      // 2026-11-18（修"重进后偶发卡住 10 秒"的真回归）：
      // worker 从 2026-11-14 起**不再重建解码器**，改成"停喂 + 等关键帧"，并把积压次数
      // 用 type:'backlog' 上报 —— 但页面**从来没监听这个消息**（旧代码只认 resync，
      // 而 resync 从那天起就不会再发了）。
      // 后果：解码器持续积压时页面拿不到任何"吃不下"的信号 → 降档判据里那条
      // _need && _rsHot 恒为假 → 永不降档 → 反复停喂 → 画面冻结 10 秒才自己恢复。
      this.backlogWaits = Number(m.waits) || ((this.backlogWaits || 0) + 1);
      this.backlogAt = Date.now();
      this.lastQueue = Number(m.queue) || 0;
      try { console.log("wc264: 解码积压 " + (m.queue || '?') + " 帧（阈值 " + (m.max || '?') + "），停喂等关键帧（第 " + this.backlogWaits + " 次）"); } catch (e) { }
    } else if (m.type === "hello" || m.type === "tx-event" || m.type === "first-rtp" || m.type === "diag") {
      if (m.type === "diag" && this.lastErr.length < 400) { this.lastErr = (this.lastErr || "") + " {" + m.msg + "}"; }
      if (this.lastErr.length < 400) this.lastErr = (this.lastErr || "") + " [" + m.type + "]";
    } else if (m.type === "ready") {
      // 记录实际用的解码方式，HUD 里能看到是硬件还是回退
      try { this.hw = m.hw || "?"; } catch (e) { }
      console.log("wc264 decoder ready", m.codec);
    } else if (m.type === "error") {
      this.lastErr = String(m.message || "decode");
      console.warn("wc264", this.lastErr);
      // 2026-11-17（反复重连的第二个根因）：**单次解码报错不许全局回落 H.264**。
      // 现象：HEVC 会话里偶尔一次 "dec: Decoding error"（多半是编码器重建/SPS 切换瞬间）
      //      → hevcToH264() 全局关 HEVC 30 秒~10 分钟 → 平板改报 h264 → 被分到第二路 →
      //      第二路要重建主编码器 → 又断流 → 又报错 → 无限重连。
      // 现在：60 秒内累计 2 次才真回落；单次只重建本次会话（HEVC 不变）。
      if (this.codec === "hevc") {
        var _now = Date.now();
        try {
          window.__hevcErrLog = (window.__hevcErrLog || []).filter(function (t) { return _now - t < 60000; });
          window.__hevcErrLog.push(_now);
        } catch (e) { }
        var _n = 0;
        try { _n = (window.__hevcErrLog || []).length; } catch (e) { _n = 2; }
        if (_n >= 2 && !this.hevcFallbackDone) {
          this.hevcFallbackDone = true;
          try { hevcToH264("worker: " + this.lastErr + "（60 秒内第 " + _n + " 次）"); } catch (e) { }
        } else {
          try { console.log("wc264: HEVC 解码单次报错（60 秒内第 " + _n + " 次），只重建会话，不回落"); } catch (e) { }
          try { rtc264Retry('dec-error'); } catch (e) { }
        }
      }
    }
  },
  stop() {
    // 2026-11-10：回退必须把 transform 摘掉，否则浏览器永远收不到解码权，<video> 一片黑。
    // 这是 iOS 老版本/不支持设备走回退路径的关键一步。
    try {
      const _pc = window.__rtc264 && window.__rtc264.pc;
      if (_pc && _pc.getReceivers) {
        _pc.getReceivers().forEach(function (r) {
          try { if (r.track && r.track.kind === "video") r.transform = null; } catch (e) { }
        });
      }
    } catch (e) { }
    // 2026-11-11：调度器里的解码帧是所有权对象，必须在这里 close 掉，否则会泄漏 GPU 纹理
    try { pqStop(); } catch (e0) { }
    try { if (this.worker) this.worker.terminate(); } catch (e) { }
    this.worker = null; this.on = false; this.stats = null;
    // 2026-11-12 HEVC P1：HEVC 回落 H.264 要重启编码器（约 1.5~2.5 秒）。这段时间如果直接把画布删掉，
    // 用户看到的是整块黑屏；把最后一帧留在屏幕上（冻一下）观感更好，也满足"黑屏 ≤2 秒"。
    // 只对显式设置了 keepFrameUntil 的回落生效（正常停流仍然立即清屏，避免旧画面误导）。
    let keepFrame = false;
    try { keepFrame = !!(window.__rtc264 && window.__rtc264.keepFrameUntil && window.__rtc264.keepFrameUntil > Date.now()); } catch (e) { }
    if (keepFrame && this.canvas) {
      try { this.ctx = null; } catch (e) { }
    } else if (this.canvas) {
      try { this.canvas.remove(); } catch (e) { }
      this.canvas = null; this.ctx = null;
    } else {
      this.ctx = null;
    }
    // 2026-11-13：画布退场后只有在 <video> 真有画面时才亮出来；没有画面就保持隐藏，
    // 绝不把空 <video> 的播放占位露给用户。
    try {
      if (!(window.__wc264 && window.__wc264.on)) setTimeout(function () { showVideoWhenReady('wc-stop'); }, 200);
    } catch (e) { }
  }
};
try { window.__wc264 = WC264; } catch (e) { }
try { window.__rtc264 = RTC264; } catch (e) { }   // 诊断/端到端测试用

// 2026-11-13：?wc=0 是显式的原生 <video> 路径。原生 video 的 jitterBufferDelay 本来就会
// 缓慢涨到几百 ms，浏览器自己会追帧；以前这里拿 bufMs>=200 每 30 秒重建一次 PeerConnection，
// 实测就是“原生视频每隔约 30 秒重连一次”的根因（wc=0 时页面根本没有 WebCodecs 可接管）。
function wcForceOff() {
  try { return /[?&]wc=0(&|$)/.test(location.search); } catch (e) { return false; }
}
// 为什么单独做一个 600ms 的轮询：原来丢包判断搭在 2 秒一次的统计里，等它发现，
// 手机上花屏已经显示 1~2 秒了。这里只看 packetsLost/pliCount，一涨就通知 Worker
// 停喂、等下一个关键帧（GOP 0.5 秒）。**不改任何编码参数，画质完全不受影响**，
// 只是把"花一片"的时长尽可能压短。
//
// 注意：getStats 在安卓上不是免费的，所以 ①只在 WebCodecs 生效且页面可见时跑；
// ②上一次没返回就跳过这一轮（用 _busy 防重入）；③只读 inbound-rtp 一行。
let _wcLossTimer = null;
function wc264WatchLoss() {
  if (_wcLossTimer) return;
  let busy = false;
  _wcLossTimer = setInterval(function () {
    if (busy) return;
    const R = RTC264, w = window.__wc264;
    if (!R.pc || document.hidden) return;
    if (!w || !w.on || !w.worker) return;
    busy = true;
    R.pc.getStats().then(function (st) {
      let lost = 0, pli = 0;
      st.forEach(function (r) {
        if (r.type === 'inbound-rtp' && r.kind === 'video') { lost = r.packetsLost || 0; pli = r.pliCount || 0; }
      });
      w.lost = lost; w.pli = pli;
      if (w._lastLost === undefined) { w._lastLost = lost; busy = false; return; }
      if (lost > w._lastLost) {
        const d = lost - w._lastLost;
        w._lastLost = lost;
        w.gaps = (w.gaps || 0) + 1;
        try { w.worker.postMessage({ type: 'gap' }); } catch (e) { }
        try { console.log('wc264: 丢包 +' + d + '（累计 ' + lost + '）→ 停喂等关键帧'); } catch (e2) { }
      }
      busy = false;
    }).catch(function () { busy = false; });
  }, 600);
}

// ---- 码率自动（可选，默认关）------------------------------------------------
// 设计：设置里「自动」按钮，默认不开启；开启后按 WebRTC 丢包自动升降码率
// （6–20 Mbps），只在 WebRTC264 通道生效。手动码率永远优先——用户一选固定值就退出自动。
// 注意：这段必须在**最外层作用域**（rtc264Stats 里要用 autoqTag；放进设置面板的闭包里会
// 变成 ReferenceError 被 catch 吞掉，表现就是状态栏一直停在「WebRTC264 连接中」）。
const AUTOQ = { on: false, kbps: 12000, lastApply: 0, badStreak: 0, goodStreak: 0, lastLost: 0, lastRecv: 0 };
// 2026-11-12：**默认开启**丢包自适应码率（用户没手动关过就开）。
// 实测证据：lost=624 / rtp=11904 ≈ 5.2% 丢包、pli=143（关键帧请求 143 次）→ 画面一顿一顿。
// 这套机制本来就是治它的，但默认关闭等于白写。
// 注意：不再在启动时套用 AUTOQ.kbps（原来会一加载就把用户设的 50M 压成 12M），
// 只有真的连续两次丢包超 3% 才降档。
try {
  const _hqAuto = localStorage.getItem('hqAuto');
  AUTOQ.on = (_hqAuto === null) ? true : (_hqAuto === '1');
  AUTOQ.kbps = Number(localStorage.getItem('hqAutoKbps')) || 12000;
} catch (e) { }
function autoqTag() { return AUTOQ.on ? (' · 自动' + Math.round(AUTOQ.kbps / 1000) + 'M') : ''; }
async function autoqApply(kbps) {
  AUTOQ.kbps = Math.max(6000, Math.min(100000, Math.round(Number(kbps) || 12000)));   // 2026-11-17：跟配置走，不再写死 20M
  AUTOQ.lastApply = Date.now();
  try { localStorage.setItem('hqAutoKbps', String(AUTOQ.kbps)); } catch (e) { }
  // 2026-11-27【F40】：原来写死 auto:true —— 会在「码率自动」时把帧率也翻成自动。改为按维度上报。
  try { await fetch('/h264-quality', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(_qBody({ kbps: AUTOQ.kbps, auto: (!!HQMODE.autoFps && !!HQMODE.autoKbps), autoFps: !!HQMODE.autoFps, autoKbps: !!HQMODE.autoKbps })) }); } catch (e) { }
}
function autoqTick() {
  if (!AUTOQ.on) return;
  // 全手动时用户明确不让系统动码率；只有 autoKbps=true 才允许 AUTOQ。
  if (typeof HQMODE !== 'undefined' && !HQMODE.autoKbps) return;
  const pc = RTC264.pc;
  if (!pc || state.mode !== 'h264' || document.hidden) return;
  pc.getStats().then(function (st) {
    let lost = 0, recv = 0, rtt = 0;
    st.forEach(function (r) {
      if (r.type === 'inbound-rtp' && r.kind === 'video') { lost = r.packetsLost || 0; recv = r.packetsReceived || 0; }
      if (r.type === 'candidate-pair' && r.state === 'succeeded' && r.currentRoundTripTime) rtt = r.currentRoundTripTime;
    });
    const dLost = lost - AUTOQ.lastLost, dRecv = recv - AUTOQ.lastRecv;
    AUTOQ.lastLost = lost; AUTOQ.lastRecv = recv;
    const total = dLost + dRecv;
    if (total < 30) return;
    const loss = dLost / total;
    // 2026-11-13（弱网实测）：阈值从 3% 提到 5%、两次改档间隔从 15 秒提到 30 秒、
    // 每次只降 25%（原来 35%）、最低码率从 6M 提到 9M。原因：1200p 在 8~10Mbps 以下
    // 会出现明显的"小范围颗粒闪烁"（量化噪声），而每次降档都要 kill+重启 ffmpeg。
    if (loss > 0.05) { AUTOQ.badStreak++; AUTOQ.goodStreak = 0; }
    else if (loss < 0.005) { AUTOQ.goodStreak++; AUTOQ.badStreak = 0; }
    else { AUTOQ.goodStreak = 0; }
    const now = Date.now();
    if (now - AUTOQ.lastApply < 30000) return;      // 降/升之间至少隔 30 秒，避免编码器反复重启
    if (AUTOQ.badStreak >= 2 && AUTOQ.kbps > 9000) { autoqApply(AUTOQ.kbps * 0.75); AUTOQ.badStreak = 0; return; }
    if (AUTOQ.goodStreak >= 8 && rtt < 0.12 && AUTOQ.kbps < 20000) { autoqApply(AUTOQ.kbps * 1.2); AUTOQ.goodStreak = 0; }
  }).catch(function () { });
}
setInterval(function () { try { autoqTick(); } catch (e) { } }, 4000);
// ---- 2026-11-19（AP 拥塞：宽度阶梯，能下也能上）--------------------------------
// 背景：AP 拥塞时**先涨的是 RTT**，只降码率会让画面靠丢帧硬撑（实测 2560 档 jank 13.9%、
// p95 33ms）。而分辨率才是"看不见的浪费"（本机只能显示 1728 宽）。
// 判据用 rttMs（输入通道 ping/pong 中位数）—— 它是链路排队的直接读数，实测能从 14ms
// 一路涨到 165~579ms。任何平台、任何网络都用同一个信号，不写死某台设备。
//   降：RTT ≥ 120ms 连续 2 个窗口（约 10 秒）→ 降一档（×0.86 / ×0.74 / ×0.62）
//   升：RTT ≤ 60ms 连续 6 个窗口（约 60 秒）→ 升回一档
// 保护：只在全自动下生效；用户手动选了宽度（hqW）就完全不介入；每次动档至少隔 30 秒
// （改宽度要重建编码器，画面会停 1~2 秒）；下行/上行都**不落盘**。
var WSTEP_RATIOS = [1, 0.86, 0.74];
// 2026-11-19：阶梯状态**不能挂在 RTC264 上** —— 改档会重建视频通道，RTC264 被重建后
// 计时器归零，30 秒保护形同虚设（实测 12s/18s/30s 连降三档）。
// 而且只放内存也不够（刷新就没了）→ step 与 last 一起落到 localStorage，
// 这样"60 秒内不重复动"跨刷新/跨重连都成立。
var WSTEP = { step: 0, last: 0, bad: 0, good: 0, at: 0 };
try {
  var _wss = JSON.parse(localStorage.getItem('hqWStepState') || '{}');
  if (_wss && Number(_wss.step) >= 0) WSTEP.step = Math.max(0, Math.min(WSTEP_RATIOS.length - 1, Number(_wss.step) | 0));
  if (_wss && Number(_wss.last) > 0) WSTEP.last = Number(_wss.last);
} catch (eWS) { }
function wStepDecide(rtt) {
  try {
    if (!(rtt > 0)) return;
    var now = Date.now();
    var st = Number(WSTEP.step) | 0;
    if (rtt >= 120) { WSTEP.bad = (Number(WSTEP.bad) | 0) + 1; WSTEP.good = 0; }
    else if (rtt <= 60) { WSTEP.good = (Number(WSTEP.good) | 0) + 1; WSTEP.bad = 0; }
    else { WSTEP.good = 0; WSTEP.bad = 0; }
    var next = st;
    // 递减门槛：第 1 档要 3 个窗口（15s），第 2 档要 6 个窗口（30s）—— 连同下面的
    // 60 秒硬间隔，最多只能降到 ×0.74，绝不会一路走到 928 宽。
    var _needBad = (st === 0) ? 3 : 6;
    if ((WSTEP.bad | 0) >= _needBad && st < WSTEP_RATIOS.length - 1) next = st + 1;
    else if ((WSTEP.good | 0) >= 6 && st > 0) next = st - 1;
    if (next === st) return;
    // ⚠ 坑（2026-11-19 实测踩到）：**绝不能用位或零处理毫秒时间戳**。
    // Date.now() 约 1.79e12，按 32 位整数截断会变成约 8e8 → now 减截断值恒为巨大值
    // → 守卫永远通过。本项目里 xxx.lastDown 这种"时间戳 + 位或零"的写法都有同样问题。
    if (now - (Number(WSTEP.last) || 0) < 60000) return;   // 60 秒内不重复动（跨刷新有效）
    WSTEP.last = now; WSTEP.bad = 0; WSTEP.good = 0; WSTEP.step = next;
    try { localStorage.setItem('hqWStepState', JSON.stringify({ step: next, last: now })); } catch (e6) { }
    try {
      setNote(next > st
        ? ('网络拥塞（RTT ' + rtt + 'ms），已把画面降到 ' + Math.round(WSTEP_RATIOS[next] * 100) + '%，网络好了会自动恢复')
        : ('网络已恢复，画面升回 ' + Math.round(WSTEP_RATIOS[next] * 100) + '%'), 6000);
    } catch (e1) { }
    // 走同一条改档通道重新下发（不带 explicitDown → 页面会补 persist:false，绝不写配置）
    try { hqApplyMode(HQMODE.autoFps, HQMODE.autoKbps, HQMODE.lastFps, HQMODE.lastKbps); } catch (e2) { }
  } catch (e) { }
}
function wStepTick() {
  try {
    // 2026-11-19：AP 拥塞阶梯。**默认开启**，可用 localStorage.hqWStep='0' 关掉。
    // 已验证：能降档（1496→1288）、能升回（1288→1496）、60 秒硬间隔有效、最多降 2 档、
    // 只允许单一观看者驱动、全程不落盘、降档时弹一句说明（不偷偷降）。
    try { if (localStorage.getItem('hqWStep') === '0') return; } catch (eF) { return; }
    if (typeof HQMODE === 'undefined' || !HQMODE.autoFps || !HQMODE.autoKbps) return;
    if (document.hidden) return;
    try { if (Number(localStorage.getItem('hqW') || 0) >= 640) return; } catch (e0) { }
    var now = Date.now();
    if (now - (Number(WSTEP.at) || 0) < 5000) return;   // 同上：不能用 | 0 处理时间戳
    WSTEP.at = now;
    var rtt = Number(rttMs) || 0;
    if (rtt <= 0) return;
    // 2026-11-19（单一所有者）：主路只有一个编码宽度，多端各跑一套阶梯会互相打架
    //（实测：手机 App + 桌面标签页各降一次，30 秒保护被绕过，宽度一路掉到 928）。
    // 判据用「只有 1 个观看者」—— 多端同时在线时保守不动。
    // 注：不能用 status.active.cid（那字段只在有输入时才记，空闲时为 null）。
    fetch('/h264-status?k=' + encodeURIComponent(KEY), { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (st0) {
        if (!st0 || Number(st0.viewers) !== 1) { try { WSTEP.bad = 0; WSTEP.good = 0; } catch (e4) { } return; }
        wStepDecide(rtt);
      })
      .catch(function () { });
  } catch (e) { }
}
setInterval(function () { try { wStepTick(); } catch (e) { } }, 5000);
// 2026-11-22 深夜（陈旧帧保护）：有观众但电脑端画面已停更（/h264-status stale=1）→ 直接提示，
// 不要让人一直以为"在连/在解码"。客户现场就是服务全绿、帧却是 31.5 小时前的旧图。
try {
  var __paStaleAt = 0;
  setInterval(function () {
    try {
      if (document.hidden) return;
      fetch('/h264-status?k=' + encodeURIComponent(KEY), { cache: 'no-store' })
        .then(function (r) { return r.json(); })
        .then(function (st) {
          // 2026-11-27【F51】：帧率自动时链路吃紧，服务端无法自动降码率（码率是用户固定的）——
          // 与其让用户"莫名其妙越来越卡"，不如明确提示改用「码率自动」。2 分钟最多提示一次。
          try {
            var _fb = st && st.policy && st.policy.fpsBrake;
            if (_fb && _fb.side === "network") {
              var _nowFb = Date.now();
              if (!window.__paFbHintAt || _nowFb - window.__paFbHintAt > 120000) {
                window.__paFbHintAt = _nowFb;
                setNote("链路有点吃紧（" + (_fb.why || "") + "）：当前是「帧率自动」，码率由你固定，系统不能自己降码率 —— 想更顺可以切到「码率自动」", 9000);
              }
            }
          } catch (eFb) { }
          if (!st || !Number(st.stale)) return;
          var now = Date.now();
          if (now - __paStaleAt < 30000) return;
          __paStaleAt = now;
          var sec = Math.max(1, Math.round((Number(st.frameAgeMs) || 0) / 1000));
          var t = sec >= 60 ? (Math.round(sec / 60) + ' 分钟') : (sec + ' 秒');
          setNote('电脑端画面已停更 ' + t + '（采集异常，不是网络问题）：在电脑上双击「启动」', 9000);
        })
        .catch(function () { });
    } catch (e) { }
  }, 10000);
} catch (e) { }
// 2026-11-12：删掉启动即降码率（只在真检测到丢包时才降，避免一加载就把画质压到 12M）

// ---- 单窗口采集（实验）--------------------------------------------------------
// 选中窗口时把句柄交给服务端，用 PrintWindow 只抓这个窗口（被挡住也能抓到），
// 帧率受 PrintWindow 限制约 10–30fps；不选窗口就回普通全屏采集。
// 采集参数：显示器序号 + 相对**该显示器**的裁剪矩形。
// ddagrab 一次只能抓一个输出，副屏必须切 output_idx，否则抓到的是主屏（用户实测的副屏 bug）。
function h264CaptureArgs() {
  const ms = state.monitors || [];
  function monOf(px, py) {
    for (let i = 0; i < ms.length; i++) {
      const m = ms[i];
      if (px >= m.x && px < m.x + m.w && py >= m.y && py < m.y + m.h) return m;
    }
    return null;
  }
  if (state.window) {
    const w = (state.windows || []).find(function (x) { return x.hwnd === state.window; });
    if (w) {
      const mo = monOf(w.x + w.w / 2, w.y + w.h / 2) || ms[0] || { i: 0, x: 0, y: 0 };
      return { mon: mo.i, rect: { x: Math.max(0, w.x - mo.x), y: Math.max(0, w.y - mo.y), w: w.w, h: w.h } };
    }
  }
  if (state.monitor >= 0) {
    const mo = ms.find(function (x) { return x.i === state.monitor; });
    if (mo) return { mon: mo.i, rect: { x: 0, y: 0, w: mo.w, h: mo.h } };
  }
  const mo0 = ms.find(function (x) { return x.i === 0; }) || null;
  if (mo0) return { mon: 0, rect: { x: 0, y: 0, w: mo0.w, h: mo0.h } };
  return { mon: 0, rect: null };
}
// 只有参数真的变了才下发（loadSources 每 2 秒轮询一次，无脑下发会让编码器反复重启）
let lastCapKey = '';
function sendCaptureArgs(force) {
  try {
    const ca = h264CaptureArgs();
    const key = ca.mon + '|' + (ca.rect ? (ca.rect.x + ',' + ca.rect.y + ',' + ca.rect.w + ',' + ca.rect.h) : 'null');
    if (!force && key === lastCapKey) return;
    lastCapKey = key;
    fetch('/h264-quality', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(_qBody(ca)) }).catch(function () { });
  } catch (e) { }
}
function win264On() { try { return localStorage.getItem('win264') === '1'; } catch (e) { return false; } }
// 局域网自动 2560 的开关（必须在最外层：startH264 也要用；默认开）
function lan264On() { try { return localStorage.getItem('lan2560') !== '0'; } catch (e) { return true; } }
function syncWin264() {
  let hwnd = 0;
  try { hwnd = (win264On() && state.window) ? Number(state.window) : 0; } catch (e) { hwnd = 0; }
  try {
    return fetch('/h264-window', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hwnd: hwnd }) })
      .then(function (r) { return r.json(); }).catch(function () { return null; });
  } catch (e) { return Promise.resolve(null); }
}
function rtc264Mode() {
  try { return new URLSearchParams(location.search).get('rtc264') === 'relay' ? 'relay' : 'all'; } catch (e) { return 'all'; }
}
function stopRtc264(why) {
  // 2026-11-11：把"谁关掉了连接"上报到服务端。
  // 为什么需要：侧车日志只能看到 pc-closed，看不到**是谁**、因为什么触发的。
  // 为了查"每 30 秒重连一次"这个问题，之前只能靠猜；现在服务端日志里直接会有
  // [rtc264-stop] 原因=...，一眼定位。
  try {
    if (why) {
      fetch('/wc264-diag?k=' + encodeURIComponent(KEY), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ stop: String(why).slice(0, 180) }), cache: 'no-store', keepalive: true
      }).catch(function () { });
    }
  } catch (e) { }
  // 2026-11-10：重连必须把 WebCodecs 接收端一起停掉、并摘掉 transform。
  // 否则 WC264.on 一直是 true，重连后 start() 直接 return，新 PC 挂不上 transform，
  // 表现：画面停在最后一帧、「缓」一路涨到几万毫秒（实测 21886ms）。
  try { WC264.stop(); } catch (e) { }
  // 每次重连都重新给 WebCodecs 机会：上一次连接攒下的"放弃/重建次数"不能带到新连接上
  try { WC264.gaveUp = false; WC264.restarts = 0; WC264.restarting = false; WC264._lastDec = undefined; WC264._lastRtp = undefined; } catch (e) { }
  const R = RTC264;
  rtc264Gen++;
  if (R.statsTimer) { clearInterval(R.statsTimer); R.statsTimer = null; }
  if (R.watchdog) { clearTimeout(R.watchdog); R.watchdog = null; }
  const sid = R.sid;
  R.sid = ''; R.firstVideo = false; R.startedAt = 0; R.hudText = '';
  try { clearTimeout(R.noVideoTimer); R.noVideoTimer = 0; } catch (e) { }
  R.lastCt = 0; R.frozenSince = 0; R.lastFr = 0; R.lastBr = 0; R.frozenProbe = false;
  R.rate = null; R.qFps = 0; R.qRxFps = 0; R.qMbps = 0; R.playStart = 0;
  if (R.discTimer) { clearTimeout(R.discTimer); R.discTimer = null; }
  if (R.hevcTimer) { clearTimeout(R.hevcTimer); R.hevcTimer = null; }
  if (R.retryTimer) { clearTimeout(R.retryTimer); R.retryTimer = null; }
  try { rtc264AudioStop(); } catch (e) { }
  // 2026-11-08 P1b：同 PC 音频的状态必须一起清，否则重连后 audioSamePc 还是 true，
  // 音频会永远不再建立（P1 回退到旧纯音频连接时也永远起不来）。
  R.audioSamePc = false;
  R.audioTrack = null;
  R.audioReceiver = null;
  R.videoReceiver = null;
  R.media = null;
  if (R.pc) {
    try { R.pc.ontrack = null; R.pc.oniceconnectionstatechange = null; R.pc.close(); } catch (e) { }
    R.pc = null;
  }
  window.__pc264 = null;
  try { vid.srcObject = null; } catch (e) { }
  if (sid) {
    try {
      fetch('/rtc264/close?stream=' + (RTC264.stream || 1), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sid: sid }) }).catch(function () { });
    } catch (e) { }
  }
}
async function startRtc264() {
  if (window.__paNativeSusp) return;                  // 2026-11-23：交接给原生期间不开 WebRTC 会话（见 __paSuspendForNative）
  stopRtc264('restart');
  const R = RTC264;
  // 2026-11-16：每次新会话都可以再报一次"没画面"（服务端那边有 60 秒的去重）
  R.devFailSent = 0;
  // 2026-11-12 HEVC P1：这次向服务端请求的 codec（服务端可能拒绝/降级，以 offer 响应为准）
  // 2026-11-19（**老 bug 修复：一旦落到 H.264 就永远回不来**）：
  // 旧写法按"当前正在收的编码"决定要什么：
  // 收到 h264 就要 h264，形成闭环自锁。后果：只要第一台设备占了 HEVC 主路，
  // 后面的设备一旦落进 H.264 第二路，就永远停在低档位（实测那条 ABR 还会崩到 2Mbps），
  // 而用户清空重连也没用。现在改成**按设备能力**要 HEVC；只有"回落冷却窗口内"才暂时降级
  //（冷却会自己过期，页面重开也会重试一次）。
  const wantHevcNow = (function () {
    try { if (typeof hevcFallbackBlocked === 'function' && hevcFallbackBlocked()) return false; } catch (e0) { }
    try { if (h264.codec === 'hevc') return true; } catch (e1) { }
    try { if (window.__hevcCap && (__hevcCap.wc || __hevcCap.hw || __hevcCap.main10)) return true; } catch (e2) { }
    return false;
  })();
  // 2026-11-27【F18-C】App 的 WebView 的 RTC 实现不支持 H.265（服务端日志实测：
  // [rtc264-answer] 失败(unable to start track, codec is not supported by remote)），
  // 先要 HEVC 只会白失败一轮、还会顺带触发一次编码器切换 → 直接要 H.264。
  const _isWvUa = /;\s*wv\)/i.test(String(navigator.userAgent || ''));
  const reqCodec = (!_isWvUa && wantHevcNow) ? 'hevc' : 'h264';
  R.reqCodec = reqCodec;
  // 2026-11-11（C 方案）：建会话前先问服务端"我该走哪一路"。
  // 只在没有/超过 20 秒没问过时才问（重连循环里不必每次都问）。
  try {
    const wantCodecNow = wantHevcNow ? 'hevc' : 'h264';
    if (!R.streamAt || Date.now() - R.streamAt > 20000 || R.pickedCodec !== wantCodecNow) {
      const wantF = Number((function () { try { return localStorage.getItem('hqFps'); } catch (e) { return 0; } })() || R.inFps || 0);
      const wantK = Number((function () { try { return localStorage.getItem('hqKbps'); } catch (e) { return 0; } })() || 0);
      // 2026-11-18：pick 之前先等 HEVC 探针跑完（最多 900ms）—— 否则刚打开页面时
  // __hevcCap 还没结果，pick 会按 'h264' 上报，直接被分到第二路。
  try {
    if (!(window.__hevcCap && window.__hevcCap.done)) {
      await new Promise(function (resolve) {
        var t0 = Date.now();
        (function tick() {
          if ((window.__hevcCap && window.__hevcCap.done) || Date.now() - t0 >= 900) return resolve();
          setTimeout(tick, 40);
        })();
      });
    }
  } catch (e) { }
  const pk = await (await fetch('/h264-stream-pick', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          fps: wantF || 0, kbps: wantK || 0, client: paClientId(),
          // 2026-11-12：告诉服务端这台设备能用什么 codec。H.264-only 设备会被分到第二路，
          // 主路继续 HEVC，避免为了它把正在看 HEVC 的其他人切回 H.264。
          codec: wantCodecNow,
          // 2026-11-21：没有 WebCodecs（http 入口）就是"硬 H.264"——服务端据此在单设备时把主路临时切 H.264
          hardH264: hevcHardH264(),
          // 2026-11-16（P0-1）：这台终端能解的宽 × 帧率（服务端据此算每设备上限/第二路档位）
          width: (function () { try { var _p = (typeof __devCapPick === 'function') ? __devCapPick(0, 0, 0) : null; return _p ? _p.w : 0; } catch (e) { return 0; } })(),
          devCap: (typeof __devCapDev === 'function') ? __devCapDev() : null
        })
      })).json();
      if (pk && pk.ok) {
        R.stream = (Number(pk.stream) === 2) ? 2 : 1;
        R.ownsPrimary = pk.owner === true;      // 只有主路主人能改主路档位
        R.streamAt = Date.now();
        R.pickedCodec = wantCodecNow;
      }
    }
  } catch (e) { }
  const my = rtc264Gen;
  const mode = rtc264Mode();
  R.startedAt = Date.now();
  // 2026-11-07：黑屏兜底。个别网络/旧缓存页面下 WebRTC 可能一直出不来画面，
  // 以前会停在「WebRTC264 连接中」黑着不动。这里 8 秒还没第一帧就自动退回低频画面，
  // 用户至少能看到屏幕；下次切清晰模式会重新再试 WebRTC。
  clearTimeout(R.noVideoTimer);
  const noVideoFallback = (why) => {
    if (my !== rtc264Gen) return;
    if (state.mode !== 'h264' || document.hidden) return;
    if (R.firstVideo) return;
    try { console.log('rtc264: ' + why + '，退回低频画面'); } catch (e) { }
    // 2026-11-16（弱设备适配 P0-3 快速通道）：把"这次会话一帧都没出"报给服务端。
    // 这是最强证据（客户端侧亲眼看到没画面），服务端据此把**这台设备**的记忆档位立刻降一档
    // （比等服务端看门狗"连续两次 8 秒没帧"快 40~60 秒）。每次会话只报一次，避免刷屏。
    try {
      if (!R.devFailSent) {
        R.devFailSent = 1;
        fetch('/h264-quality', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(_qBody({ devFail: String(why || 'no-video').slice(0, 40) }))
        }).catch(function () { });
      }
    } catch (e) { }
    R.noVideoTimer = 0;
    rtc264Fallback(why);
  };
  R.noVideoTimer = setTimeout(function () {
    if (my !== rtc264Gen) return;
    if (state.mode !== 'h264' || document.hidden) return;
    if (R.firstVideo) return;
    // ICE 已连上但还没首帧：多半是编码器/关键帧慢，再给 7 秒，避免在 4G/tailnet 上误判
    const ice = R.pc ? R.pc.iceConnectionState : '';
    if (ice === 'connected' || ice === 'completed') {
      R.noVideoTimer = setTimeout(() => noVideoFallback('no-video-15s'), 7000);
      return;
    }
    noVideoFallback('no-video-8s');
  }, 8000);
  try {
    // 2026-11-11（C 方案）：带上"我走哪一路"，服务端据此把 offer 转发给主路或第二路侧车
    const resp = await fetch('/rtc264/offer?pv=' + encodeURIComponent(PA_PAGE_VER) + '&stream=' + (RTC264.stream || 1)
      // 2026-11-12：带上客户端 id。服务端据此认定"谁真的在观看"——主路归属只认这个信号，
      // 不再认"反复调用 /h264-stream-pick"，避免只认领不观看的客户端长期霸占主路。
      + '&client=' + encodeURIComponent(paClientId()) + '&codec=' + reqCodec, { method: 'POST', cache: 'no-store' });
    if (!resp.ok) throw new Error('offer ' + resp.status);
    const offer = await resp.json();
    if (my !== rtc264Gen) return;
    if (!offer || !offer.sdp || !offer.sid) throw new Error('bad offer');
    // 服务端可能在"别的观众正在看 H.264 / 本机没有 HEVC"时降级 —— 以响应的 codec 为准，
    // worker 的解码路径必须跟着这个值走（否则 hvc1 里塞 H.264 帧＝黑屏）。
    R.codec = (offer.codec === 'hevc') ? 'hevc' : 'h264';
    R.hevcSwitching = false;
    if (reqCodec !== R.codec) {
      try { console.log('rtc264: 请求 codec=' + reqCodec + '，服务端降级为 ' + R.codec); } catch (e) { }
      setNote('HEVC 未生效（服务端按 ' + R.codec + ' 建会话），已自动适配', 6000);
    }
    R.sid = offer.sid;
    const ice = [];
    // 局域网/电脑热点（离线模式）：手机和电脑在同一网段，直接用 host 候选互连；
    // tailnet 的 TURN 在这里连不通，加进来只会拖慢 ICE 收集。
    const onLanHost = /^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)/.test(location.hostname || '');
    if (onLanHost) {
      // 不加任何 iceServers（host 候选直连）
    } else if (offer.turnOk && offer.turnPort) {
      // 只用 tailnet IP 的 TURN（不用域名：省掉 MagicDNS 解析时间，避免收候选变慢）；
      // 也不用公网 STUN：PC 宣告的是 tailnet 地址，手机的 srflx 帮不上忙，
      // 反而会因为它连不通（国内）拖慢 ICE 收集——实测这一条就慢 2 秒多。
      ice.push({ urls: ['turn:' + (offer.turnHost || location.hostname) + ':' + offer.turnPort + '?transport=udp'], username: offer.turnUser || '', credential: offer.turnPass || '' });
    } else {
      ice.push({ urls: 'stun:stun.cloudflare.com:3478' });   // 没有 TURN 时留一条兜底
    }
    const pc = new RTCPeerConnection({ iceServers: ice, iceTransportPolicy: mode === 'relay' ? 'relay' : 'all' });
    R.pc = pc;
    window.__pc264 = pc;
    R.media = new MediaStream();
    pc.ontrack = function (e) {
      try {
        try {
          if (e.receiver) {
            // 2026-11-08 P1b：音/视频各自的 receiver 分开记。
            // 原来不分 kind 一律写成 videoReceiver，音频轨到达后把视频的覆盖掉了，
            // 结果滑杆/校准全作用在音频 receiver 上（校准时还会 400ms 就报错退出）。
            if (e.track.kind === 'audio') {
              RTC264.audioReceiver = e.receiver;
              if ('jitterBufferTarget' in e.receiver) e.receiver.jitterBufferTarget = 20;
              if ('playoutDelayHint' in e.receiver) e.receiver.playoutDelayHint = 0;
            } else {
              RTC264.videoReceiver = e.receiver;
          // 2026-11-10：视频轨到了就尝试启用 WebCodecs 接收端（成功则 RTP 由 Worker 接管，
          // 绕过浏览器 jitter buffer；失败/不支持则什么都不做，继续用原来的 <video> 解码渲染）。
              if ('jitterBufferTarget' in e.receiver) e.receiver.jitterBufferTarget = 20;
              if ('playoutDelayHint' in e.receiver) e.receiver.playoutDelayHint = 0;
            }
          }
        } catch (err) { }
        if (e.track.kind === 'audio') {
          // 2026-11-08 P1：同一条 PC 送来的音频，直接用（Chrome 会自动对齐音画）
          R.audioSamePc = true;
          // P1b：P1 漏了这一步——校准/统计都靠 RTC264.audioTrack，null 时校准直接说"音频还没连上"
          try { RTC264.audioTrack = e.track; } catch (err) { }
          try { RTC264.audioSamePcTrack = e.track; } catch (err) { }   // 2026-11-08：这条永不主动清空，关/开声音靠它恢复
          try { R.media.addTrack(e.track); } catch (err) { }
          try { vid.muted = !state.audio; } catch (err) { }
          return;
        }
        try { R.media.addTrack(e.track); } catch (err) { }
        vid.srcObject = R.media;
        // 2026-11-13：先隐藏，等真正解出画面或 WebCodecs 接管；避免首开出现巨大播放占位。
        hideVideoPlaceholder();
        vid.muted = !state.audio;
        vid.play().catch(function () { });
        setTimeout(function () { showVideoWhenReady('track'); }, 120);
        if (state.audio) {
          try { stopPcmAudio(); } catch (err) { }
          // 2026-11-07 A/B：?audio=pcm 时清晰模式的音频改走 PCM-WS（实测比纯音频 WebRTC 少约 160ms）
          if (rtc264AudioUsePcm()) { try { startPcmAudio(); } catch (err) { } }
          else rtc264AudioStart();
        }
      } catch (err) { }
    };
    pc.oniceconnectionstatechange = function () {
      setStat('WebRTC264 ' + pc.iceConnectionState);
      if (pc.iceConnectionState === 'failed') rtc264Retry('ice-failed');
      // 服务端重启/切网时 Chrome 要过 10–30 秒才把 disconnected 判成 failed，中间一直是冻结画面。
      // 这里 4 秒不回来就主动重连，别让用户对着暂停的画面干等。
      if (pc.iceConnectionState === 'disconnected') {
        if (R.discTimer) clearTimeout(R.discTimer);
        R.discTimer = setTimeout(function () {
          if (R.pc !== pc) return;
          if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') return;
          rtc264Retry('ice-disconnected');
        }, 4000);
      } else if (R.discTimer) { clearTimeout(R.discTimer); R.discTimer = null; }
    };
    await pc.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
    // 2026-11-10：WebCodecs 接收端必须在「接收开始之前」挂上 transform。
    // 放在 setRemoteDescription 之后（此时 receivers 已按 offer 创建）、setLocalDescription 之前。
    // 之前放在 ontrack 里太晚了 —— 那时 RTP 已经在往浏览器解码器送，transform 挂上去收不到流。
    try { tryStartWC264(pc); } catch (e0) { }
    try { wc264WatchLoss(); } catch (e0b) { }
    const ans = await pc.createAnswer();
    await pc.setLocalDescription(ans);
    await new Promise(function (r) {
      if (pc.iceGatheringState === 'complete') return r();
      pc.onicegatheringstatechange = function () { if (pc.iceGatheringState === 'complete') r(); };
      setTimeout(r, 2500);
    });
    if (my !== rtc264Gen) return;
    const ar = await (await fetch('/rtc264/answer?stream=' + (RTC264.stream || 1), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sid: R.sid, type: pc.localDescription.type, sdp: pc.localDescription.sdp })
    })).json();
    if (my !== rtc264Gen) return;
    if (!ar || !ar.ok) {
      const _err = String((ar && (ar.error || ar.message)) || 'answer failed');
      // 2026-11-13：手机 SDP 不接受 H.265 时，侧车回 answer 失败。以前这里只重试 HEVC，
      // 页面会一直黑屏/重连；现在明确识别为协商失败，直接回落 H.264（只落一次），
      // 并把原因写进日志，避免用户手动切 codec。
      if (R.codec === 'hevc') {
        try {
          console.warn('rtc264: HEVC answer 失败，自动回落 H.264：' + _err);
          setNote('HEVC 协商失败，已自动切到 H.264', 6000);
          hevcToH264('answer: ' + _err);
          return;
        } catch (e) { }
      }
      throw new Error('answer failed: ' + _err);
    }
    try { console.log('rtc264: answer ok sid=' + R.sid); } catch (e) { }
    state.mode = 'h264';
    setStat('WebRTC264 连接中');
    R.statsTimer = setInterval(rtc264Stats, 1000);   // 1 秒一次：冻结/重启后能更快发现
    R.watchdog = setTimeout(function () { if (!R.firstVideo) rtc264Retry('no-video'); }, 12000);
    // 2026-11-12 HEVC P1 兜底：HEVC 会话 2.8 秒还没解出任何一帧 → 回落 H.264。
    // 2026-11-13 修正：页面重载/编码器冷启动时，2.8 秒可能还停在"ICE 刚通、还没收到 RTP"，
    // 以前无条件回落会触发一次主编码器重启（实测伴随 1.2~2.8 秒事件循环卡顿）。
    // 现在先看 RTP bytesReceived：有字节但没帧 = 解码器问题，立即回落；
    // 完全没字节 = 链路还没起来，再给 3 秒，第二次仍无字节才回落。
    clearTimeout(R.hevcTimer);
    if (R.codec === 'hevc') {
      const _sid = R.sid;
      const _hevcNoFrame = function () {
        if (my !== rtc264Gen || R.sid !== _sid) return false;
        if (state.mode !== 'h264' || document.hidden) return false;
        if (R.firstVideo || (window.__wc264 && window.__wc264.frames > 0)) return false;
        return true;
      };
      const _videoBytes = async function () {
        let bytes = 0;
        try {
          if (!R.pc) return 0;
          const stats = await R.pc.getStats();
          stats.forEach(function (s) {
            if (s.type === 'inbound-rtp' && (s.kind === 'video' || s.mediaType === 'video')) {
              bytes = Math.max(bytes, Number(s.bytesReceived) || 0);
            }
          });
        } catch (e) { }
        return bytes;
      };
      R.hevcTimer = setTimeout(async function () {
        if (!_hevcNoFrame()) return;
        // 2026-11-13：2.8 秒不立刻判死。真实观测到页面重载时 2.8 秒还可能处于
        // “RTP 刚到、解码器还没出第一帧”，此时回落会触发主编码器重启（1.2~2.8 秒卡顿）。
        // 统一给到 5.8 秒；解码器真报错会走 worker 的 error 路径，不受这个计时器影响。
        R.hevcTimer = setTimeout(async function () {
          if (!_hevcNoFrame()) return;
          const b2 = await _videoBytes();
          if (!_hevcNoFrame()) return;
          if (b2 > 0) hevcToH264('5.8 秒内有 RTP 但没有解出画面');
          else hevcToH264('5.8 秒内没有收到任何视频数据');
        }, 3000);
      }, 2800);
    }
  } catch (e) {
    if (my !== rtc264Gen) return;
    rtc264Retry('start-error:' + (e && e.message));
  }
}
// 2026-11-12：**HEVC 能力探测**（模块级，页面加载后只跑一次，结果缓存在 __hevcCap）。
// 为什么要探：HEVC 能不能上的唯一未知项就是"这台手机能不能解 HEVC"。
// 每 30 秒的诊断里带上这四个 0/1，电脑端 grep 一下就有答案，不用让用户在手机上开控制台：
//   wc     = WebCodecs 能配 hvc1（软解或硬解，任一支持）
//   hw     = WebCodecs 在 prefer-hardware 下能配 hvc1（有硬件解码器）
//   main10 = 能配 Main10（10bit，将来 HDR 用）
//   rtp    = WebRTC 收发能力里有 video/H265（SDP 协商能不能谈）
//   done/err = 探测是否跑完 / 有没有异常（区分"不支持"和"探测失败"）
var __hevcCap = { wc: 0, hw: 0, main10: 0, rtp: 0, done: 0, err: 0 };
try {
  if (typeof RTCRtpReceiver !== 'undefined' && RTCRtpReceiver.getCapabilities) {
    var _hevcCapRtp = RTCRtpReceiver.getCapabilities('video');
    if (_hevcCapRtp && _hevcCapRtp.codecs) {
      __hevcCap.rtp = _hevcCapRtp.codecs.some(function (c) { return /H265|HEVC/i.test(String(c.mimeType || '')); }) ? 1 : 0;
    }
  }
} catch (e) { __hevcCap.err++; }
try {
  if (typeof VideoDecoder === 'undefined' || typeof VideoDecoder.isConfigSupported !== 'function') {
    __hevcCap.err++;                       // 没有 WebCodecs（老浏览器）
  } else {
    (function () {
      var left = 7;   // 2026-11-18：探针从 3 条扩到 7 条
      var probe = function (codec, hw, key) {
        var cfg = { codec: codec, optimizeForLatency: true };
        if (hw) cfg.hardwareAcceleration = hw;
        var fin = function () { left--; if (left <= 0) __hevcCap.done = 1; };
        try {
          VideoDecoder.isConfigSupported(cfg).then(function (r) {
            if (r && r.supported) __hevcCap[key] = 1;
            fin();
          }).catch(function () { __hevcCap.err++; fin(); });
        } catch (e) { __hevcCap.err++; fin(); }
      };
      // 2026-11-18（手机被分到第二路 1280x800 的根因）：原来只探 L123(4.1) 且要求
// prefer-hardware 也命中；Android 对 prefer-hardware 普遍保守 → 误判"只收 H.264"。
probe('hvc1.1.6.L93.B0', null, 'wc');    // level 3.1：几乎所有 HEVC 解码器都声称支持
probe('hvc1.1.6.L120.B0', null, 'wc');   // level 4.0
probe('hev1.1.6.L120.B0', null, 'wc');   // hev1 变体（部分实现只认这个）
probe('hvc1.1.6.L153.B0', null, 'wc51'); // level 5.1（高码率用）
probe('hvc1.1.6.L123.B0', null, 'wc');
      probe('hvc1.1.6.L123.B0', 'prefer-hardware', 'hw');
      probe('hvc1.2.4.L123.B0', 'prefer-hardware', 'main10');
    })();
  }
} catch (e) { __hevcCap.err++; }

// ============================================================================
// 2026-11-16（弱设备适配 P0-1）：**终端解码能力探测**
// 根因见 docs/改进方案-弱设备适配-2026-11-16.md 的 R1/R3：服务端"设备审查"只看电脑
// （nvenc/ffmpeg/cores/ram），起始档位写死 120fps/20000kbps、发送宽度沿用上次（2560）——
// 平板（mt6835 / 2560x1600@90Hz）一上来就吃到自己解不动的档：首帧解不出 → 服务端"8 秒没帧"
// 看门狗重启编码器 → 页面重新 offer/answer → 用户看到黑屏重连死循环。
// 这里在页面加载时用 WebCodecs **带分辨率**地问平台"这个宽高 × 帧率能不能硬解"，挑出这台
// 设备真正吃得下的最大档：
//   · 自动画质的**起步档**改由它算（帧率跟屏幕刷新率，发送宽度第一次跟着一起下发）；
//   · 随 /h264-quality 与 [wc264-diag] 上报，服务端据此算每台设备的上限并记住（阶梯降级 P0-3）。
// 注意：isConfigSupported 只代表"平台声称能解"，真解不动时由服务端的阶梯降级兜底 ——
//       所以这里**只降不升**：没有探测结果时，自动档位完全走原来的逻辑。
var __devCap = { done: 0, at: 0, hz: 0, dpr: 0, mem: 0, sw: 0, sh: 0, inner: '', codecs: {}, max: null, maxHevc: null, n: 0, why: '', err: 0 };
// H.264 level（avc1.6400NN，High profile）：按"每帧宏块数 + 宏块率"挑最小的够用 level。
// 为什么必须按 level 算：拿 4.0 去问 2560x1600，平台会按"格式不支持"直接判死 → 能力被低估。
var __devCapAvcT = [[31, 3600, 108000], [32, 5120, 216000], [40, 8192, 245760], [41, 8192, 245760],
  [42, 8704, 522240], [50, 22080, 589824], [51, 36864, 983040], [52, 36864, 2073600]];
function __devCapAvcLevel(w, h, fps) {
  var mw = Math.ceil(w / 16), mh = Math.ceil(h / 16), per = mw * mh, rate = per * fps;
  for (var i = 0; i < __devCapAvcT.length; i++) {
    if (per <= __devCapAvcT[i][1] && rate <= __devCapAvcT[i][2]) return __devCapAvcT[i][0];
  }
  return 52;
}
// HEVC level（hvc1.1.6.LNNN.90）：L93=3.1 / L120=4.0 / L123=4.1 / L150=5.0 / L153=5.1 / L156=5.2
var __devCapHevcT = [[93, 3670016, 55296000], [120, 2228224, 66846720], [123, 2228224, 133693440],
  [150, 8912896, 267386880], [153, 8912896, 534773760], [156, 8912896, 1069547520], [180, 35651584, 1069547520]];
function __devCapHevcLevel(w, h, fps) {
  var luma = w * h, rate = luma * fps;
  for (var i = 0; i < __devCapHevcT.length; i++) {
    if (luma <= __devCapHevcT[i][1] && rate <= __devCapHevcT[i][2]) return __devCapHevcT[i][0];
  }
  return 180;
}
function __devCapHex2(n) { return (n < 16 ? '0' : '') + n.toString(16).toUpperCase(); }
function __devCapAvcCodec(w, h, fps) { return 'avc1.6400' + __devCapHex2(__devCapAvcLevel(w, h, fps)); }
function __devCapHevcCodec(w, h, fps) { return 'hvc1.1.6.L' + __devCapHevcLevel(w, h, fps) + '.90'; }
// 上报给服务端/诊断的精简版（别把整个探测过程塞进请求体：POST 只有 4KB 上限）
function __devCapDev() {
  try {
    var d = __devCap || {};
    return {
      done: d.done | 0, hz: d.hz | 0, dpr: d.dpr || 0, mem: d.mem || 0, sw: d.sw | 0, sh: d.sh | 0,
      inner: d.inner || '', max: __devCapEffectiveMax() || d.max || null, maxAvc: d.max || null, maxHevc: d.maxHevc || null, codecs: d.codecs || {}, n: d.n | 0, why: d.why || ''
    };
  } catch (e) { return null; }
}
// 屏幕刷新率 → 标准帧率档（P0-B 帧率跟屏）。
// 为什么用"平台台阶"而不是"hz+3"：WebView 里 rAF 实测会低报（平板 90Hz 屏实测 **78Hz**，
// 因为探测时页面正在解码 1280@120 有卡顿），用 hz+3 会把它判成 60，平板永远上不去 90。
// 台阶：≥100 → 120；≥70 → 90；≥48 → 60；否则 30。
function __devCapStepHz(hz) {
  var h = Number(hz) || 60;
  if (h >= 100) return 120;
  if (h >= 70) return 90;
  if (h >= 48) return 60;
  return 30;
}
// 这台设备的"自动画质起步档"。没有探测结果 / 老浏览器 → 返回 null（调用方走原逻辑）。

// 2026-11-17（平板实测回归）：这台平板 devcap 自报 2560x1600，但真机解 2560 的 HEVC 会持续报
// "worker: dec: Decoding error"（1920 正常）。以前失败后一路重试，最后掉到 MJPEG（低频画面）。
// 现在记一个客户端侧的解码宽度上限：某档解失败就把上限压到下一档，下次直接请求低档。
// 清 localStorage.paWsCapW 即可恢复。
// 2026-11-17（画质根因修复·真机实测）：宽度阶梯补上 **2368**。
// 实测（平板 TB335FC，MediaCodec 与 WebCodecs 两条路一致）：
//   1920x1200 ✔ 解 118fps ／ 2048x1280 ✔ ／ 2304x1440 ✔ 解 86~89 ／ **2368x1480 ✔ 解 88**
//   2432x1520 ✘ ／ 2560x1600 ✘（MediaCodec configure 直接拒绝）
// 即这块 SoC 的真实上限是 2368x1480。原来阶梯从 2560 直接跳到 1920，中间这档不在选项里，
// 2560 一旦失败就被永久压在 1920 —— 平板把 1920 放大 1.29 倍显示，这正是和 UU 画质差距的主因
// （报告实测 PSNR 12.62 vs 24.06、1px 细线 5.81 vs 16.81dB，是典型的"放大插值"损失，不是编码损失）。
// 2026-11-18（收敛闭环·第1步 · 谨慎版）：**上限与降档阶梯分离**。
// 原来用 PA_WS_WIDTHS[0] 同时当"最大值"，于是阶梯里塞不进比它更高的档；
// 而上面注释早就实测过这块 SoC 的真实上限是 2368，阶梯却只有 1920/1600/1280 —— 2368 从来没加进去。
// 注意：上限取 **2368** 而不是 2560 —— 上面注释已实测"2560/2432 会持续 Decoding error"，
// 2560 是已知的解码陷阱。等有设备真的验证过 2560 再改这一行（改一处即可）。
// 2026-11-19（产品口径修正，用户明确）：**2560 是我们的产品上限，不是这台平板的上限**。
// 原来这里写死 2368，理由见下（那是**这块 SoC** 的实测上限）。但产品要面对很多种设备：
// 只在"本机验证过"的能力上加全局顶，等于把所有更强的设备也一起锁死。
// 现在的分工：
//   · 全局顶 = 产品能力 = 2560 / 240fps / 100Mbps（服务端 caps 也是这三个数）；
//   · 每台设备的上限 = 它自己的证据（解码失败记忆 paWsCapW + 服务端 provenW/device-profiles）；
//   · 解不动就按阶梯降一档并记住（paWsCapSet，8 次解码错误触发），下次不再撞。
// 历史：这块平板（TB335FC）实测 2368x1480 ✔ 解 88fps、2432x1520 ✘、2560x1600 ✘，
// 所以它自己的记忆会把上限压到 2368 —— 这是**设备记忆该干的事**，不该由全局常量代劳。
var PA_MAX_W = 2560;                                                   // 全局顶 = 产品上限（设备证据在下面逐台收紧）
var PA_WS_WIDTHS = [2560, 2432, 2368, 2304, 2048, 1920, 1600, 1440, 1280];   // 从高到低的降档阶梯
// 2026-11-17：记忆键加版本号。老的 paWsCapW=1920 是当年"2560 解码失败"留下的，
// 那个结论现在已被推翻（真失败的是 2560；2368 是好的），旧值必须作废一次，否则永远上不去。
var PA_WS_CAP_KEY = 'paWsCapW2';
function paWsCapW() {
  try {
    var v = Number(localStorage.getItem(PA_WS_CAP_KEY) || 0);
    if (!(v >= 640)) return 0;
    // 2026-11-18（修"双记忆不同步"—— S0 验证当场抓到）：
    // 把服务端记忆恢复成 2368 后，页面顶栏**仍然显示 1600×1000·30fps**，
    // 因为本地 localStorage 还记着"1600 曾经失败过"，而 paWsCapW() 根本不知道
    // 服务端已经有更权威的证据（provenW = 连续出帧 120 秒的实测上限）。
    // 规则：**服务端说能跑更高 → 直接采纳并覆盖本地**。
    // 理由：服务端的证据是"120 秒连续出帧"，比本地"一次失败"可靠得多；
    // 而且不这样做，用户永远看不到"其实能跑更高"，只会觉得"画质怎么一直这么低"。
    try {
      var pw = Number(window.__paProvenW) || 0;
      if (pw > v) {
        try {
          localStorage.setItem(PA_WS_CAP_KEY, String(pw));
          localStorage.removeItem(PA_WS_CAP_KEY + '.meta');   // 服务端已证清白，本地失败记录作废
        } catch (e0) { }
        return pw;
      }
    } catch (e9) { }
    // 2026-11-18（收敛闭环·关键）：记忆必须能**自我恢复**，否则一次失败就把设备永久压在低档
    // ——这正是"明明能跑更高却一直上不去"的根源。
    // 规则（保守）：30 分钟没有新的失败、且累计失败 < 3 次 → 抬回**一档**（逐档恢复，不一次跳到顶）。
    // 只在"读取时"惰性抬，**不打断正在观看的画面**（下次生效）。
    var rec = null;
    try { rec = JSON.parse(localStorage.getItem(PA_WS_CAP_KEY + '.meta') || 'null'); } catch (e) { rec = null; }
    if (rec && Number(rec.fails) < 3 && (Date.now() - Number(rec.at || 0)) > 30 * 60 * 1000) {
      var up = paWsNextHigher(v);
      if (up > v) {
        try {
          localStorage.setItem(PA_WS_CAP_KEY, String(up));
          localStorage.removeItem(PA_WS_CAP_KEY + '.meta');   // 抬过就不再重复抬，等下次真失败再记
        } catch (e1) { }
        return up;
      }
    }
    return v;
  } catch (e) { return 0; }
}
function paWsNextLower(w) {
  var cur = Math.max(640, Math.round(Number(w) || 0));
  for (var i = 0; i < PA_WS_WIDTHS.length; i++) { if (PA_WS_WIDTHS[i] < cur - 1) return PA_WS_WIDTHS[i]; }
  return 640;
}
// 2026-11-18：向上取一档（给"记忆自我恢复"用）。**逐档恢复**，不一次跳到顶，避免撞上解不动的档。
function paWsNextHigher(w) {
  var cur = Math.max(640, Math.round(Number(w) || 0));
  for (var i = PA_WS_WIDTHS.length - 1; i >= 0; i--) { if (PA_WS_WIDTHS[i] > cur + 1) return PA_WS_WIDTHS[i]; }
  return cur;
}
function paWsCapSet(w) {
  try {
    var nv = paWsNextLower(w);
    var cur = paWsCapW();
    var next = (!cur || nv < cur) ? nv : cur;
    // 2026-11-18：修掉读写键不一致（读在 PA_WS_CAP_KEY='paWsCapW2'，写却是硬编码 'paWsCapW'）。
    // 修的同时必须记 meta（失败次数/时间），否则 paWsCapW() 的自我恢复就无从判断。
    localStorage.setItem(PA_WS_CAP_KEY, String(next));
    var rec = null;
    try { rec = JSON.parse(localStorage.getItem(PA_WS_CAP_KEY + '.meta') || 'null'); } catch (e) { rec = null; }
    var fails = ((rec && rec.fails) || 0) + 1;
    localStorage.setItem(PA_WS_CAP_KEY + '.meta', JSON.stringify({ fails: fails, at: Date.now(), w: next }));
  } catch (e) { }
}
function __devCapPick(capF, capK, capW) {
  try {
    var d = __devCap;
    if (!d || !d.done) return null;
    // 2026-11-17：用**实际会用的 codec** 的上限 —— 平板走 WS+HEVC 时，它的 HEVC 上限（2560）
    // 比 H.264（1920）高一档；只用 H.264 的结果会把 HEVC 设备也压到 1920。
    var mx = (typeof __devCapEffectiveMax === 'function') ? __devCapEffectiveMax() : null;
    if (!mx) mx = d.max;
    if (!mx) return null;
    // 2026-11-18（收敛闭环·最后一环）：**服务端实测过的上限优先**。
    // 探测（isConfigSupported）偏保守：平板报 1920，但服务端记录里实测稳定跑过 2368。
    // 服务端 /h264-quality 回包的 provenW 就是那个实测值；取两者较大，闭环才真正闭上。
    try {
      var _pw = Number(window.__paProvenW) || 0;
      if (_pw > (Number(mx.w) || 0) && _pw <= 2560) {
        mx = { w: _pw, h: Math.round(_pw * (Number(mx.h) > 0 && Number(mx.w) > 0 ? (Number(mx.h) / Number(mx.w)) : 0.625)), f: mx.f };
      }
    } catch (e4) { }
    var wMax = Number(capW) || 2560;
    var w = Math.min(Number(mx.w) || 1280, wMax);
    // 2026-11-17（实测上限）：自动档不会去撞 2560。
    // 依据：本机 MediaCodec 的 HEVC 硬解 configure 在 2560x1600 直接拒绝、2432x1520 也拒绝，
    // 而 2368x1480 能稳定解 88fps（WebCodecs 与 MediaCodec 两条路一致）。
    // WebCodecs 的 isConfigSupported 会把 2560 报成 supported（它不按真实解码能力判），
    // 真按它走就是"试一次 2560 → 解码失败 → 降档"的恶性循环，所以这里按实测上限封顶。
    // 想继续实验 2560 用 ?forcew=2560（显式、可回滚）。
    // 2026-11-18：上限改用 PA_MAX_W（与降档阶梯分离）——否则阶梯顶部会把更高的真实能力挡在外面。
    try { if (w > PA_MAX_W) w = PA_MAX_W; } catch (e) { }
    // 2026-11-16（保守修正，重要）：WebCodecs 的 isConfigSupported **不是所有实现都按分辨率
    // 查硬件能力**（本机桌面浏览器 9 个候选全部 supported）。所以探测结果最多把宽度降到 1920：
    //   · 误判成低清（把好设备压下去）比"少降一点"更伤，1920 是产品里的"高清"档，画质可接受；
    //   · 1280/1600 这种更低档**只由服务端阶梯降级**决定（真失败两次才降一档，有证据才降）。
    if (w < 1920 && wMax >= 1920) w = 1920;
    // 2026-11-17：这台设备之前在更宽的解码上失败过 → 按记忆上限来（避免又掉 MJPEG）
    try { var _capw = paWsCapW(); if (_capw && w > _capw) w = _capw; } catch (e) { }
    // 2026-11-17（方向修正，真机结论）：**不再按"物理屏宽"强行上 2560**。
    // 之前的判断依据是一条疑似"平板 WS+HEVC 2560 解到 73fps"的日志，但后续真机复测证明：
    // 平板在 2560 上 HEVC 解码会持续报 worker: dec: Decoding error（60 秒两次 → 回落），
    // 而在 1920x1200 上稳定（WS 解 120fps、RTC 解 ~70fps）。
    // 所以自动档位仍以**设备自报能力**为准（平板 = 1920x1200@90）；
    // 想实验 2560 就用 ?forcew=2560（显式、可回滚），不让默认策略把用户拖进重连。
    // 2026-11-17（零风险真机实验开关）：?forcew=2560 覆盖探测出来的宽度上限。
    // 为什么需要：平板那次 **2560 的 init 是被接受的**（失败原因是"缺关键帧"，不是 configure 拒绝），
    // 说明 isConfigSupported 对分辨率的判断比真实解码能力**保守**。这个开关用来在真机上验证
    // "2560 到底能不能解"，验证通过再把探测策略改掉；不带参数时行为完全不变。
    try {
      var _fw = Number(new URLSearchParams(location.search).get('forcew') || 0);
      // 2026-11-18：forcew 是**显式实验开关**，允许突破 wMax。
      // 原因：wMax 来自服务端 target/caps（会给 1920），forcew 会先被它夹住 → 实验做不成
      //（实测现象：服务端已接受 width=2368，页面却始终只发 1920）。服务端对带 forceW 的请求已跳过档位上限。
      if (_fw >= 640 && _fw > w) w = Math.min(_fw, PA_MAX_W);
    } catch (e) { }
    var f = Math.min(Number(mx.f) || 30, __devCapStepHz(d.hz), Number(capF) || 120);
    // 2026-11-17（画质换帧率）：宽度 >= 2300 时按设备自报能力把帧率一起收掉。
    // 真机实测：2368x1480 解码上限约 88fps（请求 120 会持续掉帧再回落），只有 1920x1200 才能跑满 120。
    // 也就是说「高分辨率 + 120fps」这个组合本身不成立，必须在选宽度时一起决定帧率。
    if (w >= 2300) f = Math.min(f, Math.max(30, Number(mx.f) || 90));
    f = Math.max(30, Math.round(f));
    var k = Math.round(w * f * 0.12 / 1000) * 1000;      // 经验：0.12 bit/像素/帧（1920x1200@60 ≈ 14M）
    // 2026-11-19（产品口径修正）：上限不再写死 20000 —— 那等于把 2560@240 这种设备永远压在 20M，
    // 而我们的产品上限是 100Mbps（服务端 caps.maxKbps）。起步仍用经验值，跑不动由 ABR 双向自适应降。
    k = Math.max(8000, Math.min(Number(capK) > 0 ? Number(capK) : 100000, k));
    if (Number(capK) > 0) k = Math.min(k, Number(capK));
    return { w: w, fps: f, kbps: k, hz: d.hz | 0, max: mx };
  } catch (e) { return null; }
}
// 这台设备"当前 codec"能吃下的最大档：HEVC 可用（且页面会走 HEVC）就用 HEVC 的探测结果。
function __devCapEffectiveMax() {
  try {
    var d = __devCap || {};
    var hevcOk = false;
    try { hevcOk = !!(__hevcCap.wc || __hevcCap.hw || __hevcCap.main10); } catch (e) { hevcOk = false; }   // 2026-11-18：任一证据即视为支持
    if (hevcOk && d.maxHevc) return d.maxHevc;
    return d.max || null;
  } catch (e) { return null; }
}
try {
  (function () {
    var t0 = Date.now();
    try {
      __devCap.dpr = Math.round((window.devicePixelRatio || 1) * 100) / 100;
      __devCap.mem = Number(navigator.deviceMemory || 0) || 0;
      __devCap.sw = Number((window.screen && screen.width) || 0) || 0;
      __devCap.sh = Number((window.screen && screen.height) || 0) || 0;
      __devCap.inner = (window.innerWidth | 0) + 'x' + (window.innerHeight | 0);
    } catch (e) { }
    var hasVD = false;
    try { hasVD = (typeof VideoDecoder !== 'undefined' && typeof VideoDecoder.isConfigSupported === 'function'); } catch (e) { hasVD = false; }
    if (!hasVD) { __devCap.why = 'no-webcodecs'; __devCap.done = 1; __devCap.at = Date.now(); return; }
    var finish = function (why) {
      __devCap.why = why || '';
      __devCap.done = 1;
      __devCap.at = Date.now();
      try {
        console.log('devcap: hz=' + (__devCap.hz | 0) + ' dpr=' + __devCap.dpr + ' mem=' + __devCap.mem
          + ' maxAvc=' + (__devCap.max ? (__devCap.max.w + 'x' + __devCap.max.h + '@' + __devCap.max.f) : '-')
          + ' maxHevc=' + (__devCap.maxHevc ? (__devCap.maxHevc.w + 'x' + __devCap.maxHevc.h + '@' + __devCap.maxHevc.f) : '-')
          + ' n=' + (__devCap.n | 0) + ' ' + (why || '') + ' 用时 ' + (Date.now() - t0) + 'ms');
      } catch (e) { }
      // 2026-11-17（更可靠的取证）：探测结果**立刻单独上报一次**，不依赖"有没有画面会话"。
      // 之前平板的能力只在 [wc264-diag] 里带出来，必须真的连上看画面才看得到；
      // 现在只要页面被打开过，服务端就会有一行 [devcap]，排障不用再等设备配合。
      try {
        fetch('/wc264-diag?k=' + encodeURIComponent(KEY), {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ devCapOnly: 1, devCap: __devCapDev(), ua: navigator.userAgent, persist: false }), cache: 'no-store'
        }).catch(function () { });
      } catch (e) { }
    };
    // ① 先量屏幕实际刷新率：WebView 里拿不到 screen.refreshRate，只能数 500ms 的 rAF。
    var hzN = 0, hzT = performance.now();
    // 2026-11-17：**H.264 和 HEVC 两条阶梯并行问**（都是 isConfigSupported，不真建解码器）。
    // 为什么必须问 HEVC：平板走 WS+HEVC 硬解时，它的 HEVC 解码能力上限（2560x1600）比 H.264
    // （1920x1200）高一档；只问 H.264 会把走 HEVC 的设备也压到 1920，拿不到 UU 那种 2560@90。
    var ladderLeft = 2;
    var ladderDone = function (why) {
      ladderLeft--;
      if (ladderLeft > 0) return;
      var mx = (__devCap.max || __devCap.maxHevc);
      finish(mx ? 'ok' : (why || 'none-supported'));
    };
    var runLadder = function (kind) {
      // 2026-11-17（平板实测）：它自报 HEVC 上限只有 1920x1200@90，而 UU 在同一块屏上能跑 2560 HEVC。
      // 差别的关键在于 **level**：我们按"分辨率×帧率"算出最小 level（2560x1600@60 → L150），
      // 而平台往往只对外宣称较低的 level（4.1）就一律拒绝 —— 但解码器实际能吃下更大分辨率。
      // 所以 HEVC 阶梯后面追加两个"**低 level 探测**"候选（第 4 个字段 = 强制 level）：
      // 平台若接受 L123(4.1)/L120(4.0) 下的 2560，就说明它是被 level 卡住、真实能力没这么低。
      var CAND = (kind === 'hevc')
        ? [[2560, 1600, 120], [2560, 1600, 90], [2560, 1600, 60],
           [2560, 1600, 60, 123], [2560, 1600, 90, 123], [2560, 1600, 30, 120],
           // 2026-11-17（画质根因·真机实测）：原来这里从 2560 直接跳到 1920，中间一档都没有，
           // 于是平板（2560 被平台按 level 拒掉）只能落 1920x1200、再放大 1.29 倍显示 —— 这就是
           // 和 UU 画质差距的主因（报告：PSNR 12.62 vs 24.06、1px 细线 5.81 vs 16.81dB，属放大插值损失）。
           // 真机实测：2304x1440 的 isConfigSupported=true 且**实际解码 86~89fps 稳定**；
           // 2368x1480 实测也能解，但 isConfigSupported 报 false（探测偏保守），所以自动档上限用 2304。
           [1920, 1200, 90], [1920, 1200, 60]]
        : [[2560, 1600, 120], [2560, 1600, 90], [2560, 1600, 60],
           [1920, 1200, 120], [1920, 1200, 90], [1920, 1200, 60],
           [1600, 1000, 60], [1280, 800, 60], [1280, 800, 30]];
      var i = 0, last = '';
      var step = function () {
        if (i >= CAND.length) return ladderDone(last || (kind === 'hevc' ? 'hevc-none' : 'avc-none'));
        if (Date.now() - t0 > 1800) return ladderDone('timeout-' + kind);
        var c = CAND[i++];
        var cfg = {
          codec: (kind === 'hevc')
            ? (c[3] ? ('hvc1.1.6.L' + c[3] + '.90') : __devCapHevcCodec(c[0], c[1], c[2]))
            : __devCapAvcCodec(c[0], c[1], c[2]),
          codedWidth: c[0], codedHeight: c[1],
          hardwareAcceleration: 'prefer-hardware', optimizeForLatency: true
        };
        var settled = false;
        var next = function (ok) {
          if (settled) return;
          settled = true;
          __devCap.n = (__devCap.n | 0) + 1;
          try {
            if (ok) {
              if (kind === 'hevc') {
                __devCap.codecs.hevc = 1;
                if (!__devCap.maxHevc) __devCap.maxHevc = { w: c[0], h: c[1], f: c[2] };
              } else {
                __devCap.codecs.avc = 1;
                if (!__devCap.max) __devCap.max = { w: c[0], h: c[1], f: c[2] };
              }
            }
          } catch (e) { }
          step();
        };
        var tm = setTimeout(function () { next(false); }, 400);
        try {
          VideoDecoder.isConfigSupported(cfg).then(function (r) { clearTimeout(tm); next(!!(r && r.supported)); })
            .catch(function () { clearTimeout(tm); __devCap.err++; next(false); });
        } catch (e) { clearTimeout(tm); __devCap.err++; next(false); }
      };
      step();
    };
    var probeLadder = function () {
      // 2026-11-16：**顺序问**而不是并发（安卓 MediaCodec 能力查询是串行的）；
      // 两种 codec 各一条阶梯、并行跑，整体 1.8 秒收工。
      var hevcOk = false;
      try { hevcOk = !!(__hevcCap.wc || __hevcCap.hw || __hevcCap.main10); } catch (e) { hevcOk = false; }   // 2026-11-18：任一证据即视为支持
      if (hevcOk) runLadder('hevc'); else ladderDone('hevc-unavailable');
      runLadder('avc');
    };
    var hzTick = function () {
      hzN++;
      if (performance.now() - hzT < 500 && hzN < 80) { requestAnimationFrame(hzTick); return; }
      try { __devCap.hz = Math.round(hzN * 1000 / Math.max(1, performance.now() - hzT)); } catch (e) { __devCap.hz = 60; }
      startProbe();
    };
    var _probeStarted = false;
    var startProbe = function () { if (_probeStarted) return; _probeStarted = true; probeLadder(); };
    try { requestAnimationFrame(hzTick); } catch (e) { __devCap.hz = 60; startProbe(); }
    // 2026-11-17 兜底：页面在**后台**打开时 rAF 根本不触发（实测 WebView 切后台/标签不可见就是这样），
    // 能力探测会永远 done=0 → 自动画质退回"写死"的旧逻辑。600ms 后按 60Hz 先把阶梯跑完。
    setTimeout(function () {
      if (_probeStarted) return;
      try { if (!__devCap.hz) __devCap.hz = 60; } catch (e) { }
      startProbe();
    }, 600);
  })();
} catch (e) { __devCap.done = 1; __devCap.why = 'throw'; }
// 等探测跑完（页面启动时的自动画质要用它的结果；最多等 ms 毫秒）
function waitDevCap(ms) {
  return new Promise(function (resolve) {
    if (__devCap.done) return resolve();
    var t0 = Date.now();
    (function tick() {
      if (__devCap.done || Date.now() - t0 >= ms) return resolve();
      setTimeout(tick, 50);
    })();
  });
}

// 2026-11-12 HEVC P1：**页面侧 codec 决策 + 回落**。
// 规则：
//   1) ?codec=hevc 显式指定；否则跟服务端 /h264-status 的 codec（配置 screen.h264.codec，默认 h264）；
//   2) 走 HEVC 前必须能力门禁全过：rtp（SDP 能谈 H265）+ wc（WebCodecs 能配 hvc1）+ hw（有硬件解码器）；
//   3) 任何一环没解出画面/解码器报错，3 秒内自动回 H.264，并记 10 分钟"别再试"，
//      避免在不支持的设备上黑屏-重连死循环。
// 2026-11-13 修（黑屏事故后）：回落禁令原来是 sessionStorage('hevcOffAt')。Android WebView 的
// sessionStorage 会跨进程恢复，用户强杀 App 也清不掉 → 支持 HEVC 的设备被锁死在 H.264，
// 现象是"怎么弄都回不去 HEVC"，而且拦住时没有任何痕迹，排查极慢。三处改动：
//   ① 改成**纯内存变量**：进程/标签页重开必然失效，不再依赖存储清理；
//   ② 只有"确实没有硬件 HEVC（hw=0）"的设备才记 10 分钟；hw=1 的设备最多隔 30 秒再试；
//   ③ 被拦住时写 window.__hevcBlocked，便于诊断/自动化取证。
var HEVC_OFF_AT_MEM = 0;            // 仅内存，不落任何存储
var HEVC_OFF_MS = 10 * 60 * 1000;   // hw=0：10 分钟内别反复试
var HEVC_RETRY_MS = 30 * 1000;      // hw=1：最多隔 30 秒再试一次
// 2026-11-13（HEVC 协商被拒）：getCapabilities 说能收 H265，不代表浏览器**在 answer 里真的接受**。
// 实测安卓软件端（WebView）就是这样：能力探测 rtp=1，但侧车回 "codec is not supported by remote"
// （answer 里没有 H265）。这种失败不是"能力不足"，也不是"等待就好"，而是**协商级终局**：
// 再试只会把编码器切来切去（hevc→h264→hevc），画面每轮卡一下，而且日志里看起来像一直没画面。
// 所以协商被拒单独记一条更长的窗口（30 分钟，仍然只在内存里，页面重开就重试一次）。
var HEVC_NEG_FAIL_AT = 0;                    // 本轮会话里"协商被拒"的时刻（仅内存）
var HEVC_NEG_FAIL_MS = 30 * 60 * 1000;       // 30 分钟内不再拿 HEVC 去撞同一堵墙
function hevcNegFailed() {
  return !!HEVC_NEG_FAIL_AT && (Date.now() - HEVC_NEG_FAIL_AT) < HEVC_NEG_FAIL_MS;
}
function hevcFallbackBlocked() {
  if (HEVC_NEG_FAIL_AT) return (Date.now() - HEVC_NEG_FAIL_AT) < HEVC_NEG_FAIL_MS;
  if (!HEVC_OFF_AT_MEM) return false;
  // 2026-11-17：能力探测没跑完（done=0，例如页面在后台被冻结）时 hw 恒为 0 ——
  // 那会把回落窗口套成"10 分钟不试 HEVC"，正好把好设备锁在 H.264 上（实测就是这么卡住的）。
  // 探测结果未知时一律用短窗口（30 秒），别用长窗口。
  var _hwKnown = !!__hevcCap.done;
  var win = (!_hwKnown || __hevcCap.hw) ? HEVC_RETRY_MS : HEVC_OFF_MS;
  return (Date.now() - HEVC_OFF_AT_MEM) < win;
}
// 2026-11-17（调试开关）：URL 带 ?nohevc=1 → 页面按"这台设备吃不动 HEVC"处理。
// 用途：验证"非 HEVC 设备走第二路 H.264"这条链路（生产不会带这个参数，行为不变）。
try { if (/[?&]nohevc=1(&|$)/.test(location.search)) { window.__paNoHevc = 1; } } catch (e) { }
function markHevcFallback(why) {
  HEVC_OFF_AT_MEM = Date.now();
  // 只有"侧车明确说对端不支持这个 codec"才算协商级终局。
  // 注意别把普通失败也锁 30 分钟：answer 失败还可能是 503（编码器没起来）、sid 对不上等，
  // 那些是短时故障，用下面的 30 秒/10 分钟窗口就够了。
  var _w = String(why || '');
  if (_w.indexOf('answer') === 0 && /codec is not supported by remote|unsupported codec/i.test(_w)) HEVC_NEG_FAIL_AT = Date.now();
  try { console.log('hevc: 已记回落（' + why + '），' + (HEVC_NEG_FAIL_AT ? '协商被拒，30 分钟' : (__hevcCap.hw ? '30 秒' : '10 分钟')) + '内不再尝试'); } catch (e) { }
}
function hevcCapReady() {
  // 2026-11-17：不能要求 rtp（那是 WebRTC 的 H.265 能力）。平板实测 rtp=0 但 WS+HEVC 正常，
  // 以前这里要 rtp → 设置里谎报"本机不支持 HEVC"、重试按钮也拒绝执行。
  return !!(__hevcCap.wc && __hevcCap.hw);
}
function hevcCapText() {
  return 'rtp=' + (__hevcCap.rtp | 0) + ' wc=' + (__hevcCap.wc | 0) + ' hw=' + (__hevcCap.hw | 0) + ' done=' + (__hevcCap.done | 0);
}
// 2026-11-21：电脑端"为什么没切成 HEVC"的人话。以前拿到 avc1 init 只能静默接受，
// 用户看到的就是"点了重试一点反应都没有"，所以服务端现在把原因随 init 一起发过来。
function hevcSrvWhyText(code) {
  var c = String(code || '');
  if (c === 'others') return '还有别的设备在看，重启编码器会打断它们';
  if (c === 'config-h264') return '电脑端配置固定在 H.264（screen.h264.codec）';
  if (c === 'no-hevc') return '这台电脑没有可用的 HEVC 编码器';
  if (c === 'encoder-h264') return '编码器重启后仍然是 H.264';
  return c ? ('原因 ' + c) : '电脑端仍在用 H.264';
}
// 2026-11-21（用户定）：**硬 H.264** —— 这个页面上下文根本没有 WebCodecs（http 入口 / 老浏览器），
// 或用户显式 ?nohevc=1。这不是"探测说不行"（那可能是误报），而是通道层面拿不到 HEVC（RTC 也不认 H.265）。
// 服务端据此在"单设备"时把主路临时切成 H.264，别让它掉进 5fps 的 MJPEG 兜底。
function hevcHardH264() {
  try { if (window.__paNoHevc) return 1; } catch (e) { }
  try { return (typeof VideoDecoder === 'undefined') ? 1 : 0; } catch (e) { return 1; }
}
// 2026-11-14：设置 →「画质与流量」里的 HEVC 状态 + 「重试 HEVC」按钮。
// 只做两件事：读状态、清掉内存里的回落限制后重连。**不自动重试、不动编码参数**。
window.__hevcState = function () {
  try {
    var now = Date.now();
    var left = 0;
    if (HEVC_NEG_FAIL_AT) left = HEVC_NEG_FAIL_MS - (now - HEVC_NEG_FAIL_AT);
    else if (HEVC_OFF_AT_MEM) left = (__hevcCap.hw ? HEVC_RETRY_MS : HEVC_OFF_MS) - (now - HEVC_OFF_AT_MEM);
    var cur = "", chan = "";
    try {
      if (state.mode === "h264" && h264 && h264.ws) { cur = String(h264.codec || ""); chan = "ws"; }
      else if (window.__rtc264 && window.__rtc264.codec) { cur = String(window.__rtc264.codec); chan = "rtc"; }
    } catch (e) { }
    return {
      caps: { wc: __hevcCap.wc | 0, hw: __hevcCap.hw | 0, main10: __hevcCap.main10 | 0, rtp: __hevcCap.rtp | 0, done: __hevcCap.done | 0 },
      ready: hevcCapReady(), blocked: hevcFallbackBlocked(), negFail: !!HEVC_NEG_FAIL_AT,
      retryInMs: left > 0 ? left : 0, codec: cur, chan: chan, wsFailed: (window.__paWsHevcFailed === 1), native: (window.__paNativeEncoder === true),
      // 2026-11-23：实际后端（nvenc/mf/ffmpeg）。标签与诊断都用它，别用 native
      backend: String(window.__paEncBackend || '')
    };
  } catch (e) { return { caps: {}, ready: false, blocked: false, retryInMs: 0, codec: "" }; }
};
window.__paHevcRetry = function () {
  try {
    if (!hevcCapReady()) {
      // 2026-11-21：http（非安全上下文）下 window.VideoDecoder 根本不存在，探测永远 done=0。
      // 这时说"这台设备不支持 HEVC"是把"地址不对"怪到手机上 —— 客户就是这么被误导的。
      if (!window.isSecureContext) return { ok: false, why: "当前是 http 地址：浏览器不给 WebCodecs，换 https 地址再试" };
      return { ok: false, why: "这台设备不支持 HEVC（" + hevcCapText() + "）" };
    }
    HEVC_OFF_AT_MEM = 0; HEVC_NEG_FAIL_AT = 0;
    // 2026-11-27【审计 F11】：给服务端一个"这是用户手动点的"信号，用来清掉它那边的重试刹车
    // （codecSwitchFailAt / autoHevcOffUntil）。10 秒内有效，见 WS URL 的 hevcRetry=1。
    try { window.__paHevcManualAt = Date.now(); } catch (eM) { }
    // 2026-11-29：先让服务端清掉 HEVC 软护（HEVC_AVAIL / hevcDownUntil），否则这个按钮等于没按。
    // 为什么：服务端连续 3 次编 HEVC 失败会把 HEVC_AVAIL 置 false 并冷却 30 分钟，而它的 WS 分支
    // 又用同一个 HEVC_AVAIL 判断（回 no-hevc）→ 只清本地标记的话，用户点了只会看到"还是 H.264"。
    // 失败静默：网络不通也照常走后面的重连，绝不让这一句挡住按钮。
    try {
      fetch('/hevc-retry?k=' + encodeURIComponent(KEY), { method: 'POST', cache: 'no-store' }).catch(function () { });
    } catch (eHR) { }
    // 2026-11-21：清掉上一次"电脑端没切"的原因，否则面板会一直显示旧理由
    try { window.__paHevcSrvWhy = ""; window.__paHevcSrvWhyAt = 0; } catch (e0b) { }
    // 2026-11-17：WS 这条路的回落标记也要清（以前只清 RTC 的，WS 模式下这个按钮等于没生效）
    try { window.__paWsHevcFailed = 0; window.__paWsHevcTriedH264 = 0; } catch (e0) { }
    // 当前走 WS（WebCodecs）就重启 WS；走 RTC 才走 RTC
    var onWsMode = false;
    try { onWsMode = (state.mode === "h264" && !(window.__rtc264 && window.__rtc264.pc)); } catch (e1) { }
    if (onWsMode) { try { restartH264(); } catch (e2) { } return { ok: true, chan: "ws" }; }
    var r = window.__rtc264;
    if (r && r.codec === "hevc" && r.pc && r.pc.connectionState === "connected") return { ok: true, already: true };
    if (typeof rtc264Retry !== "function") return { ok: false, why: "页面还没准备好，稍后再试" };
    rtc264Retry("manual-hevc-retry");
    return { ok: true, chan: "rtc" };
  } catch (e) { return { ok: false, why: String((e && e.message) || e) }; }
};
function hevcRowBind(box) {
  try {
    var st = box.querySelector("#hevcState");
    var msg = box.querySelector("#hevcMsg");
    var btn = box.querySelector("#hevcRetry");
    if (!st || !msg || !btn) return;
    function paint() {
      try {
        var s = window.__hevcState();
        var cur = s.codec === "hevc" ? "HEVC" : (s.codec === "h264" ? "H.264" : "未连接");
        var chTxt = s.chan === "ws" ? "（WebSocket·页面解码）" : (s.chan === "rtc" ? "（WebRTC）" : "");
        // 2026-11-23：标签改用**实际后端**（nvenc/mf/ffmpeg）。原来读 native（= 下一个会不会用
        // nvenc），会把跑着 ffmpeg 的机器显示成"零拷贝编码"，排查时被它带偏过。
        var _bt = String(s.backend || '');
        var _btTag = _bt === 'nvenc' ? " · 零拷贝" : (_bt === 'mf' ? " · 核显硬编" : (_bt === 'ffmpeg' ? " · 通用编码" : ""));
        st.textContent = cur + chTxt + (s.blocked ? "（HEVC 已暂停）" : "") + _btTag;
        st.style.color = s.codec === "hevc" ? "#8CE58C" : (s.blocked ? "#ffb454" : "#c9ccd1");
        if (s.blocked) {
          msg.textContent = "HEVC 遇到问题后页面自动停用了它" + (s.retryInMs > 0 ? ("（约 " + Math.ceil(s.retryInMs / 1000) + " 秒后会自动再试）") : "") + "；网络恢复后可以点右边按钮立刻重试";
        } else if (!s.ready) {
          // 2026-11-21：http 入口下 HEVC 永远不可能（WebCodecs 是安全上下文专属），
          // 但探测结果只是全 0 —— 以前这行写"本机不支持 HEVC"，把地址问题说成设备问题。
          if (!window.isSecureContext) {
            msg.textContent = "当前是 http 地址打开：浏览器不给 WebCodecs，HEVC 用不了；换成 https 地址（安装目录 screen-url.txt 那个）就有 HEVC";
          } else {
            msg.textContent = "本机不支持 HEVC（" + JSON.stringify(s.caps) + "），只能用 H.264";
          }
        } else if (s.codec === "hevc") {
          msg.textContent = "正在用 HEVC（更省流量、更清晰）";
        } else if (window.__paPcEnc && window.__paPcEnc.hevc === false) {
          // 2026-11-17：这台电脑编不了 HEVC 时如实说明，别让用户点右边白试。
          // 2026-11-25：原文写死「只有 NVIDIA 显卡才能编 HEVC」，但 2026-11-24 起 AMD/Intel 也能
          // 经 Media Foundation 编 HEVC（自研 mf-dual）。走到这里说明**这台机器实测编不出来**，
          // 所以只说这台机器不行，不替显卡厂商下结论（文案别再把 AMD/Intel 一票否决）。
          msg.textContent = "这台电脑实测编不了 HEVC（显卡或驱动不支持），画面固定用 H.264"
            + (window.__paPcEnc.mfHw ? "；已启用显卡的硬件编码（Media Foundation）" : "（当前是 CPU 软件编码）");
          try { btn.disabled = true; btn.style.opacity = '.45'; btn.style.cursor = 'not-allowed'; } catch (e2) { }
        } else if (window.__paHevcSrvWhy) {
          // 2026-11-21：电脑端把"为什么没切成 HEVC"随 init 发过来了（还有别人在看 / 配置固定 H.264 /
          // 编码器重启后仍是 H.264）。以前这里永远写“点右边可切回”，用户点了没反应、也没任何解释。
          msg.textContent = "电脑端没切到 HEVC：" + hevcSrvWhyText(window.__paHevcSrvWhy) + "；点右边可再试";
        } else {
          msg.textContent = "本机支持 HEVC，当前是 H.264；点右边可切回 HEVC";
        }
        // 2026-11-23：在这一行末尾统一挂「定位问题」入口（不改上面任何原有文案）。
        // 点进去就是 /clarity-diag：显卡归属 / 采集与编码两道探针 / 最近失败原因 / 一句话结论。
        try {
          var _dtxt = String(msg.textContent || '');
          if (_dtxt && _dtxt.indexOf('定位问题') < 0) {
            var _safe = _dtxt.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            msg.innerHTML = _safe + ' · <a href="/clarity-diag?k=' + encodeURIComponent(KEY) + '" target="_blank" style="color:#7cc4ff;text-decoration:underline">定位问题</a>';
          }
        } catch (e3) { }
      } catch (e) { }
    }
    paint();
    btn.addEventListener("click", function (ev) {
      try { ev.preventDefault(); ev.stopPropagation(); } catch (e) { }
      var r = window.__paHevcRetry() || {};
      if (r.already) { msg.textContent = "当前已经在用 HEVC 了"; return; }
      if (r.ok) { msg.textContent = "已清掉限制，正在重连 HEVC…（大约 2~6 秒）"; try { setNote("正在重试 HEVC…", 4000); } catch (e) { } setTimeout(paint, 2500); setTimeout(paint, 7000); }
      else { msg.textContent = "重试失败：" + (r.why || "未知原因"); }
    });
  } catch (e) { }
}
function waitHevcCap(ms) {
  return new Promise(function (resolve) {
    if (__hevcCap.done) return resolve();
    var t0 = Date.now();
    (function tick() {
      if (__hevcCap.done || Date.now() - t0 >= ms) return resolve();
      setTimeout(tick, 50);
    })();
  });
}
// 返回这一次会话该用的 codec（'h264' | 'hevc'）。st = /h264-status 的结果。
async function resolveSessionCodec(st) {
  // 2026-11-17（调试开关）：?nohevc=1 直接按"这台设备吃不动 HEVC"走，用来验证第二路 H.264
  if (window.__paNoHevc) { try { markHevcFallback('调试 nohevc=1'); setNote('调试：按不支持 HEVC 处理（应走第二路 H.264）', 6000); } catch (e) { } return 'h264'; }
  var explicit = '';
  try { explicit = String(new URLSearchParams(location.search).get('codec') || '').toLowerCase(); } catch (e) { }
  var want = 'h264';
  if (explicit === 'hevc') want = 'hevc';
  // 2026-11-13：原来用 st.codec（**正在跑的**编码器）判断意图 —— 编码器一旦被降级成 h264，
  // 之后每个新页面都跟着要 h264 → 自锁，支持 HEVC 的设备也回不去。
  // 现场实证：设备 hevc=1/1/1/1 却反复 assign stream=1 hevc → switch-to-h264 死循环、
  // 最后两台都挤在 H.264 第二路、甚至没画面。改成看**配置意图** st.codecDefault；
  // 能不能真用 HEVC 仍由下面的能力门禁（rtp/wc/hw）把关，不支持 HEVC 的设备照样回落。
  else if (explicit !== 'h264' && st && (st.codecDefault || st.codec) === 'hevc') want = 'hevc';
  if (want !== 'hevc') return 'h264';
  // 探测是异步的：用户可能页面一打开就点「清晰」，等它 0.9 秒
  await waitHevcCap(900);
  if (!hevcCapReady()) {
    markHevcFallback('能力不足 ' + hevcCapText());
    try { setNote((window.isSecureContext ? ('这台设备不支持 HEVC（' + hevcCapText() + '）') : '当前是 http 地址：浏览器不给 WebCodecs，换 https 地址才有 HEVC') + '，继续用 H.264', 6000); } catch (e) { }
    return 'h264';
  }
  if (hevcFallbackBlocked()) {
    // 被拦住必须留痕：今天黑屏排查慢，就是因为这里静默返回 h264、日志里一点线索都没有
    try {
      window.__hevcBlocked = {
        why: hevcNegFailed() ? 'neg-rejected' : 'fallback-window',
        cap: hevcCapText(), at: Date.now(), memAt: HEVC_OFF_AT_MEM, negAt: HEVC_NEG_FAIL_AT
      };
      console.log('hevc: 被拦住（' + (hevcNegFailed() ? '上次协商被拒，30 分钟内不再试' : '回落窗口内') + '，' + hevcCapText() + '），这次用 H.264');
      // 协商被拒是"设备/内核不接受 H265"，得让用户看懂，否则只会觉得"画质上不去"。
      // 每次页面只提示一次，避免重连时刷屏。
      if (hevcNegFailed() && !window.__hevcNegNoted) {
        window.__hevcNegNoted = 1;
        setNote('这台设备的浏览器不接受 H.265，已继续用 H.264（30 分钟内不再尝试）', 8000);
      }
    } catch (e2) { }
    return 'h264';
  }
  return 'hevc';
}

async function rtc264Stats() {
  const R = RTC264, pc = R.pc;
  if (!pc) return;
  // 2026-11-10：把 video 元素尺寸贴合到视频实际显示区域（object-fit:contain 后的区域），
  // 不再撑满全屏。原来 #vid 是 width:100%;height:100% + contain —— 元素仍占满屏幕，
  // 浏览器按整个元素面积合成。实测：全屏时渲染管线跟不上 → 积压 → Chrome 自适应加大
  // jitter buffer → 「缓」1 分钟涨到 300ms（安卓和 iPhone 17 Pro 一样）；
  // 把元素缩到 480px 宽后缓冲立刻不涨。这里按原比例居中，视觉上和以前一模一样（黑边由容器背景提供）。
  try {
    if (vid && vid.videoWidth > 0) {
      const _pe = vid.parentElement || document.body;
      const _cw = _pe.clientWidth || window.innerWidth;
      const _ch = _pe.clientHeight || window.innerHeight;
      const _va = vid.videoWidth / vid.videoHeight;
      const _ca = _cw / _ch;
      let _w, _h;
      if (_va > _ca) { _w = _cw; _h = Math.round(_cw / _va); } else { _h = _ch; _w = Math.round(_ch * _va); }
      if (Math.abs((vid.clientWidth || 0) - _w) > 2 || Math.abs((vid.clientHeight || 0) - _h) > 2) {
        vid.style.inset = "auto";
        vid.style.left = Math.round((_cw - _w) / 2) + "px";
        vid.style.top = Math.round((_ch - _h) / 2) + "px";
        vid.style.width = _w + "px";
        vid.style.height = _h + "px";
      }
    }
  } catch (e) { }
  try {
    const st = await pc.getStats();
    const cands = {};
    let br = 0, fr = 0, fd = 0, path = '', jb = 0, jbc = 0, lost = 0, pli = 0;
    let bestPair = null, bestBytes = -1;
    st.forEach(function (r) { if (r.type === 'local-candidate' || r.type === 'remote-candidate') cands[r.id] = r; });
    st.forEach(function (r) {
      if (r.type === 'inbound-rtp' && r.kind === 'video') {
        br = r.bytesReceived || 0; fr = r.framesReceived || 0; fd = r.framesDecoded || 0;
        jb = r.jitterBufferDelay || 0; jbc = r.jitterBufferEmittedCount || 0;
        lost = r.packetsLost || 0;
        pli = r.pliCount || 0;
      }
      // 原来取「最后一条 succeeded 的 candidate-pair」，同时存在多条通路时会随机显示成中继/直连；
      // 现在优先取浏览器标记的 selected 通路，没标记就取实际流量最大的那条（2026-11-06 体检）。
      if (r.type === 'candidate-pair' && r.state === 'succeeded') {
        const bytes = (Number(r.bytesReceived) || 0) + (Number(r.bytesSent) || 0);
        const sel = r.selected === true;
        const bestSel = !!(bestPair && bestPair.selected === true);
        if (!bestPair) { bestPair = r; bestBytes = bytes; }
        else if (sel && !bestSel) { bestPair = r; bestBytes = bytes; }
        else if (sel === bestSel && bytes > bestBytes) { bestPair = r; bestBytes = bytes; }
      }
    });
    if (bestPair) { const c = cands[bestPair.localCandidateId]; if (c) path = c.candidateType; }
    const vw = vid.videoWidth || 0;
    // 2026-11-10：WebCodecs 接收端启用后，RTP 被 transform 拦走，<video> 拿不到解码权，
    // videoWidth 永远是 0。原来只看 videoWidth 会把 firstVideo 一直判成 false，
    // 12 秒后 watchdog 触发 rtc264Retry -> 黑屏重连 -> 又 12 秒 -> 无限循环。
    // 所以两种"有画面"都算：<video> 有尺寸，或者 WebCodecs 已经绘出过帧。
    const wcAlive = !!(window.__wc264 && window.__wc264.on && window.__wc264.frames > 0);
    if (vw > 0 || wcAlive) {
      if (!R.firstVideo) R.playStart = Date.now();   // 出第一帧的时刻：头 2 秒的帧率不可信
    if (!R.firstVideo) { clearTimeout(R.noVideoTimer); R.noVideoTimer = 0; }
      R.firstVideo = true; R.attempts = 0;
      if (R.watchdog) { clearTimeout(R.watchdog); R.watchdog = null; }
      // 首次出画面后给一次流量提醒（每台设备只提示一次）。
      // 2026-11-10：GB/时 不再写死 8.9 —— 发布版和自用版用同一套码率上限，默认码率也可能被改到
      // 50/100 Mbps，写死的数字会变成假话。这里按**实际生效的码率**算。
      if (!R.flowHinted) {
        R.flowHinted = true;
        try {
          if (localStorage.getItem('hint.flow') !== '1') {
            localStorage.setItem('hint.flow', '1');
            setTimeout(function () {
              // 问服务端当前实际生效的码率，别猜
              fetch('/h264-quality?k=' + encodeURIComponent(KEY), { cache: 'no-store' })
                .then(function (r) { return r.json(); })
                .then(function (j) {
                  const k = Number(j && j.kbps) || 20000;
                  const gb = Math.round((k * 3600) / 8 / 1024 / 1024 * 10) / 10;
                  try { setNote('提示：清晰模式很费流量（约 ' + gb + ' GB/小时）；用手机流量时建议调低画质，或点「流畅」', 9000); } catch (e) { }
                })
                .catch(function () {
                  try { setNote('提示：清晰模式很费流量；用手机流量时建议调低画质，或点「流畅」', 9000); } catch (e) { }
                });
            }, 6000);
          }
        } catch (e) { }
      }
    }
    // 冻结自愈：前台时 framesReceived 不再增长（服务端重启/链路假死）就主动重连。
    // 注意不能用 video.currentTime 判断——MediaStream 的 currentTime 是照播的，
    // 服务端死了它也照涨（上一版就踩了这个坑，画面冻结 20 秒都没重连）。
    // 2026-11-09 修：画面**静止**时编码器会降码率，某些 2.5 秒窗口里 bytes 可能真的不涨，
    // 于是被误判成"冻结"→ 强制重连 → 用户看到帧率掉成"…"并卡一下（用户实测反馈）。
    // 现在多一道确认：先问服务端 /h264-status，它还活着就只清零计时、不重连。
    const nowMs = Date.now();
    if (!document.hidden && vw > 0) {
      if (fr > (R.lastFr || 0) || br > (R.lastBr || 0)) { R.lastFr = fr; R.lastBr = br; R.frozenSince = 0; }
      else if (!R.frozenSince) { R.frozenSince = nowMs; }
      else if (nowMs - R.frozenSince > 2500 && !R.frozenProbe) {
        R.frozenProbe = true;
        const since = R.frozenSince;
        serverUp264().then(function (up) {
          R.frozenProbe = false;
          if (R.frozenSince !== since) return;          // 期间有新帧了，什么都不用做
          if (up) {
            // 服务端活着 → 只是画面静止（编码器低频输出），不清零会影响后续判断，但绝不重连
            try { console.log('rtc264: 2.5s 无新帧但服务端在线（画面静止），不重连'); } catch (e) { }
            R.frozenSince = 0;
            R.lastFr = fr; R.lastBr = br;
            return;
          }
          R.frozenSince = 0; R.lastFr = fr; R.lastBr = br;
          try { console.log('rtc264: 画面冻结（服务端也失联），主动重连'); } catch (e) { }
          rtc264Retry('frozen');
        }).catch(function () {
          R.frozenProbe = false;
          R.frozenSince = 0; R.lastFr = fr; R.lastBr = br;
          rtc264Retry('frozen');
        });
        return;
      }
    } else { R.lastFr = fr; R.lastBr = br; R.frozenSince = 0; }
    const how = path === 'relay' ? '中继' : (path === 'srflx' || path === 'prflx' ? '直连(NAT)' : (path === 'host' ? '直连' : pc.iceConnectionState));
    // 2026-11-10：WebCodecs 模式下画面不走浏览器 jitter buffer，
    // 实测「缓」涨到 300ms 时 WebCodecs 那边的帧率仍是 87fps、延迟由我们自己的解码管线决定。
    // 所以这里在 WebCodecs 生效时显示真实链路延迟（帧从解码到绘制的间隔），而不是误导性的 jitterBufferDelay。
    let _wcBufOverride = -1;
    try {
      // 2026-11-11 看门狗（第三版）：改成"有恢复路径"的状态机。
      //
      // 第二版的两个硬伤（今天实测确认）：
      //   ① 重建接收端后没有重置 lastFrameAt → 看门狗拿着**重建前**的旧时间戳继续判"卡住"，
      //      3 次重建名额在约 5 秒内烧光，于是过早 gaveUp；
      //   ② 外层条件是 __wc264.on && ...，gaveUp 把 on 置 false 之后**整块看门狗不再执行** ——
      //      冷却、重连、任何恢复路径都没有了，只能整页刷新/重连才回来。
      //      这正是"画面静止 + 不停重新连接"的成因（也违反 10287a02：false 必须有恢复路径）。
      //
      // 第三版的规则：
      //   · 只在"该有画面"时判卡：清晰模式 + 页面可见 + PeerConnection 已连接；
      //   · 出帧即清零连续失败计数（restarts 是**连续**失败数，不是终身计数）；
      //   · 放弃 ≠ 永久：救不回就回退浏览器解码，**60 秒后自动再试**；
      //   · 另外盯住浏览器解码这条兜底路：两条路都 >10 秒没有新帧 → 才升级成一次重连，
      //     并且限流 60 秒一次，避免变成"重连风暴"。
      const _wc0 = window.__wc264;
      if (_wc0 && _wc0.lastFrameAt) {
        if (_wc0.on) {
          _wcBufOverride = Math.max(0, Date.now() - _wc0.lastFrameAt);
          // 2026-11-13：这个值 = "现在 − 上一帧到达时刻"，主线程帧回调一停（后台标签页被浏览器节流）
          // 就会涨成几十万毫秒，HUD 上显示成"缓 375828ms"这种天文数字，纯误报。
          // 超过 3 秒就说明这个数不可信，干脆不用它（回落到 jitterBufferDelay 那一栏）。
          if (_wcBufOverride > 3000) _wcBufOverride = -1;
        }
        try {
          const _wc = _wc0;
          const _R = window.__rtc264 || {};
          const _pc2 = _R.pc;
          const _pcAlive = !!(_pc2 && (_pc2.connectionState === 'connected' || _pc2.connectionState === 'completed'));
          const _now = Date.now();
          const _shouldBeLive = (state.mode === 'h264') && !document.hidden && _pcAlive;
          if (!_shouldBeLive) {
            // 切后台 / 换模式 / 电脑端没连上：不判卡，也不累积任何"卡住"的状态
            _wc._lastDec = undefined; _wc._lastRtp = undefined;
            _wc._vidFramesLast = undefined; _wc._vidStallSince = 0;
          } else {
            // 冷却结束 → 重新武装（恢复路径）
            if (_wc.gaveUp && (_now - (_wc.gaveUpAt || 0)) > 60000) {
              try { console.log("wc264: 冷却结束，重新尝试 WebCodecs"); } catch (e0) { }
              _wc.gaveUp = false; _wc.restarts = 0; _wc.lastFrameAt = _now;
              _wc._lastDec = undefined; _wc._lastRtp = undefined;
              try { if (_pc2) _wc.start(_pc2); } catch (e1) { }
            }
            if (_wc.on) {
              // ---- WebCodecs 生效中：判"卡了"或"解码器僵死" ----
              const _st = _wc.stats;
              let _stuck = false;
              if (_st) {
                const _rtpNow = Number(_st.rtp || 0), _decNow = Number(_st.decoded || 0);
                // 僵死：RTP 还在进（至少 30 包）但解出来的帧数不涨 —— 光看时间戳发现不了
                if (_wc._lastDec !== undefined && _wc._lastRtp !== undefined
                  && (_rtpNow - _wc._lastRtp) >= 30 && _decNow <= _wc._lastDec) _stuck = true;
                _wc._lastDec = _decNow; _wc._lastRtp = _rtpNow;
              }
              const _stall = _now - (_wc.lastFrameAt || 0);
              if (!_wc.restarting && (_stall > 8000 || _stuck)) {
                _wc.restarts = (_wc.restarts || 0) + 1;
                if (_wc.restarts <= 3) {
                  _wc.restarting = true;
                  try { console.log("wc264: " + (_stuck ? "解码器僵死" : "卡了 " + _stall + "ms") + "，第 " + _wc.restarts + " 次重建接收端"); } catch (e2) { }
                  try { _wc.stop(); } catch (e3) { }
                  setTimeout(function () {
                    try { _wc.restarting = false; } catch (e4) { }
                    try {
                      const _p3 = window.__rtc264 && window.__rtc264.pc;
                      if (_p3 && state.mode === 'h264' && !_wc.on) {
                        _wc.lastFrameAt = Date.now();   // 给新接收端宽限期，别让旧时间戳立刻再触发一轮
                        _wc._lastDec = undefined; _wc._lastRtp = undefined;
                        _wc.start(_p3);
                      }
                    } catch (e5) { }
                  }, 1200);
                } else if (!_wc.gaveUp) {
                  _wc.gaveUp = true; _wc.gaveUpAt = _now;
                  try { console.log("wc264: 连续 3 次重建都没救回来，先回退浏览器解码，60 秒后自动再试"); } catch (e6) { }
                  try { _wc.stop(); } catch (e7) { }
                }
              }
            } else {
              // ---- WebCodecs 没启用（不支持 / 冷却中 / 刚 stop）：盯住浏览器解码这条兜底路 ----
              try {
                // 必须先确认"确实有视频轨道"（videoWidth>0），否则还没接到画面就会误判成
                // "两条路都死"，每 60 秒白重连一次（真机上会表现成莫名其妙的周期性重连）。
                const _vid = document.getElementById('vid');
                const _hasTrack = !!(_vid && _vid.videoWidth > 0);
                if (!_hasTrack) {
                  _wc._vidFramesLast = undefined; _wc._vidStallSince = 0;
                } else {
                  const _vfc = videoFrameCount();
                  if (_wc._vidFramesLast === undefined || _vfc > _wc._vidFramesLast) {
                    _wc._vidFramesLast = _vfc; _wc._vidStallSince = 0;
                  } else if (!_wc._vidStallSince) {
                    _wc._vidStallSince = _now;
                  } else if ((_now - _wc._vidStallSince) > 10000 && (_now - (_wc._mediaRetryAt || 0)) > 60000) {
                    _wc._mediaRetryAt = _now; _wc._vidStallSince = 0; _wc.restarts = 0;
                    try { console.log("wc264: WebCodecs 与浏览器解码都没有新帧（>10s），重连会话"); } catch (e8) { }
                    try { rtc264Retry('media-dead'); } catch (e9) { }
                  }
                }
              } catch (e10) { }
            }
          }
        } catch (e) { }
      }
    } catch (e) { }
    const bufMs = jbc > 0 ? Math.round((jb / jbc) * 1000) : 0;

    // 2026-11-10：解码器扛不住当前帧率 → 自动降档（手机端实测：解码队列攒到 1481 帧 ≈25 秒，
    // 画面越拖越卡、HUD 显示静止，而丢包/PLI 全是 0）。
    //
    // 2026-11-10 第二次修（用户反馈"有时候会误判"）：判据从"一次队列事件"改成**持续性**判定。
    // 之前的两个误判来源：
    //   · 场景突变（全屏/换窗口）会吐巨帧（历史实测单帧 688KB），解码器瞬时卡一下就把队列顶到 30，
    //     清空后可能再顶一次 → 12 秒内 2 次重建 → 直接降半档，而设备其实完全够用；
    //   · 只砍半（240→120→60→30）步骤太粗，且**只降不升**，一次瞬时误判会挂一整个会话。
    // 现在的判据（三选二不算，必须同时满足）：
    //   ① worker 因队列堆积重建过 ≥2 次（清空后又堆 = 真的吃不下，不是一次抖动）；
    //   ② 最近 10 秒（5 个采样）我们**自己画布的出帧率**平均不到输入帧率的 85%
    //      —— 这是"设备真的解不动"的直接证据，场景突变不会把 10 秒平均拉下来；
    //   再加上 90 秒冷却；降一档（按 30/60/90/120/240 标准档位，不再砍半）。
    // 恢复：连续 5 个采样画满 90% 且期间没重建 → 计一次"稳定"，攒够 15 次（约 30 秒）回一档，
    // 每次会话最多回 2 档、且不超过用户存过的选择（hqFps）—— 误判能自己修回来，也不会来回抖。
    try {
      const _w = window.__wc264;
      if (_w && _w.on && _w.stats) {
        const _now = Date.now();
        const _rs = _w.resyncs | 0;
        // ① worker 重建计数变化
        if (_rs !== (_w._rsSeen | 0)) { _w._rsSeen = _rs; _w._rsAt = _now; }
        // ② 自己画布的出帧率（2 秒一个采样，保留 5 个 ≈10 秒）
        const _nf = _w.frames | 0;
        if (!RTC264.drawAt) { RTC264.drawAt = _now; RTC264.drawN = _nf; }
        else if (_now - RTC264.drawAt >= 1500) {
          const _dt = (_now - RTC264.drawAt) / 1000;
          const _df = (_nf - (RTC264.drawN | 0)) / _dt;
          RTC264.drawAt = _now; RTC264.drawN = _nf;
          RTC264.dw = RTC264.dw || [];
          RTC264.dw.push(Math.max(0, _df));
          if (RTC264.dw.length > 10) RTC264.dw.shift();
        }
        const _avgDraw = (RTC264.dw && RTC264.dw.length >= 8)
          ? (RTC264.dw.reduce(function (a, b) { return a + b; }, 0) / RTC264.dw.length) : 0;
        // 2026-11-10 修（独立审查 P1-1）：inFps 原来只在 h264QualityBind 里赋值，而那个函数
        // 只有"用户打开设置面板"才跑 → 不开设置，_need 恒为 false，自动降档**永不触发**（功能回归）。
        // 现在每 ~10 秒直接问服务端要一次当前帧率，与设置面板解耦。
        if (!RTC264.inFpsAt || _now - RTC264.inFpsAt > 10000) {
          if (!RTC264.inFpsAt) RTC264.inFpsAt = _now;   // 防抖：请求在飞的时候不要连发
          fetch('/h264-quality?k=' + encodeURIComponent(KEY), { cache: 'no-store' })
            .then(function (r) { return r.json(); })
            .then(function (j) {
              const f = Number(j && j.fps) || 0;
              if (f > 0) { RTC264.inFps = f; RTC264.inFpsAt = Date.now(); }
            })
            .catch(function () { });
        }
        const _in = Number(RTC264.inFps) || 0;
        // 2026-11-12（重要）：**页面在后台/息屏时，两条降档判据都必须跳过**。
        // 实测踩到：手机切后台后 rAF 掉到 30、画出也跟着掉，于是被判成"设备吃不下"，
        // 一路降到 30fps；用户切回来时画面糊成一片，还得手动改回去。
        const _hidden = (typeof document !== 'undefined' && document.hidden === true);
        // 2026-11-18：去掉 「_avgDraw > 0」 这个前提 —— 它就是"卡住不降档"的另一半原因：
        // 真卡死时画布**一帧都不画**（_avgDraw = 0），「_avgDraw > 0」 反而不成立 → 判据永远过不了。
        // 0 帧本身就是"设备吃不下"的最强证据，必须算进去。
        const _need = !_hidden && _in > 0 && _avgDraw < _in * 0.85;
        // 2026-11-18（修回归）：「resyncs」 从 2026-11-14 起恒为 0（不再重建解码器），
        // 所以原来那条 「_rs >= 2」 永远不成立 → 降档判据少了一半。
        // 现在改用 worker 新上报的 「backlogWaits」（停喂等关键帧的次数）：
        // 15 秒内积压 ≥2 次 = 解码器真的持续吃不下（不是一次抖动），应该降档。
        const _bw = _w.backlogWaits | 0;
        const _backlogHot = (_bw >= 2 && _w.backlogAt && _now - _w.backlogAt < 15000);
        const _rsHot = _backlogHot || (_rs >= 2 && _w._rsAt && _now - _w._rsAt < 12000);
        // 启动宽限：连上后的前 15 秒出帧率天然偏低（解码器预热 + 首批关键帧），不参与判断。
        // 实测启动瞬间 worker 也会因为首批突发重建 1~2 次，两个信号凑一起会误判成"设备吃不下"。
        const _warm = _now - (R.playStart || 0) < 15000;
        // 2026-11-12（A 方案：跟随实际刷新率）：新增第二条降档依据。
        // 实测手机上：屏幕 120Hz，但 **WebView 的 rAF 只给到 ~104** → 编码 120 时
        // 每 5 帧就丢 1 帧（diag 里 over 一直涨），画面反而比"编码降到屏幕能给的值"更抖。
        // 这条不要求 worker 重建（_rsHot），只看持续性的出帧不足，且用稳定后的 _dispRate
        // 判断，避免被瞬时抖动误伤。步进仍走标准档位（30/60/90/120/240）。
        const _dispLow = (typeof _dispRate === 'number' && _dispRate >= 60 &&
                          _in > 0 && _dispRate < _in * 0.88);
        // 2026-11-12（傍晚）：节流（页面不可见 / rAF 被浏览器压低）期间**绝不自动降档**。
        // 实测踩过：手机变暗的几十秒里画出率掉到 76/120，页面把它当成"解不动"自动降到 90fps，
        // 写进会话后整段画质就低了一档 —— 根因根本不是设备能力。
        const _thrNow = (typeof _pqThrottled === 'function') ? _pqThrottled() : false;
        const _need2 = !_hidden && !_thrNow && !_warm && _dispLow && _avgDraw > 0 && _avgDraw < _in * 0.92;
        // 2026-11-13（弱网"自动降档风暴"）：
        // 实测 8% 丢包时 90 秒内连降 7 档、每次都 kill+重启 ffmpeg，解码器重建 31 次 —— 比丢包本身还伤。
        // 三条保护：
        //   ① **网络坏的时候不许把"出帧不足"算成设备吃不下**（丢包/断链会让画出率掉下来）；
        //   ② 每个页面会话最多自动降 2 档（降档要重启编码器，代价极高）；
        //   ③ 每次降档之间至少 90 秒（原来就有，但如果被重连重置就会失效，改成用不随重连清空的累计值）。
        let _netLossy = false;
        try {
          const _lw = window.__wc264 || {};
          const _lostNow = Number(_lw.lost || 0);
          const _gapsNow = Number((_lw.stats && _lw.stats.gaps) || 0);
          if (RTC264._nlAt === undefined) { RTC264._nlAt = _now; RTC264._nlLost = _lostNow; RTC264._nlGaps = _gapsNow; }
          // 2026-11-19：原来写 (RTC264._nlAt | 0)，位或零会把毫秒时间戳截成 32 位 → 这个
          // 5000ms 窗口判定**永远成立**，等于"每帧都刷新基线"，弱网判断形同虚设。
          if (_now - (Number(RTC264._nlAt) || 0) >= 5000) {
            const _dLost = _lostNow - (RTC264._nlLost | 0);
            const _dGaps = _gapsNow - (RTC264._nlGaps | 0);
            if (_dLost >= 2 || _dGaps > 0) RTC264._nlBadUntil = _now + 15000;   // 15 秒内不怪设备
            RTC264._nlAt = _now; RTC264._nlLost = _lostNow; RTC264._nlGaps = _gapsNow;
          }
          _netLossy = _now < (RTC264._nlBadUntil | 0);
        } catch (e) { }
        const _autoDowns = Number(window.__autoDowns | 0);
        // 2026-11-13（用户实测）：全手动模式下仍然被自动降档 → 用户看到"我开的是全手动，它还自己跳"。
        // 手动就是手动：只有 autoFps=true 才允许自动升降；真实解码错误仍走 HEVC 回落/重连，不走这里。
        const _autoFpsOn = (typeof HQMODE !== 'undefined') && HQMODE.autoFps === true;
        // 2026-11-19：原 (RTC264.lastDown | 0) 同理 —— 90 秒间隔守卫一直是失效的，
        // 这就是代码注释里说的"弱网自动降档风暴"（90 秒连降 7 档）能发生的原因之一。
        if (_autoFpsOn && !_netLossy && _autoDowns < 2 && ((_need && _rsHot) || _need2) && !RTC264.downshifting && _now - (Number(RTC264.lastDown) || 0) > 90000) {
          window.__autoDowns = _autoDowns + 1;   // 跨重连累计，别让重连把它清零
          RTC264.downshifting = true;
          RTC264.lastDown = _now;
          RTC264.goodTicks = 0;
          (async function () {
            try {
              const j = await (await fetch('/h264-quality?k=' + encodeURIComponent(KEY), { cache: 'no-store' })).json();
              const cur = Number(j && j.fps) || 60;
              const STEPS = [30, 60, 90, 120, 240];
              let next = 30;
              for (const st of STEPS) { if (st < cur) next = st; }      // 取"比当前小的最大标准档"
              if (next >= cur) { RTC264.downshifting = false; return; } // 已经在最低档
              if (!RTC264.userTarget) RTC264.userTarget = cur;          // 记下用户原本要的档
              setStat('解码跟不上（' + Math.round(_avgDraw) + '/' + cur + 'fps），本次临时降到 ' + next + 'fps…');
              // 2026-11-10 修（重要）：自动降档**只对本次会话生效，不写进记忆**。
              // 之前把降档结果写进 localStorage，结果一次瞬时卡顿（例如手机上同时开了两个页面、
              // 两份解码抢同一个硬件解码器）就被当成"设备上限"永久记住；实测这台手机单独跑
              // 1920x1200@121fps / 54Mbps 完全正常（q=0、丢包 0）——降档把它冤枉地压成了 30fps。
              // 现在：自动降档只发 auto:true 的请求（服务端也不落盘），用户自己的选择永远不变；
              // 刷新页面 / 手动选画质就回到用户想要的值。
              const rj = await (await fetch('/h264-quality', {
                method: 'POST', headers: { 'content-type': 'application/json' },
                body: JSON.stringify(_qBody({ fps: next, auto: true }))
              })).json();
              // 审查 P1-2：基线必须用**服务端实际生效的值**回填（原来写的是降档前的 cur，
              // 导致恢复判据（next 必须大于当前值）永远达不到、_need 长期误判为真 → 可能二次误降）。
              const applied = Number(rj && rj.fps) || next;
              RTC264.inFps = applied;
              RTC264.inFpsAt = Date.now();
              RTC264.downgraded = true;                                 // 只有真降过档才允许走恢复路径
              try { const _fs = document.getElementById('hqFps'); if (_fs) _fs.value = String(applied); } catch (e) { }
              RTC264.dw = [];   // 重新攒窗口，别拿降档前的旧值触发下一步
              setMsg('这台设备解码跟不上，本次已临时降到 ' + applied + 'fps（可在设置里改回；刷新页面也会恢复）', '#ffb454');
            } catch (e2) { } finally { RTC264.downshifting = false; }
          })();
        }
      }
    } catch (e) { }
    // 2026-11-10：自动降档的**恢复路径**（误判自愈，别只降不升）。
    // 判据：**确实降过档**（RTC264.downgraded）＋最近 16~20 秒（≥8 个采样）画布出帧率平均 ≥ 输入帧率的 90%
    // ＋这 20 秒内 worker 没再重建过。攒够 15 个这样的采样（约 30 秒）→ 回一档；每次会话最多回 2 档、
    // 两次之间至少 30 秒，且绝不超过用户存过的选择（hqFps）。
    // 审查 P1-2：原来没有"曾降档"前置 → 打开过一次设置的健康设备会在 30~60 秒后被主动升档（还杀 ffmpeg 重启）。
    try {
      const _w2 = window.__wc264;
      const _in2 = Number(RTC264.inFps) || 0;
      const _autoFpsOn2 = (typeof HQMODE !== 'undefined') && HQMODE.autoFps === true;
      // 2026-11-13（用户实测）：自动模式在好网也会 60→120→90 来回升/降，每次重启编码器造成
      // 1.2 秒级停摆 + 大量 cfg/sps/PLI。自动现在只降不升：一旦降过档就稳定在当前档，
      // 想升画质由用户手动选择。保留这段代码，将来需要“会升”的自动再打开开关。
      const _autoUpEnabled = false;
      if (_autoUpEnabled && _autoFpsOn2 && _w2 && _w2.on && _in2 > 0 && RTC264.dw && RTC264.dw.length >= 8) {
        const _now2 = Date.now();
        const _avg2 = RTC264.dw.reduce(function (a, b) { return a + b; }, 0) / RTC264.dw.length;
        const _stable = _avg2 >= _in2 * 0.9 && !(_now2 - (Number(_w2._rsAt) || 0) < 20000);
        RTC264.goodTicks = _stable ? ((RTC264.goodTicks | 0) + 1) : 0;
        // 2026-11-12（透明化）：自动回升的上限 —— 手动模式认"用户选的档"，
        // 自动模式认"自动起步档"（默认 120），绝不擅自超过。
        const _want = (HQMODE.mode === 'manual')
          ? (Number(HQMODE.lastFps || 0) || Number(localStorage.getItem('hqFps') || 0) || Number(RTC264.userTarget || 0) || 0)
          : (Number(HQMODE.autoStartFps || 0) || 120);
        const _ups = RTC264.ups | 0;
        if (RTC264.downgraded && _want > _in2 && RTC264.goodTicks >= 15 && _ups < 2 &&
            _now2 - (Number(RTC264.lastUp) || 0) > 30000 && !RTC264.downshifting) {
          RTC264.goodTicks = 0;
          RTC264.lastUp = _now2;
          RTC264.ups = _ups + 1;
          (async function () {
            try {
              const j = await (await fetch('/h264-quality?k=' + encodeURIComponent(KEY), { cache: 'no-store' })).json();
              const cur = Number(j && j.fps) || 0;
              const STEPS = [30, 60, 90, 120, 240];
              let next = 0;
              for (const st of STEPS) { if (st > cur && st <= _want) { next = st; break; } }
              if (!next || next <= cur) return;
              setStat('解码跟得上了，恢复到 ' + next + 'fps…');
              const rj = await (await fetch('/h264-quality', {
                method: 'POST', headers: { 'content-type': 'application/json' },
                body: JSON.stringify(_qBody({ fps: next, auto: true }))
              })).json();
              // 审查 P1-2：用服务端实际生效值回填基线；已回到用户要的档就不再算"降档中"，
              // 否则恢复路径会一直挂着、反复尝试。
              const applied = Number(rj && rj.fps) || next;
              RTC264.inFps = applied;
              RTC264.inFpsAt = Date.now();
              // 审查 P1-3：**不要在这里清 ups**（原来清了 → "每次会话最多回 2 档"的额度被还回去 →
              // 对确实吃不下目标档的设备会 60⇄90 无限振荡，88 秒一轮、每轮两次编码器重启）。
              // ups 只由"用户手动改画质"（apply）清零；自动路径用满 2 档就停在低档不再升。
              if (!_want || applied >= _want) { RTC264.downgraded = false; }
              RTC264.dw = [];
              try { const _fs = document.getElementById('hqFps'); if (_fs) _fs.value = String(applied); } catch (e3) { }
              setMsg('画面已经跟得上，帧率恢复到 ' + applied + 'fps', '#8CE58C');
            } catch (e4) { }
          })();
        }
      }
    } catch (e) { }
    // 我们自己的解码器看不到 RTP 序号（transform 拿到的是完整帧），网络丢包时它会把
    // 依赖丢失帧的那些 P 帧照旧解下去 —— 结果就是一整片花屏，直到下一个 IDR（GOP 0.5 秒）。
    // 浏览器自带管线遇到缺包会直接丢弃这些帧，我们绕过了它，所以得自己补这一刀。
    //
    // 注意：真正干活的是下面的 wc264WatchLoss()（600ms 一次，反应快得多）。
    // 这里只做兜底同步（它 2 秒才跑一次，等它发现花屏早就显示 1~2 秒了），
    // 所以不再重复计数、也不再重复发消息，只把基线对上，避免快速轮询那边误判。
    try {
      const _wc = window.__wc264;
      if (_wc && _wc.on) _wc._lastLost = lost;
    } catch (e) { }
    // 2026-11-10：缓冲自愈。Chrome/WebKit 接收端的 jitter buffer 在"零丢包、零抖动、速率匹配"
    // 的情况下仍会缓慢膨胀（实测 60fps 与 30fps 涨速一样，与帧率/分辨率/网络无关），
    // 页面侧没有 API 能压住它（jitterBufferTarget=0 实测无效）。唯一能让延迟回到低位的手段
    // 是重建 PeerConnection。这里做阈值触发 + 30 秒冷却，避免频繁闪烁。
    try {
      const _now = Date.now();
      // 2026-11-10 修：WebCodecs 生效时不要做这个判断。
      // bufMs 来自浏览器的 jitterBufferDelay，它照涨；但 WebCodecs 模式下画面根本不走它，
      // 之前没排除，于是每 30 秒被误判"缓冲过高"触发一次 rtc264Retry ——
      // 用户看到的"经常黑屏重启"，侧车日志里就是每 29 秒一次 pc-closed。
      const _wcActive = !!(window.__wc264 && window.__wc264.on);
      if (!_wcActive && !wcForceOff() && bufMs >= 200 && !RTC264.resyncing && _now - (RTC264.lastResync || 0) > 30000) {
        RTC264.resyncing = true;
        RTC264.lastResync = _now;
        setStat('缓冲过高，正在同步…');
        setTimeout(function () {
          try { RTC264.resyncing = false; } catch (e2) { }
          try { rtc264Retry('buffer-high'); } catch (e3) { }
        }, 600);
      }
    } catch (e) { }
    let res = vw ? vw + 'x' + vid.videoHeight : '连接中';
    // 2026-11-10：WebCodecs 模式下画面走画布、<video> 不接管，videoWidth 可能一直是 0，
    // HUD 就永远显示"连接中"（用户排查时完全看不出真实分辨率）。有画布就用画布的尺寸。
    try {
      const _cv = (window.__wc264 && window.__wc264.on) ? window.__wc264.canvas : null;
      if (_cv && _cv.width > 0) res = _cv.width + 'x' + _cv.height;
    } catch (e) { }
    // 帧率/码率：用相邻两次采样的差值算。HUD 以前显示的是「帧1776/解1775」这种累计计数，
    // 越看越大、根本不是帧率（用户反馈"帧率显示有问题"就是它）。
    const prevRate = R.rate;
    R.rate = { t: nowMs, fr: fr, fd: fd, br: br };
    if (prevRate && nowMs > prevRate.t) {
      const dtRate = (nowMs - prevRate.t) / 1000;
      const dFd = fd - prevRate.fd, dFr = fr - prevRate.fr, dBr = br - prevRate.br;
      if (dtRate > 0.2 && dFd >= 0 && dFr >= 0 && dBr >= 0) {
        R.qFps = dFd / dtRate;          // 解码出来真正显示的帧率
        R.qRxFps = dFr / dtRate;        // 网络收到的帧率（和上面差得多 = 在丢帧）
        R.qMbps = (dBr * 8) / dtRate / 1e6;
      }
    }
    // 刚连上的头 2 秒帧率会偏低（解码器预热/首个关键帧），这时先别报数，免得手机上闪过一个假的 5 fps
    // 2026-11-09：帧率显示分三种情况，别再把"画面静止"显示成"…"（用户会以为出故障）。
    //   · 刚连上的 2.5 秒内：解码器还没稳定，显示 …
    //   · 正常有帧：显示实际帧率
    //   · 帧率归零（画面没变化，编码器低频输出）：显示"静止"
    // 2026-11-10 修：WebCodecs 生效时 **必须用我们自己画布的出帧率**。
    // R.qFps 来自浏览器内置解码器的 framesDecoded，手机端它可能一直是 0（那份解码被饿着），
    // 于是画面明明在动、HUD 却永远显示"静止"——用户会以为卡死了（实测踩过）。
    let _fpsShow = R.qFps;
    let _drawFps = 0;
    try {
      const _w = window.__wc264;
      const _pq = window.__pq;
      if (_w && _w.on) {
        const _now = Date.now();
        const _arr = _pq ? (_pq.arrived | 0) : (_w.frames | 0);
        const _drw = _pq ? (_pq.drawn | 0) : (_w.frames | 0);
        if (_w._hudLastAt && _now - _w._hudLastAt > 200) {
          const _dt = (_now - _w._hudLastAt) / 1000;
          const _dA = _arr - (_w._hudLastArrived | 0);
          const _dD = _drw - (_w._hudLastDrawn | 0);
          // 2026-11-11：HUD 的帧率必须区分两件事 ——
          //   _hudFps     = **解码/接收**帧率（编码器实际给了多少帧，用户设置的那个数字）
          //   _hudDrawFps = **实际呈现**帧率（受屏幕刷新率上限约束）
          // 上一版改成"出帧由调度器驱动"之后，HUD 拿画到屏幕的帧数冒充帧率，
          // 于是 60Hz 屏上永远显示 60，用户改 120/240 都像没生效（实际是屏幕吃不下）。
          if (_dt > 0 && _dA >= 0) _w._hudFps = _dA / _dt;
          if (_dt > 0 && _dD >= 0) _w._hudDrawFps = _dD / _dt;
          // 2026-11-11：<video> 元素自己解出来的帧率。和 _hudDrawFps 对比就能判断
          // 是不是"canvas 合成被限速"（?wc=0 时走这条路）。
          try {
            const _vfc = videoFrameCount();
            const _dV = _vfc - (_w._hudLastVfc | 0);
            if (_dt > 0 && _dV >= 0) _w._hudVidFps = _dV / _dt;
            _w._hudLastVfc = _vfc;
          } catch (e) { }
          _w._hudLastArrived = _arr;
          _w._hudLastDrawn = _drw;
          _w._hudLastAt = _now;
        } else if (!_w._hudLastAt) {
          _w._hudLastAt = _now;
          try { _w._hudLastVfc = videoFrameCount(); } catch (e) { }
          _w._hudLastArrived = _arr;
          _w._hudLastDrawn = _drw;
        }
        if (typeof _w._hudFps === 'number') { _fpsShow = _w._hudFps; _drawFps = _w._hudDrawFps || 0; }
      }
      // 2026-11-11：video 元素自身的呈现帧率 —— **必须在 WebCodecs 关闭时也测**。
      // 上一版把它写在上面的 _w.on 判断里，而 ?wc=0（video 路径）时 on 为 false，
      // 于是日志里永远是 vid=0，没法判断 video 路径到底能呈现多少帧（B 实验白跑）。
      try {
        const _vEl = document.getElementById('vid');
        if (_w && _vEl && _vEl.videoWidth > 0) {
          const _now2 = Date.now();
          if (_w._vidLastAt && _now2 - _w._vidLastAt > 200) {
            const _dt2 = (_now2 - _w._vidLastAt) / 1000;
            const _c2 = videoFrameCount();
            const _dc2 = _c2 - (_w._vidLastC | 0);
            if (_dt2 > 0 && _dc2 >= 0) _w._hudVidFps = _dc2 / _dt2;
            _w._vidLastC = _c2; _w._vidLastAt = _now2;
          } else if (!_w._vidLastAt) {
            _w._vidLastAt = _now2; _w._vidLastC = videoFrameCount();
          }
        }
      } catch (e) { }
    } catch (e) { }
    const connMs = Date.now() - (R.playStart || 0);
    let fpsTxt;
    if (connMs < 2500) fpsTxt = '… fps';
    else if (_fpsShow > 0.05) {
      fpsTxt = _fpsShow.toFixed(1) + ' fps';
      // 2026-11-11：屏幕刷新率低于内容帧率时，把"实际呈现"也标出来。
      // canvas 路径看 _drawFps；video 路径（?wc=0）看 _hudVidFps。
      const _dispFps = (_drawFps > 0.5) ? _drawFps : ((window.__wc264 && window.__wc264._hudVidFps) || 0);
      if (_dispFps > 0.5 && (_fpsShow - _dispFps) > _fpsShow * 0.15) fpsTxt += '·显示' + _dispFps.toFixed(0);
    }
    else fpsTxt = '静止';
    const mbpsTxt = R.qMbps > 0 ? R.qMbps.toFixed(1) + ' Mbps' : '';
    // 手机端 #stat 是隐藏的，HUD 才是用户看到的；HUD 只放「帧率 · 码率 · 缓冲」，
    // 累计帧数和累计流量放 #stat，给桌面排查用。
      // 2026-11-10 诊断标记：显示 video 元素实际渲染尺寸，便于确认「贴合尺寸」逻辑是否生效
      let _fitTag = '';
      try {
        const _v = document.getElementById('vid');
        if (_v && _v.videoWidth > 0) {
          const _pe = _v.parentElement;
          const _cw = _pe ? _pe.clientWidth : 0; const _ch = _pe ? _pe.clientHeight : 0;
          _fitTag = ' [画' + (_v.clientWidth||0) + 'x' + (_v.clientHeight||0) + '/' + _cw + 'x' + _ch + ']';
          // 2026-11-10：能力检测 —— WebCodecs 自研接收端方案的前提
          try {
            const _f = [];
            if (typeof RTCRtpScriptTransform !== 'undefined') _f.push('RTP-TF');
            if (typeof MediaStreamTrackProcessor !== 'undefined') _f.push('MSTP');
            if (typeof VideoDecoder !== 'undefined') _f.push('VD');
            if (typeof OffscreenCanvas !== 'undefined') _f.push('OC');
            if (typeof VideoFrame !== 'undefined') _f.push('VF');
            _fitTag += ' {' + _f.join('/') + '}';
            try { const _hw = window.__wc264 && window.__wc264.hw; if (_hw) _fitTag += " hw=" + _hw; } catch (e) { }
          } catch (e) { }
        }
      } catch (e) { }
    // 2026-11-12（用户要求）：顶部数值只留"用户看得懂"的：连接方式 · 分辨率 · 帧率 · 码率 · 缓冲。
    // 原来尾巴上还挂着 autoqTag() 和 _fitTag（[画…]{RTP-TF/MSTP/VD/OC/VF} hw=… 这类调试信息），
    // 手机上根本看不懂，全部去掉；需要排查就看 [wc264-diag] 日志。
    // 2026-11-17：统一口径（手机端换行不丢字段）：HEVC/H.264 直连|中继 · 分辨率 · fps · M · 缓Nms
    // 2026-11-21（HUD 修正）：浏览器（WebRTC）根本不支持 H.265 —— 协商成 HEVC 只会失败回落，
    // 别写"HEVC 直连"骗人；第二路必须标"流2"，否则用户不知道分辨率为什么突然变小。
    RTC264.hudText = (R.codec === 'hevc' ? 'H.265 协商中' : 'H.264') + ' ' + how + ((R.stream === 2) ? ' 流2' : '') + ' · ' + res + ' · ' + fpsTxt
      + (mbpsTxt ? ' · ' + mbpsTxt : '')
      + ' · 缓' + ((_wcBufOverride >= 0 ? _wcBufOverride : bufMs)) + 'ms' + (_wcBufOverride >= 0 ? '(WC)' : '');
    // 2026-11-10：把 WebCodecs 接收端的健康度也放进来（桌面排查用，手机上看不到 #stat）：
    //   cfg=解码器重建次数 缺=时间戳跳档/丢包断链次数 丢=被丢弃的帧数（启动阶段+断链等待）
    let _wcDiag = '';
    try {
      const _wd = window.__wc264;
      if (_wd && _wd.on && _wd.stats) {
        _wcDiag = ' · WC cfg' + (_wd.stats.cfg | 0)
          + ' 断链' + (_wd.stats.gaps | 0)
          + ' 丢' + (_wd.stats.dropped | 0)
          + ' ts' + (_wd.stats.tsEma | 0) + '/' + (_wd.stats.tsMax | 0) + 't';
      }
    } catch (e) { }
    // 2026-11-12（用户要求）：顶部数值 = 画质模式标签 + 真正有用的那几项。
    // 原来的 帧/解/收KB/cfg/断链/丢/ts 都属于排查信息，手机上没人看，已移到 [wc264-diag]。
    // 2026-11-21（HUD 去重）：以前这里写「[全自动] · <hudText>」，而每秒的 tick 又往 #hud 写一遍
    // hudText → 同一屏出现两套数值（而且 #stat 是 stats 回调算的、#hud 是 tick 算的，fps 会打架）。
    // 现在 #stat 只放模式标签，#hud 放数值，两边不再重复。
    setStat(hqHudTag());

    // 2026-11-10：每 30 秒把接收端健康度报给服务端，压成一行写进 screen-server.log。
    // 花屏/冻屏只有手机端能看到真相，而安卓 Chrome 的 console 不好取 —— 出问题时
    // 直接在电脑上 grep「[wc264-diag]」就能看到手机那边的 rtp/decoded/dropped/cfg/gaps。
    // 注意：这段在 PAGE_HTML 的模板字符串里，**注释里也不能出现反引号**（会把模板截断，
    // 整个服务起不来：ReferenceError: xxx is not defined）。check-page-js.mjs 已加断言防这个。
    // 只报数字和尺寸，不含画面内容与密钥；失败一律吞掉，绝不影响播放。
    // 注：HEVC 能力探测在 __hevcCap（模块级，只跑一次），这里只把它带进诊断。

    try {
      const _now = Date.now();
      if (!window.__diagNextAt || _now > window.__diagNextAt) {
        window.__diagNextAt = _now + 30000;
        const _wd = window.__wc264 || {};
        const _cv = _wd.canvas || null;
        const body = JSON.stringify({
          on: !!_wd.on,
          hw: _wd.hw || '',
          // 2026-11-16（P0-1/P0-3）：带上 client，服务端日志里才能把"这台设备的档位上限"
          // 和它的诊断对上（[wc264-diag] ... devprof=1920x1200@60/s1）。
          client: (function () { try { return (typeof paClientId === 'function') ? paClientId() : ''; } catch (e) { return ''; } })(),
          // 2026-11-14（P4 兜底二）：把会话 id 带上，服务端据此做"diag 心跳超时"兜底 ——
          // 万一进后台那次 {bg:1} 请求丢了，也能靠"心跳断了"把僵尸会话关掉。
          sid: String((RTC264 && RTC264.sid) || ''),
          stats: _wd.stats || null,
          cw: _cv ? _cv.width : 0, ch: _cv ? _cv.height : 0,
          vw: vid.videoWidth || 0, vh: vid.videoHeight || 0,
          fps: Math.round((R.qFps || 0) * 10) / 10,
          mbps: Math.round((R.qMbps || 0) * 10) / 10,
          // 2026-11-11：手机端刷新节奏与呈现节奏。用来判断"解码 120 但只画 60"是
          // 屏幕/浏览器上限（raf=60）还是我们渲染跟不上（raf=120 而 drawn=60）。
          raf: _rafHz,
          dispRate: (typeof _dispRate === 'number') ? _dispRate : 0,
          stalls: ((window.__pq || {}).stalls) || 0,
          // 2026-11-12（傍晚）：节流 / 断流 / 真停摆分开报 —— 压测时据此判断"这条样本是否有效"。
          // thr=1 表示浏览器把我们节流了（页面不可见或 rAF 被压低），此时的低画出率不算产品问题。
          thr: (window.__pq && window.__pq.throttled) ? 1 : 0,
          hid: (typeof document !== 'undefined' && document.hidden) ? 1 : 0,
          starveLong: ((window.__pq || {}).starveLong) | 0,
          thrGaps: ((window.__pq || {}).thrGaps) | 0,
          avalanches: ((window.__pq || {}).avalanches) || 0,
          stallGaps: (((window.__pq || {}).stallGaps) || []).join('|'),
          touchVis: (((window.__pq || {}).touchVis) || []).join('|'),
          drawnHz: Math.round((_wd._hudDrawFps || 0) * 10) / 10,
          decHz: Math.round((_wd._hudFps || 0) * 10) / 10,
          // 每帧绘制耗时（ms，EMA）。判"只画 60"到底是屏幕上限还是我们画得慢。
          drawMs: Math.round((((window.__pq || {}).drawMs) || 0) * 100) / 100,
          // 2026-11-12：**呈现循环分账**。查"解码 120 只画 95"时，一眼看出帧是被
          // 空拍吞了（sv）、被抽帧静默丢了（sk）、还是队列超限丢的（cap）。
          pq: (function () {
            const p = window.__pq || {};
            return {
              tick: p.ticks | 0, nd: p.notDue | 0, sv: p.starveN | 0, sk: p.skipN | 0, cap: p.capDrop | 0,
              drew: p.drawn | 0, arr: p.arrived | 0, perUs: Math.round(p.periodUs || 0), boost: p.boost | 0,
            };
          })(),
          // 2026-11-11：全屏状态 / WebCodecs 是否启用 / <video> 自己解出的帧率。
          // ?fs=1 看全屏能否放开高刷；?wc=0 看 video 路径能否绕过 canvas 合成限制。
          fs: !!document.fullscreenElement,
          fsTries: (window.__paFsTries | 0),
          fsErr: String(window.__paFsErr || '').slice(0, 40),
          wc: !!_wd.on,
          // 2026-11-12：WebView 里 WebCodecs 没启用（wc=0）时，到底缺哪个 API。
          // 实测 APK 的 WebView 能拿到 raf=110~121Hz（高刷请求成功！），但 wc=0，
          // 于是回落到 <video> 原生解码（延迟大）。下面两个字段用来区分：
          //   tf=0 → 没有 RTCRtpScriptTransform（那就只能走 video 路径）
          //   vd=0 → 没有 VideoDecoder（真的不支持 WebCodecs）
          tf: (typeof RTCRtpScriptTransform !== 'undefined') ? 1 : 0,
          vd: (typeof VideoDecoder !== 'undefined') ? 1 : 0,
          vidFps: Math.round((_wd._hudVidFps || 0) * 10) / 10,
          dpr: Math.round((window.devicePixelRatio || 0) * 100) / 100,
          scr: (window.screen ? (screen.width + 'x' + screen.height) : ''),
          buf: Math.round(_wcBufOverride >= 0 ? _wcBufOverride : bufMs),
          // 2026-11-10：丢包/PLI 才是"花屏"的直接线索（gaps 只是触发了几次停喂）。
          // err 改成给**末尾**一段：lastErr 前面全是启动期的 diag，解码错误恰好会被截掉。
          lost: (_wd.lost !== undefined ? _wd.lost : lost),
          pli: pli,
          err: String((_wd.lastErr || '')).slice(-160),
          // 2026-11-12：HEVC 能力（见上面的探测块）。wc/hw/main10/rtp 各 0/1，done=探测是否完成。
          hevc: __hevcCap,
          // 2026-11-16（P0-1）：终端解码能力（宽高×帧率、屏幕刷新率、dpr、内存）。
          // 排查"平板为什么自己降档"时先看这条：max=2560x1600@60 表示平台自称能解，
          // 若仍然黑屏/没帧，就看服务端日志 [devprof] 的阶梯降级记录。
          devCap: __devCapDev(),
          // 2026-11-12 HEVC P1：这次会话实际/请求的 codec，以及回落原因（手机上唯一的排障证据）
          codec: R.codec || '',
          reqCodec: R.reqCodec || '',
          hevcFallback: R.hevcFallback || '',
          ua: navigator.userAgent
        });
        fetch('/wc264-diag?k=' + encodeURIComponent(KEY), { method: 'POST', headers: { 'content-type': 'application/json' }, body: body, cache: 'no-store' })
          .catch(function () { });
      }
    } catch (e) { }
  } catch (e) { }
}
function serverUp264() {
  // 2 秒超时：服务端在重启时 TCP 直接拒绝（很快失败），卡死时也不会把这里拖住
  return new Promise(function (resolve) {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const ctl = window.AbortController ? new AbortController() : null;
    if (ctl) setTimeout(function () { try { ctl.abort(); } catch (e) { } }, 2000);
    fetch('/h264-status?k=' + encodeURIComponent(KEY), { cache: 'no-store', signal: ctl ? ctl.signal : undefined })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) { finish(!!(j && j.enabled)); })
      .catch(function () { finish(false); });
  });
}
function rtc264AttachAudio(track) {
  try {
    const A = RTC264;
    if (!A.media) A.media = new MediaStream();
    if (A.audioTrack) { try { A.media.removeTrack(A.audioTrack); } catch (e) { } }
    A.audioTrack = track;
    A.media.addTrack(track);
    vid.srcObject = A.media;
    vid.muted = !state.audio;
    if (state.audio) vid.play().catch(function () { });
  } catch (e) { }
}
function rtc264AudioStop() {
  const A = RTC264;
  if (A.audioSig) { try { A.audioSig.onclose = null; A.audioSig.onmessage = null; A.audioSig.close(); } catch (e) { } A.audioSig = null; }
  if (A.audioPc) { try { A.audioPc.ontrack = null; A.audioPc.close(); } catch (e) { } A.audioPc = null; }
  // 2026-11-08 修：**同一条 PC 送来的音频轨不归这里管**。它属于 RTC264.media 那条流，
  // 原来这里无条件 removeTrack + 清空 audioTrack，导致"关声音→再开"时轨已经找不回来，
  // 而 rtc264AudioStart() 又因为 audioSamePc 直接 return → 之后永久没声音。
  if (!A.audioSamePc) {
    if (A.audioTrack && A.media) { try { A.media.removeTrack(A.audioTrack); } catch (e) { } }
    A.audioTrack = null;
  }
}
// 2026-11-07：清晰模式音频 A/B 开关。
// 默认仍走 /rtc?audio=1 的纯音频 WebRTC；带 ?audio=pcm 时改用页面已有的 PCM over WebSocket。
// 实测（本机回环，同一声源）：PCM 路径 +75~89ms，WebRTC 纯音频连接 +242~250ms —— 相差约 160ms。
// 所以 PCM 其实更"跟得上"画面；但 PCM 是 1.5Mbps 未压缩流，弱网要靠环形缓冲兜底，
// 因此先做成开关，等真机弱网验证后再决定是否改默认。
function rtc264AudioUsePcm() {
  try { return new URLSearchParams(location.search).get('audio') === 'pcm'; } catch (e) { return false; }
}
// 清晰模式的音频：走 /rtc?audio=1 的纯音频 WebRTC 连接（复用 rtc.mjs 的 Opus 编码），
// 比原来 PCM over WebSocket 少一层缓冲，音画更同步。失败就静默退回无声（视频不受影响）。
async function rtc264AudioStart() {
  const A = RTC264;
  if (rtc264AudioUsePcm()) return;   // A/B：强制 PCM 时不要建这条纯音频连接
  if (A.audioSamePc) return;         // P1：音频已由同一条 PC 送来
  if (!A.pc || A.audioPc || !state.audio) return;
  try {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const sig = new WebSocket(proto + '//' + location.host + '/rtc?k=' + encodeURIComponent(KEY) + '&audio=1&s=' + SID);
    const pc = new RTCPeerConnection({ iceServers: [] });
    A.audioSig = sig;
    A.audioPc = pc;
    // 2026-11-07 诊断用：把音频连接挂到 window 上，便于在控制台/自动化里读 getStats
    // （只读句柄，不改变任何行为；排查完可以留着，对性能无影响）。
    try { window.__audioPc = pc; } catch (e) { }
    // 2026-11-07 19:0x：音频接收端补上和视频一样的低延迟提示。
    // 清晰模式的音频是**另一条纯音频 PeerConnection**，视频那条设了 jitterBufferTarget=20 /
    // playoutDelayHint=0，这条以前没设。本机回环抖动≈0 看不出差别；弱网/4G 下不设的话，
    // 音频抖动缓冲会自动涨，表现就是"声音慢慢比画面慢半拍"。这两句只是给上限，网络好时无副作用。
    pc.ontrack = function (e) {
      try {
        if (e.receiver) {
          // 2026-11-08 P1b：「声音延后」补偿在这条旧纯音频连接上也要生效（P1 失败时的回退路径）
          RTC264.audioReceiver = e.receiver;
          if ('jitterBufferTarget' in e.receiver) e.receiver.jitterBufferTarget = 20;
          if ('playoutDelayHint' in e.receiver) e.receiver.playoutDelayHint = 0;
        }
      } catch (err) { }
      rtc264AttachAudio(e.track);
    };
    pc.onicecandidate = function (e) { try { if (e.candidate && sig.readyState === 1) sig.send(JSON.stringify({ type: 'ice', candidate: e.candidate })); } catch (err) { } };
    pc.onconnectionstatechange = function () { if (pc.connectionState === 'failed' || pc.connectionState === 'closed') rtc264AudioStop(); };
    sig.onopen = async function () {
      try {
        const offer = await pc.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: false });
        await pc.setLocalDescription(offer);
        sig.send(JSON.stringify({ type: 'offer', sdp: pc.localDescription.sdp }));
      } catch (e) { rtc264AudioStop(); }
    };
    sig.onmessage = async function (ev) {
      try {
        const m = JSON.parse(ev.data);
        if (m.type === 'answer') await pc.setRemoteDescription({ type: 'answer', sdp: m.sdp });
        else if (m.type === 'ice') { try { await pc.addIceCandidate(m.candidate); } catch (e) { } }
      } catch (e) { }
    };
    sig.onclose = function () { if (A.audioPc === pc) { A.audioPc = null; A.audioSig = null; } };
  } catch (e) { rtc264AudioStop(); }
}
// 2026-11-13（App 壳 v1.7）：音量键调"本机播放音量"。
// 壳里按音量键 → evaluateJavascript('window.paVolumeStep(±1)'): 返回 0~1 表示调成功，
// 返回 -1 表示页面不支持（壳会回落到系统音量）。这样音量键只改"这一路画面的声音"，
// 不会顺手改掉手机里别的 App 的音量。
window.__paVol = 1;
window.paVolumeStep = function (d) {
  try {
    var hasPcm = false, hasVid = false;
    try { hasPcm = !!(pcmGain && pcmGain.gain); } catch (e1) { }
    try { hasVid = (typeof vid !== 'undefined') && !!vid && (typeof vid.volume === 'number'); } catch (e2) { }
    // 两条通路都没有 → 页面确实调不了，返回 -1 让壳回落到系统音量（老代码总是返回数值，这句话从来没生效）
    if (!hasPcm && !hasVid) return -1;
    var v = Number(window.__paVol);
    if (!(v >= 0 && v <= 1)) v = 1;
    v = Math.max(0, Math.min(1, v + (Number(d) > 0 ? 0.1 : -0.1)));
    window.__paVol = v;
    if (hasPcm) { try { pcmGain.gain.value = v; } catch (e3) { } }   // PCM/Worklet 这条路（默认就是它）
    if (hasVid) { try { vid.volume = v; } catch (e4) { } }            // 老 WebRTC 挂 video 的路
    try { setNote('音量 ' + Math.round(v * 100) + '%', 900); } catch (e5) { }
    return v;
  } catch (e) { return -1; }
};
function applyRtc264Audio() {
  if (!RTC264.pc) return;
  vid.muted = !state.audio;
  if (state.audio) {
    // 2026-11-08 修：音频在同一条 PC 里时，**只需要把 <video> 的静音关掉**。
    // 轨道始终留在 RTC264.media 里；不要再走"建连接/摘轨"那套（老通道才需要）。
    // 顺带兜底：万一轨被别的路径摘掉了，从这里补回去（audioSamePcTrack 不会被清空）。
    if (RTC264.audioSamePc) {
      const tr = RTC264.audioSamePcTrack || RTC264.audioTrack;
      try {
        if (RTC264.media && tr && RTC264.media.getAudioTracks().indexOf(tr) < 0) RTC264.media.addTrack(tr);
      } catch (e) { }
      vid.muted = false;
      try { if (typeof vid.play === 'function') vid.play().catch(function () { }); } catch (e) { }
      return;
    }
    if (rtc264AudioUsePcm()) {
      try { rtc264AudioStop(); } catch (e) { }
      try { startPcmAudio(); } catch (e) { }
    } else {
      rtc264AudioStart();
    }
    if (typeof vid.play === 'function') vid.play().catch(function () { });
  } else {
    rtc264AudioStop();
    if (rtc264AudioUsePcm()) { try { stopPcmAudio(); } catch (e) { } }
  }
}
// 2026-11-12 HEVC P1：HEVC 不可用 / 解码失败 → 回 H.264（一次，10 分钟内不再试）。
function hevcToH264(why) {
  const R = RTC264;
  if (!R || R.codec !== 'hevc' || R.hevcSwitching) return;
  R.hevcSwitching = true;
  R.hevcFallback = String(why || '');
  markHevcFallback(R.hevcFallback);
  try { console.log('hevc: 回落 H.264（' + R.hevcFallback + '）'); } catch (e) { }
  try { setNote('HEVC 没有正常出画面，正在自动切回 H.264…', 6000); } catch (e) { }
  // 上报到电脑端日志：手机上看不到控制台，这条是"为什么不支持"的唯一证据。
  try {
    fetch('/wc264-diag?k=' + encodeURIComponent(KEY), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hevcFallback: R.hevcFallback, hevcCap: __hevcCap }), cache: 'no-store'
    }).catch(function () { });
  } catch (e) { }
  // 2026-11-13：原来这里硬写 'h264'，等于"一次失败永久降级"——用户批评的正是这点：
  // 设备明明是 hevc=1/1/1/1，重启后也再拿不到 HEVC。改成清空，让下一次 startH264()
  // 重新走 resolveSessionCodec()（按配置意图 codecDefault + 能力门禁重新判定）。
  h264.codec = '';
  // 2026-11-12：codec 变了必须重新问一次走哪一路 —— 否则 20 秒内的 stream-pick 结果会被复用，
  // 这台设备还按 stream=1 发 h264 offer，主路被别人 HEVC 占着时又拿到 HEVC 会话，回落打转。
  try { R.streamAt = 0; R.pickedCodec = ''; } catch (e) { }
  try { clearTimeout(R.hevcTimer); } catch (e) { }
  // 回落期间保留最后一帧（不黑屏），5 秒后无论如何恢复常规清理逻辑
  try { R.keepFrameUntil = Date.now() + 5000; } catch (e) { }
  rtc264Retry('hevc->h264');
}
function rtc264Retry(why) {
  const R = RTC264;
  if (R.busy) return;
  try { console.log('rtc264: retry(' + why + ') attempts=' + R.attempts); } catch (e) { }
  R.busy = true;
  stopRtc264('retry:' + why);
  R.busy = false;
  clearTimeout(R.retryTimer);
  // 先分辨是"电脑端在重启"还是"链路不通"：
  // 服务端重启时（supervisor 6–20 秒回来）盲目重试/回落 WS 都只会白折腾，
  // 实测那样要 22 秒才恢复；改成先等它回来，回来立刻建会话。
  R.retryTimer = setTimeout(async function () {
    if (state.mode !== 'h264' || document.hidden) return;
    let up = false;
    for (let i = 0; i < 30; i++) {
      up = await serverUp264();
      if (up) { try { console.log('rtc264: 电脑端恢复（等了 ' + (i + 1) + 's）'); } catch (e) { } break; }
      if (i % 3 === 0) { try { console.log('rtc264: 等电脑端 ' + (i + 1) + 's'); } catch (e) { } }
      setStat('等待电脑端恢复… ' + (i + 1) + 's');
      setNote('电脑端在重启，画面马上回来…', 4000);
      await new Promise(function (r) { setTimeout(r, 1000); });
      if (R.pc) return;                     // 期间别的地方已经连上了
    }
    if (!up) { rtc264Fallback('server-unreachable'); return; }
    if (R.attempts >= 3) { rtc264Fallback(why); return; }
    R.attempts++;
    setStat('WebRTC264 重连中 ' + R.attempts + '/3');
    startRtc264();
  }, 900);
}
// B 方案默认开启：没写参数就走 WebRTC264；?rtc264=0 强制旧 WS 通道；?rtc264=1/relay 强制开启/中继测试。
// h264.rtcEnabled 由 /h264-status 下发（配置开启 + 侧车 exe 存在才算可用）。
// 2026-11-11（C 方案）：这台设备的稳定 id（同一浏览器持久），用于"谁是主路主人"的认领。
// 没有它就只能按"有没有人在看"猜，实测会把两台设备分到同一路。
function paClientId() {
  // 2026-11-21（用户实测「局域网地址进去画面反复重启、一下好一下坏」的根因）：
  // 原来的 id 是 localStorage 里的随机串，而 localStorage **按 origin 隔离** ——
  // tailnet 地址和局域网地址成了两个 origin、两个 id，服务端就有**两套设备记忆**。
  // 局域网地址第一次打开时没有记忆 → 直接请求 2560×1600 → 这台平板解不动 → 回落 1920 →
  // 120 秒后服务端按"稳定"抬一档 → 又解不动 …… 用户看到的就是反复重建。
  // 修法：id 用**设备指纹**（UA + 屏幕 + 色深 + 核数 + 内存 + DPR 的 32 位哈希），与 origin 无关；
  // 同一台设备不论从哪个地址进来都是同一个 id → 画质记忆共用，第一次收敛后不会再抖。
  // 注意：同型号同配置的两台设备会得到同一个 id（能力相同，共用一个记忆是可接受的取舍）。
  try {
    // 2026-11-21（实测踩到）：指纹里放 screen.width/height 会让**转屏就换一个 id** ——
    // 服务端当场当成新设备、档案全空（画质重新学一遍，观感就是"怎么又糊了"）。
    // 改成用"长短边排序后的尺寸"，转屏不变；同型号同配置仍会共用一个 id（能力相同，可接受）。
    const _sw = Math.round(Math.max(screen.width || 0, screen.height || 0));
    const _sh = Math.round(Math.min(screen.width || 0, screen.height || 0));
    const _fp = [navigator.userAgent || "", _sw, _sh,
      (screen.colorDepth || 0), navigator.hardwareConcurrency || 0,
      (navigator.deviceMemory || 0), Math.round((window.devicePixelRatio || 1) * 100)].join("|");
    let _h = 2166136261;
    for (let _i = 0; _i < _fp.length; _i++) { _h ^= _fp.charCodeAt(_i); _h = Math.imul(_h, 16777619); }
    const _want = "c" + (_h >>> 0).toString(36);
    if (localStorage.getItem("pa-client") !== _want) localStorage.setItem("pa-client", _want);
    return _want;
  } catch (e) { return 'c-nostore'; }
}

function rtc264Wanted() {
  // 2026-11-23（防黑屏）：回落标记先看**内存**。原来只写 URL + sessionStorage，
  // WebView / 隐私模式 / 被清理的 PWA 里这两处都可能写失败 → 这里继续返回 true →
  // "RTC 失败 → 回落 → 没有 WebCodecs → 再试 RTC" 的死循环，客户看到的就是黑屏/卡死。
  try {
    if (window.__paRtc264OffMem) {
      // 2026-11-23：调试开关优先 —— ?rtc264=1 / relay 是"强制走 RTC"，
      // 不能被之前那次回落标记挡住（否则排障时怎么加参数都进不去）。
      var _fm = '';
      try { _fm = String(new URLSearchParams(location.search).get('rtc264') || ''); } catch (e2) { }
      if (_fm !== '1' && _fm !== 'relay') {
        if (Date.now() - Number(window.__paRtc264OffMem) < 10 * 60 * 1000) return false;
        window.__paRtc264OffMem = 0;
      }
    }
  } catch (e) { }
  // 2026-11-21（http 入口掉 5fps 兜底的真因）：下面那条"原生编码器只喂 WS，所以不许走 RTC"
  // 只对**能用 WS 的通道**成立。没有 WebCodecs 的通道（http / 老浏览器）根本用不了 WS 通道，
  // 对它来说 RTC 是唯一的高清路 —— 而服务端在硬 H.264 规则里已经为它把主路切成 H.264 了。
  // 不加这一条，http 页面会先被判成"该走 WS"，再因为没 WebCodecs 直接掉进 5fps 兜底（实测）。
  try { if (!(window.VideoDecoder && window.EncodedVideoChunk)) return !!window.RTCPeerConnection; } catch (e) { }
  // 2026-11-17（HEVC 走 WS 试点）：安卓 WebView 的 WebRTC 不认 H.265，而 /ws-h264 这条
  // WebSocket 通道本身就是 WebCodecs + fMP4（服务端 init 已支持 hvcC/hvc1），实测桌面端
  // WS+HEVC 2560x1600 能硬解 122fps。所以 WebView + HEVC 时由 startH264() 打这个标记，
  // 强制走 WS 而不是 WebRTC；失败会自动回落 H.264（见 h264-init 失败分支）。
  try { if (window.__paWsHevc === 1) return false; } catch (e) { }
  // 2026-11-17：服务端开了原生编码器（只喂 WS 通道）—— 只要 WS 这条路还没失败过，就**不要**走 RTC。
  // 原生编码器和 ffmpeg 抢同一个桌面复制，走 RTC 会两头打架；而且 WebView 的 RTC 根本不认 H.265。
  try { if (window.__paNativeEncoder === true && window.__paWsHevcFailed !== 1) return false; } catch (e) { }
  let p = null;
  try { p = new URLSearchParams(location.search).get('rtc264'); } catch (e) { }
  if (p === '0') {
    // 2026-11-10（用户报"两台设备设置不同 → 黑屏且不恢复，必须杀掉重进"）：
    // 这个标记原来是**永久**的 —— 只要回落过一次，地址里的 rtc264=0 就一直留着
    // （"添加到主屏幕"甚至带着它重启），页面永远走不回 WebRTC → 长久黑屏。
    // 现在给它 10 分钟有效期：过期自动清掉、重新尝试 WebRTC。
    const TTL = 10 * 60 * 1000;
    let at = 0;
    try { at = Number(sessionStorage.getItem('rtc264OffAt') || 0); } catch (e) { }
    if (!at) {
      at = Date.now();
      try { sessionStorage.setItem('rtc264OffAt', String(at)); } catch (e) { }
    }
    if (Date.now() - at < TTL) return false;
    try {
      const u = new URL(location.href);
      u.searchParams.delete('rtc264');
      history.replaceState(null, '', u.toString());
      sessionStorage.removeItem('rtc264OffAt');
      setNote('已经过了 10 分钟，重新尝试 WebRTC 直连', 4000);
    } catch (e) { }
    return !!window.RTCPeerConnection;
  }
  try { sessionStorage.removeItem('rtc264OffAt'); } catch (e) { }
  // 2026-11-06 修正：**http（非安全上下文）也走 WebRTC264**。
  // 之前的判断是「http 下 WebRTC 连不上，直接走 WS」—— 实测是错的：
  //   http 下 RTCPeerConnection 正常、ICE 能收齐、<video> 能播 MediaStream；
  //   真正被安全上下文卡住的是 WebCodecs（window.VideoDecoder 在 http 下是 undefined），
  //   所以 http 走 WS 那条路必失败，最后只能掉到 5fps 的低频画面 —— 这才是「http 很卡」的根因。
  if (p === '1' || p === 'relay') return !!window.RTCPeerConnection;
  return !!(h264.rtcEnabled && window.RTCPeerConnection);
}
function rtc264Fallback(why) {
  try { console.log('rtc264 fallback: ' + why); } catch (e) { }
  stopRtc264('fallback:' + why);
  // 2026-11-23（防黑屏）：内存里也记一份（原因见 rtc264Wanted 顶部注释）
  try { window.__paRtc264OffMem = Date.now(); } catch (e) { }
  try {
    const u = new URL(location.href);
    u.searchParams.set('rtc264', '0');      // 记住这次失败，别在重连循环里反复试 WebRTC
    history.replaceState(null, '', u.toString());
  } catch (e) { }
  // 2026-11-23：没有 WebCodecs（http 入口）时 WS 那条路根本不存在 —— 再 startH264() 只会
  // 绕一圈回到"没有 WebCodecs"，最后掉 5fps。这里直接给低频画面并把原因说清楚。
  let _hasWc = false;
  try { _hasWc = !!(window.VideoDecoder && window.EncodedVideoChunk); } catch (e) { }
  if (!_hasWc) {
    try { setNote('这台设备走不了高清：http 地址没有 WebCodecs，WebRTC 也没连上 → 已切到低频画面。换成 https 地址可恢复高清。', 15000); } catch (e) { }
    startMjpeg('http 地址：WebRTC 没连上，没有其他高清通道');
    return;
  }
  setNote('WebRTC 没连上，已回到高清模式', 5000);
  startH264();
}
// 2026-11-14（P4 压测问题）：页面切到后台**不再无限期拉流**。
// 现象：用户"关了 App"（切后台/按 Home）时，安卓壳靠前台服务保活，页面还在解码、还在每 30 秒上报；
//       实测用户强杀 App 后仍发生过一次完整重连（服务端 19:22:4x 还有 answer 成功），
//       侧车 rtp 一路涨到 123 万、ffmpeg 直到 19:22:51 才停 —— 白耗 GPU/流量/电。
// 做法：后台宽限 2 分钟（切出去看条消息回来仍是"接着看"，不重连），超时就主动停流：
//       stopRtc264() 会发 {stop} 报文 + POST /rtc264/close，服务端立刻清会话；回前台自动重连。
// 逃生门：小窗 / 画中画 由原生置 window.__paKeepBgStream=true（画面在悬浮窗里给人看，绝不能停）。
const PA_BG_GRACE_MS = 120000;
function paBgShouldStop() {
  return document.hidden && window.__paKeepBgStream !== true && !document.pictureInPictureElement;
}
function paBgArmStop() {
  try { if (window.__paBgTimer) clearTimeout(window.__paBgTimer); } catch (e) { }
  // 2026-11-14：小窗 / 画中画 里画面是给人看的，绝不能上报"进后台"（否则服务端 120 秒后
  // 会把流断掉，小窗就冻住了）。这里反过来主动报一次 bg:0，把可能残留的计时取消掉。
  try {
    if (window.__paKeepBgStream === true || document.pictureInPictureElement) { paBgNotify(0); return; }
  } catch (e) { }
  paBgNotify(1);                                 // 先告诉服务端（这一下必须发出去，之后 JS 可能被冻结）
  window.__paBgTimer = setTimeout(function () {
    window.__paBgTimer = 0;
    if (!paBgShouldStop()) return;                 // 期间回来了 / 进了小窗 → 不停
    if (state.mode !== 'h264') return;             // 已回落成 WS/MJPEG，不归这里管
    if (!RTC264.pc) return;                        // 本来就没连着，不用停
    try { stopRtc264('page-bg-120s'); } catch (e) { }
    window.__paBgStoppedAt = Date.now();
  }, PA_BG_GRACE_MS);
}
function paBgMaybeResume() {
  try { if (window.__paBgTimer) { clearTimeout(window.__paBgTimer); window.__paBgTimer = 0; } } catch (e) { }
  paBgNotify(0);                                 // 告诉服务端"我回来了"，取消它那边的计时
  if (!window.__paBgStoppedAt) return false;
  window.__paBgStoppedAt = 0;
  // 2026-11-14 实测两次踩坑后的结论：**这里绝对不能自己调 startRtc264()**。
  //   ① 页面在 5789 行还有另一个 visibilitychange 处理器，可见时会走 restartH264()
  //      → startH264()，而 startH264() 第一行就是 stopRtc264('switch-to-h264')
  //      → 把我刚发的 offer 打断，再自己发一次 → 服务端第二条回 "answer 失败(already answered)"
  //      → 页面判定 HEVC 失败 → 回落 H264 第二路（路径和画质都被换掉）。
  //   ② 所以后台恢复统一交给页面原有的 restartH264() 路径（它内部先 stop 再 start，天然单次）。
  // 这里只负责"清标记 + 让本处理器 return"，避免又叠一次补连。
  return true;
}
// 2026-11-14（真机实测后补）：安卓壳在 App 退后台时会调 web.onPause()，
// **WebView 的 JS 定时器会被一并暂停** —— 上面那个 120 秒 setTimeout 在真机上根本不触发
// （实测：手机切后台 2 分钟，服务端一条 page-bg-120s 都没有）。
// 所以真正的计时必须由原生做（MainActivity 用 Handler），到点 evaluateJavascript 调下面这两个。
// 浏览器（PC/手机 Chrome）没有这个问题，visibilitychange 那条路径照常兜底。
// 2026-11-14（P4 服务端兜底）：进后台的一瞬必须**立刻**告诉服务端（这时 JS 还能跑），
// 之后由服务端计时 120 秒 —— 因为 WebView 一旦冻结，页面里的 setTimeout 和原生 evaluateJavascript
// 都调不动（真机实测两条路都没触发）。回前台再报一次，服务端据此取消计时。
function paBgNotify(v) {
  try {
    fetch('/wc264-diag?k=' + encodeURIComponent(KEY), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bg: v, sid: String(RTC264.sid || ''), stream: Number(RTC264.stream || 1) }),
      cache: 'no-store', keepalive: true
    }).catch(function () { });
  } catch (e) { }
}
window.__paBgStop = function (why) {
  try {
    if (window.__paKeepBgStream === true) return 'keep-float-or-pip';
    if (document.pictureInPictureElement) return 'pip';
    if (state.mode !== 'h264') return 'mode-' + state.mode;
    if (!RTC264.pc) return 'no-pc';
    stopRtc264(why || 'app-bg-120s');
    window.__paBgStoppedAt = Date.now();
    return 'stopped';
  } catch (e) { return 'err:' + String(e && e.message || e); }
};
window.__paBgResume = function () {
  try {
    if (!window.__paBgStoppedAt) return 'noop';
    window.__paBgStoppedAt = 0;
    if (state.mode !== 'h264') return 'mode-' + state.mode;
    if (!rtc264Wanted()) return 'not-wanted';
    RTC264.attempts = 0;
    restartH264();     // 走页面原有恢复路径：内部先 stop 再 start，天然单次
    return 'resumed';
  } catch (e) { return 'err:' + String(e && e.message || e); }
};
// ============================================================================
// 2026-11-23（交接文档 §二·七 第 2 项）：把画面**交接**给壳层原生播放器。
//
// 症状：用户在网页版点「原生播放器（实验）」，原生那边先吃到页面那一档（实测 1728x1080@60），
// 之后再怎么自动请求都升不上去。
// 真因：App 拉原生时只调了 web.onPause() —— 那只停 JS 定时器，**已经建立的 /ws-h264、
// /ws-audio 连接还开着**（浏览器继续收帧、继续缓冲）。服务端因此看到 2 个观众，
// 主路主人仍是页面那一档；原生发的 auto 档请求被判"非主人"直接回绝。
// 所以：拉原生之前必须让页面**真的断流**，回来再**真的接上**。
//
// 闸门 __paNativeSusp：悬浮期间任何 start* 一律直接返回 —— 页面自己那条看门狗/兜底定时器
// 可能会在后台把连接又建起来（那就白断了），这一层是防它自己抢回去。
window.__paNativeSusp = 0;
window.__paSuspendForNative = function () {
  try {
    window.__paNativeSusp = Date.now();
    try { stopLowBw(); } catch (e) { }                     // 低频轮询 /frame.jpg
    try { stopRtc264('native-handoff'); } catch (e) { }     // WebRTC 路（含它的音频轨）
    try { stopH264(); } catch (e) { }                       // WS+WebCodecs 路（/ws-h264）
    try { stopPcmAudio(); } catch (e) { }                   // PCM 音频通道（/ws-audio）
    try { paBgNotify(1); } catch (e) { }                    // 顺手告诉服务端"我不看了"
    try { console.log('[native-handoff] 页面已断流 mode=' + state.mode); } catch (e) { }
    return 'susp:' + state.mode;
  } catch (e) { return 'err:' + String(e && e.message || e); }
};
window.__paResumeFromNative = function () {
  if (!window.__paNativeSusp) return 'noop';
  window.__paNativeSusp = 0;
  try { paBgNotify(0); } catch (e) { }
  // 回到网页版时重新接上。异步 + 先看页面自己的恢复路径有没有接好：
  // RTC 路重复 start 会两个 offer（already answered）→ 只补"还是没连"的那种。
  setTimeout(function () {
    try {
      if (window.__paNativeSusp) return;      // 期间又被拉进原生
      if (document.hidden) return;            // 还在后台：交给 visibilitychange 那条路
      if (rtc264Wanted()) { if (!RTC264.pc) startRtc264(); return; }
      if (state.mode === 'h264') { if (!h264.ws) restartH264(); return; }
      if (state.mode === 'mjpeg') startMjpeg('native-resume');
    } catch (e) { }
  }, 1200);
  try { console.log('[native-handoff] 页面恢复接流 mode=' + state.mode); } catch (e) { }
  return 'resume:' + state.mode;
};
document.addEventListener('visibilitychange', function () {
  if (document.hidden) { paBgArmStop(); return; }
  if (paBgMaybeResume()) return;            // 后台停流后的恢复交由 restartH264() 单次完成
  if (!rtc264Wanted()) return;              // 已回落成 WS 或明确关闭
  if (state.mode !== 'h264') return;
  const R = RTC264;
  if (R.pc && (R.pc.iceConnectionState === 'connected' || R.pc.iceConnectionState === 'completed')) return;
  R.attempts = 0;
  startRtc264();
});
// 2026-11-13：WS/WebCodecs 兜底（H.264）也要有顶部画质数据。
// 用户实测：HEVC 回落 H.264 后 HUD 没有分辨率/帧率/码率，看起来像“没数据”。
function updateWsHud() {
  try {
    if (!hud || state.mode !== 'h264') return;
    const now = Date.now();
    if (!h264.hudAt) { h264.hudAt = now; h264.hudBytes = h264.wsBytes || 0; return; }
    const dt = (now - h264.hudAt) / 1000;
    if (dt < 1) return;
    const bytes = h264.wsBytes || 0;
    const mbps = (bytes - (h264.hudBytes || 0)) * 8 / dt / 1e6;
    h264.hudBytes = bytes; h264.hudAt = now;
    const w = h264.useTrack ? (vid.videoWidth || 0) : (h264.canvas ? h264.canvas.width : 0);
    const h = h264.useTrack ? (vid.videoHeight || 0) : (h264.canvas ? h264.canvas.height : 0);
    const fps = Number(h264.fps) || 0;
    // 2026-11-17：标签跟着**实际 codec** 走（以前写死 H.264，WS+HEVC 时误导排障）
    const _codecTag = (String(h264.codec || '').toLowerCase() === 'hevc') ? 'HEVC' : 'H.264';
    // 2026-11-23【HUD 自相矛盾修复】：第一段（模式徽标 #stat）原来只在建连时写一次，
    // 之后一旦 codec 变了（回退 H.264 / 服务端反向切 / init 带回来的 kind 不同）就停在旧值 ——
    // 客户实拍：第一段「HEVC（WebSocket·页面解码）」、第二段「H.264 连接中」，两条信息互相打架。
    // 现在由 HUD 每秒顺手把第一段校准到**实际 codec**，两段永远一致。
    try {
      if (window.__paStatCodec !== _codecTag) {
        window.__paStatCodec = _codecTag;
        setStat('高清 · ' + _codecTag + '（WebSocket·页面解码）' + ((h264.stream === 2) ? ' · 流2' : ''));
      }
    } catch (eSt) { }
    // 2026-11-17：统一口径「模式/编码 · 分辨率 · 帧率 · 码率」，手机端换行也不丢字段
    // 2026-11-21（HUD 修正）：WS 没有"直连/中继"（那是 WebRTC 的 ICE 用词），这里写编码事实：
    // nvenc 零拷贝 / mf 核显硬编 / 纯 ffmpeg 不写后缀。
    // 2026-11-25【显示 bug 修】：原来用 __paWsBackend（= wsHevc 能力位）当后端名，
    // 于是"wsHevc=1 但实际跑 ffmpeg"的机器（客户 RTX 3070 Ti、无核显）会被显示成"核显硬编"。
    // 必须用**实际在用的后端** __paEncBackend（nvenc / mf / ffmpeg）。
    const _encTag = window.__paNativeEncoder ? ' 零拷贝'
      : (window.__paEncBackend === 'mf' ? ' 核显硬编'
        : (window.__paEncBackend === 'ffmpeg' ? ' 通用编码' : ''));
    const _parts = [];
    _parts.push(_codecTag + _encTag + ((h264.stream === 2) ? ' 流2' : ''));
    _parts.push(w && h ? (w + '×' + h) : '连接中');
    _parts.push(fps > 0.05 ? (Math.round(fps) + 'fps') : '…');
    if (mbps > 0) _parts.push(mbps.toFixed(1) + 'M');
    // 2026-11-26【HUD：链路延迟】只补这一个字段，**不动其它 HUD**（流畅 / 低频 早就有，口径相同：
    // 「 · 32ms」= /health 往返中位数，含服务端处理，见 rttMs 的注释）。
    // 背景：WS 高清 HUD 原来只有 分辨率/帧率/码率，用户没法判断"卡"是网络还是编码（对标 UU 的 9ms 面板）。
    // 约束（用户要求）：①只在有值（>0）时追加，不出现 "undefinedms" / "0ms"；②只追加一个短 token，
    // 不换行、不重复、不加新字段名；③#stat（模式标签）一个字都不改，避免出现"两套数值打架"的老问题。
    if (rttMs > 0) _parts.push(rttMs + 'ms');
    hud.textContent = _parts.join(' · ');
  } catch (e) { }
}
async function startH264() {
  if (window.__paNativeSusp) return;                  // 2026-11-23：已交接给原生播放器，页面不许再建流（见 __paSuspendForNative）
  stopRtc264('switch-to-h264');                       // 从 WebRTC264 切回来时先收掉 RTC 会话，避免两路同时解码
  // 2026-11-17（调试）：?nohevc=1 时直接走 WebRTC 的 H.264 路线。
  // 为什么必须绕这一下：WS 通道的 init 是服务端给什么就解什么，这台平板自己 HEVC 解得了，
  // 光让页面"以为不支持 HEVC"并不能触发服务端的"非 HEVC 设备"分支；走 RTC 才会带
  // codec=h264 去 /rtc264/offer，才验证得到"唯一观众 → 允许切 ffmpeg H.264"这条逻辑。
  if (window.__paNoHevc) {
    try { h264.codec = 'h264'; } catch (e) { }
    try { if (typeof startRtc264 === 'function') { startRtc264(); return; } } catch (e) { }
  }
  try { syncWin264(); } catch (e) { }  // 单窗口采集开关：切到清晰模式时把当前窗口/全屏重新告诉服务端
  try { sendCaptureArgs(false); } catch (e) { }   // 显示器序号 + 裁剪矩形；2026-11-14：不再强制（force=true 会每次重连都重复下发）
  let st = null;
  // 2026-11-24【现场：中继 rtt=948ms → /h264-status 实测 3.1 秒 → 撞 3 秒超时 → 误判"服务端没开清晰模式"，
  //   并掉到 1280 宽/5fps 低频画面】。修法要**不牺牲响应速度**：
  //   ①仍然只等 3 秒（"点清晰"不能变得更迟钝）；
  //   ②超时了先用 2 分钟内的上一次状态继续（_stStale=true，涉及"暂不可用/重试倒计时"的判定要跳过）；
  //   ③同时后台再发一次 8 秒的重试，成功就刷新缓存给下一次用。
  var _stTimedOut = false, _stStale = false, _stLast = null;
  try {
    if (window.__paLastSt && (Date.now() - (Number(window.__paLastSt.at) || 0) < 120000)) _stLast = window.__paLastSt.st || null;
  } catch (e0) { }
  try {
    var _fetchStatusOnce = async function (ms) {
      var ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
      var t = setTimeout(function () { try { if (ctl) ctl.abort(); } catch (e0) { } }, ms);
      try {
        return await (await fetch('/h264-status?k=' + encodeURIComponent(KEY), { cache: 'no-store', signal: ctl ? ctl.signal : undefined })).json();
      } finally { clearTimeout(t); }
    };
    try {
      st = await _fetchStatusOnce(3000);
      try { window.__paLastSt = { at: Date.now(), st: st }; } catch (e1b) { }
    } catch (e1) {
      _stTimedOut = true;
      try {
        _fetchStatusOnce(8000).then(function (s2) {
          try { window.__paLastSt = { at: Date.now(), st: s2 }; } catch (e2b) { }
        }).catch(function () { });
      } catch (e2) { }
      if (_stLast && _stLast.enabled) { st = _stLast; _stStale = true; }
    }
  } catch (e) { st = null; }
  h264.rtcEnabled = !!(st && st.rtc && st.rtc.enabled);
  // 2026-11-17（阶段 2）：服务端如果开了原生编码器（零拷贝 NVENC，只喂 WS 通道），
  // 那所有客户端都要走 WS —— 因为原生编码器一条流服务所有人，不能和 ffmpeg/RTC 并存。
  // 2026-11-21（HUD 修正）：这个标记要**每次重新赋值**（true/false 都写）。它管两件事：
  // ① HUD 的"零拷贝"后缀；② _isWv（要不要走 WS）。只置 true 不清零的话，主路从 nvenc
  // 切成 ffmpeg H.264 之后，HUD 会继续谎报"零拷贝"，下次判 _isWv 也会被带偏。
  try { window.__paNativeEncoder = !!(st && st.nativeEncoder === true); } catch (e) { }
  // 2026-11-23：把**实际在用的后端**也存下来。设置面板的标签必须用它，不能用 nativeEncoder
  //（后者只表示"下一个会不会用 nvenc"，拿它当标签会把 ffmpeg 机器显示成"零拷贝编码"，误导排查）。
  try { window.__paEncBackend = String((st && (st.encoder || st.ffEncoder)) || ''); } catch (e) { }
  // 2026-11-21（混合显卡 / mf 后端）：mf（核显硬编）也**只喂 WS 通道**，但它不是"零拷贝"，
  // 所以单开一个标记，别去污染 __paNativeEncoder（那个还管 HUD 文案）。
  // 页面据此让 HEVC 走 WS —— 否则会走 RTC，而 WebRTC 不认 H.265，只能退 H.264 低分辨率。
  try { window.__paWsBackend = !!(st && Number(st.wsHevc) === 1); } catch (e) { }
  // 2026-11-25：电脑侧的编码能力。注意 hevcAvail 现在**不只看 NVENC**（2026-11-24 起 AMD/Intel
  // 经 Media Foundation 也能编 HEVC，服务端探针通过才置 1），所以这里只当"电脑说能编"读。
  try {
    window.__paPcEnc = { hevc: !!(st && st.hevcAvail), kind: (st && st.encKind) || '', mfHw: !!(st && st.mfHw) };
  } catch (e) { }
  // 2026-11-24【中继自适应】：服务端发现手机↔电脑走中继 → 全自动档按阶梯压档。
  // 2026-11-26【把话说全】：现场实测客户以为"档位坏了/是 HDR 的锅"，因为这条提示原来只有数值，
  // 没说"第几级、会不会自己升、怎么立刻要回高清"。现在补上阶梯位置与两条恢复路径（仍是纯文案）。
  try {
    if (st && st.relayCap && st.relayCap.applied && !window.__paRelayCapNoted) {
      window.__paRelayCapNoted = 1;
      setTimeout(function () {
        var _rc = (st.relayCap || {});
        var _lv = (Number(_rc.tier) > 0 && Number(_rc.ladder) > 0) ? ('第 ' + _rc.tier + '/' + _rc.ladder + ' 级，') : '';
        setNote('检测到你在走中继（' + (_rc.relay || '延迟高') + '）：全自动档' + _lv + '画面 ' + (_rc.w || 1920) + ' 宽 / ' + (_rc.fps || 30) + 'fps'
          + (_rc.kbps ? (' / ' + Math.round(_rc.kbps / 1000) + 'M 码率') : '（码率保持你的设置）')
          + '；跑满一整场会自己往上抬一档。急用：切「全手动」自己选档（手动档不会被压），或同一 Wi-Fi 用「设置 → 离线/局域网」的局域网直连', 20000);
      }, 1200);
    }
  } catch (e) { }
  // 2026-11-24【手动档不锁死，但要提示风险】：用户选了手动档 + 当前在中继上，
  // 我们**不改他的参数**，只提示一次"这个组合容易卡，切全自动会按链路自动挑档"。
  try {
    if (st && st.policy && st.policy.mode === 'manual' && st.policy.note && !window.__paPolicyNoted) {
      window.__paPolicyNoted = 1;
      setTimeout(function () { setNote(String(st.policy.note), 15000); }, 1800);
    }
  } catch (e) { }
  // 只做提示（不改任何行为），一次会话一次；拿不到 Network Information API（iOS Safari）就静默跳过。
  try {
    var _conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection || null;
    var _cell = !!(_conn && String(_conn.type || '') === 'cellular');
    if (_cell && !window.__paCellNoted) {
      window.__paCellNoted = 1;
      var _kbps = Number((st && st.kbps) || 0);
      var _gb = _kbps > 0 ? (_kbps * 0.00043) : 0;   // kbps → GB/小时（1 Mbps ≈ 0.43 GB/时）
      setTimeout(function () {
        setNote('当前用的是移动流量' + (_gb > 0 ? ('：约 ' + _gb.toFixed(1) + ' GB/小时（' + Math.round(_kbps / 1000) + ' Mbps）') : '')
          + '。想省流量可在「设置 → 画质与流量」调低码率', 15000);
      }, 2600);
    }
  } catch (e) { }
  // 2026-11-17（两路）：服务端原生编码器一进程编两路（主路 + 更小更轻的第二路）。
  // 这里问一次"我该走哪一路"：吃得下主路 → 1；吃不下 → 2。连不上就算了（默认主路）。
  try {
    if (st && st.dual) {
      const _dc = (typeof __devCapPick === 'function') ? __devCapPick(120, 20000, 0) : null;
      const _pk = await (await fetch('/h264-stream-pick', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client: (typeof paClientId === 'function' ? paClientId() : ''), width: _dc ? _dc.w : 0, fps: _dc ? _dc.fps : 0, kbps: 0,
          // 2026-11-20（**顺序 bug 根治**）：这次选路发生在 resolveSessionCodec() **之前**，
          // 那时 h264.codec 还是 'h264' → 服务端看到 codec=h264 就把这台设备分进 H.264 第二路，
          // 而"能解 HEVC 就升级到 WS+HEVC"的代码在后面才跑，已经晚了。
          // 这就是用户反复反馈的"只要一台设备连了 HEVC，后面的全被推去 H.264"。
          // 改成按**设备能力**报：能解（wc&&hw）且不在回落窗口内，就报 hevc。
          codec: (function () {
            try {
              if (String(h264.codec || '').toLowerCase() === 'hevc') return 'hevc';
              if (typeof __hevcCap !== 'undefined' && __hevcCap && __hevcCap.wc && __hevcCap.hw
                && !(typeof hevcFallbackBlocked === 'function' && hevcFallbackBlocked())) return 'hevc';
            } catch (e0) { }
            return 'h264';
          })(),
          pv: PA_PAGE_VER,
          // 2026-11-21：同 RTC 那条 —— 没有 WebCodecs / ?nohevc=1 才算"硬 H.264"
          hardH264: hevcHardH264(),
          devCap: _dc ? { max: { w: _dc.w, h: _dc.h, f: _dc.fps }, hz: (window.screen && screen.height) ? 0 : 0, n: 1 } : null
        })
      }, { cache: 'no-store' })).json().catch(function () { return null; });
      h264.stream = (_pk && Number(_pk.stream) === 2) ? 2 : 1;
      try { window.__paStream = h264.stream; } catch (e) { }
      if (h264.stream === 2 && _pk && _pk.profile) {
        try { setNote('这台设备走第二路：' + _pk.profile.w + '×' + _pk.profile.h + '@' + _pk.profile.fps + '（更省解码）', 5000); } catch (e) { }
      }
    }
  } catch (e) { }
  // 2026-11-12 HEVC P1：能力门禁 + 配置/URL 共同决定这次走哪个 codec。
  // 探不到硬件 HEVC（老安卓/无硬解）就直接用 H.264，不黑屏、不重试。
  try { h264.codec = await resolveSessionCodec(st); } catch (e) { h264.codec = 'h264'; }
  // 2026-11-17（HEVC 走 WS，平板 2560@90 的关键一步）：
  // 安卓 WebView 的 **WebRTC 不认 H.265**（实测：SDP 谈成了、RTP 也到了，但一帧都解不出 → 回落 H.264），
  // 而它的 **WebCodecs 能吃硬件 HEVC**（诊断 hevc=1/1/0/1）。/ws-h264 这条 WebSocket 通道本身
  // 就是 WebCodecs + fMP4，服务端 init 已经会发 hvcC + hvc1 的 codec 串 —— 所以让 WebView 的
  // HEVC 走 WS 就能绕开 WebRTC 的 H.265 瓶颈。实测（桌面 Chromium）WS+HEVC 2560x1600 解 122fps。
  // 失败兜底：h264-init 配置失败或 5 秒没出画面 → markHevcFallback() 后回落 H.264（见下面分支）。
  try {
    // ?hevcws=1 可以**强制**走这条通道（平板排障/验收用；桌面端也能用它复现 WebView 的行为）
    let _forceWsHevc = false;
    try { _forceWsHevc = (new URLSearchParams(location.search).get('hevcws') === '1'); } catch (e) { }
    const _isWv = _forceWsHevc || window.__paNativeEncoder === true || window.__paWsBackend === true || /; wv\)/.test(navigator.userAgent || '') || /Version\/4\.0.*Chrome/i.test(navigator.userAgent || '');
    // 2026-11-17（关键修正，平板实测踩到）：resolveSessionCodec() 的门禁里含 **rtp**（WebRTC SDP
    // 能不能谈 H.265）—— 那是 WebRTC 专属条件，**WS 通道根本不需要它**。平板实测 rtp 不稳定（有时 0），
    // 于是它一路判成 h264、被分到第二路（1920 H.264），我们上线的 WS+HEVC 压根没被用上。
    // 这里补一条：只要 WebCodecs 有硬件 HEVC（wc=1 hw=1）且没被降级过，就允许走 WS+HEVC。
    let _wsHevcCap = false;
    try { _wsHevcCap = !!(typeof __hevcCap !== 'undefined' && __hevcCap.wc && __hevcCap.hw); } catch (e) { _wsHevcCap = false; }
    let _blocked = false;
    try { _blocked = (typeof hevcFallbackBlocked === 'function') ? hevcFallbackBlocked() : false; } catch (e) { _blocked = false; }
    // 2026-11-18：?hevcws=1 现在也**强制绕过能力探测**。
    // 现场：平板 Chrome 的 isConfigSupported 对 7 条 hvc1/hev1 全报 false（wc=0），
    // 但同机的 App WebView（ua 带 wv)）走 WS+HEVC 实测正常（诊断 codec=hevc / on=1）。
    // 所以需要一个"我就想试一次"的逃生门来实测到底能不能解；失败由 hevcToH264() 回落。
    if (_isWv && (_wsHevcCap || _forceWsHevc) && !_blocked && !window.__paWsHevcTriedH264) {
      if (h264.codec !== 'hevc') {
        h264.codec = 'hevc';
        try { console.log('hevc: WS 通道不需要 rtp，按 wc=1/hw=1 走 HEVC'); } catch (e) { }
      }
      if (window.__paWsHevc !== 1) { window.__paWsHevc = 1; setNote('HEVC 走 WebSocket 通道（硬件解码）', 6000); }
    } else if (window.__paWsHevc === 1 && h264.codec !== 'hevc') {
      window.__paWsHevc = 0;      // 回落成 H.264 时解除强制 WS（H.264 用 WebRTC 更省电、延迟更低）
    }
  } catch (e) { }
  // HEVC 灰度：让状态栏/诊断看得到"这次是哪种编码"。服务端真正回什么 codec，以 offer 响应为准。
  try {
    if (h264.codec === 'hevc') setNote('HEVC 灰度已启用（配置/URL 指定）', 5000);
    else if (String((st && st.codec) || '') === 'hevc') setNote('服务端开了 HEVC，但这台设备不满足条件（' + hevcCapText() + '），本次用 H.264', 8000);
  } catch (e) { }
  // 局域网（https，有 WebRTC）默认拉满 2560：带宽/延迟都够，文字更清晰；设置里可关。
  // 必须**等它生效**再建 WebRTC 会话，否则编码器先按 1920 起、视频尺寸就定死成 1920 了。
  try {
    const onLan = /^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)/.test(location.hostname || '');
    if (onLan && lan264On() && !win264On() && st && Number(st.width) < 2560) {
      try { await fetch('/h264-quality', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ width: 2560 }) }); } catch (e) { }
      try { st = await (await fetch('/h264-status?k=' + encodeURIComponent(KEY), { cache: 'no-store' })).json(); } catch (e) { }
    }
  } catch (e) { }
  if (!st || !st.enabled) {
    // 2026-11-24【文案分开】：以前一律说"服务端没开清晰模式" —— 在中继/弱链路上其实是状态查询超时，
    // 这句假诊断会把客户（和我们自己）带偏，而且顺手掉进 5fps 低频画面。现在按真实原因说。
    startMjpeg(!st ? (_stTimedOut ? '状态查询超时（链路慢），正在自动重试' : '拿不到服务端状态，正在自动重试') : '服务端没开清晰模式');
    return;
  }
  if (!_stStale && st.capable === false && Number(st.retryInMs) > 0) {
    // 2026-11-08：服务端明确说清晰模式暂不可用（虚拟机 / 远程桌面 / 锁屏）：
    // 不要在这里反复重试（否则会 清晰→低频→再清晰 来回跳），直接切回流畅并说明原因。
    const waitTxt2 = (st.retryInMs > 0) ? ('（约 ' + Math.ceil(st.retryInMs / 1000) + ' 秒后自动重试）') : '';
    try { btnSmooth.click(); } catch (e) { }
    setTimeout(function () { setNote('清晰模式暂时不可用：' + (st.reason || '桌面复制采集不可用') + waitTxt2 + '，已切回流畅模式', 15000); }, 900);
    return;
  }
  // 2026-11-06：WebRTC264 的判断必须放在 WebCodecs 检查**前面**。
  // http 下没有 window.VideoDecoder（WebCodecs 是安全上下文专属），但 WebRTC 完全可用；
  // 原来先判 WebCodecs，导致 http 直接掉到 5fps 的低频画面。
  if (rtc264Wanted()) { startRtc264(); return; }
  if (!(window.VideoDecoder && window.EncodedVideoChunk)) { startMjpeg(window.isSecureContext ? '浏览器没有 WebCodecs' : 'http 地址没有 WebCodecs'); return; }   // 没有 WebCodecs 就回落 MJPEG
  stopH264();
  stopRtc();
  state.mode = 'h264';
  btnCrisp.classList.add('on');
  btnSmooth.classList.remove('on');
  setStat('高清 · ' + (String(h264.codec || '').toLowerCase() === 'hevc' ? 'HEVC' : 'H.264') + '（WebSocket·页面解码）' + ((h264.stream === 2) ? ' · 流2' : ''));
  applyRect();
  img.classList.remove('show');
  vid.classList.remove('show');
  try { abortStream(); } catch (e) { }
  h264.useTrack = false;
  h264.track = null; h264.writer = null; h264.pendingFrame = null;
  // 2026-11-17（真机调优 A/B）：?tv=0 强制走 canvas 自绘（rAF 每拍画最新帧），
  // 用来对照两条渲染路径的**呈现 fps**：track = 交给 Chrome 媒体管线
  // （MediaStreamTrackGenerator → <video>，省电/低延迟，但跟不上时它自己丢帧），
  // canvas = 我们自己在 rAF 里 drawImage（能精确控制节奏，代价是主线程绘制）。
  // 实测动机：平板在 track 路径下"解码 87fps 但只画出 72.8fps"，怀疑是管线背压。
  if (/[?&]tv=0(&|$)/.test(location.search)) { try { window.__paNoTrack = 1; } catch (e) { } }
  if (window.MediaStreamTrackGenerator && !window.__paNoTrack) {
    // 直接输出到 <video>（GPU 合成，比 canvas drawImage 省电、延迟更低）
    try {
      const gen = new MediaStreamTrackGenerator({ kind: 'video' });
      h264.track = gen;
      h264.writer = gen.writable.getWriter();
      vid.srcObject = new MediaStream([gen]);
      hideVideoPlaceholder();
      vid.muted = !state.audio;
      vid.play().catch(function () { });
      setTimeout(function () { showVideoWhenReady('ws-track'); }, 150);
      h264.useTrack = true;
      h264.dispN = 0; h264.dispFps = 0; h264.dispAt = Date.now();
      if (vid.requestVideoFrameCallback) {
        const tick = () => {
          if (myGen !== h264.gen || !h264.useTrack || state.mode !== 'h264') return;
          h264.dispN++;
          // 2026-11-17（延迟测量）：从"这一帧的数据到达手机"到"它真正上屏"的时间差 = 解码 + 合成延迟。
          // 只取最近 20 个样本，随 5 秒自报发出去（手机上没法开控制台，只能靠自报）。
          try {
            if (h264.arrAt) {
              const _lat = performance.now() - h264.arrAt;
              if (_lat >= 0 && _lat < 2000) {
                h264.latBuf = h264.latBuf || [];
                h264.latBuf.push(Math.round(_lat * 10) / 10);
                if (h264.latBuf.length > 20) h264.latBuf.shift();
                // 2026-11-22（协议 v2）：上屏耗时 = rVFC − 解码输出（只算本帧，>1s 视为过期）
                try {
                  if (h264.decAt) {
                    var _pres = performance.now() - h264.decAt;
                    if (_pres >= 0 && _pres < 1000) {
                      if (!h264.v2) h264.v2 = { last: 0, gapMax: 0, badSec: 0, decBuf: [], presBuf: [], upAt: Date.now() };
                      h264.v2.presBuf.push(Math.round(_pres * 10) / 10);
                      if (h264.v2.presBuf.length > 30) h264.v2.presBuf.shift();
                    }
                  }
                } catch (e3) { }
              }
            }
          } catch (e0) { }
          const now = Date.now();
          if (now - h264.dispAt >= 1000) { h264.dispFps = h264.dispN * 1000 / (now - h264.dispAt); h264.dispN = 0; h264.dispAt = now; }
          if (myGen === h264.gen && state.mode === 'h264' && h264.useTrack) vid.requestVideoFrameCallback(tick);
        };
        vid.requestVideoFrameCallback(tick);
      }
    } catch (e) { h264.useTrack = false; }
  }
  if (!h264.useTrack) {
    let cv = document.getElementById('wccv');
    if (!cv) {
      cv = document.createElement('canvas');
      cv.id = 'wccv';
      // 2026-11-19：新建 canvas 要继承当前「铺满」开关，否则重连后新建的 canvas 又是 contain（黑边自己回来）
    // 2026-11-20：与 contentBox() 统一走 paFitMode()（两套真值源 = 全屏后触屏偏移）
    cv.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;object-fit:' + paFitMode() + ';background:#000;display:none;';
      stage.appendChild(cv);
    }
    cv.style.display = 'block';
    h264.canvas = cv;
    h264.ctx = cv.getContext('2d', { alpha: false });
  }
  h264.gen = (h264.gen || 0) + 1;
  const myGen = h264.gen;
  h264.configured = false;
  h264.pendingFrames = [];
  h264.frames = 0;
  h264.fps = 0; h264.fpsAt = Date.now(); h264.fpsN = 0;
  // 2026-11-17：解码器抽成工厂函数 —— 服务端重发 h264-init（编码器重启 / 热换分辨率 / 部署）
  // 时必须能重建解码器，否则 configure() 二次调用抛 InvalidStateError 会被误判成"HEVC 不行"。
  const _mkDecoder = function () { return new VideoDecoder({
    output: function (frame) {
      if (h264.useTrack && h264.writer) {
        try {
          const p = h264.writer.write(frame);   // VideoFrame 所有权交给 track
          if (p && p.catch) p.catch(function () { try { frame.close(); } catch (e) { } });
          h264.frames++;
          h264.lastFrameAt = Date.now();   // 2026-11-21：WS 保活判定用（见僵尸连接看门狗）
          // 2026-11-22（协议 v2）：解码耗时 = 输出回调 − 该帧到达时刻
          try {
            h264.decAt = performance.now();
            if (h264.arrAt && h264.decAt >= h264.arrAt) {
              if (!h264.v2) h264.v2 = { last: 0, gapMax: 0, badSec: 0, decBuf: [], presBuf: [], upAt: Date.now() };
              h264.v2.decBuf.push(Math.round((h264.decAt - h264.arrAt) * 10) / 10);
              if (h264.v2.decBuf.length > 30) h264.v2.decBuf.shift();
            }
          } catch (e2) { }
          h264.fpsN++;
          const now = Date.now();
          if (now - h264.fpsAt >= 1000) { h264.fps = h264.fpsN * 1000 / (now - h264.fpsAt); h264.fpsAt = now; h264.fpsN = 0; try { updateWsHud(); } catch (e) { } }
        } catch (e) { try { frame.close(); } catch (e2) { } }
        return;
      }
      // 只保留最新一帧，用 rAF 画：解码比屏幕快时丢掉中间帧，延迟不会越积越大
      if (h264.pendingFrame) { try { h264.pendingFrame.close(); } catch (e) { } }
      h264.pendingFrame = frame;
      if (h264.rafPending) return;
      h264.rafPending = true;
      requestAnimationFrame(function () {
        h264.rafPending = false;
        const f = h264.pendingFrame;
        h264.pendingFrame = null;
        if (!f) return;
        try {
          // 2026-11-17（真机抓到的长期潜伏 bug）：这里原来写的是 cv，而 cv 是在上面
          // if (!h264.useTrack) { let cv = ... } 块里用 let 声明的 —— 块级作用域，
          // 这个 rAF 回调根本看不见它，于是每次绘制都抛 ReferenceError：**画面黑屏**，
          // HUD 停在 "300x150 · 解码中…"（300x150 是 canvas 默认尺寸）。
          // 任何没有 MediaStreamTrackGenerator 的浏览器（老 WebView）走的都是这条路，
          // 也就是一直是黑屏，只是没人跑到这里过。改用 h264.canvas（跨作用域可靠）。
          const _cv = h264.canvas;
          if (!_cv || !h264.ctx) { try { f.close(); } catch (e0) { } return; }
          if (_cv.width !== f.displayWidth || _cv.height !== f.displayHeight) { _cv.width = f.displayWidth; _cv.height = f.displayHeight; }
          h264.ctx.drawImage(f, 0, 0, _cv.width, _cv.height);
          h264.frames++;
          h264.lastFrameAt = Date.now();   // 2026-11-21：WS 保活判定用（见僵尸连接看门狗）
          // 2026-11-22（协议 v2）：解码耗时 = 输出回调 − 该帧到达时刻
          try {
            h264.decAt = performance.now();
            if (h264.arrAt && h264.decAt >= h264.arrAt) {
              if (!h264.v2) h264.v2 = { last: 0, gapMax: 0, badSec: 0, decBuf: [], presBuf: [], upAt: Date.now() };
              h264.v2.decBuf.push(Math.round((h264.decAt - h264.arrAt) * 10) / 10);
              if (h264.v2.decBuf.length > 30) h264.v2.decBuf.shift();
            }
          } catch (e2) { }
          h264.fpsN++;
          const now = Date.now();
          if (now - h264.fpsAt >= 1000) { h264.fps = h264.fpsN * 1000 / (now - h264.fpsAt); h264.fpsAt = now; h264.fpsN = 0; try { updateWsHud(); } catch (e) { } }
        } finally { try { f.close(); } catch (e) { } }
      });
    },
    error: function (e) {
      console.log('h264 decoder error', e && e.message);
      const wNow = Number(h264.streamW) || 0;
      if (wNow > 1920) {
        setNote('这台设备解不动 ' + wNow + ' 宽，已自动降到 1920');
        try { h264.decoder.close(); } catch (e2) { }
        // 2026-11-19（真事故 · 必须这样改）：这里原来是**硬编码** {width:1920, fps:60}，
        // 不带 client、不带 auto、不带 persist:false —— 服务端把它当成"用户手动改档"，
        // 于是**直接写进 product.config.json**。后果：任何一台设备解不动当前宽度，
        // 都会把整个产品（所有设备、包括能跑 2560 的）永久降到 1920x1200@60。
        // 当天就复现了：平板遇到 2560 解码失败 → 生产配置变成 1920/60。
        // 正确做法：①带自己的 client（只影响这台设备的记忆）②auto=true（服务端按设备上限夹、且不落盘）
        //          ③persist:false（双保险，绝不写配置）④本机记忆也降到下一档，下次不再撞。
        try { paWsCapSet(wNow); } catch (e3) { }
        fetch('/h264-quality', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(_qBody({ width: 1920, fps: 60, auto: true, persist: false }))
        })
          .catch(function () { })
          .then(function () { setTimeout(function () { if (state.mode === 'h264') restartH264(); }, 300); });
        return;
      }
      // 偶发解码错误优先重连高清，连续失败才降级到低频画面
      const nowE = Date.now();
      if (Date.now() < (h264.graceUntil || 0)) { setTimeout(function () { if (state.mode === 'h264') restartH264(); }, 300); return; }
      if (nowE - (h264.lastErrAt || 0) > 30000) h264.errCount = 0;
      h264.lastErrAt = nowE;
      h264.errCount = (h264.errCount || 0) + 1;
      if (h264.errCount <= 6) {
        setNote('高清解码异常，正在重连…', 2500);
        setTimeout(function () { if (state.mode === 'h264') restartH264(); }, 400);
        return;
      }
      setNote('高清连续解码失败，已切到低频画面: ' + ((e && e.message) || ''), 8000);
      startMjpeg('连续解码失败');
    }
  }); };
  h264.decoder = _mkDecoder();
  const connectWs = () => {  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  // 2026-11-17（WS+HEVC 诊断）：走 WebSocket 时不会产生 [wc264-diag]（那套是 WebRTC 的），
  // 平板上的 HEVC 到底解成什么样就完全看不见。每 30 秒上报一条精简诊断（服务端照样打
  // [wc264-diag] 行，多 ws=1 标记），用它确认"平板走的是 WS+HEVC、解码多少 fps、多少 Mbps"。
  // 2026-11-17（真机调优）：30 秒 → 5 秒。自报只有几百字节，改成 5 秒后
  // 服务端日志能当"实时仪表盘"用（解码/呈现 fps、码率、gap、音频欠载），
  // 调档位时不用等半分钟才看到一行。手机上没法开控制台，这个间隔就是可观测性的下限。
  try { if (!window.__wsDiagTimer) window.__wsDiagTimer = setInterval(ws264Diag, 5000); } catch (e) { }
  // 2026-11-17（两路）：带上自己那一路，服务端据此发对应的 init、只喂对应的帧。
  // 2026-11-17（第二路换档）：再带上 client —— 服务端要按"真正在看第二路的设备"算档位，
  // 不带上就只能按"24 小时内见过的最弱设备"猜，一台弱设备会把别人的第二路永久压低。
  const _cid = (function () { try { return (typeof paClientId === 'function') ? (paClientId() || '') : ''; } catch (e) { return ''; } })();
  // 2026-11-21（「点重试 HEVC 没反应」的根因）：WS 通道的 codec 是**服务端**决定的，页面以前
  // 只清本地标记 + 重连，从来没把"我要 HEVC"告诉服务端 → 服务端照样发 avc1，页面静默接受。
  // 现在把想要的 codec 带在 URL 上，服务端在"唯一观众"时当场切编码器（见 screen-server.mjs 的 /ws-h264）。
  // 第二路固定是 H.264（nativeDualS2Codec），别替它要 HEVC。
  const _wantC = (h264.stream === 2) ? 'h264' : (h264.codec === 'hevc' ? 'hevc' : 'h264');
  // 2026-11-27【审计 F11：手动重试的入口标记】
  // 服务端有两条"自动重试刹车"：codecSwitchFailAt（10 分钟）、autoHevcOffUntil（2 小时）。
  // 它们不该挡住用户显式点的「重试 HEVC」。这里在用户点按钮后的 10 秒内，给 WS 带上 hevcRetry=1，
  // 服务端据此清一次冷却（自己还有 3 秒限流）。普通重连/自动重连**不带**这个参数，冷却照旧。
  const _hevcRetryQ = (function () {
    try {
      if (h264.stream === 2) return '';
      const at = Number(window.__paHevcManualAt) || 0;
      return (at > 0 && (Date.now() - at) < 10000) ? '&hevcRetry=1' : '';
    } catch (e) { return ''; }
  })();
  const sock = new WebSocket(proto + '//' + location.host + '/ws-h264?k=' + encodeURIComponent(KEY) + '&s=' + SID
    + '&stream=' + (h264.stream === 2 ? 2 : 1) + '&codec=' + _wantC + _hevcRetryQ + (_cid ? ('&client=' + encodeURIComponent(_cid)) : ''));
  h264.ws = sock;
  try { h264.__modeResent = 0; } catch (e0) { }   // 2026-11-29：新连接允许补报一次档位（见 h264-init 处理）
  sock.binaryType = 'arraybuffer';
  sock.onmessage = function (ev) {
    try { if (ev && ev.data && typeof ev.data !== 'string') { window.__net = window.__net || { ws: 0, rtc: 0, mjpeg: 0 }; window.__net.ws += (ev.data.byteLength || 0) + 9; h264.wsBytes = (h264.wsBytes || 0) + (ev.data.byteLength || 0); } } catch (e) { }
    // 2026-11-21：「连接还活着吗」必须看**数据到达**，不是看有没有出帧（见下面的看门狗）
    h264.lastMsgAt = Date.now();
    if (typeof ev.data === 'string') {
      let m = null;
      try { m = JSON.parse(ev.data); } catch (e) { }
      if (m && m.type === 'h264-init') {
        // 2026-11-17（编码器/服务端重启踩到的坑）：服务端在**编码器重启**（换分辨率、故障重启、
        // 部署重启）时会给所有已连接客户端**重发一次 h264-init**。而 VideoDecoder 一旦 configure
        // 过，再 configure 会抛 InvalidStateError → 被下面的 catch 判成"这条通道的 HEVC 不行"
        // → 无谓地回落到 WebRTC（用户看到画面断一下、模式也变了）。
        // 正确做法：来了新的参数集就**重建解码器**（close → new → configure）。
        if (h264.decoder && h264.decoder.state !== 'closed') { try { h264.decoder.close(); } catch (e0) { } }
        h264.decoder = (typeof _mkDecoder === 'function') ? _mkDecoder() : h264.decoder;
        let desc = null;
        try { desc = Uint8Array.from(atob(m.description), function (c) { return c.charCodeAt(0); }); } catch (e) { desc = null; }
        try {
          h264.decoder.configure({ codec: m.codec, description: desc, optimizeForLatency: true });
          h264.streamW = m.width || 0;
          h264.streamH = m.height || 0;
          // 2026-11-17（第二路改 H.264）：按服务端实际下发的编码更新本地 codec ——
          // 走到第二路（avc1）时 HUD/诊断必须显示 H.264，否则排障会被误导。
          try { if (m.codec) h264.codec = /^avc1/i.test(String(m.codec)) ? 'h264' : 'hevc'; } catch (e0) { }
          // 2026-11-21（重试 HEVC 无反馈）：要了 HEVC 却收到 avc1 时，服务端会把 why 带过来
          // （others / config-h264 / no-hevc / encoder-h264）。存下来给设置面板显示 + 弹一次提示，
          // 否则用户只能看到"点了没反应"，我们也没法从截图判断到底是哪一层拦的。
          try {
            if (m && m.want === 'hevc' && h264.codec !== 'hevc') {
              window.__paHevcSrvWhy = String(m.why || '');
              if (!window.__paHevcSrvWhyAt || Date.now() - window.__paHevcSrvWhyAt > 60000) {
                window.__paHevcSrvWhyAt = Date.now();
                setNote('电脑端没切到 HEVC：' + hevcSrvWhyText(m.why), 9000);
              }
            } else if (h264.codec === 'hevc') {
              window.__paHevcSrvWhy = '';
            }
          } catch (e4) { }
          // 2026-11-19（第二路 HUD）：WS 初始化到了就按**实际编码**刷新模式徽标。
          // 只动 WS 这条路径（state.mode 必须是 h264），WebRTC / RTC264 / 低频画面各自有标签，不碰。
          try {
            if (state.mode === 'h264') setStat('高清 · ' + (h264.codec === 'h264' ? 'H.264' : 'HEVC') + '（WebSocket·页面解码）' + ((h264.stream === 2) ? ' · 流2' : ''));
          } catch (e1) { }
          // 2026-11-17（平板实测踩到的真 bug）：VideoDecoder 在 configure()/flush() 之后**必须先喂关键帧**，
          // 否则抛 "A key frame is required after configure() or flush()"，一连串错误又被判成"解不了"。
          // 我们接的是**运行中的实时流**，连上的瞬间多半是 delta 帧 —— 所以这里标记"等关键帧"，
          // 收到第一个 key 帧之前把 delta 全丢掉（关键帧间隔 0.5 秒，最多等半秒）。
          h264.needKey = true;
          h264.configured = true; h264.bootTries = 0; h264.errCount = 0; h264.rcTries = 0; setNote('HD init ok', 4000);
          // 2026-11-29【每条连接补一次档位上报】：服务重启后服务端档位回到默认（H264_MODE_AUTO=true），
          // 而页面不重载 → 不重报就一直是"面板全手动、实际跑全自动"。每次(重)连成功只补一次，编码器
          // 中途重启重复发 init 时不再重报（__modeResent 标志在新建 socket 时清零）。
          try {
            if (!h264.__modeResent) {
              h264.__modeResent = 1;
              setTimeout(function () { try { if (window.__hqReassertMode) window.__hqReassertMode(); } catch (e6) { } }, 900);
            }
          } catch (e6) { }
        } catch (e) {
          console.log('h264 configure failed', e && e.message);
          // 2026-11-17：WS+HEVC 试点失败 → 先回 H.264（同一条通道，只换 codec），
          // 不要直接降到 1920 或低频画面 —— 那两层是给"真解不动"的设备用的。
          if (window.__paWsHevc === 1) {
            window.__paWsHevc = 0; window.__paWsHevcTriedH264 = 1;
            const _why1 = 'configure:' + String((e && e.message) || 'fail') + ' codec=' + String(m.codec || '');
            // 2026-11-17（反复重连的根因）：**不要** markHevcFallback —— 那会把 HEVC 全局关掉
            // （30 秒/10 分钟），于是平板改报 h264 → 被分流到第二路 → 每次重连都重建主编码器 → 没画面 → 再重试，
            // 就是用户看到的"反复重连"。真机已证明 WebRTC 的 H.265 是通的，WS 失败只该关掉 **WS 这条路**。
            try { window.__paWsHevcFailed = 1; } catch (e2) { }
            // 2026-11-17：这一档解不了 → 记宽度上限，下次直接请求低一档
            try { paWsCapSet((m && m.width) || (h264.streamW | 0) || 2560); } catch (e2b) { }
            try { wsFailReport(_why1); } catch (e2) { }
            try { wsDetachForFallback(); } catch (e2) { }
            try { h264.decoder.close(); } catch (e2) { }
            setNote('这条 WebSocket 通道的 HEVC 不行，改用 WebRTC（HEVC）', 7000);
            setTimeout(function () { if (state.mode === 'h264') restartH264(); }, 300);
            return;
          }
          const cw = Number(m.width) || 0;
          if (cw > 1920) {
            // 2026-11-17（平板实测踩到的死循环，重要）：这条降档请求**原来没带 client**，
            // 服务端"必须带 client 才能改档"的守卫直接拒绝（日志：拒绝改档 client=- 请求 1920x60），
            // 于是主编码器一直停在 2560、平板每次连上都解不动 → 无限"连接-失败-重启"循环。
            // 现在：走 _qBody()（补 client + 第二路 stream），并直接降到设备能力上限
            //（devCapEffectiveMax，平板是 1920x1200@90），fps 也跟着设备上限走。
            try {
              const _mx = (typeof __devCapEffectiveMax === 'function') ? __devCapEffectiveMax() : null;
              const _tw = (_mx && _mx.w) ? Math.min(1920, _mx.w) : 1920;
              const _tf = (_mx && _mx.f) ? Math.min(90, _mx.f) : 60;
              setNote('这台设备解不动 ' + cw + ' 宽，已自动降到 ' + _tw + '（' + _tf + 'fps）', 6000);
              try { h264.decoder.close(); } catch (e2) { }
              fetch('/h264-quality', {
                method: 'POST', headers: { 'content-type': 'application/json' },
                body: JSON.stringify(_qBody({ width: _tw, fps: _tf, auto: true }))
              }).catch(function () { }).then(function () {
                setTimeout(function () { if (state.mode === 'h264') restartH264(); }, 300);
              });
            } catch (e3) {
              setNote('这台设备解不动 ' + cw + ' 宽，已自动降到 1920', 6000);
              try { h264.decoder.close(); } catch (e2) { }
              fetch('/h264-quality', {
                method: 'POST', headers: { 'content-type': 'application/json' },
                body: JSON.stringify(_qBody({ width: 1920, fps: 60, auto: true }))
              }).catch(function () { }).then(function () {
                setTimeout(function () { if (state.mode === 'h264') restartH264(); }, 300);
              });
            }
            return;
          }
          setNote('高清解码器初始化失败，已切到低频画面', 6000);
          startMjpeg('解码器初始化失败');
        }
      }
      return;
    }
    const buf = new Uint8Array(ev.data);
    if (buf.length < 9) return;
    // 2026-11-17（延迟测量）：这一帧到达手机的时刻。rVFC 上屏时会减掉它算出"解码+合成"延迟。
    try {
      h264.arrAt = performance.now();
      // 2026-11-22（协议 v2）：到达间隔统计（给 /h264-client-health 的 arrGapMs/badSec）
      if (!h264.v2) h264.v2 = { last: 0, gapMax: 0, badSec: 0, decBuf: [], presBuf: [], upAt: Date.now() };
      var _v2 = h264.v2;
      if (_v2.last) {
        var _gap = h264.arrAt - _v2.last;
        if (_gap > _v2.gapMax) _v2.gapMax = _gap;
        if (_gap >= 120) _v2.badSec++;
      }
      _v2.last = h264.arrAt;
    } catch (e0) { }
    if (!h264.configured) return;
    // 2026-11-17（平板实测踩到的竞态）：解码器可能已被关（切档/回落/重建），但旧 socket 还在喂帧，
    // 结果是一串 "Cannot call 'decode' on a closed codec" —— 被误判成"HEVC 解不了"再回落一次。
    // 这里按解码器状态硬挡：不是 configured 就直接丢帧。
    try { if (!h264.decoder || h264.decoder.state !== 'configured') return; } catch (e) { return; }
    // 2026-11-17（时间戳展开）：服务端发的是"单调 µs 的低 32 位"。直接当有符号数用，会在回绕
    // （71 分钟）或编码器重启（计数归零）时突然变成很大的负数 / 倒退。播放端是按时间戳算帧时长的，
    // 倒退一下就会被判成"这帧早了/晚了" → 丢帧或缓冲抖动。这里展开成**永不倒退**的时间轴。
    const _tsRaw = new DataView(ev.data).getUint32(0);
    if (h264.tsUnwrapped == null) { h264.tsUnwrapped = _tsRaw; h264.tsLast = _tsRaw; }
    else {
      let _d = (_tsRaw - h264.tsLast) >>> 0;
      if (_d > 0x40000000) _d = 0;            // 倒退/重启：不前进，别让时间轴往回走
      h264.tsUnwrapped += _d;
      h264.tsLast = _tsRaw;
    }
    const ts = h264.tsUnwrapped;
    // 2026-11-17（花屏）：帧头 flags 的 bit0=关键帧，bit1=**服务端在这帧之前丢过帧**。
    // 服务端既然丢过帧，后面这些 delta 帧的参考帧就缺了（解出来是花屏），所以先别喂，
    // 等下一个关键帧再继续 —— 和服务端"gap 期间只发关键帧"是双保险。
    const _flags = buf[4];
    const key = (_flags & 1) === 1;
    if (_flags & 2) { h264.needKey = true; h264.gapN = (h264.gapN || 0) + 1; }
    // 2026-11-17（真 bug）：configure()/flush() 之后解码器要求第一帧必须是关键帧，
    // 否则抛 "A key frame is required after configure() or flush()"。实时流连上的瞬间多半是
    // delta 帧 —— 等关键帧之前全部丢掉（关键帧间隔 2 秒，服务端连上时会立刻按需给一个 IDR）。
    if (h264.needKey) {
      if (!key) return;
      h264.needKey = false;
    }
    const len = new DataView(ev.data).getUint32(5);
    if (len <= 0 || buf.length < 9 + len) return;
    try {
      h264.decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: ts, data: buf.subarray(9, 9 + len) }));
    } catch (e) {
      h264.errs = (h264.errs || 0) + 1;
      console.log('h264 decode fail', e && e.message);
      if (h264.errs >= 8) {
        // 2026-11-17：这一档真解不了 → 记住"再低一档"，下次直接请求低档（别一路崩到 MJPEG）
        try { paWsCapSet((h264.streamW | 0) || 2560); } catch (e0) { }
        // 立刻按新的宽度上限重新申请画质，让下一次 init 就是低一档（否则还会按旧宽度重来）
        try { if (typeof hqApplyMode === 'function') hqApplyMode(true, !!(HQMODE && HQMODE.autoKbps), null, null); } catch (e1) { }
        h264.errs = 0;
        try { h264.decoder.close(); } catch (e2) { }
        // 2026-11-17：WS 通道连续解码失败 → 只关掉 **WS 这条路**，不要全局关 HEVC
        // （全局关掉会让设备改报 h264 → 被分到第二路 → 主编码器反复重建 → 用户看到"反复重连"）。
        if (window.__paWsHevc === 1) {
          window.__paWsHevc = 0; window.__paWsHevcTriedH264 = 1;
          try { window.__paWsHevcFailed = 1; } catch (e2) { }
          try { wsFailReport('decode-fail:' + String((e && e.message) || '') + ' errs=' + (h264.errs | 0)); } catch (e2) { }
          try { wsDetachForFallback(); } catch (e2) { }
          setNote('WebSocket 通道的 HEVC 解码失败，改用 WebRTC（HEVC）', 6000);
        }
        restartH264();
      }
    }
  };
  sock.onclose = function (ev) {
    // 2026-11-23（现场定位：远端客户"一直连接中 / HD 连接关闭"）：把关闭码/原因报回服务端日志。
    // 1006 = 握手被拒（403/401/503）或网络断；1000/1001 = 正常关闭；服务端踢人会带自己的码。
    // 限频 60 秒一条，避免重连风暴刷屏。
    try {
      var _n0 = Date.now();
      if (!window.__paWsCloseRepAt || _n0 - window.__paWsCloseRepAt > 60000) {
        window.__paWsCloseRepAt = _n0;
        wsFailReport('close code=' + ((ev && ev.code) | 0) + ' reason=' + String((ev && ev.reason) || '').slice(0, 60)
          + ' codec=' + String(h264.codec || '') + ' stream=' + (h264.stream | 0)
          + ' wss=' + (location.protocol === 'https:' ? 1 : 0));
      }
    } catch (e1) { }
    setNote('HD 连接关闭', 5000);
    if (state.mode !== 'h264' || stopped) return;
    // 2026-11-23【客户反馈"点一下卡几分钟/直接黑屏"的真因】：编码器起不来时，WS 建了又断，
    // 原来**固定 1.5 秒**重连 → 每秒打一轮 /h264-status + /h264-stream-pick + 重建解码器 +
    // 服务端反复尝试起编码器 → 手机主线程被拖死（点击要等几分钟）。
    // 改成指数退避：1.5s → 3s → 6s → 12s → 30s 封顶；真正收到 init 后复位（见 onmessage 里成功分支）。
    try { h264.rcTries = (h264.rcTries || 0) + 1; } catch (e0) { }
    var _rcDelay = Math.min(30000, Math.round(1500 * Math.pow(2, Math.min(4, Math.max(0, (h264.rcTries || 1) - 1)))));
    setTimeout(function () { if (state.mode === 'h264') restartH264(); }, _rcDelay);
  };
  h264.failTimer = setTimeout(function () {
    if (state.mode === 'h264' && !h264.configured) {
      // 2026-11-17：WS 通道 5 秒没 init → 只关掉 WS 这条路并切回 WebRTC（HEVC 仍可用），
      // 不要 markHevcFallback（那会全局关 HEVC → 改报 h264 → 第二路重建 → 反复重连）。
      if (window.__paWsHevc === 1) {
        // 2026-11-27【F18-B】先问一句服务端是不是正在切 codec。
        // 现场（手机流量/中继东京，长时间黑屏）：页面 3.5 秒没 init 就转 RTC，而服务端切换 codec
        // 最慢要 ~7 秒（等旧进程退出 6.25 秒 + 新编码器起来）→ 必然超时；转 RTC 又触发一次切换 → 死循环。
        // 现在：切换中就先再等 6 秒重连 WS，别跳 RTC。
        var _fbOnce = function (whyWhy) {
          window.__paWsHevc = 0; window.__paWsHevcTriedH264 = 1;
          try { window.__paWsHevcFailed = 1; } catch (e2) { }
          try { wsFailReport(String(whyWhy || 'no-init') + ' codec=' + String(h264.codec || '') + ' wsState=' + (h264.ws ? h264.ws.readyState : '-')); } catch (e2) { }
          try { wsDetachForFallback(); } catch (e2) { }
          setNote('WebSocket 通道没起来，改用 WebRTC（H.264）', 6000);
          restartH264();
        };
        try {
          fetch('/h264-status?k=' + encodeURIComponent(KEY), { cache: 'no-store' })
            .then(function (r) { return r.json(); })
            .then(function (st) {
              var ci = (st && st.codecInfo) || {};
              var switching = !!(ci.switching || (ci.want && ci.codec && ci.want !== ci.codec));
              if (switching && window.__paWsSwitchWait !== 1) {
                window.__paWsSwitchWait = 1;
                setNote('电脑端正在切换编码（最多几秒），稍等…', 5000);
                h264.failTimer = setTimeout(function () {
                  if (state.mode === 'h264' && !h264.configured) restartH264();
                }, 6000);
                return;
              }
              window.__paWsSwitchWait = 0;
              _fbOnce('no-init');
            })
            .catch(function () { _fbOnce('no-init'); });
        } catch (e3) { _fbOnce('no-init'); }
        return;
      }
      // 2026-11-17：服务端正在重启（/health 也连不上）时，这**不说明**高清通道有问题，
      // 不能计入「高清多次连不上」，否则一次部署就把所有设备打进低频画面。
      if (window.__paSrvDown === 1) { setTimeout(function () { if (state.mode === 'h264') restartH264(); }, 1500); return; }
      h264.bootTries = (h264.bootTries || 0) + 1;
      if (h264.bootTries <= 3) { restartH264(); return; }   // 先重试高清，别直接掉低频
      setNote('高清模式多次连不上，已切到低频画面', 6000);
      startMjpeg();
    }
  // 2026-11-23【低延迟】：原来 5 秒才判"没有 init"。高 RTT 链路（实测客户 rtt=3.8s）下
  // 5 秒只够一个往返，误判/干等都会让"点清晰像没反应"。缩到 3.5 秒：更早放弃并重试，
  // 但留足一个半 RTT 的余量，不误杀慢链路。
  }, 3500);  };

  connectWs();
}function restartH264() { if (h264Supported()) startH264(); else startMjpeg(); }
// 2026-11-17：WS+HEVC 通道**失败原因**上报。平板不能开 devtools，没有这条的话，
// 下次只能看到"回落了 H.264"却完全不知道为什么（服务端会打一行 [ws-fail]）。
// 2026-11-17（平板实测）：回落/重建前把旧 socket 摘干净 —— 否则它继续喂帧，
// 会在已关闭的解码器上 decode 报错，被误判成 HEVC 解不了再回落一次。
function wsDetachForFallback() {
  try { h264.configured = false; } catch (e) { }
  try { if (h264.ws) { h264.ws.onmessage = null; h264.ws.onclose = null; h264.ws.onerror = null; h264.ws.close(); } } catch (e) { }
  try { h264.ws = null; } catch (e) { }
  try { if (h264.failTimer) { clearTimeout(h264.failTimer); h264.failTimer = null; } } catch (e) { }
}
function wsFailReport(why) {
  try {
    fetch('/wc264-diag?k=' + encodeURIComponent(KEY), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        wsFail: String(why || 'unknown').slice(0, 200),
        codec: String(h264.codec || ''),
        hevcCap: (typeof __hevcCap !== 'undefined') ? __hevcCap : null,
        devCap: (typeof __devCapDev === 'function') ? __devCapDev() : null,
        ua: navigator.userAgent
      }), cache: 'no-store'
    }).catch(function () { });
  } catch (e) { }
}
// 2026-11-17（真机调优）：渲染路径偏好。服务端 /h264-quality 的 ui.track 下发后存进 localStorage，
// 跨加载生效（手机 App 里的 URL 带不了参数，只能这样把开关传进去）。0 = canvas 自绘，1 = track→video。
try { if (localStorage.getItem('paTrack') === '0') { window.__paNoTrack = 1; } } catch (e) { }
// 每 5 秒对一下服务端的渲染路径开关：变了就重建视频通道（真机 A/B 用，平时不动）。
try {
  if (!window.__paUiTimer) window.__paUiTimer = setInterval(function () {
    try {
      if (state.mode !== 'h264' || !h264.ws) return;
      fetch('/h264-quality?k=' + encodeURIComponent(KEY), { cache: 'no-store' })
        .then(function (r) { return r.json(); })
        .then(function (j) {
          if (!j || !j.ui) return;
          var want = Number(j.ui.track) ? 1 : 0;
          var cur = window.__paNoTrack ? 0 : 1;
          if (want === cur) return;
          window.__paNoTrack = want ? 0 : 1;
          try { localStorage.setItem('paTrack', String(want)); } catch (e1) { }
          try { console.log('ui: 渲染路径 -> ' + (want ? 'track' : 'canvas')); } catch (e1) { }
          setTimeout(function () { try { if (state.mode === 'h264') restartH264(); } catch (e2) { } }, 60);
        }).catch(function () { });
    } catch (e) { }
  }, 5000);
} catch (e) { }
// 2026-11-17（WS+HEVC 诊断）：WebSocket 通道的周期自报。字段与 [wc264-diag] 对齐，
// 服务端只多一个 ws=1 和 codec=；mbps 用 wsBytes 的增量算（这是**实际收到**的码率）。
// 2026-11-22（协议 v2）：每 5 秒上报延迟分段与健康（ABR/排障与原生播放器共用同一口径）
function paHealthV2() {
  try {
    if (state.mode !== 'h264' || !h264.ws || !h264.v2) return;
    var v = h264.v2;
    function _p50(a) {
      if (!a || !a.length) return 0;
      var s = a.slice().sort(function (x, y) { return x - y; });
      return Math.round(s[Math.floor(s.length / 2)] * 10) / 10;
    }
    var _client = '';
    try { _client = (typeof paClientId === 'function') ? paClientId() : ''; } catch (e) { }
    var body = JSON.stringify({
      client: _client,
      mode: 'web',
      stream: 1,
      upSec: Math.round((Date.now() - v.upAt) / 1000),
      arrGapMs: Math.round(v.gapMax || 0),
      badSec: v.badSec || 0,
      presentFps: Math.round((h264.useTrack ? h264.dispFps : h264.fps) || 0),
      dropFps: 0,
      decMs: _p50(v.decBuf),
      presentMs: _p50(v.presBuf),
      decFps: Math.round(h264.fps || 0),
      dispFps: Math.round((h264.useTrack ? h264.dispFps : h264.fps) || 0)
    });
    v.gapMax = 0;
    v.badSec = 0;
    fetch('/h264-client-health?k=' + encodeURIComponent(KEY), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: body, cache: 'no-store'
    }).catch(function () { });
  } catch (e) { }
}
try { setInterval(paHealthV2, 5000); } catch (e) { }
function ws264Diag() {
  try {
    if (state.mode !== 'h264' || !h264.ws) return;
    const now = Date.now();
    const bytes = h264.wsBytes || 0;
    // 第一次只建基线（不拿"页面加载以来的总量"当瞬时码率，否则会报出几百 Mbps 的假峰值）
    if (!h264.diagAt) { h264.diagAt = now; h264.diagBytes = bytes; return; }
    const dt = Math.max(1000, now - h264.diagAt);
    const mbps = (bytes - (h264.diagBytes || 0)) * 8 / dt / 1000;   // bits/ms/1000 = Mbit/s
    h264.diagAt = now; h264.diagBytes = bytes;
    const cv = h264.canvas;
    const cw = (cv && cv.width) ? cv.width : (vid.videoWidth || 0);
    const ch = (cv && cv.height) ? cv.height : (vid.videoHeight || 0);
    const body = JSON.stringify({
      on: 1, ws: 1, hw: 'ws-webcodecs',
      client: (function () { try { return (typeof paClientId === 'function') ? paClientId() : ''; } catch (e) { return ''; } })(),
      stats: { ws: 1, dec: h264.frames | 0, drop: h264.errs | 0, cfg: h264.decoderCfg | 0 },
  // 2026-11-17（数值显示排查）：把页面**实际显示**的文本、版本、模式、WS 状态一起报上来
  hudTxt: (function () { try { return String((document.getElementById('hud') || {}).textContent || '').slice(0, 80); } catch (e) { return 'err'; } })(),
  statTxt: (function () { try { return String((document.getElementById('stat') || {}).textContent || '').slice(0, 60); } catch (e) { return 'err'; } })(),
  pv: PA_PAGE_VER, mode: state.mode, wsSt: h264.ws ? h264.ws.readyState : -1, cfg: h264.decoderCfg | 0, decN: h264.frames | 0,
  // 2026-11-17（真机调优）：**真正画到屏上的帧率**（rVFC）+ 用的是哪条渲染路径 + gap 触发次数。
  // 只有把"解码 fps"和"呈现 fps"分开看，才知道丢帧发生在解码还是呈现（实测平板：
  // 解码 87 / 呈现 72.8 → 瓶颈在呈现，与分辨率无关）。手机上没法开控制台，全靠这个数。
  // canvas 路径没有 rVFC 可测，但"每次 drawImage 就是一次上屏"，所以呈现率直接等于解码率
  dispFps: Math.round((Number(h264.useTrack ? h264.dispFps : h264.fps) || 0) * 10) / 10,
  useTrack: h264.useTrack ? 1 : 0,
  gapN: h264.gapN | 0,
  // 2026-11-17（延迟测量）：lat = 帧到达→上屏（解码+合成）；rtt = 输入通道 ping/pong 往返。
  // 端到端 ≈ rtt/2(输入上行) + 服务端 touchMs(触摸→编出帧) + 帧传输 + lat + 一个刷新周期。
  lat: (function () {
    try {
      const a = (h264.latBuf || []).slice().sort(function (x, y) { return x - y; });
      if (!a.length) return null;
      return { n: a.length, p50: a[Math.floor(a.length * 0.5)], p90: a[Math.floor(a.length * 0.9)] };
    } catch (e) { return null; }
  })(),
  rtt: (function () {
    try {
      const a = (window.__inRtt || []).slice().sort(function (x, y) { return x - y; });
      if (!a.length) return null;
      return { n: a.length, p50: a[Math.floor(a.length * 0.5)], p90: a[Math.floor(a.length * 0.9)] };
    } catch (e) { return null; }
  })(),
  // 2026-11-17（音质排障）：手机端音频缓冲水位/欠载/微调次数（手机上没法看控制台，靠这个观察）
  pcm: (function () {
    try {
      const P = window.__pcm || {};
      // Worklet 模式下统计在音频线程里，通过 port 回传（P.stat）；ScriptProcessor 模式读 PCM_RING。
      if (P.worklet) {
        // worklet 模式：stat 由音频线程每秒回传；还没回传（上下文挂起）时也给 w:1，别误报成 ScriptProcessor
        const s = P.stat || {};
        // sr = 播放端 AudioContext 实际采样率（不是 48000 就说明走了重采样分支，排查"变调"看这个）
        const sr = P.ctx ? (P.ctx.sampleRate | 0) : 0;
        return { w: 1, st: P.ctx ? String(P.ctx.state) : '?', sr: sr, rt: sr ? Number((sr / 48000).toFixed(4)) : 1, ms: s.ms | 0, ur: s.ur | 0, sk: s.sk | 0, dp: s.dp | 0, hd: s.hd | 0, tg: s.tg | 0, ch: P.chunks | 0 };
      }
      const R = PCM_RING;
      return { w: 0, ms: Math.round(R.avail / 96), ur: R.underruns | 0, sk: R.trimSkip | 0, dp: R.trimDup | 0, hd: R.hardDrops | 0, ch: (P.chunks | 0),
        sec: (window.isSecureContext ? 1 : 0), aw: (window.AudioContext && AudioContext.prototype && 'audioWorklet' in AudioContext.prototype) ? 1 : 0,
        werr: window.__pcmWorkletErr || '' };
    } catch (e) { return null; }
  })(),
      cw: cw, ch: ch,
      sw: (h264.streamW | 0), sh: (h264.streamH | 0),
      tdb: (function () { try { var d = window.__tapDbg || {}; return (d.down | 0) + '/' + (d.up | 0) + '/' + (d.drop | 0); } catch (e) { return '-'; } })(),
      vw: vid.videoWidth || 0, vh: vid.videoHeight || 0,
      fps: Math.round((h264.fps || 0) * 10) / 10,
      mbps: Math.round(mbps * 10) / 10,
      codec: String(h264.codec || ''),
      hevc: (typeof __hevcCap !== 'undefined') ? __hevcCap : null,
      devCap: (typeof __devCapDev === 'function') ? __devCapDev() : null,
      err: String(h264.lastErr || '').slice(-120),
      lt: (function () {
        try {
          var s = window.__paLongTask;
          if (!s) return null;
          var o = { n: s.n | 0, max: Math.round(s.max || 0), list: (s.list || []).slice(0, 5) };
          window.__paLongTask = { n: 0, max: 0, list: [] };
          return o;
        } catch (e) { return null; }
      })(),
      mmj: (function () {
        try {
          var j = window.__paMmJit || {};
          var a = (j.arr || []).slice().sort(function (x, y) { return x - y; });
          var o = { n: j.n | 0, max: Math.round(j.max || 0), p90: a.length ? a[Math.floor(a.length * 0.9)] : 0, o80: j.over80 | 0,
            drop: (window.__paMmStat && __paMmStat.dropped) | 0, sent: (window.__paMmStat && __paMmStat.sent) | 0,
            raw: (window.__paRawPtr ? 1 : 0) };
          window.__paMmJit = { last: j.last || 0, n: 0, max: 0, arr: [], over80: 0 };
          return o;
        } catch (e) { return null; }
      })(),
      // 2026-11-22 深夜：滚轮诊断（收到几次 / 发出几次 / 最后一次 deltaY+deltaMode / 因控制关而丢弃的次数）
      wh: (function () {
        try {
          var w = window.__paWheelStat || {};
          var o = { ev: w.ev | 0, sent: w.sent | 0, dy: w.dy | 0, dm: w.dm | 0, noc: w.noc | 0, ctl: (state.control ? 1 : 0) };
          window.__paWheelStat = { ev: 0, sent: 0, dy: 0, dm: 0, noc: 0, ctl: 0, t: 0 };
          return o;
        } catch (e) { return null; }
      })(),
      ua: navigator.userAgent
    });
    fetch('/wc264-diag?k=' + encodeURIComponent(KEY), { method: 'POST', headers: { 'content-type': 'application/json' }, body: body, cache: 'no-store' })
      .catch(function () { });
  } catch (e) { }
}
function startMjpeg(why) {
  if (window.__paNativeSusp) return;                  // 2026-11-23：交接给原生期间不拉低频画面（见 __paSuspendForNative）
  stopRtc264('switch-to-mjpeg');                       // 降级到低频画面时不要留着 WebRTC264 会话
  try { setNote('已切到低频画面(诊断)', 6000); } catch (e) { }
  try { setNote('已切到低频画面', 4000); } catch (e) { }
  // MJPEG 流已退役（2026-11-04）：浏览器不支持 WebCodecs 或高清失败时，
  // 改用低频画面轮询（/frame.jpg），保留"能看见、能点"的基本能力。
  stopH264();
  state.mode = 'mjpeg';
  btnCrisp.classList.add('on');
  btnSmooth.classList.remove('on');
  applyRect();
  vid.classList.remove('show');
  img.classList.add('show');
  state.lowBw = true;                 // 只有"浏览器不支持高清"的兜底会走到这里，不再是用户按钮
  startLowBw();
  // 2026-11-21（HUD 修正）：这句以前一律写"当前浏览器不支持高清"，把地址/服务端/编码问题
  // 全推给浏览器（http 入口就是这么被误判的）。现在按真实原因写，并存进 __paLowWhy，
  // 让每秒的 hud 行一直显示（img 加载后 #stat 会被帧率文案覆盖）。
  var _lw = String(why || '');
  if (!_lw) {
    try {
      // 2026-11-21（HUD 修正·第二版）：这里只写"**这次为什么没起来**"，不写能力事实。
      // "http 没有 WebCodecs"是能力/地址问题（该由设置面板说），不是这次掉兜底的原因 ——
      // http 明明可以走 RTC H.264，这次没起来多半是编码器切换竞速，写"http 不支持"又会误导。
      if (window.__paSrvDown === 1) _lw = '服务端重启中';
      else if (window.__paHevcSrvWhy === 'others') _lw = '电脑端没切成 H.264（还有别的设备在看）';
      else if (window.__paHevcSrvWhy) _lw = '电脑端没切成可用编码';
      else _lw = '高清连接没起来（正在重试，也可刷新）';
    } catch (e) { _lw = '高清连接没起来'; }
  }
  try { window.__paLowWhy = _lw; } catch (e) { }
  setStat('低频画面 · ' + _lw);
  // 2026-11-23：掉兜底时必须告诉客户"去哪看原因"，否则只能来问我们。
  try { setNote('低频画面：' + _lw + '。具体原因可在「设置 → 画质与流量 → 定位问题」查看。', 12000); } catch (e) { }
}
// 2026-11-17（真机实测踩到）：**服务端重启 6 秒就能把设备打进"低频画面 5fps"，而且回不来。**
// 原因：落到兜底要靠 pollStats 里的"服务端恢复（wasDown）"才会切回高清，可是 6 秒的重启里
// /health 往往只失败一次甚至一次都不失败；那一次自愈如果刚好赶上服务端还没起全，再失败一次
// 就再也没有第二次机会了 —— 于是永久停在 5fps，直到用户手动刷新（用户看到的"突然变糊、很卡"）。
// 现在改成主动重试：只要还停在兜底模式、且这台设备本来就有 WebCodecs，就每 20 秒试一次回高清，
// 最多 6 次；回到高清后计数清零（下次再掉还有 6 次机会）。
let _fbRetryAt = 0, _fbRetryN = 0;
// 2026-11-23【审计修复·判死无恢复】：原来「_fbRetryN」到 6 就**永久放弃**重试回高清，
// 唯一的恢复路径是用户手动点「清晰」——但服务端明明可能早就恢复了（重启/编码器自己好了）。
// 现在加一条有界恢复：放弃后**每 5 分钟**清零一次，重新给一轮 6 次机会。
// 规则来源：项目 AGENTS 的 10287a02「任何缓存 false/失败状态都必须有恢复路径」，我这两天违反了两次。
let _fbResetAt = 0;
setInterval(function () {
  try {
    if (state.mode !== 'mjpeg') { if (_fbRetryN) _fbRetryN = 0; return; }
    if (!(window.VideoDecoder && window.EncodedVideoChunk)) return;   // 这台设备根本没有 WebCodecs，重试没意义
    if (window.__paSrvDown === 1) return;                             // 服务端还没回来，别浪费次数
    const now = Date.now();
    if (now - _fbRetryAt < 20000) return;
    // 2026-11-23【恢复路径】：放弃（≥6 次）之后每 5 分钟重来一轮，别永久停在低频画面。
    if (_fbRetryN >= 6) {
      if (now - _fbResetAt < 300000) return;
      _fbResetAt = now;
      _fbRetryN = 0;
      try { console.log('低频画面：本轮重试用尽 → 5 分钟后重新开一轮'); } catch (eFR) { }
    }
    _fbRetryAt = now; _fbRetryN++;
    try { window.__paWsHevcFailed = 0; window.__paWsHevcTriedH264 = 0; h264.bootTries = 0; h264.errs = 0; } catch (e) { }
    try { console.log('低频画面重试回高清（第 ' + _fbRetryN + ' 次）'); } catch (e) { }
    try { setNote('正在重试高清画面（第 ' + _fbRetryN + ' 次）…', 3000); } catch (e) { }
    try { btnCrisp.click(); } catch (e) { try { startH264(); } catch (e2) { } }
  } catch (e) { }
}, 5000);
// ---- 流畅模式（WebRTC）-----------------------------------------------------
function stopRtc() {
  clearTimeout(videoWatch);
  // 关旧连接前先摘掉回调：否则旧 socket 的 onclose 会在新连接建好之后才触发，
  // 把刚建好的连接又重启一次，形成「每 1.5 秒重连一次」的循环。
  if (ws) {
    try { ws.onclose = null; ws.onerror = null; ws.onmessage = null; ws.close(); } catch (e) {}
    ws = null;
  }
  if (pc) { try { pc.onconnectionstatechange = null; pc.close(); } catch (e) {} pc = null; }
  vid.srcObject = null;
}

// 按测到的 RTT 决定流畅模式的码率：局域网吃满 3Mbps/15fps，走中继时压到 0.9Mbps/10fps，
// 否则 3Mbps 的流在中继上只会一直丢包、卡成 PPT。
let rtcQAt = 0;
let lastQ = { kbps: 3000, fps: 15 };
function rtcTargets() {
  if (rttMs >= 250) return { kbps: 900, fps: 10 };
  if (rttMs >= 150) return { kbps: 1500, fps: 12 };
  return { kbps: 3000, fps: 15 };
}
// 码率/帧率只能在"建 track 之前"可靠生效：@roamhq/wrtc 的 sender.setParameters 只在
// 第一次调用时成功，之后再改会静默失败。所以真正改档 = 先把参数发给服务端，再重连一次
// （只在线路等级变化时发生，45 秒内最多一次）。
let qAppliedKey = '';
async function pushRtcQuality() {
  const tgt = rtcTargets();
  qAppliedKey = tgt.kbps + '/' + tgt.fps;
  lastQ = tgt;
  rtcQAt = Date.now();
  try { await fetch('/rtc-quality?kbps=' + tgt.kbps + '&fps=' + tgt.fps, { method: 'POST' }); } catch (e) {}
  return tgt;
}


// ---- 流畅模式：按真实丢包自适应（比只按 RTT 更贴近实际）--------------------
let rtcLastLost = 0, rtcLastRecv = 0;
async function rtcLossAdapt() {
  if (!pc || state.mode !== 'raw') return;
  try {
    const st = await pc.getStats();
    let lost = 0, recv = 0, fpsNow = 0;
    st.forEach((r) => {
      if (r.type === 'inbound-rtp' && r.kind === 'video') {
        lost = r.packetsLost || 0;
        fpsNow = r.framesPerSecond || 0;
        recv = r.packetsReceived || 0;
      }
    });
    const dLost = lost - rtcLastLost, dRecv = recv - rtcLastRecv;
    rtcLastLost = lost; rtcLastRecv = recv;
    if (dRecv + dLost < 40) return;
    const rate = dLost / (dRecv + dLost);
    // 帧率长期过低（编码/解码积压）：主动重连一次，别让画面越拖越慢
    if (fpsNow < 5 && dRecv > 10) {
      h264.__lowFps = (h264.__lowFps || 0) + 1;
      if (h264.__lowFps >= 3) { h264.__lowFps = 0; if (rtcRetry < 3) { rtcRetry++; restartRtc(); } }
    } else h264.__lowFps = 0;
    if (rate > 0.05 && Date.now() - rtcQAt > 25000) {
      const next = { kbps: Math.max(600, Math.round(lastQ.kbps * 0.6)), fps: Math.max(10, Math.round(lastQ.fps * 0.8)) };
      try { await fetch('/rtc-quality?kbps=' + next.kbps + '&fps=' + next.fps, { method: 'POST' }); } catch (e) { }
      lastQ = next; rtcQAt = Date.now(); rtcRetry = 0;
      setNote('网络丢包 ' + (rate * 100).toFixed(0) + '%，已降到 ' + next.kbps + 'kbps / ' + next.fps + 'fps', 3500);
      restartRtc();
    }
  } catch (e) { }
}
async function restartRtc() {
  stopRtc();
  if (state.mode === 'raw') {
    try { await fetch('/rtc-on', { method: 'POST' }); } catch (e) {}
    await pushRtcQuality();   // 必须在建连之前：服务端建 track 时就用这个码率，之后再改不一定生效
    for (let i = 0; i < 10; i++) {
      let age = 99;
      try {
        const txt = await (await fetch('/health?s=' + SID, { cache: 'no-store' })).text();
        const m = /age=([0-9.]+)/.exec(txt);
        if (m) age = Number(m[1]);
      } catch (e) {}
      if (age < 3) break;
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  img.classList.remove('show');
  hideVideoPlaceholder();
  setTimeout(function () { showVideoWhenReady('rtc-a'); }, 200);
  setStat('WebRTC 连接中…');
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(proto + '//' + location.host + '/rtc?k=' + encodeURIComponent(KEY));
  // 改动：不再用外部 STUN 服务器。手机和电脑都在同一个 tailnet 里，直接靠 host 候选（tailnet IP）就能连，
      // 不需要 STUN 打洞；去掉它以后这个产品在运行时不会向任何外部地址发请求，与「不连外网」的承诺一致。
      pc = new RTCPeerConnection({ iceServers: [] });
  window.__pc = pc; window.__vid = vid;
  // 服务端一轨一轨地加，必须合并进同一个 MediaStream，否则后到的轨会覆盖 srcObject
  const remote = new MediaStream();
  vid.srcObject = remote;
  gotVideo = false;
  pc.ontrack = (e) => {
    remote.addTrack(e.track);
    if (e.track.kind === 'video') {
      gotVideo = true;
      // 压低浏览器侧抖动缓冲：跨网时默认缓冲往往 100–200ms，这里尽量压到 50–80ms
      try {
        if (e.receiver) {
          if ('jitterBufferTarget' in e.receiver) e.receiver.jitterBufferTarget = 60;
          if ('playoutDelayHint' in e.receiver) e.receiver.playoutDelayHint = 0.06;
        }
      } catch (err) { }
    }
    vid.play().catch(() => {});
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') { if (rtcRetry < 3) { rtcRetry++; setTimeout(function () { if (state.mode === 'raw') restartRtc(); }, 1500); } }
    setStat('WebRTC ' + pc.connectionState);
    if (pc.connectionState === 'connected') {
      // 连上就等于服务端已经加上视频轨了（rtc.mjs 现在总是加 video 轨），
      // 这里只处理"连上了但一直没画面"的异常情况。
      rtcRetry = 0;   // 连上就清零：否则服务端重启后的一串重试会把额度用光，之后就再也不重连了
      clearTimeout(videoWatch);
      videoWatch = setTimeout(() => {
        if (vid.videoWidth > 0) { rtcRetry = 0; return; }
        // 收到视频轨只是还没出画面时不要重连（切换来源后头一两秒就是这种状态）
        if (!gotVideo && !document.hidden && state.mode === 'raw' && rtcRetry < 2) { rtcRetry++; restartRtc(); }
      }, 5000);
    }
  };

  ws.onopen = async () => {
    pc.addTransceiver('video', { direction: 'recvonly' });
    pc.addTransceiver('audio', { direction: 'recvonly' });
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    ws.send(JSON.stringify({ type: 'offer', sdp: offer.sdp }));
  };
  ws.onmessage = async (ev) => {
    const m = JSON.parse(ev.data);
    if (m.type === 'answer') await pc.setRemoteDescription({ type: 'answer', sdp: m.sdp });
    else if (m.type === 'ice') { try { await pc.addIceCandidate(m.candidate); } catch (e) {} }
  };
  ws.onclose = () => {
    setStat('WebRTC 已断开');
    if (stopped || document.hidden || state.mode !== 'raw') return;   // 后台不重连，回前台再恢复
    rtcRetry++;
    // 改动（关键）：连续 3 次连不上就自动退回清晰模式，不要让客户对着黑屏无限等待。
    // 原来只会在 raw 模式里一直重试；RTC 因为任何原因连不上（编码器、ICE、浏览器差异），
    // 客户看到的现象都是「打不开了」，而他并不知道可以点「清晰」。
    if (rtcRetry >= 3) {
      rtcRetry = 0;
      setNote('WebRTC 连不上，已自动切回清晰模式', 6000);
      stopRtc();
      state.mode = 'mjpeg';
      try { btnCrisp.classList.add('on'); btnSmooth.classList.remove('on'); } catch (e) {}
      try { postMode({ mode: 'mjpeg', width: streamW }); } catch (e) {}
      startMjpeg();
      return;
    }
    // 一直重试，但封顶 8 秒一次：以前超过 6 次就放弃，服务端重启十几秒后画面就再也不回来了
    if (rtcRetry === 7) setNote('WebRTC 断线，正在重连…', 4000);
    const delay = Math.min(1200 * Math.min(rtcRetry, 7), 8000);
    setTimeout(() => { if (!stopped && state.mode === 'raw') restartRtc(); }, delay);
  };
  ws.onerror = () => setStat('WebRTC 出错');
}


let audioCtx = null, audioNode = null, audioWs = null;
// 2026-11-21（用户实测"音量键调不动"）：PCM 播放是 worklet → destination 直连，中间没有增益节点，
// 而 paVolumeStep 只改 <video>.volume → 对 PCM 这条路完全没作用（还返回了数值，壳以为调成功、也不回落系统音量）。
// 现在加一个 GainNode 当作"本机播放音量"的唯一控制点。
let pcmGain = null;
// 2026-11-21（换网恢复时声音「非常奇怪」）：
//  · pcmWsGen —— 每开一条新音频 WS 就 +1，旧 socket 的 onmessage 立刻失效（否则新旧两路会往同一个
//    worklet 里灌，听感是变调/回声）；
//  · pcmSkipUntil —— 断流恢复时浏览器会把卡住期间的 PCM 一次性补发（TCP 积压，最多几百毫秒），
//    那是陈旧声音，直接播就是「怪声」；到达间隔 >300ms 就丢弃落后的那一段。
let pcmWsGen = 0, pcmLastMsgAt = 0, pcmSkipUntil = 0;
let pcmSkipMsLeft = 0;   // 2026-11-21：断流恢复时要丢弃的陈旧音频累计时长（ms）
// 环形缓冲（交错立体声 Float32）
// 2026-11-17（音质修复）：目标水位 110ms、软上限 260ms、硬上限 400ms；cap 仍 3 秒。
const PCM_RING = {
  cap: 48000 * 2 * 3, data: new Float32Array(48000 * 2 * 3), avail: 0, rd: 0, wr: 0, playing: false,
  target: 48000 * 2 * 0.14,
  soft: 48000 * 2 * 0.26,
  hard: 48000 * 2 * 0.40,
  trimSkip: 0, trimDup: 0, underruns: 0, hardDrops: 0,
  // 2026-11-17（爆音）：欠载/回收都不要再"硬切波形"，记着上一个输出采样做淡入淡出
  lastL: 0, lastR: 0, xfade: 0
};

function pcmReset() {
  PCM_RING.avail = 0; PCM_RING.rd = 0; PCM_RING.wr = 0; PCM_RING.playing = false;
}

function pcmPush(f32) {
  // 2026-11-17（关键）：音频上下文没在跑（还没拿到用户手势 / 被系统挂起）时，写进去也播不出来，
  // 只会把环形缓冲顶到 400ms 硬上限、然后恢复时**永久晚 400ms**（这就是"音画不同步"的直接来源）。
  try { if (!audioCtx || audioCtx.state !== 'running') { PCM_RING.suspended = 1; return; } } catch (e) { }
  PCM_RING.suspended = 0;
  const R = PCM_RING, cap = R.cap;
  // 写入前保证不覆盖未读数据；真要覆盖也按**帧对齐**丢最旧的（丢奇数会左右声道错位 → 相位反转=电声）
  if (R.avail + f32.length > cap) {
    const drop = (R.avail + f32.length - cap + 1) & ~1;
    R.rd = (R.rd + drop) % cap;
    R.avail = Math.max(0, R.avail - drop);
  }
  for (let i = 0; i < f32.length; i++) { R.data[R.wr] = f32[i]; R.wr = (R.wr + 1) % cap; }
  R.avail = Math.min(cap, R.avail + f32.length);
  // 硬上限（罕见）：一次积压太多才整段丢，按帧对齐
  if (R.avail > R.hard) {
    const drop = (R.avail - R.hard + 1) & ~1;
    R.rd = (R.rd + drop) % cap; R.avail -= drop;
    R.hardDrops++;
    R.xfade = 64;   // 硬丢一大段 → 交叉淡化，别硬切
  }
  if (R.avail >= R.target) R.playing = true;
}

function stopPcmAudio() {
  if (audioWs) { try { audioWs.close(); } catch (e) {} audioWs = null; }
  // 2026-11-21（用户实测「切换声音的那一刻还是会有一点点问题」）：**worklet 路径不要再销毁 AudioContext**。
  // 每次重建都要在主线程重新编译 worklet（addModule）+ 重开音频设备；页面正在解 90fps 视频，
  // 这一下就是一次掉帧 + 一记咔哒。这里只把播放挂起（suspend≈几毫秒恢复），下次 start 直接复用。
  if (window.__pcmWorkletReady === 1 && audioCtx && audioNode) {
    try { audioNode.port.postMessage({ reset: true }); } catch (e) { }
    try { if (audioCtx.state === 'running') audioCtx.suspend(); } catch (e) { }
    pcmReset();
    return;
  }
  if (audioNode) { try { audioNode.disconnect(); } catch (e) {} audioNode = null; }
  if (pcmGain) { try { pcmGain.disconnect(); } catch (e) {} pcmGain = null; }
  if (audioCtx) { try { audioCtx.close(); } catch (e) {} audioCtx = null; }
  pcmReset();
}

async function startPcmAudio() {
  if (window.__paNativeSusp) return;                  // 2026-11-23：交接给原生期间不开音频通道（见 __paSuspendForNative）
  // 2026-11-21（实测纠正）：视频重连会再次调到这里。如果音频 socket 还好着、worklet 也在跑，
  // **什么都不做** —— 原来会关掉再建，导致 AudioContext 反复 suspend/resume、缓冲被清空，
  // 听感就是"恢复后几秒严重变调"。音频断了由 /ws-audio 自己的 onclose 去重连。
  try { if (audioWs && audioWs.readyState === 1 && window.__pcmWorkletReady === 1) return; } catch (e) { }
  // 2026-11-21：复用已有的 AudioContext + worklet（见 stopPcmAudio 的说明）；只有第一次才创建。
  const reuse = !!(window.__pcmWorkletReady === 1 && audioCtx && audioNode);
  if (!reuse) stopPcmAudio();
  // 2026-11-21（用户实测「换网恢复那段声音非常奇怪」的根因）：视频重连会再次走到这里，
  // 上一版复用时**没关旧的 audioWs** —— 旧 socket 恢复后 onmessage 仍在往同一个 worklet 灌陈旧积压，
  // 和新 socket 交错 → 变调/回声。所以先摘掉所有回调再关，旧连接彻底作废。
  try {
    if (audioWs) { audioWs.onmessage = null; audioWs.onclose = null; audioWs.onerror = null; audioWs.close(); }
  } catch (e) { }
  audioWs = null;
  const wsGen = ++pcmWsGen;
  pcmSkipUntil = 0; pcmLastMsgAt = 0; pcmSkipMsLeft = 0;
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!reuse) audioCtx = new AC({ sampleRate: 48000, latencyHint: 'interactive' });
    // 注意：没有用户手势时 resume() 会一直 pending，不能 await（会把整个函数卡死，
    // 连 ws 都建不起来）。放到最后，用超时兜底。
    const ratio = audioCtx.sampleRate / 48000;
    // 页面是 http:// 访问的，AudioWorklet 只在安全上下文可用，所以用 ScriptProcessor 兜底
    // 2026-11-17（音质关键）：安全上下文（平板走 https）优先用 AudioWorklet —— 播放跑在
    // 音频线程，主线程解 120fps HEVC 再忙也不会欠载；这直接消除了"偶尔电声"。
    // 拿不到就落回下面的 ScriptProcessor（http/老 WebView）。
    try {
      if (window.isSecureContext && (reuse || audioCtx.audioWorklet)) {
        let node;
        if (reuse) {
          node = audioNode;
          try { node.port.postMessage({ reset: true }); } catch (e) { }
          if (audioCtx.state !== 'running') { Promise.race([audioCtx.resume().catch(() => { }), new Promise((r) => setTimeout(r, 700))]); }
        } else {
          // 2026-11-21（关键坑）：/pcm-worklet.js 原来没有版本参数，**浏览器会缓存它** ——
// 改了 worklet 但页面拿到的还是旧文件，白改。用页面版本号做 query 强制刷新。
await audioCtx.audioWorklet.addModule('/pcm-worklet.js?v=' + encodeURIComponent(PA_PAGE_VER));
          node = new AudioWorkletNode(audioCtx, 'pcm-player', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
          try {
            pcmGain = audioCtx.createGain();
            var _v0 = Number(window.__paVol);
            pcmGain.gain.value = (_v0 >= 0 && _v0 <= 1) ? _v0 : 1;
            node.connect(pcmGain);
            pcmGain.connect(audioCtx.destination);
          } catch (eg) { try { node.connect(audioCtx.destination); } catch (eg2) { } }
          audioNode = node;
          window.__pcmWorkletReady = 1;
        }
        PCM_RING.avail = 0; PCM_RING.rd = 0; PCM_RING.wr = 0; PCM_RING.playing = false;
        const protoW = location.protocol === 'https:' ? 'wss:' : 'ws:';
        audioWs = new WebSocket(protoW + '//' + location.host + '/ws-audio?k=' + encodeURIComponent(KEY));
        audioWs.binaryType = 'arraybuffer';
        window.__pcm = { ctx: audioCtx, node: node, ws: audioWs, chunks: 0, last: null, stat: null, worklet: 1 };
        node.port.onmessage = function (ev) {
          try { if (ev.data && ev.data.stat && window.__pcm) window.__pcm.stat = ev.data.stat; } catch (e) { }
        };
        if (audioCtx.state !== 'running') {
          Promise.race([audioCtx.resume().catch(() => { }), new Promise((r) => setTimeout(r, 700))]);
        }
        audioWs.onmessage = (ev) => {
          if (wsGen !== pcmWsGen) return;      // 旧 socket 的残余消息一律不认
          if (typeof ev.data === 'string') {
            // 2026-11-18（爆音修复·用户实测"偶尔爆音、像堆在一起"）：服务端丢块后会通知
            // {"type":"audio-skip","ms":N}。收到就把 worklet 的缓冲清到最新（它本来就支持 reset）。
            // 不清的后果：旧数据继续播（连续欠载 → 咔哒），新数据又不断进来（堆在一起），
            // 而且时间轴已经跳了 N ms，客户端不知道 → 永久音画不同步。
            try {
              const _m = JSON.parse(ev.data);
              if (_m && _m.type === 'audio-skip') {
                // 2026-11-21（换网恢复变调/短空档）：服务端丢块通知是**成批**到达的
                // （每 200ms 一条；卡 2 秒就有 ~10 条）。原来每条都 reset 播放器 →
                // 一秒内十几次"清空+重攒"，听感就是碎片化 + 严重变调。这里 500ms 内只 reset 一次。
                const _nowR = Date.now();
                if (_nowR - (window.__pcmLastResetAt || 0) > 500) {
                  window.__pcmLastResetAt = _nowR;
                  try { node.port.postMessage({ reset: true }); } catch (e1) { }
                }
                if (window.__pcm) window.__pcm.skips = (Number(window.__pcm.skips) || 0) + 1;
              }
            } catch (e0) { }
            return;
          }
          // 2026-11-21（换网恢复）：到达间隔 >300ms 说明卡过一段，浏览器会把积压一次性补发；
          // 直接播那段陈旧音频 = 变调/回声（用户听到的「非常奇怪」）。这里丢弃落后的那一段。
          const _nowA = Date.now();
          if (pcmLastMsgAt && (_nowA - pcmLastMsgAt) > 300) {
            // 2026-11-21（实测纠正）：卡了多久就要丢多久 —— 补发是一大串**连续块**，
            // 按时钟丢（原来 500ms）根本丢不完 → 剩下的被播放器快进播 = 走调。
            // 改成按"累计丢弃时长"计数（上限 1.5 秒）。
            pcmSkipMsLeft = Math.min(_nowA - pcmLastMsgAt, 1500);
            try { node.port.postMessage({ reset: true }); } catch (eR) { }
            if (window.__pcm) window.__pcm.staleSkips = (Number(window.__pcm.staleSkips) || 0) + 1;
          }
          pcmLastMsgAt = _nowA;
          if (pcmSkipMsLeft > 0) { pcmSkipMsLeft = Math.max(0, pcmSkipMsLeft - 10); return; }
          if (window.__pcm) window.__pcm.chunks++;
          // 2026-11-21（手机端"变调/发闷"）：**AudioContext 的采样率不一定是 48000**（安卓常见 44100）。
          // 服务端 PCM 固定 48k；不重采样就送进 worklet，等于 91.9% 速度播放（音调降 8%），
          // 而且每秒多出 8.8% 数据把缓冲顶高 → 持续裁样 → 发闷/破音。这里按 ratio 线性重采样。
          const i16 = new Int16Array(ev.data);
          let f32;
          if (Math.abs(ratio - 1) < 0.001) {
            f32 = new Float32Array(i16.length);
            for (let i = 0; i < i16.length; i++) f32[i] = i16[i] / 32768;
          } else {
            const frames = i16.length >> 1, outFrames = Math.floor(frames * ratio);
            f32 = new Float32Array(outFrames * 2);
            for (let i = 0; i < outFrames; i++) {
              const src = i / ratio, i0 = Math.floor(src), i1 = Math.min(i0 + 1, frames - 1), tt = src - i0;
              for (let c = 0; c < 2; c++) {
                const a = i16[i0 * 2 + c] / 32768, bb = i16[i1 * 2 + c] / 32768;
                f32[i * 2 + c] = a + (bb - a) * tt;
              }
            }
          }
          try { node.port.postMessage({ pcm: f32 }); } catch (e) { }
        };
        audioWs.onclose = () => {
          audioWs = null;
          if (state.audio && (state.mode === 'mjpeg' || state.mode === 'h264') && !stopped) {
            setTimeout(() => { if (state.audio && (state.mode === 'mjpeg' || state.mode === 'h264')) startPcmAudio(); }, 1500);
          }
        };
        setNote('声音已开（清晰模式 · Worklet）');
        return;   // 成功就不再走 ScriptProcessor
      }
    } catch (e) {
      try { window.__pcmWorkletErr = String((e && (e.name + ':' + e.message)) || e).slice(0, 80); } catch (e0) { }
      console.log('pcm worklet 不可用，回落 ScriptProcessor: ' + (e && e.message));
      try { if (audioNode) { audioNode.disconnect(); audioNode = null; } } catch (e2) { }
      try { if (audioWs) { audioWs.close(); audioWs = null; } } catch (e2) { }
    }

    // 1024 帧 = 21.3ms（原来 2048 帧 = 42.7ms，一次欠载就断 43ms）
    const sp = audioCtx.createScriptProcessor(1024, 0, 2);
    sp.onaudioprocess = (ev) => {
      const l = ev.outputBuffer.getChannelData(0), r = ev.outputBuffer.getChannelData(1);
      const frames = l.length, need = frames * 2, R = PCM_RING, cap = R.cap;
      if (!R.playing || R.avail < need) {
        // 2026-11-17（爆音）：原来 l.fill(0) 是**硬切**——波形从某个非零值瞬间跳 0，
        // 听起来就是"咔哒/爆音"。现在从上一块最后一个采样在 1.3ms 内线性淡到 0。
        const pl = R.lastL || 0, pr = R.lastR || 0, RAMP = 64;
        for (let i = 0; i < frames; i++) {
          const g = i < RAMP ? (1 - i / RAMP) : 0;
          l[i] = pl * g; r[i] = pr * g;
        }
        R.lastL = 0; R.lastR = 0; R.xfade = RAMP;
        if (R.playing) R.underruns++;
        if (window.__pcm) window.__pcm.stat = { playing: R.playing, availMs: Math.round(R.avail / 96) };
        return;
      }
      // 慢速微调（每块最多 1 帧 = 20.8µs，听不出来）：把水位慢慢拉回 110ms 目标，
      // 避免"攒到 400ms 一次性丢掉"那种爆音和永久音画错位。注意这里改的是**播放读速**，
      // 不动任何时间戳（规则 0caac6ef：不许连续改时间戳，NetEq 会电音）。
      let dupLast = false;
      const over = R.avail - R.target;          // >0 = 比目标多（音频偏晚）
      if (over > 48000 * 2 * 0.10) {
        // 超目标 100ms 以上：快速回收，每块最多丢 40ms（一次性轻微跳一下，几块内收敛到目标）
        const dropSamples = Math.min(over, 48000 * 2 * 0.04);
        const dropEven = dropSamples & ~1;
        R.rd = (R.rd + dropEven) % cap; R.avail -= dropEven; R.trimSkip++;
        R.xfade = 64;   // 跳了 40ms：交叉淡化盖住断口（原来这里就是一次明显"嗒"）
      } else if (over > 0) {
        // 目标附近：1 帧/块慢速微调（0.1%，听不出来）
        if ((R.trimSkip++ % 8) === 0) { R.rd = (R.rd + 2) % cap; R.avail -= 2; }
      } else if (over < -48000 * 2 * 0.05) {
        // 比目标少 50ms 以上：本块最后 1 帧重复（拉长 20.8µs）
        dupLast = true; R.trimDup++;
      }
      // 2026-11-17（爆音）：回收/重锚会让读指针**跳变**，跳变处同样是波形断口。
      // 跳完给一个 ~0.7ms 的交叉淡化（上次输出值 → 新数据），把断口盖住。
      let prevL = R.lastL || 0, prevR = R.lastR || 0;
      const _pl0 = prevL, _pr0 = prevR, _xf = Math.max(0, R.xfade | 0);
      R.xfade = 0;
      for (let i = 0; i < frames; i++) {
        const sl = R.data[R.rd], sr = R.data[(R.rd + 1) % cap];
        R.rd = (R.rd + 2) % cap;
        if (i < _xf) {
          const g = i / _xf;
          l[i] = _pl0 * (1 - g) + sl * g;
          r[i] = _pr0 * (1 - g) + sr * g;
        } else { l[i] = sl; r[i] = sr; }
        prevL = sl; prevR = sr;
      }
      R.lastL = prevL; R.lastR = prevR;
      R.avail -= need;
      if (dupLast) { l[frames - 1] = prevL; r[frames - 1] = prevR; }
      if (window.__pcm) window.__pcm.stat = { playing: R.playing, availMs: Math.round(R.avail / 96), sk: R.trimSkip, dp: R.trimDup, ur: R.underruns, hd: R.hardDrops };
    };
    try {
      pcmGain = audioCtx.createGain();
      var _v1 = Number(window.__paVol);
      pcmGain.gain.value = (_v1 >= 0 && _v1 <= 1) ? _v1 : 1;
      sp.connect(pcmGain);
      pcmGain.connect(audioCtx.destination);
    } catch (eg3) { try { sp.connect(audioCtx.destination); } catch (eg4) { } }
    audioNode = sp;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    audioWs = new WebSocket(proto + '//' + location.host + '/ws-audio?k=' + encodeURIComponent(KEY));
    audioWs.binaryType = 'arraybuffer';
    window.__pcm = { ctx: audioCtx, node: sp, ws: audioWs, chunks: 0, last: null, stat: null };
    // 有用户手势时立刻恢复；没有就等下一次点击再恢复（避免卡住）
    // 2026-11-17：状态变化留痕；恢复成 running 时清一次环形缓冲的"旧积压"
    // （挂起期间不写，但万一之前攒了，恢复后立刻从干净状态开始攒目标水位）
    try {
      audioCtx.onstatechange = function () {
        try {
          if (audioCtx && audioCtx.state === 'running') {
            if (PCM_RING.avail > PCM_RING.target) { pcmReset(); }
          }
          console.log('pcm audio state=' + (audioCtx && audioCtx.state));
        } catch (e) { }
      };
    } catch (e) { }
    if (audioCtx.state !== 'running') {
      Promise.race([audioCtx.resume().catch(() => {}), new Promise((r) => setTimeout(r, 700))]);
    }
    audioWs.onmessage = (ev) => {
      if (typeof ev.data === 'string') {
        // 2026-11-18（爆音修复）：同 Worklet 路径 —— 服务端丢块后通知时间轴跳变，
        // 这里直接把环形缓冲清到最新，避免"连续欠载咔哒 + 新旧数据堆在一起"。
        try {
          const _m = JSON.parse(ev.data);
          if (_m && _m.type === 'audio-skip') {
            try { pcmReset(); } catch (e1) { }
            if (window.__pcm) window.__pcm.skips = (Number(window.__pcm.skips) || 0) + 1;
          }
        } catch (e0) { }
        return;      // 头信息 / 控制帧
      }
      if (window.__pcm) window.__pcm.chunks++;
      const i16 = new Int16Array(ev.data);
      let f32;
      if (Math.abs(ratio - 1) < 0.001) {
        f32 = new Float32Array(i16.length);
        for (let i = 0; i < i16.length; i++) f32[i] = i16[i] / 32768;
      } else {
        // 采样率不一致（Safari 常见 44.1k）时线性重采样
        const frames = i16.length >> 1, outFrames = Math.floor(frames * ratio);
        f32 = new Float32Array(outFrames * 2);
        for (let i = 0; i < outFrames; i++) {
          const src = i / ratio, i0 = Math.floor(src), i1 = Math.min(i0 + 1, frames - 1), t = src - i0;
          for (let c = 0; c < 2; c++) {
            const a = i16[i0 * 2 + c] / 32768, b = i16[i1 * 2 + c] / 32768;
            f32[i * 2 + c] = a + (b - a) * t;
          }
        }
      }
      if (window.__pcm) window.__pcm.last = { frames: f32.length / 2, rate: audioCtx.sampleRate };
      pcmPush(f32);
    };
    audioWs.onclose = () => {
      audioWs = null;
      if (state.audio && (state.mode === 'mjpeg' || state.mode === 'h264') && !stopped) {
        setTimeout(() => { if (state.audio && (state.mode === 'mjpeg' || state.mode === 'h264')) startPcmAudio(); }, 1500);
      }
    };
    setNote('声音已开（清晰模式）');
  } catch (e) {
    console.log('pcm audio failed', e);
    setNote('声音开不了：' + (e && e.message ? e.message : e));
  }
}

// ---- 顶栏 ------------------------------------------------------------------
btnCrisp.addEventListener('click', async () => {
  // 2026-11-08：先问服务端这台电脑能不能做清晰模式；桌面复制不可用（虚拟机等）时保持流畅并说明原因
  try {
    const hs = await (await fetch('/h264-status?k=' + encodeURIComponent(KEY), { cache: 'no-store' })).json();
    if (hs && hs.capable === false && hs.retryInMs > 0) {
      setNote('清晰模式暂时不可用：' + (hs.reason || '桌面复制采集不可用') + '（约 ' + Math.ceil(hs.retryInMs / 1000) + ' 秒后自动重试）', 12000);
      return;
    }
  } catch (e) { }
  // 2026-11-07 修复：这里以前**从不**更新按钮状态，只有 startH264 内部某些分支才加 .on，
  // 所以「流畅 → 清晰」时状态已是 h264、按钮却还亮着「流畅」（用户实测）。
  // 和 btnSmooth 一样，在入口先把模式和按钮同步掉。
  state.mode = 'h264';
  btnCrisp.classList.add('on');
  btnSmooth.classList.remove('on');
  // 2026-11-23【审查修复】：重连退避（rcTries）是给"自动重连"用的；用户**手动**点清晰属于明确意图，
  // 必须立刻重来，否则退避已经涨到 30 秒时，用户点了还要干等半分钟（体验上等于"没反应"）。
  try { h264.rcTries = 0; } catch (eRc) { }
  applyRect();
  stopRtc();
  try { await fetch('/rtc-off', { method: 'POST' }); } catch (e) {}
  await postMode({});
  // 2026-11-06：同样交给 startH264 自己选通道（http 下 WebCodecs 不可用，但 WebRTC264 可用）
  stopLowBw();                          // 高清模式下不该再挂着 200ms 的低频轮询定时器
  startH264();
  startH264AvailabilityWatch();   // 2026-11-08：常驻看门狗（虚拟机/锁屏时清晰不可用会自动切回流畅）
  setStat('高清 · 连接中…');
  if (state.lowBw && state.mode === 'mjpeg') startLowBw();
  if (state.audio) startPcmAudio();     // 声音统一走 PCM 通道（H.264 只传画面）
  buzz(8);
});

// 2026-11-12：Android 壳（APK）里的"改地址"入口。
// APK 通过 addJavascriptInterface 注入 window.paAppBridge；浏览器里它不存在，
// 所以这个按钮只在 APK 里出现（用户明确要求：入口放进页面自己的「更多」，不要 App 浮层）。
(function () {
  var b = null;
  try { b = document.getElementById('appAddrBtn'); } catch (e) { return; }
  if (!b) return;
  var br = null;
  try { br = window.paAppBridge || null; } catch (e) { }
  if (!br) { try { b.style.display = 'none'; } catch (e) { } return; }
  try { b.style.display = ''; } catch (e) { }
  try {
    var v = (br.version && br.version()) || '';
    if (v) b.title = '修改电脑地址（App ' + v + '）';
  } catch (e) { }
  b.addEventListener('click', function (e) {
    e.preventDefault(); e.stopPropagation();
    try { br.openSettings(); } catch (e2) { }
    try { if (window.paCloseSheet) window.paCloseSheet(); } catch (e3) { }
  });
})();

// 2026-11-13 v2.0：小窗模式入口（放在「更多」里）。
//   · App 壳：调用桥的 floatWindow()，由壳把**当前这块 WebView**搬进系统悬浮窗（不重连、不重编码）；
//   · 浏览器：Chrome 116+ 有 documentPictureInPicture —— 把 #stage 搬进系统画中画窗口；
//     不支持就提示用 App。
(function () {
  var b = null;
  try { b = document.getElementById('appMiniBtn'); } catch (e) { return; }
  if (!b) return;
  var br = null;
  try { br = window.paAppBridge || null; } catch (e) { }
  var canApp = !!(br && typeof br.floatWindow === 'function');
  var canBrowser = !!(window.documentPictureInPicture && typeof window.documentPictureInPicture.requestWindow === 'function');
  if (!canApp && !canBrowser) { try { b.style.display = 'none'; } catch (e) { } return; }
  try { b.style.display = ''; } catch (e) { }
  b.addEventListener('click', function (e) {
    e.preventDefault(); e.stopPropagation();
    try { if (window.paCloseSheet) window.paCloseSheet(); } catch (e2) { }
    if (canApp) { try { br.floatWindow(); return; } catch (e3) { } }
    try { paMiniWindow(); } catch (e4) { }
  });
})();

// 浏览器侧：把画面区搬进"文档画中画"窗口（Chrome 116+）。关窗口时自动搬回原位。
var __paMiniWin = null;
function paMiniWindow() {
  var stage = null;
  try { stage = document.getElementById('stage'); } catch (e) { }
  if (!stage) return;
  if (!(window.documentPictureInPicture && window.documentPictureInPicture.requestWindow)) {
    try { setNote('小窗模式需要 App 版（电脑浏览器需 Chrome 116+）', 6000); } catch (e) { }
    return;
  }
  if (__paMiniWin) { try { __paMiniWin.close(); } catch (e) { } return; }
  var parent = stage.parentNode, next = stage.nextSibling;
  window.documentPictureInPicture.requestWindow({ width: 480, height: 300 }).then(function (w) {
    __paMiniWin = w;
    try {
      // 把当前页的所有样式表复制进画中画窗口，否则 #stage 的定位/尺寸样式全丢
      var all = document.querySelectorAll('style, link[rel="stylesheet"]');
      for (var i = 0; i < all.length; i++) { try { w.document.head.appendChild(all[i].cloneNode(true)); } catch (e) { } }
      w.document.body.style.cssText = 'margin:0;background:#000;overflow:hidden';
      w.document.body.className = 'mini';
      w.document.body.appendChild(stage);
      document.body.classList.add('mini');
      w.addEventListener('pagehide', function () {
        try {
          if (next && next.parentNode) next.parentNode.insertBefore(stage, next);
          else if (parent) parent.appendChild(stage);
        } catch (e) { }
        document.body.classList.remove('mini');
        __paMiniWin = null;
        try { updateMiniMode(); } catch (e) { }
      });
    } catch (e) { try { w.close(); } catch (e2) { } }
  }).catch(function (e) {
    try { setNote('小窗打开失败：' + (e && e.message ? e.message : e), 6000); } catch (e2) { }
  });
}

// 2026-11-20 修（「点全屏/退出全屏后触屏巨大偏移」的真因）：
// paFill 必须**只声明一次**，并且必须在下面的全屏 IIFE **之前**。
// 原来文件后面（contentBox 上面）还有一句 var paFill = false; —— 页面加载时它会**后执行**，
// 把 IIFE 刚刚恢复的"全屏"状态重置回 false。结果：
//   · #vid / wccv canvas 仍按 window.__paFill 渲染成 cover（铺满 + 裁边）
//   · contentBox() 却按 paFill=false 用 contain 算
// → 画面是 cover、坐标按 contain，边缘偏移巨大（正是用户报的现象）。
var paFill = false;
// 画面适配只有一种模式（2026-11-19 用户定：只做全屏，不再改 object-fit；画面永远 contain、不裁不变形）。
// video / canvas / contentBox 三处**必须**都走这个函数，别再各写一套 —— 不一致就是触屏偏移。
function paFitMode() { return 'contain'; }

// 2026-11-18（用户要求）：原「全屏」入口改成「铺满」开关。
// 原来的全屏 = requestFullscreen() + 锁横屏，实测只在浏览器里有意义
// （APP 的 WebView 已被 MainActivity 的 sensorLandscape 强制横屏、也本来就是满窗口）。
// 现在改成控制"显示模式"：铺满（cover，裁掉超出的边）↔ 完整（contain，留黑边）。
// 关键：切换后必须 paBoxDirty()，否则 stageRect 缓存还会用旧盒 16ms，坐标会错一下。
(function () {
  var b = null;
  try { b = document.getElementById('fsBtn'); } catch (e) { return; }
  if (!b) return;
  var KEY = 'paFillMode';
  function sync() {
    try {
      b.textContent = paFill ? '退出全屏' : '全屏';
      b.classList.toggle('on', paFill);
      b.title = paFill ? '当前：全屏（隐藏浏览器栏）—— 点一下退出' : '点一下全屏（隐藏浏览器栏 + 锁横屏）';
    } catch (e) { }
  }
  function applyFill(on, persist) {
    // 2026-11-19（用户："不要铺满了，要全屏就得了"）：
    // 这里**只做全屏**，不再改 object-fit —— 那会裁掉/拉伸画面，是上一版"画面出屏幕外"的根源。
    // 画面永远 contain：完整、不裁、不变形；黑边要不要由服务端按比例出流解决（不在客户端硬裁）。
    paFill = !!on;
    try {
      var els = document.querySelectorAll('#img, #vid, #stage canvas');
      for (var i = 0; i < els.length; i++) els[i].style.objectFit = 'contain';
    } catch (e) { }
    try {
      if (paFill) {
        var el = document.documentElement;
        if (!document.fullscreenElement && el.requestFullscreen) {
          var pr = el.requestFullscreen();
          if (pr && pr.then) pr.then(function () {
            try { if (screen.orientation && screen.orientation.lock) screen.orientation.lock('landscape').catch(function () { }); } catch (e) { }
          }).catch(function () { });
        } else {
          try { if (screen.orientation && screen.orientation.lock) screen.orientation.lock('landscape').catch(function () { }); } catch (e) { }
        }
      } else if (document.fullscreenElement && document.exitFullscreen) {
        document.exitFullscreen().catch(function () { });
        try { if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock(); } catch (e) { }
      }
    } catch (e) { }
    try { if (persist) localStorage.setItem(KEY, paFill ? '1' : '0'); } catch (e) { }
    try { window.__paFill = paFill; } catch (e) { }
    paBoxDirty();
    sync();
  }
  // 2026-11-21（用户实测"进出全屏之后触控就废了，必须刷新"）—— 第一层：
  // 手机常用系统手势或浏览器自带 UI 退出全屏，这种退出**不走** applyFill(false)，
  // 于是 paFill、按钮文案、localStorage.paFillMode、横屏锁会永久停在"全屏"，坐标基准也跟着错。
  // 这里监听真实全屏状态：掉出全屏就复位一次（顺带清掉可能卡住的指针状态）。
  function onFsChange() {
    try {
      if (!document.fullscreenElement && paFill) {
        paFill = false;
        try { window.__paFill = false; } catch (e2) { }
        try { localStorage.setItem(KEY, '0'); } catch (e2) { }
        try { if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock(); } catch (e2) { }
        try { resetStuckPointer(); } catch (e2) { }
        paBoxDirty();
        sync();
      }
    } catch (e2) { }
  }
  try {
    document.addEventListener('fullscreenchange', onFsChange);
    document.addEventListener('webkitfullscreenchange', onFsChange);
  } catch (e2) { }
  // 恢复上次选择（默认"完整"，与平板现状一致，不改变老用户观感）
  try { applyFill(localStorage.getItem(KEY) === '1', false); } catch (e) { applyFill(false, false); }
  // 2026-11-19：上次选了"铺满"的用户，这次进来**只要点一下画面**就自动进全屏 + 锁横屏。
  // 原因：requestFullscreen 必须由用户手势触发，页面加载时调用一定被拒；
  // 而"每次都要先点铺满、再点一下"对用户是两步多余操作。这里挂一次性监听（进全屏即解绑）。
  try {
    if (paFill && !document.fullscreenElement) {
      var armFullscreen = function () {
        try {
          if (document.fullscreenElement) { unbind(); return; }
          var el = document.documentElement;
          if (!el.requestFullscreen) { unbind(); return; }
          var p = el.requestFullscreen();
          var chain = function () {
            try { if (screen.orientation && screen.orientation.lock) screen.orientation.lock('landscape').catch(function () { }); } catch (e) { }
            unbind();
          };
          if (p && p.then) p.then(chain).catch(function () { });
          else chain();
        } catch (e) { }
      };
      var unbind = function () {
        try { document.removeEventListener('pointerdown', armFullscreen, true); } catch (e) { }
        try { document.removeEventListener('touchend', armFullscreen, true); } catch (e) { }
      };
      document.addEventListener('pointerdown', armFullscreen, true);
      document.addEventListener('touchend', armFullscreen, true);
    }
  } catch (e) { }
  b.addEventListener('click', function (e) {
    e.preventDefault(); e.stopPropagation();
    applyFill(!paFill, true);
  });
  try {
    window.addEventListener('resize', sync, { passive: true });
    window.addEventListener('orientationchange', sync, { passive: true });
  } catch (e) { }
  try { window.__paApplyFill = applyFill; } catch (e) { }
})();

btnSmooth.addEventListener('click', async () => {
  stopRtc264('user-smooth');
  stopH264();
  state.mode = 'raw'; btnSmooth.classList.add('on'); btnCrisp.classList.remove('on');
  applyRect();
  stopPcmAudio();                       // 流畅模式用 WebRTC 的音频轨，PCM 通道关掉
  // 低频轮询只在清晰模式的兜底里用；切到流畅时必须停掉，否则会一直在后台拉 /frame.jpg
  stopLowBw();
  if (state.lowBw) state.lowBw = false;
  setNote('切换流畅模式…');
  await fetch('/rtc-on', { method: 'POST' });
  await loadSources(true);
  let ready = false;
  for (let i = 0; i < 25; i++) {
    await new Promise((r) => setTimeout(r, 300));
    try {
      const t = await (await fetch('/health?s=' + SID, { cache: 'no-store' })).text();
      const m = /age=([0-9.]+)/.exec(t);
      if ((m && Number(m[1]) < 3) || /peers=[1-9]/.test(t)) { ready = true; break; }
    } catch (e) {}
  }
  setNote(ready ? '' : '画面还没准备好，稍后再试');
  if (ready) restartRtc();
  buzz(8);
});

btnSnd.addEventListener('click', () => {
  state.audio = !state.audio; btnSnd.classList.toggle('on', state.audio);
  if (state.mode === 'raw') {
    // 流畅模式：WebRTC 自带音频轨，直接开关 <video> 的声音
    vid.muted = !state.audio;
    if (state.audio) vid.play().catch(() => {});
    setNote(state.audio ? '声音已开（流畅模式）' : '声音已关');
  } else if (state.mode === 'h264' && RTC264.pc) {
    // 清晰模式（WebRTC264）：声音走 WebRTC 音频轨（比 PCM over WS 延迟低），
    // 关掉 PCM 通道避免两路声音叠在一起。
    stopPcmAudio();
    applyRtc264Audio();
    setNote(state.audio ? '声音已开（WebRTC）' : '声音已关');
  } else if (state.audio) {
    startPcmAudio();               // 旧 WS 通道：PCM over WebSocket
  } else {
    stopPcmAudio();
    setNote('声音已关');
  }
  buzz(8);
});

// 省流量按钮已删除（2026-11-05）：清晰模式现在走 H.264，帧轮询只是"浏览器不支持高清"的
// 兜底画面，对用户手动开关已没有意义；省流量改由 设置 → 高清串流（码率/分辨率/帧率）控制。

function setControl(on) {
  state.control = on;
  localStorage.setItem('ctl', on ? '1' : '0');
  btnCtl.classList.toggle('on', on);
  overlay.classList.toggle('off', !on);
  hint.textContent = on
    ? hintText()
    : '控制已关闭（只读）';
}

btnCtl.addEventListener('click', () => {
  setControl(!state.control);
  buzz(8);
});

// 「桌面」：一键把所有窗口最小化、露出桌面。Win+D 是开关，再点一次恢复原样。
btnDesk.addEventListener('click', async () => {
  btnDesk.disabled = true;
  try {
    const r = await fetch('/showdesktop', { method: 'POST' });
    const j = await r.json();
    if (!j.ok) setNote('显示桌面失败：' + (j.err || '未知原因'), 3000);
    else setNote('已最小化所有窗口，回到桌面', 1800);
  } catch (e) {
    setNote('显示桌面失败：' + (e && e.message ? e.message : e), 3000);
  }
  btnDesk.disabled = false;
});

// 输入框只在按「输入」时才弹出键盘，避免点屏幕就弹平板键盘
btnKb.addEventListener('click', () => {
  const on = !kbbar.classList.contains('on');
  kbbar.classList.toggle('on', on);
  btnKb.classList.toggle('on', on);
  if (on) {
    cmdbar.classList.remove('on'); btnCmd.classList.remove('on');   // 底栏只留一个
    // 2026-11-27（命令并进键盘栏后新增）：工具条是 z-index 9001，桌面底栏只有 9/10 ——
    // 开着工具条去点「执行/清空」会被它压住。打开任一条底栏就先把工具条收起来。
    try { if (window.__paUiClose) window.__paUiClose(); } catch (eUI) { }
    kbtext.value = ''; kbtext.focus();
    // 2026-11-21：APK 关掉了 setShowSoftInputOnFocus（否则外接键盘一按就弹系统键盘），
    // 软键盘改为在这里显式请壳层打开。
    try { if (window.paAppBridge && paAppBridge.showKeyboard) paAppBridge.showKeyboard(); } catch (e) { }
  } else { kbtext.blur(); }
});

async function sendText(s) {
  if (!s) return;
  try {
    var vk1 = vkFromChar(String(s));
    if (vk1) {
      await postEvents([{ t: 'key', vk: vk1, down: 1 }, { t: 'key', vk: vk1, down: 0 }]);
      return;
    }
  } catch (e0) { }
  await postEvents([{ t: 'text', s: s }]);
}

// 2026-11-24【游戏里键盘无效的真因之一】：软键盘原来只发 text（KEYEVENTF_UNICODE 直接敲字符），
// 而游戏（Raw Input/DirectInput）只认按键事件 → 在游戏里打字/按 WASD 完全没反应。
// 规则：单个 ASCII 字母/数字/常用控制键 → 发真实 keydown+keyup；中文/多字符仍走 text。
function vkFromChar(ch) {
  try {
    if (!ch) return 0;
    var c = ch;
    if (c === '\r' || c === '\n') return 13;
    if (c === '\t') return 9;
    if (c === ' ') return 32;
    if (c === '\b') return 8;
    if (c === '\x1b') return 27;
    var u = c.toUpperCase();
    if (u >= 'A' && u <= 'Z') return u.charCodeAt(0);
    if (c >= '0' && c <= '9') return c.charCodeAt(0);
  } catch (e) { }
  return 0;
}
kbsend.addEventListener('click', async () => {
  await sendText(kbtext.value);
  kbtext.value = '';
});

kbtext.addEventListener('keydown', (e) => {
  if (e.isComposing) return;
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendText(kbtext.value + '\r');
    kbtext.value = '';
  }
});

// ---- 命令面板：直接在这台电脑上跑 PowerShell，不依赖注入和前台窗口 --------------
// 用途：VMware 控制台这类"拒绝合成输入"的窗口没法用触摸操作，但命令可以走这个通道；
// 也方便在外面临时查个状态、重启个服务。权限与页面相同（凭 key 访问）。
let cmdBusy = false;
let cmdHist = [];
let cmdHistAt = -1;

btnCmd.addEventListener('click', () => {
  const on = !cmdbar.classList.contains('on');
  cmdbar.classList.toggle('on', on);
  btnCmd.classList.toggle('on', on);
  if (on) {
    // 两个底栏都占满底部，同时开只会互相盖住：开命令面板就收起打字栏
    kbbar.classList.remove('on'); btnKb.classList.remove('on');
    // 2026-11-27：同键盘栏 —— 先把工具条收起来，否则它会压住「执行/清空」
    try { if (window.__paUiClose) window.__paUiClose(); } catch (eUI) { }
    setTimeout(() => cmdtext.focus(), 60);
  } else { cmdtext.blur(); }
});

async function runCmd() {
  const cmd = cmdtext.value.trim();
  if (!cmd || cmdBusy) return;
  cmdBusy = true; cmdrun.disabled = true;
  cmdout.classList.add('on');
  cmdout.textContent = '执行中…';
  const t0 = performance.now();
  try {
    const r = await fetch('/exec?k=' + encodeURIComponent(KEY), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cmd }),
    });
    const j = await r.json().catch(() => { throw new Error('HTTP ' + r.status + '（返回的不是 JSON，多半是没权限或不认识这条命令）'); });
    const ms = Math.round(performance.now() - t0);
    let txt = j.out || '';
    if (j.err) txt += (txt ? '\n' : '') + '[stderr]\n' + j.err;
    if (!txt.trim()) txt = '(无输出)';
    cmdout.textContent = txt + '\n— ' + (j.ok ? 'OK' : '失败(' + (j.code || '?') + ')') + ' · ' + ms + 'ms';
    if (cmdHist[cmdHist.length - 1] !== cmd) { cmdHist.push(cmd); if (cmdHist.length > 40) cmdHist.shift(); }
    cmdHistAt = cmdHist.length;
  } catch (e) {
    cmdout.textContent = '请求失败：' + (e && e.message ? e.message : e);
  }
  cmdBusy = false; cmdrun.disabled = false;
}

cmdrun.addEventListener('click', runCmd);
cmdclr.addEventListener('click', () => { cmdtext.value = ''; cmdout.textContent = ''; cmdout.classList.remove('on'); cmdtext.focus(); });

cmdtext.addEventListener('keydown', (e) => {
  if (e.isComposing) return;
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); runCmd(); return; }
  if (e.key === 'ArrowUp' && cmdHist.length && cmdtext.selectionStart === 0 && cmdtext.selectionEnd === 0) {
    if (cmdHistAt <= 0) return;
    cmdHistAt--;
    cmdtext.value = cmdHist[cmdHistAt] || '';
    e.preventDefault();
  } else if (e.key === 'ArrowDown' && cmdHist.length
             && cmdtext.selectionStart === cmdtext.value.length && cmdtext.selectionEnd === cmdtext.value.length) {
    if (cmdHistAt >= cmdHist.length) return;
    cmdHistAt++;
    cmdtext.value = cmdHist[cmdHistAt] || '';
    e.preventDefault();
  }
});

// 2026-11-21（游戏适配·相对鼠标 / 3D 视角）：**只在真光标上实现**。
// 页面自绘的虚拟光标（小黄点 #dot）在这种模式下完全不参与 —— 3D 游戏读的是"这一帧移动了多少"，
// 光标位置由游戏自己锁定/隐藏；我们只负责把手指位移换算成系统级的相对位移。
// 状态挂 window：页面有多个 <script> 块，局部变量跨块读不到（实测踩过）。
window.__paGameMouse = window.__paGameMouse || { on: false, last: { x: 0, y: 0 }, sens: 1.6, stat: { n: 0, dx: 0, dy: 0 } };
// 2026-11-23【线上事故修复】：**电脑浏览器一律不启用"游戏鼠标"**。
// 它的核心是 requestPointerLock()：锁定后浏览器隐藏光标、坐标变成相对位移、滚轮改派到 document。
// PC 用户本来就有真实鼠标，这三条全是负收益，实测表现为「光标看不见 + 点不准 + 滚轮失效」。
// 手机/平板（外接鼠标或触屏）继续保留这个功能。
try {
  if (localStorage.getItem('paGameMouse') === '1' && !IS_DESKTOP) {
    window.__paGameMouse.on = true;
    document.body.classList.add('gm-on'); document.documentElement.classList.add('gm-on');
  } else if (IS_DESKTOP) {
    // 电脑浏览器上把历史遗留的开启状态清掉（否则每次打开都进锁定态）
    try { localStorage.removeItem('paGameMouse'); } catch (e0) { }
    try { document.body.classList.remove('gm-on'); document.documentElement.classList.remove('gm-on'); } catch (e0) { }
  }
} catch (e) { }
function paGameOn() {
  try {
    if (IS_DESKTOP) return false;
    // 2026-11-23 逃生门：?nogame=1 强制关掉游戏鼠标（localStorage 被写脏 / 判定失误时也能救）
    try { if (/[?&]nogame=1(&|$)/.test(location.search)) return false; } catch (e1) { }
    return !!(window.__paGameMouse && window.__paGameMouse.on);
  } catch (e) { return false; }
}
// 2026-11-22（用户：为什么按一下右键就一直开镜？）：游戏模式右键原来只有"开关式"（点一下一直按住），
// 那是 2026-11-21 为了绕开"系统不投递第二个鼠标键、没法边瞄准边开火"做的权宜。
// 现在改成**可选语义**，默认 hold = 物理语义：按下开镜、**松开就结束**。
// toggle = 点一下保持（只有确实需要"边瞄准边开火"时才用）。
try {
  window.__paGameMouse.rightMode = (localStorage.getItem('paGameRightMode') === 'toggle') ? 'toggle' : 'hold';
} catch (e) { window.__paGameMouse.rightMode = 'hold'; }
function paGameRightToggle() { try { return !!(window.__paGameMouse && window.__paGameMouse.rightMode === 'toggle'); } catch (e) { return false; } }
// 2026-11-21：游戏鼠标的"低延迟档"切换（页面侧，只改本机请求）
function paGameQuality(on) {
  try {
    var K = 'paGameQualitySaved';
    if (on) {
      // 先记下当前档位（用于关闭时恢复）
      fetch('/h264-quality?k=' + encodeURIComponent(KEY)).then(function (r) { return r.json(); }).then(function (j) {
        try {
          if (j && j.width && !localStorage.getItem(K)) {
            localStorage.setItem(K, JSON.stringify({ w: j.width, fps: j.fps, kbps: j.kbps }));
          }
        } catch (e) { }
        // 低延迟档：1920 宽 + 90fps + 25M 上限（运动画面帧更小）
        var body = { width: 1920, fps: 90, kbps: 25000, auto: false, persist: false, client: (typeof paClientId === 'function' ? paClientId() : '') };
        return fetch('/h264-quality?k=' + encodeURIComponent(KEY), {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
        });
      }).catch(function () { });
    } else {
      var raw = localStorage.getItem(K);
      if (!raw) return;
      var s = null;
      try { s = JSON.parse(raw); } catch (e) { s = null; }
      localStorage.removeItem(K);
      if (!s || !s.w) return;
      var body2 = { width: s.w, fps: s.fps || 90, kbps: s.kbps || 0, auto: false, persist: false, client: (typeof paClientId === 'function' ? paClientId() : '') };
      fetch('/h264-quality?k=' + encodeURIComponent(KEY), {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body2)
      }).catch(function () { });
    }
  } catch (e) { }
}
window.__paGameQuality = paGameQuality;   // 挂 window：抽屉那段在另一个 script 块，直接调会 ReferenceError（静默）
function paGameSens() { try { return Math.max(0.2, Math.min(5, Number(window.__paGameMouse.sens) || 1.6)); } catch (e) { return 1.6; } }

// 2026-11-21（用户实测：外接鼠标时能看到安卓自己的箭头，它跑到屏幕边缘会打断操作）：
// APK 现在会关掉系统指针的绘制，并把鼠标位移从这里送进来 —— 复用页面自己的 mm 通路，
// 灵敏度 / 点击 / 长按 / 滚轮语义全部不变。只在「游戏鼠标」开着时生效。
// 2026-11-22（用户反馈"大幅度移动/转圈会卡一下"）：原来每处都做
// 夹到 ±200 + 超过 600 直接丢 —— 大甩动时单次增量远超 200，被砍掉的部分永久丢失，
// 电脑上表现为"转到一半停一下再继续"。现在统一走这个函数：
//   · 正常增量按不大于 200 拆成多条 mm（总量不丢，电脑端仍是连续的相对移动）；
//   · 只有大到不可能是人手（>2500，多半是浏览器焦点切换/capture 恢复给的假事件）才丢弃并计数。
// 2026-11-22 晚（用户关键线索：电脑上的鼠标自己也卡）：
// 原来每个 mm 都会在 queue() 里**立即 flush**，等于每个指针事件发一条 WS 小消息；
// 快速甩动时一秒几百条，传输/注入一抖，电脑光标就一顿一顿。
// 现在改成**按动画帧合并**：一帧内所有位移累加，最多发一条（帧率 90Hz → 最多 90 条/秒），
// 位移总量不变，电脑端拿到的是每帧一个连续增量，手感明显更顺。
window.__paMmStat = window.__paMmStat || { n: 0, dropped: 0, maxRaw: 0, sent: 0 };
var _paMmAcc = { dx: 0, dy: 0, sched: 0 };
function paFlushMm() {
  try {
    _paMmAcc.sched = 0;
    // 2026-11-22 深夜：只发整数部分，**小数尾数留在累加器里**。
    // 原来每帧 Math.round 后清零，2ms 节拍下每秒 500 次四舍五入 → 最多累计 250px/秒 的随机抖动，
    // 表现为"手在匀速移动、电脑光标却轻微抖"。现在尾数跨帧累积，轨迹更连续。
    var dx = Math.trunc(_paMmAcc.dx), dy = Math.trunc(_paMmAcc.dy);
    _paMmAcc.dx -= dx; _paMmAcc.dy -= dy;
    _paMmAcc.last = performance.now();
    if (!dx && !dy) return;
    // 单条上限 2048（input.exe 的夹取范围）；人手一帧不可能超过
    dx = Math.max(-2048, Math.min(2048, Math.round(dx)));
    dy = Math.max(-2048, Math.min(2048, Math.round(dy)));
    if (!dx && !dy) return;
    window.__paMmStat.sent++;
    // 游戏模式：本地预测光标（用和电脑端完全相同的增量）
    try { if (paGameOn() && window.__paCurPredict) window.__paCurPredict(dx, dy); } catch (e8) { }
    // 2026-11-22 晚：量"页面自己出事件的节奏" —— 和服务器收到的到达间隔对比，
    // 就能判定卡顿是在页面（WebView 主线程）还是在传输/注入。
    try {
      var _j = window.__paMmJit = window.__paMmJit || { last: 0, n: 0, max: 0, arr: [], over80: 0 };
      var _now = performance.now();
      if (_j.last) {
        var _g = _now - _j.last;
        if (_g > _j.max) _j.max = _g;
        if (_g > 80) _j.over80++;
        if (_j.arr.length < 500) _j.arr.push(Math.round(_g));
      }
      _j.last = _now; _j.n++;
    } catch (e9) { }
    queue({ t: 'mm', dx: dx, dy: dy });
  } catch (e) { }
}
// 2026-11-22 晚：主线程长任务观测（>50ms 的脚本任务）。
// 目的：把"页面自己偶尔卡 1.8 秒"变成可读数（次数/最长/来源），别再靠猜。
try {
  window.__paLongTask = { n: 0, max: 0, list: [] };
  if (window.PerformanceObserver) {
    var _ltObs = new PerformanceObserver(function (l) {
      try {
        var s = window.__paLongTask;
        l.getEntries().forEach(function (e) {
          s.n++;
          if (e.duration > s.max) s.max = e.duration;
          if (s.list.length < 10) {
            var a = (e.attribution && e.attribution[0]) || {};
            s.list.push({ d: Math.round(e.duration), at: Math.round(e.startTime), c: String(a.containerType || ''), src: String(a.containerSrc || '').slice(0, 80) });
          }
        });
      } catch (e2) { }
    });
    _ltObs.observe({ entryTypes: ['longtask'] });
  }
} catch (e0) { }
// 2026-11-27：第三参数 kOverride —— 虚拟触控板要自己一套灵敏度（游戏鼠标 1.6 是"甩视角"调出来的，
// 触控板是"推指针"，两者不该共用一个数）。不传 = 老行为（paGameSens）。
function paQueueRel(rawDx, rawDy, kOverride) {
  try {
    if (!isFinite(rawDx) || !isFinite(rawDy)) return;
    const st = window.__paMmStat;
    const rawMax = Math.max(Math.abs(rawDx), Math.abs(rawDy));
    if (rawMax > st.maxRaw) st.maxRaw = rawMax;
    if (rawMax > 2500) { st.dropped++; return; }   // 只丢浏览器给的假跳变
    const k = (typeof kOverride === 'number' && kOverride > 0) ? kOverride : paGameSens();
    _paMmAcc.dx += rawDx * k;
    _paMmAcc.dy += rawDy * k;
    st.n++;
    // 2026-11-22 深夜（用户：还差真实鼠标的感觉）：合并节拍 8ms -> 2ms。
    // 真实鼠标 1000Hz；8ms 一步（125Hz）快速移动时仍能看出台阶，2ms 一步（<=500Hz）明显更连续。
    // 策略：距上次发送 >=2ms 就立刻发（甩动时几乎每条原始事件都立刻落地），否则 2ms 定时器兜底。
    try {
      var _nowMs = performance.now();
      // 2026-11-22 深夜（对照 Moonlight 源码 moonlight-common-c/src/InputStream.c）：
      // 它的合并窗口是 MOUSE_BATCHING_INTERVAL_MS = 1（1ms），并解释"这种等待反而降低有效延迟，
      // 因为避免了底层队列堆积"。我们原来是 2ms，这里对齐成 1ms。
      if (_nowMs - (_paMmAcc.last || 0) >= 1) { paFlushMm(); }
      else if (!_paMmAcc.sched) {
        _paMmAcc.sched = 1;
        setTimeout(paFlushMm, 1);
      }
    } catch (e2) {
      if (!_paMmAcc.sched) { _paMmAcc.sched = 1; try { setTimeout(paFlushMm, 1); } catch (e3) { } }
    }
  } catch (e) { }
}
window.__paMouseDelta = function (dx, dy) {
  try {
    if (!paGameOn()) return;
    if (!isFinite(dx) || !isFinite(dy)) return;
    try { window.__paGameMouse.last = performance.now(); } catch (e0) { }
    paQueueRel(dx, dy);
  } catch (e) { }
};

// ============================================================================
// 2026-11-27（用户要求）：虚拟触控板 —— 像笔记本触摸板那样"相对移动电脑光标"。
// ----------------------------------------------------------------------------
// 为什么是单独一块浮窗，而不是再改 overlay 的手势：
//   overlay 是**绝对**语义（手指点哪、光标到哪），手指一定挡住要看的东西；
//   触控板是**相对**语义（手指挪多少、光标挪多少），可以看着目标推指针 ——
//   点小按钮、拖窗口、悬停看提示、细调位置都靠它，这也是笔记本触摸板存在的理由。
// 三条必须守住的（都是本仓踩过的坑）：
//   ① 位移走**已有**的 mm 通路（paQueueRel -> queue({t:'mm'})）：1ms 合并、小数尾数跨帧
//      累积、±2048 夹取、WS 不通自动回落 /input —— 全都复用，不另写一套（另写必出偏差）；
//   ② 事件必须停在自己身上（stopPropagation + preventDefault）：漏一条就等于
//      "在触控板上摸一下、电脑上的画面也跟着点一下"；
//   ③ 相对位移**看不见电脑光标等于瞎推** —— 面板开着期间强制走"电脑真实光标"
//      （#expCursor，坐标由 /ws-exp 推），收起时再交还用户原本的选择（黄点/真光标）。
// 手势语义（对齐笔记本触摸板，不是对齐 overlay）：
//   单指滑动 = 移动光标；轻点 = 左键；两指上下滑 = 滚轮；两指轻点 = 右键；
//   长按(340ms)后拖动 = 按住左键拖拽（窗口/选框），松手即结束。
// ============================================================================
(function paPadInit() {
  try {
    var KEY_RECT = 'paPadRect', KEY_SENS = 'paPadSens', KEY_ALPHA = 'paPadAlpha';
    var S = window.__paPad = {
      on: false, sens: 1.6, alpha: 0.55, el: null, body: null, rip: null, hint: null,
      set: null, gear: null, rowSens: null, rowAlpha: null,
      rect: null, ptrs: {}, order: [], mode: 'idle',
      lastX: 0, lastY: 0, startAt: 0, moveDist: 0,
      holdTimer: 0, holding: false,
      twoAt: 0, twoMoved: 0, twoLastY: 0, wheelAcc: 0,
      lastTapAt: 0, prevReal: null, hintTimer: 0, blurOk: true, warnedNoBlur: false,
      stat: { mm: 0, wheel: 0, click: 0, right: 0, hold: 0, dup: 0 }
    };
    // 灵敏度 1.6 是起点（和游戏鼠标同一个数）；透明度 0.55 是"苹果玻璃"那版的定稿值（0.72 会变死白）。
    // 两个都能在面板里的「⚙」里直接调（用户 2026-11-27：不同画面上"舒服的白色"不是一个数）。
    try {
      var _sv = Number(localStorage.getItem(KEY_SENS));
      if (_sv >= 0.6 && _sv <= 3) S.sens = _sv;
      var _av = Number(localStorage.getItem(KEY_ALPHA));
      if (_av >= 0.40 && _av <= 0.94) S.alpha = _av;
    } catch (eSens) { }

    // 2026-11-27（用户真机截图暴露的真问题）：这台平板的 WebView 实测**没有** backdrop-filter ——
    // 我的兜底当时写成 rgba(255,255,255,.92)，于是"毛玻璃"变成"一块白板"，透明全丢。
    // 判据用 CSS.supports 现场实测（不猜型号、不猜版本），不支持就走"雾面模式"：
    // 白纱缩到 0.6 倍，可读性交给有字的小块自己背白底（见 CSS 里的 #paPad.noblur ...）。
    try {
      S.blurOk = !!(window.CSS && CSS.supports
        && (CSS.supports('backdrop-filter: blur(1px)') || CSS.supports('-webkit-backdrop-filter: blur(1px)')));
    } catch (eB0) { S.blurOk = false; }

    // ---- 几何：位置/大小记在 localStorage，认不出来就回默认 --------------------
    function vw() { return window.innerWidth || 0; }
    function vh() { return window.innerHeight || 0; }
    function defaultRect() {
      var W = vw() || 800, H = vh() || 480;
      var w = Math.round(Math.min(Math.max(210, W * 0.62), 460));
      var h = Math.round(Math.min(Math.max(140, H * 0.44), 300));
      if (w > W - 20) w = Math.max(160, W - 20);
      if (h > H - 150) h = Math.max(110, H - 150);
      // 默认落在左下、底部工具条上方：单手够得着，又不压住画面中央的焦点
      return { x: 10, y: Math.max(52, H - h - 104), w: w, h: h };
    }
    function clampRect(r) {
      var W = vw(), H = vh();
      if (!W || !H) return r;
      r.w = Math.round(Math.min(Math.max(150, r.w), Math.max(150, W - 6)));
      r.h = Math.round(Math.min(Math.max(100, r.h), Math.max(100, H - 6)));
      // 至少要留 58px 在屏幕里：拖到边外也还能抓回来（别做成"拖丢就再也找不回"）
      r.x = Math.round(Math.min(Math.max(-r.w + 58, r.x), W - 58));
      r.y = Math.round(Math.min(Math.max(0, r.y), H - 44));
      return r;
    }
    function rectLoad() {
      var r = null;
      try { var raw = localStorage.getItem(KEY_RECT); if (raw) r = JSON.parse(raw); } catch (eR) { r = null; }
      if (!r || !isFinite(r.x) || !isFinite(r.y) || !isFinite(r.w) || !isFinite(r.h)) r = defaultRect();
      return clampRect(r);
    }
    function rectSave() { try { localStorage.setItem(KEY_RECT, JSON.stringify(S.rect)); } catch (eR2) { } }
    // 透明度：CSS 里三档白分上/中/下，这里只改三个变量（保持"上亮下柔"的关系，不会因为调透明度变成一块死白）
    // 2026-11-27：模糊不可用的设备（雾面模式）整体缩到 0.6 倍 —— 没有模糊还用 55% 白就是一块白板，
    // 用户真机截图上正是这么暴露的（面板压在亮绿崖壁和暗部上颜色几乎一样 = 背后根本没透过来）。
    function padApplyAlpha() {
      if (!S.el) return;
      // 有真模糊（自绘成功，或设备真能 blur）才用满白纱；否则降成雾面，别做成白板。
      var k = (S.glassOn || (S.blurOk && !S.mediaFail)) ? 1 : 0.6;
      var a = S.alpha * k;
      try {
        S.el.style.setProperty('--padA1', Math.max(0.20, a).toFixed(2));
        S.el.style.setProperty('--padA2', Math.max(0.16, a - 0.12 * k).toFixed(2));
        S.el.style.setProperty('--padA3', Math.max(0.13, a - 0.18 * k).toFixed(2));
      } catch (eA) { }
    }
    function applyRect() {
      if (!S.el || !S.rect) return;
      S.el.style.left = S.rect.x + 'px';
      S.el.style.top = S.rect.y + 'px';
      S.el.style.width = S.rect.w + 'px';
      S.el.style.height = S.rect.h + 'px';
      padGlassSoon();          // 拖动/改大小时立刻跟着重画一次（不然玻璃里的画面会"拖后 100ms"）
    }
    var _glassAt = 0;
    function padGlassSoon() {
      var now = Date.now();
      if (now - _glassAt < 40) return;
      _glassAt = now;
      try { padGlassTick(); } catch (eGS) { }
    }

    function padNote(msg, ms) { try { setNote(msg, ms || 2200); } catch (eN) { } }

    // ==========================================================================
    // 自绘毛玻璃（2026-11-27 真机复现后加的）
    // --------------------------------------------------------------------------
    // 事实：这台平板的 WebView **认** backdrop-filter（CSS.supports 返回 true），但**采不到硬件
    // 解码的视频帧** —— 用户把透明度开到 40% 依然是一块白板。这是 WebView 合成层的限制，
    // 调参数救不了，只能自己做模糊：
    //   ① 每 100ms 取"面板覆盖的那块画面"，缩小画进一张 1/4 尺寸的小 canvas（几万像素）；
    //   ② 小 canvas 用 CSS filter: blur() 放大（元素滤镜兼容性远好于 backdrop-filter）；
    //   ③ 白纱改成 ::before 压在图上面（元素自己的 background 在子节点下面，会被盖住）。
    // 成本：每次 ~3 万像素的 drawImage，10Hz → 比一帧视频解码便宜两个数量级。
    // ==========================================================================
    function padGlassSrc() {
      try { if (typeof media === 'function') { var m = media(); if (m) return m; } } catch (e0) { }
      try { if (h264 && h264.canvas) return h264.canvas; } catch (e1) { }
      try { if (isVideoMode() && vid) return vid; } catch (e2) { }
      try { return img || null; } catch (e3) { return null; }
    }
    function padGlassStop() {
      if (S.glassTimer) { clearInterval(S.glassTimer); S.glassTimer = 0; }
    }
    function padGlassStart() {
      if (S.glassTimer) return;
      S.glassTimer = setInterval(function () { try { padGlassTick(); } catch (e) { } }, 100);
    }
    function padGlassTick() {
      try {
        if (!S.on || !S.el || !S.glass || !S.gctx) return;
        if (document.hidden) return;                       // 切后台不画（省电，也省一次 drawImage）
        var src = padGlassSrc();
        if (!src) return;
        var sw = 0, sh = 0;
        try { sw = src.videoWidth || src.width || 0; sh = src.videoHeight || src.height || 0; } catch (e1) { }
        if (!sw || !sh) return;
        var pr = S.el.getBoundingClientRect();
        if (!pr.width || !pr.height) return;
        var box = contentBox();                              // 画面在页面上的实际矩形（含 contain/cover）
        if (!box || !box.width || !box.height) return;
        var l = Math.max(pr.left, box.left), t = Math.max(pr.top, box.top);
        var r = Math.min(pr.right, box.left + box.width), b = Math.min(pr.bottom, box.top + box.height);
        var cv = S.glass, ctx = S.gctx;
        var dw = Math.max(24, Math.min(240, Math.round(pr.width / 5)));
        var dh = Math.max(18, Math.min(170, Math.round(pr.height / 5)));
        if (cv.width !== dw || cv.height !== dh) { cv.width = dw; cv.height = dh; }
        ctx.clearRect(0, 0, dw, dh);
        ctx.fillStyle = '#07090c';                            // 画面之外（黑边）用近黑，和视频黑边一致
        ctx.fillRect(0, 0, dw, dh);
        if (r > l + 1 && b > t + 1) {
          // 交集在面板内的相对位置 → 小 canvas 里的目标矩形
          var dx = (l - pr.left) / pr.width * dw, dy = (t - pr.top) / pr.height * dh;
          var dW = (r - l) / pr.width * dw, dH = (b - t) / pr.height * dh;
          // 页面坐标 → 采集坐标（toScreen 已经处理了缩放/铺满/采集矩形）→ 再换算成流尺寸
          var p0 = toScreen(l, t), p1 = toScreen(r, b);
          var cap = null;
          try { cap = state.rect || PA_LAST_SRC || null; } catch (e2) { cap = null; }
          var kx = (cap && cap.w) ? (sw / cap.w) : 1, ky = (cap && cap.h) ? (sh / cap.h) : 1;
          var sx = Math.max(0, Math.min(sw - 1, p0.x * kx));
          var sy = Math.max(0, Math.min(sh - 1, p0.y * ky));
          var sW = (p1.x - p0.x) * kx, sH = (p1.y - p0.y) * ky;
          sW = Math.max(1, Math.min(sw - sx, sW));
          sH = Math.max(1, Math.min(sh - sy, sH));
          try { ctx.drawImage(src, sx, sy, sW, sH, dx, dy, Math.max(1, dW), Math.max(1, dH)); } catch (e3) { }
        }
        // 取样判空（只判一次有效内容）：有的设备 drawImage(硬件解码视频) 会返回全黑。
        // 那种情况下切到自绘反而把面板变成黑板 → 先数失败次数，满 20 次（约 2 秒）就降级成"雾面"（真半透明），
        // 但**继续每帧尝试** —— 画面后来能读了就自动切回自绘（本仓规矩：瞬时故障不许判死）。
        if (!S.glassOn) {
          var gotContent = false;
          try {
            var dd = ctx.getImageData(0, 0, dw, dh).data;
            for (var i2 = 0; i2 < dd.length; i2 += 4 * 31) {
              if (Math.abs(dd[i2] - 7) > 8 || Math.abs(dd[i2 + 1] - 9) > 8 || Math.abs(dd[i2 + 2] - 12) > 8) { gotContent = true; break; }
            }
          } catch (e6) { gotContent = true; }     // 读不到像素（被污染等）就别挡功能
          if (!gotContent) {
            S.glassFail = (S.glassFail || 0) + 1;
            if (S.glassFail >= 20 && !S.mediaFail) {
              S.mediaFail = true;
              try { S.el.classList.add('noblur'); } catch (e7) { }
              padApplyAlpha();
              try { if (S.paintRender) S.paintRender(); } catch (e8) { }
            }
            return;
          }
          S.glassFail = 0;
          S.mediaFail = false;
          S.glassOn = true;
          try { S.el.classList.add('glass-on'); } catch (e9a) { }
          try { S.el.classList.remove('noblur'); } catch (e9) { }
          padApplyAlpha();
          try { if (S.paintRender) S.paintRender(); } catch (e10) { }
        }
      } catch (e) { }
    }
    function padRipple(cx, cy) {
      try {
        if (!S.rip || !S.body) return;
        var r = S.body.getBoundingClientRect();
        S.rip.style.left = Math.round(cx - r.left) + 'px';
        S.rip.style.top = Math.round(cy - r.top) + 'px';
        S.rip.classList.remove('go');
        void S.rip.offsetWidth;              // 强制回流，让同一个动画能重放
        S.rip.classList.add('go');
      } catch (eP) { }
    }
    // 任何异常收尾（切后台/来电话/全屏切换吞掉 pointerup）都必须把按下的键抬起来，
    // 否则电脑上会一直按着左键 —— 用户看到的是"什么都点不动了"。
    function padReleaseAll() {
      try {
        if (S.holdTimer) { clearTimeout(S.holdTimer); S.holdTimer = 0; }
        if (S.holding) { S.holding = false; try { queue({ t: 'up', b: 0 }); } catch (e0) { } }
        if (S.el) { try { S.el.classList.remove('pad-drag'); } catch (e1) { } }
        S.ptrs = {}; S.order = []; S.mode = 'idle'; S.wheelAcc = 0; S.twoMoved = 0;
      } catch (e2) { }
    }

    // ---- 光标归属：相对位移必须有"看得见的电脑光标" ----------------------------
    function padCursorTake() {
      try {
        if (S.prevReal === null) S.prevReal = !!(window.__paExp && window.__paExp.real);
        if (window.__paExp) window.__paExp.real = true;
        document.body.classList.add('mouse-real', 'expNoDot');
      } catch (eC) { }
    }
    function padCursorGive() {
      try {
        if (window.__paExp && S.prevReal !== null) window.__paExp.real = !!S.prevReal;
        S.prevReal = null;
        // 交还给用户原本的选择：走统一出口重算（黄点 / 真光标 / 游戏模式都由它决定，
        // 这里绝不自己加减那三个类，否则会留下"两个光标"或"一个都没有"的残留）
        if (window.__paApplyCursorUI) window.__paApplyCursorUI();
      } catch (eC2) { }
    }

    // ---- DOM（懒创建：没用过这个功能的人，页面上不多一个节点）------------------
    function build() {
      if (S.el) return S.el;
      var el = document.createElement('div');
      el.id = 'paPad';
      el.setAttribute('role', 'group');
      el.setAttribute('aria-label', '虚拟触控板');
      if (!S.blurOk) el.classList.add('noblur');     // 兜底：连自绘都还没画出来时，别退成白墙
      // 自绘毛玻璃的画布（最底层）
      var glass = document.createElement('canvas');
      glass.id = 'paPadGlass';
      el.appendChild(glass);
      S.glass = glass;
      try { S.gctx = glass.getContext('2d'); } catch (eG2) { S.gctx = null; }
      var grab = document.createElement('div');
      grab.id = 'paPadGrab';
      grab.title = '按住拖动，移动整块面板';
      el.appendChild(grab);
      var gear = document.createElement('button');
      gear.id = 'paPadS'; gear.type = 'button'; gear.textContent = '⚙';
      gear.title = '触控板设置：灵敏度 / 透明度 / 恢复默认';
      el.appendChild(gear);
      var xx = document.createElement('button');
      xx.id = 'paPadX'; xx.type = 'button'; xx.textContent = '✕';
      xx.title = '收起触控板';
      el.appendChild(xx);
      var body = document.createElement('div');
      body.id = 'paPadBody';
      el.appendChild(body);
      var hint = document.createElement('div');
      hint.id = 'paPadHint';
      hint.textContent = '滑动移光标 · 轻点=左键 · 两指滑=滚轮 · 两指轻点=右键';
      body.appendChild(hint);
      var rip = document.createElement('div');
      rip.id = 'paPadRipple';
      body.appendChild(rip);
      var corner = document.createElement('div');
      corner.id = 'paPadCorner';
      corner.title = '按住拖动，改大小（右下）';
      el.appendChild(corner);
      // 2026-11-27（用户要求）：左下角也来一个拉伸角 —— 面板贴右边放的时候，用左手就能拉宽
      var cornerL = document.createElement('div');
      cornerL.id = 'paPadCornerL';
      cornerL.title = '按住拖动，改大小（左下）';
      el.appendChild(cornerL);
      // 设置页：盖在触摸面上（#paPadSet 不是 #paPadBody 的子节点 → 调参数时不会顺手推光标）
      var set = document.createElement('div');
      set.id = 'paPadSet';
      el.appendChild(set);
      document.body.appendChild(el);
      S.el = el; S.body = body; S.rip = rip; S.hint = hint; S.set = set; S.gear = gear;

      function makeRow(label) {
        var r = document.createElement('div');
        r.className = 'padRow';
        var lb = document.createElement('span');
        lb.className = 'padLbl'; lb.textContent = label;
        var mi = document.createElement('button');
        mi.type = 'button'; mi.className = 'padStep'; mi.textContent = '−'; mi.title = '减少';
        var va = document.createElement('span');
        va.className = 'padVal';
        var pl = document.createElement('button');
        pl.type = 'button'; pl.className = 'padStep'; pl.textContent = '＋'; pl.title = '增加';
        r.appendChild(lb); r.appendChild(mi); r.appendChild(va); r.appendChild(pl);
        set.appendChild(r);
        return { minus: mi, plus: pl, val: va };
      }
      S.rowSens = makeRow('灵敏度');
      S.rowAlpha = makeRow('透明度');
      var setNote = document.createElement('div');
      setNote.className = 'padSetNote';
      setNote.textContent = '灵敏度越大，同样的手指位移推得越远（和 Windows 的“提高指针精确度”叠加）。'
        + '透明度是这块白玻璃的不透明程度，压暗画面时调高一点更清爽。';
      set.appendChild(setNote);
      // 渲染模式自述：真机上"看起来不透明"只有一个原因 —— 这台 WebView 没有背景模糊。
      // 把它写在设置里，以后谁看着不对都能一眼知道是设备能力还是参数问题。
      var setRender = document.createElement('div');
      setRender.className = 'padSetNote';
      set.appendChild(setRender);
      S.setRender = setRender;
      S.paintRender = function () {
        try {
          if (!S.setRender) return;
          S.setRender.textContent = S.glassOn
            ? '渲染：自绘毛玻璃（页面自己模糊面板底下的画面，不依赖 WebView 的 backdrop-filter）'
            : (S.mediaFail
              ? '渲染：雾面（这台设备读不到画面帧，做不了模糊；已自动改成真半透明）'
              : (S.blurOk
                ? '渲染：浏览器毛玻璃（还没拿到画面帧，先按 CSS 显示；拿到后自动切成自绘）'
                : '渲染：雾面（还没拿到画面帧）'));
        } catch (ePR) { }
      };
      S.paintRender();
      var reset = document.createElement('button');
      reset.type = 'button'; reset.className = 'padReset';
      reset.textContent = '恢复默认（大小 / 位置 / 灵敏度 / 透明度）';
      set.appendChild(reset);

      function paintSettings() {
        try {
          if (S.rowSens) S.rowSens.val.textContent = S.sens.toFixed(1) + '×';
          if (S.rowAlpha) S.rowAlpha.val.textContent = Math.round(S.alpha * 100) + '%';
        } catch (ePS) { }
      }
      S.paintSettings = paintSettings;
      S.setSettings = function (on) {
        try {
          if (set) set.classList.toggle('on', !!on);
          if (gear) gear.classList.toggle('on', !!on);
          if (on) { paintSettings(); if (S.hint) S.hint.style.opacity = '0'; }
        } catch (eSS) { }
      };

      xx.addEventListener('pointerdown', function (e) { e.stopPropagation(); });
      xx.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); padClose(); });
      gear.addEventListener('pointerdown', function (e) { e.stopPropagation(); });
      gear.addEventListener('click', function (e) {
        e.preventDefault(); e.stopPropagation();
        S.setSettings(!set.classList.contains('on'));
      });
      // 步进按钮：每次一小格，边界钳住并立即落盘（下次进页面还是这个手感）
      function stepSens(d) {
        var v = Math.round((S.sens + d) * 10) / 10;
        S.sens = Math.max(0.6, Math.min(3, v));
        try { localStorage.setItem(KEY_SENS, String(S.sens)); } catch (e1) { }
        paintSettings();
      }
      function stepAlpha(d) {
        var v = Math.round((S.alpha + d) * 100) / 100;
        S.alpha = Math.max(0.40, Math.min(0.94, v));
        try { localStorage.setItem(KEY_ALPHA, String(S.alpha)); } catch (e2) { }
        padApplyAlpha(); paintSettings();
      }
      S.rowSens.minus.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); stepSens(-0.2); });
      S.rowSens.plus.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); stepSens(0.2); });
      S.rowAlpha.minus.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); stepAlpha(-0.06); });
      S.rowAlpha.plus.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); stepAlpha(0.06); });
      reset.addEventListener('pointerdown', function (e) { e.stopPropagation(); });
      reset.addEventListener('click', function (e) {
        e.preventDefault(); e.stopPropagation();
        S.rect = defaultRect(); applyRect(); rectSave();
        S.sens = 1.6; S.alpha = 0.55;          // 与 CSS 里的默认值 / 状态初值保持一致，别三处各写一个数
        try { localStorage.setItem(KEY_SENS, '1.6'); localStorage.setItem(KEY_ALPHA, '0.55'); } catch (e3) { }
        padApplyAlpha(); paintSettings();
        padNote('触控板已恢复默认（大小/位置/灵敏度/透明度）', 1800);
      });

      // ---- 拖动移动 / 右下角、左下角改大小（走 pointer capture，手指滑出面板也跟得住）----
      function geom(e, kind) {
        e.preventDefault(); e.stopPropagation();
        var tgt = (kind === 'move') ? grab : ((kind === 'resizeL') ? cornerL : corner);
        var g = { kind: kind, id: e.pointerId, x: e.clientX, y: e.clientY,
                  x0: S.rect.x, y0: S.rect.y, w0: S.rect.w, h0: S.rect.h };
        try { tgt.setPointerCapture(e.pointerId); } catch (eG0) { }
        var mv = function (ev) {
          if (ev.pointerId !== g.id) return;
          ev.preventDefault(); ev.stopPropagation();
          var dx = ev.clientX - g.x, dy = ev.clientY - g.y;
          if (g.kind === 'move') { S.rect.x = g.x0 + dx; S.rect.y = g.y0 + dy; }
          else if (g.kind === 'resizeL') {
            // 左下角：右边固定，向左拉宽（宽度到下限后 x 也不再往外跑，避免“拉不动但整块在飘”）
            var nw = Math.max(150, g.w0 - dx);
            S.rect.x = g.x0 + (g.w0 - nw);
            S.rect.w = nw;
            S.rect.h = Math.max(100, g.h0 + dy);
          } else { S.rect.w = Math.max(150, g.w0 + dx); S.rect.h = Math.max(100, g.h0 + dy); }
          clampRect(S.rect); applyRect();
        };
        var up = function (ev) {
          if (ev && ev.pointerId !== g.id) return;
          try { tgt.removeEventListener('pointermove', mv); } catch (eG1) { }
          try { tgt.removeEventListener('pointerup', up); } catch (eG2) { }
          try { tgt.removeEventListener('pointercancel', up); } catch (eG3) { }
          try { tgt.releasePointerCapture(g.id); } catch (eG4) { }
          rectSave();
        };
        tgt.addEventListener('pointermove', mv);
        tgt.addEventListener('pointerup', up);
        tgt.addEventListener('pointercancel', up);
      }
      grab.addEventListener('pointerdown', function (e) { geom(e, 'move'); });
      corner.addEventListener('pointerdown', function (e) { geom(e, 'resize'); });
      cornerL.addEventListener('pointerdown', function (e) { geom(e, 'resizeL'); });

      // ---- 触摸面：这一块才是"触控板" ------------------------------------------
      body.addEventListener('pointerdown', function (e) {
        e.preventDefault(); e.stopPropagation();
        if (!state.control) { padNote('控制已关闭：先点工具条的「控制」再操作', 2000); return; }
        padCursorTake();                        // 每次手势起点都重新确认光标归属（被别处改回来也能自愈）
        var id = e.pointerId;
        if (!S.ptrs[id]) {
          // 2026-11-27：WebView 对**一次**触摸会派发两套完整的 pointerdown/up（见 __tapDbg 那段）。
          // 若第二套换了 pointerId，这里会被误判成"两指落下"→ 一次轻点变成右键。
          // 判据：距第一个手指按下 <60ms 且位置差 <=6px —— 真人两根手指不可能贴得这么近。
          var lastId = S.order.length ? S.order[S.order.length - 1] : 0;
          var lp = lastId ? S.ptrs[lastId] : null;
          if (lp && (Date.now() - S.startAt) < 60
              && Math.abs(e.clientX - lp.x) <= 6 && Math.abs(e.clientY - lp.y) <= 6) {
            S.stat.dup++;
            return;
          }
          S.ptrs[id] = { x: e.clientX, y: e.clientY };
          S.order.push(id);
        }
        try { body.setPointerCapture(id); } catch (eP0) { }
        var n = S.order.length;
        if (n === 1) {
          S.mode = 'one';
          S.lastX = e.clientX; S.lastY = e.clientY;
          S.startAt = Date.now(); S.moveDist = 0; S.holding = false;
          if (S.hint) S.hint.style.opacity = '0';   // 用过一次就把提示让开，别一直挡着
          S.holdTimer = setTimeout(function () {
            S.holdTimer = 0;
            if (S.mode !== 'one' || S.holding || S.moveDist > 6) return;
            // 长按不动 = 按下左键：接下来移动就是拖拽（窗口、选框、滑块）
            S.holding = true; S.stat.hold++;
            queue({ t: 'down', b: 0 });
            try { buzz(18); } catch (eB) { }
            try { el.classList.add('pad-drag'); } catch (eB2) { }
          }, 340);
        } else if (n === 2) {
          if (S.holdTimer) { clearTimeout(S.holdTimer); S.holdTimer = 0; }
          // 正在拖拽时第二根手指进来：先把左键松开，别出现"一边滚一边还按着"
          if (S.holding) {
            S.holding = false;
            try { queue({ t: 'up', b: 0 }); } catch (eU0) { }
            try { el.classList.remove('pad-drag'); } catch (eU1) { }
          }
          S.mode = 'two';
          S.twoAt = Date.now(); S.twoMoved = 0; S.wheelAcc = 0;
          S.twoLastY = (S.ptrs[S.order[0]].y + S.ptrs[S.order[1]].y) / 2;
        }
      }, { passive: false });

      body.addEventListener('pointermove', function (e) {
        var p = S.ptrs[e.pointerId];
        if (!p) return;
        e.preventDefault(); e.stopPropagation();
        if (S.mode === 'two' && S.order.length >= 2) {
          p.x = e.clientX; p.y = e.clientY;
          var avg = (S.ptrs[S.order[0]].y + S.ptrs[S.order[1]].y) / 2;
          var dy0 = avg - S.twoLastY;
          S.twoLastY = avg;
          S.twoMoved += Math.abs(dy0);
          if (S.twoMoved > 8) {
            S.wheelAcc += -dy0;                 // 手指上滑 = 往上滚（与画面双指滚动同一套符号）
            var stp = Math.trunc(S.wheelAcc / 18);
            if (stp) { S.wheelAcc -= stp * 18; queue({ t: 'wheel', d: stp }); S.stat.wheel++; }
          }
          return;
        }
        if (S.mode !== 'one' || S.order[0] !== e.pointerId) return;
        var dx = e.clientX - S.lastX, dy = e.clientY - S.lastY;
        S.lastX = e.clientX; S.lastY = e.clientY;
        if (!dx && !dy) return;
        S.moveDist += Math.abs(dx) + Math.abs(dy);
        if (S.moveDist > 6 && S.holdTimer) { clearTimeout(S.holdTimer); S.holdTimer = 0; }
        paQueueRel(dx, dy, S.sens);
        S.stat.mm++;
      }, { passive: false });

      function padEnd(e, cancelled) {
        // 认不出的 pointerId = WebView 重复派发的第二套抬起：直接忽略，
        // 否则同一根手指会被算两次点击（电脑上就是"点一下变双击"）。
        if (!S.ptrs[e.pointerId]) return;
        var wasTwo = (S.mode === 'two');
        var wasOne = (S.mode === 'one');
        delete S.ptrs[e.pointerId];
        var k = S.order.indexOf(e.pointerId);
        if (k >= 0) S.order.splice(k, 1);
        if (S.holdTimer) { clearTimeout(S.holdTimer); S.holdTimer = 0; }
        if (cancelled) { padReleaseAll(); return; }
        if (wasTwo) {
          if (S.order.length === 0) {
            var dur = Date.now() - S.twoAt;
            if (S.twoMoved <= 8 && dur < 420) {
              queue({ t: 'click', b: 1, n: 1 });     // 两指轻点 = 右键（笔记本触摸板的通用语义）
              S.stat.right++;
              try { buzz(12); } catch (eR) { }
              padRipple(e.clientX, e.clientY);
            }
            S.mode = 'idle'; S.wheelAcc = 0; S.twoMoved = 0;
          }
          return;
        }
        if (!wasOne) return;
        S.mode = 'idle';
        if (S.holding) {
          S.holding = false;
          try { queue({ t: 'up', b: 0 }); } catch (eU2) { }
          try { el.classList.remove('pad-drag'); } catch (eU3) { }
          S.lastTapAt = 0;
          return;
        }
        if (S.moveDist > 6) return;                  // 滑过头了：这是在移光标，不是点击
        var now = Date.now();
        var dbl = (now - S.lastTapAt) < 320;
        S.lastTapAt = dbl ? 0 : now;
        queue({ t: 'click', b: 0, n: dbl ? 2 : 1 }); // 快速两次轻点 = 双击（系统不用自己去猜）
        S.stat.click++;
        try { buzz(10); } catch (eB3) { }
        padRipple(e.clientX, e.clientY);
      }
      body.addEventListener('pointerup', function (e) { e.stopPropagation(); padEnd(e, false); });
      body.addEventListener('pointercancel', function (e) { e.stopPropagation(); padEnd(e, true); });

      try {
        window.addEventListener('blur', padReleaseAll);
        document.addEventListener('visibilitychange', function () { if (document.hidden) padReleaseAll(); });
      } catch (eW) { }
      return el;
    }

    // ---- 开 / 关 --------------------------------------------------------------
    var btn = null;
    try { btn = document.getElementById('padBtn'); } catch (eBtn) { }
    function paintBtn() {
      try {
        if (!btn) return;
        btn.classList.toggle('on', !!S.on);
        btn.textContent = S.on ? '触控板 ✓' : '触控板';
      } catch (ePB) { }
    }
    function padOpen() {
      build();
      S.rect = rectLoad();
      applyRect();
      padApplyAlpha();                     // 用户上次调的透明度
      if (S.setSettings) S.setSettings(false);   // 每次打开都先给"触摸面"，不要停在设置页
      S.el.classList.add('on');
      S.on = true;
      padCursorTake();
      padReleaseAll();
      paintBtn();
      padGlassStart();          // 自绘毛玻璃：开面板才开始画，关掉立刻停
      padGlassSoon();
      try {
        if (S.hint) {
          S.hint.style.opacity = '1';
          if (S.hintTimer) clearTimeout(S.hintTimer);
          S.hintTimer = setTimeout(function () { if (S.hint) S.hint.style.opacity = '0'; }, 3200);
        }
      } catch (eO1) { }
    }
    function padClose() {
      padReleaseAll();
      padGlassStop();
      if (S.setSettings) S.setSettings(false);
      if (S.el) { try { S.el.classList.remove('on'); } catch (eX0) { } }
      S.on = false;
      padCursorGive();
      paintBtn();
    }
    function padToggle() { if (S.on) padClose(); else padOpen(); }
    window.paPadOpen = padOpen;
    window.paPadClose = padClose;
    window.paPadToggle = padToggle;

    if (btn) {
      // 2026-11-28（用户：「还原出来」）：电脑浏览器**也显示「触控板」**。
      // 原来这里在 IS_DESKTOP 时把它藏了（理由：电脑有真鼠标）。用户要求网页版该有的都要有，
      // 所以恢复；电脑上用触控板等于拖自己这台电脑的光标，仍可用、只是没必要。
      btn.addEventListener('click', function (e) {
        e.preventDefault(); e.stopPropagation();
        padToggle();
        if (S.on) padNote('触控板已打开：面板内滑动＝移光标，两指滑＝滚轮，两指轻点＝右键（拖顶部横条移动、拖右下角改大小）', 4200);
      });
    }
    // 旋转/改窗口大小：把面板夹回可见区域（别让它跑到屏幕外）
    try {
      var _onResize = function () { if (!S.on) return; clampRect(S.rect); applyRect(); };
      window.addEventListener('resize', _onResize);
      window.addEventListener('orientationchange', _onResize);
    } catch (eRz) { }
    // 2026-11-27（用户真机反馈："这个触摸屏默认不要打开"）：**不再自动恢复上次的开关状态**。
    // 每次进页面都从"没有触控板"开始，想用就点「更多 → 触控板」。
    // 位置/大小/灵敏度/透明度照样记住（那是偏好，不是"要不要显示"）。
    // 顺手把老版本可能留下的 paPadOn 清掉，免得以后又被谁读回去。
    try { localStorage.removeItem('paPadOn'); } catch (eClr) { }
  } catch (eAll) {
    try { console.warn('paPad:', eAll); } catch (eL) { }
  }
})();

// ---- 输入：坐标换算 --------------------------------------------------------
const media = () => (state.mode === 'h264' && h264.canvas) ? h264.canvas : (isVideoMode() ? vid : img);

// 2026-11-17（输入延迟阶段 0）：**stage 矩形按帧缓存**。
// 原来 contentBox()/toScreen() 每次 pointermove 都调 stage.getBoundingClientRect() ——
// 这是强制同步布局（forced layout）：只要两次读之间页面改过任何样式（HUD、光标点、缩放），
// 浏览器就得重排一次，手机上实测每次 2~10ms，直接算进"手到画面动"的延迟里。
// 缓存策略：同一帧内复用（16ms），并在真正会改变布局的事件上失效（尺寸/旋转/滚动/缩放）。
var __paBoxCache = null, __paBoxAt = 0, __paBoxDirty = true;
function paBoxDirty() { __paBoxCache = null; __paBoxDirty = true; }
function stageRect() {
  var now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  if (__paBoxCache && !__paBoxDirty && (now - __paBoxAt) < 16) return __paBoxCache;
  var r = stage.getBoundingClientRect();
  __paBoxCache = r; __paBoxAt = now; __paBoxDirty = false;
  return r;
}
// 2026-11-19（用户要求：按画面大小实时改变按钮比例）：UI 缩放系数。
// 参照点 = 这块平板的实际观感（现在"比例比较好"），即 1280x640 左右为 1.0；
// 更小的手机自动缩小（下限 0.78，再小就点不准），更大屏/桌面自动放大（上限 1.45）。
// 只用 min 维度算，横竖屏切换都稳定；用 requestAnimationFrame 合并高频 resize。
function paApplyUiScale() {
  try {
    var w = window.innerWidth || 0, h = window.innerHeight || 0;
    if (!(w > 0 && h > 0)) return;
    var s = Math.min(w / 1280, h / 640);
    s = Math.max(0.78, Math.min(1.45, s));
    s = Math.round(s * 100) / 100;
    // 用**当前真实的 CSS 值**比较（不要只比内存缓存）：外部若改过 --uis，这里能自己纠正回来。
    var cur = document.documentElement.style.getPropertyValue('--uis');
    if (cur && Math.abs(parseFloat(cur) - s) < 0.005) return;
    window.__paUis = s;
    document.documentElement.style.setProperty('--uis', String(s));
    try { window.dispatchEvent(new Event('pa-ui-scale')); } catch (e) { }
  } catch (e) { }
}
try {
  var __uisRaf = 0;
  var __uisSoon = function () {
    if (__uisRaf) return;
    __uisRaf = (window.requestAnimationFrame || function (f) { return setTimeout(f, 16); })(function () {
      __uisRaf = 0; paApplyUiScale();
    });
  };
  paApplyUiScale();
  window.addEventListener('resize', __uisSoon, true);
  window.addEventListener('orientationchange', __uisSoon, true);
  if (window.visualViewport) window.visualViewport.addEventListener('resize', __uisSoon, { passive: true });
} catch (e) { }

try {
  window.addEventListener('resize', paBoxDirty, true);
  window.addEventListener('orientationchange', paBoxDirty, true);
  window.addEventListener('scroll', paBoxDirty, true);
  // 2026-11-20：进出全屏会改布局但**不一定**触发 resize（WebView 里实测不发），
  // 不这里失效一下，stageRect 会拿旧盒子算一小会儿 → 全屏瞬间点哪儿都偏。
  document.addEventListener('fullscreenchange', paBoxDirty, true);
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', paBoxDirty, { passive: true });
    window.visualViewport.addEventListener('scroll', paBoxDirty, { passive: true });
  }
} catch (e) { }

// 2026-11-18（用户要求"铺满"）：显示模式开关。
// false = contain（画面完整显示，比例不符时留黑边）—— 默认，平板用它正好零黑边。
// true  = cover（画面放大填满整屏，超出部分被裁）—— 手机 21.8:9 这类宽屏用它才不留黑边。
// **坐标映射全部经过 contentBox()**，所以只要这里跟着改，toScreen/toPage 正反向自动同步。
// 2026-11-20：var paFill 的声明已上移到全屏 IIFE 之前（原来的声明点会把全屏状态重置掉），此处不再重复声明。

function contentBox() {
  // 用 stage 的矩形，而不是 el.getBoundingClientRect()：
  // 画面缩放时 el 带着 CSS transform，getBoundingClientRect() 会返回放大后的框，
  // 再把指针坐标反算回未缩放坐标就会二次缩放，点哪都偏。stage 不受 transform 影响。
  const r = stageRect();
  const _vs = videoSourceSize();
  const nw = _vs.w;
  const nh = _vs.h;
  if (!nw || !nh || !r.width || !r.height) return r;
  // 铺满用 max（cover：铺满屏幕，超出的裁掉）；完整用 min（contain：都看得到，留黑边）。
  // 2026-11-20：几何只认 paFitMode()。paFill 现在只表示"全屏中"（UI 状态），
  // 绝不能再决定 cover/contain —— 否则全屏时渲染 contain、坐标按 cover 算，边缘偏到离谱。
  const scale = (paFitMode() === 'cover')
    ? Math.max(r.width / nw, r.height / nh)
    : Math.min(r.width / nw, r.height / nh);
  const w = nw * scale, h = nh * scale;
  return { left: r.left + (r.width - w) / 2, top: r.top + (r.height - h) / 2, width: w, height: h };
}

// 浏览器缩放/移动端双指缩放时，事件坐标是"视觉视口"的 CSS px，
// 而 getBoundingClientRect() 给的是"布局视口"坐标，两者差一个 scale + 偏移。
// 这里统一换算成布局视口坐标，后面的映射就与缩放无关了。
function layoutPoint(cx, cy) {
  // 2026-11-20 修（"点哪儿都偏 2/3"）：**不要再拿 visualViewport.scale 换算**。
  // 页面 meta 是 width=device-width,maximum-scale=1（原生缩放已禁用），但 App 的 WebView
  // 开了 setUseWideViewPort(true) + setLoadWithOverviewMode(true)，实测**会**把
  // visualViewport.scale 报成 1.5（= 屏幕 2560 / 布局 1707），这时再除一次就是双重缩放：
  // 平板点 (1280,800) -> 电脑收到 (853,533)，正好 x2/3（三点标定实测，误差 <1px）。
  // 指针的 clientX/clientY 与 getBoundingClientRect() 本来就在同一个空间（CSS 布局 px），
  // 直接恒等返回即可；页面自己的放大走 CSS transform（view.scale），与这里无关。
  return { x: cx, y: cy };
}

function toScreen(cx, cy) {
  // 2026-11-16 修二：view.scale 是内存态，画面可能早就没缩放了（重连/尺寸变化后 transform 被清掉），
  // 此时仍按 view.scale 反算会让「点哪都偏」——实测平板偏 1.5 倍。用 stage 的实际缩放做校验，
  // 只有当它和 view.scale 一致时才反算，否则把缩放状态归位。
  if (view.scale !== 1) {
    // 2026-11-21（用户实测「放大之后触屏有问题」）：原来这里的"缩放状态自检"拿 stage 量缩放比，
    // 但 CSS transform 是加在 img/vid/canvas 上的 → stage 从不变形 → realScale 恒为 1 →
    // 只要放大就判定"状态失效"，把 view.scale 重置成 1（却没清 transform）→ 坐标按未放大算，
    // 画面却是放大的 = 点哪都偏（离中心越远越偏）。修：量 **media 元素**的真实缩放。
    const _el = media();
    const _b = _el ? _el.getBoundingClientRect() : null;
    const realScale = (_el && _el.offsetWidth && _b) ? (_b.width / _el.offsetWidth) : 1;
    const _cb = contentBox();
    if (Math.abs(realScale - view.scale) > 0.02) {
      view.scale = 1; view.tx = 0; view.ty = 0;
      try { applyView(); } catch (e) { }     // 状态归位时**必须**把 DOM 的 transform 也清掉
    } else {
      cx = _cb.left + (cx - _cb.left - view.tx) / view.scale;
      cy = _cb.top + (cy - _cb.top - view.ty) / view.scale;
    }
  }
  const box = contentBox();
  // 2026-11-16 修：state.rect 缺失时**绝不能**直接拿流尺寸当坐标空间 —— 服务端是按
  // 「采集坐标」注入的，流是缩放后的（实测 1600 流 + 2560 采集 => 触控整体偏 1.6 倍）。
  // 回退顺序：上次成功的采集矩形 → 显示器矩形（/sources 给的，同样是采集坐标）→ 流尺寸（最后兜底）。
  let src = state.rect || PA_LAST_SRC;
  if (!src && state.monitors && state.monitors[0]) {
    const _mo = state.monitors[0];
    src = { x: 0, y: 0, w: _mo.w, h: _mo.h };
  }
  let fx = (cx - box.left) / box.width, fy = (cy - box.top) / box.height;
  fx = Math.min(1, Math.max(0, fx)); fy = Math.min(1, Math.max(0, fy));
  if (!src) {
    const _vs2 = videoSourceSize();
    return { x: Math.round(fx * _vs2.w), y: Math.round(fy * _vs2.h) };
  }
  return { x: Math.round(src.x + fx * src.w), y: Math.round(src.y + fy * src.h) };
}

// 屏幕物理坐标 -> 页面坐标（抓屏来源矩形 + object-fit contain 的黑边都要算进去）
function toPage(sx, sy) {
  const box = contentBox();
  const src = state.rect;
  const _vs2 = videoSourceSize();
  const nw = _vs2.w;
  const nh = _vs2.h;
  let fx, fy;
  if (src && src.w > 0 && src.h > 0) { fx = (sx - src.x) / src.w; fy = (sy - src.y) / src.h; }
  else { fx = sx / nw; fy = sy / nh; }
  let x = box.left + fx * box.width, y = box.top + fy * box.height;
  // 画面缩放后，远程光标/黄点落在放大后的显示位置
  if (view.scale !== 1) {
    // 与 toScreen/viewApplyGesture 用同一个原点（contentBox 左上角），否则远程光标会落在偏位处
    x = box.left + view.tx + (x - box.left) * view.scale;
    y = box.top + view.ty + (y - box.top) * view.scale;
  }
  return { x: x, y: y };
}


let dotHideTimer = null;
function scheduleDotHide() {
  if (dotHideTimer) clearTimeout(dotHideTimer);
  dotHideTimer = setTimeout(function () {
    // 手指还按着（拖动中/长按）就不算"无操作"，推迟隐藏
    try {
      if ((typeof ptr !== 'undefined' && ptr && !ptr.up) || viewPan) { scheduleDotHide(); return; }
    } catch (e) { }
    try { dot.style.display = 'none'; } catch (e) { }
    const mc = document.getElementById('mcur');
    if (mc) mc.style.display = 'none';
  }, 5000);
}
function showDot(x, y) {
  const r = stageRect();
  dot.style.left = (x - r.left) + 'px';
  dot.style.top = (y - r.top) + 'px';
  dot.style.display = 'block';
  scheduleDotHide();
}
function ripple(x, y) {
  const r = stageRect();
  const d = document.createElement('div');
  d.className = 'ripple';
  d.style.left = (x - r.left) + 'px';
  d.style.top = (y - r.top) + 'px';
  stage.appendChild(d);
  setTimeout(() => d.remove(), 450);
}

// ===== 2026-11-09：长按进度环 =====
// 长按 550ms 才触发右键，这 0.55 秒里原来屏幕上什么都没有，用户会以为没按到而提前松手。
// 现在按住时在按点画一个转满的圆弧；转满变绿 = 右键已触发。
// 用 requestAnimationFrame 驱动（用户正按着屏幕＝页面在前台）；万一 rAF 被节流，
// 圆环会停在起点——但右键该触发还是触发，只是少了个视觉反馈，不影响功能。
const PA_LONG_MS = 550;
const PA_ARC_LEN = 94.25;   // 2 * PI * r(15)
let paLongRing = null;
function startLongRing(x, y) {
  try {
    stopLongRing(false);
    const r = stage.getBoundingClientRect();
    const d = document.createElement('div');
    d.className = 'paRing';
    d.style.left = (x - r.left) + 'px';
    d.style.top = (y - r.top) + 'px';
    d.innerHTML = '<svg viewBox="0 0 36 36">'
      + '<circle cx="18" cy="18" r="15" fill="none" stroke="rgba(53,214,196,.25)" stroke-width="2.5"></circle>'
      + '<circle class="paRingArc" cx="18" cy="18" r="15" fill="none" stroke="#35D6C4" stroke-width="2.5"'
      + ' stroke-linecap="round" transform="rotate(-90 18 18)"'
      + ' style="stroke-dasharray:' + PA_ARC_LEN + ';stroke-dashoffset:' + PA_ARC_LEN + '"></circle>'
      + '</svg>';
    stage.appendChild(d);
    const arc = d.querySelector('.paRingArc');
    const ring = { el: d, arc: arc, t0: Date.now(), raf: 0 };
    paLongRing = ring;
    const tick = function () {
      if (paLongRing !== ring) return;
      const p = Math.min(1, (Date.now() - ring.t0) / PA_LONG_MS);
      try { arc.style.strokeDashoffset = (PA_ARC_LEN * (1 - p)).toFixed(2); } catch (e) { }
      if (p < 1) ring.raf = requestAnimationFrame(tick);
    };
    ring.raf = requestAnimationFrame(tick);
  } catch (e) { }
}
function stopLongRing(ok) {
  try {
    if (!paLongRing) return;
    const ring = paLongRing;
    paLongRing = null;
    if (ring.raf) { try { cancelAnimationFrame(ring.raf); } catch (e) { } }
    if (ok) {
      ring.el.classList.add('ok');
      setTimeout(function () { try { ring.el.remove(); } catch (e) { } }, 300);
    } else {
      try { ring.el.remove(); } catch (e) { }
    }
  } catch (e) { }
}


// 2026-11-17（输入延迟）：常驻输入 WebSocket。任何画面模式（清晰 WS / WebRTC264 / 低频画面）都用它发输入，
// 不再走每批一次 /input POST。断了自动重连；重连期间回落到 h264.ws，再不行才走 HTTP。
var paInWs = null, paInWsRetry = 0, paInWsTimer = 0;
function startInputWs() {
  try {
    // 2026-11-17（体检修复）：重连定时器必须能取消 —— 否则服务端抖动时每次 onclose 都会排一个重连，
    // 叠加起来会出现好几个并存的 socket（每条都占服务端资源，还会互相把 __paInWs 状态改乱）。
    if (paInWsTimer) { try { clearTimeout(paInWsTimer); } catch (e) { } paInWsTimer = 0; }
    if (paInWs && (paInWs.readyState === 0 || paInWs.readyState === 1)) return;
    var proto = (location.protocol === 'https:') ? 'wss:' : 'ws:';
    // 2026-11-17（活跃设备优先）：输入通道也带上 client —— 服务端据此知道"谁在真正操作"，
    // 免得一台挂着的后台标签把正在用的那台设备的自动档位拖下去。
    var _icid = (function () { try { return (typeof paClientId === 'function') ? (paClientId() || '') : ''; } catch (e) { return ''; } })();
    var s = new WebSocket(proto + '//' + location.host + '/ws-input?k=' + encodeURIComponent(KEY) + (_icid ? ('&client=' + encodeURIComponent(_icid)) : ''));
    paInWs = s;
    s.onopen = function () {
      if (paInWs !== s) return;                 // 老 socket 的迟到事件，忽略
      paInWsRetry = 0;
      try { window.__paInWs = 1; } catch (e) { }
    };
    s.onclose = function () {
      if (paInWs !== s) return;                 // 同上
      try { window.__paInWs = 0; } catch (e) { }
      var d = Math.min(5000, 400 * Math.pow(1.6, paInWsRetry++));
      paInWsTimer = setTimeout(startInputWs, d);
    };
    s.onerror = function () { };
    // 2026-11-17（延迟测量）：给输入通道加 ping/pong 往返（服务端早就支持 {t:'ping',n} → {t:'pong',n}，
    // 但页面从来没发过）。这条 RTT 就是"手机→电脑"的网络往返，输入腿的延迟基本等于它的 1/2。
    s.onmessage = function (ev) {
      try {
        if (typeof ev.data === 'string' && ev.data.indexOf('"pong"') >= 0) {
          var m = JSON.parse(ev.data);
          if (m && m.t === 'pong' && window.__paInPingAt && window.__paInPingAt.n === (m.n | 0)) {
            var rtt = performance.now() - window.__paInPingAt.t;
            window.__inRtt = window.__inRtt || [];
            window.__inRtt.push(Math.round(rtt * 10) / 10);
            if (window.__inRtt.length > 20) window.__inRtt.shift();
            window.__paInPingAt = null;
          }
        }
      } catch (e) { }
    };
    if (!window.__paInPingTimer) {
      var _pn = 0;
      window.__paInPingTimer = setInterval(function () {
        try {
          if (!paInWs || paInWs.readyState !== 1) return;
          // 2026-11-21（实测踩到）：服务端重启后，浏览器的 socket 仍显示 readyState=1（半开），
          // 输入/键盘就"发出去没人收"，页面看不出来。这里用 ping/pong 做僵尸检测：8 秒没回就重建。
          if (window.__paInPingAt && (performance.now() - window.__paInPingAt.t) > 8000) {
            try { console.log('input ws: pong 超时 → 重建连接'); } catch (e0) { }
            window.__paInPingAt = null;
            try { paInWs.close(); } catch (e1) { }
            return;
          }
          if (!window.__paInPingAt) {
            window.__paInPingAt = { t: performance.now(), n: ++_pn };
            paInWs.send(JSON.stringify({ t: 'ping', n: _pn }));
          }
        } catch (e) { }
      }, 3000);
    }
  } catch (e) { }
}

// 2026-11-17：**页面一加载就连输入通道**，与画面模式无关（低频画面/WebRTC264 也必须走 WS 输入）。
try { setTimeout(function () { try { startInputWs(); } catch (e) { } }, 0); } catch (e) { }

async function postEvents(evs) {
  // ① 常驻输入通道（最快：一帧 WS，无请求头、无队头阻塞）
  try {
    if (paInWs && paInWs.readyState === 1) { paInWs.send(JSON.stringify({ t: 'in', ev: evs })); return; }
  } catch (e) { }
  // 2026-11-17（输入延迟阶段 0）：**优先复用已经在跑的视频 WebSocket（/ws-h264）**。
  // 现在每个输入批次是一次 /input POST：手机上白白多一次 HTTP 请求往返 + 请求头，
  // 走 tailnet/弱网时还要吃 TCP 慢启动与队头阻塞。这条 WS 本来就是为视频建好的、一直开着，
  // 客户端往上发一帧 {"t":"in","ev":[…] } 就能直接注入。
  // WS 不可用时（RTC 路径 / 老页面 / WS 正在重连）仍然回落到 /input，行为不变。
  try {
    var _ws = (typeof h264 !== 'undefined' && h264) ? h264.ws : null;
    if (_ws && _ws.readyState === 1) {
      _ws.send(JSON.stringify({ t: 'in', ev: evs }));
      return;
    }
  } catch (e) { }
  try {
    await fetch('/input', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ events: evs }) });
  } catch (e) { setNote('输入发送失败：' + e.message); }
}


// 2026-11-17（真机 adb 实测抓到的真凶）：平板的 WebView 对**一次**触摸会派发两套完整的
// pointerdown/pointerup，于是页面发出两个 click（同一毫秒、同一坐标）→ 电脑上就是双击。
// 这里做两件事：① 90ms 内同键、同坐标的重复 click 只发一次（真人连点至少 150ms 间隔，不会误伤）；
// ② 记录 down/up/drop 计数，随 WS 诊断上报，便于以后再确认是不是 WebView 又派发重复事件。
window.__tapDbg = window.__tapDbg || { down: 0, up: 0, drop: 0, lastClickAt: 0, lastClickX: -1, lastClickY: -1 };
function paTapDedup(ev) {
  try {
    if (!ev || ev.t !== 'click') return true;
    const d = window.__tapDbg;
    const now = Date.now();
    const sameBtn = (Number(ev.b) || 0) === 0;
    if (sameBtn && (now - d.lastClickAt) < 90) {
      d.drop++;
      return false;
    }
    d.lastClickAt = now;
    return true;
  } catch (e) { return true; }
}
let sendQueue = [], sendTimer = null, lastMoveSent = 0;
function queue(ev) {
  try { window.__paLastInputAt = Date.now(); } catch (e) { }   // 低频画面据此临时提速
  if (!paTapDedup(ev)) return;   // 2026-11-17：WebView 重复派发导致的重复点击，丢掉
  sendQueue.push(ev);
  // 点击/按下/抬起/滚轮立刻发：输入延迟优先，不再等批处理
  if (ev && (ev.t === 'click' || ev.t === 'down' || ev.t === 'up' || ev.t === 'wheel' || ev.t === 'mm')) { flushQueue(); return; }
  if (sendTimer) return;
  sendTimer = setTimeout(() => {
    sendTimer = null;
    flushQueue();
  }, 8);
}

// ============================================================================
// 逐键转发：手机/平板上接的物理键盘，按键直接注入电脑
// ----------------------------------------------------------------------------
// 背景：后端 input.cs 一直支持 {t:'key', vk, down}（SendInput 注入任意虚拟键），
// 但前端从来没发过这个类型，所以「接键盘打字进不了电脑」。这里补上 keydown/keyup 通道。
// 三个必须守住的点：
//   ① 修饰键 down/up 必须成对 —— 少了 up 电脑上会卡住 Ctrl/Shift（粘键），
//      表现为「莫名其妙全选 / 快捷键全乱」，客户只会以为电脑坏了；
//   ② 焦点在页面自己的输入框（kbtext / cmdtext）里时绝不转发；
//   ③ 认不出的物理键尽量走 text 通道兜底，别静默丢键。
// ============================================================================

// event.code（物理键位）→ Windows 虚拟键码。
// 用 code 不用 key：大小写和手机输入法都不影响，电脑那边按它自己的布局 + 我们转过去的
// Shift 状态决定打出什么字符（这正是「接键盘就能打字」该有的语义）。
const VK_BY_CODE = {
  Backspace: 0x08, Tab: 0x09, Enter: 0x0D, NumpadEnter: 0x0D, Escape: 0x1B, Space: 0x20,
  CapsLock: 0x14, ShiftLeft: 0x10, ShiftRight: 0x10, ControlLeft: 0x11, ControlRight: 0x11,
  AltLeft: 0x12, AltRight: 0x12, MetaLeft: 0x5B, MetaRight: 0x5C,
  Delete: 0x2E, Insert: 0x2D, Home: 0x24, End: 0x23, PageUp: 0x21, PageDown: 0x22,
  ArrowLeft: 0x25, ArrowUp: 0x26, ArrowRight: 0x27, ArrowDown: 0x28,
  Semicolon: 0xBA, Equal: 0xBB, Comma: 0xBC, Minus: 0xBD, Period: 0xBE, Slash: 0xBF,
  Backquote: 0xC0, BracketLeft: 0xDB, Backslash: 0xDC, BracketRight: 0xDD, Quote: 0xDE,
  NumpadAdd: 0x6B, NumpadSubtract: 0x6D, NumpadMultiply: 0x6A, NumpadDivide: 0x6F, NumpadDecimal: 0x6E
};
// 修饰键：左右各一个物理键，但 Windows 的虚拟键码是共用的（0x10/0x11/0x12），
// 所以配对要按 vk 计数，不能按 event.code 记
const VK_MOD = { 0x10: 1, 0x11: 1, 0x12: 1, 0x5B: 1, 0x5C: 1 };

function vkFromCode(code) {
  // 2026-11-07：部分安卓外接键盘不发 event.code（空串），会全部落到 text 通道；
  // 这里补一个按 event.key 名字转换的兜底，保证 Enter/Tab/方向键等特殊键仍能进电脑。
  if (!code) return 0;
  if (!code) return 0;
  if (VK_BY_CODE[code]) return VK_BY_CODE[code];
  let m = /^Key([A-Z])$/.exec(code);        // KeyA → 0x41（字母在虚拟键码上是连续的）
  if (m) return m[1].charCodeAt(0);
  m = /^Digit([0-9])$/.exec(code);          // Digit0 → 0x30
  if (m) return 0x30 + Number(m[1]);
  m = /^Numpad([0-9])$/.exec(code);         // 小键盘数字 0x60 起
  if (m) return 0x60 + Number(m[1]);
  m = /^F([1-9]|1[0-2])$/.exec(code);       // F1 → 0x70
  if (m) return 0x6F + Number(m[1]);
  return 0;
}
// 2026-11-07：外接键盘兜底——部分安卓键盘不发 event.code，只有 event.key
function vkFromKeyName(key) {
  if (!key) return 0;
  const map = {
    Enter: 0x0D, Tab: 0x09, Escape: 0x1B, Backspace: 0x08, Delete: 0x2E, Insert: 0x2D,
    ' ': 0x20, ArrowLeft: 0x25, ArrowUp: 0x26, ArrowRight: 0x27, ArrowDown: 0x28,
    Home: 0x24, End: 0x23, PageUp: 0x21, PageDown: 0x22,
    Shift: 0x10, Control: 0x11, Alt: 0x12, Meta: 0x5B,
    PrintScreen: 0x2C, ScrollLock: 0x91, Pause: 0x13, CapsLock: 0x14
  };
  if (map[key]) return map[key];
  const f = /^F([1-9]|1[0-2])$/.exec(key);
  if (f) return 0x6F + Number(f[1]);
  if (key.length === 1) {
    const c = key.toUpperCase().charCodeAt(0);
    if ((c >= 0x41 && c <= 0x5A) || (c >= 0x30 && c <= 0x39)) return c;
  }
  return 0;
}

// 焦点是否落在页面自己的输入框里。命中就绝不转发：
// 否则客户在「输入」/「命令」框里打字，字会同时敲进电脑上的窗口。
function inEditable(el) {
  if (!el || !el.tagName) return false;
  const t = el.tagName.toUpperCase();
  if (t === 'INPUT' || t === 'TEXTAREA' || t === 'SELECT') return true;
  return el.isContentEditable === true;
}

function focusStage() {
  try { stage.focus({ preventScroll: true }); } catch (e) { try { stage.focus(); } catch (e2) {} }
}
// 点完按钮后把焦点还给画面区。按钮留着焦点的话，之后按空格/回车会先"再点一次"它；
// 但如果用户正在自己的输入框里打字，就不能抢（会把手机软键盘收起来）。
function handFocusBack() {
  const ae = document.activeElement;
  if (ae && inEditable(ae)) return;
  focusStage();
}

// 现在按着哪些键：code → vk，以及 vk → 按着几个
// （左右 Shift 共用一个 vk，各按一个时不能提前发 up）
const heldByCode = new Map();
const heldVkCount = new Map();

function queueKey(vk, down) { queue({ t: 'key', vk: vk, down: down ? 1 : 0 }); }
// 立刻把待发队列推出去：页面失焦时要马上补 up，不能等 25ms 定时器（后台会被节流）
function flushQueue() {
  if (sendTimer) { clearTimeout(sendTimer); sendTimer = null; }
  if (!sendQueue.length) return;
  const evs = sendQueue;
  sendQueue = [];
  postEvents(evs);
}

// 兜底：页面失焦 / 切后台 / 被关掉时，把所有还按着的键补发 up。
// 少了这一步，用户按着 Ctrl 切走（或被通知打断），电脑上就永远卡着 Ctrl。
// 2026-11-21：APK 把"第 2 个及以后按下的鼠标键"（Android 的 ACTION_BUTTON_PRESS）从这里送进来，
// 因为它不会变成 pointerdown。和页面自身的 pointer 通路共用同一套状态与兜底逻辑。
window.__paMouseButton = function (b, down) {
  try {
    if (!paGameOn()) return;                 // 只在游戏鼠标模式下接管（其余情况仍走系统 pointer）
    var bb = Number(b) | 0;
    if (bb < 0 || bb > 2) return;
    paDbg('APK btn=' + bb + ' down=' + (down ? 1 : 0));
    if (down) {
      if (bb === 1) {
        // 2026-11-22：右键按语义分支（hold = 物理按下；toggle = 点一下保持）
        if (paGameRightToggle()) {
          if (mouseBtns.has(1)) { mouseBtns.delete(1); queue({ t: 'up', b: 1 }); }
          else { mouseBtns.add(1); queue({ t: 'down', b: 1 }); }
        } else if (!mouseBtns.has(1)) {
          mouseBtns.add(1); queue({ t: 'down', b: 1 });
        }
      } else if (!mouseBtns.has(bb)) {
        mouseBtns.add(bb); queue({ t: 'down', b: bb });
      }
    } else {
      if (bb === 1 && paGameRightToggle()) { try { flushQueue(); } catch (e0) { } return; }   // 只有开关式不受物理松开影响
      if (mouseBtns.delete(bb)) queue({ t: 'up', b: bb });
    }
    try { flushQueue(); } catch (e2) { }     // 按键事件立刻走，不攒批次
  } catch (e) { }
};

// 2026-11-21 临时诊断：鼠标按键链路（页面侧）打点。注入器会把非 cursor 的行写进 input.log。
function paDbg(s) {
  try { queue({ t: 'dbg', s: String(s).slice(0, 90) }); flushQueue(); } catch (e) { }
}

// 2026-11-21：pointer lock 诊断（用户报"安卓鼠标依旧影响操作"，要先确认锁到底有没有拿到）
try {
  document.addEventListener('pointerlockchange', function () {
    paDbg('LOCKCHG ' + (document.pointerLockElement ? 'locked' : 'free'));
    // 2026-11-23【线上事故修复】：不该锁定的时候（电脑浏览器 / 非游戏模式）立刻解锁。
    // 锁定态下光标被浏览器藏掉、坐标变成相对位移 → 用户表现为"光标没了 + 点不准 + 滚轮失效"，
    // 而页面自己没有任何退出入口（只能按 Esc 或刷新），必须自动兜底。
    try {
      if (document.pointerLockElement && (IS_DESKTOP || !paGameOn())) {
        document.exitPointerLock();
        paDbg('LOCK-AUTO-EXIT');
      } else if (document.pointerLockElement) {
        // 2026-11-23：手机外接鼠标进游戏模式后，**只有触屏能点 UI**（鼠标被锁在画面上）。
        // 给用户一个明确出口，别让它像卡死。
        try { setNote('游戏鼠标已锁定（鼠标只控制电脑画面）：按 Esc 或点屏幕退出', 6000); } catch (e2) { }
      }
    } catch (e) { }
  });
  document.addEventListener('pointerlockerror', function () { paDbg('LOCKERR'); });
  setInterval(function () {
    try { if (paGameOn()) paDbg('LOCK=' + (document.pointerLockElement ? 1 : 0)); } catch (e) { }
  }, 6000);
} catch (e) { }

function releaseAllMouseBtns(why) {
  try {
    if (!mouseBtns.size) return;
    for (const b of Array.from(mouseBtns)) { mouseBtns.delete(b); queue({ t: 'up', b: b }); }
    mouseBtnDown = -1;
    try { flushQueue(); } catch (e2) { }
    console.log('鼠标键全部抬起（' + (why || '?') + '）');
  } catch (e) { }
}

function releaseAllKeys(why) {
  if (!heldByCode.size) return;
  const vks = [];
  for (const vk of heldByCode.values()) if (vks.indexOf(vk) < 0) vks.push(vk);
  heldByCode.clear();
  heldVkCount.clear();
  for (const vk of vks) queueKey(vk, 0);   // 只补 up，绝不补 down
  flushQueue();
  if (why) console.log('keyboard: released stuck keys on ' + why);
}

let keyHintAt = 0;
function keyBlockedHint() {
  const now = Date.now();
  if (now - keyHintAt < 4000) return;
  keyHintAt = now;
  setNote('「控制」关着：键盘和触摸都不会发到电脑，先点顶栏的「控制」', 3500);
}

document.addEventListener('keydown', (e) => {
  if (inEditable(e.target)) return;                    // 在自己输入框里打字：本机输入，不转发
  if (e.isComposing || e.keyCode === 229) return;      // 手机输入法合成中，交给系统
  if (!state.control) { keyBlockedHint(); return; }    // 与鼠标一致：控制关了就不注入
  if (e.target && e.target.tagName === 'BUTTON') focusStage();   // 免得空格/回车又点一次按钮
  const vk = vkFromCode(e.code) || vkFromKeyName(e.key);
  if (vk) {
    e.preventDefault();
    if (heldByCode.has(e.code)) {
      // 长按的自动重复：注入的按键电脑那边不会自己重复，重复事件得自己转过去，
      // 否则按住退格只删一个字。修饰键不转重复。
      if (!VK_MOD[vk]) queueKey(vk, 1);
      return;
    }
    heldByCode.set(e.code, vk);
    const n = (heldVkCount.get(vk) || 0) + 1;
    heldVkCount.set(vk, n);
    if (n === 1) queueKey(vk, 1);   // 已经按着同一个 vk（另一侧 Shift）就不再发 down
    return;
  }
  // 认不出的物理键位（异形键盘 / 手机输入法给出的字符）：单个可打印字符改走 text 通道，
  // 后端用 KEYEVENTF_UNICODE 直接敲字符，不依赖电脑的键盘布局。
  // 带 Ctrl/Alt/Win 的一律不走：那是在按组合键，不能被当成字符敲进去。
  if (e.key && e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
    e.preventDefault();
    queue({ t: 'text', s: e.key });
  }
});

document.addEventListener('keyup', (e) => {
  const vk = heldByCode.get(e.code);
  if (vk === undefined) return;        // 没转发过 down 的键，绝不补发 up
  e.preventDefault();
  heldByCode.delete(e.code);
  const n = (heldVkCount.get(vk) || 1) - 1;
  if (n > 0) { heldVkCount.set(vk, n); return; }   // 还按着同一个 vk 的另一个物理键
  heldVkCount.delete(vk);
  queueKey(vk, 0);
});

// 三路兜底：窗口失焦、切到后台、页面被关掉（手机最常走的是切后台/锁屏）
window.addEventListener('blur', () => { releaseAllKeys('window blur'); releaseAllMouseBtns('window blur'); });
document.addEventListener('visibilitychange', () => { if (document.hidden) { releaseAllKeys('page hidden'); releaseAllMouseBtns('page hidden'); } });
window.addEventListener('pagehide', () => { releaseAllKeys('page hide'); releaseAllMouseBtns('page hide'); });
try { window.addEventListener('pointercancel', () => { releaseAllMouseBtns('pointercancel'); }, true); } catch (e) { }

// ---- 特殊键按钮：不接物理键盘也能敲退格/删除/方向键 ------------------------
const keysrow = document.getElementById('keysrow');
const kbundo = document.getElementById('kbundo');
let pressedKeyBtn = null, pressedKeyVk = 0;

function keyBtnDown(btn, vk) {
  if (pressedKeyBtn) return;                    // 多指同时按：只认第一根，否则 up 会配错
  if (!state.control) { keyBlockedHint(); return; }
  pressedKeyBtn = btn; pressedKeyVk = vk;
  btn.classList.add('down');                    // 视觉反馈：按下变蓝
  queueKey(vk, 1);
  buzz(6);
}
function keyBtnUp() {
  const btn = pressedKeyBtn, vk = pressedKeyVk;
  pressedKeyBtn = null; pressedKeyVk = 0;
  if (!btn) return;
  btn.classList.remove('down');
  if (vk) queueKey(vk, 0);
}

if (keysrow) {
  for (const btn of keysrow.querySelectorAll('button[data-vk]')) {
    const vk = Number(btn.dataset.vk) || 0;
    if (!vk) continue;
    // pointerdown 上 preventDefault：既去掉移动端点击延迟，也不让 <button> 抢走焦点
    btn.addEventListener('pointerdown', (e) => { e.preventDefault(); keyBtnDown(btn, vk); });
    btn.addEventListener('pointerup', (e) => { e.preventDefault(); keyBtnUp(); handFocusBack(); });
    btn.addEventListener('pointercancel', () => { keyBtnUp(); handFocusBack(); });
    btn.addEventListener('pointerleave', () => { if (pressedKeyBtn === btn) keyBtnUp(); });   // 手指滑出去也要补 up
  }
}

// 撤销：发一次完整的 Ctrl+Z（Ctrl down → Z down → Z up → Ctrl up，四步同批按顺序发，
// 修饰键绝不单边）。这只是让电脑上的软件自己撤销，不是"把发出去的字撤回来"：
// 已经用 text 通道敲进去的内容是系统级输入，没有任何办法收回，所以按钮写「撤销」不写「撤回」。
if (kbundo) {
  kbundo.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    if (!state.control) { keyBlockedHint(); return; }
    kbundo.classList.add('down');
    setTimeout(() => kbundo.classList.remove('down'), 150);
    queueKey(0x11, 1); queueKey(0x5A, 1); queueKey(0x5A, 0); queueKey(0x11, 0);
    buzz(10);
  });
  kbundo.addEventListener('pointerup', (e) => { e.preventDefault(); handFocusBack(); });
  kbundo.addEventListener('pointercancel', () => handFocusBack());
}

// ---- 手势：Pointer Events（Chrome/Safari 都支持）--------------------------
let ptr = null, longTimer = null, moved = false, dragBtn = -1, pinch = null, zoomG = null, viewG = null, zoomCtrl = false, lastTapAt = 0;
// 多指手势期间置 true：抬手时不能把"最后一个手指离开"当成单点（缩放后尤其明显）
let multiGesture = false;
// 2026-11-21（用户实测"进出全屏之后触控就废了，必须刷新"）—— 第二层：
// 全屏切换会吞掉 pointerup，也不一定补发 pointercancel，ptr 就永久停在"按下"状态；
// 下面 pointerdown 里那句 if (ptr && !ptr.up) return 会把之后**所有**单指触摸全部拦掉。
// 修法：新一轮主指针落下即视为上一轮已结束，无条件清残留。
function resetStuckPointer() {
  try {
    if (longTimer) { clearTimeout(longTimer); longTimer = null; }
    try { stopLongRing(false); } catch (e) { }
    if (ptr && !ptr.up) ptr = null;
    dragBtn = -1;
    moved = false;
  } catch (e) { }
}

// 2026-11-07：外接鼠标走"电脑鼠标逻辑"。触屏那套（点哪移哪+点击、长按右键、拖动阈值）不参与。
let mouseBtnDown = -1;
// 2026-11-21（用户实测"按住右键再点左键没反应"）：**原来是单个变量**，右键按下记 1，
// 左键按下把它覆盖成 0，左键抬起发 up b=0 后清成 -1 —— 右键的抬起永远发不出去，
// 电脑上右键就一直按着（游戏里等于一直处于瞄准态，点什么都没反应）。
// 改成集合：每个键独立 down/up；再用 e.buttons 位掩码兜底补抬。
const mouseBtns = new Set();
// 2026-11-22 诊断口：游戏鼠标按键状态（真机 CDP 里验证右键语义用；不参与业务逻辑）
window.__paMouseState = function () {
  try {
    return { game: paGameOn(), mode: (window.__paGameMouse && window.__paGameMouse.rightMode) || 'hold',
      btns: Array.from(mouseBtns), mask: (typeof mouseMask === 'number' ? mouseMask : -1) };
  } catch (e) { return null; }
};
// 2026-11-21（真机日志）：**这台设备 e.button 会报错**（右键按下报 2、抬起却报 0），
// 但 e.buttons 位掩码始终是对的（左=1、右=2、中=4）。所以按键身份一律从位掩码差出来。
let mouseMask = 0;
function paMaskBtns(mask) {
  const out = [];
  if (mask & 1) out.push(0);
  if (mask & 2) out.push(1);
  if (mask & 4) out.push(2);
  return out;
}
// 2026-11-07：设置里的"接鼠标自动切换"开关（事件委托，面板重建也不丢）
document.addEventListener('click', function (e) {
  var t = e.target;
  var box = (t && t.closest) ? t.closest('#expAutoBox') : null;
  if (!box) return;
  var on = true;
  try { on = localStorage.getItem('pa.exp.mouseAuto') !== '0'; } catch (err) { }
  try { localStorage.setItem('pa.exp.mouseAuto', on ? '0' : '1'); } catch (err) { }
  window.__paMouseSwitchedOnce = false;
  var now = !on;
  box.textContent = now ? '✓' : '';
  box.style.background = now ? 'rgba(140,229,140,.14)' : 'transparent';
  try { setNote(now ? '已开启：接鼠标自动切到电脑真实光标' : '已关闭：接鼠标不再自动切换', 2500); } catch (err) { }
}, true);
// 2026-11-07：有些设备的外接鼠标事件 pointerType 不是 'mouse'（空串或 'pen'），
// 只要不是 touch 且带 buttons 就按鼠标处理，避免退回触屏语义。
function isMousePtr(e) {
  if (!e) return false;
  try { window.__paLastPtr = e.pointerType || '(empty)'; } catch (err) { }
  const t = e.pointerType;
  if (t === 'mouse' || t === 'pen') return true;
  // 2026-11-07：原来这里还有一条「pointerType 为空且有 buttons 就当鼠标」——
  // 某些环境 pointerType 上报为空，于是每一次触摸都被判成鼠标，触发下面的
  // mouseModeOn() 把 pa.exp.mode 永久写成 real，用户的个性化黄点就再也看不到了。
  // 现在宁可当触摸：现代浏览器都会给 pointerType。
  return false;
}
function mouseAutoOn() {
  try { return localStorage.getItem('pa.exp.mouseAuto') !== '0'; } catch (e) { return true; }
}
function mouseModeOn() {
  if (!mouseAutoOn()) return;
  if (window.__paMouseSwitchedOnce) return;
  window.__paMouseSwitchedOnce = true;
  try { setNote('检测到鼠标：已切换到电脑真实光标（可在 设置 → 外观 → 光标显示 里关掉自动切换）', 3500); } catch (e) { }
  // 先无条件隐藏系统光标（这里失败也不能影响别的）
  try { document.body.classList.add('mouse-real'); } catch (e) { }
  if (window.__paExp) { window.__paExp.mode = 'real'; window.__paExp.real = true; }
  try { document.body.classList.add('expNoDot'); } catch (e) { }
  // 2026-11-07：**不写 localStorage**。自动切换只在本次会话生效，
  // 绝不覆盖用户手动选的模式 —— 之前这行把 pa.exp.mode 永久写成 real，
  // 用户的个性化黄点（形状/大小/颜色/自定义图片）就永远看不到了，重启也不恢复。
}
// 2026-11-22 晚（用户：电脑光标略微卡顿）：游戏模式优先用 pointerrawupdate。
// 原来只靠 pointermove —— 它和显示合成对齐（约 90Hz），快速移动时电脑光标是每 11ms 跳一步。
// pointerrawupdate 跟设备轮询走（最高 1kHz），配合 8ms 批处理，电脑端就是连续的细步。
// 只有在真的收到原始事件后才启用（__paRawPtr），避免在旧 WebView 上把输入吃掉。
try {
  overlay.addEventListener('pointerrawupdate', function (e) {
    try {
      if (!paGameOn() || !state.control) return;
      if (!isMousePtr(e)) return;
      var dx = Number(e.movementX) || 0, dy = Number(e.movementY) || 0;
      if (!dx && !dy) {
        var _qm2 = layoutPoint(e.clientX, e.clientY);
        var _g2 = window.__paGameMouse;
        if (_g2.mLast) { dx = _qm2.x - _g2.mLast.x; dy = _qm2.y - _g2.mLast.y; }
        _g2.mLast = { x: _qm2.x, y: _qm2.y };
      }
      if (!dx && !dy) return;
      window.__paRawPtr = 1;
      try { window.__paGameMouse.moved = true; } catch (e0) { }
      paQueueRel(dx, dy);
    } catch (e1) { }
  }, { passive: true });
} catch (e2) { }
overlay.addEventListener('pointerdown', (e) => {
  try { window.__tapDbg.down++; } catch (e0) { }
  try { window.__paLastPtrType = e.pointerType || ''; } catch (e0) { }
  // 外接鼠标：立即在鼠标位置按下（右键交给 contextmenu，避免触发两次）
  if (isMousePtr(e)) {
    // 2026-11-07：检测到外接鼠标 → 自动切「电脑真实光标」（可在设置里关掉）
    mouseModeOn();
    if (!state.control) return;
    paDbg('PD b=' + e.button + ' btns=' + e.buttons + ' gm=' + (paGameOn() ? 1 : 0) + ' ctl=' + (state.control ? 1 : 0));
    const qm0 = layoutPoint(e.clientX, e.clientY);
    const pm0 = toScreen(qm0.x, qm0.y);
    // 2026-11-21：游戏模式下鼠标按下不发绝对定位（会把光标钉到指针位置），只发按键
    if (paGameOn()) {
      try { window.__paGameMouse.mLast = { x: qm0.x, y: qm0.y }; window.__paGameMouse.moved = false; } catch (e) { }
    } else {
      queue({ t: 'move', x: pm0.x, y: pm0.y });
    }
    if (window.__paExp && window.__paExp.real) {
      try { document.body.classList.add('ext-mouse'); } catch (e) { }
      // 同上：只在第一次启动绘制循环，之后按下不再拽光标
      if (!window.__paCurBooted) { window.__paCurBooted = 1; try { if (window.__paCurLocal) window.__paCurLocal(pm0.x, pm0.y); } catch (e) { } }
    } else {
      try { document.body.classList.remove('ext-mouse', 'mouse-real'); } catch (e) { }
    }
    try { hideMouseCur(); } catch (e) { }
    focusStage();
    // 2026-11-21（用户实测"游戏里长按右键不生效"）：以前右键在 pointerdown 直接 return，
    // 靠 contextmenu 发一次 {t:'click',b:1} —— 那是"按下+抬起"一瞬完成，**按住无效**。
    // 现在物理键直接映射：左=0、右=1、中=2，按下发 down、抬起发 up（按住多久就按多久）。
    const _nowMask = (e.buttons | 0);
    const _added = _nowMask & ~mouseMask;
    mouseMask = _nowMask;
    const _btns = paMaskBtns(_added);
    mouseBtnDown = _btns.length ? _btns[0] : -1;
    paDbg('PD mask=' + _nowMask + ' add=' + _added + ' gm=' + (paGameOn() ? 1 : 0));
    for (const _mb of _btns) {
      if (paGameOn() && _mb === 1 && paGameRightToggle()) {
        // 开关式（可选）：点一下按住、再点一下松开
        if (mouseBtns.has(1)) { mouseBtns.delete(1); queue({ t: 'up', b: 1 }); }
        else { mouseBtns.add(1); queue({ t: 'down', b: 1 }); }
        continue;
      }
      if (!mouseBtns.has(_mb)) { mouseBtns.add(_mb); queue({ t: 'down', b: _mb }); }
    }
    if (_btns.length) { try { flushQueue(); } catch (e7) { } }
    // 2026-11-21（用户实测"安卓鼠标依旧会影响操作"）：透明指针图标只是"不画"，物理指针还在跑、
    // 到屏幕边缘还会触发系统手势。**pointer lock 才能把它真正关住**（指针被锁在元素上，
    // 只有相对位移，系统指针不再移动）。拿不到锁就退回原来的行为，不影响使用。
    if (paGameOn() && !document.pointerLockElement) {
      try {
        const r = overlay.requestPointerLock && overlay.requestPointerLock();
        if (r && r.catch) r.catch(function () { });
      } catch (e9) { }
    }
    const mb = mouseBtnDown;
    if (mb < 0) { e.preventDefault(); return; }
    // 2026-11-21（真机日志实测）：这台设备的 Android **不投递"第二个鼠标键"**（按住右键再按左键
    // 时我们的窗口收不到任何事件），所以"右键按住 + 左键开火"在系统层就不可能实现。
    // 游戏模式下把右键改成**开关式按住**：点一下 = 一直按住（ADS/瞄准保持），再点一下 = 松开。
    // 这样左手右键开关瞄准、右手左键随时开火，不再需要同时按住两个键。
    // （按键已经在上面按位掩码处理完）
    // 2026-11-23【用户要求·关键）：**普通模式不要捕获指针**。
    // 捕获后鼠标虽然能移出画面，但所有事件仍派发给 overlay → 移到工具栏上点不动任何按钮；
    // 电脑没有触屏可以替代（手机有）。捕获只在游戏模式（相对视角需要连续位移）保留。
    if (paGameOn()) { try { overlay.setPointerCapture(e.pointerId); } catch (err) { } }
    e.preventDefault();
    return;
  }
  // 主指针落下 = 新的一轮触摸序列：清掉上一轮可能残留的指针状态。
  // （三指手势常被浏览器用 pointercancel 收尾，pointerup 不一定全会来；不清理的话
  //  activePtr 里会一直留着旧 id，之后每次单指都被当成"多指"，画面就拖不动了。）
  if (e.isPrimary) {
    activePtr.clear();
    multiGesture = false;
    // 2026-11-21（用户实测"进出全屏之后触控就废了，必须刷新"）—— 第三层：
    // 全屏切换会吞掉 pointerup（也不一定补发 pointercancel），ptr 就永久停在"按下"，
    // 下面那句 if (ptr && !ptr.up) return 会把之后所有单指触摸全部拦掉。
    // 新一轮主指针落下 = 上一轮一定已经结束，无条件清残留。
    resetStuckPointer();
  }
  activePtr.set(e.pointerId, { x: e.clientX, y: e.clientY });
  // 多指（第二根及以后）落下：取消单指状态与画面平移，别让抬手被当成点击
  const multiPt = (activePtr.size > 1) || e.isPrimary === false;
  if (multiPt) {
    multiGesture = true;
    viewPan = null;
    if (state.control) cancelSinglePointer();
  }
  // 画面缩放放大后：单指拖动 = 平移画面（不再发送远程移动）
  if (zoomMode === 'view' && view.scale > 1.001 && e.pointerType !== 'mouse') {
    if (multiPt) return;   // 多指手势：不建平移，也不在抬手时算点击
    viewPan = { id: e.pointerId, x: e.clientX, y: e.clientY, tx: view.tx, ty: view.ty, t: Date.now(), moved: false };
    // 先不 setPointerCapture：否则第二根手指落下时双指手势容易被吞
    return;
  }
  if (!state.control) return;
  if (ptr && !ptr.up) return;
  const q = layoutPoint(e.clientX, e.clientY);
  try { overlay.setPointerCapture(e.pointerId); } catch (err) {}
  ptr = { id: e.pointerId, x: q.x, y: q.y, t: Date.now(), up: false };
  moved = false; dragBtn = -1;
  const p = toScreen(q.x, q.y);
  // 2026-11-21：游戏鼠标模式**不发绝对定位** —— 绝对 move 会把光标钉到手指位置，3D 游戏里会立刻甩视角。
  if (paGameOn()) {
    window.__paGameMouse.last = { x: q.x, y: q.y };
    // 2026-11-21（用户指出的正确做法）：游戏模式的"真光标"就是设置里的「电脑真实光标」。
    // 它是 #mcur 位图，位置由 /ws-exp 推的 {t:"cur"} 自动跟随（游戏模式没本地预测 → 完全以电脑为准），
    // 这里只负责**启动那条绘制循环**并把系统光标藏掉；黄点仍然不画。
    try {
      if (window.__paExp && window.__paExp.real) {
        try { document.body.classList.add('mouse-real'); } catch (e0) { }
        // 2026-11-21（用户实测"点一下鼠标，光标立马飞走"）：这里原来**每次按下**都把光标定位到
        // 手指位置（__paCurLocal 会直接改写光标坐标）。游戏模式下光标位置完全由电脑回传，
        // 只在第一次需要启动绘制循环 —— 之后绝不能再拽它。
        if (!window.__paCurBooted) {
          window.__paCurBooted = 1;
          if (window.__paCurLocal) window.__paCurLocal(p.x, p.y);
        }
      }
    } catch (e1) { }
  } else {
    queue({ t: 'move', x: p.x, y: p.y });
  }
  // 2026-11-07：触屏也做本地预测 —— 触屏原来没有本地预测，光标要等电脑回传
  // （采样 + 推送 + 网络 + 平滑 ≈ 100-250ms）才动，这就是「不跟手」的根源。
  // move 已经发出去了，电脑光标最终会到这个点；1.5 秒后以电脑回传为准（纠偏）。
  if (window.__paExp && window.__paExp.real) {
    try { if (window.__paCurLocal) window.__paCurLocal(p.x, p.y); } catch (e) { }
  }
  if (!(paGameOn() && window.__paExp && window.__paExp.real)) hideMouseCur();   // 游戏模式保留电脑真实光标
  if (!paGameOn()) showDot(q.x, q.y);    // 游戏模式不画黄点（用电脑真实光标）
  // 2026-11-09：按住就开始转进度环，转满同长按触发（550ms）
  try { startLongRing(q.x, q.y); } catch (e) { }
  longTimer = setTimeout(() => {
    longTimer = null;
    if (moved || !ptr) { try { stopLongRing(false); } catch (e) { } return; }
    dragBtn = 1;
    queue({ t: 'down', b: 1 });
    buzz(35);
    // 长按成立：圆环变绿收尾（替掉之前那个涟漪，两者叠加太吵）
    try { stopLongRing(true); } catch (e) { }
  }, PA_LONG_MS);
});

// 2026-11-10：删掉 showMouseCur —— 死代码（定义了但从没被调用过）。
// mcur 元素现在只有隐藏逻辑（scheduleDotHide / hideMouseCur 在用），没有显示路径。
function hideMouseCur() {
  const mc = document.getElementById('mcur');
  if (mc) mc.style.display = 'none';
}
overlay.addEventListener('pointermove', (e) => {
  if (activePtr.has(e.pointerId)) activePtr.set(e.pointerId, { x: e.clientX, y: e.clientY });
  // 2026-11-07 修：原来 >=2 把三指也算成双指滚动，于是滚轮和缩放同时触发（手势打架）。
  // 现在只认「正好两根」，三指及以上统一交给缩放手势。
  if (activePtr.size === 2) {
    let sy = 0, n = 0;
    activePtr.forEach(function (v) { sy += v.y; n++; });
    const avgY = sy / n;
    if (scrollAnchor === null) scrollAnchor = avgY;
    wheelAccP += (scrollAnchor - avgY);
    scrollAnchor = avgY;
    const st = Math.trunc(wheelAccP / 18);
    if (st) { wheelAccP -= st * 18; queue({ t: 'wheel', d: st }); }
    return;
  }
  scrollAnchor = null;
  // 2026-11-21（游戏适配·相对视角）：拖动 = 相对位移（真光标）；不绝对定位、不画虚拟光标、不挪缩放画面
  if (paGameOn() && state.control && ptr && !ptr.up && e.pointerId === ptr.id && !viewPan) {
    const _g = window.__paGameMouse;
    const q = layoutPoint(e.clientX, e.clientY);
    let dx = q.x - (_g.last ? _g.last.x : q.x);
    let dy = q.y - (_g.last ? _g.last.y : q.y);
    _g.last = { x: q.x, y: q.y };
    // 拖动一旦开始：取消"长按 = 右键"（用户是在转视角，不是在按右键）
    if (longTimer && (Math.abs(dx) > 2 || Math.abs(dy) > 2)) {
      clearTimeout(longTimer); longTimer = null;
      try { stopLongRing(false); } catch (e4) { }
    }
    if (Math.abs(dx) >= 0.5 || Math.abs(dy) >= 0.5) {
      _g.moved = true;                       // 2026-11-21：抬起时据此判断"是转视角，不是点击"
      try { stopLongRing(false); } catch (e0) { }
      paQueueRel(dx, dy);
    }
    return;
  }
  // 画面缩放放大后：单指拖动平移本机画面
  if (viewPan && e.pointerId === viewPan.id) {
    const dx = e.clientX - viewPan.x, dy = e.clientY - viewPan.y;
    if (!viewPan.moved && (Math.abs(dx) > 14 || Math.abs(dy) > 14)) {   // 与单指容差一致
      viewPan.moved = true;
      try { overlay.setPointerCapture(e.pointerId); } catch (err) {}
    }
    if (viewPan.moved) {
      const r = stage.getBoundingClientRect();
      view.tx = Math.min(0, Math.max(r.width * (1 - view.scale), viewPan.tx + dx));
      view.ty = Math.min(0, Math.max(r.height * (1 - view.scale), viewPan.ty + dy));
      applyView();
    }
    // 放大平移时黄点仍跟着手指走
    const qp = layoutPoint(e.clientX, e.clientY);
    showDot(qp.x, qp.y);
    return;
  }
  // 手机外接鼠标：不需要按下也能移动（悬停），画一个箭头光标，隐藏触屏黄点
  if (isMousePtr(e) && state.control) {   // 外接鼠标：直接控制电脑鼠标，并按开关自动切真光标
    mouseModeOn();
    // 2026-11-21（用户实测：手指能转视角、**外接鼠标不能**）：鼠标这条路径原来一直发**绝对坐标** move，
    // 而游戏（指针锁定/raw input）只认相对位移 → 鼠标怎么动都不转视角。这里跟触摸对齐走 mm。
    if (paGameOn()) {
      // 原始指针事件已接管（更高频）：这里只做光标显示收尾，避免位移被算两遍
      if (window.__paRawPtr) {
        if (window.__paExp && window.__paExp.real) { try { document.body.classList.add('mouse-real'); } catch (e0) { } }
        const _dd0 = document.getElementById('dot');
        if (_dd0) _dd0.style.display = 'none';
        return;
      }
      const _g = window.__paGameMouse;
      let _dx = Number(e.movementX) || 0, _dy = Number(e.movementY) || 0;
      if (!_dx && !_dy) {                       // 有的 WebView 不给 movementX → 用位置差兜底
        const _qm = layoutPoint(e.clientX, e.clientY);
        if (_g.mLast) { _dx = _qm.x - _g.mLast.x; _dy = _qm.y - _g.mLast.y; }
        _g.mLast = { x: _qm.x, y: _qm.y };
      }
      if (_dx || _dy) {
        _g.moved = true;
        paQueueRel(_dx, _dy);
      }
      if (window.__paExp && window.__paExp.real) { try { document.body.classList.add('mouse-real'); } catch (e) { } }
      const _dd = document.getElementById('dot');
      if (_dd) _dd.style.display = 'none';
      return;
    }
    const qm = layoutPoint(e.clientX, e.clientY);
    const pm = toScreen(qm.x, qm.y);
    // 不再 20ms 节流：鼠标要跟手（queue 内部已有 8ms 批量）
    lastMoveSent = Date.now();
    queue({ t: 'move', x: pm.x, y: pm.y });
    // 2026-11-07：光标显示互斥——真光标模式只画系统位图（并隐藏系统光标+旧自绘），
    // 否则只留系统光标（不画任何自绘箭头/黄点），避免出现两个光标。
    if (window.__paExp && window.__paExp.real) {
      try { document.body.classList.add('ext-mouse'); } catch (e) { }
      try { hideMouseCur(); } catch (e) { }
      try { if (window.__paCurLocal) window.__paCurLocal(pm.x, pm.y); } catch (e) { }
      // 真光标模式：黄点不显示（否则两个光标）
      const dd = document.getElementById('dot');
      if (dd) dd.style.display = 'none';
    } else {
      try { document.body.classList.remove('ext-mouse', 'mouse-real'); } catch (e) { }
      try { hideMouseCur(); } catch (e) { }
      // 2026-11-23【用户要求】：黄点模式下鼠标悬停必须画黄点 ——
      // 画面里系统光标已经被藏掉，这里不画就是"屏幕上什么都没有"。
      try { showDot(qm.x, qm.y); } catch (e) { }
    }
    return;
  }
  if (!state.control || !ptr || ptr.up) return;
  const q = layoutPoint(e.clientX, e.clientY);
  const dx = q.x - ptr.x, dy = q.y - ptr.y;
  if (!moved && Math.hypot(dx, dy) > 14) {   // 2026-11-06：容差 8→14，正常手指抖动不再被误判成拖拽（否则点击根本不触发）
    moved = true;
    if (longTimer) { clearTimeout(longTimer); longTimer = null; try { stopLongRing(false); } catch (e) { } }
    if (dragBtn < 0) { dragBtn = 0; queue({ t: 'down', b: 0 }); }
  }
  const now = Date.now();
  // 2026-11-07：去掉 28ms 节流。queue 内部已有 8ms 批量，这里再节流一次等于
  // 凭空多 0~28ms 延迟（外接鼠标那条早去掉了，触屏这条漏了）。
  {
    lastMoveSent = now;
    // 2026-11-13：单指拖动不连贯。浏览器会把两次 rAF 之间的多个 pointermove 合并成一个事件，
    // 只发最后一个点会让电脑上的光标“跳着走”。这里把 getCoalescedEvents() 里的中间点也发出去，
    // 让远程光标轨迹和手指一致（队列内部仍按 8ms 批量，不会打爆网络）。
    // 2026-11-13：单指拖动连贯性（只读实测：整链不丢点、跟手 p50 10ms，但注入端 12.8% 相邻点
    // 坐标重复，峰值 591 点/秒被 input.exe 的同步写盘放大）。两处改动：
    //   ① 相邻同坐标不再重复发（计数在 window.__inStat 里，便于回归对比）；
    //   ② 补点发完后**一定再发当前点** —— 原来在补点分支里没发当前点，最多白搭一帧位置。
    // 去重状态挂在 ptr 上（每次 pointerdown 新建），所以不会跨手势误去重。
    const _sendMove = function (sx, sy) {
      try { window.__inStat = window.__inStat || { sent: 0, dup: 0 }; } catch (e0) { }
      if (ptr._lsx === sx && ptr._lsy === sy) { try { window.__inStat.dup++; } catch (e1a) { } return; }
      ptr._lsx = sx; ptr._lsy = sy;
      try { window.__inStat.sent++; } catch (e1b) { }
      queue({ t: 'move', x: sx, y: sy });
    };
    let _pts = null;
    try { _pts = (typeof e.getCoalescedEvents === 'function') ? e.getCoalescedEvents() : null; } catch (e2) { _pts = null; }
    if (_pts && _pts.length) {
      const _start = Math.max(0, _pts.length - 32);
      for (let _i = _start; _i < _pts.length; _i++) {
        const _ce = _pts[_i];
        try {
          const _q = layoutPoint(_ce.clientX, _ce.clientY);
          const _p = toScreen(_q.x, _q.y);
          _sendMove(_p.x, _p.y);
        } catch (e3) { }
      }
    }
    // 当前点必发（补点里若已包含它，_sendMove 会去重，不会重复注入）
    try { const _cur = toScreen(q.x, q.y); _sendMove(_cur.x, _cur.y); } catch (e4) { }
    // 触屏本地预测：手指拿到哪，光标立刻跟到哪，不等电脑回传
    if (window.__paExp && window.__paExp.real) {
      try { if (window.__paCurLocal) window.__paCurLocal(toScreen(q.x, q.y).x, toScreen(q.x, q.y).y); } catch (e) { }
    }
    hideMouseCur();
  showDot(q.x, q.y);
  }
});

overlay.addEventListener('pointerup', (e) => {
  try { window.__tapDbg.up++; } catch (e0) { }
  if (isMousePtr(e)) {
    // 2026-11-21：独立释放"这次抬起的那个键"，其余按 e.buttons 位掩码兜底补抬，
    // 保证电脑上不会有按键卡在按下状态（组合键、丢事件都能自愈）。
    const _upMask = (e.buttons | 0);
    const _removed = mouseMask & ~_upMask;
    mouseMask = _upMask;
    paDbg('PU mask=' + _upMask + ' rem=' + _removed + ' set=' + Array.from(mouseBtns).join(''));
    for (const _mb of paMaskBtns(_removed)) {
      if (paGameOn() && _mb === 1 && paGameRightToggle()) continue;    // 开关式：抬起不松开（要再点一下才松）
      if (mouseBtns.delete(_mb)) queue({ t: 'up', b: _mb });
    }
    try { flushQueue(); } catch (e8) { }
    // 2026-11-21：这里原来有一段"e.buttons==0 就把所有键都松开"的兜底 —— 它会把
    // 游戏模式的右键开关（点一下保持按住）立刻撤销，等于瞄准一秒就没了。删掉。
    // 兜底改由 releaseAllMouseBtns（失焦/切后台/pointercancel）负责。
    mouseBtnDown = -1;
    try { if (window.__paGameMouse) window.__paGameMouse.moved = false; } catch (e1) { }
    return;
  }
  activePtr.delete(e.pointerId); scrollAnchor = null;
  if (viewPan) {
    const vp = viewPan; viewPan = null;
    // 多指手势后的抬手不算点击（缩放态下抬手指被误当成单点的根因）
    if (multiGesture || activePtr.size > 0) return;
    if (!vp.moved) {
      const qi = layoutPoint(vp.x, vp.y);   // 2026-11-06：放大状态的点按也用「按下点」（原来用抬手点，手指一抖就偏）
      // 2026-11-07 修 bug：放大态下长按（右键）抬手时，这里原来无条件下发左键 click
      // —— 用户看到的是「右键菜单弹出又被左键点掉」。长按已经把 b=1 按下去了，
      // 这里必须补的是右键抬起，不能再补一次左键。
      if (dragBtn === 1) {
        queue({ t: 'up', b: 1 });
        ripple(qi.x, qi.y);
        dragBtn = -1;
        return;
      }
      const pi = toScreen(qi.x, qi.y);
      const nowI = Date.now();
      const dblI = nowI - lastTapAt < 320;
      lastTapAt = dblI ? 0 : nowI;
      queue({ t: 'move', x: pi.x, y: pi.y });
      queue({ t: 'click', b: 0, n: dblI ? 2 : 1 });
      ripple(qi.x, qi.y);
      buzz(12);
    }
    return;
  }
  if (longTimer) { clearTimeout(longTimer); longTimer = null; try { stopLongRing(false); } catch (e) { } }
  if (!ptr || ptr.up) return;
  ptr.up = true;
  // 2026-11-21（用户要求"跟真的在用真鼠标玩游戏一样"）：
  //   游戏模式下抬手只做一件事 —— 该抬的键抬起来。**不发绝对 move**（会把光标钉到手指位置，
  //   游戏里等于视角被拽一下），**不放 click**（转完视角不能顺手开一枪/点一下）。
  if (paGameOn()) {
    const _g = window.__paGameMouse;
    const _gi = layoutPoint(e.clientX, e.clientY);
    if (dragBtn === 1) {
      queue({ t: 'up', b: 1 });                       // 长按 = 右键：只抬起来
    } else if (!_g.moved) {                            // 纯点击（手指没拖动）才发左键
      const _nowT = Date.now();
      const _dbl = _nowT - lastTapAt < 320;
      lastTapAt = _dbl ? 0 : _nowT;
      queue({ t: 'click', b: 0, n: _dbl ? 2 : 1 });
      try { ripple(_gi.x, _gi.y); buzz(12); } catch (e1) { }
    }
    _g.moved = false;
    ptr = null; dragBtn = -1; moved = false;
    return;
  }
  const q = layoutPoint(e.clientX, e.clientY);
  const p = toScreen(q.x, q.y);
  if (!moved) {
    if (dragBtn === 1) {
      queue({ t: 'up', b: 1 });
      ripple(q.x, q.y);
    } else {
      const now = Date.now();
      const dbl = now - lastTapAt < 320;
      lastTapAt = dbl ? 0 : now;
      // 2026-11-06 触屏不准的主要来源：原来用「抬手位置」当点击落点，手指按下到抬起抖 5-20px 是常态，
      // 于是点哪偏哪（越快点越明显）。点击应当落在**按下时**瞄准的位置，抬手位置只用来判断是不是拖拽。
      const pd = toScreen(ptr.x, ptr.y);
      queue({ t: 'move', x: pd.x, y: pd.y });
      queue({ t: 'click', b: 0, n: dbl ? 2 : 1 });
      ripple(ptr.x, ptr.y);
      buzz(12);
    }
  } else if (dragBtn === 1) {
    queue({ t: 'move', x: p.x, y: p.y });
    queue({ t: 'up', b: 1 });
  } else {
    queue({ t: 'move', x: p.x, y: p.y });
    queue({ t: 'up', b: 0 });
  }
  ptr = null; dragBtn = -1; moved = false;
});

overlay.addEventListener('pointercancel', () => {
  if (longTimer) { clearTimeout(longTimer); longTimer = null; try { stopLongRing(false); } catch (e) { } }
  if (ptr && !ptr.up) { queue({ t: 'up', b: dragBtn === 1 ? 1 : 0 }); }
  ptr = null; dragBtn = -1; moved = false;
  // 2026-11-21：手势被浏览器取消 → 平移会话一起作废。不清的话 viewPan 会一直挂着，
  // touch 通道的兜底判据（!(viewPan && viewPan.moved)）就永远接管不了。
  viewPan = null;
});

// 双指滑动 = 滚轮；三指及以上捏合 = 缩放（Ctrl+滚轮）
// 手感约定（用户 2026-11-02 明确要求）：
//   ① 双指只在落下时把光标放到两指正中，之后光标**固定不动**，直到双指全部抬起；
//      滚动始终在起始中点发生，不会因为手指移动而滚到别的页面。
//   ② 三指及以上：所有触点的质心 = 手心；先 move 到质心，再 Ctrl down + wheel。
function touchPoints(e) {
  const out = [];
  for (let i = 0; i < e.touches.length; i++) {
    const t = e.touches[i];
    out.push(layoutPoint(t.clientX, t.clientY));
  }
  return out;
}
function pointsCenter(pts) {
  let x = 0, y = 0;
  for (let i = 0; i < pts.length; i++) { x += pts[i].x; y += pts[i].y; }
  return { x: x / pts.length, y: y / pts.length };
}
function pointsSpread(pts, c) {
  let d = 0;
  for (let i = 0; i < pts.length; i++) d += Math.hypot(pts[i].x - c.x, pts[i].y - c.y);
  return d / pts.length;
}
// 双指/三指及以上开始时，把单指那套状态收干净：不能留下按着的左键或长按计时器
function cancelSinglePointer() {
  if (longTimer) { clearTimeout(longTimer); longTimer = null; try { stopLongRing(false); } catch (e) { } }
  if (ptr && !ptr.up && dragBtn >= 0) queue({ t: 'up', b: dragBtn });
  ptr = null; dragBtn = -1; moved = true;
}
function releaseZoomCtrl() {
  if (!zoomCtrl) return;
  zoomCtrl = false;
  queueKey(0x11, 0);       // Ctrl up
  flushQueue();            // 失焦/抬手后立刻发，别等 25ms 定时器被后台节流
}

overlay.addEventListener('touchstart', (e) => {
  // 2026-11-21：放大态下单指落下 → 记录 touch 平移基线。
  // 平移是**本机**操作、不受「控制」开关限制，所以这句必须放在下面的控制门禁之前。
  if (e.touches.length === 1 && zoomMode === 'view' && view.scale > 1.0001) {
    const t9 = e.touches[0];
    touchPan = { x: t9.clientX, y: t9.clientY, tx: view.tx, ty: view.ty, moved: false };
  } else {
    touchPan = null;
  }
  // 2026-11-19（"有时生效有时不生效"的真凶之一）：画面缩放是**本机**操作，不该受「控制」开关限制。
  // 原来这里无条件 return，用户只要点过「控制」把遥控关掉，三指就完全没反应。
  if (!state.control && !(zoomMode === 'view' && e.touches.length >= 3)) return;
  if (e.touches.length >= 2) multiGesture = true;
  // 2026-11-19：手势进行中又有手指落下/抬起时，浏览器会再发一次 touchstart。
  // 这里必须**保留当前会话**，否则起始锚点被重置（画面跳一下）或掉进 pinch 分支（缩放中断）。
  if (viewG && e.touches.length >= 2) return;
  if (e.touches.length === 2) {
    const pts = touchPoints(e);
    const c = pointsCenter(pts);
    cancelSinglePointer();
    releaseZoomCtrl();
    zoomG = null;
    // 只在这里定位一次：之后手指怎么动，光标都不再跟
    pinch = { ax: c.x, ay: c.y, lastY: c.y, acc: 0 };
    const p = toScreen(c.x, c.y);
    queue({ t: 'move', x: p.x, y: p.y });
    showDot(c.x, c.y);
    return;
  }
  if (e.touches.length >= 3) {
    const pts = touchPoints(e);
    const c = pointsCenter(pts);
    const d = pointsSpread(pts, c);
    cancelSinglePointer();
    pinch = null;
    if (zoomMode === 'view') {
      // 画面缩放：改 #img/#vid 的 CSS transform；光标仍然跟到手心（不向电脑发 Ctrl/滚轮）
      releaseZoomCtrl();
      zoomG = null;
      // 2026-11-19（用户反馈"中心没改"）：记下**起始锚点**（scale/tx/ty + 起始手心 + 起始张开度），
      // 之后每帧按"起始手心下那个内容点 → 钉到当前手心"来算。旧实现每帧拿当前手心当不动点，
      // 手指在动、画面也在动，两次误差叠加 → 中心会漂。
      viewG = {
        startScale: view.scale, startTx: view.tx, startTy: view.ty,
        startDist: d, dist: d, startC: c, curC: c, lastMove: 0
      };
      const p = toScreen(c.x, c.y);
      queue({ t: 'move', x: p.x, y: p.y });
      showDot(c.x, c.y);
      setNote('画面缩放：以手心为中心，张开放大 / 捏合缩小 · 左侧可恢复', 2600);
      return;
    }
    viewG = null;
    zoomG = { x: c.x, y: c.y, dist: d, acc: 0, lastMove: 0 };
    const p = toScreen(c.x, c.y);
    queue({ t: 'move', x: p.x, y: p.y });
    showDot(c.x, c.y);
    if (!zoomCtrl) {
      zoomCtrl = true;
      queueKey(0x11, 1);    // Ctrl down，随后的滚轮就是缩放
      flushQueue();
    }
    setNote('系统缩放：以手心为中心，张开放大 / 捏合缩小', 2500);
  }
}, { passive: true });

overlay.addEventListener('touchmove', (e) => {
  // 2026-11-21 兜底：手机端 pointerdown 建了 viewPan、但 pointermove 被浏览器吞掉
  // （pointercancel / 系统手势接管）时，单指拖动就完全不动。touch 通道一定存在，这里接管平移。
  // 只在"pointer 通道没真正动起来"（viewPan 没 moved）时接管 —— 否则两条通道会同时写 view.tx。
  // 钳制口径与 pointermove 里的 viewPan 完全一致（同一个 stage 矩形、同一个 14px 阈值），不引入第二套真值。
  if (touchPan && e.touches.length === 1 && zoomMode === 'view' && view.scale > 1.0001 && !(viewPan && viewPan.moved)) {
    const t0 = e.touches[0];
    const ddx = t0.clientX - touchPan.x, ddy = t0.clientY - touchPan.y;
    if (!touchPan.moved && (Math.abs(ddx) > 14 || Math.abs(ddy) > 14)) touchPan.moved = true;
    if (touchPan.moved) {
      // 关键：让 pointerup 别把"已经在平移"当成一次点击（否则平移完会顺手点一下远端）
      if (viewPan) viewPan.moved = true;
      const rr = stage.getBoundingClientRect();
      view.tx = Math.min(0, Math.max(rr.width * (1 - view.scale), touchPan.tx + ddx));
      view.ty = Math.min(0, Math.max(rr.height * (1 - view.scale), touchPan.ty + ddy));
      applyView();
      return;
    }
  }

  // 2026-11-19：画面缩放是本机操作 —— 已在进行中的缩放（viewG）不受「控制」开关限制。
  if (!state.control && !viewG) return;

  // 画面缩放（默认）：以手心为锚点缩放，并跟随手心平移；光标也钉在手心（点哪指哪）
  if (viewG && e.touches.length >= 2) {
    const pts = touchPoints(e);
    const c = pointsCenter(pts);
    const d = pointsSpread(pts, c);
    const now = Date.now();
    if (now - viewG.lastMove > 16) {
      viewG.lastMove = now;
      viewG.curC = c;
      viewG.dist = d;
      viewApplyGesture(viewG);
      const p = toScreen(c.x, c.y);
      queue({ t: 'move', x: p.x, y: p.y });
      showDot(c.x, c.y);
    }
    return;
  }

  // 系统缩放：质心=手心；跟随质心移动并换算成 Ctrl+滚轮格数
  if (zoomG && e.touches.length >= 3) {
    const pts = touchPoints(e);
    const c = pointsCenter(pts);
    const d = pointsSpread(pts, c);
    const now = Date.now();
    if (now - zoomG.lastMove > 30) {
      zoomG.lastMove = now;
      const p = toScreen(c.x, c.y);
      queue({ t: 'move', x: p.x, y: p.y });
      showDot(c.x, c.y);
    }
    if (d > 1 && zoomG.dist > 1) zoomG.acc += Math.log(d / zoomG.dist);
    zoomG.dist = d;
    const STEP = 0.10;      // 每累积 10% 的张开/捏合，走一格滚轮
    if (Math.abs(zoomG.acc) >= STEP) {
      const steps = Math.trunc(zoomG.acc / STEP);
      zoomG.acc -= steps * STEP;
      const p = toScreen(c.x, c.y);
      queue({ t: 'move', x: p.x, y: p.y });   // 先移到手心，再滚
      queue({ t: 'wheel', d: steps });        // 张开=正=放大；捏合=负=缩小
    }
    return;
  }

  // 双指：光标固定在按下时的两指中点，只累计纵向位移发滚轮
  if (pinch && e.touches.length === 2) {
    const pts = touchPoints(e);
    const c = pointsCenter(pts);
    pinch.acc += (pinch.lastY - c.y);
    pinch.lastY = c.y;
    const steps = Math.trunc(pinch.acc / 18);
    if (steps) {
      pinch.acc -= steps * 18;
      queue({ t: 'wheel', d: steps });
    }
  }
}, { passive: true });

overlay.addEventListener('touchend', (e) => {
  // 2026-11-19：**剩 2 根仍继续**（真实手指会短暂抬起一根改姿势）；少于 2 根才算结束。
  if (e.touches.length < 2 && viewG) viewG = null;
  if (e.touches.length < 3 && zoomG) {
    zoomG = null;
    releaseZoomCtrl();
  }
  if (e.touches.length < 2) pinch = null;
  // 多指手势结束后把单指状态彻底复位：否则偶尔残留 ptr/dragBtn，下一次单指会"没反应"
  if (e.touches.length === 0) {
    if (longTimer) { clearTimeout(longTimer); longTimer = null; try { stopLongRing(false); } catch (e) { } }
    ptr = null; dragBtn = -1; moved = false;
    // 2026-11-21：touch 通道的平移基线也要清 —— 否则残留的起点会让下一次单指一落下就"跳"
    viewPan = null; touchPan = null;
    activePtr.clear();
    // 所有手指都抬起后延迟复位：先让这一轮的 pointerup 处理完，再允许下一次单点
    setTimeout(() => { multiGesture = false; }, 0);
  }
}, { passive: true });

overlay.addEventListener('touchcancel', () => {
  if (longTimer) { clearTimeout(longTimer); longTimer = null; try { stopLongRing(false); } catch (e) { } }
  pinch = null;
  zoomG = null;
  viewG = null;
  // 2026-11-21：touch 通道的平移基线也一起清 —— 否则残留的起点会让下一次单指一落下就"跳"
  viewPan = null; touchPan = null;
  ptr = null; dragBtn = -1; moved = false;
  activePtr.clear();              // 关键：别让残留指针把下一次单指拖拽当成多指
  multiGesture = false;
  releaseZoomCtrl();
}, { passive: true });
// 切后台/失焦/关页面时一定要把 Ctrl 补起来，否则电脑上会卡着 Ctrl
window.addEventListener('blur', releaseZoomCtrl);
addEventListener('pagehide', releaseZoomCtrl);
document.addEventListener('visibilitychange', () => { if (document.hidden) releaseZoomCtrl(); });

// 改动（滚轮修复）：原来只有"双指滑动"能滚，页面从未监听 wheel 事件 ——
// 所以接物理鼠标时滚动滚轮完全没反应（用户实测反馈）。这里补上。
// 单位与双指滑动一致：页面发 d = 格数，后端 input.cs 再乘 120（WHEEL_DELTA）。
let wheelAcc = 0;
// 2026-11-22 深夜（用户：游戏模式下滚轮不生效）：原来监听在 overlay 上。
// 游戏模式会 requestPointerLock()，指针锁定后 wheel 事件派发到 document、不再冒泡到 overlay，
// 于是"游戏里滚轮没反应"。改成 document 捕获阶段监听：锁定/非锁定都能收到，
// 且 preventDefault 依然能挡住页面自身滚动/下拉刷新。
window.__paWheelStat = { ev: 0, sent: 0, dy: 0, dm: 0, noc: 0, t: 0 };
function onWheelAny(e) {
  if (e && e.__paWheelHandled) return;      // 同一事件被多条监听拿到时只处理一次
  try { e.__paWheelHandled = true; } catch (e0) { }
  // 2026-11-23【用户实测·滚轮对 UI 无效】：滚轮落在页面自己的 UI（设置面板/抽屉/工具栏）上时
  // **必须完全交给浏览器** —— 不能 preventDefault、也不能发给电脑，否则界面里的列表滚不动，
  // 用户只会觉得"滚轮坏了"。判据：事件目标是否还在画面容器 #stage 里（UI 都是它的兄弟节点）。
  var _inStage = true;
  try {
    var _t = e && e.target;
    _inStage = !!(_t && _t.closest && _t.closest('#stage'));
  } catch (e0) { _inStage = true; }
  try {
    var W = window.__paWheelStat;
    W.ev++; W.dy = Math.round(Number(e.deltaY) || 0); W.dm = e.deltaMode || 0; W.t = Date.now();
    if (!_inStage) W.noui = (W.noui | 0) + 1;
    if (!state.control) W.noc++;
  } catch (e1) { }
  if (!_inStage) { wheelAcc = 0; return; }   // 界面里滚动：一律交给浏览器（也顺手清掉累积，免得回画面跳格）
  if (!state.control) {
    // 2026-11-22 深夜：滚轮被"控制未开启"吞掉时，给一次提示（3 秒内只提示一次），
    // 否则用户只会觉得"滚轮坏了"，根本不知道是控制没开。
    try {
      var _now = Date.now();
      if (!window.__paWheelHintAt || _now - window.__paWheelHintAt > 3000) {
        window.__paWheelHintAt = _now;
        if (typeof keyBlockedHint === 'function') keyBlockedHint();
      }
    } catch (e0) { }
    return;
  }
  e.preventDefault();
  // 电脑浏览器：Ctrl+滚轮 = 系统缩放（与 Windows 一致）
  if (IS_DESKTOP && e.ctrlKey) {
    try { queueKey(0x11, 1); queue({ t: 'wheel', d: (e.deltaY > 0 ? -1 : 1) }); queueKey(0x11, 0); flushQueue(); } catch (err) { }
    return;
  }
  // 2026-11-22 深夜：**必须按 deltaMode 归一化** —— WebView / 指针锁定下，浏览器可能给
  // DOM_DELTA_LINE（deltaY=±1~3）而不是像素（±100），按 100 累积会永远凑不满一格 → 滚轮完全不生效。
  var dy = Number(e.deltaY) || 0;
  if (e.deltaMode === 1) dy *= 33;          // 行 → 像素
  else if (e.deltaMode === 2) dy *= 300;    // 页 → 像素
  wheelAcc += dy;
  var unit = 100;
  var steps = Math.trunc(wheelAcc / unit);
  // 小增量（触控板/行模式）凑不满也允许单格：|deltaY| 已经超过半格就走一格
  if (!steps && Math.abs(wheelAcc) >= 50) { steps = wheelAcc > 0 ? 1 : -1; }
  if (steps) {
    wheelAcc -= steps * unit;
    try { window.__paWheelStat.sent++; } catch (e2) { }
    queue({ t: 'wheel', d: -steps });
  }
}
document.addEventListener('wheel', onWheelAny, { passive: false, capture: true });
try { window.addEventListener('wheel', onWheelAny, { passive: false, capture: true }); } catch (e) { }
try { overlay.addEventListener('wheel', onWheelAny, { passive: false, capture: true }); } catch (e) { }
// 2026-11-22 深夜（真机实测）：App 的 WebView 会吞掉 ACTION_SCROLL（DOM wheel 恒为 0），
// 壳在 Activity.dispatchGenericMotionEvent 里截住后用这个入口转给页面。
// d > 0 = 向上滚（与后端约定一致，壳已经做了一次符号翻转）。
window.__paWheelFromApp = function (d) {
  d = Math.trunc(Number(d) || 0);
  if (!d) return;
  try { var W = window.__paWheelStat; W.ev++; W.src = 1; W.t = Date.now(); } catch (e0) { }
  if (!state.control) {
    try {
      var _n = Date.now();
      if (!window.__paWheelHintAt || _n - window.__paWheelHintAt > 3000) {
        window.__paWheelHintAt = _n;
        if (typeof keyBlockedHint === 'function') keyBlockedHint();
      }
    } catch (e1) { }
    return;
  }
  try { window.__paWheelStat.sent++; } catch (e2) { }
  queue({ t: 'wheel', d: d });
};

// 焦点/模式切换时清掉累积量，避免残留导致下一次滚动"跳一下"
overlay.addEventListener('pointerdown', () => { wheelAcc = 0; }, { passive: true });

// 桌面鼠标右键
overlay.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  if (!state.control) return;
  // 2026-11-21：**鼠标右键已经由 pointerdown/up 发过 down/up 了**，这里不能再补一个 click
  //（否则按住右键会变成"按住 + 松开时再来一下"）。只有触摸长按才继续走 click。
  try { if (window.__paLastPtrType === 'mouse') return; } catch (e0) { }
  const q = layoutPoint(e.clientX, e.clientY);
  const p = toScreen(q.x, q.y);
  queue({ t: 'move', x: p.x, y: p.y });
  queue({ t: 'click', b: 1, n: 1 });
});

// ===== 2026-11-08 UI 改版第 1 批：iOS 系统手势抑制 =====
// 只靠 CSS（-webkit-touch-callout / user-select）还不够稳 —— iOS 的 pinch 手势和选择行为
// 还有 JS 层入口，这里补齐。四条都放行「正在编辑的输入框」：否则粘贴、拖光标、中文输入法
// 候选词都会被我们自己的拦截打断，那就变成更烦人的新 bug。
function isEditableEl(el) {
  if (!el || !el.tagName) return false;
  const t = el.tagName;
  return t === 'INPUT' || t === 'TEXTAREA' || t === 'SELECT' || el.isContentEditable === true;
}
// ① 双指 / 多指 pinch：iOS 专属（gesturestart 系列），缩放的是整个页面而不是我们的画面
['gesturestart', 'gesturechange', 'gestureend'].forEach(function (ev) {
  document.addEventListener(ev, function (e) { e.preventDefault(); }, { passive: false });
});
// ② 长按选中：先拦「开始选择」，再兜底清选区（长按/双击都可能留下残余高亮）
document.addEventListener('selectstart', function (e) {
  if (!isEditableEl(e.target)) e.preventDefault();
}, { passive: false });
document.addEventListener('selectionchange', function () {
  if (isEditableEl(document.activeElement)) return;
  const s = window.getSelection && window.getSelection();
  if (s && s.rangeCount) { try { s.removeAllRanges(); } catch (e) { } }
});
// ③ 文档级 contextmenu 兜底：原来只挂在 #overlay 上，长按顶栏按钮 / 浮层 / 提示区仍会弹系统菜单
document.addEventListener('contextmenu', function (e) {
  if (isEditableEl(e.target)) return;   // 输入框里保留系统菜单，否则没法粘贴
  e.preventDefault();
}, { passive: false });

// ---- 统计 ------------------------------------------------------------------
// 口径（三个数含义完全不同，别混）：
//   in  = 抓屏侧：管道里真正收到的帧数（capture.exe 的实际产出速度）
//   out = 送达侧：唯一帧被推给观看者的速度（多设备同时看不会翻倍）
//   丢帧 = 最近 10 秒被跳过的帧数（不是累计值，链路一好就自动清零）
// 半免费（2026-10-29 起）：/health 里多了 uq= 字段 —— 未授权机器的超清每日配额。
//   uq=<秒数> 今日超清还剩多少秒；uq=0:x 已用完（服务端正按高清 1920 出图）；uq=na 不适用。
let uqToastShown = false;
function fmtUq(s) { s = Math.max(0, Math.round(Number(s) || 0)); return s >= 60 ? (Math.floor(s / 60) + ' 分钟') : (s + ' 秒'); }

// 2026-11-17：流畅模式（WebRTC raw）HUD 的分辨率/码率采样（模块作用域，tick 循环要用）。
var PA_RAW_STATS = { w: 0, h: 0, fps: 0, mbps: 0, bytes: 0, t: 0, at: 0, busy: false };
function paRawStatsTick() {
  try {
    var pc = window.__pc;
    if (!pc || pc.connectionState === 'closed') return;
    var s = PA_RAW_STATS, now = Date.now();
    if (s.busy || now - s.at < 1000) return;
    s.at = now; s.busy = true;
    pc.getStats().then(function (rep) {
      try {
        rep.forEach(function (r) {
          if (r.type === 'inbound-rtp' && r.kind === 'video') {
            var b = Number(r.bytesReceived || 0);
            if (s.bytes > 0 && b >= s.bytes && s.t > 0) {
              var dt = (now - s.t) / 1000;
              if (dt > 0.2) s.mbps = (b - s.bytes) * 8 / dt / 1e6;
            }
            s.bytes = b; s.t = now;
            if (r.frameWidth) { s.w = r.frameWidth; s.h = r.frameHeight; }
            if (r.framesPerSecond) s.fps = r.framesPerSecond;
          }
        });
      } catch (e) { }
      s.busy = false;
    }).catch(function () { s.busy = false; });
  } catch (e) { }
}

async function pollStats() {
  try {
    const wasDown = failPolls > 0;
    failPolls = 0;   // 成功即清零（原先只在触发重连时清零，失败会跨服务中断累计，恢复后多失败两次就会误重连）
    const t0 = performance.now();
    const r = await fetch('/health?s=' + SID, { cache: 'no-store' });
    const t = await r.text();
    // 2026-11-17（Service Worker 卡旧页面 → 已确认并修复的根因）：
    // 装到主屏幕的页面**启动地址不带 ?k=**，靠 Service Worker 缓存的外壳里内嵌的密钥鉴权。
    // 于是 location.reload() 会 401 → SW 命中 401 就把**旧外壳**吐回来 → 永远停在旧页面
    // （实测：服务端已经是新版本，平板还在旧版本，我的修复根本没到设备）。
    // 现在刷新一律**带上密钥 + 新版本号**，强制走鉴权拿到真页面（SW 顺手把外壳也换成新的）。
    try {
      var _pvm = /(?:^| )pv=([0-9][0-9.\-]+)/.exec(t);
      if (_pvm && _pvm[1] && _pvm[1] !== PA_PAGE_VER && document.visibilityState === 'visible') {
        // 2026-11-18 修：这里原来写的是裸 lastInputAt，但全文件只定义了 window.__paLastInputAt
        // （见 queue() 开头）。ReferenceError 被下面的 catch(e){} 静默吞掉，
        // 导致"服务端已更新、页面还是旧版就自动刷新"这条逻辑从来没生效过 —— 平板长期跑旧页面。
        if (Date.now() - (window.__paLastInputAt || 0) > 8000 && !window.__paReloading) {
          window.__paReloading = 1;
          setTimeout(function () {
            try {
              location.replace(location.pathname + '?k=' + encodeURIComponent(KEY) + '&v=' + encodeURIComponent(PA_PAGE_VER));
            } catch (e2) { location.reload(); }
          }, 600);
        }
      }
    } catch (e) { }
    // 改动（2026-10-30 第四轮）：画质刚改过且服务刚重启恢复（本轮之前轮询失败过）→ 整页刷新一次。
    // iOS 独立模式（装到主屏幕的 App）视口高度会在会话中漂移，换画质后画面底部被裁（用户实测；
    // 浏览器同操作正常）。全新加载总是对的（用户原话"刚进去画面是好的"）。UI 已承诺
    // "约 8 秒后刷新生效"，这里的 1 秒重载在该承诺之内；浏览器里同样触发（1 秒闪一下，可接受）。
    if (wasDown && qualityPending && Date.now() - qualityPending < 600000) {
      qualityPending = 0;
      setTimeout(() => location.reload(), 800);
    }
    // 2026-11-17（兜底自愈）：服务端重启 / 网络恢复后，如果现在停在兜底通道（低频画面 / 省流量），
    // 自动切回首选高清通道；同时清掉内存里的"HEVC 失败"判定 —— 那次失败多半只是服务端在重启，
    // 不清的话设备会一直卡在 5fps 的低频画面，直到用户手动刷新（实测就是这样）。
    if (wasDown) {
      try {
        window.__paSrvDown = 0;
        const inFallback = (state.mode === 'mjpeg') || !!state.lowBw;
        if (inFallback) {
          try { window.__paWsHevcFailed = 0; window.__paWsHevcTriedH264 = 0; } catch (e) { }
          try { h264.bootTries = 0; h264.errs = 0; } catch (e) { }
          console.log('srv 恢复：从兜底模式切回高清');
          try { btnCrisp.click(); } catch (e) { try { startH264(); } catch (e2) { } }
        } else {
          try { h264.bootTries = 0; } catch (e) { }
        }
      } catch (e) { }
    }
    try { window.__paSrvDown = 0; } catch (e) { }
    // 往返延迟（含服务端处理，局域网 2~5ms，Tailscale 中继 200~500ms）
    rttHist.push(performance.now() - t0);
    if (rttHist.length > 5) rttHist.shift();
    rttMs = rttForce > 0 ? rttForce : Math.round(rttHist.slice().sort((a, b) => a - b)[Math.floor(rttHist.length / 2)]);
    if (rttMs > 200 && !advisedSlow && state.mode === 'mjpeg') {
      advisedSlow = true;
      setNote('链路延迟 ' + rttMs + 'ms（多半在走中继），建议改用「流畅」模式', 8000);
    }
    const out = /out=([0-9.]+)/.exec(t), cap = /cap=(\d+)/.exec(t), drop = /drop10=(\d+)/.exec(t);
    const inp = / in=([0-9.]+)/.exec(t);
    const peers = /"peers":(\d+)/.exec(t);
    const vw = /viewers=(\d+)/.exec(t);
    // 半免费：超清配额状态。用完的那一瞬间弹一次提示（画面已被服务端降为高清出图），
    // 恢复（跨天/装上许可证）后重置标志，允许下一次再提示。
    const uqm = / uq=([0-9]+)(:x)?/.exec(t);
    if (uqm) {
      const uqEx = !!uqm[2];
      window.__uq = { remaining: Number(uqm[1]), exhausted: uqEx };
      if (uqEx && !uqToastShown) {
        uqToastShown = true;
        setNote('今日超清 1 小时已用完，画面已自动切为高清。明天 0 点恢复 · 许可证不限时长', 10000);
      } else if (!uqEx && uqToastShown && Number(uqm[1]) > 60) {
        uqToastShown = false;
      }
    } else {
      window.__uq = null;
    }
    // 注入被前台高权限窗口挡住（UIPI）：injector 会一直累加 blk，前台切走就停
    const bN = /blk=(\d+)/.exec(t), fg = /fg=("(?:[^"\\]|\\.)*")/.exec(t);
    if (bN) {
      const n = Number(bN[1]);
      let name = '';
      if (fg) { try { name = JSON.parse(fg[1]); } catch (e) { name = ''; } }
      if (n !== lastBlk) { lastBlk = n; blkAt = Date.now(); }
      const hot = n > 0 && Date.now() - blkAt < 12000;
      if (hot) {
        blk.innerHTML = '⚠ 前台窗口 <b>' + escHtml(name || '管理员窗口') +
          '</b> 挡住了鼠标注入<br>把它切到后台 / 关掉，或点' +
          '<button id="blkFix">抢回前台</button>';
        blk.style.display = 'block';
        const fix = document.getElementById('blkFix');
        if (fix && !fix._bound) {
          fix._bound = 1;
          fix.onclick = async () => { try { await fetch('/unblock', { method: 'POST' }); } catch (e) {} };
        }
      } else {
        blk.style.display = 'none';
      }
    }
    // 看门狗：改成问服务端。Chrome 对 multipart/x-mixed-replace 只在第一帧触发一次 load，
    // 用 load 计时会每 6 秒误判一次（之前"隔一秒黑一下"就是它）。现在只有在
    // 服务器明确说"我们这条流已经不在了"（viewers=0）时才重开，正常播放零重开。
    if (state.mode === 'mjpeg' && !state.lowBw && !stopped && img.getAttribute('src') && vw) {
      if (Number(vw[1]) === 0) {
        if (++deadPolls >= 2) { deadPolls = 0; setStat('断流重连中…'); startMjpeg(); }
      } else deadPolls = 0;
    } else deadPolls = 0;
    const nowT = performance.now();
    if (vfcAt) {
      const dt = (nowT - vfcAt) / 1000;
      if (dt > 0.3) { const c = videoFrameCount(); vfcFps = (c - vfcLast) / dt; vfcLast = c; vfcAt = nowT; }
    } else { vfcAt = nowT; vfcLast = videoFrameCount(); }
    if (state.mode === 'raw') {
      paRawStatsTick();
      var _rs = PA_RAW_STATS;
      hud.textContent = 'WebRTC 流畅 · ' + (_rs.w && _rs.h ? (_rs.w + '×' + _rs.h) : '连接中')
        + ' · ' + (vfcFps > 0 ? (Math.round(vfcFps) + 'fps') : '—')
        + (_rs.mbps > 0 ? (' · ' + _rs.mbps.toFixed(1) + 'M') : '')
        + (peers ? (' · ' + peers[1] + '路') : '')
        + (rttMs > 0 ? (' · ' + rttMs + 'ms') : '');
    } else if (state.mode === 'h264' && RTC264.pc) {
      // WebRTC264 通道：HUD 显示真实的 RTC 状态（直连/中继、帧数、接收缓冲），
      // 不要再显示 WebCodecs 那套（RTC 模式下 h264.dispFps 是旧的，会误导成 20fps）
      hud.textContent = RTC264.hudText || 'WebRTC264 连接中…';
      // 2026-11-10：#hud 在 WebRTC264 模式下是完整的（直连·分辨率·帧率·码率·缓冲），
      // 而 #stat 只是它的压缩版（setStat 会去掉前缀/帧计数/流量），两个同时显示=重复数值。
      // 只在这里隐藏 #stat；WebCodecs 模式（下面那个分支）的 #hud 不完整，必须保留它。
      
    } else if (state.mode === 'h264') {
      
      // 2026-11-17：WS 通道的 HUD 由 updateWsHud()（每秒、带分辨率/码率）写；
      // 这里以前每轮又写一遍简化版 → 两种格式来回闪（看起来数值乱跳）。刚写过就别动。
      if (Date.now() - (h264.hudAt || 0) >= 1500) {
        const _cw = (h264.useTrack ? (vid.videoWidth || 0) : (h264.canvas ? h264.canvas.width : 0));
        const _chh = (h264.useTrack ? (vid.videoHeight || 0) : (h264.canvas ? h264.canvas.height : 0));
        const _cf = (h264.useTrack && h264.dispFps) ? h264.dispFps : (h264.fps || 0);
        hud.textContent = (String(h264.codec || '').toLowerCase() === 'hevc' ? 'HEVC' : 'H.264')
          + (window.__paNativeEncoder ? ' 零拷贝' : (window.__paEncBackend === 'mf' ? ' 核显硬编' : (window.__paEncBackend === 'ffmpeg' ? ' 通用编码' : '')))
          + ((h264.stream === 2) ? ' 流2' : '')
          + ' · ' + (_cw && _chh ? (_cw + '×' + _chh) : '连接中')
          + ' · ' + (_cf > 0.05 ? (Math.round(_cf) + 'fps') : '解码中…');
      }
    } else if (state.lowBw) {
      
      // 兜底的低频画面：显示轮询参数，避免误读成视频帧率
      hud.textContent = '省流量 · ' + lowBwWidth() + '宽 · ' + Math.round(1000 / LOWBW_MS) + 'fps（操作时提速）· q45'
        + (window.__paLowWhy ? (' · ' + window.__paLowWhy) : '');
    } else {
      // 普通 MJPEG：out=服务端真正推给观看者的帧率，in=抓屏产出，drop10=最近 10 秒跳过的帧
      const capMs = cap ? Number(cap[1]) : 0;
      const capFps = capMs > 0 ? (1000 / capMs).toFixed(1) : '?';
      const dN = drop ? Number(drop[1]) : 0;
      
      hud.textContent = 'MJPEG 低频 · ' + (out ? Math.round(Number(out[1])) : '?') + 'fps'
        + (inp ? '（抓' + inp[1] + '）' : '')
        + ' · 上限' + capFps
        + (streamW > 0 ? ' · ' + streamW + '宽' : '')
        + (rttMs > 0 ? ' · ' + rttMs + 'ms' : '')
        + (dN > 0 ? ' · 丢帧' + dN + '/10s' : '')
        + (window.__uq ? (window.__uq.exhausted ? ' · 超清已用完' : ' · 超清余 ' + fmtUq(window.__uq.remaining)) : '');
    }
  } catch (e) {
    hud.textContent = '';
    // /health 连续拿不到：多半是服务端在重启，6 秒后自己把流重开一次
    try { window.__paSrvDown = 1; } catch (e0) { }   // 2026-11-17：标记"服务端不可达"，高清失败判断要用
    if (++failPolls >= 3 && state.mode === 'mjpeg' && !stopped) { failPolls = 0; startMjpeg(); }
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) { stopped = true; }
  else {
    stopped = false;
    if (state.mode === 'mjpeg') startMjpeg();
    else if (state.mode === 'h264') restartH264();
    // 流畅模式下回到前台时，如果连接已经断了/画面死了，主动重连一次
    else if (!pc || pc.connectionState !== 'connected') { rtcRetry = 0; restartRtc(); }
  }
});

let imgOkAt = Date.now();
let deadPolls = 0;
let failPolls = 0;
// 改动（2026-10-30 第四轮，用户 iPad 装出来的 App 实测）：独立 App 里换画质后画面底部被裁掉，
// 浏览器里同样操作正常。原因是 iOS 独立模式（apple-mobile-web-app 全屏）的视口高度会在会话中
// 漂移——100dvh 可能算成比可见屏幕更大的值，布局盒从底部溢出屏幕（顶部正常、左右无黑边，
// 与用户截图一致）。这里把 body 高度钉在 visualViewport 实测值（真实可见区域）上，
// resize/转屏/visualViewport 变化时重新同步；浏览器与桌面两者相等，无影响。
// qualityPending：画质保存成功时记下时间戳；服务重启恢复后由 pollStats 钩子整页刷新一次（见下）。
let qualityPending = 0;
function syncViewportHeight() {
  const vv = window.visualViewport;
  if (vv) {
    const h = vv.height + (vv.offsetTop || 0);
    if (h > 0) document.body.style.height = h + 'px';
  }
}
syncViewportHeight();
addEventListener('resize', syncViewportHeight);
addEventListener('orientationchange', syncViewportHeight);
if (window.visualViewport) window.visualViewport.addEventListener('resize', syncViewportHeight);
// 2026-11-14：小窗 / 画中画模式（**只允许显式进入**）。
//   · App 壳进画中画/悬浮窗时调 window.paMini(true)，退出调 false；
//   · 浏览器"文档画中画"由 paMiniWindow 自己给 body 加 mini 类。
//   ⚠ 不再按视口尺寸自动判断：上一版用 innerWidth < 420 判"小窗"，
//     而手机竖屏 CSS 宽度本来就只有 360~412 —— 所有手机浏览器一打开工具条就被藏掉，
//     这个 bug 已经随 v1.0.23 发到用户手里（事故）。以后只认显式调用。
window.__paMiniForce = null;
function updateMiniMode() {
  try {
    document.body.classList.toggle("mini", window.__paMiniForce === true);
  } catch (e) { }
}
window.paMini = function (on) {
  window.__paMiniForce = (on === true || on === "true");
  updateMiniMode();
};
// resize 只在"强制模式"下重新应用，避免浏览器文档画中画里被误关掉
addEventListener("resize", function () { if (window.__paMiniForce !== null) updateMiniMode(); });
updateMiniMode();

updateMiniMode();
function bindImg(el) {
  el.addEventListener('load', () => { imgOkAt = Date.now(); setStat(state.lowBw ? '低频画面（' + Math.round(1000 / LOWBW_MS) + ' 帧/秒 · ' + lowBwWidth() + ' 宽）' : '直播中'); });
  el.addEventListener('error', () => { if (!stopped && state.mode === 'mjpeg') setTimeout(() => startMjpeg(), 1200); });
}
bindImg(img);

(async function init() {
  btnCrisp.classList.add('on');
  setControl(state.control);
  await postMode({});
  await loadSources(true);
  startSourcesPolling();
  // 默认优先低延迟通道；startH264 内部会依次判断：WebRTC264 → WebCodecs(WS) → 低频画面兜底。
  // 2026-11-06 修正：http 下没有 WebCodecs（安全上下文专属），原来这里先判 h264Supported()
  // 就直接掉到 5fps 的低频画面，永远没机会走 WebRTC264。
  if (new URLSearchParams(location.search).get('mjpeg') === '1') {
    startMjpeg();
  } else {
    // 2026-11-08：先问服务端清晰模式能不能用（虚拟机/远程桌面/锁屏时会不可用）。
    // 不可用就直接起流畅并说明原因，不再先黑屏 8 秒再兜底。
    let hs0 = null;
    try { hs0 = await (await fetch('/h264-status?k=' + encodeURIComponent(KEY), { cache: 'no-store' })).json(); } catch (e) { }
    if (hs0 && ((hs0.capable === false && Number(hs0.retryInMs) > 0) || hs0.enabled === false)) {
      const why = hs0.reason || (hs0.enabled === false ? '这台电脑没有启用清晰模式' : '清晰模式不可用');
      const waitTxt = (hs0.retryInMs > 0) ? ('（约 ' + Math.ceil(hs0.retryInMs / 1000) + ' 秒后自动重试）') : '';
      // 延迟到 init 末尾的 setNote('') 之后再提示，否则会被清掉
      setTimeout(function () { setNote('清晰模式暂时不可用：' + why + waitTxt + '，已先用流畅模式', 15000); }, 900);
      try { btnSmooth.click(); } catch (e) { }
    } else {
      startH264();
      startH264AvailabilityWatch();
    }
  }
  pollStats();
  statsTimer = setInterval(pollStats, 2000);   // 顺带每 6 秒做一次 WebRTC 丢包自适应
  setInterval(() => { if (state.mode === 'raw' && pc) rtcLossAdapt(); }, 6000);
  window.__page = { state, contentBox, toScreen, toPage, layoutPoint };   // 调试用
  // 设置里的折叠窗：点标题展开/收起，记住状态（localStorage）
  try {
    document.addEventListener('click', function (ev) {
      const h = ev.target && ev.target.closest ? ev.target.closest('.secHead') : null;
      if (!h) return;
      const sec = h.parentElement;
      if (!sec || !sec.classList.contains('setSec')) return;
      sec.classList.toggle('closed');
      try {
        const key = 'setSec.closed';
        const arr = JSON.parse(localStorage.getItem(key) || '[]');
        const t = sec.getAttribute('data-title') || '';
        const i = arr.indexOf(t);
        if (sec.classList.contains('closed')) { if (i < 0) arr.push(t); }
        else if (i >= 0) arr.splice(i, 1);
        localStorage.setItem(key, JSON.stringify(arr));
      } catch (e2) { }
    }, false);
  } catch (e) { }
  setNote('');
  // 首帧占位：画面一到（videoWidth>0 且有画面）就隐藏；20 秒兜底隐藏，避免一直挡着
  (function () {
    const ov = document.getElementById('loadOv');
    if (!ov) return;
    const t = setInterval(function () {
      const v = document.getElementById('vid');
      if (v && v.videoWidth > 0) { clearInterval(t); ov.style.display = 'none'; }
    }, 120);
    setTimeout(function () { clearInterval(t); if (ov) ov.style.display = 'none'; }, 20000);
  })();
})();

// ---- 注册 Service Worker：让手机能把本页"安装到桌面" ------------------------
// 安卓 Chrome 只有在存在带 fetch 事件的 SW 时才弹安装提示（manifest 齐了也不够）。
// 服务端的 /sw.js 刻意不做缓存，所以注册了也不会导致"改了页面但手机看到旧的"。
(function registerSw() {
  try {
    if (!('serviceWorker' in navigator)) return;
    if (location.protocol !== 'https:' && location.hostname !== 'localhost' && !/^127\.|^100\./.test(location.hostname)) {
      // http 下非安全来源不会注册成功（Tailscale 的 100.x 在 Chrome 里视为安全来源，通常可用）
    }
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => { /* 装不上 App 不影响使用 */ });
  } catch (e) { }
})();

// ---- 个性化（许可证解锁的付费功能，半免费 2026-10-29 起）------------------------
// 颜色主题 / 光标大小与颜色 / 自定义主题导入。偏好保存在手机本地 localStorage，
// 是否生效以服务端 /licence 的 usable 为准：未授权时页面加载一律回落默认主题+默认光标
// （已保存的偏好不清除，装上许可证后自动恢复）。外观类功能在页面侧强制；
// 服务端的强制点是超清配额与出图宽度，两边互不影响。
(function personalization() {
  const LS_THEME = 'pa.theme', LS_CURSOR = 'pa.cursor', LS_CUSTOM = 'pa.customTheme', LS_CURSOR_IMG = 'pa.cursorImg';
  const THEMES = [
    { key: 'dark', name: '深邃黑', free: true, meta: '#0A0B0D' },
    { key: 'light', name: '暖白', free: false, meta: '#f2f3f5' },
    { key: 'blue', name: '海洋蓝', free: false, meta: '#101a2b' },
    { key: 'purple', name: '暗夜紫', free: false, meta: '#171024' },
    { key: 'custom', name: '自定义', free: false, meta: '#15161a' }
  ];
  const DOT_COLORS = ['#ffd166', '#6ee7a0', '#74c0fc', '#ff8787', '#ffffff', '#ff9de2'];
  const DOT_DEFAULT = { size: 10, color: '#ffd166' };
  // 2026-10-31：自定义取色器用的主题字段（顺序就是设置面板里的顺序）
  const THEME_FIELDS = [
    { k: 'bodyBg', name: '背景', def: '#0b0b0d' },
    { k: 'headerBg', name: '顶栏', def: '#15161a' },
    { k: 'btnBg', name: '按钮', def: '#24262b' },
    { k: 'btnColor', name: '文字', def: '#c9ccd1' },
    { k: 'accent', name: '强调', def: '#8CE68C' }
  ];
  // 光标形状（2026-10-29 新增；2026-10-30 规则澄清，用户拍板）：
  //   五种内置形状（圆点/圆环/十字/箭头/方框）全部可调颜色 + 大小；
  //   只有用户自定义导入的图片（custom）只能调大小，不可调颜色（图片自带颜色，染色无意义）。
  // colorable 是设置面板禁用色板的唯一依据（syncColorRow）。
  const CURSOR_SHAPES = {
    dot: { name: '圆点', icon: '●', colorable: true },
    ring: { name: '圆环', icon: '◯', colorable: true },
    cross: { name: '十字', icon: '✚', colorable: true },
    arrow: { name: '箭头', icon: '➤', colorable: true },
    square: { name: '方框', icon: '▢', colorable: true },
    custom: { name: '自定义', icon: '🖼', colorable: false }
  };
  const CURSOR_SHAPE_KEYS = ['dot', 'ring', 'cross', 'arrow', 'square', 'custom'];

  // 主题 = 覆盖样式表，只影响主界面（顶栏/按钮/提示条/输入条）；画面区永远黑底，不动。
  const THEME_CSS = ''
    + 'body.pa-t-light{background:#eceef1;color:#33373d}'
    + 'body.pa-t-light header{background:#ffffff;border-bottom-color:#d9dce1}'
    + 'body.pa-t-light button{background:#e7e9ee;color:#33373d;border-color:#c9ced5}'
    + 'body.pa-t-light button.on{background:#2f9e4f;border-color:#268543;color:#ffffff}'
    + 'body.pa-t-light select{background:#e7e9ee;color:#33373d;border-color:#c9ced5}'
    + 'body.pa-t-light #hint{background:#e3e6ea;color:#5c6169}'
    + 'body.pa-t-light #stat,body.pa-t-light #hud{color:#5c6169}'
    + 'body.pa-t-light #kbbar,body.pa-t-light #cmdbar{background:#f5f6f8;border-top-color:#d9dce1}'
    + 'body.pa-t-light #kbtext,body.pa-t-light #cmdtext{background:#ffffff;color:#22252b;border-color:#c9ced5}'
    + 'body.pa-t-light #cmdout{background:#f1f2f5;color:#33373d;border-color:#d9dce1}'
    + 'body.pa-t-light #note{color:#5c6169}'
    + 'body.pa-t-light .ripple{border-color:#2f9e4f}'
    + 'body.pa-t-blue{background:#0a1220;color:#c6d4e8}'
    + 'body.pa-t-blue header{background:#101a2b;border-bottom-color:#1d2c44}'
    + 'body.pa-t-blue button{background:#16233a;color:#c6d4e8;border-color:#26395a}'
    + 'body.pa-t-blue button.on{background:#1f5f8f;border-color:#2a78b0;color:#eaf6ff}'
    + 'body.pa-t-blue select{background:#16233a;color:#c6d4e8;border-color:#26395a}'
    + 'body.pa-t-blue #hint{background:#0d1626;color:#7286a3}'
    + 'body.pa-t-blue #stat,body.pa-t-blue #hud{color:#7286a3}'
    + 'body.pa-t-blue #kbbar,body.pa-t-blue #cmdbar{background:#0f182a;border-top-color:#1d2c44}'
    + 'body.pa-t-blue #kbtext,body.pa-t-blue #cmdtext{background:#16233a;color:#dce8f8;border-color:#26395a}'
    + 'body.pa-t-blue #cmdout{background:#0c1424;color:#b9c9e0;border-color:#1d2c44}'
    + 'body.pa-t-blue #note{color:#7286a3}'
    + 'body.pa-t-blue .ripple{border-color:#74c0fc}'
    + 'body.pa-t-purple{background:#100a1c;color:#d6cbe8}'
    + 'body.pa-t-purple header{background:#171024;border-bottom-color:#2a1f3d}'
    + 'body.pa-t-purple button{background:#211634;color:#d6cbe8;border-color:#372952}'
    + 'body.pa-t-purple button.on{background:#6b3fa0;border-color:#8a56c7;color:#f4ecff}'
    + 'body.pa-t-purple select{background:#211634;color:#d6cbe8;border-color:#372952}'
    + 'body.pa-t-purple #hint{background:#130c20;color:#8d7fa8}'
    + 'body.pa-t-purple #stat,body.pa-t-purple #hud{color:#8d7fa8}'
    + 'body.pa-t-purple #kbbar,body.pa-t-purple #cmdbar{background:#150e22;border-top-color:#2a1f3d}'
    + 'body.pa-t-purple #kbtext,body.pa-t-purple #cmdtext{background:#211634;color:#e6dcf5;border-color:#372952}'
    + 'body.pa-t-purple #cmdout{background:#100a1c;color:#c9bce0;border-color:#2a1f3d}'
    + 'body.pa-t-purple #note{color:#8d7fa8}'
    + 'body.pa-t-purple .ripple{border-color:#c39df0}';

  let styleEl = null, customStyleEl = null;
  function ensureStyle() {
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = 'paThemeCss';
      styleEl.textContent = THEME_CSS;
      document.head.appendChild(styleEl);
    }
    if (!customStyleEl) {
      customStyleEl = document.createElement('style');
      customStyleEl.id = 'paCustomCss';
      document.head.appendChild(customStyleEl);
    }
  }
  function isHex(c) { return typeof c === 'string' && /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(c.trim()); }
  // <input type="color"> 只吃 #rrggbb：#abc 要展开、8 位去掉 alpha；非法值回落默认
  function toColorInput(v, d) {
    if (!isHex(v)) return d;
    let s = String(v).trim().slice(1).toLowerCase();
    if (s.length === 3) s = s.split('').map((c) => c + c).join('');
    if (s.length === 8) s = s.slice(0, 6);
    return '#' + s;
  }
  function loadCustom() {
    try { const j = JSON.parse(localStorage.getItem(LS_CUSTOM) || 'null'); return (j && typeof j === 'object' && !Array.isArray(j)) ? j : null; } catch (e) { return null; }
  }
  // 自定义主题：所有字段可选，缺省回落深色默认值；只接受 #hex 颜色
  function buildCustomCss(j) {
    if (!j) return '';
    const g = (f, d) => (isHex(j[f]) ? String(j[f]).trim() : d);
    const bodyBg = g('bodyBg', '#0b0b0d'), textColor = g('textColor', '#c9ccd1');
    const headerBg = g('headerBg', '#15161a'), btnBg = g('btnBg', '#24262b');
    const btnColor = g('btnColor', textColor), btnBorder = g('btnBorder', '#33363d');
    const accent = g('accent', '#8CE68C'), inputBg = g('inputBg', '#22252b');
    return ''
      + 'body.pa-t-custom{background:' + bodyBg + ';color:' + textColor + '}'
      + 'body.pa-t-custom header{background:' + headerBg + ';border-bottom-color:' + btnBorder + '}'
      + 'body.pa-t-custom button{background:' + btnBg + ';color:' + btnColor + ';border-color:' + btnBorder + '}'
      + 'body.pa-t-custom button.on{background:' + accent + ';border-color:' + accent + ';color:#0b0b0d}'
      + 'body.pa-t-custom select{background:' + btnBg + ';color:' + btnColor + ';border-color:' + btnBorder + '}'
      + 'body.pa-t-custom #hint{background:' + headerBg + ';color:' + btnColor + '}'
      + 'body.pa-t-custom #stat,body.pa-t-custom #hud{color:' + btnColor + '}'
      + 'body.pa-t-custom #kbbar,body.pa-t-custom #cmdbar{background:' + headerBg + ';border-top-color:' + btnBorder + '}'
      + 'body.pa-t-custom #kbtext,body.pa-t-custom #cmdtext{background:' + inputBg + ';color:' + textColor + ';border-color:' + btnBorder + '}'
      + 'body.pa-t-custom #cmdout{background:' + bodyBg + ';color:' + textColor + ';border-color:' + btnBorder + '}'
      + 'body.pa-t-custom #note{color:' + btnColor + '}'
      + 'body.pa-t-custom .ripple{border-color:' + accent + '}';
  }
  function themeByKey(k) { for (const t of THEMES) { if (t.key === k) return t; } return THEMES[0]; }
  function applyTheme(key) {
    ensureStyle();
    const t = themeByKey(key);
    document.body.classList.remove('pa-t-dark', 'pa-t-light', 'pa-t-blue', 'pa-t-purple', 'pa-t-custom');
    if (t.key !== 'dark') document.body.classList.add('pa-t-' + t.key);
    if (t.key === 'custom') customStyleEl.textContent = buildCustomCss(loadCustom());
    try {
      const m = document.querySelector('meta[name="theme-color"]');
      if (m) m.setAttribute('content', t.meta);
    } catch (e) { }
  }
  // 把一个元素渲染成指定光标形状（#dot 与设置面板里的预览共用同一套逻辑）
  function styleShapeEl(el, shape, color, imgData) {
    if (!el) return;
    const s = CURSOR_SHAPES[shape] ? shape : 'dot';
    // .cursorDot 基类自带黄底/圆角/黑光晕：内联清成 '' 会漏出类样式（实测圆环内是黄的），
    // 所以每个属性都显式设中性值，再按形状覆盖。
    el.style.background = 'transparent';
    el.style.border = 'none';
    el.style.borderRadius = '0';
    el.style.clipPath = 'none';
    el.style.boxShadow = 'none';
    el.style.filter = 'none';
    el.style.backgroundSize = '';
    el.style.backgroundPosition = '';
    el.style.backgroundRepeat = '';
    el.style.boxSizing = 'border-box';
    // 2026-10-30 规则澄清：五种内置形状全部吃 color（用户选的色板颜色，已校验 #hex）；
    // 原来除圆点外固定白色，与"官方形状可调颜色"的口径不符。custom（图片）不吃颜色。
    if (s === 'dot') {
      el.style.background = color;
      el.style.borderRadius = '50%';
      el.style.boxShadow = '0 0 6px #000';
    } else if (s === 'ring') {
      el.style.border = '2px solid ' + color;
      el.style.borderRadius = '50%';
      el.style.filter = 'drop-shadow(0 0 2px rgba(0,0,0,.9))';
    } else if (s === 'square') {
      el.style.border = '2px solid ' + color;
      el.style.borderRadius = '2px';
      el.style.filter = 'drop-shadow(0 0 2px rgba(0,0,0,.9))';
    } else if (s === 'cross') {
      el.style.backgroundImage = 'linear-gradient(' + color + ',' + color + '), linear-gradient(' + color + ',' + color + ')';
      el.style.backgroundSize = '2px 100%, 100% 2px';
      el.style.backgroundPosition = 'center, center';
      el.style.backgroundRepeat = 'no-repeat, no-repeat';
      el.style.filter = 'drop-shadow(0 0 2px rgba(0,0,0,.9))';
    } else if (s === 'arrow') {
      el.style.background = color;
      el.style.clipPath = 'polygon(10% 2%, 10% 75%, 28% 60%, 42% 90%, 56% 83%, 41% 55%, 65% 53%)';
      el.style.filter = 'drop-shadow(0 0 2px rgba(0,0,0,.9))';
    } else if (s === 'custom') {
      if (imgData) {
        el.style.backgroundImage = 'url("' + imgData + '")';
        el.style.backgroundSize = 'contain';
        el.style.backgroundPosition = 'center';
        el.style.backgroundRepeat = 'no-repeat';
        el.style.filter = 'drop-shadow(0 0 2px rgba(0,0,0,.9))';
      } else {
        // 选了自定义但还没导入图片：回落默认圆点，别让客户看到隐形光标
        el.style.background = color;
        el.style.borderRadius = '50%';
        el.style.boxShadow = '0 0 6px #000';
      }
    }
  }
  function applyCursor(cfg) {
    const d = document.getElementById('dot');
    if (!d) return;
    const size = Math.max(6, Math.min(24, Math.round(Number(cfg && cfg.size) || DOT_DEFAULT.size)));
    const color = isHex(cfg && cfg.color) ? String(cfg.color).trim() : DOT_DEFAULT.color;
    const shape = CURSOR_SHAPES[cfg && cfg.shape] ? cfg.shape : 'dot';
    const half = Math.round(size / 2);
    d.style.width = size + 'px';
    d.style.height = size + 'px';
    d.style.margin = ('-' + half) + 'px 0 0 ' + ('-' + half) + 'px';
    styleShapeEl(d, shape, color, shape === 'custom' ? loadCursorImg() : null);
  }
  function loadTheme() { try { return String(localStorage.getItem(LS_THEME) || 'dark'); } catch (e) { return 'dark'; } }
  function loadCursor() {
    try { const j = JSON.parse(localStorage.getItem(LS_CURSOR) || 'null'); return (j && typeof j === 'object') ? j : null; } catch (e) { return null; }
  }
  function saveTheme(k) { try { localStorage.setItem(LS_THEME, k); } catch (e) { } }
  function saveCursor(c) { try { localStorage.setItem(LS_CURSOR, JSON.stringify(c)); } catch (e) { } }
  function saveCustom(j) { try { localStorage.setItem(LS_CUSTOM, JSON.stringify(j)); } catch (e) { } }
  // 自定义光标图片（dataURL）。只认 data: 前缀，别的一律当没存过。
  function loadCursorImg() {
    try { const s = localStorage.getItem(LS_CURSOR_IMG); return (typeof s === 'string' && s.slice(0, 5) === 'data:') ? s : null; } catch (e) { return null; }
  }
  function saveCursorImg(dataUrl) { try { localStorage.setItem(LS_CURSOR_IMG, String(dataUrl)); return true; } catch (e) { return false; } }
  function clearCursorImg() { try { localStorage.removeItem(LS_CURSOR_IMG); } catch (e) { } }
  // 页面加载与许可证状态变化时调用：未授权一律回落默认（偏好保留不清除）
  function applyAll(licensed) {
    if (licensed) {
      applyTheme(loadTheme());
      applyCursor(loadCursor() || DOT_DEFAULT);
    } else {
      applyTheme('dark');
      applyCursor(DOT_DEFAULT);
    }
  }
  window.__paP13n = {
    THEMES: THEMES, DOT_COLORS: DOT_COLORS, DOT_DEFAULT: DOT_DEFAULT,
    CURSOR_SHAPES: CURSOR_SHAPES, CURSOR_SHAPE_KEYS: CURSOR_SHAPE_KEYS,
    applyAll: applyAll, applyTheme: applyTheme, applyCursor: applyCursor,
    styleShapeEl: styleShapeEl,
    loadTheme: loadTheme, loadCursor: loadCursor, loadCustom: loadCustom,
    loadCursorImg: loadCursorImg, saveCursorImg: saveCursorImg, clearCursorImg: clearCursorImg,
    saveTheme: saveTheme, saveCursor: saveCursor, saveCustom: saveCustom,
    isHex: isHex, themeByKey: themeByKey,
    THEME_FIELDS: THEME_FIELDS, toColorInput: toColorInput
  };
})();

// ---- 许可证 / 支持入口 ------------------------------------------------------
// 刻意用 JS 动态注入，不改原有 HTML/CSS 模板：改动面最小，出问题也只影响这一块。
//
// 两种表现：
//   未授权  → 整屏遮罩，显示机器码 + 联系方式 + 收款码（客户唯一的出路就在这）
//   已授权  → 右下角一个小按钮（仅在 support.enabled 时出现），点了看购买/捐赠信息
// 已授权且 support.enabled=false 时，页面上一点都不多。
(function licenceUI() {
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));

  function readLicence() {
    const u = new URL(location.href);
    u.pathname = '/licence';
    if (!u.searchParams.get('k') && window.__pageKey) u.searchParams.set('k', window.__pageKey);
    return fetch(u.toString(), { cache: 'no-store' }).then((r) => r.json());
  }

  function copyText(t) {
    try {
      if (navigator.clipboard) { navigator.clipboard.writeText(t); return true; }
    } catch (e) { }
    try {
      const ta = document.createElement('textarea');
      ta.value = t; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select(); document.execCommand('copy');
      ta.remove(); return true;
    } catch (e) { return false; }
  }

  // 2026-11-06 免费化：这里原来渲染「联系方式 + 支付宝/微信收款码」。
  // 现在不再收款，也不再放联系方式（branding 里的收款码/联系.txt 都不随包发），
  // 只保留一句可选的说明文案（support.note），其它交给「关于」面板。
  function supportHtml(lic, compact) {
    const s = lic.support || {};
    const note = String(s.note || '').trim();
    if (!note) return '';
    return '<div style="color:#8b9098;font-size:12.5px;line-height:1.7">' + esc(note) + '</div>';
  }

  function machineCodeHtml(lic) {
    if (!lic.machineCode) return '';
    return '<div style="margin:16px 0 0">'
      + '<div style="color:#8b9098;font-size:12px;margin-bottom:4px">本机机器码（换电脑时用来找回自己的设置）</div>'
      + '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
      + '<code style="font:15px/1.4 ui-monospace,Consolas,monospace;color:#e8eaee;background:#14151a;'
      + 'border:1px solid #24262e;border-radius:8px;padding:8px 10px;user-select:all" id="licMachine">' + esc(lic.machineCode) + '</code>'
      + '<button id="licCopy" style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;border-radius:8px;'
      + 'padding:8px 12px;font-size:13px;cursor:pointer">复制</button>'
      + '</div></div>';
  }

  // ---- 作者 B 站主页（2026-11-10 加；同日改版：卡片化 + 号召关注）------------------
  // 教程视频（下载 / 安装 / 使用）都放在这里。用**直连**的 space 地址，不用 b23.tv 短链：
  // 直连少一次 302 跳转（更快），也不带分享会话参数、不会过期。
  // 文案全部来自 product.config.json 的 support.bili —— 以后改字不用动代码。
  function biliBlockHtml(lic) {
    const b = (lic.support && lic.support.bili) || null;
    if (!b || b.enabled === false) return '';
    const url = String(b.url || '').trim();
    if (!/^https:\/\/\S+$/i.test(url)) return '';
    const name = String(b.name || '').trim() || 'B 站';
    const note = String(b.note || '').trim() || '教程 / 更新 / 答疑都在这里';
    const cta = String(b.cta || '').trim() || '去 B 站关注支持';
    const cheer = String(b.cheer || '').trim() || '如果「轻屏」帮到了你，点个关注就是最大的支持。';
    return '<div style="margin:18px 0 0;border-radius:14px;padding:14px 15px;'
      + 'background:linear-gradient(135deg,rgba(251,114,153,.17),rgba(0,161,214,.13));'
      + 'border:1px solid rgba(251,114,153,.36)">'
      + '<div style="display:flex;align-items:center;gap:11px">'
      + '<div style="width:38px;height:38px;border-radius:11px;flex:0 0 auto;'
      + 'background:linear-gradient(135deg,#FB7299,#00A1D6);display:flex;align-items:center;justify-content:center;'
      + 'box-shadow:0 3px 12px rgba(251,114,153,.38)">'
      + '<svg viewBox="0 0 24 24" width="19" height="19" fill="#fff" aria-hidden="true">'
      + '<path d="M7.6 3.2 10.4 6h3.2l2.8-2.8 1.3 1.3L16.1 6H18a3 3 0 0 1 3 3v9a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V9a3 3 0 0 1 3-3h1.9L6.3 4.5zM6 8a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9a1 1 0 0 0-1-1zm3.2 3.1 5.2 2.9-5.2 2.9z"/></svg>'
      + '</div>'
      + '<div style="min-width:0">'
      + '<div style="color:#fff;font-size:14px;font-weight:600;line-height:1.3">' + esc(name) + ' · B 站</div>'
      + '<div style="color:#c9ccd1;font-size:11.5px;line-height:1.5;margin-top:2px">' + esc(note) + '</div>'
      + '</div></div>'
      + '<a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer" '
      + 'style="margin-top:12px;display:block;text-align:center;'
      + 'background:linear-gradient(135deg,#FB7299,#00A1D6);text-decoration:none;'
      + 'border-radius:10px;padding:10px 14px;box-shadow:0 4px 14px rgba(251,114,153,.28)">'
      + '<span style="color:#fff;font-size:13.5px;font-weight:600;'
      + '-webkit-text-fill-color:#fff;text-shadow:0 1px 2px rgba(0,0,0,.18)">' + esc(cta) + '</span></a>'
      + '<div style="color:#8b9098;font-size:11.5px;line-height:1.6;margin-top:9px">' + esc(cheer) + '</div>'
      + '</div>';
  }

  // ---- 「分享给朋友」（2026-10-30 加）------------------------------------------
  // 和「支持/购买」放在同一个面板里：产品要推广，但**绝不能**把当前访问地址（带 k= 的钥匙）转出去。
  // 分享文案来自 product.config.json 的 share.text，{link} 会被替换成 share.link。
  // 用 navigator.share（手机系统分享面板）优先，不支持就退回"复制文案"。
  function shareBlockHtml(lic) {
    const s = lic.share || {};
    if (s.enabled === false) return '';
    const link = String(s.link || '').trim();
    const tpl = String(s.text || '').trim()
      || '我在用「轻屏」：手机就能看电脑屏幕，还能点、能打字，出门在外很方便。\n免费下载（手机浏览器打开就能用）：{link}';
    const text = tpl.replace(/\{link\}/g, link || '（联系我拿安装包）');
    const title = String(s.title || '分享给朋友');
    let h = '<div style="margin:16px 0 0;padding-top:14px;border-top:1px solid #23252c">'
      + '<div style="color:#8b9098;font-size:12px;margin-bottom:6px">' + esc(title) + '</div>'
      + '<pre id="shareText" style="margin:0;white-space:pre-wrap;word-break:break-word;'
      + 'font:12.5px/1.7 system-ui,-apple-system,"Microsoft YaHei",sans-serif;color:#c9ccd1;'
      + 'background:#14151a;border:1px solid #24262e;border-radius:8px;padding:10px;user-select:all">'
      + esc(text) + '</pre>'
      + '<div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:9px">'
      + '<button id="shareCopy" style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;'
      + 'border-radius:8px;padding:8px 13px;font-size:13px;cursor:pointer">复制分享文案</button>'
      + (typeof navigator !== 'undefined' && navigator.share
        ? '<button id="shareSend" style="background:#2f6feb;color:#fff;border:0;border-radius:8px;'
          + 'padding:8px 14px;font-size:13px;cursor:pointer">用系统分享…</button>'
        : '')
      + '</div>'
      + '<div style="color:#6b7078;font-size:11.5px;line-height:1.6;margin-top:8px">'
      + '只转发这段文字就够了——别把上面带 <code>k=</code> 的完整地址发给别人，那是你这台电脑的钥匙。</div>'
      + '</div>';
    return h;
  }

  // 原「未授权整屏遮罩」blockPage 已删除（半免费 2026-10-29）：免费模式不再拦画面，
  // 粘贴许可证的激活入口移进设置面板「许可证」分区（见 bindLicencePaste）。


  // ---- 右下角两个常驻按钮：齿轮（设置） + 心形（支持）----------------------------
  // 用内嵌 SVG 而不是 emoji/图片：emoji 在不同手机上长相差异大，图片要多一次请求。
  // 46×46 是手机可点的合适尺寸，两个并排放在底部提示条上方，不挡内容。
  const ICON_GEAR = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" '
    + 'stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">'
    + '<circle cx="12" cy="12" r="3.2"/>'
    + '<path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34'
    + ' 1.7 1.7 0 0 0-1.03 1.56V21a2 2 0 1 1-4 0v-.09A1.7 1.7 0 0 0 8.9 19.3a1.7 1.7 0 0 0-1.87.34l-.06.06'
    + 'a2 2 0 1 1-2.83-2.83l.06-.06a1.7 1.7 0 0 0 .34-1.87 1.7 1.7 0 0 0-1.56-1.03H3a2 2 0 1 1 0-4h.09'
    + 'A1.7 1.7 0 0 0 4.7 8.9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34'
    + 'H9a1.7 1.7 0 0 0 1.03-1.56V3a2 2 0 1 1 4 0v.09A1.7 1.7 0 0 0 15.1 4.7a1.7 1.7 0 0 0 1.87-.34l.06-.06'
    + 'a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87V9a1.7 1.7 0 0 0 1.56 1.03H21a2 2 0 1 1 0 4h-.09'
    + 'A1.7 1.7 0 0 0 19.4 15z"/></svg>';
  const ICON_HEART = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" '
    + 'stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">'
    + '<path d="M20.8 5.6a5.1 5.1 0 0 0-7.2 0L12 7.2l-1.6-1.6a5.1 5.1 0 1 0-7.2 7.2L12 21.6l8.8-8.8'
    + 'a5.1 5.1 0 0 0 0-7.2z"/></svg>';
  // 套餐按钮图标（价签）——2026-10-30 加：和设置/支持同一套圆形按钮
  const ICON_PRICE = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" '
    + 'stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">'
    + '<path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3.3 13.3a2 2 0 0 1-.6-1.5l.2-6.1a2 2 0 0 1 1.9-1.9l6.1-.2'
    + 'a2 2 0 0 1 1.5.6l7.3 7.3a2 2 0 0 1 0 2.8z"/>'
    + '<circle cx="8.2" cy="8.2" r="1.3"/></svg>';
  const BTN_CSS = 'width:34px;height:34px;display:flex;align-items:center;justify-content:center;'
    + 'border-radius:50%;background:rgba(18,20,26,.88);color:var(--accent);border:1px solid rgba(var(--accent-rgb),.34);'
    + 'cursor:pointer;padding:0;-webkit-tap-highlight-color:transparent;'
    + 'box-shadow:0 2px 12px rgba(0,0,0,.5)';

  function makeBtn(id, iconHtml, title) {
    const b = document.createElement('button');
    b.id = id;
    b.type = 'button';
    b.title = title;
    b.setAttribute('aria-label', title);
    b.style.cssText = BTN_CSS;
    b.innerHTML = iconHtml;
    return b;
  }

  // 通用弹层（设置 / 支持共用外观）
  function openSheet(titleText, bodyHtml, closeId) {
    // 2026-11-08 UI 改版第 4 批：从"中间的小弹窗"改成"从底部上滑的全屏面板"。
    // 手机上小弹窗里滚几百个开关很难受，底部面板能贴到拇指、滚动更顺。
    const mask = document.createElement('div');
    mask.style.cssText = 'position:fixed;inset:0;z-index:99998;background:rgba(0,0,0,.6);'
      + 'display:flex;align-items:flex-end;justify-content:center';
    const box = document.createElement('div');
    box.className = 'paSetBox';
    box.style.cssText = 'max-width:600px;width:100%;max-height:92vh;overflow:auto;-webkit-overflow-scrolling:touch;'
      + 'background:#0F1116;color:#E8EAEE;border:1px solid rgba(255,255,255,.09);border-bottom:0;'
      + 'border-radius:22px 22px 0 0;padding:0 16px calc(22px + env(safe-area-inset-bottom, 0px));'
      + 'font:15px/1.65 system-ui,-apple-system,"Microsoft YaHei",sans-serif;'
      + 'box-shadow:0 -14px 64px rgba(0,0,0,.72)';
    box.innerHTML = '<div class="paSetHead"><div class="paSetTitle">' + escHtml(titleText) + '</div>'
      + '<button id="' + closeId + '" class="paSetX" type="button" aria-label="关闭">×</button></div>'
      + bodyHtml;
    mask.appendChild(box);
    document.body.appendChild(mask);
    const close = () => mask.remove();
    mask.addEventListener('click', (e) => { if (e.target === mask) close(); });
    box.querySelector('#' + closeId).addEventListener('click', close);
    return box;
  }

  // ---- 设置面板 ---------------------------------------------------------------
  // 用「可折叠分区卡片 + 四个页签」的排版：标题一行、点一下收起，展开状态会记住。
  // 2026-11-08：原来的 DEFAULT_CLOSED（首次打开默认收起哪几组）已经删掉——
  // 分页之后每页只剩 3-5 张卡，默认全展开更顺手，不必再点两下。
  function secClosedList() {
    try {
      const raw = localStorage.getItem('setSec.closed');
      if (raw === null) return null;                  // 从没手动收过：用默认收起列表
      const a = JSON.parse(raw);
      return Array.isArray(a) ? a : null;
    } catch (e) { return null; }
  }
  // 2026-11-08：设置面板分页。用「分区标题 → 页签」的映射表来归属，
  // 这样 14 处 setSection 调用一个字都不用改（改调用点最容易漏参数出错）。
  const SET_TAB_OF = {
    '许可证（可选）': 'about',
    '这台电脑的机器码': 'about',
    '连接与画面': 'basic',
    '网络连接体检': 'net',
    '剪贴板（手机 ↔ 电脑）': 'func',
    '传文件（手机 ↔ 电脑）': 'func',
    '串流玩游戏（Moonlight）': 'func',
    '画质与流量': 'basic',
    '外观（主题 / 光标）': 'basic',
    '防窥屏': 'func',
    '定时开关机（这台电脑）': 'func',
    '没有网络时（离线模式）': 'net',
    '出问题时导出诊断': 'about',
    '版本与更新': 'about'
  };
  // 2026-11-27（用户要求「设置更紧凑、更人性化」）：折叠卡头右侧的一句话摘要。
  // 收起状态也能看出这张卡里有什么，不用靠「挨个点开找」。
  // 命中不到就只显示标题（不报错，也不留空位）。
  const SEC_SUB = {
    '许可证（可选）': '未激活 / 粘贴激活码',
    '这台电脑的机器码': '复制给作者、续期用',
    '连接与画面': '地址 · 实时帧率 · 状态数字',
    '网页应用': '把电脑上的网页加到手机',
    '界面': '主题 · 按钮大小 · 手势',
    '手势说明': '单指 / 双指 / 三指怎么用',
    '网络连接体检': 'Tailscale · 局域网 · 端口',
    '剪贴板（手机 ↔ 电脑）': '读电脑剪贴板 / 发送文字',
    '传文件（手机 ↔ 电脑）': '上传 · 下载 · 最近文件',
    '串流玩游戏（Moonlight）': '高性能模式 · 配对',
    '画质与流量': '清晰度 · 帧率 · 码率',
    '外观（主题 / 光标）': '光标样式 · 设备记忆',
    '防窥屏': '遮住电脑屏 · 锁本机输入',
    '定时开关机（这台电脑）': '定时关机 / 唤醒',
    '没有网络时（离线模式）': '局域网 · 热点 · USB',
    '出问题时导出诊断': '一键生成报告',
    '版本与更新': '当前版本 · 检查更新'
  };
  function setSection(title, inner, tab) {
    const saved = secClosedList();
    // 分页之后每页只剩 3-5 张卡片，默认全展开；用户手动收过的仍然记住
    const closed = (saved === null) ? false : (saved.indexOf(title) >= 0);
    const tabKey = tab || SET_TAB_OF[title] || 'basic';
    const sub = SEC_SUB[title];
    return '<div class="setSec' + (closed ? ' closed' : '') + '" data-title="' + escHtml(title) + '"'
      + ' data-tab="' + escHtml(tabKey) + '">'
      + '<div class="secHead"><span class="secTitle">' + escHtml(title) + '</span>'
      + (sub ? '<span class="secSub">' + escHtml(sub) + '</span>' : '')
      + '<span class="secChev">▾</span></div>'
      + '<div class="secBody">' + inner + '</div></div>';
  }
  // ---- 网页应用（2026-11-24 新增）------------------------------------------
  // 把电脑上的本机 Web 服务（只允许 127.0.0.1）加进来看：/app/<id>/ 反代到 127.0.0.1:<port>。
  // 入口复用 tailnet serve（443 → 8660），不给客户再加端口；发布版默认空列表，任何应用都由用户自己加。
  function webAppsInner() {
    // 2026-11-24【小白友好】：不再让人先想"端口"。先自动列出这台电脑上正在跑的网页，点「添加」即可；
    // 手动填端口收进"知道端口时"的折叠区。
    var h = '<div style="font-size:12px;color:#5F666F;line-height:1.6;margin-bottom:10px">'
      + '这台电脑上正在运行的网页会列在下面，点「＋」就能加到手机。<br>'
      + '入口只在 Tailscale 网络内有效，别人扫不到。</div>'
      + '<div style="display:flex;align-items:center;gap:8px;margin-bottom:6px">'
      + '<div style="font-size:13px;color:#C6CCD4;flex:1">检测到的网页服务</div>'
      + '<button id="waScan" style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;border-radius:8px;padding:6px 10px;font:inherit">重新检测</button>'
      + '</div><div id="waFound" style="font-size:12.5px;color:#6b7079;padding:2px 0 8px">检测中…</div>'
      + '<div style="font-size:13px;color:#C6CCD4;margin:10px 0 4px">已添加</div>'
      + '<div id="waList"></div>'
      + '<details style="margin-top:10px"><summary style="font-size:12.5px;color:#7d838d;cursor:pointer">知道端口？手动添加</summary>'
      + '<div style="display:flex;gap:8px;align-items:center;margin-top:8px">'
      + '<input id="waName" placeholder="名称（如 AI 网页版）" maxlength="40" style="flex:1;min-width:0;background:#14161c;color:#e8eaee;border:1px solid #34383f;border-radius:9px;padding:9px 11px;font:inherit">'
      + '<input id="waPort" placeholder="端口 或 完整地址（含 token）" inputmode="numeric" maxlength="60" style="width:132px;background:#14161c;color:#e8eaee;border:1px solid #34383f;border-radius:9px;padding:9px 11px;font:inherit">'
      + '<button id="waAdd" style="background:#2f6feb;color:#fff;border:0;border-radius:9px;padding:9px 14px;font:inherit">添加</button>'
      + '</div></details>'
      + '<div id="waMsg" style="font-size:12.5px;color:#868c96;margin-top:8px"></div>';
    return h;
  }
  function webAppsBind(box) {
    try { if (!box) return; } catch (e) { }
    var listEl = box.querySelector('#waList');
    var msgEl = box.querySelector('#waMsg');
    var nameEl = box.querySelector('#waName');
    var portEl = box.querySelector('#waPort');
    var addEl = box.querySelector('#waAdd');
    function msg(t, c) { if (msgEl) { msgEl.textContent = t || ''; msgEl.style.color = c || '#868c96'; } }
    function row(a) {
      var st = a.enabled ? '' : '<span style="color:#e0a03a">（已停用）</span>';
      var online = a.online && a.online.online;
      var dot = (online === true) ? '#6bbf7a' : (online === false ? '#c05555' : '#6b7079');
      var dotTitle = (online === true) ? '在线' : (online === false ? '离线' : '未知');
      // 2026-11-24【紧凑】已添加：一行「状态点 + 名字 :端口 + 打开 + ⋯」，停用/删除收进 ⋯ 里
      var sid = escHtml(a.id);
      return '<div style="padding:5px 0">'
        + '<div style="display:flex;gap:6px;align-items:center">'
        + '<span title="' + dotTitle + '" style="flex:0 0 7px;height:7px;border-radius:50%;background:' + dot + '"></span>'
        + '<div style="flex:1;min-width:0;font-size:13px;color:#E8EAEE;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">'
        + escHtml(a.name) + ' <span style="color:#6b7079;font-size:11px">:' + a.port + '</span>' + st + '</div>'
        + '<button data-wa="open" data-id="' + sid + '" data-direct="' + (a.direct ? '1' : '') + '" data-ext="' + escHtml(a.url || '') + '" style="background:#2f6feb;color:#fff;border:0;border-radius:8px;padding:5px 10px;font:inherit;font-size:12.5px">打开</button>'
        + ''
        + '<button data-wa="more" data-id="' + sid + '" style="background:#2a2d36;color:#C6CCD4;border:1px solid #3a3e4a;border-radius:8px;padding:5px 8px;font:inherit;font-size:12.5px">⋯</button>'
        + '</div>'
        + '<div id="wam-' + sid + '" style="display:none;gap:6px;margin:5px 0 0 13px">'
        + '<button data-wa="toggle" data-id="' + sid + '" style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;border-radius:7px;padding:4px 10px;font:inherit;font-size:12px">' + (a.enabled ? '停用' : '启用') + '</button>'
        + '<button data-wa="del" data-id="' + sid + '" style="background:#2a2d36;color:#e8a0a0;border:1px solid #3a3e4a;border-radius:7px;padding:4px 10px;font:inherit;font-size:12px">删除</button>'
        + '</div></div>';
    }
    function render(apps) {
      if (!listEl) return;
      if (!apps || !apps.length) { listEl.innerHTML = '<div style="font-size:12.5px;color:#6b7079;padding:6px 0">还没有添加。从上面「检测到的网页服务」里点添加即可。</div>'; return; }
      listEl.innerHTML = apps.map(row).join('');
    }
    async function load() {
      try {
        var r = await fetch('/webapps?k=' + encodeURIComponent(KEY), { cache: 'no-store' });
        var j = await r.json();
        render((j && j.apps) || []);
      } catch (e) { msg('读取失败：' + (e && e.message), '#e08a8a'); }
    }
    async function post(p, b) {
      var r = await fetch(p + '?k=' + encodeURIComponent(KEY), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
      return await r.json();
    }
    // 2026-11-24【小白友好】：自动发现 —— 列出这台电脑上能访问的网页，用户点「添加」即可，不用懂端口
    var foundEl = box.querySelector('#waFound');
    var scanEl = box.querySelector('#waScan');
    async function doAdd(nm, pt) {
      var j = await post('/webapps/add', { name: nm, port: pt });
      if (!j.ok) { msg(j.error || '添加失败', '#e08a8a'); return false; }
      msg(j.reachable ? ('已添加「' + nm + '」，可连 ✅') : ('已添加「' + nm + '」，但现在连不上（应用可能没启动）'), j.reachable ? '#6bbf7a' : '#e0a03a');
      await load();
      await scan(false);
      return true;
    }
    function renderFound(found) {
      if (!foundEl) return;
      if (!found || !found.length) { foundEl.innerHTML = '没检测到没添加过的网页服务。若你确定有，用下面的「手动添加」。'; return; }
      // 2026-11-24【紧凑】检测结果改成横向胶囊：一条只占一小块，不占整行、不用滑半天
      foundEl.innerHTML = '<div style="display:flex;flex-wrap:wrap;gap:6px">'
        + found.map(function (f) {
          var nm = String(f.name || '网页服务');
          return '<span style="display:inline-flex;align-items:center;gap:4px;max-width:100%;padding:4px 4px 4px 9px;'
            + 'background:#1c2028;border:1px solid #2c313b;border-radius:999px;font-size:12px;color:#C6CCD4">'
            + '<span style="max-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + escHtml(nm) + '</span>'
            + '<span style="color:#6b7079;font-size:11px">:' + f.port + '</span>'
            + '<button data-waf="' + f.port + '" data-name="' + escHtml(nm) + '" title="添加" '
            + 'style="width:22px;height:22px;line-height:20px;padding:0;background:#2f6feb;color:#fff;border:0;border-radius:50%;font-size:13px;font-weight:600">+</button>'
            + '</span>';
        }).join('') + '</div>';
    }
    async function scan(force) {
      if (foundEl) foundEl.textContent = '检测中…';
      try {
        var r = await fetch('/webapps/scan?k=' + encodeURIComponent(KEY) + (force ? '&force=1' : ''), { cache: 'no-store' });
        var j = await r.json();
        renderFound((j && j.found) || []);
      } catch (e) { if (foundEl) foundEl.textContent = '检测失败（稍后再点「重新检测」）'; }
    }
    if (foundEl) foundEl.addEventListener('click', async function (e) {
      var b = (e.target && e.target.closest) ? e.target.closest('button[data-waf]') : null;
      if (!b) return;
      b.disabled = true;
      try { await doAdd(b.getAttribute('data-name') || ('网页服务 :' + b.getAttribute('data-waf')), Number(b.getAttribute('data-waf'))); }
      catch (e2) { msg('添加失败：' + (e2 && e2.message), '#e08a8a'); }
      b.disabled = false;
    });
    if (scanEl) scanEl.addEventListener('click', function () { scan(true); });
    if (addEl) addEl.addEventListener('click', async function () {
      var nm = String((nameEl && nameEl.value) || '').trim();
      var pt = Number(String((portEl && portEl.value) || '').replace(/[^0-9]/g, ''));
      if (!nm) return msg('先填名称', '#e0a03a');
      if (!(pt >= 1024 && pt <= 49151)) return msg('端口要在 1024~49151 之间（避开系统动态端口）', '#e0a03a');
      addEl.disabled = true; msg('添加中…');
      try {
        var okAdd = await doAdd(nm, pt);
        if (okAdd && nameEl) nameEl.value = '';
        if (okAdd && portEl) portEl.value = '';
      } catch (e) { msg('添加失败：' + (e && e.message), '#e08a8a'); }
      addEl.disabled = false;
    });
    if (listEl) listEl.addEventListener('click', async function (e) {
      var b = (e.target && e.target.closest) ? e.target.closest('button[data-wa]') : null;
      if (!b) return;
      var act = b.getAttribute('data-wa');
      var id = b.getAttribute('data-id');
      if (act === 'open') {
        // 2026-11-24：direct 条目（如自用控制台）直接顶层打开；其余走带返回条的包装页
        var _dir = (b.getAttribute('data-direct') === '1');
        // 2026-11-24【子路径挂不住的 SPA】：带 url 的条目直接跳那个绝对地址（例如独立端口的服务）
        var _ext = b.getAttribute('data-ext') || '';
        if (_ext) {
          // 2026-11-26：给绝对地址加一次性参数，强制 WebView 重新加载（否则可能复用旧的空白缓存页）
          try { location.href = _ext + (_ext.indexOf('?') >= 0 ? '&' : '?') + 't=' + Date.now(); } catch (e) { }
          return;
        }
        // 带上 k：包装页的「返回画面」要用它回到带密钥的轻屏页面
        var u = _dir ? ('/app/' + encodeURIComponent(id) + '/') : ('/appwrap/' + encodeURIComponent(id) + '/?k=' + encodeURIComponent(KEY));
        try { var w = window.open(u, '_blank'); if (!w) location.href = u; }
        catch (e2) { location.href = u; }
        return;
      }
      if (act === 'more') {
        var pnl = box.querySelector('#wam-' + id);
        if (pnl) pnl.style.display = (pnl.style.display === 'flex') ? 'none' : 'flex';
        return;
      }
      if (act === 'reset') {
        try { location.href = '/app/' + encodeURIComponent(id) + '/?reset=1'; } catch (e) { }
        return;
      }
      if (act === 'toggle') {
        var cur = b.textContent === '停用';
        var j2 = await post('/webapps/toggle', { id: id, enabled: !cur });
        if (!j2.ok) return msg(j2.error || '操作失败', '#e08a8a');
        return render(j2.apps || []);
      }
      if (act === 'del') {
        msg('确定删除？再点一次删除按钮确认', '#e0a03a');
        b.setAttribute('data-wa', 'del2');
      } else if (act === 'del2') {
        var j3 = await post('/webapps/remove', { id: id });
        if (!j3.ok) return msg(j3.error || '删除失败', '#e08a8a');
        msg('已删除');
        return render(j3.apps || []);
      }
    });
    load();
    scan(false);
  }
  // 更多菜单里的「应用」入口：直接打开同一套网页应用面板（不用再进设置两层）
  window.paOpenApps = function () {
    try {
      var box = openSheet('网页应用', webAppsInner(), 'waClose');
      try { webAppsBind(box); } catch (e) { }
      return true;
    } catch (e) { return false; }
  };
  function setKv(k, v) {
    return '<div style="display:flex;gap:12px;padding:4px 0">'
      + '<div style="color:#868c96;font-size:13px;min-width:74px;flex-shrink:0">' + escHtml(k) + '</div>'
      + '<div style="flex:1;font-size:13px;word-break:break-all">' + v + '</div></div>';
  }

  // ---- 手势说明（2026-11-09）----
  // 除了作者本人，没人猜得到「双指=滚动、三指=缩放、长按=右键」。这些手势一直是隐形的。
  function gestureInner() {
    const g = function (k, v, note) {
      return '<div style="display:flex;gap:12px;padding:7px 0;border-bottom:1px solid rgba(255,255,255,.045)">'
        + '<div style="flex:0 0 108px;color:#C6CCD4;font-size:12.5px">' + k + '</div>'
        + '<div style="flex:1;color:#9AA1AB;font-size:12.5px;line-height:1.5">' + v
        + (note ? '<span style="color:#5F666F">（' + note + '）</span>' : '') + '</div></div>';
    };
    return '<div style="font-size:12px;color:#5F666F;margin-bottom:6px">在画面上操作时的手势，全部在手机上完成。</div>'
      + g('单指点击', '左键单击')
      + g('快速点两下', '左键双击')
      + g('单指长按', '右键（按住时圆环转满即触发）')
      + g('单指拖动', '拖动 / 移动光标')
      + g('双指上下滑', '滚动滚轮')
      + g('三指张开 / 捏合', '缩放', '按上面「缩放」里选的方式')
      + g('点画面', '收起工具条；工具条收起后点左边缘的小竖条叫出来');
  }

  // ---- 界面个性化（2026-11-08）：工具条把手位置 + 强调色 ----
  const PA_ACCENTS = [
    { name: '冷青', c: '#35D6C4' },
    { name: '深海蓝', c: '#4C8DFF' },
    { name: '星紫', c: '#A78BFA' },
    { name: '苔绿', c: '#5FD68A' },
    { name: '琥珀', c: '#FFB454' }
  ];
  function paAccentNow() {
    try { return String(localStorage.getItem('pa.accent') || '#35D6C4').toLowerCase(); } catch (e) { return '#35d6c4'; }
  }
  function paSideNow() {
    try { return localStorage.getItem('pa.handleSide') === 'right' ? 'right' : 'left'; } catch (e) { return 'left'; }
  }
  function interfaceInner() {
    const cur = paAccentNow();
    const side = paSideNow();
    function sideBtn(id, label, key) {
      const on = side === key;
      return '<button type="button" id="' + id + '" style="flex:1;padding:10px;border-radius:10px;cursor:pointer;'
        + 'background:' + (on ? 'rgba(var(--accent-rgb),.18)' : '#212530') + ';'
        + 'color:' + (on ? '#7FF0D8' : '#C6CCD4') + ';'
        + 'border:1px solid ' + (on ? 'rgba(var(--accent-rgb),.45)' : 'rgba(255,255,255,.09)') + '">' + label + '</button>';
    }
    let colors = '<div style="display:flex;gap:12px;flex-wrap:wrap;margin-top:6px">';
    PA_ACCENTS.forEach(function (a) {
      const on = a.c.toLowerCase() === cur;
      colors += '<button type="button" data-accent="' + a.c + '" title="' + a.name + '" aria-label="' + a.name + '"'
        + ' style="width:40px;height:40px;border-radius:50%;padding:0;cursor:pointer;background:' + a.c + ';'
        + 'border:2px solid ' + (on ? '#E8EAEE' : 'transparent') + ';box-shadow:0 0 0 1px rgba(255,255,255,.12)"></button>';
    });
    colors += '</div>';
    return '<div style="color:#9AA1AB;font-size:12.5px;margin-bottom:6px">工具条把手位置</div>'
      + '<div style="display:flex;gap:8px">' + sideBtn('paSideL', '左边', 'left') + sideBtn('paSideR', '右边', 'right') + '</div>'
      + '<div style="color:#9AA1AB;font-size:12.5px;margin:16px 0 2px">强调色</div>'
      + colors
      + '<div style="color:#5F666F;font-size:11px;margin-top:10px;line-height:1.6">'
      + '换色只影响按钮激活态、开关、状态点和把手高光；整套主题（顶栏/卡片底色）在「外观」里换。</div>';
  }
  function interfaceBind(box) {
    const cur = paAccentNow();
    box.querySelectorAll('[data-accent]').forEach(function (b) {
      b.addEventListener('click', function () {
        const c = b.getAttribute('data-accent');
        try { localStorage.setItem('pa.accent', c); } catch (e) { }
        applyAccent(c);
        box.querySelectorAll('[data-accent]').forEach(function (x) {
          x.style.borderColor = (x === b) ? '#E8EAEE' : 'transparent';
        });
      });
    });
    const L = box.querySelector('#paSideL'), R = box.querySelector('#paSideR');
    function paint(side) {
      [[L, 'left'], [R, 'right']].forEach(function (pair) {
        const el = pair[0];
        if (!el) return;
        const on = pair[1] === side;
        el.style.background = on ? 'rgba(var(--accent-rgb),.18)' : '#212530';
        el.style.color = on ? '#7FF0D8' : '#C6CCD4';
        el.style.borderColor = on ? 'rgba(var(--accent-rgb),.45)' : 'rgba(255,255,255,.09)';
      });
    }
    if (L) L.addEventListener('click', function () {
      try { localStorage.setItem('pa.handleSide', 'left'); } catch (e) { }
      applyHandleSide('left'); paint('left');
    });
    if (R) R.addEventListener('click', function () {
      try { localStorage.setItem('pa.handleSide', 'right'); } catch (e) { }
      applyHandleSide('right'); paint('right');
    });
  }

  // 手动下载入口（2026-11-02）：国内网盘 / Gitee / GitHub。
  // 数据来自 /licence 的 download（服务端读 product.config.json 的 update.*），改网盘只改配置、不用改代码。
  function dlLinksHtml(o, withTitle) {
    if (!o) return '';
    const links = [];
    if (o.mirrorPage) {
      links.push('<a href="' + escHtml(o.mirrorPage) + '" target="_blank" rel="noreferrer" style="color:#8fb6ff">国内网盘（蓝奏云）</a>'
        + (o.mirrorPageNote ? '<span style="color:#6b7078">（' + escHtml(o.mirrorPageNote) + '）</span>' : ''));
    }
    if (o.giteePage) links.push('<a href="' + escHtml(o.giteePage) + '" target="_blank" rel="noreferrer" style="color:#8fb6ff">Gitee 发行版</a>');
    if (o.githubPage) links.push('<a href="' + escHtml(o.githubPage) + '" target="_blank" rel="noreferrer" style="color:#8fb6ff">GitHub 发行版</a>');
    if (!links.length) return '';
    if (withTitle) {
      return '<div style="margin-top:9px;color:#868c96;font-size:11.5px;line-height:1.95">'
        + '<div style="color:#aeb3bb">下载不动？用备选：</div>' + links.join('<br>') + '</div>';
    }
    return '<div style="margin-top:8px;color:#868c96;font-size:11.5px;line-height:1.9">下载不动？用备选：' + links.join(' · ') + '</div>';
  }
  // 「安装备选」常驻卡片：不点检查更新、或 GitHub 连不上时，也能自己拿到安装包。
  function installAltHtml(lic) {
    const d = (lic && lic.download) || null;
    if (!d) return '';
    const links = [];
    if (d.mirrorPage) {
      links.push('<a href="' + escHtml(d.mirrorPage) + '" target="_blank" rel="noreferrer" style="color:#8fb6ff">国内网盘（蓝奏云）</a>'
        + (d.mirrorPageNote ? '<span style="color:#6b7078">（' + escHtml(d.mirrorPageNote) + '）</span>' : ''));
    }
    if (d.giteePage) links.push('<a href="' + escHtml(d.giteePage) + '" target="_blank" rel="noreferrer" style="color:#8fb6ff">Gitee 发行版</a>');
    if (d.githubPage) links.push('<a href="' + escHtml(d.githubPage) + '" target="_blank" rel="noreferrer" style="color:#8fb6ff">GitHub 发行版</a>');
    if (!links.length) return '';
    return '<div style="margin-top:12px;padding:10px 12px;border:1px solid #262932;border-radius:9px;background:#0f1014">'
      + '<div style="color:#aeb3bb;font-size:12.5px;margin-bottom:6px">安装备选（检查更新用不了时，手动下最新版）</div>'
      + '<div style="color:#c9ccd1;font-size:12.5px;line-height:1.95">' + links.join('<br>') + '</div>'
      + '<div style="color:#6b7078;font-size:11.5px;margin-top:7px;line-height:1.6">'
      + '下载 .exe 安装包（约 50 MB）后双击安装即可；配置和许可证都会保留。</div></div>';
  }
  // ---- 连接体检（2026-11-03，A1/A3）--------------------------------------------
  // 数据来自服务端 /tailscale-status：安装/启动/登录/在线 + 节点是直连还是中继 + 健康告警。
  function tsRowsHtml(s) {
    const rows = [];
    // 2026-11-11（B1）：把中继区域码翻成人话（sin → 新加坡（SIN））。relayZh 由服务端 tailscaleSummary 给。
    const relayLabel = (p) => {
      const code = String(p.relay || '').toUpperCase();
      const zh = String(p.relayZh || '');
      if (p.peerRelay) return 'peer 中转' + (zh ? '·' + zh : '');
      if (zh && code) return zh + '（' + code + '）';
      if (zh) return zh;
      return code || '未知区域';
    };
    const ok = !!(s.running && s.online);
    rows.push('<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">'
      + setPill(ok, '已连接', s.installed ? '未连接' : '未安装')
      + '<span style="color:#868c96;font-size:12px">'
      + escHtml(s.installed ? ((s.version ? 'Tailscale ' + s.version : 'Tailscale') + (s.backendState ? ' · ' + s.backendState : '')) : '这台电脑还没装 Tailscale')
      + '</span></div>');
    // 2026-11-11（B1）：公网暴露告警。放在最上面 —— 这是"安全模型被拆掉"级别的提示，不该藏在下面。
    // 注意：只告警、不动 /health（那是 supervisor 的存活判据）。
    if (s.funnel && s.funnel.on) {
      rows.push('<div style="margin-top:10px;padding:10px 12px;border:1px solid #7a2b2b;background:#1f1113;border-radius:9px;color:#ff9b9b;font-size:12px;line-height:1.75">'
        + '<b>⚠ 检测到 Tailscale Funnel 已开启</b><br>'
        + (s.funnel.exposingScreen
          ? '它正在把<b>本机画面端口 ' + escHtml(String(s.funnel.port || '')) + '</b> 暴露到公网 —— 这会让「只走私网、不暴露公网」的承诺失效，只剩网址里的密钥这一道门。<br>'
          : '本机某些服务已经公网可达，和本产品「只走 Tailscale 私网」的定位冲突。<br>')
        + '关掉：在电脑上打开终端执行 <code style="color:#ffd0d0;user-select:all">tailscale funnel reset</code>，'
        + '或去 Tailscale 后台 → Machines → 这台电脑 → 关掉 Funnel。'
        + '</div>');
    } else if (s.funnel && s.funnel.ok === false) {
      rows.push('<div style="margin-top:8px;color:#6b7078;font-size:11px;line-height:1.6">公网暴露检查没读到结果（' + escHtml(s.funnel.error || '未知原因') + '），不影响使用。</div>');
    }
    if (s.installed) {
      const addr = (s.ips && s.ips[0]) ? s.ips[0] : '—';
      rows.push(setKv('本机地址', '<span style="color:#aeb3bb">' + escHtml(addr) + (s.dnsName ? ' · ' + escHtml(s.dnsName) : '') + '</span>'));
      rows.push(setKv('在线节点', '<span style="color:#aeb3bb">' + (s.onlinePeers || 0) + ' / ' + (s.peerTotal || 0) + '</span>'));
      // 2026-11-11：节点密钥到期时间。Tailscale 默认 180 天过期，到期那一刻这台电脑在手机上
      // **所有入口会突然打不开**（要重新授权）。对人不在电脑前的场景 = 一次售后事故，
      // 所以提前显出来；≤14 天变黄、已过期变红，并给出"关掉过期"的一句话修法。
      try {
        if (s.keyExpiryDays === null) {
          rows.push(setKv('密钥到期', '<span style="color:#8CE58C">不过期（已关闭）</span>'));
        } else if (typeof s.keyExpiryDays === 'number') {
          const kd = s.keyExpiryDays;
          const kdate = String(s.keyExpiry || '').slice(0, 10);
          const kcol = kd < 0 ? '#ff6b6b' : (kd <= 14 ? '#ffb454' : '#aeb3bb');
          const ktxt = kd < 0 ? ('已经过期（' + kdate + '）') : (kd + ' 天后（' + kdate + '）');
          rows.push(setKv('密钥到期', '<span style="color:' + kcol + '">' + escHtml(ktxt) + '</span>'));
          if (kd <= 14) {
            rows.push('<div style="margin-top:4px;padding:8px 10px;border:1px solid #4a3a1f;background:#1d1810;border-radius:8px;color:#ffb454;font-size:11.5px;line-height:1.7">'
              + (kd < 0 ? '密钥已经过期，手机端现在打不开' : ('密钥 ' + kd + ' 天后过期'))
              + '。到期后这台电脑在手机上<b>所有入口会突然打不开</b>，需要重新授权。<br>'
              + '最省事的修法：Tailscale 后台 → <b>Machines</b> → 这台电脑 → 右侧 <b>⋯</b> → <b>Disable key expiry</b>（关掉过期）。点下面「后台地址」直接去。</div>');
          }
        }
      } catch (e) { }
      // 2026-11-11 修正：原来写"免费账号只能加 5 台设备"是错的（那是很久以前的老额度）。
      // 官方定价页（tailscale.com/pricing，2026-11 查）个人版 Personal：$0、**设备不限台数**、
      // 最多 6 个用户账号、50 个「打了标签的资源」、临时资源每月 1000 分钟。
      // 普通电脑/手机不计入"标记资源"，所以日常根本不会撞上限 —— 别再吓用户去删设备。
      rows.push('<div style="color:#6b7078;font-size:11px;line-height:1.7;margin-top:2px">Tailscale 个人版是免费的：你自己的设备<b>不限台数</b>（最多 6 个用户账号），电脑、手机随便加，不用删设备。</div>');
      // 远程 HTTPS 入口（tailscale serve）：一键开启，省得客户自己去后台折腾
      if (s.httpsUrl) {
        // 已开启：给「复制 / 直接打开」两个动作，省得客户手动抄地址
        rows.push(setKv('远程 HTTPS', '<a href="' + escHtml(s.httpsUrl) + '" target="_blank" rel="noreferrer" style="color:#8fb6ff">' + escHtml(s.httpsUrl) + '</a>'));
        rows.push('<div style="display:flex;gap:8px;align-items:center;margin:6px 0 2px;flex-wrap:wrap">'
          + '<button id="tsHttpsCopy" data-url="' + escHtml(s.httpsUrl) + '" style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;border-radius:8px;padding:5px 11px;font-size:11.5px;cursor:pointer">复制这个地址</button>'
          + '<a href="' + escHtml(s.httpsUrl) + '" target="_blank" rel="noreferrer" style="background:#2f6feb;color:#fff;border-radius:8px;padding:5px 11px;font-size:11.5px;text-decoration:none">用它打开</a>'
          + '<span id="tsHttpsMsg" style="font-size:11.5px;color:#868c96"></span></div>');
  // 2026-11-08（用户要求）：把 Tailscale 后台地址直接挂在设置里，并写清楚点哪里
  rows.push('<div style="margin-top:8px;padding:8px 10px;border:1px solid #26405a;background:#101b26;border-radius:8px;color:#aeb3bb;font-size:11.5px;line-height:1.75">'
    + '<b style="color:#8fb6ff">后台地址</b>（复制到浏览器打开，手机/电脑都行）：<br>'
    + '<code id="tsAdminUrl" style="color:#8fb6ff;user-select:all;font-size:11.5px">https://login.tailscale.com/admin/dns</code> '
    + '<button id="tsAdminCopy" style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;border-radius:7px;padding:3px 9px;font-size:11px;cursor:pointer">复制</button><br>'
    + '打开后：用<b>和电脑同一个 Tailscale 账号</b>登录 → <b>DNS</b> → <b>HTTPS Certificates</b> → 点 <b>Enable HTTPS</b>；'
    + '再回到本页点「一键开启远程 HTTPS」。这一步每个账号只做一次，证书由 Tailscale 自动签发，手机不用装证书。'
    + '</div>');
        rows.push('<div style="color:#6b7078;font-size:11px;line-height:1.6">这个地址是 https 的，证书由 Tailscale 自动签发（手机不用装任何证书）。加到手机主屏当 App 用最方便。</div>');
      } else {
        rows.push(setKv('远程 HTTPS', '<span style="color:#ffb454">未开启</span>'));
        rows.push('<div style="display:flex;gap:8px;align-items:center;margin:6px 0 2px;flex-wrap:wrap">'
          + '<button id="tsHttpsBtn" style="background:#2f6feb;color:#fff;border:0;border-radius:8px;padding:6px 12px;font-size:12px;cursor:pointer">一键开启远程 HTTPS</button>'
          + '<a href="https://login.tailscale.com/admin/dns" target="_blank" rel="noreferrer" style="color:#8fb6ff;font-size:11.5px;text-decoration:none">去 Tailscale 后台启用 HTTPS →</a>'
          + '<span id="tsHttpsMsg" style="font-size:11.5px;color:#868c96"></span></div>');
  // 2026-11-08（用户要求）：把 Tailscale 后台地址直接挂在设置里，并写清楚点哪里
  rows.push('<div style="margin-top:8px;padding:8px 10px;border:1px solid #26405a;background:#101b26;border-radius:8px;color:#aeb3bb;font-size:11.5px;line-height:1.75">'
    + '<b style="color:#8fb6ff">后台地址</b>（复制到浏览器打开，手机/电脑都行）：<br>'
    + '<code id="tsAdminUrl" style="color:#8fb6ff;user-select:all;font-size:11.5px">https://login.tailscale.com/admin/dns</code> '
    + '<button id="tsAdminCopy" style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;border-radius:7px;padding:3px 9px;font-size:11px;cursor:pointer">复制</button><br>'
    + '打开后：用<b>和电脑同一个 Tailscale 账号</b>登录 → <b>DNS</b> → <b>HTTPS Certificates</b> → 点 <b>Enable HTTPS</b>；'
    + '再回到本页点「一键开启远程 HTTPS」。这一步每个账号只做一次，证书由 Tailscale 自动签发，手机不用装证书。'
    + '</div>');
        // 三步傻瓜化：① 后台一次性启用 ② 回来点按钮 ③ 用新地址打开
        rows.push('<div style="color:#6b7078;font-size:11px;line-height:1.75">'
          + '<b style="color:#aeb3bb">怎么开（一次性）</b>：① 打开上面那个后台链接 → 登录 → <b>DNS</b> → <b>HTTPS Certificates</b> → 点 <b>Enable HTTPS</b>；'
          + '② 回到这里点「一键开启远程 HTTPS」；③ 出现 https 地址后，用「用它打开」进一次，再「添加到主屏幕」。'
          + '</div>');
        if (s.httpsHint) rows.push('<div style="margin-top:4px;color:#ffb454;font-size:11px;line-height:1.6">' + escHtml(s.httpsHint) + '</div>');
      }
    }
    if (s.peers && s.peers.length) {
      rows.push('<div style="margin-top:10px;color:#7d838d;font-size:11.5px;font-weight:700;letter-spacing:.06em">tailnet 里的设备</div>');
      s.peers.forEach((p) => {
        rows.push('<div style="display:flex;gap:8px;align-items:center;padding:5px 0;border-bottom:1px solid #202228;font-size:12.5px">'
          + '<span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:' + (p.online ? '#c9ccd1' : '#6b7078') + '">'
          + escHtml(p.host) + (p.os ? ' <span style="color:#6b7078">(' + escHtml(p.os) + ')</span>' : '') + '</span>'
          + (p.online
            ? ('<span style="color:' + (p.direct ? '#8CE58C' : '#ffb454') + '">' + (p.direct ? '直连' : '中继') + '</span>'
              + (!p.direct ? '<span style="color:#6b7078;font-size:11px">' + escHtml(relayLabel(p)) + '</span>' : ''))
            : '<span style="color:#6b7078">离线</span>')
          + '</div>');
      });
    }
    if (s.health && s.health.length) {
      rows.push('<div style="margin-top:8px;color:#ffb454;font-size:12px;line-height:1.65">'
        + s.health.map((h) => escHtml(String(h))).join('<br>') + '</div>');
    }
    if (s.hint) {
      rows.push('<div style="margin-top:9px;padding:9px 11px;background:#1a1c22;border:1px solid #2b3a2f;'
        + 'border-radius:9px;color:#aeb3bb;font-size:12px;line-height:1.7">' + escHtml(s.hint) + '</div>');
    }
    if (!s.installed) {
      rows.push('<button id="tsInstall" style="margin-top:10px;background:#2f6feb;color:#fff;border:0;border-radius:9px;'
        + 'padding:9px 15px;font-size:13px;cursor:pointer">安装 Tailscale</button>');
      if (s.error) rows.push('<div style="color:#6b7078;font-size:11px;margin-top:6px">' + escHtml(s.error) + '</div>');
    }
    // 2026-11-11（B1）：公网暴露检查通过的安静提示（不占大块版面，只在末尾一行）
    if (s.funnel && s.funnel.ok && !s.funnel.on) {
      rows.push('<div style="margin-top:8px;color:#5f8f66;font-size:11px;line-height:1.6">公网暴露检查：没开 Funnel —— 只有你自己的 tailnet 能连到这台电脑。</div>');
    }
    // 2026-11-11（B1）：网络体检。按需触发（一次 10~20 秒），失败可重试。
    if (s.installed) {
      rows.push('<div style="margin-top:12px;padding:10px 12px;border:1px solid #262932;border-radius:9px;background:#0f1014">'
        + '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
        + '<span style="color:#aeb3bb;font-size:12.5px;font-weight:600">网络体检</span>'
        + '<button id="tsNetcheckBtn" data-tsnc="1" style="background:#2f6feb;color:#fff;border:0;border-radius:8px;'
        + 'padding:5px 11px;font-size:11.5px;cursor:pointer">运行体检</button>'
        + '<span style="color:#6b7078;font-size:11px">约 10~20 秒</span></div>'
        + '<div id="tsNetcheck" style="margin-top:8px;color:#868c96;font-size:12px;line-height:1.8">'
        + '还没体检。点上面的按钮，能查出「能不能打洞、最近的中继在哪、为什么卡」。</div>'
        + '</div>');
    }
    return rows.join('');
  }
  // 2026-11-11（B1）：网络体检结果的渲染。
  // 刻意把「失败」也渲染成可重试的按钮 —— 10287a02：任何失败态都必须有恢复路径，不能一错到底。
  // 2026-11-26：手机侧 IPv6 探测（只探一次/会话）。结果写进 window.__paV6Probe，
  // 与「连接自检」共用同一个变量，两边结论不会打架。
  // 关键：**网络失败 ≠ 没有 IPv6**。只有"拿到了响应但不是 v6 地址"才判"没有"；
  // 超时/被拦一律保持"未知"，否则 api6 域名被墙一次，所有手机都会被误判成没有 v6。
  let __paV6Probing = false;
  function probePhoneV6Once() {
    try {
      if (__paV6Probing) return;
      __paV6Probing = true;
      let finished = false;
      const finish = function (v, known) {
        if (finished) return;
        finished = true;
        try { if (known) { window.__paV6Probe = v; window.__paV6ProbeAt = Date.now(); } } catch (e) { }
        __paV6Probing = false;
      };
      const to = setTimeout(function () { finish('', false); }, 4000);
      fetch('https://api64.ipify.org', { cache: 'no-store' })
        .then(function (r) { return r.text(); })
        .then(function (t) {
          clearTimeout(to);
          const s = String(t || '').trim();
          const isV6 = s.indexOf(':') >= 0 && /^[0-9a-f:]+$/i.test(s);
          finish(isV6 ? s : '', true);       // 有响应 → 可以定性
        })
        .catch(function () { clearTimeout(to); finish('', false); });   // 失败 → 保持未知
    } catch (e) { __paV6Probing = false; }
  }

  function netcheckInner(r) {
    const retryBtn = '<div style="margin-top:8px"><button id="tsNetcheckRetry" data-tsnc="1" '
      + 'style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;border-radius:8px;padding:5px 11px;'
      + 'font-size:11.5px;cursor:pointer">重试</button></div>';
    if (!r) return '<span style="color:#ff6b6b">没拿到体检结果（网络或服务异常），可以重试。</span>' + retryBtn;
    if (r.busy) return '<span style="color:#868c96">' + escHtml(r.hint || '正在体检…') + '</span>';
    if (!r.ok) return '<span style="color:#ff6b6b">体检没成功：' + escHtml(r.error || '未知原因') + '</span>' + retryBtn;
    const rows = [];
    // 2026-11-23【专业名 + 白话同时保留】：技术支持要能按术语排查（NAT 对称型 / DERP 中继 /
    // UPnP 未开），普通用户要看得懂"这对我是好是坏"。所以标签留术语，值给白话 + 关键时附原值。
    rows.push(setKv('UDP（打洞用）', r.udp === true
      ? '<span style="color:#8CE58C">通 · 能尝试直连</span>'
      : (r.udp === false ? '<span style="color:#ffb454">不通 · 只能走中继</span>' : '<span style="color:#868c96">—</span>')));
    // 2026-11-23【IPv6 视角·最关键的一行】：IPv6 是"对称 NAT 下还能直连"的真正原因。
    // IPv6 是点对点、天然没有 NAT，不需要打洞；有它就不必再折腾端口映射。
    try {
      const _v6 = String(r.ipv6 || '').trim();
      rows.push(setKv('本机 IPv6', _v6
        ? '<span style="color:#8CE58C">有 · 可以不走 NAT 直接点对点（最稳）</span>'
        : '<span style="color:#ffb454">没有 · 只能靠 IPv4 打洞，对称 NAT 下大概率走中继</span>'));
    } catch (e6) { }
    rows.push(setKv('NAT 类型', r.symmetric === true
      ? '<span style="color:#ffb454">对称型 SymmetricNAT · 远距离很难直接连上</span>'
      : (r.symmetric === false ? '<span style="color:#8CE58C">普通型 ConeNAT · 可以直接连上</span>' : '<span style="color:#868c96">—</span>')));
    // 2026-11-26【显示修正·现场踩到】：CGNAT（运营商大内网）下，Tailscale 一样能建出 UPnP 映射，
    // 体检就显示"已开（UPnP）"—— 但那个映射的下一跳仍是运营商大内网，**到不了公网**。
    // 这行误导性极强（我本人就是被它带着查了半天），必须在有证据时直接标出来。
    try {
      const _pdErr = String((r.publicDirect && r.publicDirect.err) || '');
      const _isCgnat = /CGNAT|公网 IP|公网IPv4/.test(_pdErr);
      const _pdOk = !!(r.publicDirect && r.publicDirect.ok);
      if (r.portMapping && _isCgnat) {
        rows.push(setKv('端口映射', '<span style="color:#ffb454">已开（' + escHtml(r.portMapping) + '）'
          + ' ⚠ 但处于运营商大内网（网关无公网 IPv4），这条映射到不了公网</span>'));
      } else if (r.portMapping && _pdOk) {
        rows.push(setKv('端口映射', '<span style="color:#8CE58C">已开（' + escHtml(r.portMapping) + '）'
          + ' · 公网直连候选已就绪 ' + escHtml(String(r.publicDirect.ip || '')) + ':' + escHtml(String(r.publicDirect.port || '')) + '</span>'));
      } else {
        rows.push(setKv('端口映射', r.portMapping
          ? '<span style="color:#8CE58C">已开（' + escHtml(r.portMapping) + '）</span>'
          : '<span style="color:#ffb454">未开（无 UPnP / NAT-PMP）· 外部设备不能主动连入</span>'));
      }
    } catch (ePm) {
      rows.push(setKv('端口映射', r.portMapping
        ? '<span style="color:#8CE58C">已开（' + escHtml(r.portMapping) + '）</span>'
        : '<span style="color:#ffb454">未开（无 UPnP / NAT-PMP）· 外部设备不能主动连入</span>'));
    }
    // 2026-11-25【IPv6 大包】：有地址 ≠ 能用。大包被拦时 ICE 会先选 v6 再中途卡死，
    // 现场（同一个移动网络两次跑出 0/10 与 1/10）就是这么来的。这里直接给出"能过多大的包"。
    try {
      const _mtu = r.mtu6;
      if (_mtu && String(r.ipv6 || '').trim()) {
        rows.push(setKv('IPv6 大包', _mtu.ok
          ? ('<span style="color:#8CE58C">' + escHtml(String(_mtu.detail || '通')) + '</span>')
          : (_mtu.unknown
            ? ('<span style="color:#868c96">无法判断：' + escHtml(String(_mtu.detail || '')) + '</span>')
            : ('<span style="color:#ffb454">' + escHtml(String(_mtu.detail || '不通')) + ' · 这条 IPv6 不适合传画面</span>'))));
      }
    } catch (eM) { }
    if (r.nearest) {
      rows.push(setKv('最近 DERP 中继', '<span style="color:#aeb3bb">' + escHtml(String(r.nearest.zh || r.nearest.city || ''))
        + '（' + escHtml(String(r.nearest.code || '').toUpperCase()) + '）延迟 ' + escHtml(String(r.nearest.ms)) + ' ms</span>'));
    }
    // 2026-11-23【用户反馈"每次测都一样，这有用吗"】：上面几项（UDP/NAT/端口映射/最近中继）都是
    // **网络固有属性**，不换网络本来就不会变。真正会变、也是用户最关心的是这一项：
    // 当前这台手机/平板和电脑之间到底走直连还是中继。
    if (r.peers && r.peers.length) {
      try {
        const _onp = r.peers.filter(function (p) { return p && p.host; });
        if (_onp.length) {
          const _txt = _onp.map(function (p) {
            const _k = String(p.kind || '');
            let _tag;
            if (_k === 'ipv6') _tag = ' <span style="color:#8CE58C">IPv6 直连 Direct（最稳）</span>';
            else if (_k === 'ipv4') _tag = ' <span style="color:#8CE58C">IPv4 直连 Direct（打洞）</span>';
            else if (p.direct) _tag = ' <span style="color:#8CE58C">直连 Direct</span>';
            else _tag = (' <span style="color:#ffb454">走中继 Relay' + (p.relayZh ? ('（' + escHtml(p.relayZh) + '）') : '') + '</span>');
            return escHtml(p.host) + _tag;
          }).join(' · ');
          rows.push(setKv('当前设备链路', _txt));
        }
      } catch (eP) { }
    }
    // 2026-11-23【一句话结论】：上面四行看不懂没关系，这一行才是答案。
    try {
      const _ons = (r.peers || []).filter(function (p) { return p && p.host; });
      const _anyDirect = _ons.some(function (p) { return p.direct; });
      const _allRelay = _ons.length > 0 && !_anyDirect;
      let _verdict = '';
      if (!_ons.length) {
        _verdict = '<span style="color:#868c96">电脑上还没有手机/平板联机，先连一次再体检。</span>';
      } else if (_anyDirect) {
        _verdict = '<span style="color:#8CE58C">现在至少有一台是直连 —— 延迟最低，上面那几项不用管。</span>';
      } else if (_allRelay) {
        // 2026-11-23【IPv6 视角】：走中继时，先看"本机有没有 IPv6"——
        // 有 → 说明是手机那侧没走 IPv6（去 APN 开 IPv4/IPv6，比端口映射有效得多）
        // 没有 → 才轮到"局域网直连 / 端口映射"这两条
        // 2026-11-26【补盲区】：现场有一台"电脑有 v6、手机根本没有 v6"（控制端 kuro）。
        // 这种情况再让人去改 APN 就是瞎指挥 —— IPv4 和 IPv6 不能配对，v6 这条路对他不成立。
        // 所以这里同时看两件事：①手机到底有没有 v6（页面已有探测）②本机 UPnP 公网候选就绪没有。
        const _hasV6 = !!String(r.ipv6 || '').trim();
        // 手机的 v6 探测结果：undefined=没探过/false=没有/字符串=有
        const _pv6Raw = window.__paV6Probe;
        const _pv6Known = (typeof _pv6Raw !== 'undefined');
        const _pv6Has = !!_pv6Raw;
        const _pd = r.publicDirect || null;
        // 没探过就顺手探一次（不阻塞渲染；下一次点「再体检一次」就能看到结果）
        try { if (!_pv6Known) probePhoneV6Once(); } catch (ePv) { }
        _verdict = '<span style="color:#ffb454">现在走的是中继 —— 所以会比直连慢。</span>';
        // 2026-11-26【先判 CGNAT】：运营商大内网下，UPnP/v6 都可能"看起来有"却用不了。
        // 这时再说"去改 APN""去开 UPnP"全是无用功，必须先把话说死。
        if (_pd && /CGNAT|公网 IP|公网IPv4/.test(String(_pd.err || ''))) {
          _verdict += '<br><b>这台电脑处在运营商大内网（CGNAT）</b>：网关没有公网 IPv4，'
            + '所以端口映射（哪怕显示"已开 UPnP"）也到不了公网，IPv4 打洞同样不可能成功。';
          _verdict += _hasV6
            ? '<br>唯一的免费路是 <b>IPv6</b>：被控端有，但控制端没有 → 现在也用不上。'
              + '让控制端接上支持 IPv6 的网络（或换一条能拿到 v6 的线路）才可能直连。'
            : '<br>这台连 IPv6 也没有，三条免费路全部不成立 —— <b>只能走中继</b>，'
              + '除非找运营商要公网 IPv4。';
        } else if (_hasV6 && _pv6Known && !_pv6Has) {
          // 2026-11-26【文案修正】：对端不一定是手机 —— 现场有"两台电脑互连"（控制端是 Windows）。
          // 所以这里统一说"控制端"，只在需要给手机专属步骤时才提手机。
          _verdict += '<br><b>控制端这片网络没有 IPv6</b> → IPv6 直连这条路对它不成立'
            + '（IPv4 和 IPv6 不能互相配对，只靠被控端有 v6 是连不上的）。';
          _verdict += (_pd && _pd.ok)
            ? ('<br>但本机的<b>公网直连候选已就绪</b>（' + escHtml(String(_pd.ip)) + ':' + escHtml(String(_pd.port))
              + '）→ 让控制端再连一次；还是中继就是控制端收不到（运营商/防火墙拦入站），换个网络再试一次即可确认。')
            : '<br>可用的免费路只剩「路由器开 UPnP」这一条（让本机拿到公网直连候选）；'
              + '开不了就只能走中继，这属于网络环境限制，不是设置问题。';
        } else if (_hasV6) {
          _verdict += '<br>这台电脑<b>有公网 IPv6</b>，问题多半在控制端那侧没走 IPv6：'
            + '如果是手机，去「设置 → 移动网络 → APN → APN 协议」选 <b>IPv4/IPv6</b>，开关一次飞行模式再试；'
            + '如果是电脑，检查那台电脑和它的路由器有没有开 IPv6。'
            // 2026-11-25（现场：某用户两端都有 IPv6 仍走中继，test-ipv6 给出 0/10 与 1/10）：
            // "有公网 IPv6" 不等于 "IPv6 能传画面" —— 大包（MTU）被拦时 v6 只通小包，
            // ICE 会先选上 v6 候选然后中途卡死，比干脆没有 v6 更难受。所以这里补一条分流。
            + '<br>如果改了还是一直走中继：这个网络的 IPv6 可能<b>只通小包</b>（大包被拦）：'
            + '在控制端的浏览器打开 <b>test-ipv6.com</b> 看「readiness score」，0~2 分就说明 IPv6 不能用来传画面，'
            + '把手机 APN 改成「仅 IPv4」（电脑则临时关掉 IPv6）反而更稳。'
            + (!_pv6Known ? '<br><span style="color:#868c96">（控制端有没有 IPv6 正在探测，稍等再点一次「再体检一次」）</span>' : '');
        } else {
          _verdict += '<br>这台电脑也没有公网 IPv6：同一个 Wi-Fi 下用「设置 → 离线/局域网」直连；'
            + '在外面用则让路由器开 UPnP 或做 UDP 41641 端口映射。';
        }
      }
      if (_verdict) {
        rows.push('<div style="margin-top:10px;padding:9px 11px;border-radius:9px;background:#171d24;border:1px solid #2a3440;'
          + 'font-size:12.5px;line-height:1.75">' + _verdict + '</div>');
      }
    } catch (eV) { }
    if (r.regions && r.regions.length > 1) {
      const nearCode = (r.nearest && r.nearest.code) || '';
      const others = r.regions.slice(0, 6).filter((x) => x.code !== nearCode);
      if (others.length) {
        rows.push('<div style="margin-top:6px;color:#6b7078;font-size:11.5px;line-height:1.85">其他中继：'
          + others.map((x) => escHtml(String(x.zh || x.city || x.code) + ' ' + x.ms + 'ms')).join(' · ') + '</div>');
      }
    }
    if (r.hint) {
      rows.push('<div style="margin-top:8px;padding:8px 10px;border-radius:8px;background:#1a1c22;border:1px solid #2b3138;'
        + 'color:#aeb3bb;font-size:12px;line-height:1.7">' + escHtml(r.hint) + '</div>');
    }
    if (r.ageMs && r.ageMs > 3000) {
      rows.push('<div style="margin-top:6px;color:#6b7078;font-size:11px">结果来自 ' + Math.round(r.ageMs / 1000) + ' 秒前（缓存）</div>');
    }
    rows.push('<div style="margin-top:8px"><button id="tsNetcheckRetry" data-tsnc="1" '
      + 'style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;border-radius:8px;padding:5px 11px;'
      + 'font-size:11.5px;cursor:pointer">再体检一次</button></div>');
    return rows.join('');
  }
  function tsBind(box) {
    const bodyEl = box.querySelector('#tsBody');
    const msgEl = box.querySelector('#tsMsg');
    const btn = box.querySelector('#tsRefresh');
    if (!bodyEl) return;
    const setMsg = (t, c) => { if (msgEl) { msgEl.textContent = t; msgEl.style.color = c || '#868c96'; } };
    // 2026-11-11（B1）：网络体检按钮。结果区每次重新渲染后按钮是新建的，所以绑定要放在渲染之后调。
    const bindNetcheck = () => {
      const ncEl = bodyEl.querySelector('#tsNetcheck');
      const btnNc = bodyEl.querySelector('#tsNetcheckBtn');
      const run = async () => {
        if (!ncEl) return;
        if (btnNc) { btnNc.disabled = true; btnNc.style.opacity = '.6'; btnNc.textContent = '体检中…'; }
        ncEl.innerHTML = '<span style="color:#868c96">正在探测（约 10~20 秒，别关掉这一页）…</span>';
        let r = null;
        try {
          r = await fetch('/ts-netcheck?force=1&_=' + Date.now(), { cache: 'no-store' }).then((x) => x.json());
        } catch (e) { r = null; }
        ncEl.innerHTML = netcheckInner(r);
        if (btnNc) { btnNc.disabled = false; btnNc.style.opacity = '1'; btnNc.textContent = '运行体检'; }
        const rt = ncEl.querySelector('#tsNetcheckRetry');
        if (rt) rt.addEventListener('click', run);
      };
      if (btnNc) btnNc.addEventListener('click', run);
    };
    const load = async () => {
      bodyEl.innerHTML = '<span style="color:#868c96">正在检测…</span>';
      let s = null;
      try { s = await fetch('/tailscale-status?_=' + Date.now(), { cache: 'no-store' }).then((r) => r.json()); } catch (e) { s = null; }
      if (!s) { bodyEl.innerHTML = '<span style="color:#ff6b6b">检测失败：读不到 Tailscale 状态。</span>'; return; }
      bodyEl.innerHTML = tsRowsHtml(s);
      bindNetcheck();
      const adminCopy = bodyEl.querySelector('#tsAdminCopy');
  if (adminCopy) adminCopy.addEventListener('click', () => {
    const u = 'https://login.tailscale.com/admin/dns';
    if (copyText(u)) { adminCopy.textContent = '已复制'; setTimeout(() => { adminCopy.textContent = '复制'; }, 1500); }
    else { setMsg('复制不了，长按上面的地址手动复制', '#ffb454'); }
  });
  const httpsCopy = bodyEl.querySelector('#tsHttpsCopy');
      if (httpsCopy) httpsCopy.addEventListener('click', () => {
        const u = httpsCopy.getAttribute('data-url') || '';
        if (copyText(u)) { httpsCopy.textContent = '已复制'; setTimeout(() => { httpsCopy.textContent = '复制这个地址'; }, 1500); }
        else { setMsg('复制不了，长按上面的地址手动复制', '#ffb454'); }
      });
      const httpsBtn = bodyEl.querySelector('#tsHttpsBtn');
      if (httpsBtn) httpsBtn.addEventListener('click', async () => {
        const hm = bodyEl.querySelector('#tsHttpsMsg');
        httpsBtn.disabled = true; httpsBtn.style.opacity = '.6';
        if (hm) { hm.textContent = '正在开启（可能要 10–40 秒）…'; hm.style.color = '#868c96'; }
        let r = null;
        try { r = await fetch('/tailscale-https', { method: 'POST' }).then((x) => x.json()); } catch (e) { r = null; }
        if (hm) {
          if (r && r.ok) { hm.textContent = '已开启：' + (r.url || ''); hm.style.color = '#8CE58C'; }
          else { hm.textContent = (r && r.note) || '开启失败（看上面的说明）'; hm.style.color = '#ffb454'; }
        }
        httpsBtn.disabled = false; httpsBtn.style.opacity = '1';
        setTimeout(load, 2000);
      });
      const ins = bodyEl.querySelector('#tsInstall');
      if (ins) ins.addEventListener('click', async () => {
        ins.disabled = true; ins.style.opacity = '.6'; ins.textContent = '正在打开安装程序…';
        let r = null;
        try {
          r = await fetch('/tailscale-install', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((x) => x.json());
        } catch (e) { r = null; }
        setMsg((r && r.message) || '没能打开安装程序', (r && r.ok) ? '#8CE58C' : '#ff6b6b');
        ins.disabled = false; ins.style.opacity = '1'; ins.textContent = '安装 Tailscale';
        setTimeout(load, 1500);
      });
    };
    if (btn) btn.addEventListener('click', () => { setMsg(''); load(); });
    load();
  }
  // ---- 小文件传输（2026-11-03，A5 第二步）--------------------------------------
  // 上传：XHR 原始字节流 POST /file?name=…（带进度）；列表/下载：GET /files、GET /file?name=…
  function h264QualityBind(box) {
    const wSel = box.querySelector('#hqW');    const fpsSel = box.querySelector('#hqFps');
    const kSel = box.querySelector('#hqKbps');
    const winCb = box.querySelector('#hqWin');
    const autoBtn = box.querySelector('#hqAuto');
    const msg = box.querySelector('#hqMsg');
    if (!wSel || !fpsSel || !kSel) return;
    // 2026-11-19（明示但不啰嗦）：选项只留数字；"本机屏显示不了这么大"的信息挪到
    // 选择器旁边一句提示 —— 保留透明度，又不给每个档位挂长后缀（用户要求去掉后缀）。
    try {
      var _capShow = _dispCapW();
      var _hintEl = box.querySelector('#hqWhint');
      if (_hintEl && _capShow > 0) {
        var _maxOpt = 0;
        for (var _oi = 0; _oi < wSel.options.length; _oi++) {
          var _v2 = Number(wSel.options[_oi].value) || 0;
          if (_v2 > _maxOpt) _maxOpt = _v2;
        }
        _hintEl.textContent = (_maxOpt > _capShow * 1.02)
          ? ('本机屏实际只显 ' + _capShow + '，更高档会按屏宽送')
          : '';
      }
    } catch (eW) { }
  // 2026-11-18：原生播放器入口 —— 只有装进 App 壳（有 paAppBridge）时才显示；
  // 点了就让壳层拦截 lightscreen://native 拉起 NativePlayerActivity。
  try {
    var _nb = box.querySelector('#paNativeBtn');
    if (_nb && window.paAppBridge) {
      _nb.style.display = '';
      _nb.addEventListener('click', function () {
        try { setMsg('正在打开原生播放器…'); } catch (e) { }
        try { location.href = 'lightscreen://native?codec=hevc'; } catch (e) { }
      });
    }
  } catch (e) { }
    const setMsg = (s, c) => { if (msg) { msg.textContent = s; msg.style.color = c || '#868c96'; } };
  // 2026-11-08：显示清晰模式可用性（虚拟机/远程桌面不支持时说明原因，避免点了没反应）
  // 2026-11-10（1.0.21）：同时显示**设备审查**结果 —— 硬件编码不够的机器会被自动限制画质，
  // 提前说清楚，免得用户以为"调不高是坏了"。
  (async () => {
    try {
      const capEl = box.querySelector('#hqCap');
      if (!capEl) return;
      let hs = null, dv = null;
      try { hs = await (await fetch('/h264-status?k=' + encodeURIComponent(KEY), { cache: 'no-store' })).json(); } catch (e) { }
      try { dv = await (await fetch('/device-check?k=' + encodeURIComponent(KEY), { cache: 'no-store' })).json(); } catch (e) { }
      let txt = '';
      let color = '#6b7078';
      if (hs && hs.capable === false && Number(hs.retryInMs) > 0) {
        txt = '清晰模式：暂时不可用 —— ' + (hs.reason || '桌面复制采集不可用') + (hs.retryInMs > 0 ? ('（约 ' + Math.ceil(hs.retryInMs / 1000) + ' 秒后自动重试）') : '');
        color = '#ffb454';
      } else if (hs && hs.capable === true) {
        txt = '清晰模式：可用' + (hs.encoder ? '（编码器 ' + hs.encoder + '）' : '');
        color = '#8CE58C';
      }
      if (dv && dv.done && Number(dv.level) > 0) {
        const c = dv.caps || {};
        txt += (txt ? '；' : '') + '这台电脑已按设备能力限制画质：最高 ' + (c.maxWidth || '?') + ' 宽 / ' + (c.maxFps || '?') + ' fps / '
          + (c.maxKbps ? (Math.round(c.maxKbps / 1000) + ' Mbps') : '?') + (dv.notes && dv.notes[0] ? ('（' + dv.notes[0] + '）') : '');
        color = '#ffb454';
      }
      if (txt) { capEl.textContent = txt; capEl.style.color = color; }
    } catch (e) { }
  })();
    // 2026-11-12（透明化）：这个按钮现在控制**整体模式**（帧率 + 码率），不再只是码率自动。
    // 自动模式 = 帧率按设备能力起步、码率按丢包自适应，每次打开页面默认就是它。
    const paintAuto = () => {
      const anyAuto = !!(HQMODE.autoFps || HQMODE.autoKbps);
      if (autoBtn) {
        autoBtn.style.background = anyAuto ? '#2f6f3f' : '#2a2d36';
        autoBtn.style.color = anyAuto ? '#e8ffe9' : '#c9ccd1';
        autoBtn.textContent = anyAuto ? '自动·开' : '自动';
        autoBtn.title = anyAuto ? '当前至少有一项是自动（帧率/码率）；点一下变全手动' : '全手动：帧率和码率都用你选的档位';
      }
      if (kSel) kSel.disabled = !!HQMODE.autoKbps;   // 码率自动 → 锁住码率下拉
      if (fpsSel) fpsSel.disabled = !!HQMODE.autoFps;   // 帧率自动 → 锁住帧率下拉
      paintModeRow();
    };
    const modeRow = box.querySelector('#hqMode');
    const modeTxt = box.querySelector('#hqModeTxt');
    const hqPills = Array.prototype.slice.call(box.querySelectorAll('#hqMode button[data-hqm]'));
    const pinCb = box.querySelector('#hqPinCb');
    function hqModeCombo() { return (HQMODE.autoFps ? 'f' : '') + (HQMODE.autoKbps ? 'k' : '') || 'none'; }
    function paintModeRow() {
      try {
        const combo = hqModeCombo();
        if (modeTxt) {
          const x = (typeof hqBadgeText === 'function') ? hqBadgeText() : { t: '', warn: false };
          let extra = '';
          if (combo === 'fk') extra = '（帧率 + 码率都由系统调）';
          else if (combo === 'f') extra = '（只有帧率自动，码率用你选的）';
          else if (combo === 'k') extra = '（只有码率自动，帧率用你选的）';
          else extra = '（帧率和码率都用你选的）';
          if (HQMODE.autoFrom && HQMODE.autoTo && HQMODE.autoTo < HQMODE.autoFrom && !HQMODE.autoFps) {
            extra += ' · 系统临时降过档，约 30 秒自动回升';
          }
          // 2026-11-26：兜底编码把宽压到 1600 时，在用户挑分辨率这一行里直接说清楚（不再静默）。
          try {
            var _fb2 = HQMODE.fbCap;
            if (_fb2 && _fb2.capped === true) {
              extra += ' · 本机走兜底编码（' + String(_fb2.enc || 'ffmpeg') + '），最高 '
                + (Number(_fb2.width) || 1600) + ' 宽 / ' + (Number(_fb2.fps) || 30) + 'fps';
            }
          } catch (eFb2) { }
          modeTxt.textContent = '当前：' + x.t + extra;
          modeTxt.style.color = x.warn ? '#ffb454' : '#8f96a1';
        }
        for (const b of hqPills) {
          const want = b.getAttribute('data-hqm');
          const on = (want === 'both' && combo === 'fk') || (want === 'fps' && combo === 'f') || (want === 'kbps' && combo === 'k') || (want === 'none' && combo === 'none');
          b.style.background = on ? '#2f6f3f' : '#2a2d36';
          b.style.color = on ? '#e8ffe9' : '#c9ccd1';
          b.style.borderColor = on ? '#3d8a52' : '#3a3e4a';
        }
        if (pinCb) pinCb.checked = !!HQMODE.pin;
        // 下拉框：哪一项是自动的就禁用（用户改不了）
        if (fpsSel) fpsSel.disabled = !!HQMODE.autoFps;   // 帧率自动 → 锁住帧率下拉
        if (kSel) kSel.disabled = !!HQMODE.autoKbps;   // 码率自动 → 锁住码率下拉
      } catch (e) { }
    }
    try { window.__hqPaintModeRow = paintModeRow; } catch (e) { }   // 让 8 秒轮询也能刷新这一行
    for (const b of hqPills) {
      b.addEventListener('click', async () => {
        const want = b.getAttribute('data-hqm');
        const f = Number(fpsSel.value) || HQMODE.lastFps || HQMODE.effFps || 120;
        const k = Number(kSel.value) || HQMODE.lastKbps || HQMODE.effKbps || 20000;
        const aF = (want === 'both' || want === 'fps');
        const aK = (want === 'both' || want === 'kbps');
        // 全自动 = 放弃手工宽度，清掉记忆，回到"按可显示尺寸收敛"
        if (want === 'both') { try { localStorage.removeItem('hqW'); } catch (e0) { } }
        await hqApplyMode(aF, aK, f, k, false, true);
        paintModeRow();
        setMsg('画质模式已切换：' + (aF && aK ? '全自动' : aF ? '帧率自动' : aK ? '码率自动' : '全手动')
          + (HQMODE.pin ? '（已固定，下次打开沿用）' : '（下次打开仍默认全自动）'), '#8CE58C');
      });
    }
    if (pinCb) pinCb.addEventListener('change', async () => {
      HQMODE.pin = !!pinCb.checked;
      try {
        localStorage.setItem('hqPin', HQMODE.pin ? '1' : '0');
        localStorage.setItem('hqAutoFps', HQMODE.autoFps ? '1' : '0');
        localStorage.setItem('hqAutoKbps', HQMODE.autoKbps ? '1' : '0');
      } catch (e) { }
      paintModeRow();
      setMsg(HQMODE.pin ? '已固定当前选择（下次打开沿用）' : '已取消固定（下次打开回到全自动）', '#8CE58C');
    });
    paintAuto();
    if (autoBtn) autoBtn.addEventListener('click', async () => {
      // 这个按钮是"全自动"的快捷开关（和下面 4 个 pill 等价）
      if (HQMODE.autoFps || HQMODE.autoKbps) {
        const f = HQMODE.lastFps || HQMODE.effFps || Number(fpsSel.value) || 120;
        const k = HQMODE.lastKbps || HQMODE.effKbps || Number(kSel.value) || 20000;
        await hqApplyMode(false, false, f, k, false, true);
        paintAuto();
        setMsg('已切到全手动：' + f + 'fps / ' + Math.round(k / 1000) + 'Mbps（下次打开仍默认全自动）', '#8CE58C');
        return;
      }
      try { localStorage.removeItem('hqW'); } catch (e0) { }   // 全自动：放弃手工宽度
      await hqApplyMode(true, true);
      paintAuto();
      setMsg('已切回全自动：帧率按设备能力、码率按丢包自适应（每次打开默认全自动）', '#8CE58C');
    });
    (async () => {
      try {
        const j = await (await fetch('/h264-quality?k=' + encodeURIComponent(KEY), { cache: 'no-store' })).json();
        if (!j || !j.ok) return;
        // 2026-11-08：服务端 width 可能不在选项里（虚拟机采集宽度未知/很小），
        // 直接赋值会让下拉显示空白。这里选最接近的档位，并说明实际采集宽度。
        wSel.value = String(j.width);
        if (wSel.selectedIndex < 0) {
          const want = Number(j.width) || 1920;
          let best = wSel.options[0];
          for (const o of wSel.options) {
            if (Math.abs(Number(o.value) - want) < Math.abs(Number(best.value) - want)) best = o;
          }
          wSel.value = best.value;
          setMsg('当前采集宽度 ' + (j.width || '未知') + '，已按最接近的 ' + wSel.value + ' 显示', '#ffb454');
        }
        fpsSel.value = String(j.fps);
        kSel.value = String(j.kbps);
        // 2026-11-19：把服务端当前的"流宽高比"学下来，_dispCapW() 用它算可显示宽度上限。
        // 不写死 16:10 —— 换一台 16:9 的电脑，这里会自动跟着变。
        try { if (Number(j.height) > 0 && Number(j.width) > 0) PA_STREAM_ASPECT = Number(j.width) / Number(j.height); } catch (e0) { }
        // 2026-11-10：自动降档判据要用"输入帧率"，这里把服务端当前档位记下来
        try { RTC264.inFps = Number(j.fps) || 0; } catch (e) { }
        // 2026-11-10：把用户在设置里**显式选过**的画质，在这次页面加载时和服务端对齐。
        // 起因：服务端重启（升级/部署/崩溃自愈）会把帧率/码率重读回配置默认；而"自动降档"是
        // 临时性的（auto:true、不落盘、不写 localStorage），所以这里以用户的显式选择为准：
        // 服务端和它不一致就下发一次，双向收敛（这样"刷新页面也会恢复"才是真的）。
        try {
          const wantF = Number(localStorage.getItem('hqFps') || 0);
          const wantK = Number(localStorage.getItem('hqKbps') || 0);
          // 2026-11-11（C 方案）：先问服务端"我该走哪一路"。
          //   第一台设备 / 档位和主路一致 → 主路（stream=1，可以改全局档位）
          //   第二台设备档位不同          → 给它单开一路（stream=2，只改自己那一路）
          //   第三台以后 / 弱机器 / 起不来 → 共享主路（stream=1）
          try {
            const pickBody = {
              width: Number(wSel.value) || j.width,
              fps: wantF >= 30 ? wantF : Number(j.fps),
              kbps: wantK >= 2000 ? wantK : Number(j.kbps),
              client: paClientId(),
              // 2026-11-12：同 startRtc264，codec 能力随 stream-pick 一起报给服务端
              // 2026-11-18（用户反馈：一直进第二路 1280x800）：这里原来报的是 **编码器当前格式**
      // （h264.codec），而它要等 WS 连上之后才由服务端告知 —— pick 时几乎总是默认的 'h264'，
      // 于是每台设备都被判成"只收 H.264"、一律分到第二路。平板偶尔能进主路纯属时序巧合。
      // 现在改成报**本机解码能力**（HEVC 探针结果）。
      // 2026-11-18（重要更正）：**默认 HEVC**，只有"真的解失败过"才回落 H.264。
      // 原因：这台手机的 isConfigSupported 对 HEVC 一律报 false，但**实测能正常解**
      // （之前第二路 1280x800 HEVC 就是它自己在放，59fps 稳）。
      // 用探测结果做分流 = 把好设备误判成只收 H.264；改成"先用 HEVC，失败再回落"。
      codec: (function () {
        try {
          if (window.__paNoHevc) return 'h264';
          if (typeof hevcFallbackBlocked === 'function' && hevcFallbackBlocked()) return 'h264';
          return 'hevc';
        } catch (e) { }
        return 'hevc';
      })(),
              // 2026-11-16（P0-1）：终端解码能力（服务端据此算每设备上限/第二路档位）
              devCap: (typeof __devCapDev === 'function') ? __devCapDev() : null
            };
            // 2026-11-18：pick 之前先等 HEVC 探针跑完（最多 900ms）—— 否则刚打开页面时
  // __hevcCap 还没结果，pick 会按 'h264' 上报，直接被分到第二路。
  try {
    if (!(window.__hevcCap && window.__hevcCap.done)) {
      await new Promise(function (resolve) {
        var t0 = Date.now();
        (function tick() {
          if ((window.__hevcCap && window.__hevcCap.done) || Date.now() - t0 >= 900) return resolve();
          setTimeout(tick, 40);
        })();
      });
    }
  } catch (e) { }
  const pk = await (await fetch('/h264-stream-pick', {
              method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(pickBody)
            })).json();
            if (pk && pk.ok) {
              RTC264.stream = (Number(pk.stream) === 2) ? 2 : 1;
              // 2026-11-18（手动模式没反应）：服务端没给 owner 时不能当成 false，
              // 否则单设备场景下 ownsPrimary=false，apply() 会把所有手动改档拦掉。
              RTC264.ownsPrimary = (typeof pk.owner === 'boolean') ? pk.owner : true;
              RTC264.pickedCodec = pickBody.codec;
              try { window.__paStream = RTC264.stream; } catch (e) { }
              if (RTC264.stream === 2) {
                setMsg('这台设备用独立画质（' + pickBody.fps + 'fps / ' + Math.round(pickBody.kbps / 1000) + 'Mbps），不影响别人', '#8CE58C');
              }
            }
          } catch (e) { RTC264.stream = 1; }
          // 2026-11-12：**这里不再把本地保存的档位推回服务端**。
          // 之前每次打开设置面板/页面重载都会把"服务端自动降到的 90fps"改回本地存的 120，
          // 触发一次 h264: start（编码器重启）。压测实测：每次重启都伴随 1.7~2.8 秒的事件循环
          // 卡顿 + 音频丢 1.5 秒以上（ffmpeg 重启时 CreateProcess 在内存压力下阻塞主线程）。
          // 现在**以服务端为准**：把服务端的档位同步到界面和 localStorage；
          // 只有用户主动改下拉框（下面 fpsSel/kSel 的 change 处理）才真正下发。
          try {
            if (fpsSel && Number(j.fps) > 0) fpsSel.value = String(j.fps);
            if (kSel && Number(j.kbps) > 0) kSel.value = String(j.kbps);
            // 2026-11-12（透明化）：只有**手动模式**才把"服务端生效值"写回 localStorage。
            // 自动模式下生效值是我们挑的（例如自动起步 120fps），写回去会把用户上次
            // 显式选的 90fps 冲掉 —— 那就成了"系统偷偷改用户选择"。
            if (HQMODE.mode === 'manual') {
              try { if (Number(j.fps) > 0) localStorage.setItem('hqFps', String(j.fps)); } catch (e) { }
              try { if (Number(j.kbps) > 0) localStorage.setItem('hqKbps', String(j.kbps)); } catch (e) { }
            }
            RTC264.inFps = Number(j.fps) || RTC264.inFps;
            RTC264.inFpsAt = Date.now();
          } catch (e) { }
        } catch (e) { }
        if (!j.width || !j.height) setMsg('高清通道未启用');
        updateFlow();
      } catch (e) { }
    })();
    // 单窗口采集（实验）
    if (winCb) {
      try { winCb.checked = win264On(); } catch (e) { }
      winCb.addEventListener('change', async () => {
        try { localStorage.setItem('win264', winCb.checked ? '1' : '0'); } catch (e) { }
        state.winRect = null;
        applyRect();
        await syncWin264();
        if (winCb.checked) {
          setMsg(state.window ? '单窗口采集已开：当前选中窗口生效（约 10–30fps）' : '单窗口采集已开：先在上方选一个「窗口」才会生效', '#8CE58C');
          setTimeout(refreshWinRect, 900);
        } else setMsg('已切回普通全屏采集', '#8CE58C');
        if (state.mode === 'h264') restartH264();
      });
    }
    const updateFlow = () => {
      const el = box.querySelector('#hqFlow');
      const k = AUTOQ.on ? AUTOQ.kbps : (Number(kSel.value) || 0);
      if (el && k) el.textContent = (AUTOQ.on ? '自动当前约 ' : '当前码率约 ') + (k / 1000).toFixed(0) + ' Mbps，满速约 ' + ((k * 3600) / 8 / 1024 / 1024).toFixed(1) + ' GB/小时（按编码码率估算，实际以流量为准）';
    };
    const apply = async () => {
      // 2026-11-11（C 方案）：共享主路（不是主人）时改档位不会生效，直接说清楚，
      // 免得用户以为"设置坏了/选不了"。
      // 2026-11-18（用户反馈：手动模式没反应）：这里原来**直接 return** —— 单设备场景下
      // ownsPrimary 被误判成 false 时，所有手动改档都被静默吞掉（请求根本没发出）。
      // 现在只提示、继续发请求；真正的权限/冲突由服务端回包（ok:false / shared）说明。
      if (RTC264.stream !== 2 && RTC264.ownsPrimary === false) {
        setMsg('提示：当前可能是共享主路；若改档无效会显示服务端原因。', '#ffb454');
      }
      setMsg('正在应用…');
      // 2026-11-10（独立审查建议）：只有用户**真的改了帧率**才把新值写成"我的选择"。
      // 否则他在"自动降档后的低帧率"状态下去改码率，会把降档值永久写成自己的选择。
      const fpsChanged = Number(fpsSel.value) !== Number(RTC264.inFps || 0);
      try {
        const j = await (await fetch('/h264-quality', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          // C 方案：第二路的设备改画质时带 stream:2 —— 服务端只改第二路，不会打断第一台
          // 2026-11-19（修 bug）：这一处是"用户在下拉框里亲手选值"，必须带 explicitDown:true，
          // 否则服务端 persist-guard 会把任何"调低"的请求改回原值 → 用户看到的是"锁死调不了"。
          body: JSON.stringify({ width: Number(wSel.value), fps: Number(fpsSel.value), kbps: Number(kSel.value), auto: false, explicitDown: true, stream: Number(RTC264.stream || 1), client: paClientId() })
        })).json();
        if (j && j.ok) {
          try { fpsSel.value = String(j.fps); wSel.value = String(j.width); kSel.value = String(j.kbps); } catch (e) { }
          // 2026-11-17（平板实测）：第二路是 H.264，超出设备硬解上限会被服务端压回来
          //（以前不压 → 点 2560 就解不动 → 重连循环）。这里明确告诉用户为什么没变。
          try {
            if (j.capped === true) {
              setMsg('这台设备最高只能 ' + j.width + ' 宽 ' + j.fps + 'fps（硬件解码上限），已自动压回', '#ffb454');
            }
          } catch (e) { }
          try {
            localStorage.setItem('hqKbps', String(j.kbps));
            if (fpsChanged) localStorage.setItem('hqFps', String(j.fps));
            // 2026-11-19：用户亲手选的宽度要记住（否则下次加载被"自动按可显示尺寸收敛"顶掉，
            // 面板上看着能改、实际改不住）。点"全自动"会清掉这个键。
            localStorage.setItem('hqW', String(Number(j.width) || 0));
          } catch (e) { }
          // 用户显式拍板 = 清掉自动降档的记录，让它重新从当前档位判断
          try {
            RTC264.inFps = Number(j.fps) || 0;
            RTC264.inFpsAt = Date.now();
            RTC264.dw = []; RTC264.goodTicks = 0; RTC264.ups = 0; RTC264.userTarget = 0;
            RTC264.lastDown = 0; RTC264.lastUp = 0;
            if (fpsChanged) RTC264.downgraded = false;
          } catch (e) { }
          updateFlow();
          // 2026-11-12（透明化）：用户手动改档 = 把"这项"改成手动，并把值记成"我的档位"。
          // 注意：**不能**无条件关掉 AUTOQ —— 用户可能是在「码率自动」模式下只改了帧率，
          // 那种情况码率必须继续自动（否则界面写着"码率自动"、实际却不自适应 = 骗人）。
          try {
            HQMODE.mode = (HQMODE.autoFps || HQMODE.autoKbps) ? 'mixed' : 'manual';
            HQMODE.lastFps = Number(j.fps) || HQMODE.lastFps;
            HQMODE.lastKbps = Number(j.kbps) || HQMODE.lastKbps;
            HQMODE.autoFrom = 0; HQMODE.autoTo = 0; HQMODE.autoAt = 0;   // 用户拍板，自动降档记录清零
            if (typeof AUTOQ === 'object' && AUTOQ) AUTOQ.on = !!HQMODE.autoKbps;
            try { localStorage.setItem('hqAuto', HQMODE.autoKbps ? '1' : '0'); } catch (e) { }
            if (typeof paintAuto === 'function') paintAuto();
            if (typeof hqBadgePaint === 'function') hqBadgePaint();
          } catch (e) { }
          setMsg('已生效：' + j.width + '×' + j.height + ' · ' + j.fps + 'fps · ' + Math.round(j.kbps / 1000) + 'Mbps', '#8CE58C');
          updateFlow();
          if (state.mode === 'h264') restartH264();
        } else setMsg('应用失败', '#ff6b6b');
      } catch (e) { setMsg('应用失败：网络断了', '#ff6b6b'); }
    };
    // 2026-11-18（UU 式）：在某个下拉框里选值 = 这一项转手动（其余保持），并把选择固定。
    const applyManual = (dim) => async () => {
      try {
        if (dim === 'fps') HQMODE.autoFps = false;
        if (dim === 'kbps') HQMODE.autoKbps = false;
        HQMODE.pin = true;
        try {
          localStorage.setItem('hqPin', '1');
          localStorage.setItem('hqAutoFps', HQMODE.autoFps ? '1' : '0');
          localStorage.setItem('hqAutoKbps', HQMODE.autoKbps ? '1' : '0');
        } catch (e) { }
      } catch (e) { }
      try { paintAuto(); } catch (e) { }
      await apply();
    };
    // 2026-11-18（用户定案）：自动的那一项由系统决定（下拉框锁住），手动的可自由拉；
    // 所以这里不再"改档自动切手动"，直接提交这次的三个值即可。
    wSel.addEventListener('change', apply);
    fpsSel.addEventListener('change', apply);
    kSel.addEventListener('change', apply);
  }
  function fileBind(box) {
    const pick = box.querySelector('#filePick');
    const sendBtn = box.querySelector('#fileSend');
    const msg = box.querySelector('#fileMsg');
    const listEl = box.querySelector('#fileList');
    const pcList = box.querySelector('#pcList');
    const wrap = box.querySelector('#fileProgWrap');
    const bar = box.querySelector('#fileBar');
    const prog = box.querySelector('#fileProg');
    const cancelBtn = box.querySelector('#fileCancel');
    const resumeEl = box.querySelector('#fileResume');
    if (!pick || !sendBtn) return;
    const BIG = 8 * 1024 * 1024;      // 超过 8MB 走分片并行
    const PARALLEL = 4;               // 4 路并发（吃满 Wi-Fi）
    const fmt = (n) => {
      const v = Number(n) || 0;
      if (v >= 1024 * 1024 * 1024) return (v / 1073741824).toFixed(2) + ' GB';
      if (v >= 1024 * 1024) return (v / 1048576).toFixed(2) + ' MB';
      return (v / 1024).toFixed(0) + ' KB';
    };
    const fmtSpeed = (bps) => {
      if (!bps || !isFinite(bps)) return '';
      if (bps >= 1048576) return (bps / 1048576).toFixed(1) + ' MB/s';
      return (bps / 1024).toFixed(0) + ' KB/s';
    };
    const setMsg = (t, c) => { if (msg) { msg.textContent = t; msg.style.color = c || '#868c96'; } };
    // 2026-11-10：保存位置的两个按钮（用户反馈"找不到文件在哪 / 为什么不能改路径"）
    const dirOpenBtn = box.querySelector('#fileDirOpen');
    if (dirOpenBtn) dirOpenBtn.addEventListener('click', async () => {
      try {
        const j = await (await fetch('/files/open', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json();
        if (j && j.ok) setMsg('已在你电脑上打开这个文件夹', '#8CE58C');
        else setMsg((j && j.message) || '打不开文件夹', '#ff6b6b');
      } catch (e) { setMsg('电脑没响应（网络断了？）', '#ff6b6b'); }
    });
    const dirChangeBtn = box.querySelector('#fileDirChange');
    if (dirChangeBtn) dirChangeBtn.addEventListener('click', async () => {
      const curEl = box.querySelector('#fileDirPath');
      const cur = (curEl && curEl.textContent !== '读取中…') ? curEl.textContent : '';
      const input = prompt('手机传过来的文件，存到电脑哪个文件夹？\n\n· 要填绝对路径（例如 D:\\手机传文件）\n· 目录不存在会自动创建', cur);
      if (input === null) return;
      const p = String(input).trim();
      if (!p) return;
      try {
        const j = await (await fetch('/files/dir', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ dir: p }) })).json();
        if (j && j.ok) {
          if (curEl) curEl.textContent = j.dir;
          setMsg('保存位置已改为：' + j.dir, '#8CE58C');
          load();
        } else setMsg((j && j.message) || '改不了这个路径', '#ff6b6b');
      } catch (e) { setMsg('网络断了', '#ff6b6b'); }
    });
    // 取消支持（2026-11-06）：所有在飞的 XHR 都登记在这里，点「取消」一次性 abort。
    const liveXhr = new Set();
    let cancelReq = false;
    const killXhr = () => { for (const x of liveXhr) { try { x.abort(); } catch (e) { } } liveXhr.clear(); };
    // 断点续传提示：服务端暂存里的未完成会话（3 天内有效）
    let pending = [];
    const paintPending = async () => {
      if (!resumeEl) return;
      let j = null;
      try { j = await fetch('/upload/pending?_=' + Date.now(), { cache: 'no-store' }).then((r) => r.json()); } catch (e) { j = null; }
      pending = (j && j.ok && j.items) ? j.items : [];
      if (!pending.length) { resumeEl.innerHTML = ''; return; }
      const ago = (ms) => {
        const m = Math.round((Number(ms) || 0) / 60000);
        if (m < 1) return '刚刚';
        if (m < 60) return m + ' 分钟前';
        const h = Math.round(m / 60);
        if (h < 24) return h + ' 小时前';
        return Math.round(h / 24) + ' 天前';
      };
      resumeEl.innerHTML = '<div style="margin-top:9px;background:#151a22;border:1px solid #263143;border-radius:9px;padding:9px 10px">'
        + '<div style="color:#8fb6ff;font-size:12px;font-weight:600;margin-bottom:5px">发现没传完的文件（可续传）</div>'
        + pending.map((it) => '<div style="display:flex;gap:8px;align-items:center;padding:3px 0;font-size:11.5px;color:#aeb3bb">'
          + '<span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + escHtml(it.name)
          + ' <span style="color:#6b7078">' + fmt(it.size) + ' · 已传 ' + it.pct + '%（' + it.doneCount + '/' + it.parts + ' 片）· ' + ago(it.ageMs) + '</span></span>'
          + '<button class="upDrop" data-id="' + it.id + '" data-key="' + escHtml('upq:' + it.name + ':' + it.size) + '"'
          + ' style="background:#2a2d36;color:#ffb4b4;border:1px solid #3a3e4a;border-radius:7px;padding:3px 9px;font-size:11px;cursor:pointer">丢弃</button></div>').join('')
        + '<div style="color:#5c6169;font-size:11px;margin-top:5px;line-height:1.6">在下面重新选中同名文件就会从这个进度继续（浏览器不允许直接读旧文件，必须重新选一次）。</div>'
        + '</div>';
      resumeEl.querySelectorAll('.upDrop').forEach((el) => el.addEventListener('click', async () => {
        if (el.disabled) return;
        el.disabled = true;
        el.textContent = '清理中…';
        try { localStorage.removeItem(el.getAttribute('data-key') || ''); } catch (e) { }
        try {
          await fetch('/upload/abort', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: el.getAttribute('data-id') || '' }) });
        } catch (e) { }
        await paintPending();
      }));
    };
    const load = async () => {
      if (!listEl) return;
      let j = null;
      try { j = await fetch('/files?_=' + Date.now(), { cache: 'no-store' }).then((r) => r.json()); } catch (e) { j = null; }
      if (!j || !j.ok) { listEl.innerHTML = '<span style="color:#ff6b6b">读取文件列表失败</span>'; return; }
      // 2026-11-10：把"存到电脑哪个文件夹"显示出来（原来只显示文件名，用户根本找不到）
      const dirEl = box.querySelector('#fileDirPath');
      if (dirEl && j.dir) dirEl.textContent = j.dir;
      if (!j.files.length) { listEl.innerHTML = '<span style="color:#6b7078">还没有从手机传过文件</span>'; return; }
      listEl.innerHTML = j.files.map((f) => {
        const d = new Date(f.at);
        const t = d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2)
          + ' ' + ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
        return '<div style="display:flex;gap:8px;align-items:center;padding:5px 0;border-bottom:1px solid #202228">'
          + '<a href="/file?name=' + encodeURIComponent(f.name) + '" style="flex:1;min-width:0;color:#8fb6ff;'
          + 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + escHtml(f.name) + '</a>'
          + '<span style="color:#6b7078;font-size:11px;white-space:nowrap">' + fmt(f.size) + '</span>'
          + '<span style="color:#5c6169;font-size:10.5px;white-space:nowrap">' + t + '</span></div>';
      }).join('');
    };
    // 电脑文件浏览：只开放用户目录（桌面/下载/文档/图片），点文件夹进入、点下载存到手机
    const browse = async (dir) => {
      if (!pcList) return;
      pcList.innerHTML = '<span style="color:#6b7078">读取中…</span>';
      let j = null;
      try { j = await fetch('/browse?dir=' + encodeURIComponent(dir || '') + '&_=' + Date.now(), { cache: 'no-store' }).then((r) => r.json()); } catch (e) { j = null; }
      if (!j || !j.ok) { pcList.innerHTML = '<span style="color:#ff6b6b">' + escHtml((j && j.message) || '读取失败') + '</span>'; return; }
      let h = '';
      if (j.dir) {
        h += '<div style="display:flex;gap:8px;align-items:center;margin-bottom:6px;flex-wrap:wrap">'
          + '<button class="pcUp" data-dir="' + escHtml(j.parent || '') + '" style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;border-radius:7px;padding:3px 9px;font-size:11.5px;cursor:pointer">↑ 上一级</button>'
          + '<span style="color:#6b7078;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%">' + escHtml(j.dir) + '</span></div>';
      }
      if (!j.items.length) h += '<div style="color:#6b7078">空文件夹</div>';
      h += j.items.map((it) => {
        if (it.dir) {
          return '<div class="pcRow" data-dir="' + escHtml(it.path) + '" style="display:flex;gap:8px;align-items:center;padding:6px 0;border-bottom:1px solid #202228;cursor:pointer">'
            + '<span style="color:#ffd479;width:12px">▸</span>'
            + '<span style="flex:1;min-width:0;color:#c9ccd1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + escHtml(it.name) + '</span>'
            + '<span style="color:#5c6169;font-size:10.5px">文件夹</span></div>';
        }
        return '<div style="display:flex;gap:8px;align-items:center;padding:6px 0;border-bottom:1px solid #202228">'
          + '<span style="flex:1;min-width:0;color:#c9ccd1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + escHtml(it.name) + '</span>'
          + '<span style="color:#6b7078;font-size:11px;white-space:nowrap">' + fmt(it.size) + '</span>'
          + '<a href="/download?path=' + encodeURIComponent(it.path) + '" style="color:#8fb6ff;font-size:11.5px;white-space:nowrap">下载</a></div>';
      }).join('');
      pcList.innerHTML = h;
      pcList.querySelectorAll('.pcRow, .pcUp').forEach((el) => el.addEventListener('click', (ev) => {
        if (ev.target && ev.target.tagName === 'A') return;
        browse(el.getAttribute('data-dir') || '');
      }));
    };
    // 小文件：单连接流式 POST
    const uploadSimple = (f, onProg) => new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      liveXhr.add(xhr);
      xhr.open('POST', '/file?name=' + encodeURIComponent(f.name));
      xhr.upload.onprogress = (ev) => { if (ev.lengthComputable) onProg(ev.loaded); };
      xhr.onload = () => {
        liveXhr.delete(xhr);
        let j = null;
        try { j = JSON.parse(xhr.responseText); } catch (e) { }
        resolve({ ok: xhr.status === 200 && j && j.ok, msg: (j && j.message) || ('HTTP ' + xhr.status) });
      };
      xhr.onerror = () => { liveXhr.delete(xhr); resolve({ ok: false, msg: cancelReq ? '已取消' : '网络断了', cancelled: cancelReq }); };
      xhr.onabort = () => { liveXhr.delete(xhr); resolve({ ok: false, msg: '已取消', cancelled: true, cleaned: true }); };
      xhr.send(f);
    });
    // 大文件：分片 + 4 路并发（服务端按偏移写同一个文件），支持断点续传
    const uploadBig = async (f, onProg) => {
      const key = 'upq:' + f.name + ':' + f.size;
      let init = null;
      let loaded = 0;
      const chunkLenOf = (cs, i) => Math.min(cs, f.size - i * cs);
      try {
        let savedId = '';
        try { savedId = localStorage.getItem(key) || ''; } catch (e) { }
        if (savedId) {
          let st = null;
          try { const r = await fetch('/upload/status?id=' + savedId + '&_=' + Date.now(), { cache: 'no-store' }); if (r.status === 200) st = await r.json(); } catch (e) { }
          if (st && st.ok && st.size === f.size && st.name === f.name) {
            init = { id: st.id, chunkSize: st.chunkSize, parts: st.parts, done: st.done || [] };
          }
        }
        if (!init) {
          const r = await fetch('/upload/init', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: f.name, size: f.size }) });
          const j = await r.json().catch(() => null);
          if (!j || !j.ok) return { ok: false, msg: (j && j.message) || ('初始化失败 HTTP ' + r.status) };
          init = { id: j.id, chunkSize: j.chunkSize, parts: j.parts, done: [] };
        }
        try { localStorage.setItem(key, init.id); } catch (e) { }
        if (cancelReq) return { ok: false, cancelled: true, msg: '已取消' };
        const cs = init.chunkSize;
        const parts = init.parts;
        const doneSet = new Set(init.done || []);
        doneSet.forEach((i) => { loaded += chunkLenOf(cs, i); });
        if (loaded > 0) onProg(loaded, '续传');
        let next = 0;
        let failed = '';
        const sendPart = (i) => new Promise((resolve) => {
          const start = i * cs;
          const end = Math.min(f.size, start + cs);
          const blob = f.slice(start, end);
          const xhr = new XMLHttpRequest();
          liveXhr.add(xhr);
          xhr.open('POST', '/upload/part?id=' + init.id + '&index=' + i);
          let last = 0;
          xhr.upload.onprogress = (ev) => {
            if (!ev.lengthComputable) return;
            const delta = ev.loaded - last;
            last = ev.loaded;
            loaded += delta;
            onProg(loaded);
          };
          xhr.onload = () => {
            liveXhr.delete(xhr);
            if (xhr.status === 200) { doneSet.add(i); resolve(true); }
            else { failed = failed || ('分片 ' + (i + 1) + '/' + parts + ' 失败 HTTP ' + xhr.status); resolve(false); }
          };
          xhr.onerror = () => { liveXhr.delete(xhr); failed = failed || (cancelReq ? '已取消' : '网络断了'); resolve(false); };
          xhr.onabort = () => { liveXhr.delete(xhr); resolve(false); };
          xhr.send(blob);
        });
        const worker = async () => {
          for (;;) {
            if (cancelReq) return;
            const i = next++;
            if (i >= parts) return;
            if (doneSet.has(i)) continue;
            const ok = await sendPart(i);
            if (!ok) return;
            onProg(loaded);
          }
        };
        const workers = [];
        for (let wi = 0; wi < PARALLEL; wi++) workers.push(worker());
        await Promise.all(workers);
        if (cancelReq) {
          // 一片都没传成 → 没东西可续，直接把暂存会话清掉，别留空壳占盘
          if (!doneSet.size) {
            try {
              await fetch('/upload/abort', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: init.id }) });
            } catch (e) { }
            try { localStorage.removeItem(key); } catch (e) { }
            return { ok: false, cancelled: true, cleaned: true, msg: '已取消' };
          }
          return { ok: false, cancelled: true, msg: '已取消' };
        }
        if (failed) return { ok: false, msg: failed, cancelled: false };
        const r2 = await fetch('/upload/done', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: init.id }) });
        const j2 = await r2.json().catch(() => null);
        if (!j2 || !j2.ok) return { ok: false, msg: (j2 && j2.message) || ('完成失败 HTTP ' + r2.status) };
        try { localStorage.removeItem(key); } catch (e) { }
        return { ok: true, msg: j2.message || '' };
      } catch (e) {
        return { ok: false, msg: (e && e.message) || '上传出错' };
      }
    };
    let busy = false;
    const setBusy = (on) => {
      busy = on;
      if (sendBtn) sendBtn.disabled = on;
      if (cancelBtn) {
        cancelBtn.style.display = on ? 'inline-block' : 'none';
        cancelBtn.disabled = false;
        cancelBtn.textContent = '取消';
      }
    };
    if (cancelBtn) cancelBtn.addEventListener('click', () => {
      if (!busy) { cancelBtn.style.display = 'none'; return; }
      cancelReq = true;
      killXhr();
      cancelBtn.disabled = true;
      cancelBtn.textContent = '取消中…';
      setMsg('正在取消…', '#ffb454');
    });
    if (sendBtn) sendBtn.addEventListener('click', async () => {
      if (busy) return;
      const files = pick.files ? Array.from(pick.files) : [];
      if (!files.length) { setMsg('先选文件（可多选）', '#ffb454'); return; }
      cancelReq = false;
      setBusy(true);
      if (wrap) wrap.style.display = 'block';
      if (bar) bar.style.width = '0%';
      let doneBytes = 0;
      let okCount = 0;
      let failCount = 0;
      let stopped = false;
      let keptNothing = false;
      const tAll = Date.now();
      for (let i = 0; i < files.length; i++) {
        if (cancelReq) { stopped = true; break; }
        const f = files[i];
        const label = '（' + (i + 1) + '/' + files.length + '）' + f.name;
        const t0 = Date.now();
        let lastUi = 0;
        const onProg = (loaded, tag) => {
          const now = Date.now();
          if (now - lastUi < 120 && loaded < f.size) return;
          lastUi = now;
          const pct = f.size ? Math.min(100, Math.round(loaded * 100 / f.size)) : 0;
          if (bar) bar.style.width = pct + '%';
          const sec = Math.max(0.2, (now - t0) / 1000);
          const speed = loaded / sec;
          const left = speed > 0 ? (f.size - loaded) / speed : 0;
          if (prog) prog.textContent = label + (tag ? '（' + tag + '）' : '') + ' · ' + fmt(loaded) + ' / ' + fmt(f.size)
            + '（' + pct + '%） · ' + fmtSpeed(speed) + ' · 剩余 ' + (left > 1 ? Math.ceil(left) + ' 秒' : '…');
        };
        // 续传提示：服务端暂存里还有同名同大小的会话
        const back = pending.find((it) => it.name === f.name && it.size === f.size);
        if (back) {
          if (back.pct >= 100) setMsg(label + '：分片已传完，正在完成合并…', '#8CE58C');
          else if (back.pct > 0) setMsg(label + '：检测到没传完，从 ' + back.pct + '% 继续', '#8CE58C');
        }
        onProg(0);
        const res = f.size > BIG ? await uploadBig(f, onProg) : await uploadSimple(f, (n) => onProg(n));
        if ((res && res.cancelled) || cancelReq) { stopped = true; keptNothing = !!(res && res.cleaned); break; }
        if (res.ok) { okCount++; doneBytes += f.size; if (bar) bar.style.width = '100%'; }
        else { failCount++; setMsg(label + ' 失败：' + (res.msg || '未知'), '#ff6b6b'); }
      }
      const secs = Math.max(0.2, (Date.now() - tAll) / 1000);
      if (stopped) {
        setMsg(keptNothing
          ? '已取消（还没传成任何分片，暂存已清掉，不占硬盘）'
          : '已取消：已传的分片保留 3 天，重新选同名文件可续传（上面「丢弃」可清掉）', '#ffb454');
        if (prog) prog.textContent = '已取消';
      } else if (!failCount) {
        setMsg('完成：' + okCount + ' 个文件，共 ' + fmt(doneBytes) + '，' + secs.toFixed(1) + ' 秒（平均 ' + fmtSpeed(doneBytes / secs) + '）· 存在电脑的「保存到」那个文件夹里，可点「在电脑上打开」', '#8CE58C');
        pick.value = '';
        if (prog) prog.textContent = '平均 ' + fmtSpeed(doneBytes / secs);
      } else {
        setMsg('完成 ' + okCount + ' 个、失败 ' + failCount + ' 个（大文件重试会断点续传）', '#ffb454');
      }
      setBusy(false);
      if (!stopped) setTimeout(() => { if (wrap) wrap.style.display = 'none'; }, 3000);
      await paintPending();
      load();
    });
    load();
    browse('');
    paintPending();
  }
  // ---- 高性能模式（Sunshine/Moonlight，2026-11-03 S3）------------------------
  // 只做三件事：显示状态、列出等待配对的 Moonlight 设备、提交 4 位 PIN。
  // 配对请求走服务端 /sunshine-pairings 与 /sunshine-pin（Sunshine 凭据只在服务端）。
  function sunshineBind(box) {
    const bodyEl = box.querySelector('#ssBody');
    const msgEl = box.querySelector('#ssMsg');
    const btn = box.querySelector('#ssRefresh');
    if (!bodyEl) return;
    // 2026-11-08：同一 Wi-Fi 串流开关（只放行 Sunshine 自己的端口，不含 47990 管理后台）
    const lsState = () => box.querySelector('#ssLanState');
    const lsMsg = (txt, color) => { const el = lsState(); if (el) { el.textContent = txt; el.style.color = color || '#6b7078'; } };
    // 2026-11-08：手机侧探测局域网地址 + 等防火墙规则生效（打开「允许同一 Wi-Fi 串流」后自动验证）
    const paProbeLan = (ip, timeoutMs) => new Promise((resolve) => {
      const addr = String(ip || '').trim();
      if (!/^\d+\.\d+\.\d+\.\d+$/.test(addr)) { resolve(false); return; }
      let done = false;
      const fin = (ok) => { if (!done) { done = true; resolve(ok); } };
      let ctrl = null;
      try { ctrl = new AbortController(); } catch (e) { }
      const timer = setTimeout(() => { try { if (ctrl) ctrl.abort(); } catch (e) { } fin(false); }, Math.max(1200, Number(timeoutMs) || 2500));
      try {
        fetch('http://' + addr + ':47989/', { mode: 'no-cors', cache: 'no-store', signal: ctrl ? ctrl.signal : undefined })
          .then(() => { clearTimeout(timer); fin(true); })
          .catch(() => { clearTimeout(timer); fin(false); });
      } catch (e) { clearTimeout(timer); fin(false); }
    });
    const paLanIp = async () => {
      try {
        const j = await fetch('/sunshine-status?_=' + Date.now(), { cache: 'no-store' }).then((r) => r.json());
        const list = Array.isArray(j && j.lanIps) ? j.lanIps : [];
        const lan = list.filter((x) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(String((x && x.ip) || '')));
        return lan.length ? String(lan[0].ip) : '';
      } catch (e) { return ''; }
    };
    const paWaitRules = async (deadlineMs) => {
      const end = Date.now() + Math.max(3000, Number(deadlineMs) || 20000);
      while (Date.now() < end) {
        try {
          const s = await fetch('/stream/status?_=' + Date.now(), { cache: 'no-store' }).then((r) => r.json());
          if (s && s.ok && Number(s.rules) > 0) return true;
        } catch (e) { }
        await new Promise((r) => setTimeout(r, 1500));
      }
      return false;
    };
    const loadStream = async () => {
      try {
        const s = await fetch('/stream/status?_=' + Date.now(), { cache: 'no-store' }).then((r) => r.json());
        if (!s || !s.ok) { lsMsg('读取失败'); return; }
        lsMsg(s.enabled ? ('当前：已放行（' + (s.rules || 0) + ' 条规则），同一 Wi-Fi 可以连 Moonlight') : '当前：关闭（只允许 Tailscale）', s.enabled ? '#8CE58C' : '#6b7078');
      } catch (e) { lsMsg('读取失败：' + ((e && e.message) || e)); }
    };
    const setStream = async (on) => {
      lsMsg('正在' + (on ? '放行' : '关闭并恢复') + '：请在电脑上点「是」（管理员授权）…', '#ffb454');
      try {
        const r = await fetch('/stream/lan/' + (on ? 'on' : 'off'), { method: 'POST' }).then((x) => x.json());
        if (!r || !r.ok) { lsMsg((r && (r.error || r.note)) || '操作被拒绝', '#ff6b6b'); return; }
        if (!on) { lsMsg((r.note || '已关闭'), '#ffb454'); setTimeout(loadStream, 6000); return; }
        // 打开：等规则建好（UAC 要用户点「是」），再从手机这边实际验证能不能连
        lsMsg('已提交，请在电脑上点「是」…马上自动验证', '#ffb454');
        const rulesOk = await paWaitRules(25000);
        if (!rulesOk) { lsMsg('规则还没建成：可能没点「是」或被安全软件拦了，请再点一次', '#ffb454'); return; }
        loadStream();
        const ip = await paLanIp();
        if (!ip) { lsMsg('已放行，但没取到局域网地址', '#ffb454'); return; }
        const ok = await paProbeLan(ip, 3000);
        if (ok) {
          lsMsg('✓ 已放行，且手机这边能连到 ' + ip + '（Moonlight 可以直接用这个地址）', '#8CE58C');
        } else {
          lsMsg('已放行，但手机这边连不上 ' + ip + '：多半是网络隔离/不同网段，请用 Tailscale 地址', '#ffb454');
        }
        // 顺手刷新地址卡片，让「手机这边能连到…」那行同步更新
        try {
          const j = await fetch('/sunshine-status?_=' + Date.now(), { cache: 'no-store' }).then((r) => r.json());
          renderAddr(j);
        } catch (e) { }
      } catch (e) { lsMsg('请求失败：' + ((e && e.message) || e), '#ff9d9d'); }
    };
    const lsOn = box.querySelector('#ssLanOn');
    if (lsOn) lsOn.addEventListener('click', () => setStream(true));
    const lsOff = box.querySelector('#ssLanOff');
    if (lsOff) lsOff.addEventListener('click', () => setStream(false));
    loadStream();
    let timer = 0;
    let selectedId = '';
    let lastSig = '';
    let lastStatus = null;
    // 2026-11-07：配对地址（局域网最快 / tailnet 远程）+ 使用说明
    // 2026-11-07：配对地址（给普通用户看的说法：家里 / 在外面，两步操作）
    // 2026-11-07：配对地址分两种用法——Moonlight 只填 IP；浏览器才填 https://IP:端口
    // 2026-11-07：配对说明改成与产品界面一致——PIN 就在本页下面输，不需要开浏览器后台
    const renderAddr = (j) => {
      const box = document.getElementById('ssAddr');
      if (!box) return;
      const list = Array.isArray(j && j.lanIps) ? j.lanIps : [];
      const port = (j && j.webPort) || 47990;
      const lan = list.filter((x) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(String(x.ip || '')));
      const ts = list.filter((x) => /^100\./.test(String(x.ip || '')))[0] || ((j && j.tailnetIp) ? { ip: j.tailnetIp } : null);
      const chip = (text, color) => {
        const t = escHtml(text);
        return '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:5px">'
          + '<code style="font:14px/1.4 ui-monospace,Consolas,monospace;color:' + color + ';background:#14151a;'
          + 'border:1px solid #24262e;border-radius:8px;padding:6px 9px;user-select:all">' + t + '</code>'
          + '<button type="button" data-copy="' + t + '" style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;'
          + 'border-radius:7px;padding:4px 10px;font-size:12px;cursor:pointer">复制</button></div>';
      };
      const scene = (title, note, ip, color) => {
        return '<div style="margin-top:12px;color:' + color + ';font-size:12.5px;font-weight:600">' + title + '</div>'
          + (note ? ('<div style="color:#aeb3bb;font-size:12px;margin-top:5px;line-height:1.75">' + note + '</div>') : '')
          + '<div style="color:#aeb3bb;font-size:12px;margin-top:6px">① 手机装 Moonlight → 点「Add Host / 添加电脑」→ 填下面这个（<b style="color:#c9ccd1">只填 IP，不要加 https:// 和端口</b>）</div>'
          + chip(ip, color)
          + '<div style="color:#aeb3bb;font-size:12px;margin-top:6px">② 在 Moonlight 里点这台电脑 → 它会显示 4 位数字 → <b style="color:#c9ccd1">回到本页下面，在「4 位 PIN」里输入 → 点「完成配对」</b></div>';
      };
      let h = '<div style="color:#7d838d;font-size:11.5px;font-weight:700;letter-spacing:.06em">怎么连（两步，PIN 就在本页填）</div>';
      // 2026-11-08：同 Wi-Fi 地址不一定能用（校园网/公共 Wi-Fi 常禁止设备互访）。
      // 由手机这边实际去连一次（http://<局域网IP>:47989，Sunshine 的 HTTP 端口，0.0.0.0 监听），
      // 连不上就在下面直接给出原因和替代方案，避免用户拿一个死地址反复试。
      h += '<div id="lanProbe" style="margin-top:6px;font-size:12px;color:#868c96">正在从手机这边测试局域网地址能不能连…</div>';
      // 2026-11-27（用户要求「文案讲清楚」）：**默认能用的是 Tailscale 那个**。
      // 局域网直连是产品决策里默认关着的（AGENTS §1），所以原来把同 Wi-Fi 地址标成
      // 「推荐，最顺」会把用户直接推到一条连不上的死地址上。现在顺序也调过来：
      // 先给默认可用的，再给「要先去上面开开关」的那条。
      if (ts) {
        h += scene('默认用这个 · Tailscale 地址（不用开任何开关）',
          '手机装上 Tailscale 并登录同一个账号就能连，<b style="color:#c9ccd1">在家、在外面都能用</b>。'
          + '没装 Tailscale 的话先装上再回来复制这个地址；不装只能走下面那条局域网地址（要先开启）。',
          ts.ip, '#8fb6ff');
      }
      if (lan.length) {
        h += scene('同一个 Wi-Fi 直连（<b style="color:#ffb454">默认关着，要先开启才能用</b>）',
          '<b style="color:#ffb454">一般只有上面那个地址能用</b>：局域网直连默认是不开的（不同路由器/校园网普遍禁止设备互访）。'
          + '要用这个地址，先在本页<b style="color:#c9ccd1">上面「同一 Wi-Fi 串流」里点「允许同一 Wi-Fi 串流」</b>（会弹一次管理员授权），开完再回来试。'
          + '开了的好处是同网段时更省流量、延迟更低；不想开就继续用上面那个。',
          lan[0].ip, '#8CE58C');
      }
      if (!lan.length && !ts) h += '<div style="margin-top:8px;color:#ffb454;font-size:12px">暂时没取到地址，先连上网络再刷新一次。</div>';
      h += '<div style="margin-top:10px;padding-top:9px;border-top:1px solid #23252c;color:#6b7078;font-size:11.5px;line-height:1.8">'
        + '· 觉得画面有点卡：在 Moonlight 里把「分辨率」选 <b style="color:#c9ccd1">1080p</b>、「帧率」选 <b style="color:#c9ccd1">60</b><br>'
        + '· 实在配不上的备用办法：手机先连上 Tailscale，再用浏览器打开 <code style="color:#aeb3bb">https://' + escHtml(ts ? ts.ip : '（需 Tailscale 地址）') + ':' + port + '</code> 在后台配对（47990 管理后台不对局域网开放，一般不走到这一步）'
        + '</div>';
      box.innerHTML = h;
      // 2026-11-08：手机侧可达性探测（不依赖服务端；失败不代表地址错，而是网络隔离/不同网段）
      (async () => {
        const el = box.querySelector('#lanProbe');
        if (!el) return;
        if (location.protocol !== 'http:') { el.textContent = ''; return; }   // https 页面会拦 http 探测
        const firstLan = (lan && lan[0] && lan[0].ip) ? String(lan[0].ip) : '';
        if (!firstLan) { el.textContent = ''; return; }
        const ok = await paProbeLan(firstLan, 2500);
        if (!el) return;
        if (ok) {
          el.textContent = '✓ 手机这边能连到 ' + firstLan + '（说明「同一 Wi-Fi 串流」已经开着，这个地址可用）';
          el.style.color = '#8CE58C';
        } else {
          el.innerHTML = '<div style="background:#2a1d10;border:1px solid #5a3a12;border-radius:9px;padding:9px 10px;line-height:1.75">'
            + '<b style="color:#ffb454">手机这边连不上 ' + escHtml(firstLan) + '（这是正常的，它默认就是关的）</b><br>'
            + '要用这条局域网地址：先在本节<b style="color:#c9ccd1">上面「同一 Wi-Fi 串流」点「允许同一 Wi-Fi 串流」</b>；'
            + '开了还连不上，多半是校园网 / 公共 Wi-Fi / 公司网<b>禁止设备互访</b>，或者手机不在同一个 Wi-Fi。<br>'
            + '不想开：直接用上面那个 <b>Tailscale 地址</b>（本来就能用），或者让电脑开热点、手机连电脑热点。'
            + '</div>';
          el.style.color = '#ffb454';
        }
      })();
      box.querySelectorAll('[data-copy]').forEach((btn) => btn.addEventListener('click', () => {
        const t = btn.getAttribute('data-copy') || '';
        const done = () => { btn.textContent = '已复制'; setTimeout(() => { btn.textContent = '复制'; }, 1500); };
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(t).then(done).catch(done); }
          else { const ta = document.createElement('textarea'); ta.value = t; document.body.appendChild(ta); ta.select(); try { document.execCommand('copy'); } catch (e) {} ta.remove(); done(); }
        } catch (e) { done(); }
      }));
    };
    try { fetch('/sunshine-status?_=' + Date.now(), { cache: 'no-store' }).then((r) => r.json()).then(renderAddr).catch(() => { }); } catch (e) { }
    // 2026-11-07：产品内“添加游戏”（Steam 列表 + 手动 exe），用户不用进 Sunshine 英文后台
    const gamesHtml = (j) => {
      const games = (j && Array.isArray(j.games)) ? j.games : [];
      if (!j || !j.ok) return '<div style="color:#ff6b6b;font-size:12px">读取游戏列表失败</div>';
      if (!j.sunshine) return '<div style="color:#ffb454;font-size:12px">串流组件没连上，先确认上面显示「已就绪」</div>';
      if (!games.length) return '<div style="color:#6b7078;font-size:12px">这台电脑没检到已安装的 Steam 游戏</div>';
      let h = '<div style="color:#aeb3bb;font-size:12px;margin-bottom:6px">这台电脑上已安装的 Steam 游戏（点「添加」就能在 Moonlight 里选）</div>';
      h += games.map((g) => '<div style="display:flex;gap:8px;align-items:center;padding:5px 0;border-bottom:1px solid #202228;font-size:12.5px">'
        + '<span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#c9ccd1">' + escHtml(g.name) + '</span>'
        + (g.added
          ? '<span style="color:#8CE58C;font-size:11.5px">已添加</span><button data-grm="' + escHtml(g.appid) + '" style="background:#2a2d36;color:#ffb454;border:1px solid #3a3e4a;border-radius:7px;padding:3px 9px;font-size:11px;cursor:pointer;margin-left:6px">移除</button>'
          : '<button data-gadd="' + escHtml(g.appid) + '" style="background:#2f6feb;color:#fff;border:0;border-radius:7px;padding:4px 10px;font-size:11.5px;cursor:pointer">添加</button>')
        + '</div>').join('');
      h += '<div style="margin-top:10px;padding-top:8px;border-top:1px solid #23252c">'
        + '<div style="color:#aeb3bb;font-size:12px;margin-bottom:5px">不是 Steam 的游戏？填 exe 完整路径也能加</div>'
        + '<div style="display:flex;gap:6px;flex-wrap:wrap">'
        + '<input id="gmExe" placeholder="D:\\Games\\Game\\game.exe" style="flex:1;min-width:180px;background:#0f1014;color:#e8eaee;border:1px solid #262932;border-radius:8px;padding:6px 9px;font-size:12px">'
        + '<button id="gmAddExe" style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;border-radius:8px;padding:5px 11px;font-size:12px;cursor:pointer">添加 exe</button></div>'
        + '</div>';
      return h;
    };
    let gmBusy = false;
    const loadGames = async () => {
      const box2 = document.getElementById('ssGames');
      if (!box2) return;
      box2.innerHTML = '<div style="color:#868c96;font-size:12px">正在读取游戏列表…</div>';
      try {
        const j = await fetch('/game-list?_=' + Date.now(), { cache: 'no-store' }).then((r) => r.json());
        box2.innerHTML = gamesHtml(j);
        box2.querySelectorAll('[data-gadd]').forEach((b) => b.addEventListener('click', async () => {
          if (gmBusy) return;
          gmBusy = true; b.disabled = true; b.textContent = '添加中…';
          try {
            const r = await fetch('/game-add', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ appid: b.getAttribute('data-gadd') }) }).then((x) => x.json());
            if (r && r.ok && r.added) { b.outerHTML = '<span style="color:#8CE58C;font-size:11.5px">已添加</span>'; }
            else if (r && r.ok && r.duplicate) { b.outerHTML = '<span style="color:#6b7078;font-size:11.5px">已添加过</span>'; }
            else { b.disabled = false; b.textContent = '添加'; alert((r && r.error) || '添加失败'); }
          } catch (e) { b.disabled = false; b.textContent = '添加'; }
          gmBusy = false;
        }));
        box2.querySelectorAll('[data-grm]').forEach((rb) => rb.addEventListener('click', async () => {
          if (!confirm('从 Moonlight 列表里移除这个游戏？（不会卸载游戏本身）')) return;
          rb.disabled = true; rb.textContent = '…';
          try {
            const r = await fetch('/game-remove', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ appid: rb.getAttribute('data-grm') }) }).then((x) => x.json());
            if (!(r && r.ok)) alert((r && r.error) || '移除失败');
          } catch (e) { alert('移除失败'); }
          loadGames();
        }));
        const exeBtn = box2.querySelector('#gmAddExe');
        if (exeBtn) exeBtn.addEventListener('click', async () => {
          const inp = box2.querySelector('#gmExe');
          const p2 = inp ? String(inp.value || '').trim() : '';
          if (!p2) { alert('请填 exe 的完整路径'); return; }
          exeBtn.disabled = true; exeBtn.textContent = '添加中…';
          try {
            const r = await fetch('/game-add', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ exePath: p2 }) }).then((x) => x.json());
            if (r && r.ok) { alert(r.duplicate ? '这个已经添加过了' : ('已添加：' + (r.name || ''))); loadGames(); }
            else alert((r && r.error) || '添加失败');
          } catch (e) { alert('添加失败'); }
          exeBtn.disabled = false; exeBtn.textContent = '添加 exe';
        });
      } catch (e) { box2.innerHTML = '<div style="color:#ff6b6b;font-size:12px">读取失败</div>'; }
    };
    try { loadGames(); } catch (e) { }
    let ssCreds = null;
    let ssCredsTried = false;
    const loadCreds = () => {
      if (ssCredsTried) return;
      ssCredsTried = true;
      fetch('/sunshine-creds?_=' + Date.now(), { cache: 'no-store' })
        .then((r) => r.json())
        .then((j) => { if (j && j.ok) { ssCreds = j; lastStatus && render(lastStatus, lastPairings || []); } })
        .catch(() => { });
    };
    let lastPairings = [];
      let lastPairCount = 0;   // 2026-11-08：已配对记录数（≥2 时提示清空重配）
    const setMsg = (t, c) => { if (msgEl) { msgEl.textContent = t; msgEl.style.color = c || '#868c96'; } };
    const stop = () => { if (timer) { clearInterval(timer); timer = 0; } };
    const step = (n, text) => '<div style="display:flex;gap:8px;margin:4px 0;font-size:12.5px;color:#aeb3bb;line-height:1.75">'
      + '<b style="color:#8fb6ff;min-width:14px">' + n + '</b><span>' + text + '</span></div>';
    const pairsHtml = (pairings) => {
      if (!pairings || !pairings.length) {
        return '<div style="margin-top:9px;color:#6b7078;font-size:12px">在 Moonlight 里点这台电脑后，这里会自动出现配对请求。</div>';
      }
      return '<div style="margin-top:10px;color:#7d838d;font-size:11.5px;font-weight:700;letter-spacing:.06em">等待配对的设备</div>'
        + pairings.map((p) => '<div style="display:flex;gap:8px;align-items:center;padding:5px 0;border-bottom:1px solid #202228;font-size:12.5px">'
          + '<span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#c9ccd1">'
          + escHtml(p.name || 'Moonlight 设备')
          + (p.address ? ' <span style="color:#6b7078">' + escHtml(p.address) + '</span>' : '') + '</span>'
          + '<button class="ssPick" data-id="' + escHtml(p.id) + '" style="background:' + (selectedId === p.id ? 'rgba(47,111,235,.25)' : '#2a2d36') + ';'
          + 'color:#e8eaee;border:1px solid #3a3e4a;border-radius:8px;padding:4px 10px;font-size:11.5px;cursor:pointer">'
          + (selectedId === p.id ? '已选' : '选这个') + '</button></div>').join('');
    };
    const bindComponent = () => {
      const btn = bodyEl.querySelector('#ssComp');
      const msg = bodyEl.querySelector('#ssCompMsg');
      if (!btn) return;
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        if (msg) msg.textContent = '开始下载…';
        let j = null;
        try { j = await fetch('/sunshine-component', { method: 'POST' }).then((r) => r.json()); } catch (e) { j = null; }
        if (!j || !j.ok) { btn.disabled = false; if (msg) msg.textContent = (j && (j.message || j.error)) || '下载启动失败'; return; }
        const timer = setInterval(async () => {
          if (!document.body.contains(box)) { clearInterval(timer); return; }
          lastSig = '';
          await poll();
          const st = bodyEl.querySelector('#ssComp');
          if (!st || !st.disabled) clearInterval(timer);
        }, 1500);
      });
    };    const bindPairs = (pairings) => {
      bodyEl.querySelectorAll('.ssPick').forEach((b) => b.addEventListener('click', () => {
        selectedId = b.getAttribute('data-id') || '';
        const area = bodyEl.querySelector('#ssPairs');
        if (area) { area.innerHTML = pairsHtml(pairings); bindPairs(pairings); }
      }));
      const pin = bodyEl.querySelector('#ssPin');
      const pair = bodyEl.querySelector('#ssPair');
      if (pair) pair.addEventListener('click', async () => {
        const code = String((pin && pin.value) || '').trim();
        if (!/^\d{4}$/.test(code)) { setMsg('PIN 是 Moonlight 上显示的 4 位数字', '#ffb454'); return; }
        if (!selectedId) { setMsg('先在 Moonlight 里点一次这台电脑，等下面出现设备再配对', '#ffb454'); return; }
        pair.disabled = true;
        setMsg('配对中…（Moonlight 那边会转圈）', '#868c96');
        let j = null;
        try {
          j = await fetch('/sunshine-pin', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ pairing_id: selectedId, pin: code, name: '手机' })
          }).then((r) => r.json());
        } catch (e) { j = null; }
        pair.disabled = false;
        setMsg((j && (j.message || j.error)) || '配对失败', (j && j.ok) ? '#8CE58C' : '#ff6b6b');
        if (j && j.needFix) { try { const fb = bodyEl.querySelector('#ssFix'); if (fb) { fb.style.color = '#8fb6ff'; fb.style.borderColor = '#2f6feb'; } } catch (e) { } }
        if (j && j.ok) { selectedId = ''; setTimeout(poll, 1200); }
        else { setTimeout(poll, 1500); }
      });
      const fixBtn = bodyEl.querySelector('#ssFix');
      if (fixBtn) fixBtn.addEventListener('click', async () => {
        const fm = bodyEl.querySelector('#ssFixMsg');
        const say2 = (t, c) => { if (fm) { fm.textContent = t; fm.style.color = c || '#6b7078'; } };
        fixBtn.disabled = true;
        say2('正在修复：系统会弹一次管理员授权，请点「是」…', '#868c96');
        let j = null;
        try { j = await fetch('/sunshine-fix', { method: 'POST' }).then((r) => r.json()); } catch (e) { j = null; }
        if (!j || !j.ok) { fixBtn.disabled = false; say2((j && (j.message || j.error)) || '启动修复失败', '#ff6b6b'); return; }
        say2(j.message || '正在修复…', '#868c96');
        // 轮询 /sunshine-status 的 fix 字段（最多 60 秒）
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => setTimeout(r, 1500));
          let st = null;
          try { st = await fetch('/sunshine-status?_=' + Date.now(), { cache: 'no-store' }).then((r) => r.json()); } catch (e) { st = null; }
          const fx = st && st.fix;
          if (!fx) continue;
          if (fx.phase === 'done') { fixBtn.disabled = false; say2('凭据已修好：回 Moonlight 重新点一次这台电脑，拿新的 4 位 PIN 再配对。', '#8CE58C'); lastSig = ''; setTimeout(poll, 800); return; }
          if (fx.phase === 'error') { fixBtn.disabled = false; say2('修复失败：' + (fx.error || '未知原因') + '（可以再点一次，或重装高性能组件）', '#ff6b6b'); return; }
        }
        fixBtn.disabled = false;
        say2('修复超时：可能没点管理员授权。再点一次「修复凭据」试试。', '#ffb454');
      });
      const unpair = bodyEl.querySelector('#ssUnpair');
      if (unpair) unpair.addEventListener('click', async () => {
        if (!confirm('清空这台电脑上所有 Moonlight 配对？之后要在 Moonlight 里重新添加电脑并输入 PIN。')) return;
        unpair.disabled = true;
        setMsg('正在清空配对…', '#868c96');
        let j = null;
        try { j = await fetch('/sunshine-unpair', { method: 'POST' }).then((r) => r.json()); } catch (e) { j = null; }
        unpair.disabled = false;
        setMsg((j && (j.message || j.error)) || '清空配对失败', (j && j.ok) ? '#8CE58C' : '#ff6b6b');
        if (j && j.ok) { selectedId = ''; lastSig = ''; setTimeout(poll, 800); }
      });
    };
    const render = (s, pairings) => {
      lastStatus = s;
      lastPairings = pairings || [];
      // 2026-11-10 修：这里原来写的是 (p && Number(p.pairCount)) || 0，
      // 但 p 只在 poll() 内部定义（那条语句还用了 p），render 里根本看不到它
      // → 每次渲染都抛 "p is not defined"，整个「串流玩游戏」面板永远停在"正在检测…"。
      // 已配对数量本来就该从传进来的 pairings 数出来。
      lastPairCount = Array.isArray(pairings) ? pairings.length : 0;   // 已配对数量（>1 要提醒清空重配）
      if (s && s.installed && s.webUp) loadCreds();
      const sig = JSON.stringify([s.installed, s.webUp, s.credentialsSet, s.licensed, (pairings || []).map((p) => p.id), ssCreds ? 1 : 0]);
      if (sig === lastSig) return;
      lastSig = sig;
      const prevPin = (bodyEl.querySelector('#ssPin') || {}).value || '';
      let h = '';
      if (!s.installed) {
        const comp = s.component || {};
        const job = comp.job || {};
        const busy = job.phase === 'downloading' || job.phase === 'installing';
        const mb = (n) => ((Number(n) || 0) / 1048576).toFixed(1);
        const pct = job.total ? Math.min(100, Math.round((job.received || 0) / job.total * 100)) : 0;
        const phaseText = job.phase === 'downloading'
          ? ('下载中 ' + pct + '%（' + mb(job.received) + ' / ' + mb(job.total) + ' MB）')
          : job.phase === 'installing' ? '正在安装（电脑上会弹管理员授权，请点「是」）'
          : job.phase === 'error' ? ('失败：' + (job.error || '未知错误'))
          : '';
        h = setPill(false, '', '未启用') + '<div style="margin-top:8px">这台电脑还没装串流组件（Moonlight 用的 Sunshine）。</div>';
        const localMsi = !!(comp.localMsi || s.localMsi);
        if (comp.configured || localMsi) {
          h += '<div style="margin-top:10px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
            + '<button id="ssComp" ' + (busy ? 'disabled' : '') + ' style="background:#2f6feb;color:#fff;border:0;border-radius:9px;'
            + 'padding:9px 15px;font-size:13px;cursor:pointer' + (busy ? ';opacity:.6' : '') + '">'
            + (busy ? '处理中…' : (localMsi ? '安装高性能组件（用安装包自带的，约 1–2 分钟）' : '下载并安装组件（约 32MB）')) + '</button>'
            + '<span id="ssCompMsg" style="font-size:12px;color:#868c96">' + escHtml(phaseText) + '</span></div>'
            + '<div style="color:#6b7078;font-size:11px;margin-top:6px">Sunshine 是 GPL-3.0 独立程序（来源 LizardByte/Sunshine），'
            + '安装后只绑 tailnet；手机还需另装 Moonlight。安装时电脑会弹一次管理员授权，请点「是」；'
            + (localMsi ? '组件随安装包自带，不需要联网。' : '需要联网下载。') + '</div>';
        } else {
          h += '<div style="margin-top:8px;color:#868c96;font-size:12px">当前安装包没带高性能组件（也没有下载地址）。'
            + '重新下载完整安装包后，这里会出现安装按钮；不装也不影响网页模式。</div>';
        }
      } else if (!s.webUp || !s.credentialsSet) {
        const jobInit = s.init || {};
        const initBusy = jobInit.phase === 'running';
        h = setPill(false, '', s.credentialsSet ? '已安装未运行' : '待初始化')
          + '<div style="margin-top:8px">' + (s.credentialsSet
            ? 'Sunshine 已装但服务没运行：点下面初始化（会弹管理员授权），或重启电脑。'
            : 'Sunshine 已装，但还没生成配对凭据：点下面初始化（会弹管理员授权）。') + '</div>'
          + '<div style="margin-top:10px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
          + '<button id="ssInit" ' + (initBusy ? 'disabled' : '') + ' style="background:#2f6feb;color:#fff;border:0;border-radius:9px;padding:9px 15px;font-size:13px;cursor:pointer' + (initBusy ? ';opacity:.6' : '') + '">' + (initBusy ? '初始化中…' : '一键初始化高性能模式') + '</button>'
          + '<span id="ssInitMsg" style="font-size:12px;color:#868c96">' + escHtml(initBusy ? '等电脑上点「是」（管理员授权）…' : (jobInit.phase === 'error' ? jobInit.error : '')) + '</span>'
          + '</div>';
      } else if (false) {   // 2026-11-07：产品已全部免费，高性能模式不再需要许可证
        h = setPill(false, '', '未授权') + '<div style="margin-top:8px"></div>';
      } else {
        const host = location.hostname || '本机';
        if (!selectedId || !(pairings || []).some((p) => p.id === selectedId)) {
          selectedId = (pairings && pairings.length) ? pairings[0].id : '';
        }
        h = setPill(true, '已就绪', '')
          + '<div style="display:flex;gap:8px;margin:10px 0 4px;flex-wrap:wrap">'
          + '<a id="ssOpen" href="' + moonDeepLink() + '" style="background:#2f6feb;color:#fff;border-radius:9px;padding:9px 15px;font-size:13px;text-decoration:none">🎮 用 Moonlight 打开</a>'
          + '<a href="https://github.com/moonlight-stream/moonlight-android/releases" target="_blank" rel="noopener noreferrer" style="color:#8fb6ff;font-size:12.5px;align-self:center">Moonlight 下载</a>'
          + '</div>'
          + step(1, '手机装 <b>Moonlight</b>（安卓点上面的「Moonlight 下载」；iPhone 在 App Store 搜 Moonlight）')
          + step(2, '按下面「怎么连」填地址；Moonlight 点这台电脑后，它会显示 4 位数字')
          + step(3, '把这 4 位数字填到下面的输入框，点「完成配对」')
          + (lastPairCount >= 2 ? ('<div style="margin-top:8px;padding:8px 10px;border-radius:8px;background:rgba(255,180,84,.12);border:1px solid rgba(255,180,84,.35);color:#ffb454;font-size:12px;line-height:1.7">'
              + '检测到这台电脑已经有 <b>' + lastPairCount + '</b> 条配对记录。重复配对会让 Moonlight 报 <b>401 / Certificate verification failed</b>。'
              + '<br>建议：先点下面「清空配对」，然后在 Moonlight 里删除这台电脑、重新添加，再输一次 PIN。'
              + '</div>') : '')
          + '<div id="ssPairs">' + pairsHtml(pairings) + '</div>'
          + '<div style="display:flex;gap:8px;margin-top:9px;flex-wrap:wrap;align-items:center">'
          + '<input id="ssPin" inputmode="numeric" maxlength="4" placeholder="4 位 PIN" style="width:110px;background:#0f1014;color:#e8eaee;'
          + 'border:1px solid #262932;border-radius:9px;padding:8px 11px;font:14px ui-monospace,Consolas,monospace">'
          + '<button id="ssPair" style="background:#2f6feb;color:#fff;border:0;border-radius:9px;padding:8px 15px;font-size:12.5px;cursor:pointer">完成配对</button></div>'
          + '<details style="margin-top:12px;padding-top:10px;border-top:1px solid #24262d">'
          + '<summary style="cursor:pointer;color:#8fb6ff;font-size:12.5px">高级：加新游戏 / 调画质 / 管理配对</summary>'
          + '<div style="margin-top:8px;color:#aeb3bb;font-size:12px;line-height:1.85">'
          + '想串流别的游戏、或调画质码率，才需要打开管理页：<a id="ssAdmin" target="_blank" rel="noopener" style="color:#8fb6ff">打开管理页</a>'
          + '<span id="ssAdminMsg" style="font-size:11.5px;color:#6b7078;margin-left:6px"></span>'
          + '<div style="margin-top:6px;color:#c9ccd1">登录用：账号 <code style="color:#8fb6ff">' + (ssCreds ? escHtml(ssCreds.username) : '读取中…') + '</code>'
          + (ssCreds ? ' <button id="ssCopyUser" style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;border-radius:6px;padding:2px 7px;font-size:11px;cursor:pointer">复制账号</button>' : '')
          + '<br>密码 <code id="ssPwText" style="color:#8fb6ff">' + (ssCreds ? '••••••••' : '读取中…') + '</code>'
          + (ssCreds ? ' <button id="ssPwShow" style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;border-radius:6px;padding:2px 7px;font-size:11px;cursor:pointer">显示</button><button id="ssCopyPw" style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;border-radius:6px;padding:2px 7px;font-size:11px;cursor:pointer">复制密码</button>' : '')
          + '<div style="color:#6b7078;font-size:11px;margin-top:5px;line-height:1.7">管理页是电脑本机的 https 页面，第一次打开浏览器会提示证书不安全——选「继续」再登录。只在你自己家里/私人网络里用，别在公共 Wi-Fi 下打开。</div>'
          + '</div></details>'
          + '<div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap;align-items:center">'
          + '<button id="ssUnpair" style="background:#2a2d36;color:#ffb454;border:1px solid #3a3e4a;'
          + 'border-radius:8px;padding:5px 11px;font-size:11.5px;cursor:pointer">配对一直不成功？清空旧配对再试</button>'
          + '<button id="ssFix" style="background:#2a2d36;color:#8fb6ff;border:1px solid #3a3e4a;'
          + 'border-radius:8px;padding:5px 11px;font-size:11.5px;cursor:pointer">修复凭据（报 401 时用）</button></div>'
          + '<div id="ssFixMsg" style="font-size:11.5px;color:#6b7078;margin-top:6px"></div>';
      }
      bodyEl.innerHTML = h;
      const pinEl = bodyEl.querySelector('#ssPin');
      if (pinEl && prevPin) pinEl.value = prevPin;
      if (bodyEl.querySelector('#ssPairs')) bindPairs(pairings || []);
      if (bodyEl.querySelector('#ssComp')) bindComponent();
      // 一键初始化（已装 Sunshine 但没凭据/服务没起）：点了以后自动轮询状态
      const initBtn = bodyEl.querySelector('#ssInit');
      if (initBtn) initBtn.addEventListener('click', async () => {
        const msgEl = bodyEl.querySelector('#ssInitMsg');
        initBtn.disabled = true;
        initBtn.textContent = '初始化中…';
        if (msgEl) msgEl.textContent = '等电脑上点「是」（管理员授权）…';
        try { await fetch('/sunshine-init', { method: 'POST' }); } catch (e) { }
        let n = 0;
        const iv = setInterval(() => {
          n++;
          if (n > 48 || !document.body.contains(box)) { clearInterval(iv); return; }
          poll();
        }, 2500);
      });
      // 2026-11-27（用户要求）：去掉「复制电脑地址」——它复制的是"当前页面用的那个 hostname"，
      // 和下面两条地址各自的「复制」按钮重复，而且在局域网模式下会复制出一个连不上的地址。
      const adminLink = bodyEl.querySelector('#ssAdmin');
      if (adminLink) adminLink.addEventListener('click', async (ev) => {
        ev.preventDefault();
        const msgEl = bodyEl.querySelector('#ssAdminMsg');
        try {
          const c = ssCreds || await fetch('/sunshine-creds?_=' + Date.now(), { cache: 'no-store' }).then((r) => r.json());
          if (!c || !c.ok) { if (msgEl) msgEl.textContent = '还没初始化账号（点上面的「一键初始化」）'; return; }
          try { await navigator.clipboard.writeText(c.password); } catch (e) { }
          if (msgEl) msgEl.textContent = '账号 ' + c.username + ' · 密码已复制到剪贴板';
          // 2026-11-08 安全收紧：47990（Sunshine 管理后台）不对局域网放行，只走 Tailscale。
          // 当前页面如果是局域网 IP，就用 tailnet 地址打开后台。
          const onLanNow = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(location.hostname || '');
          const tsIpNow = (() => {
            try {
              const l = (lastStatus && lastStatus.lanIps) || [];
              const x = l.filter((y) => /^100\./.test(String(y.ip || '')))[0];
              return x ? x.ip : ((lastStatus && lastStatus.tailnetIp) || '');
            } catch (e) { return ''; }
          })();
          const adminHost = onLanNow ? tsIpNow : location.hostname;
          if (!adminHost) { if (msgEl) msgEl.textContent = '管理后台只走 Tailscale：请先在手机上连上 Tailscale 再打开'; return; }
          if (onLanNow) { if (msgEl) msgEl.textContent = '管理后台不对局域网开放，已用 Tailscale 地址打开（账号 ' + c.username + ' · 密码已复制）'; }
          window.open('https://' + adminHost + ':47990/', '_blank', 'noopener');
        } catch (e) {
          if (msgEl) msgEl.textContent = '打开失败：' + (e && e.message);
        }
      });
      const copyUser = bodyEl.querySelector('#ssCopyUser');
      if (copyUser) copyUser.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(ssCreds.username); copyUser.textContent = '已复制'; } catch (e) { }
      });
      const pwShow = bodyEl.querySelector('#ssPwShow');
      if (pwShow) pwShow.addEventListener('click', () => {
        const t = bodyEl.querySelector('#ssPwText');
        if (!t || !ssCreds) return;
        const hidden = t.textContent.indexOf('•') >= 0;
        t.textContent = hidden ? ssCreds.password : '••••••••';
        pwShow.textContent = hidden ? '隐藏' : '显示';
      });
      const copyPw = bodyEl.querySelector('#ssCopyPw');
      if (copyPw) copyPw.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(ssCreds.password); copyPw.textContent = '已复制'; } catch (e) { }
      });
    };
    const poll = async () => {
      let s = null;
      try { s = await fetch('/sunshine-status?_=' + Date.now(), { cache: 'no-store' }).then((r) => r.json()); } catch (e) { s = null; }
      if (!s) { setMsg('检测失败：读不到状态', '#ff6b6b'); return; }
      if (s.installed && s.webUp && s.credentialsSet && s.licensed) {
        let p = null;
        try { p = await fetch('/sunshine-pairings?_=' + Date.now(), { cache: 'no-store' }).then((r) => r.json()); } catch (e) { p = null; }
        if (p && p.ok) {
          render(s, p.pairings || []);
          if (!timer) timer = setInterval(() => { if (!document.body.contains(box)) { stop(); return; } poll(); }, 3000);
          return;
        }
        render(s, []);
        if (!timer) timer = setInterval(() => { if (!document.body.contains(box)) { stop(); return; } poll(); }, 3000);
        return;
      }
      stop();
      render(s, []);
    };
    if (btn) btn.addEventListener('click', () => { setMsg(''); lastSig = ''; poll(); });
    poll();
  }

  function clipboardBind(box) {
    const ta = box.querySelector('#cbText');
    const msg = box.querySelector('#cbMsg');
    const readBtn = box.querySelector('#cbRead');
    const sendBtn = box.querySelector('#cbSend');
    if (!ta) return;
    const setMsg = (t, c) => { if (msg) { msg.textContent = t; msg.style.color = c || '#868c96'; } };
    /* 2026-11-27（用户要求「剪贴板同步只在 App 里做，按钮放在这个剪贴板栏里」）：
       自动同步开关。只有壳提供了 setClipboard 能力时才显示 —— 浏览器里没有桥，
       老版 APK 也没有这个方法，所以这两种情况这一行都不出现（不会出现"按了没反应"）。 */
    try {
      const syncRow = box.querySelector('#cbSyncRow');
      const syncCb = box.querySelector('#cbSync');
      const syncMsg = box.querySelector('#cbSyncMsg');
      const api = window.__paClipSync;
      if (syncRow && syncCb && api && api.supported()) {
        syncRow.style.display = 'flex';
        syncCb.checked = !!api.on();
        const paintSync = () => {
          if (!syncMsg) return;
          syncMsg.textContent = syncCb.checked
            ? '已打开：开着 App 时每 4 秒对一次；关掉 App / 切后台就停，不会在后台读剪贴板。'
            : '关着：只有上面的手动「读取 / 发送」会碰剪贴板。';
        };
        paintSync();
        syncCb.addEventListener('change', () => {
          try { api.set(!!syncCb.checked); } catch (e0) { }
          paintSync();
        });
      }
    } catch (eSync) { }
    if (readBtn) readBtn.addEventListener('click', async () => {
      readBtn.disabled = true; setMsg('读取中…', '#868c96');
      let j = null;
      try { j = await fetch('/clipboard?_=' + Date.now(), { cache: 'no-store' }).then((r) => r.json()); } catch (e) { j = null; }
      readBtn.disabled = false;
      if (!j || !j.ok) { setMsg((j && j.message) || '读取失败', '#ff6b6b'); return; }
      ta.value = j.text || '';
      setMsg('已读取 ' + (j.length || 0) + ' 字', '#8CE58C');
    });
    if (sendBtn) sendBtn.addEventListener('click', async () => {
      const text = String(ta.value || '');
      if (!text) { setMsg('先输入要发送的文字', '#ffb454'); return; }
      sendBtn.disabled = true; setMsg('发送中…', '#868c96');
      let j = null;
      try {
        j = await fetch('/clipboard', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: text })
        }).then((r) => r.json());
      } catch (e) { j = null; }
      sendBtn.disabled = false;
      if (!j || !j.ok) { setMsg((j && j.message) || '发送失败', '#ff6b6b'); return; }
      setMsg('已发送到电脑（' + (j.length || text.length) + ' 字），电脑上 Ctrl+V 即可', '#8CE58C');
    });
  }
  function setPill(ok, textOk, textBad) {
    const c = ok ? '#8CE68C' : '#ffb454';
    const bg = ok ? 'rgba(140,230,140,.13)' : 'rgba(255,180,84,.13)';
    return '<span style="display:inline-flex;align-items:center;gap:6px;background:' + bg + ';color:' + c
      + ';border-radius:999px;padding:3px 10px;font-size:12px;font-weight:600">'
      + '<span style="width:6px;height:6px;border-radius:50%;background:' + c + '"></span>'
      + escHtml(ok ? textOk : textBad) + '</span>';
  }

  // ---- 设置面板「个性化」分区（许可证功能：主题/光标/自定义导入）------------------
  function p13nInner(lic) {
    const P = window.__paP13n;
    if (!P) return '<div style="color:#868c96;font-size:12.5px">外观模块没加载</div>';
    const licensed = true;   // 2026-11-06 免费化：个性化对所有人生效
    const lock = licensed ? '' : ' <span style="font-size:11px">🔒</span>';
    let h = '';
    if (!licensed) {
      h += '<div style="color:#868c96;font-size:12.5px;margin-bottom:10px;line-height:1.6">'
        + '外观只影响你自己看到的样式，随时可以改。'
        + '<a href="#" id="p13nBuy" style="color:#8fb6ff">看看怎么解锁</a></div>';
    }
    const curT = licensed ? P.loadTheme() : 'dark';
    h += '<div style="color:#868c96;font-size:12px;margin:2px 0 6px">颜色主题' + lock + '</div>'
      + '<div style="display:flex;gap:8px;flex-wrap:wrap" id="p13nThemes">';
    for (const t of P.THEMES) {
      const on = curT === t.key;
      const locked = !licensed && !t.free;
      h += '<button class="p13nT" data-k="' + t.key + '" style="flex:1;min-width:62px;'
        + 'background:' + (on ? 'rgba(47,111,235,.22)' : '#242730') + ';color:' + (on ? '#8fb6ff' : '#c9ccd1') + ';'
        + 'border:1px solid ' + (on ? '#3f6fd0' : '#343842') + ';border-radius:9px;padding:8px 4px;font-size:12.5px;cursor:pointer">'
        + (locked ? '🔒' : '') + escHtml(t.name) + '</button>';
    }
    h += '</div>';
    // 2026-10-31：自定义配色取色器（主题）。以前只能手写 JSON，现在点色块直接改。
    const cust0 = licensed ? P.loadCustom() : null;
    h += '<div style="color:#868c96;font-size:12px;margin:10px 0 6px">自定义配色（主题）' + lock + '</div>'
      + '<div id="p13nThemePick" style="display:flex;gap:10px;flex-wrap:wrap">';
    for (const f of P.THEME_FIELDS) {
      h += '<label style="display:flex;flex-direction:column;align-items:center;gap:3px;font-size:11.5px;color:#aeb3bb">'
        + escHtml(f.name)
        + '<input type="color" class="p13nTC" data-f="' + f.k + '" value="' + P.toColorInput(cust0 && cust0[f.k], f.def) + '"'
        + ' style="width:44px;height:30px;border:1px solid #3a3e4a;border-radius:8px;background:#1b1d23;padding:1px"' + (licensed ? '' : ' disabled') + '></label>';
    }
    h += '</div>';
    // 实验版 E1（2026-11-07 按用户规则）：光标显示方式**二选一，不能同时存在**。
    // 默认是跟随手指的黄点；想看到电脑上的真实光标形状，选「电脑真实光标」（不再自动切换）。
    if (window.__paExp && window.__paExp.want && window.__paExp.want.cursor) {
      const em = (function () { try { return localStorage.getItem('pa.exp.mode') === 'real' ? 'real' : 'dot'; } catch (e) { return 'dot'; } })();
      const mk = function (m, t1, t2) {
        const on = (em === m);
        return '<button class="expMode" data-m="' + m + '" style="flex:1;'
          + 'background:' + (on ? 'rgba(47,111,235,.22)' : '#242730') + ';color:' + (on ? '#8fb6ff' : '#c9ccd1') + ';'
          + 'border:1px solid ' + (on ? '#3f6fd0' : '#343842') + ';border-radius:9px;padding:9px 6px;'
          + 'font-size:12.5px;cursor:pointer;line-height:1.4">'
          + t1 + '<br><span style="font-size:11px;opacity:.72">' + t2 + '</span></button>';
      };
      h += '<div style="color:#868c96;font-size:12px;margin:12px 0 6px">光标显示</div>'
        + '<div style="display:flex;gap:8px" id="expModeRow">'
        + mk('dot', '跟随手指', '默认 · 黄点')
        + mk('real', '电脑真实光标', '显示电脑上的光标')
        + '</div>'
        + '<div style="color:#6b7079;font-size:11px;margin-top:6px">选「电脑真实光标」时，下面的形状/大小/颜色只对黄点生效</div>'
        + '<div id="expAutoRow" style="margin-top:9px;display:flex;gap:8px;align-items:center;font-size:12px;color:#aeb3bb">'
        + '<span id="expAutoBox" style="display:inline-flex;width:16px;height:16px;border-radius:4px;border:1px solid #3a3e4a;align-items:center;justify-content:center;font-size:12px;color:#8CE58C;cursor:pointer;background:' + ((function(){ try { return localStorage.getItem('pa.exp.mouseAuto') !== '0'; } catch(e){ return true; } })() ? 'rgba(140,229,140,.14)' : 'transparent') + '">' + ((function(){ try { return localStorage.getItem('pa.exp.mouseAuto') !== '0'; } catch(e){ return true; } })() ? '✓' : '') + '</span>'
        + '<span>接鼠标时自动切换到「电脑真实光标」</span></div>';
    }
    // 实验版 E2：高清放大增强（放大停手后把该区域的原生像素贴回来）。
    // 用户要求做成设置里的开关，而不是靠 URL 参数。
    if (window.__paExp && window.__paExp.want && (window.__paExp.want.ocr || window.__paExp.want.hires)) {
      // 必须和 expHiresOn() 用同一套判断（没设置过算开），否则 UI 高亮和实际状态打架
      const hi = (typeof expHiresOn === 'function') ? expHiresOn() : true;
      const hb = function (on, val, t1, t2) {
        return '<button class="expHires" data-v="' + val + '" style="flex:1;'
          + 'background:' + (on ? 'rgba(47,111,235,.22)' : '#242730') + ';color:' + (on ? '#8fb6ff' : '#c9ccd1') + ';'
          + 'border:1px solid ' + (on ? '#3f6fd0' : '#343842') + ';border-radius:9px;padding:9px 6px;'
          + 'font-size:12.5px;cursor:pointer;line-height:1.4">'
          + t1 + '<br><span style="font-size:11px;opacity:.72">' + t2 + '</span></button>';
      };
      h += '<div style="color:#868c96;font-size:12px;margin:12px 0 6px">高清放大增强</div>'
        + '<div style="display:flex;gap:8px" id="expHiresRow">'
        + hb(!hi, '0', '关闭', '正常视频画质')
        + hb(hi, '1', '开启', '放大后取原生像素')
        + '</div>'
        + '<div style="color:#6b7079;font-size:11px;margin-top:6px">开启后：画面放大到 1.25 倍以上并停手，会从电脑取这一块的原生像素贴回来（更清晰，但贴上去的是静态快照）。也可以直接点右上角那块状态牌强制取一次。</div>';
    }
    const curC = licensed ? (P.loadCursor() || P.DOT_DEFAULT) : P.DOT_DEFAULT;
    const curSize = Math.max(6, Math.min(24, Math.round(Number(curC.size) || P.DOT_DEFAULT.size)));
    const curColor = P.isHex(curC.color) ? String(curC.color) : P.DOT_DEFAULT.color;
    const curShape = P.CURSOR_SHAPES[curC.shape] ? curC.shape : 'dot';
    const hasImg = !!P.loadCursorImg();
    // 光标形状：六种；五种内置形状均可调颜色（2026-10-30 规则澄清），
    // 只有自定义（导入图片）只能调大小、不可调颜色；自定义 = 导入图片
    h += '<div style="color:#868c96;font-size:12px;margin:12px 0 6px">光标形状' + lock + '</div>'
      + '<div style="display:flex;gap:8px;flex-wrap:wrap" id="p13nShapes">';
    for (const k of P.CURSOR_SHAPE_KEYS) {
      const sp = P.CURSOR_SHAPES[k];
      const on = curShape === k;
      h += '<button class="p13nS" data-s="' + k + '" style="flex:1;min-width:56px;'
        + 'background:' + (on ? 'rgba(47,111,235,.22)' : '#242730') + ';color:' + (on ? '#8fb6ff' : '#c9ccd1') + ';'
        + 'border:1px solid ' + (on ? '#3f6fd0' : '#343842') + ';border-radius:9px;padding:7px 4px;font-size:12px;cursor:pointer;line-height:1.4">'
        + '<span style="font-size:15px">' + sp.icon + '</span><br>' + escHtml(sp.name) + '</button>';
    }
    h += '</div>'
      + '<div id="p13nImgRow" style="gap:8px;align-items:center;margin-top:8px;flex-wrap:wrap;display:' + (curShape === 'custom' ? 'flex' : 'none') + '">'
      + '<button id="p13nImgPick" style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;border-radius:9px;padding:7px 12px;font-size:12.5px;cursor:pointer"' + (licensed ? '' : ' disabled') + '>选择图片…</button>'
      + '<span id="p13nImgState" style="font-size:11.5px;color:#868c96;flex:1;min-width:140px">'
      + (hasImg ? '已导入自定义图片' : '未导入。支持 PNG/JPG/WebP/GIF，小于 300KB、不超过 512×512，透明底效果最好') + '</span>'
      + (hasImg ? '<button id="p13nImgDel" style="background:#2a2d36;color:#ff9d9d;border:1px solid #3a3e4a;border-radius:9px;padding:7px 12px;font-size:12.5px;cursor:pointer">移除</button>' : '')
      + '<input type="file" id="p13nImgFile" accept="image/png,image/jpeg,image/webp,image/gif" style="display:none">'
      + '</div>';
    h += '<div style="color:#868c96;font-size:12px;margin:12px 0 6px">光标大小' + lock + '</div>'
      + '<div style="display:flex;gap:10px;align-items:center">'
      + '<input type="range" id="p13nSize" min="6" max="24" step="1" value="' + curSize + '" style="flex:1"' + (licensed ? '' : ' disabled') + '>'
      + '<span id="p13nSizeV" style="color:#aeb3bb;font-size:12px;min-width:34px;text-align:right">' + curSize + 'px</span>'
      + '<span id="p13nPreview" style="display:inline-block;flex:0 0 auto;box-sizing:border-box;width:' + curSize + 'px;height:' + curSize + 'px;background:' + escHtml(curColor) + ';border-radius:50%;box-shadow:0 0 6px rgba(0,0,0,.8)"></span>'
      + '</div>'
      + '<div style="color:#868c96;font-size:12px;margin:12px 0 6px">光标颜色' + lock
      + ' <span id="p13nColorHint" style="color:#ffb454;font-size:11px' + (curShape === 'custom' ? '' : ';display:none') + '">（自定义图片光标只能调大小，不能改颜色）</span></div>'
      + '<div style="display:flex;gap:8px;flex-wrap:wrap" id="p13nColors">';
    for (const c of P.DOT_COLORS) {
      const on = curColor.toLowerCase() === c.toLowerCase();
      const cOff = !licensed || curShape === 'custom';
      h += '<button class="p13nC" data-c="' + c + '" style="width:30px;height:30px;border-radius:50%;background:' + c + ';'
        + 'border:2px solid ' + (on ? '#8fb6ff' : 'rgba(255,255,255,.18)') + ';cursor:pointer;padding:0;'
        + 'opacity:' + (cOff ? '.4' : '1') + '"' + (cOff ? ' disabled' : '') + '></button>';
    }
    h += '</div>'
      + '<label style="display:inline-flex;align-items:center;gap:8px;font-size:11.5px;color:#aeb3bb;margin-top:8px">自定义颜色'
      + '<input type="color" id="p13nColorPick" value="' + P.toColorInput(curColor, '#ffd166') + '"'
      + ' style="width:44px;height:30px;border:1px solid #3a3e4a;border-radius:8px;background:#1b1d23;padding:1px"' + (licensed && curShape !== 'custom' ? '' : ' disabled') + '></label>';
    const cust = licensed ? P.loadCustom() : null;
    h += '<div style="color:#868c96;font-size:12px;margin:14px 0 6px">导入自定义主题' + lock + '</div>'
      + '<textarea id="p13nImport" rows="3" spellcheck="false" '
      + 'placeholder=\'JSON，字段都是颜色，例如 {"name":"我的主题","bodyBg":"#101018","headerBg":"#1a1a24","btnBg":"#26262e","btnColor":"#e8e8f0","accent":"#ff9d5c"}\''
      + ' style="width:100%;box-sizing:border-box;background:#0f1014;color:#e8eaee;border:1px solid #262932;border-radius:9px;padding:9px;font:12px/1.5 ui-monospace,Consolas,monospace;resize:vertical"' + (licensed ? '' : ' disabled') + '>'
      + escHtml(cust ? JSON.stringify(cust) : '') + '</textarea>'
      + '<div style="display:flex;gap:10px;align-items:center;margin-top:8px">'
      + '<button id="p13nImportBtn" style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;border-radius:9px;padding:8px 14px;font-size:13px;cursor:pointer"' + (licensed ? '' : ' disabled') + '>导入并应用</button>'
      + '<span id="p13nMsg" style="font-size:12.5px;color:#868c96;flex:1"></span></div>';
    return h;
  }

  function p13nBind(box, lic) {
    const P = window.__paP13n;
    if (!P) return;
    const licensed = true;   // 2026-11-06 免费化：个性化对所有人生效
    const msg = box.querySelector('#p13nMsg');
    const setMsg = (t, c) => { if (msg) { msg.textContent = t; msg.style.color = c || '#868c96'; } };
    const buy = box.querySelector('#p13nBuy');
    if (buy) buy.addEventListener('click', (e) => { e.preventDefault(); if (window.__paOpenSupport) window.__paOpenSupport(lic); });
    const preview = box.querySelector('#p13nPreview');
    const sizeV = box.querySelector('#p13nSizeV');
    const markTheme = (k) => {
      box.querySelectorAll('.p13nT').forEach((x) => {
        const on = x.getAttribute('data-k') === k;
        x.style.background = on ? 'rgba(47,111,235,.22)' : '#242730';
        x.style.color = on ? '#8fb6ff' : '#c9ccd1';
        x.style.borderColor = on ? '#3f6fd0' : '#343842';
      });
    };
    if (!licensed) {
      // 未授权：点锁定项只提示购买，不改任何偏好
      box.querySelectorAll('.p13nT').forEach((b) => b.addEventListener('click', () => {
        const t = P.themeByKey(b.getAttribute('data-k'));
        if (t && t.free) return;
        setMsg('', '#868c96');
      }));
      box.querySelectorAll('.p13nS').forEach((b) => b.addEventListener('click', () => {
        if (b.getAttribute('data-s') === 'dot') return;
        setMsg('', '#868c96');
      }));
      return;
    }
    box.querySelectorAll('.p13nT').forEach((b) => b.addEventListener('click', () => {
      const k = b.getAttribute('data-k');
      if (k === 'custom' && !P.loadCustom()) { setMsg('先在上面选个颜色（或用下面 JSON 导入），再选「自定义」', '#ffb454'); return; }
      P.saveTheme(k);
      P.applyTheme(k);
      markTheme(k);
      setMsg('已应用主题：' + P.themeByKey(k).name, '#8CE68C');
    }));
    // ---- 自定义配色（主题取色器，2026-10-31）----
    const themePick = box.querySelector('#p13nThemePick');
    if (themePick) {
      const applyFromPickers = () => {
        const j = { name: '我的主题' };
        themePick.querySelectorAll('.p13nTC').forEach((inp) => {
          const f = inp.getAttribute('data-f');
          if (f && P.isHex(inp.value)) j[f] = inp.value;
        });
        if (Object.keys(j).length <= 1) return;
        P.saveCustom(j);
        P.saveTheme('custom');
        P.applyTheme('custom');
        markTheme('custom');
        setMsg('已应用自定义配色（想换回预设主题点上面）', '#8CE68C');
      };
      themePick.querySelectorAll('.p13nTC').forEach((inp) => inp.addEventListener('input', applyFromPickers));
    }
    // ---- 光标形状（2026-10-29 新增）----
    const imgRow = box.querySelector('#p13nImgRow');
    const imgPick = box.querySelector('#p13nImgPick');
    const imgFile = box.querySelector('#p13nImgFile');
    const imgState = box.querySelector('#p13nImgState');
    const colorHint = box.querySelector('#p13nColorHint');
    const colorPick = box.querySelector('#p13nColorPick');
    const markShape = (k) => {
      box.querySelectorAll('.p13nS').forEach((x) => {
        const on = x.getAttribute('data-s') === k;
        x.style.background = on ? 'rgba(47,111,235,.22)' : '#242730';
        x.style.color = on ? '#8fb6ff' : '#c9ccd1';
        x.style.borderColor = on ? '#3f6fd0' : '#343842';
      });
    };
    // 2026-10-30 规则澄清：五种内置形状都可调颜色；只有自定义（导入图片）
    // 把色板整行禁用并给出提示。判定走 CURSOR_SHAPES[shape].colorable，单一出处。
    const syncColorRow = (shape) => {
      const canColor = !!(P.CURSOR_SHAPES[shape] && P.CURSOR_SHAPES[shape].colorable);
      box.querySelectorAll('.p13nC').forEach((x) => { x.disabled = !canColor; x.style.opacity = canColor ? '1' : '.4'; });
      if (colorPick) colorPick.disabled = !canColor;
      if (colorHint) colorHint.style.display = canColor ? 'none' : '';
    };
    const curCursorCfg = () => P.loadCursor() || { size: P.DOT_DEFAULT.size, color: P.DOT_DEFAULT.color };
    const curShapeOf = (c) => P.CURSOR_SHAPES[c.shape] ? c.shape : 'dot';
    const syncPreview = () => {
      const c = curCursorCfg();
      const shape = curShapeOf(c);
      const color = P.isHex(c.color) ? String(c.color) : P.DOT_DEFAULT.color;
      P.styleShapeEl(preview, shape, color, shape === 'custom' ? P.loadCursorImg() : null);
    };
    const ensureImgDel = () => {
      if (!imgRow || box.querySelector('#p13nImgDel')) return;
      const del = document.createElement('button');
      del.id = 'p13nImgDel';
      del.textContent = '移除';
      del.style.cssText = 'background:#2a2d36;color:#ff9d9d;border:1px solid #3a3e4a;border-radius:9px;padding:7px 12px;font-size:12.5px;cursor:pointer';
      del.addEventListener('click', removeImg);
      imgRow.appendChild(del);
    };
    const setShape = (k) => {
      if (k === 'custom' && !P.loadCursorImg()) {
        if (imgRow) imgRow.style.display = 'flex';
        setMsg('先点「选择图片」导入一张光标图，才能用自定义形状', '#ffb454');
        return;
      }
      const c = curCursorCfg();
      c.shape = k;
      P.saveCursor(c); P.applyCursor(c);
      markShape(k);
      syncColorRow(k);
      syncPreview();
      if (imgRow) imgRow.style.display = (k === 'custom') ? 'flex' : 'none';
      setMsg('光标形状：' + P.CURSOR_SHAPES[k].name, '#8CE68C');
    };
    function removeImg() {
      P.clearCursorImg();
      const c = curCursorCfg();
      c.shape = 'dot';
      P.saveCursor(c); P.applyCursor(c);
      markShape('dot'); syncColorRow('dot'); syncPreview();
      if (imgState) imgState.textContent = '未导入。支持 PNG/JPG/WebP/GIF，小于 300KB、不超过 512×512，透明底效果最好';
      const del = box.querySelector('#p13nImgDel');
      if (del && del.parentNode) del.parentNode.removeChild(del);
      setMsg('已移除自定义图片，回到默认圆点', '#8CE68C');
    }
    box.querySelectorAll('.p13nS').forEach((b) => b.addEventListener('click', () => setShape(b.getAttribute('data-s'))));
    if (imgPick && imgFile) imgPick.addEventListener('click', () => imgFile.click());
    const del0 = box.querySelector('#p13nImgDel');
    if (del0) del0.addEventListener('click', removeImg);
    if (imgFile) imgFile.addEventListener('change', () => {
      const f = imgFile.files && imgFile.files[0];
      imgFile.value = '';   // 允许重选同一张图
      if (!f) return;
      if (!/^image\/(png|jpeg|webp|gif)$/i.test(String(f.type || ''))) { setMsg('只支持 PNG / JPG / WebP / GIF 图片', '#ff6b6b'); return; }
      if (f.size > 300 * 1024) { setMsg('图片太大：要小于 300KB（当前 ' + Math.round(f.size / 1024) + 'KB）', '#ff6b6b'); return; }
      const fr = new FileReader();
      fr.onload = () => {
        const url = String(fr.result || '');
        if (url.slice(0, 5) !== 'data:') { setMsg('读取图片失败', '#ff6b6b'); return; }
        const probe = new Image();
        probe.onload = () => {
          if (probe.naturalWidth > 512 || probe.naturalHeight > 512) {
            setMsg('图片请不超过 512×512（当前 ' + probe.naturalWidth + '×' + probe.naturalHeight + '）', '#ff6b6b');
            return;
          }
          if (!P.saveCursorImg(url)) { setMsg('存储失败：图片太大或存储空间不足', '#ff6b6b'); return; }
          const c = curCursorCfg();
          c.shape = 'custom';
          P.saveCursor(c); P.applyCursor(c);
          markShape('custom'); syncColorRow('custom'); syncPreview();
          if (imgState) imgState.textContent = '已导入自定义图片（' + probe.naturalWidth + '×' + probe.naturalHeight + '）';
          if (imgRow) imgRow.style.display = 'flex';
          ensureImgDel();
          setMsg('已导入并应用自定义光标', '#8CE68C');
        };
        probe.onerror = () => setMsg('图片解码失败，换一张试试', '#ff6b6b');
        probe.src = url;
      };
      fr.onerror = () => setMsg('读取图片失败', '#ff6b6b');
      fr.readAsDataURL(f);
    });
    syncColorRow(curShapeOf(curCursorCfg()));
    syncPreview();

    const sz = box.querySelector('#p13nSize');
    if (sz) sz.addEventListener('input', () => {
      const n = Math.max(6, Math.min(24, Number(sz.value) || 10));
      if (sizeV) sizeV.textContent = n + 'px';
      const c = P.loadCursor() || { size: P.DOT_DEFAULT.size, color: P.DOT_DEFAULT.color };
      c.size = n;
      P.saveCursor(c); P.applyCursor(c);
      if (preview) { preview.style.width = n + 'px'; preview.style.height = n + 'px'; }
    });
    box.querySelectorAll('.p13nC').forEach((b) => b.addEventListener('click', () => {
      const c = b.getAttribute('data-c');
      const cur = P.loadCursor() || { size: P.DOT_DEFAULT.size, color: P.DOT_DEFAULT.color };
      cur.color = c;
      P.saveCursor(cur); P.applyCursor(cur);
      box.querySelectorAll('.p13nC').forEach((x) => { x.style.borderColor = (x.getAttribute('data-c') === c) ? '#8fb6ff' : 'rgba(255,255,255,.18)'; });
      if (colorPick) colorPick.value = P.toColorInput(c, '#ffd166');
      syncPreview();
    }));
    // 光标自定义取色器（2026-10-31）：任意颜色，不再受 6 个预设色限制
    if (colorPick) colorPick.addEventListener('input', () => {
      const v = String(colorPick.value || '').trim();
      if (!P.isHex(v)) return;
      const c = curCursorCfg();
      c.color = v;
      P.saveCursor(c); P.applyCursor(c);
      const hit = P.DOT_COLORS.find((x) => x.toLowerCase() === v.toLowerCase());
      box.querySelectorAll('.p13nC').forEach((x) => {
        x.style.borderColor = (hit && x.getAttribute('data-c') === hit) ? '#8fb6ff' : 'rgba(255,255,255,.18)';
      });
      syncPreview();
      setMsg('光标颜色：' + v, '#8CE68C');
    });
    const ib = box.querySelector('#p13nImportBtn');
    if (ib) ib.addEventListener('click', () => {
      const ta = box.querySelector('#p13nImport');
      let j = null;
      try { j = JSON.parse(String((ta && ta.value) || '').trim()); } catch (e) { j = null; }
      if (!j || typeof j !== 'object' || Array.isArray(j)) { setMsg('不是合法的 JSON', '#ff6b6b'); return; }
      const hexFields = ['bodyBg', 'textColor', 'headerBg', 'btnBg', 'btnColor', 'btnBorder', 'accent', 'inputBg'];
      for (const f of hexFields) {
        if (j[f] != null && j[f] !== '' && !P.isHex(j[f])) { setMsg('字段 ' + f + ' 不是颜色值（示例 #ff9d5c）', '#ff6b6b'); return; }
      }
      if (j.name != null) j.name = String(j.name).slice(0, 24);
      P.saveCustom(j);
      // 同步到取色器，方便继续微调
      if (themePick) themePick.querySelectorAll('.p13nTC').forEach((inp) => {
        const f = inp.getAttribute('data-f');
        if (f && P.isHex(j[f])) inp.value = P.toColorInput(j[f], inp.value);
      });
      P.saveTheme('custom');
      P.applyTheme('custom');
      markTheme('custom');
      setMsg('已导入并应用' + (j.name ? '：' + j.name : ''), '#8CE68C');
    });
  }

  // 免费模式：在设置面板「许可证」区粘贴激活（原整屏遮罩已随半免费取消）
  function bindLicencePaste(box) {
    const la = box.querySelector('#setLicApply');
    if (!la) return;
    la.addEventListener('click', async () => {
      const ta = box.querySelector('#setLicPaste');
      const m = box.querySelector('#setLicMsg');
      const setM = (t, c) => { if (m) { m.textContent = t; m.style.color = c; } };
      const text = (((ta && ta.value) || '') + '').trim();
      if (!text) { setM('请先粘贴许可证内容', '#ffb454'); return; }
      la.disabled = true; la.style.opacity = '.6'; la.textContent = '验证中…';
      let res;
      try {
        const r = await fetch('/licence', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: text }) });
        res = await r.json();
      } catch (e) { res = { ok: false, message: '提交失败：' + e.message }; }
      if (!res || !res.ok) {
        setM((res && res.message) || '验证没通过', '#ff6b6b');
        la.disabled = false; la.style.opacity = '1'; la.textContent = '验证并安装';
        return;
      }
      la.textContent = '已接受，正在生效…';
      setM('许可证已接受，正在生效…', '#4ade80');
      const started = Date.now();
      const tick = async () => {
        try {
          const j = await fetch('/licence?_=' + Date.now(), { cache: 'no-store' }).then((x) => x.json());
          // 必须看 licensed（真的装了许可证），不能看 usable（免费版 usable 也是 true），
          // 用它判断会在守护进程还没重新校验许可证时就"假成功"刷新页面（用户会看到还是免费版）。
          const accepted = j && ((typeof j.licensed === 'boolean') ? j.licensed : !!j.usable);
          if (accepted) { setM('好了！正在刷新页面…', '#4ade80'); setTimeout(() => location.reload(), 800); return; }
        } catch (e) { }
        if (Date.now() - started > 20000) {
          setM('已保存，但还没生效。刷新页面看看。', '#ffb454');
          la.disabled = false; la.style.opacity = '1'; la.textContent = '刷新页面试试';
          la.onclick = () => location.reload();
          return;
        }
        setTimeout(tick, 1500);
      };
      setTimeout(tick, 1200);
    });
  }

  // ---- 「许可证」分区：专业版 / 免费版 + 粘贴激活 -------------------
  // 2026-11-08：7 天试用规则已彻底删除（产品完全免费），这里只区分
  // "装了许可证" 和 "没装许可证（免费版）"，口令/有效期来自 /licence 的 licensed。
  // lic.usable 仍然只负责"解锁超清/个性化/并发"的行为判断，不进文案。

  function pasteBlock(compact) {
    return '<div' + (compact
      ? ' style="margin-top:10px"'
      : ' style="margin-top:12px;padding-top:11px;border-top:1px solid #23252c"') + '>'
      + '<div style="font-weight:600;margin-bottom:6px;font-size:13.5px">已有许可证？粘贴到这里激活</div>'
      + '<textarea id="setLicPaste" rows="3" autocapitalize="off" autocorrect="off" spellcheck="false" '
      + 'placeholder="把卖家发你的整段文字原样粘贴进来…" style="width:100%;box-sizing:border-box;background:#0f1014;color:#e8eaee;'
      + 'border:1px solid #262932;border-radius:9px;padding:9px;font:12px/1.5 ui-monospace,Consolas,monospace;resize:none"></textarea>'
      + '<div style="margin-top:8px;display:flex;gap:10px;align-items:center;flex-wrap:wrap">'
      + '<button id="setLicApply" style="background:#2f6feb;color:#fff;border:0;border-radius:9px;padding:9px 15px;'
      + 'font-size:13.5px;cursor:pointer">验证并安装</button>'
      + '<span id="setLicMsg" style="font-size:12.5px;color:#868c96"></span></div></div>';
  }

  // 2026-10-31：新增「体验版」（¥10 / 1 个月全功能）。许可证 payload 里 edition='trial'（或 'month'）
  // 就显示体验版徽章；其它 edition（basic/owner/test…）显示专业版。到期时间由许可证 expires 控制，
  // 到期后 licensed=false，自动回落免费版。
  function licenceKind(lic) {
    const e = String((lic && lic.edition) || '').toLowerCase();
    if (e === 'trial' || e === 'trial30' || e === 'month') {
      return { label: '已授权', trial: true, color: '#8fb6ff', bg: 'rgba(143,182,255,.13)', border: 'rgba(143,182,255,.4)' };
    }
    return { label: '已授权', trial: false, color: '#8CE68C', bg: 'rgba(140,230,140,.13)', border: 'rgba(140,230,140,.4)' };
  }
  function licencePill(lic, licensed) {
    // 2026-11-23【一致性修复】：产品已全面免费，没许可证不该显示成"免费版（像是受限）"，
    // 更不能让人以为要买。统一显示"完全免费 · 全部功能"。
    const k = licensed ? licenceKind(lic)
      : { label: '完全免费 · 全部功能', color: '#8CE58C', bg: 'rgba(140,229,140,.13)', border: 'rgba(140,229,140,.45)' };
    return '<span style="display:inline-flex;align-items:center;gap:6px;background:' + k.bg + ';color:' + k.color
      + ';border:1px solid ' + k.border + ';border-radius:999px;padding:3px 10px;font-size:12px;font-weight:600">'
      + '<span style="width:6px;height:6px;border-radius:50%;background:' + k.color + '"></span>'
      + escHtml(k.label) + '</span>';
  }
  function daysLeftText(exp) {
    if (!exp || exp === 'never') return '';
    const t = Date.parse(String(exp) + 'T23:59:59');
    if (!Number.isFinite(t)) return '';
    const d = Math.ceil((t - Date.now()) / 86400000);
    return d > 0 ? '（还剩 ' + d + ' 天）' : '';
  }

  function licenceInner(lic) {
    const licensed = !!lic.licensed;
    const exp = (lic.expires && lic.expires !== 'never') ? String(lic.expires) : '永久';
    const uq = lic.ultraQuota || null;
    const kind = licenceKind(lic);
    let h = '<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">'
      + licencePill(lic, licensed)
      + (lic.name ? '<span style="color:#aeb3bb;font-size:13px">' + escHtml(String(lic.name)) + '</span>' : '')
      + '</div>';
    // 有许可证文件但没通过（换了机器 / 过期 / 文件损坏）：把原因摆出来，
    // 否则客户只看到"免费版"会以为标错了。
    if (!licensed && lic.state && lic.state !== 'missing' && lic.state !== 'ok') {
      h += '<div style="margin-top:8px;color:#ffb454;font-size:12.5px;line-height:1.6">'
        + escHtml(String(lic.message || '许可证校验没通过')) + '</div>';
    }
    if (licensed) {
      h += '<div style="margin-top:8px">' + setKv('有效期', escHtml(exp) + (exp === '永久' ? '' : daysLeftText(exp))) + '</div>'
        + (kind.trial
          ? '<div style="color:#8fb6ff;font-size:12.5px;margin-top:6px;line-height:1.7">'
            + '这份许可证不会自动续费；到期后只是外观恢复默认，画面/触控/声音等全部功能照常免费。</div>'
          : '<div style="color:#868c96;font-size:12.5px;margin-top:6px;line-height:1.7">'
            + '超清画质不限时长 · 外观全开 · 同时观看不限台数</div>');
      // 已授权也保留粘贴入口（换许可证 / 续期要用），默认折叠不占地方
      h += '<details style="margin-top:12px;padding-top:10px;border-top:1px solid #23252c">'
        + '<summary style="cursor:pointer;color:#8fb6ff;font-size:13px">粘贴许可证（可选：换电脑 / 找回设置时用）</summary>'
        + pasteBlock(true) + '</details>';
      return h;
    }
    h += '<div style="color:#868c96;font-size:12.5px;margin-top:5px;line-height:1.7">'
      + '完全免费：画面 + 触控 + 声音 + 流畅模式 + 高清/标准画质（不限时）<br>'
      + '超清画质、外观个性化等也全部免费，没有试用期、没有功能锁。'
      + '</div>';
    if (uq && uq.ultra) {
      h += '<div style="color:' + (uq.exhausted ? '#ffb454' : '#868c96') + ';font-size:12.5px;margin-top:6px">'
        + (uq.exhausted ? '今日超清时长已用完 · 正按高清出图 · 明天 0 点恢复'
          : '今日超清还剩约 ' + fmtUq(uq.remainingSec) + '（免费版每天 ' + fmtUq(uq.limitSec) + '）') + '</div>';
    }
    h += pasteBlock(false);
    return h;
  }

  // ---- 防窥屏（privacy mode）页面侧 ------------------------------------------
  // 服务端负责真的盖住电脑本机屏幕；页面只负责开关、心跳（证明控制端还在）和换图。
  // 设备 id 存 localStorage：同一台手机刷新页面后仍是"第一个开的"那台，能自己关掉。
  // ---- 离线模式（没有互联网 / 没有 Tailscale）--------------------------------
  // 电脑开热点（Windows Mobile Hotspot）或手机开热点让电脑连；产品在局域网 IP 上监听（https），
  // 手机打开 https://<电脑IP>:<port>/?k=KEY。https 是安全上下文，WebRTC 可用、延迟最低。
  const HOTSPOT_SSID = 'PhoneAccess-Offline';
  const HOTSPOT_PASS = 'phoneaccess';
  function hsCfg() {
    let ssid = HOTSPOT_SSID, pass = HOTSPOT_PASS;
    try {
      ssid = localStorage.getItem('hs.ssid') || ssid;
      pass = localStorage.getItem('hs.pass') || pass;
    } catch (e) { }
    return { ssid: ssid, pass: pass };
  }
  function offlineBind(box) {
    const bodyEl = box.querySelector('#offBody');
    if (!bodyEl) return;
    let info = null;
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const paint = (j) => {
      if (!j || !j.ok) { bodyEl.innerHTML = '<span style="color:#ffb454">读不到状态</span>'; return; }
      info = j;
      const on = !!j.offline;
      const hs = j.hotspot || {};
      let h = '<label style="display:flex;align-items:center;gap:8px;color:#c9ccd1;font-size:12.5px;cursor:pointer">'
        + '<input type="checkbox" id="offToggle" ' + (on ? 'checked' : '') + '> 开启局域网访问（会重启画面服务，约 10 秒；会弹一次管理员授权）</label>';
      if (on) {
        const firstIp = (j.ips && j.ips.length) ? j.ips[0] : null;
        const blockedPorts = (j.blockedPorts || []).map(Number);
        // 被旧防火墙规则挡住的端口排最后，二维码/首选地址用没被挡的那个
        const httpsPorts = [j.port, j.httpsPort2].filter((p) => Number(p) > 0);
        httpsPorts.sort((a, b) => ((blockedPorts.indexOf(a) >= 0 ? 1 : 0) - (blockedPorts.indexOf(b) >= 0 ? 1 : 0)));
        const firstPort = httpsPorts[0] || j.port;
        const firstUrl = firstIp ? ((j.https === false ? 'http://' : 'https://') + firstIp.ip + ':' + firstPort + '/?k=' + encodeURIComponent(KEY)) : '';
        h += '<div style="margin-top:12px;color:#e8eaee;font-size:12.5px">手机扫码或打开（同一 Wi-Fi / 热点）：</div>';
        if (!j.ips || !j.ips.length) {
          h += '<div style="color:#ffb454;font-size:12px;margin-top:4px">没检测到局域网 IP（先连上 Wi-Fi 或开热点；用 USB 共享网络也可以）</div>';
        } else {
          h += '<div style="display:flex;gap:14px;align-items:flex-start;margin-top:8px;flex-wrap:wrap">'
            + '<img id="offQr" src="/qr?d=' + encodeURIComponent(firstUrl) + '" width="150" height="150" alt="二维码" '
            + 'style="background:#fff;padding:6px;border-radius:10px;display:block">'
            + '<div style="flex:1;min-width:210px">';
          for (const it of j.ips) {
            for (const p of httpsPorts) {
              const isBlocked = blockedPorts.indexOf(p) >= 0;
              const url = (j.https === false ? 'http://' : 'https://') + it.ip + ':' + p + '/?k=' + encodeURIComponent(KEY);
              let tag = '';
              if (it.usb) tag += '<span style="background:#1d3a24;color:#8CE58C;border:1px solid #2f5f3a;border-radius:6px;padding:1px 6px;font-size:10.5px">USB 直连 · 最快</span>';
              if (p !== j.port) tag += '<span style="background:#20232b;color:#8fb6ff;border:1px solid #2a2f3a;border-radius:6px;padding:1px 6px;font-size:10.5px">备用端口 ' + p + '</span>';
              if (isBlocked) tag += '<span style="color:#ffb454;font-size:10.5px">被旧防火墙规则挡住</span>'
                + '<button class="lanFix" style="background:#7a2f2f;color:#ffd7d7;border:1px solid #a44;border-radius:6px;padding:2px 8px;font-size:10.5px;cursor:pointer">点这里修复（弹一次管理员授权）</button>';
              if (!it.usb && !isBlocked) tag += '<span style="color:#6b7078;font-size:11px">' + esc(it.name) + '</span>';
              h += '<div style="display:flex;gap:8px;align-items:center;margin-top:4px;flex-wrap:wrap">'
                + '<code style="color:' + (isBlocked ? '#8a8f98' : '#8fb6ff') + ';font-size:12px">' + esc(url) + '</code>'
                + '<button class="offCopy" data-url="' + esc(url) + '" style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;border-radius:7px;padding:4px 9px;font-size:11.5px;cursor:pointer">复制</button>'
                + tag + '</div>';
            }
          }
          h += '</div></div>';
          h += '<div style="color:#6b7078;font-size:11px;margin-top:6px">这台电脑是自签证书：手机第一次打开提示"不安全"，点「高级 → 继续前往」；'
            + '继续后 HUD 应显示「WebRTC264 直连」（才是低延迟通道）。</div>';
          if (firstIp && j.fallbackPort) {
            const fb = 'http://' + firstIp.ip + ':' + j.fallbackPort + '/?k=' + encodeURIComponent(KEY);
            h += '<div style="margin-top:6px;color:#6b7078;font-size:11px;line-height:1.7">打不开时用下面的备用地址（可能稍慢一点）：'
              + '<code style="color:#8fb6ff">' + esc(fb) + '</code> '
              + '<button class="offCopy" data-url="' + esc(fb) + '" style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;border-radius:7px;padding:3px 8px;font-size:11px;cursor:pointer">复制</button>'
              + '<div style="display:flex;gap:10px;align-items:center;margin-top:8px">'
              + '<img id="offQr2" src="/qr?d=' + encodeURIComponent(fb) + '" width="96" height="96" alt="备用二维码" style="background:#fff;padding:4px;border-radius:8px;display:block">'
              + '<div style="color:#6b7078;font-size:11px;line-height:1.6">备用二维码（<b>http</b>，扫码直接用）<br>注意：<b>ip:8661 必须带 http://</b>，<br>Chrome 直接输地址会先试 https，就会报 ERR_SSL_PROTOCOL_ERROR。</div>'
              + '</div></div>';
          }
          h += '<div style="margin-top:10px;padding:10px 11px;border:1px solid #26405a;background:#101b26;border-radius:9px">'
            + '<div style="color:#8fb6ff;font-size:12.5px;font-weight:600">想让手机不再提示“不安全”（可选，设一次就好）</div>'
            + '<div style="color:#aeb3bb;font-size:11.5px;line-height:1.75;margin-top:6px">'
            + '① 手机先打开 <code style="color:#8fb6ff">http://' + esc(String(firstIp.ip)) + ':' + esc(String(j.fallbackPort)) + '/ca.crt</code> 下载证书<br>'
            + '② 设置 → 安全 → 加密与凭据 → 安装证书 → <b>CA 证书</b> → 选刚下载的文件 → 安装<br>'
            + '③ 重新打开上面的 https 地址：不再提示「不安全」，Chrome 里也能「安装应用」'
            + '</div>'
            + '<a href="/ca.crt" style="display:inline-block;margin-top:8px;background:#2f6feb;color:#fff;border-radius:8px;padding:6px 12px;font-size:12px;text-decoration:none">下载 CA 证书</a>'
            + '</div>';
          h += '<div style="margin-top:10px;padding-top:8px;border-top:1px dashed #24262d">'
            + '<button id="lanCheckBtn" style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;border-radius:8px;padding:6px 12px;font-size:12px;cursor:pointer">检测局域网（手机连不上时点）</button>'
            + '<div id="lanCheckMsg" style="margin-top:6px;font-size:11.5px;color:#868c96;line-height:1.7"></div>'
            + '</div>';
        }
        const hsOn = hs.state === 'On';
        const hsClients = Number(hs.clients || 0) || 0;
        h += '<div style="margin-top:12px;padding-top:10px;border-top:1px solid #24262d">'
          + '<div style="color:#c9ccd1;font-size:12.5px">电脑热点：' + (hsOn ? ('已开启' + (hsClients > 0 ? '（已连 ' + hsClients + ' 台）' : '')) : (hs.capability === 'Enabled' ? '已关闭' : (hs.capability ? ('不可用（' + esc(hs.capability) + '）') : '未知'))) + '</div>'
          + '<div style="display:flex;gap:10px;align-items:center;margin-top:8px;flex-wrap:wrap">'
          + '<label style="font-size:12px;color:#aeb3bb">Wi-Fi 名 <input id="hsSsid" value="' + esc(hs.ssid || HOTSPOT_SSID) + '" style="width:150px;background:#0f1014;color:#e8eaee;border:1px solid #262932;border-radius:8px;padding:6px 9px;font-size:12px"></label>'
          + '<label style="font-size:12px;color:#aeb3bb">密码 <input id="hsPass" type="text" value="' + esc(HOTSPOT_PASS) + '" style="width:120px;background:#0f1014;color:#e8eaee;border:1px solid #262932;border-radius:8px;padding:6px 9px;font-size:12px"></label>'
          + '</div>'
          + '<div style="margin-top:6px;color:#6b7078;font-size:11px">手机连这个 Wi-Fi，然后打开上面的 https 地址（热点下电脑通常是 192.168.137.1）。</div>'
          + '<div style="margin-top:8px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">'
          + '<button id="hsToggle" style="background:#2f6feb;color:#fff;border:0;border-radius:9px;padding:8px 14px;font-size:12.5px;cursor:pointer">' + (hsOn ? '关闭电脑热点' : '开启电脑热点') + '</button>'
          + '<span id="hsMsg" style="font-size:12px;color:#868c96"></span></div></div>';
        h += '<div style="margin-top:12px;padding-top:10px;border-top:1px solid #24262d">'
          + '<label style="display:flex;align-items:center;gap:8px;color:#c9ccd1;font-size:12.5px;cursor:pointer">'
          + '<input type="checkbox" id="off2560" ' + (lan264On() ? 'checked' : '') + '> 局域网自动 2560 超清（更清晰，流量更大）</label>'
          + '<div style="color:#6b7078;font-size:11px;margin-top:4px">没有 Wi-Fi 也可以：手机 USB 连电脑 → 打开手机「USB 网络共享」，页面会自动多出 USB 网段的地址。</div>'
          + '</div>';
      }
      bodyEl.innerHTML = h;
      const tog = bodyEl.querySelector('#offToggle');
      if (tog) tog.addEventListener('change', async () => {
        const want = tog.checked;
        tog.disabled = true;
        try { await fetch('/offline/' + (want ? 'on' : 'off'), { method: 'POST' }); } catch (e) { }
        bodyEl.innerHTML = '<span style="color:#8CE58C">已保存，正在重启画面服务（约 10 秒）。如果弹出管理员授权，请点「是」（放行局域网端口，手机才能连上）。</span>';
      });
      bodyEl.querySelectorAll('.offCopy').forEach((btn) => btn.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(btn.getAttribute('data-url')); btn.textContent = '已复制'; } catch (e) { }
      }));
      const hsBtn = bodyEl.querySelector('#hsToggle');
      if (hsBtn) hsBtn.addEventListener('click', async () => {
        const hsNow = (info && info.hotspot) || {};
        const wantOn = hsNow.state !== 'On';
        const ssidEl = bodyEl.querySelector('#hsSsid');
        const passEl = bodyEl.querySelector('#hsPass');
        const cfg = hsCfg();
        const ssid = (ssidEl && ssidEl.value.trim()) || cfg.ssid;
        const pass = (passEl && passEl.value.trim()) || cfg.pass;
        try { localStorage.setItem('hs.ssid', ssid); localStorage.setItem('hs.pass', pass); } catch (e) { }
        hsBtn.disabled = true;
        const msg = bodyEl.querySelector('#hsMsg');
        if (msg) msg.textContent = wantOn ? '正在开热点…' : '正在关热点…';
        try {
          const r = await fetch('/hotspot/' + (wantOn ? 'on' : 'off'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ssid: ssid, pass: pass }) }).then((x) => x.json());
          if (msg) msg.textContent = r && r.ok ? (wantOn ? '已开启，手机连 Wi-Fi「' + ssid + '」' : '已关闭') : ('失败：' + ((r && (r.error || (r.job && r.job.error))) || '未知'));
        } catch (e) {
          if (msg) msg.textContent = '失败：' + (e && e.message);
        }
        fetch('/offline-info?_=' + Date.now(), { cache: 'no-store' }).then((r) => r.json()).then(paint).catch(() => { });
      });
      const cb2560 = bodyEl.querySelector('#off2560');
      if (cb2560) cb2560.addEventListener('change', async () => {
        try { localStorage.setItem('lan2560', cb2560.checked ? '1' : '0'); } catch (e) { }
        // 立刻把发送宽度切过去：勾上 2560、取消回 1920（只改本地开关不会动服务端）
        try {
          await fetch('/h264-quality', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ width: cb2560.checked ? 2560 : 1920 }) });
        } catch (e) { }
        try { if (state.mode === 'h264') restartH264(); } catch (e) { }
      });
      const qrImg = bodyEl.querySelector('#offQr');
      if (qrImg) qrImg.addEventListener('error', () => { qrImg.style.display = 'none'; });
      const qrImg2 = bodyEl.querySelector('#offQr2');
      if (qrImg2) qrImg2.addEventListener('error', () => { qrImg2.style.display = 'none'; });
      // 2026-11-07：被旧防火墙规则挡住时给一个可点的修复入口（重跑 /offline/on 会提权修规则）
      bodyEl.querySelectorAll('.lanFix').forEach((b) => b.addEventListener('click', async () => {
        const m = bodyEl.querySelector('#lanCheckMsg');
        if (m) m.textContent = '正在修复：请在电脑上点「是」（管理员授权）…';
        try {
          await fetch('/offline/repair', { method: 'POST' });
          setTimeout(() => { try { refresh(); } catch (e) { } }, 6000);
        } catch (e) { if (m) m.textContent = '修复请求失败：' + ((e && e.message) || e); }
      }));
      const lcBtn = bodyEl.querySelector('#lanCheckBtn');
      if (lcBtn) lcBtn.addEventListener('click', async () => {
        const box = bodyEl.querySelector('#lanCheckMsg');
        if (box) box.textContent = '检测中…';
        try {
          const j = await fetch('/lan-check?_=' + Date.now(), { cache: 'no-store' }).then((r) => r.json());
          if (box) {
            box.innerHTML = (j.checks || []).map((c) => '<div>' + (c.ok ? '✅ ' : '⚠️ ') + esc(c.name + '：' + c.text) + '</div>').join('')
              + '<div style="margin-top:6px;color:#6b7078">' + esc(j.hint || '') + '</div>';
          }
        } catch (e) { if (box) box.textContent = '检测失败：' + (e && e.message); }
      });
    };
    const refresh = () => fetch('/offline-info?_=' + Date.now(), { cache: 'no-store' }).then((r) => r.json()).then(paint).catch(() => {
      bodyEl.innerHTML = '<span style="color:#ffb454">检测失败</span>';
    });
    refresh();
    // 网络切换后 IP 会变：开着这个面板时每 5 秒自动刷新一次地址（正在输入 SSID/密码时跳过，别把输入冲掉）
    if (window.__offTimer) { clearInterval(window.__offTimer); window.__offTimer = null; }
    window.__offTimer = setInterval(() => {
      try {
        const act = document.activeElement;
        if (act && act.closest && act.closest('#offBody')) return;
        refresh();
      } catch (e) { }
    }, 5000);
  }

  function privacyBind(box) {
    const tog = box.querySelector('#prvToggle');
    const msg = box.querySelector('#prvMsg');
    const pick = box.querySelector('#prvImgPick');
    const del = box.querySelector('#prvImgDel');
    const file = box.querySelector('#prvImgFile');
    const imgMsg = box.querySelector('#prvImgMsg');
    const lockCb = box.querySelector('#prvLock');
    let lockOn = true;
    try { lockOn = localStorage.getItem('prv.lock') !== '0'; } catch (e) { }
    if (lockCb) lockCb.checked = lockOn;
    let dev = '';
    try {
      dev = localStorage.getItem('pa-dev') || '';
      if (!dev) { dev = Math.random().toString(36).slice(2, 12); localStorage.setItem('pa-dev', dev); }
    } catch (e) { dev = SID; }
    const setMsg = (t, c) => { if (msg) { msg.textContent = t; msg.style.color = c || '#868c96'; } };
    let beatTimer = null;
    const stopBeat = () => { if (beatTimer) { clearInterval(beatTimer); beatTimer = null; } };
    // 2026-11-06 修复（防窥屏自己关掉 / 状态不同步）：
    //   ① 立即发一次心跳：原来启动后要等 20 秒才发第一条，服务端 120 秒收不到心跳就自动解除，
    //      刚开的那 20 秒是"裸奔"窗口，手机一旦切后台就容易被判超时。
    //   ② 间隔 20s → 10s：手机浏览器切到后台会把定时器节流到约 1 次/分钟，20 秒的定时器常被拖到 60s+，
    //      再碰上网络抖动就超过 120 秒，服务端会以为控制端掉线而自动解除。
    //   ③ 幂等：定时器已在跑就不重建。原来 paint() 每次刷新都会 startBeat()，把定时器反复清零，
    //      心跳可能永远发不出去（表现就是"防窥屏开一会儿自己关了"）。
    const beatOnce = async () => {
      try {
        const r = await fetch('/privacy/beat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sid: dev }) });
        const st = await r.json();
        if (!st || !st.active) stopBeat();
      } catch (e) { }
    };
    const startBeat = () => {
      if (beatTimer) return;
      beatOnce();
      beatTimer = setInterval(beatOnce, 10000);
    };
    const paint = (st) => {
      const active = !!(st && st.active);
      const mine = active && st.owner === dev;
      if (tog) {
        tog.textContent = active ? (mine ? '关闭防窥屏' : '已由其它设备开启') : '开启防窥屏';
        tog.style.background = active ? '#7a2f2f' : '#2a2d36';
        tog.disabled = active && !mine;
      }
      if (imgMsg) imgMsg.textContent = st && st.hasImage ? '当前：自定义图' : '当前：纯黑';
      // （「真息屏」按钮的文字/状态由 paintSleep 管，这里不再覆盖）
      if (lockCb && active && mine) lockCb.checked = st.lockInput !== false;
      if (mine) { setMsg('已开启（电脑本机已遮住' + (st && st.lockInput ? '，键盘鼠标已锁' : (st && st.hotkeys ? '，仅拦快捷键' : '')) + '）', '#8CE58C'); startBeat(); }
      else if (active) setMsg('另一台设备已开启（以先开的为准）', '#ffb454');
      else setMsg('');
      try { window.__prvActive = active; window.__prvMine = mine; } catch (e) { }
    };
    const refresh = () => fetch('/privacy/status', { cache: 'no-store' }).then((r) => r.json()).then(paint).catch(() => { });
    const post = (p, body) => fetch(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) }).then((r) => r.json());
    if (tog) tog.addEventListener('click', async () => {
      tog.disabled = true;
      try {
        if (window.__prvMine) { await post('/privacy/off', { sid: dev }); stopBeat(); }
        else { const r = await post('/privacy/on', { sid: dev, lock: lockOn }); if (r && r.ok && r.owner) startBeat(); }
        await refresh();
      } catch (e) { setMsg('操作失败：' + (e && e.message), '#ff9d9d'); }
      tog.disabled = false;
    });
    // 2026-11-11：一键息屏 = 用黑屏遮罩把本机盖住（不锁键鼠），远程照常可见。
    // 为什么不用"关显示器"：实测真关屏（DPMS）后桌面复制抓不到（access denied / 挂住），远程就黑了。
    // 2026-11-11：真息屏 = 把显示器背光调到 0（不是 DPMS 关屏！关屏会让抓屏失败、远程就黑了）。
    // 实测：背光 0 时桌面复制照常出帧，所以"屏幕不亮 + 手机照常看"可以同时成立。
    const sleepBtn = box.querySelector('#prvSleep');
    const sleepMsg = box.querySelector('#prvSleepMsg');
    const saySleep = (t, c) => { if (sleepMsg) { sleepMsg.textContent = t; sleepMsg.style.color = c || '#6b7078'; } };
    const paintSleep = (st) => {
      if (!sleepBtn) return;
      const on = !!(st && st.sleeping);
      sleepBtn.textContent = on ? '恢复亮屏' : '息屏（挡住屏幕）';
      sleepBtn.style.background = on ? '#7a2f2f' : '#1f2a3a';
      if (on && sleepMsg) saySleep('息屏中：屏幕纯黑、看不到任何内容；手机照常。点「恢复亮屏」还原。', '#8CE58C');
    };
    const refreshSleep = () => fetch('/screen/state', { cache: 'no-store' }).then((r) => r.json()).then(paintSleep).catch(() => { });
    if (sleepBtn) sleepBtn.addEventListener('click', async () => {
      sleepBtn.disabled = true;
      try {
        const st = await (await fetch('/screen/state', { cache: 'no-store' })).json();
        if (st && st.sleeping) {
          const r = await (await fetch('/screen/wake', { method: 'POST' })).json();
          saySleep('已恢复亮屏（背光 ' + (r && r.brightness) + '）', '#8CE58C');
        } else {
          const r = await (await fetch('/screen/sleep', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sid: dev }) })).json();
          if (r && r.ok) saySleep('已息屏：电脑屏幕纯黑（看不到内容），你手机上照常能看能操作', '#8CE58C');
          else saySleep((r && r.message) || '息屏失败', '#ffb454');
        }
        await refreshSleep();
      } catch (e) { saySleep('操作失败：' + (e && e.message), '#ff9d9d'); }
      sleepBtn.disabled = false;
    });
    refreshSleep();
    // 「锁住电脑前的键盘和鼠标」：默认开；开着的时候改选项 → 重启一次遮罩让它生效
    if (lockCb) lockCb.addEventListener('change', async () => {
      lockOn = !!lockCb.checked;
      try { localStorage.setItem('prv.lock', lockOn ? '1' : '0'); } catch (e) { }
      if (window.__prvMine) {
        try {
          setMsg('正在应用新设置…');
          await post('/privacy/off', { sid: dev });
          stopBeat();
          await new Promise(function (r) { setTimeout(r, 1200); });
          await post('/privacy/on', { sid: dev, lock: lockOn });
          startBeat();
          await refresh();
        } catch (e) { setMsg('应用失败：' + (e && e.message), '#ff9d9d'); }
      } else {
        setMsg(lockOn ? '下次开启时会锁住键盘和鼠标' : '下次开启只拦快捷键');
      }
    });
    if (pick && file) pick.addEventListener('click', () => file.click());
    if (file) file.addEventListener('change', async () => {
      const f = file.files && file.files[0];
      if (!f) return;
      if (f.size > 5 * 1024 * 1024) { imgMsg.textContent = '图片太大（上限 5MB）'; return; }
      imgMsg.textContent = '上传中…';
      try {
        const buf = await f.arrayBuffer();
        const r = await fetch('/privacy/image', { method: 'POST', headers: { 'content-type': f.type || 'application/octet-stream' }, body: buf });
        const j = await r.json();
        imgMsg.textContent = j && j.ok ? '已更新锁屏图' : ('失败：' + ((j && j.error) || ''));
        refresh();
      } catch (e) { imgMsg.textContent = '上传失败'; }
      try { file.value = ''; } catch (e) { }
    });
    if (del) del.addEventListener('click', async () => {
      try {
        const j = await (await fetch('/privacy/image', { method: 'DELETE' })).json();
        imgMsg.textContent = j && j.ok ? '已恢复纯黑' : '失败';
        refresh();
      } catch (e) { imgMsg.textContent = '失败'; }
    });
    refresh();
    // 2026-11-06：面板开着时每 5 秒对一次状态。原来只刷新一次，
    // 服务端因心跳超时自动解除、或被别的设备接管后，页面还显示"已开启"，用户以为还遮着（其实是安全问题）。
    if (window.__prvPoll) { clearInterval(window.__prvPoll); window.__prvPoll = null; }
    window.__prvPoll = setInterval(() => {
      try {
        if (!document.getElementById('prvToggle')) { clearInterval(window.__prvPoll); window.__prvPoll = null; return; }
        refresh();
      } catch (e) { }
    }, 5000);
    // 手机从后台回到前台：立刻补一次心跳，别等服务端 120 秒超时
    if (!window.__prvVisHooked) {
      window.__prvVisHooked = true;
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible') return;
        try { if (window.__prvMine) { fetch('/privacy/beat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sid: dev }) }).catch(() => { }); } } catch (e) { }
      });
    }
  }

  // ---- 定时开关机（2026-11-07，内置到产品）----------------------------------
  // 规则存服务端 power-schedule.json，真正的计划任务由 power-apply.ps1 创建。
  // 能定时"休眠 + 唤醒"（= 可定时开机）；完全关机（S5）之后软件叫不醒，只能 BIOS RTC / WOL。
  let pwCache = { rules: [], enabled: false };
  function powerInner() {
    return '<div id="pwWrap"><div style="color:#868c96;font-size:12.5px">正在读取…</div></div>';
  }
  function esc2(x) { return String(x == null ? '' : x).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function pwRepeatText(r) {
    if (r.repeat === 'weekdays') return '工作日';
    // 2026-11-09：周末（周六、周日）
    if (r.repeat === 'weekend') return '周末';
    if (r.repeat === 'once') return '仅一次';
    return '每天';
  }
  function pwShortDate(s) {
    const m = String(s || '').match(/^\d{4}-(\d{2})-(\d{2})$/);
    return m ? (m[1] + '-' + m[2]) : '';
  }
  function pwRuleText(r) {
    const mode = r.mode === 'shutdown' ? '关机' : '休眠';
    if (r.repeat === 'once') {
      // 2026-11-13：休眠和唤醒可以跨天，各自有日期；旧的单 date 规则按 offDate 回退显示。
      const od = pwShortDate(r.offDate || r.date);
      const wd = pwShortDate(r.wakeDate || r.offDate || r.date);
      let t = '仅一次 ' + (od ? od + ' ' : '') + esc2(r.offTime) + ' ' + mode;
      if (r.wakeTime) t += ' → ' + (wd ? wd + ' ' : '') + '唤醒 ' + esc2(r.wakeTime);
      return t;
    }
    let t = pwRepeatText(r) + ' ' + esc2(r.offTime) + ' ' + mode;
    if (r.wakeTime) t += ' → 唤醒 ' + esc2(r.wakeTime);
    return t;
  }
  function powerRowsHtml(st) {
    const rules = (st && Array.isArray(st.rules)) ? st.rules : [];
    const tasks = (st && Array.isArray(st.tasks)) ? st.tasks : [];
    const last = (st && st.last) || null;
    const on = !!(st && st.enabled);
    const busy = !!(st && st.busy);
    const taskOf = (id) => {
      const off = tasks.filter((t) => t.name === '轻屏-电源-' + id)[0];
      const wk = tasks.filter((t) => t.name === '轻屏-电源-' + id + '-唤醒')[0];
      return { off: off, wake: wk };
    };
    let h = '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:10px">'
      + '<button id="pwToggle" style="background:' + (on ? '#7a2f2f' : '#2a6b3a') + ';color:#e8eaee;border:1px solid #3a3e4a;border-radius:9px;padding:8px 14px;font-size:13px;cursor:pointer">' + (on ? '暂停所有定时' : '启用定时开关机') + '</button>'
      + '<span style="font-size:12.5px;color:' + (on ? '#8CE58C' : '#868c96') + '">' + (on ? '已启用 · ' + rules.length + ' 条规则' : '当前未启用') + '</span>'
      + '<span style="flex:1"></span>'
      + '<button id="pwClear" style="background:#2a2d36;color:#ff9d9d;border:1px solid #3a3e4a;border-radius:8px;padding:5px 11px;font-size:11.5px;cursor:pointer">全部清除</button>'
      + '</div>';

    // 快捷预设
    h += '<div style="color:#7d838d;font-size:11.5px;font-weight:700;letter-spacing:.06em;margin-bottom:6px">快速添加</div>'
      + '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px">'
      + '<button class="pwPre" data-pre="work" style="background:#242730;color:#c9ccd1;border:1px solid #343842;border-radius:8px;padding:6px 10px;font-size:12px;cursor:pointer">工作日 23:30 睡 · 07:00 醒</button>'
      + '<button class="pwPre" data-pre="every" style="background:#242730;color:#c9ccd1;border:1px solid #343842;border-radius:8px;padding:6px 10px;font-size:12px;cursor:pointer">每天 23:00 睡 · 07:30 醒</button>'
      + '<button class="pwPre" data-pre="sleep1h" style="background:#242730;color:#c9ccd1;border:1px solid #343842;border-radius:8px;padding:6px 10px;font-size:12px;cursor:pointer">一小时后休眠</button>'
      + '<button class="pwPre" data-pre="off1h" style="background:#242730;color:#c9ccd1;border:1px solid #343842;border-radius:8px;padding:6px 10px;font-size:12px;cursor:pointer">一小时后关机</button>'
      + '<button class="pwPre" data-pre="selftest" style="background:#2a2d36;color:#8fb6ff;border:1px solid #3f6fd0;border-radius:8px;padding:6px 10px;font-size:12px;cursor:pointer">自检：2 分钟后休眠 · 4 分钟后唤醒</button>'
      + '</div>';

    if (!rules.length) {
      h += '<div style="color:#6b7078;font-size:12.5px;margin-bottom:10px">还没有规则。点上面的快捷按钮，或自己在下面加一条。</div>';
    } else {
      rules.forEach((r, i) => {
        const tk = taskOf(r.id);
        const ruleOn = r.enabled !== false;
        // 2026-11-09：把「下次休眠」和「下次唤醒」都显出来。之前只显示 off 的 next，
        // 用户看不出唤醒到底排在什么时候（实测踩过：填了 05:30 以为是下午 5 点半）。
        let nextTxt = '';
        if (tk.off && tk.off.next) nextTxt += ' · 下次休眠 ' + esc2(tk.off.next);
        if (tk.wake && tk.wake.next) nextTxt += ' · 下次唤醒 ' + esc2(tk.wake.next);
        if (!ruleOn) nextTxt = ' · <span style="color:#ffb454">已关闭</span>';
        h += '<div style="display:flex;gap:8px;align-items:center;padding:7px 0;border-bottom:1px solid #202228;font-size:13px' + (ruleOn ? '' : ';opacity:.55') + '">'
          + '<input type="checkbox" data-pwrule="' + i + '"' + (ruleOn ? ' checked' : '') + ' title="单条启用/停用" style="width:15px;height:15px;flex:0 0 auto;cursor:pointer;accent-color:#35D6C4">'
          + '<span style="flex:1;min-width:0;color:#c9ccd1;' + (ruleOn ? '' : 'text-decoration:line-through') + '">' + pwRuleText(r)
          + (r.mode === 'shutdown' && r.wakeTime ? ' <span style="color:#ff6b6b;font-weight:700">（关机后叫不醒）</span>' : '')
          + '<span style="color:#6b7078;font-size:11.5px">' + nextTxt + '</span></span>'
          + '<button data-pwdel="' + i + '" style="background:#2a2d36;color:#ff9d9d;border:1px solid #3a3e4a;border-radius:7px;padding:3px 9px;font-size:12px;cursor:pointer">删除</button></div>';
      });
    }

    // 编辑器
    h += '<div style="margin-top:14px;padding-top:12px;border-top:1px solid #23252c">'
      + '<div style="color:#aeb3bb;font-size:12.5px;margin-bottom:8px">加一条规则</div>'
      // 2026-11-09：提示从输入框下方移到上方。手机用户反馈"点加入没反应"，
      // 一部分原因就是失败/成功提示在他们视线之外。
      + '<div id="pwMsg" style="color:#8CE58C;font-size:12px;margin:0 0 8px;line-height:1.7;word-break:break-all">' + (busy ? '<span style="color:#ffb454">正在应用，请稍候…</span>' : '') + '</div>'
      + '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;font-size:12.5px">'
      + '<label style="color:#868c96">休眠/关机 <input id="pwOff" type="time" value="23:00" style="background:#14151a;border:1px solid #24262e;color:#e8eaee;border-radius:6px;padding:4px 6px"></label>'
      + '<label style="color:#868c96">唤醒 <input id="pwWake" type="time" value="07:30" style="background:#14151a;border:1px solid #24262e;color:#e8eaee;border-radius:6px;padding:4px 6px"></label>'
      + '<select id="pwRepeat" style="background:#14151a;border:1px solid #24262e;color:#e8eaee;border-radius:6px;padding:4px 6px"><option value="daily">每天</option><option value="weekdays">工作日</option><option value="weekend">周末</option><option value="once">仅一次</option></select>'
      + '<label style="color:#868c96">休眠日期 <input id="pwOffDate" type="date" style="background:#14151a;border:1px solid #24262e;color:#e8eaee;border-radius:6px;padding:4px 6px"></label>'
      + '<label style="color:#868c96">唤醒日期 <input id="pwWakeDate" type="date" style="background:#14151a;border:1px solid #24262e;color:#e8eaee;border-radius:6px;padding:4px 6px"></label>'
      + '<span id="pwDateHint" style="color:#6b7078;font-size:11px">（日期只在「仅一次」时生效；跨天会自动给唤醒日期 +1 天）</span>'
      + '<select id="pwMode" style="background:#14151a;border:1px solid #24262e;color:#e8eaee;border-radius:6px;padding:4px 6px"><option value="hibernate">休眠（可定时开机）</option><option value="shutdown">关机</option></select>'
      // 2026-11-16：唤醒后保持系统运行多久。默认 30 分钟、最小 30（低于 30 用户多半还没连上来就睡回去了）。
      // 只保持"系统运行"，屏幕仍然是黑的 —— 等人连上或物理操作才亮。
      + '<label style="color:#868c96" title="唤醒后电脑保持运行的时间；屏幕仍然是黑的，等人连上或碰一下才亮。最小 30 分钟。">唤醒后保持 <input id="pwHold" type="number" min="30" max="720" step="5" value="' + (function () { const v = Number(st && st.wakeHoldMin); return (Number.isFinite(v) && v >= 30) ? Math.min(Math.round(v), 720) : 30; })() + '" style="width:62px;background:#14151a;border:1px solid #24262e;color:#e8eaee;border-radius:6px;padding:4px 6px"> 分钟</label>'
      + '<button id="pwAdd" style="background:#2f6feb;color:#fff;border:0;border-radius:8px;padding:5px 12px;font-size:12.5px;cursor:pointer">加入</button>'
      + '<button id="pwApply" style="background:#2f6b3a;color:#e8eaee;border:0;border-radius:8px;padding:5px 12px;font-size:12.5px;cursor:pointer">保存并应用</button>'
      + '</div>'
      + '<div id="pwWarn" style="display:none;color:#ff6b6b;font-size:12px;font-weight:700;margin-top:8px;line-height:1.7">⚠ 你选了「关机」又填了唤醒时间：完全关机之后软件叫不醒电脑，这次唤醒不会生效。想要定时开机，请把方式改成「休眠」。</div>'
      // 2026-11-16：时间逻辑提示区（只提醒、不拦截）。用户填的时间组合起来未必是想要的效果，
      // 比如"只睡 2 分钟""跨天理解错""马上就到点了"，这里实时算给他看。
      + '<div id="pwLogic" style="display:none;font-size:12px;line-height:1.8;margin-top:8px;padding:9px 11px;border-radius:8px;background:#26200f;border:1px solid #4a3d17;color:#ffc861"></div>'
      // 2026-11-16：把「上次应用结果」显示出来。之前这些只写在 power-engine.log 里，
      // 用户完全看不到"到底建没建、失败原因是什么"，只能等第二天发现没醒。
      + (function () {
        const la = st && st.lastApply;
        if (!la) return '';
        const t = la.at ? String(la.at).slice(11, 19) : '';
        if (la.ok && la.wakeBuilt) {
          return '<div style="color:#8CE58C;font-size:12px;margin-top:8px;line-height:1.7">✅ 上次应用成功（' + esc2(t) + '）：休眠 + 唤醒任务都已建立（共 ' + (la.applied || []).length + ' 个）。</div>';
        }
        if (la.ok && !la.wakeBuilt) {
          return '<div style="color:#ffb454;font-size:12px;margin-top:8px;line-height:1.7">⚠ 上次应用成功（' + esc2(t) + '），但<b>没有建立唤醒任务</b>。如果规则里有唤醒时间，请点「保存并应用」重试；如果只是休眠规则，可以忽略。</div>';
        }
        return '<div style="color:#ff6b6b;font-size:12px;font-weight:700;margin-top:8px;line-height:1.7">❌ 上次应用<b>失败</b>（' + esc2(t) + '）：'
          + esc2((la.errors && la.errors[0]) || '未知原因')
          + '<br>定时唤醒<b>不会生效</b>。点下面的「保存并应用」重试（会弹一次管理员授权）。</div>';
      })()
      + ((st && st.wakeMissing) ? '<div id="pwMiss" style="color:#ff6b6b;font-size:12px;font-weight:700;margin-top:8px;line-height:1.7">⚠ 检测到「唤醒任务」缺失：今晚的定时休眠不会自动唤醒。<button id="pwFix" style="margin-left:8px;background:#7a2a2a;color:#fff;border:1px solid #a33;border-radius:6px;padding:4px 10px;font-size:12px;cursor:pointer">一键重建唤醒任务</button><span id="pwFixMsg" style="color:#ffb454;font-weight:400;margin-left:8px"></span></div>' : '')
      + '<div style="color:#6b7078;font-size:11.5px;margin-top:6px;line-height:1.7">休眠可以被定时叫醒（醒来回到原界面）；完全关机后叫不醒。'
      + '<b style="color:#ffb454">保存带「唤醒」的规则时会弹一次管理员授权</b>：定时唤醒要用系统身份注册计划任务，普通用户身份注册的闹钟在部分机器上到点不醒（已实测）。'
      + '另外，如果这台机器的主板 BIOS 没开 RTC 唤醒，系统侧闹钟登记了也不会醒 —— 请先点上面的「自检」：'
      + '能自己回来就说明支持；回不来就要进 BIOS（开机按 F2）找 <b>Power / Automatic Power On / Wake on RTC / Wake up on Time</b> 打开它，'
      + '或者只能把「关机」时间当纯定时休眠用、手动开机。</div>'
      + '<div style="margin-top:12px;padding-top:10px;border-top:1px solid #202228;display:flex;gap:10px;align-items:center;flex-wrap:wrap">'
      + ((st && st.profile === 'release') ? '' : '<label style="display:flex;gap:6px;align-items:center;font-size:12.5px;color:#c9ccd1;cursor:pointer"><input type="checkbox" id="pwUnlock"' + (st && st.unlockOnWake ? ' checked' : '') + ' style="width:15px;height:15px"> 唤醒后不要求登录（自用便利模式）</label>')
      + '<span style="flex:1"></span>'
      + '<button id="pwLockNow" style="background:#2a2d36;color:#c9ccd1;border:1px solid #3a3e4a;border-radius:8px;padding:5px 11px;font-size:11.5px;cursor:pointer">立即锁屏</button>'
      + '</div>'
      + '<div style="color:#6b7078;font-size:11px;margin-top:4px;line-height:1.6">' + ((st && st.profile === 'release') ? '唤醒后不要求登录：仅自用版提供，发布版不提供该选项。' : '勾选后：唤醒/开机直接回桌面，手机不用输 Windows 密码。代价是走到电脑前的人也能直接用 —— 用完可以点「立即锁屏」。改完会弹一次管理员授权。') + '</div>'
      + '</div>';

    if (tasks.length) {
      h += '<div style="margin-top:10px;color:#6b7078;font-size:11.5px;line-height:1.7">系统里的计划任务：'
        + tasks.map((t) => esc2(t.name.replace('轻屏-电源-', '')) + '（' + esc2(t.state) + (t.next ? ' · 下次 ' + esc2(t.next) : '') + (t.wake ? ' · 可唤醒' : '') + '）').join('，')
        + '</div>';
    }

    // 状态：休眠支持 / 唤醒定时器 / 上次应用结果
    const lt = (last && last.wakeTimer) || {};
    const hi = last ? (last.hibernate ? '支持' : '不支持') : '未检测';
    const acTxt = lt.ac === 'on' ? '已开' : (lt.ac === 'off' ? '未开' : '未知');
    const dcTxt = lt.dc === 'on' ? '已开' : (lt.dc === 'off' ? '未开' : '未知');
    h += '<div style="margin-top:12px;padding:9px 10px;background:#181a20;border:1px solid #23252c;border-radius:9px;font-size:11.5px;color:#aeb3bb;line-height:1.85">'
      + '休眠：<b style="color:' + (hi === '支持' ? '#8CE58C' : (hi === '不支持' ? '#ff6b6b' : '#c9ccd1')) + '">' + hi + '</b>'
      + ' · 唤醒定时器（交流/电池）：<b style="color:' + (acTxt === '已开' ? '#8CE58C' : '#ffb454') + '">' + acTxt + '</b> / <b style="color:' + (dcTxt === '已开' ? '#8CE58C' : '#ffb454') + '">' + dcTxt + '</b>'
      + (last && last.at ? '<br>上次应用：' + esc2(last.at) + (last.ok ? ' · 成功' : ' · 有错误') : '')
      + '</div>';
    if (last && Array.isArray(last.errors) && last.errors.length) {
      h += '<div style="margin-top:8px;color:#ff6b6b;font-size:12px;line-height:1.8">' + last.errors.map((x) => '· ' + esc2(x)).join('<br>') + '</div>';
    }
    if (last && Array.isArray(last.warnings) && last.warnings.length) {
      h += '<div style="margin-top:8px;color:#ffb454;font-size:12px;line-height:1.8">' + last.warnings.map((x) => '· ' + esc2(x)).join('<br>') + '</div>';
    }


    return h;
  }
  function powerBind(box) {
    const wrap = box.querySelector('#pwWrap');
    if (!wrap) return;
    let pwCache = { enabled: false, rules: [] };
    let lastSt = null;          // 最近一次完整状态，用于「加入」时只重绘列表、不提交
    let pollTimer = 0;
    // 2026-11-09：手机端 <input type="time"> 的 value 不一定是标准 HH:mm
    // （部分 Android 浏览器/输入法会给 "2:00 PM"、"02:00PM" 这类格式），
    // 原来的严格正则会把用户填好的时间判成非法，然后什么都不会发生 —— 用户看到的就是"点了加入没反应"。
    // 这里统一宽容解析：标准 24 小时制、带 AM/PM 的 12 小时制都接受，统一转成 HH:mm。
    const parseTimeInput = (raw) => {
      const v = String(raw || '').trim();
      if (!v) return '';
      let m = v.match(/^([01]?\d|2[0-3]):([0-5]\d)(:\d{2})?$/);
      if (m) return String(m[1]).padStart(2, '0') + ':' + m[2];
      m = v.match(/^(\d{1,2}):([0-5]\d)\s*([AaPp])\.?[Mm]\.?$/);
      if (m) {
        let h = parseInt(m[1], 10);
        const mm = m[2];
        const pm = (m[3] || '').toLowerCase() === 'p';
        if (h === 12) h = pm ? 12 : 0;
        else if (pm) h += 12;
        if (h >= 0 && h <= 23) return String(h).padStart(2, '0') + ':' + mm;
      }
      return '';
    };
    const msg = (t, c) => { const m = box.querySelector('#pwMsg'); if (m) { m.innerHTML = esc2(t); m.style.color = c || '#868c96'; } };
    // 2026-11-16：「一键重建唤醒任务」按钮。用事件委托绑在 wrap 上 ——
    // 面板每次 paint 都会重建 innerHTML，直接绑在按钮上会随重绘丢失，委托只绑一次。
    wrap.addEventListener('click', (e) => {
      const el = e.target;
      if (!el || el.id !== 'pwFix') return;
      try {
        const applyBtn = wrap.querySelector('#pwApply');
        if (applyBtn) applyBtn.click();
        const m2 = wrap.querySelector('#pwFixMsg');
        if (m2) m2.textContent = '正在应用…（请到电脑上点一次「是」）';
      } catch (e2) { }
    });
    const stopPoll = () => { if (pollTimer) { clearInterval(pollTimer); pollTimer = 0; } };
    const paint = (st) => {
      lastSt = st || null;
      pwCache = { enabled: !!(st && st.enabled), rules: (st && Array.isArray(st.rules)) ? st.rules : [] };
      wrap.innerHTML = powerRowsHtml(st);
      const wireWarn = () => {
        const m = wrap.querySelector('#pwMode');
        const t = wrap.querySelector('#pwWake');
        const w = wrap.querySelector('#pwWarn');
        const sync = function () {
          if (!w) return;
          const okTime = t && /^([01]?\d|2[0-3]):[0-5]\d$/.test(String(t.value || '').trim());
          w.style.display = (m && m.value === 'shutdown' && okTime) ? 'block' : 'none';
        };
        if (m) m.addEventListener('change', sync);
        if (t) t.addEventListener('input', sync);
        sync();
      };
      wireWarn();

      // 2026-11-13：休眠和唤醒各自有日期（跨天时唤醒日期默认 +1 天）。
      // 「仅一次」以外日期不生效；旧的单 date 规则在服务端会被迁移成 offDate。
      const pwRepeatEl = wrap.querySelector('#pwRepeat');
      const pwOffT = wrap.querySelector('#pwOff');
      const pwWakeT = wrap.querySelector('#pwWake');
      const pwOffD = wrap.querySelector('#pwOffDate');
      const pwWakeD = wrap.querySelector('#pwWakeDate');
      const pwDateHint = wrap.querySelector('#pwDateHint');
      const ymd = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
      const addDays = (s, n) => {
        const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
        if (!m) return '';
        const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
        d.setDate(d.getDate() + n);
        return ymd(d);
      };
      const syncDateUi = () => {
        const once = !!(pwRepeatEl && pwRepeatEl.value === 'once');
        [pwOffD, pwWakeD].forEach((el) => {
          if (!el) return;
          el.disabled = !once;
          el.style.opacity = once ? '1' : '.45';
        });
        if (pwDateHint) pwDateHint.style.opacity = once ? '1' : '.55';
        if (!once) return;
        if (pwOffD && !pwOffD.value) pwOffD.value = ymd(new Date());
        if (pwWakeD) {
          if (!pwOffD || !pwOffD.value) { pwWakeD.value = ''; return; }
          const off = parseTimeInput(pwOffT && pwOffT.value);
          const wake = parseTimeInput(pwWakeT && pwWakeT.value);
          if (!wake) { pwWakeD.value = ''; return; }
          // 唤醒时间不晚于休眠时间 → 默认第二天；否则同一天
          pwWakeD.value = (off && wake <= off) ? addDays(pwOffD.value, 1) : pwOffD.value;
        }
      };
      if (pwRepeatEl) pwRepeatEl.addEventListener('change', syncDateUi);
      if (pwOffT) pwOffT.addEventListener('input', syncDateUi);
      if (pwWakeT) pwWakeT.addEventListener('input', syncDateUi);
      if (pwOffD) pwOffD.addEventListener('change', syncDateUi);
      syncDateUi();

      // 2026-11-16：实时「时间逻辑」检查 —— 只提醒，不阻止保存（硬错误仍由 readPwRule 拦）。
      // 覆盖用户最容易填错的四种情况：
      //   ① 睡得太短（<5 分钟 = 几乎没睡；<30 分钟 = 可疑）
      //   ② 跨天误解（23:00 睡、07:30 醒 其实是"次日"，实际睡 8.5 小时）
      //   ③ 睡太久（接近一整天，通常是把日期选错了）
      //   ④ 离触发太近（马上就到点，保存后可能来不及生效）
      const pwModeEl = wrap.querySelector('#pwMode');
      const pwLogicEl = wrap.querySelector('#pwLogic');
      const pwLogicCheck = () => {
        try {
          if (!pwLogicEl) return;
          const off = parseTimeInput(pwOffT && pwOffT.value);
          const wake = parseTimeInput(pwWakeT && pwWakeT.value);
          const repeat = (pwRepeatEl && pwRepeatEl.value) || 'daily';
          const toMin = (t) => { const p = String(t).split(':'); return (Number(p[0]) || 0) * 60 + (Number(p[1]) || 0); };
          const hm = (m) => {
            const h = Math.floor(m / 60), mm = m % 60;
            return (h ? h + ' 小时' : '') + (mm ? (h ? ' ' : '') + mm + ' 分钟' : '');
          };
          const msgs = [];
          if (off && wake) {
            if (wake === off) {
              msgs.push('❌ 唤醒和休眠填成了同一时刻（' + off + '）—— 等于没睡，保存时会被拒绝，请改一个。');
            } else {
              const d = toMin(wake) - toMin(off);
              const overnight = d < 0;
              const span = overnight ? d + 1440 : d;
              if (span < 5) msgs.push('⚠️ 只睡 <b>' + span + ' 分钟</b>：醒来没几分钟又要睡，通常不是想要的效果。');
              else if (span < 60) msgs.push('ℹ️ 只睡 <b>' + hm(span) + '</b>，确认要这么短吗？');
              // 2026-11-16：跨度超过 16 小时视为"多半选错了"，此时不再重复显示"次日"信息。
              if (span >= 960) {
                msgs.push('⚠️ 一次睡 <b>' + hm(span) + '</b>（约 ' + Math.round(span / 60) + ' 小时），是不是休眠/唤醒的日期或时间选错了？');
              } else if (overnight) {
                msgs.push('ℹ️ 唤醒在<b>次日 ' + wake + '</b>：从 ' + off + ' 到明天 ' + wake + '，实际睡 <b>' + hm(span) + '</b>。');
              }
            }
            // 离触发有多近
            if (repeat === 'once') {
              const od = String((pwOffD && pwOffD.value) || '');
              if (od) {
                const offAt = new Date(od + 'T' + off + ':00');
                if (!isNaN(offAt.getTime())) {
                  const mins = Math.round((offAt.getTime() - Date.now()) / 60000);
                  if (mins > 0 && mins <= 2) msgs.push('⚠️ 距离休眠只剩 <b>' + mins + ' 分钟</b>，保存后可能来不及生效。');
                  else if (mins > 0 && mins <= 15) msgs.push('ℹ️ 距离休眠还有 ' + mins + ' 分钟。');
                }
              }
            } else if (off) {
              const nowD = new Date();
              const nowMin = nowD.getHours() * 60 + nowD.getMinutes();
              let next = toMin(off) - nowMin;
              if (next < 0) next += 1440;
              if (next === 0) msgs.push('ℹ️ 现在正好是设定的休眠时刻，保存后会立即执行。');
              else if (next <= 2) msgs.push('⚠️ 距离下次休眠只剩 <b>' + next + ' 分钟</b>，保存后会很快执行。');
              else if (next <= 15) msgs.push('ℹ️ 距离下次休眠还有 ' + next + ' 分钟。');
            }
          }
          if (!msgs.length) { pwLogicEl.style.display = 'none'; pwLogicEl.innerHTML = ''; return; }
          pwLogicEl.style.display = '';
          pwLogicEl.innerHTML = msgs.map((s) => '<div>' + s + '</div>').join('');
        } catch (e) { }
      };
      [pwOffT, pwWakeT, pwOffD, pwWakeD, pwRepeatEl, pwModeEl].forEach((el) => {
        if (!el) return;
        el.addEventListener('input', pwLogicCheck);
        el.addEventListener('change', pwLogicCheck);
      });
      pwLogicCheck();

      // 读输入框 → 规则对象；返回 { rule } 或 { error }
      const readPwRule = () => {
        const off = parseTimeInput(pwOffT && pwOffT.value);
        const wake = parseTimeInput(pwWakeT && pwWakeT.value);
        const repeat = (pwRepeatEl && pwRepeatEl.value) || 'daily';
        const mode = (wrap.querySelector('#pwMode') || {}).value || 'hibernate';
        let offDate = repeat === 'once' ? String((pwOffD && pwOffD.value) || '') : '';
        let wakeDate = repeat === 'once' ? String((pwWakeD && pwWakeD.value) || '') : '';
        if (!off) return { error: '休眠/关机时间没读到有效值，请重新选一次。' };
        if (wake && wake === off) return { error: '唤醒时间和休眠时间不能一样（都是 ' + off + '）。' };
        if (repeat === 'once') {
          if (!offDate) return { error: '选「仅一次」时要选休眠日期。' };
          const offAt = new Date(offDate + 'T' + off + ':00');
          if (isNaN(offAt.getTime())) return { error: '休眠日期不合法。' };
          if (offAt.getTime() <= Date.now()) return { error: '休眠日期时间已经过去了，换一个。' };
          if (wake) {
            if (!wakeDate) return { error: '有唤醒时间时要选唤醒日期（跨天默认次日）。' };
            const wakeAt = new Date(wakeDate + 'T' + wake + ':00');
            if (isNaN(wakeAt.getTime())) return { error: '唤醒日期不合法。' };
            if (wakeAt.getTime() <= offAt.getTime()) return { error: '唤醒必须晚于休眠（跨天请把唤醒日期选到次日）。' };
          }
        }
        return {
          rule: {
            id: 'r' + Date.now().toString(36), offTime: off, wakeTime: wake, repeat: repeat,
            offDate: repeat === 'once' ? offDate : '',
            wakeDate: repeat === 'once' ? wakeDate : '',
            date: repeat === 'once' ? offDate : '',   // 兼容旧字段
            mode: mode, enabled: true
          }
        };
      };

      const tg = wrap.querySelector('#pwToggle');
      if (tg) tg.addEventListener('click', () => post({ enabled: !pwCache.enabled, rules: pwCache.rules }));
      const cl = wrap.querySelector('#pwClear');
      if (cl) cl.addEventListener('click', () => {
        if (!confirm('清除所有定时规则（会删掉系统里的计划任务）？')) return;
        post({ enabled: false, rules: [] });
      });
      wrap.querySelectorAll('[data-pwdel]').forEach((btn) => btn.addEventListener('click', () => {
        const i = Number(btn.getAttribute('data-pwdel'));
        const rules = pwCache.rules.slice();
        rules.splice(i, 1);
        post({ enabled: pwCache.enabled, rules: rules });
      }));
      wrap.querySelectorAll('.pwPre').forEach((btn) => btn.addEventListener('click', () => {
        const kind = btn.getAttribute('data-pre');
        const now = new Date();
        const hh = (d) => String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
        let rules = pwCache.rules.slice();
        if (kind === 'work') rules.push({ id: 'p' + Date.now().toString(36), mode: 'hibernate', repeat: 'weekdays', offTime: '23:30', wakeTime: '07:00', offDate: '', wakeDate: '', date: '' });
        if (kind === 'every') rules.push({ id: 'p' + Date.now().toString(36), mode: 'hibernate', repeat: 'daily', offTime: '23:00', wakeTime: '07:30', offDate: '', wakeDate: '', date: '' });
        if (kind === 'sleep1h' || kind === 'off1h') {
          const t = new Date(now.getTime() + 60 * 60 * 1000);
          rules.push({ id: 'p' + Date.now().toString(36), mode: kind === 'off1h' ? 'shutdown' : 'hibernate', repeat: 'once', offDate: ymd(t), wakeDate: '', date: ymd(t), offTime: hh(t), wakeTime: '' });
        }
        // 2026-11-07：唤醒自检。有些笔记本主板默认没开 RTC 唤醒，软件侧定时器注册了也不醒。
        // 这条规则 2 分钟后休眠、4 分钟后唤醒，一次就能验出这台机器到底能不能定时开机。
        if (kind === 'selftest') {
          const off = new Date(now.getTime() + 2 * 60 * 1000);
          const wake = new Date(now.getTime() + 4 * 60 * 1000);
          rules.push({ id: 'selftest', mode: 'hibernate', repeat: 'once', offDate: ymd(off), wakeDate: ymd(wake), date: ymd(off), offTime: hh(off), wakeTime: hh(wake) });
        }
        post({ enabled: true, rules: rules });
      }));
      // 2026-11-09：单条规则的启用/停用开关。开关是"立即生效"的语义，
      // 所以这里直接提交；停用的规则在引擎里会被跳过并删掉它遗留的计划任务。
      wrap.querySelectorAll('[data-pwrule]').forEach((cb) => cb.addEventListener('change', () => {
        const i = Number(cb.getAttribute('data-pwrule'));
        const rules = pwCache.rules.slice();
        if (!rules[i]) return;
        rules[i] = Object.assign({}, rules[i], { enabled: !!cb.checked });
        post({ enabled: pwCache.enabled, rules: rules });
      }));
      const add = wrap.querySelector('#pwAdd');
      if (add) add.addEventListener('click', () => {
        const rr = readPwRule();
        if (rr.error) { msg(rr.error, '#ff6b6b'); return; }
        const rule = rr.rule;
        // 2026-11-09 修：原来「加入」直接 post 到系统，和「保存并应用」完全重复（用户反馈）。
        // 现在「加入」只把规则放进本地列表并重绘，真正写进系统要再点「保存并应用」。
        const rules = pwCache.rules.concat([rule]);
        pwCache.rules = rules;
        pwCache.enabled = true;
        paint(Object.assign({}, lastSt || {}, { enabled: true, rules: rules }));
        // 2026-11-09：手机用户反馈"点了加入没反应"——功能其实是好的（规则确实进列表了），
        // 但没有任何可见反馈：新规则加在列表末尾可能在视口外，提示文字也在下方看不见。
        // 所以这里强制做三件事：①滚到新规则 ②按钮闪一下 ③消息回显实际加入的内容。
        try {
          const w2 = document.querySelector('.paSetBox').querySelector('#pwWrap');
          const cbs = w2 ? w2.querySelectorAll('[data-pwrule]') : [];
          const lastCb = cbs[cbs.length - 1];
          if (lastCb && lastCb.parentElement) lastCb.parentElement.scrollIntoView({ block: 'center' });
          const addBtn2 = w2 ? w2.querySelector('#pwAdd') : null;
          if (addBtn2) {
            addBtn2.textContent = '✓ 已加入';
            addBtn2.style.background = '#2a6b3a';
            setTimeout(function () {
              try { addBtn2.textContent = '加入'; addBtn2.style.background = '#2f6feb'; } catch (e) { }
            }, 1500);
          }
        } catch (e) { }
        const repTxt = (rule.repeat === 'weekdays' ? '工作日' : (rule.repeat === 'weekend' ? '周末' : (rule.repeat === 'once' ? '仅一次' : '每天')));
        const dateTxt = (rule.repeat === 'once') ? ('（' + rule.offDate + ' ' + rule.offTime + (rule.wakeTime ? (' → ' + rule.wakeDate + ' ' + rule.wakeTime) : '') + '）') : '';
        msg('已加入：' + repTxt + dateTxt + '（共 ' + rules.length + ' 条）。点「保存并应用」才会写进系统。', '#8CE58C');
      });
      const uw = wrap.querySelector('#pwUnlock');
      if (uw) uw.addEventListener('change', () => {
        post({ enabled: pwCache.enabled, rules: pwCache.rules, unlockOnWake: uw.checked });
      });
      const lk = wrap.querySelector('#pwLockNow');
      if (lk) lk.addEventListener('click', async () => {
        if (!confirm('现在锁屏？锁上以后手机端要输 Windows 密码才能解锁（除非开了上面的免登录）。')) return;
        try { await fetch('/lock', { method: 'POST' }); msg('已锁屏', '#8CE58C'); } catch (e) { msg('锁屏请求失败：' + ((e && e.message) || e), '#ff9d9d'); }
      });
      const ap = wrap.querySelector('#pwApply');
      if (ap) ap.addEventListener('click', () => {
        // 2026-11-09：用户反馈"填好了直接点保存却加不进去"——保存原来只看列表，不理输入框。
        // 现在保存时如果输入框里填了有效时间，自动把它并进列表一起保存（并清空输入框，
        // 避免下次保存重复添加同一条）。
        try {
          const offHas = parseTimeInput(pwOffT && pwOffT.value);
          if (offHas) {
            const rr = readPwRule();
            if (rr.error) {
              msg(rr.error + '（先修正这条，或清空上面的时间再保存现有规则）', '#ff6b6b');
              return;
            }
            const rule = rr.rule;
            pwCache.rules = pwCache.rules.concat([rule]);
            pwCache.enabled = true;
            const repTxt2 = (rule.repeat === 'weekdays' ? '工作日' : (rule.repeat === 'weekend' ? '周末' : (rule.repeat === 'once' ? '仅一次' : '每天')));
            const dateTxt2 = (rule.repeat === 'once') ? ('（' + rule.offDate + ' ' + rule.offTime + (rule.wakeTime ? (' → ' + rule.wakeDate + ' ' + rule.wakeTime) : '') + '）') : '';
            msg('保存中（已自动加入：' + repTxt2 + dateTxt2 + '）…', '#8CE58C');
            try {
              if (pwOffT) pwOffT.value = '';
              if (pwWakeT) pwWakeT.value = '';
            } catch (e2) { }
          }
        } catch (e3) { }
        post({ enabled: pwCache.enabled, rules: pwCache.rules });
      });
    };
    const post = async (doc) => {
      // 2026-11-16：带上「唤醒后保持时长」（最小 30 分钟，最大 720）。服务端会再钳一次。
      try {
        const holdEl = wrap.querySelector('#pwHold');
        let h = 30;
        if (holdEl) {
          const n = Number(holdEl.value);
          if (Number.isFinite(n) && n >= 30) h = Math.min(Math.round(n), 720);
          holdEl.value = String(h);   // 把钳过的值回写，用户能看到实际生效值
        }
        doc.wakeHoldMin = h;
      } catch (e) { }
      msg('正在应用到系统（会创建/更新计划任务，约 5-15 秒）…');
      stopPoll();
      try {
        const r = await fetch('/power/apply', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(doc) }).then((x) => x.json());
        if (r && r.ok) {
          msg((r.note || '已提交') + (r.busy ? ' · 正在应用' : ''));
          let n = 0;
          pollTimer = setInterval(async () => {
            n++;
            const st = await fetch('/power/status?_=' + Date.now(), { cache: 'no-store' }).then((x) => x.json()).catch(() => null);
            if (st) paint(st);
            if (!st || !st.busy || n > 12) {
              stopPoll();
              if (st && st.last) {
                const errs = (st.last.errors || []).length, warns = (st.last.warnings || []).length;
                msg('已应用' + (errs ? ('，有 ' + errs + ' 个错误') : '') + (warns ? ('，' + warns + ' 条提醒') : ''), errs ? '#ff6b6b' : (warns ? '#ffb454' : '#8CE58C'));
              }
            }
          }, 2000);
        } else {
          msg('应用失败：' + ((r && r.error) || '未知错误'), (r && r.busy) ? '#ffb454' : '#ff6b6b');
        }
      } catch (e) { msg('请求失败：' + ((e && e.message) || e), '#ff9d9d'); }
      await load();
    };
    const load = async () => {
      try {
        const st = await fetch('/power/status?_=' + Date.now(), { cache: 'no-store' }).then((x) => x.json());
        paint(st);
        if (st && st.busy) {
          stopPoll();
          let n = 0;
          pollTimer = setInterval(async () => {
            n++;
            const s2 = await fetch('/power/status?_=' + Date.now(), { cache: 'no-store' }).then((x) => x.json()).catch(() => null);
            if (s2) paint(s2);
            if (!s2 || !s2.busy || n > 12) stopPoll();
          }, 2000);
        }
      } catch (e) { wrap.innerHTML = '<div style="color:#ffb454;font-size:12.5px">读取失败（服务可能正在重启）</div>'; }
    };
    load();
  }

  function openSettings(lic) {
    const ver = String(lic.version || '—');
    let body = '';
    const uq = lic.ultraQuota || null;   // 画面质量分区也要用（超清配额提示）
    body += setSection('许可证（可选）', licenceInner(lic));

    // 页面版本：放在设置最上面，一眼能看到（排查"新旧页面"问题时第一步就看它）
    let _appVer = '';
    try { if (window.paAppBridge && paAppBridge.version) _appVer = ' · 软件端 ' + paAppBridge.version(); } catch (e) { }
    body += '<div style="color:#4f5561;font-size:10.5px;margin:-2px 0 10px">页面版本 ' + PA_PAGE_VER
      + ' · 电脑端 ' + escHtml(lic.version || '—') + _appVer + '</div>';
    // 机器码（可复制）
    body += setSection('这台电脑的机器码',
      '<div style="color:#868c96;font-size:12.5px;margin-bottom:8px">换许可证、报修时把这一串发给卖家</div>'
      + '<div style="display:flex;gap:8px;align-items:stretch">'
      + '<code style="flex:1;display:flex;align-items:center;font:14px/1.3 ui-monospace,Consolas,monospace;'
      + 'color:#e8eaee;background:#0f1014;border:1px solid #262932;border-radius:9px;padding:9px 11px;'
      + 'user-select:all;letter-spacing:.02em">' + escHtml(lic.machineCode || '—') + '</code>'
      + '<button id="setCopyCode" style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;border-radius:9px;'
      + 'padding:0 13px;font-size:13px;cursor:pointer;white-space:nowrap">复制</button>'
      + '</div>');

    // 连接与画面
    let connInner = setKv('地址', '<span style="color:#aeb3bb">' + escHtml(location.host) + '</span>');
    // 2026-11-08：本次已连接多久（原来只有"实时"那行瞬时值，看不出连了多久）
    try {
      const secs = Math.max(0, Math.round((Date.now() - (window.__paStart || Date.now())) / 1000));
      const t = secs < 60 ? (secs + ' 秒') : (Math.floor(secs / 60) + ' 分 ' + (secs % 60) + ' 秒');
      connInner += setKv('已连接', '<span style="color:#aeb3bb">' + t + '</span>');
    } catch (e) { }
    try {
      const im = document.querySelector('#stream, #frame, img[src*="frame"], img[src*="stream"]');
      const w = im && im.naturalWidth ? im.naturalWidth : 0;
      const h = im && im.naturalHeight ? im.naturalHeight : 0;
      if (w && h) connInner += setKv('分辨率', w + ' × ' + h);
    } catch (e) { }
    try {
      const hud = document.querySelector('#hud');
      if (hud && hud.textContent && hud.textContent.trim()) {
        connInner += setKv('实时', '<span style="color:#aeb3bb">' + escHtml(hud.textContent.trim()) + '</span>');
      }
    } catch (e) { }
    // 状态数值开关（原来靠 MutationObserver 往高清串流里注入，藏得太深不好找；
    // 2026-11-05 用户反馈「关掉数据显示的选项不见了」，改成这一节里的固定勾选）
    connInner += '<label style="display:flex;align-items:center;gap:8px;margin-top:10px;color:#c9ccd1;font-size:12.5px;cursor:pointer">'
      + '<input type="checkbox" id="hudToggle"> 显示帧率/分辨率等状态数值</label>';
    body += setSection('连接与画面', connInner);
    // 2026-11-08：个性化——工具条把手位置 + 强调色
    body += setSection('网页应用', webAppsInner(), 'apps');
    body += setSection('界面', interfaceInner(), 'basic');
    // 2026-11-09：手势说明（双指/三指/长按这些一直没人猜得到）
    body += setSection('手势说明', gestureInner(), 'basic');

    // 连接体检（Tailscale）——2026-11-03 A1/A3：装没装、登没登、在不在线、手机是直连还是中继。
    // 客户最大的门槛就是这一步；数据来自服务端 /tailscale-status（只读，不透传节点公钥）。
    body += setSection('网络连接体检',
      '<div id="tsBody" style="color:#868c96;font-size:12.5px;line-height:1.7">正在检测…</div>'
      + '<div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap;align-items:center">'
      + '<button id="tsRefresh" style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;border-radius:9px;'
      + 'padding:8px 13px;font-size:12.5px;cursor:pointer">重新检测</button>'
      + '<span id="tsMsg" style="font-size:12px;color:#868c96"></span></div>'
      + '<div style="color:#5c6169;font-size:11px;margin-top:8px;line-height:1.6">'
      + '「直连」= 点对点，最快；「中继」= 经 Tailscale 的 DERP 中转，能用在但慢一些。'
      + '手机和电脑必须登录同一个 Tailscale 账号。</div>');

    // 文本剪贴板（2026-11-03，A5 第一步）：手机 ↔ 电脑 传一段文字。
    body += setSection('剪贴板（手机 ↔ 电脑）',
      '<div style="color:#868c96;font-size:12px;margin-bottom:8px">'
      + '把手机上的文字发到电脑，或在手机上读取电脑剪贴板（验证码、链接、命令最常用）。</div>'
      // 2026-11-27（用户要求）：自动同步「只在 App 里做」。浏览器没有 paAppBridge，
      // 这一行默认 display:none，由 clipboardBind 在检测到新版桥之后才显示 ——
      // 老版 APK 没有 setClipboard 方法，也不会出现（避免按了没反应）。
      + '<label id="cbSyncRow" style="display:none;align-items:flex-start;gap:9px;margin:0 0 10px;padding:9px 11px;'
      + 'border-radius:10px;background:rgba(var(--accent-rgb),.08);border:1px solid rgba(var(--accent-rgb),.28);cursor:pointer">'
      + '<input type="checkbox" id="cbSync" style="margin-top:2px;width:16px;height:16px;flex:0 0 auto">'
      + '<span style="flex:1;min-width:0"><b style="color:#c9ccd1;font-size:12.5px">自动同步（App 专用）</b><br>'
      + '<span style="color:#868c96;font-size:11.5px;line-height:1.6">打开后：手机上复制 → 电脑可以直接粘贴；'
      + '电脑上复制 → 手机剪贴板自动换成它。<b style="color:#ffb454">默认关</b>，只在你开着 App 时工作。</span></span>'
      + '</label>'
      + '<textarea id="cbText" placeholder="在这里输入或粘贴文字…" style="width:100%;min-height:86px;box-sizing:border-box;'
      + 'background:#0f1014;color:#e8eaee;border:1px solid #262932;border-radius:9px;padding:9px 11px;'
      + 'font:13px/1.5 ui-monospace,Consolas,monospace;resize:vertical"></textarea>'
      + '<div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap;align-items:center">'
      + '<button id="cbRead" style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;border-radius:9px;'
      + 'padding:8px 13px;font-size:12.5px;cursor:pointer">读取电脑剪贴板</button>'
      + '<button id="cbSend" style="background:#2f6feb;color:#fff;border:0;border-radius:9px;'
      + 'padding:8px 15px;font-size:12.5px;cursor:pointer">发送到电脑</button>'
      + '<span id="cbMsg" style="font-size:12px;color:#868c96"></span></div>'
      + '<div id="cbSyncMsg" style="color:#6b7078;font-size:11px;margin-top:6px;line-height:1.6"></div>'
      + '<div style="color:#5c6169;font-size:11px;margin-top:8px;line-height:1.6">'
      + '上限 64KB；写入后电脑上 Ctrl+V 就能用。剪贴板内容会经过你自己的 Tailscale 网络，不经过第三方。</div>');

    // 大文件传输（2026-11-06）：局域网/离线模式下手机↔电脑直传，速度就是 Wi-Fi 上限。
    body += setSection('传文件（手机 ↔ 电脑）',
      '<div style="color:#868c96;font-size:12px;margin-bottom:8px">'
      + '不经过任何服务器、只走局域网：<b>4 路并发 + 断点续传</b>，速度能吃到 Wi-Fi 上限（Wi-Fi 6 常见 80–120 MB/s）。单个文件上限 20GB。</div>'
      + '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">'
      + '<input id="filePick" type="file" multiple style="flex:1;min-width:170px;color:#c9ccd1;font-size:12.5px">'
      + '<button id="fileSend" style="background:#2f6feb;color:#fff;border:0;border-radius:9px;'
      + 'padding:8px 15px;font-size:12.5px;cursor:pointer">发送到电脑</button>'
      + '<button id="fileCancel" style="display:none;background:#3a2225;color:#ffb4b4;border:1px solid #5a2e33;border-radius:9px;'
      + 'padding:8px 13px;font-size:12.5px;cursor:pointer">取消</button>'
      + '<span id="fileMsg" style="font-size:12px;color:#868c96"></span></div>'
      + '<div id="fileResume"></div>'
      + '<div id="fileProgWrap" style="display:none;margin-top:9px">'
      + '<div style="height:7px;background:#0f1014;border:1px solid #262932;border-radius:5px;overflow:hidden">'
      + '<div id="fileBar" style="height:100%;width:0;background:#8CE68C;transition:width .15s"></div></div>'
      + '<div id="fileProg" style="color:#868c96;margin-top:6px;font-size:11.5px"></div></div>'
      + '<div style="margin-top:14px;color:#c9ccd1;font-size:12.5px;font-weight:600">电脑上的文件（点「下载」存到手机）</div>'
      + '<div id="pcList" style="margin-top:7px;color:#868c96;font-size:12px">正在读取…</div>'
      + '<div style="color:#6b7078;font-size:11px;margin-top:6px">列表只显示最近 5 个；全部文件在电脑的「下载\\PhoneAccess」文件夹里。</div>'
      + '<div style="margin-top:14px;color:#c9ccd1;font-size:12.5px;font-weight:600">手机传到电脑的文件</div>'
      // 2026-11-10（用户反馈"找不到文件在哪 / 为什么不能改路径"）：把保存位置直接摆出来，
      // 并给「在电脑上打开」「更改位置」两个按钮。
      + '<div id="fileDirBox" style="margin-top:7px;display:flex;gap:7px;flex-wrap:wrap;align-items:center;'
      + 'background:#14151a;border:1px solid #24262e;border-radius:9px;padding:8px 10px">'
      + '<span style="color:#8b9098;font-size:11.5px;flex:0 0 auto">保存到</span>'
      + '<span id="fileDirPath" style="flex:1 1 140px;min-width:120px;color:#c9ccd1;font-size:11.5px;'
      + 'word-break:break-all;font-family:ui-monospace,Consolas,monospace">读取中…</span>'
      + '<button id="fileDirOpen" style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;border-radius:7px;'
      + 'padding:4px 9px;font-size:11.5px;cursor:pointer;white-space:nowrap">在电脑上打开</button>'
      + '<button id="fileDirChange" style="background:#1f2a3a;color:#bcd4ff;border:1px solid #2d4a6e;border-radius:7px;'
      + 'padding:4px 9px;font-size:11.5px;cursor:pointer;white-space:nowrap">更改位置</button>'
      + '</div>'
      + '<div id="fileList" style="margin-top:7px;color:#868c96;font-size:12px">正在读取…</div>');

    // 高性能模式（Sunshine/Moonlight）——2026-11-03 S3：电脑装好 Sunshine 后，手机装 Moonlight 用 PIN 配对。
    body += setSection('串流玩游戏（Moonlight）',
      '<div id="secSunshine"></div>'
      + '<div id="ssBody" style="color:#868c96;font-size:12.5px;line-height:1.7">正在检测…</div>'
      // 2026-11-08：同一 Wi-Fi 串流开关（独立于离线模式；只放行 Sunshine 端口，不含 47990）
      + '<div id="ssLanBox" style="margin-top:12px;padding-top:10px;border-top:1px solid #23252c">'
      + '<div style="color:#7d838d;font-size:11.5px;font-weight:700;letter-spacing:.06em">同一 Wi-Fi 串流</div>'
      + '<div id="ssLanState" style="color:#6b7078;font-size:11.5px;margin-top:4px">读取中…</div>'
      + '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px">'
      + '<button id="ssLanOn" style="background:#2f6b3a;color:#e8eaee;border:0;border-radius:8px;padding:6px 12px;font-size:12px;cursor:pointer">允许同一 Wi-Fi 串流</button>'
      + '<button id="ssLanOff" style="background:#2a2d36;color:#c9ccd1;border:1px solid #3a3e4a;border-radius:8px;padding:6px 12px;font-size:12px;cursor:pointer">关闭并恢复</button>'
      + '</div>'
      + '<div style="color:#6b7078;font-size:11px;margin-top:5px;line-height:1.6">只放行 Sunshine 自己的端口（程序限定、来源仅局域网私有网段、不含 47990 管理后台）；关掉时规则全部删除、恢复只允许 Tailscale。开/关都会弹一次管理员授权。</div>'
      + '</div>'
      + '<div id="ssAddr" style="margin-top:10px"></div>'
      + '<div id="ssGames" style="margin-top:12px"></div>'
      + '<div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap;align-items:center">'
      + '<button id="ssRefresh" style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;border-radius:9px;'
      + 'padding:8px 13px;font-size:12.5px;cursor:pointer">刷新</button>'
      + '<span id="ssMsg" style="font-size:12px;color:#868c96"></span></div>'
      + '<div style="color:#5c6169;font-size:11px;margin-top:8px;line-height:1.6">'
      + '低延迟/高帧率通道：手机装 Moonlight 后，在 Moonlight 里添加这台电脑，PIN 在这里输入完成配对。'
      + '装不了 Moonlight 也没关系，网页模式（就是现在这个）一直可用。</div>');

    // 画面质量三档按钮（paQ / #setQMsg）已随 MJPEG 退役删除（2026-11-06 体检）：
    // 清晰度现在只由下面「高清串流（H.264）」的分辨率/帧率/码率控制，
    // 旧代码把整段 HTML 拼好后直接 void 丢掉，按钮和事件都不会存在。
    // 服务端 /set-quality 保留，兼容手机上缓存着的旧页面。

    // 高清串流（H.264）手动设置：分辨率/帧率/码率
    body += setSection('画质与流量',
      '<div style="display:flex;gap:14px;flex-wrap:wrap;color:#c9ccd1;font-size:12.5px;align-items:center">'
      + '<label>分辨率 <select id="hqW" class="paSel"><option value="640">640</option><option value="800">800</option><option value="960">960</option><option value="1024">1024</option><option value="1152">1152</option><option value="1280">1280</option><option value="1366">1366</option><option value="1440">1440</option><option value="1536">1536</option><option value="1600">1600</option><option value="1680">1680</option><option value="1728">1728</option><option value="1800">1800</option><option value="1920">1920</option><option value="2048">2048</option><option value="2160">2160</option><option value="2304">2304</option><option value="2368">2368</option><option value="2432">2432</option><option value="2560">2560</option></select><span id="hqWhint" style="color:#6b7078;font-size:11px;margin-left:6px"></span></label>'
      + '<label>帧率 <select id="hqFps" class="paSel"><option value="30">30</option><option value="60">60</option><option value="90">90</option><option value="120">120</option><option value="240">240（需设备支持）</option></select></label>'
      + '<label>码率 <select id="hqKbps" class="paSel"><option value="8000">8 Mbps（≈3.4 GB/时）</option><option value="12000">12 Mbps（≈5.3 GB/时）</option><option value="15000">15 Mbps（≈6.7 GB/时）</option><option value="20000">20 Mbps（≈8.9 GB/时）</option><option value="30000">30 Mbps（≈13.4 GB/时）</option><option value="50000">50 Mbps（≈22.5 GB/时）</option><option value="80000">80 Mbps（≈36 GB/时）</option><option value="100000">100 Mbps（≈45 GB/时）</option></select></label>'
      + '</div>'
      + '<div style="color:#6b7078;font-size:11px;margin-top:8px">流量只由码率决定：1 Mbps ≈ 0.45 GB/时；分辨率/帧率改的是清晰度和流畅度，几乎不加减流量。'
      + '手机流量紧张选 8 Mbps；同网可 60fps，跨网建议 30fps。50/80/100 Mbps 属于高负载档：只建议在局域网/Tailscale 直连时用，4G 一定卡。</div>'
      + '<div id="hqMode" style="font-size:12px;line-height:1.7;margin-top:10px;padding:8px 10px;border-radius:9px;background:#20232b;border:1px solid #2f333d">'
      + '<span id="hqModeTxt" style="color:#8f96a1"></span>'
      + '<div style="display:flex;gap:8px;margin-top:6px;flex-wrap:wrap">'
      + '<button data-hqm="both" style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;border-radius:8px;padding:5px 10px;font-size:12px;cursor:pointer">全自动</button>'
      + '<button data-hqm="fps" style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;border-radius:8px;padding:5px 10px;font-size:12px;cursor:pointer">帧率自动</button>'
      + '<button data-hqm="kbps" style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;border-radius:8px;padding:5px 10px;font-size:12px;cursor:pointer">码率自动</button>'
      + '<button data-hqm="none" style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;border-radius:8px;padding:5px 10px;font-size:12px;cursor:pointer">全手动</button>'
      + '</div>'
      + '<label style="display:flex;align-items:center;gap:8px;margin-top:7px;color:#9aa0aa;font-size:12px;cursor:pointer">'
      + '<input type="checkbox" id="hqPinCb"> 固定这个选择（下次打开也生效，否则每次打开都回到全自动）</label>'
      + '</div>'
      + '<div id="hqFlow" style="font-size:12.5px;color:#8CE58C;margin-top:8px"></div>'
      + '<label style="display:flex;align-items:center;gap:8px;margin-top:10px;color:#c9ccd1;font-size:12.5px;cursor:pointer">'
      + '<input type="checkbox" id="hqWin"> 单窗口采集（实验：只传选中的窗口，被挡住也能抓；约 10-30fps。浏览器/游戏/视频窗口可能黑屏，建议改用全屏或显示器裁剪）</label>'
      + '<div id="hqMsg" style="font-size:12.5px;color:#868c96;margin-top:8px"></div>'
      + '<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:10px;font-size:12.5px;color:#9aa0aa">'
      + '<span>编码：<b id="hevcState">—</b></span>'
      + '<button id="hevcRetry" style="background:#1f2a3a;color:#bcd4ff;border:1px solid #2d4a6e;border-radius:9px;padding:6px 12px;font-size:12.5px;cursor:pointer">重试 HEVC</button>'
  // 2026-11-18：壳层原生播放器入口（MediaCodec→SurfaceView）。
  // 2026-11-20（用户要求）：**它还没做好，目前是实验阶段** —— 按钮文案要如实说明，
  // 别让人以为这是"更流畅的正式选项"（实测有 4 个已知缺陷，见 docs/手册详情-原生播放器与事故复盘.md）。
  // 只在 App 壳里显示（浏览器没有 MediaCodec 权限，只能走 WebCodecs）。
  + '<button id="paNativeBtn" style="display:none;background:#22402e;color:#b9f6ca;border:1px solid #2f6f3f;border-radius:9px;padding:6px 12px;font-size:12.5px;cursor:pointer">原生播放器（实验版 · 还没做好）</button>'
      + '</div>'
      + '<div id="hevcMsg" style="font-size:11.5px;color:#6b7078;margin-top:4px;line-height:1.6"></div>'
  + '<div id="hqCap" style="font-size:11.5px;color:#6b7078;margin-top:6px;line-height:1.6"></div>');

    // 个性化（许可证功能；未授权显示锁定说明与购买入口）
    body += setSection('外观（主题 / 光标）', p13nInner(lic));

    // 防窥屏（privacy mode）：盖住电脑本机屏幕，手机端不受影响
    body += setSection('防窥屏',
      // 2026-11-11：一键息屏。实测结论：**真正把显示器电源关掉（DPMS）时，桌面复制抓不到画面**
      // （探针不是报 access denied 就是直接挂住不出帧），远程就瞎了。
      // 所以这里的"息屏"用防窥屏的黑屏遮罩实现：本机屏幕全黑、看不到任何东西，
      // 但系统仍在正常合成，远程画面完全不受影响 —— 这才是"人不在电脑前"想要的效果。
      '<div style="display:flex;gap:10px;align-items:center;margin-bottom:12px;flex-wrap:wrap">'
      + '<button id="prvSleep" style="background:#1f2a3a;color:#bcd4ff;border:1px solid #2d4a6e;border-radius:9px;'
      + 'padding:9px 15px;font-size:13px;cursor:pointer">息屏（挡住屏幕）</button>'
      + '<span id="prvSleepMsg" style="font-size:12px;color:#6b7078;flex:1;min-width:160px;line-height:1.6">'
      + '电脑屏幕立刻变成纯黑（<b>什么都看不到</b>，别人看不到你的桌面），同时把背光降到 0；'
      + '电脑照常运行，你手机上的画面和操作完全不受影响。'
      + '会一直保持到你点「恢复亮屏」（最长 8 小时自动恢复）。</span>'
      + '</div>'
      + '<div style="color:#aeb3bb;font-size:12.5px;line-height:1.75">'
      + '下面的「防窥屏」更彻底：电脑本机会被一层锁屏图盖住，屏幕前的人看不到桌面、鼠标点不动；'
      + '<b>你手机上的画面和控制不受影响</b>。<br>'
      + '别的设备再开启不会抢（以先开的为准）；你关掉或断开后自动解除。最长 8 小时自动解除，防止把电脑锁死。'
      + '</div>'
      + '<div style="display:flex;gap:10px;align-items:center;margin-top:12px;flex-wrap:wrap">'
      + '<button id="prvToggle" style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;border-radius:9px;'
      + 'padding:9px 15px;font-size:13px;cursor:pointer">开启防窥屏</button>'
      + '<span id="prvMsg" style="font-size:12.5px;color:#868c96;flex:1;min-width:150px"></span>'
      + '</div>'
      + '<div style="display:flex;gap:10px;align-items:center;margin-top:10px;flex-wrap:wrap">'
      + '<button id="prvImgPick" style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;border-radius:9px;'
      + 'padding:7px 12px;font-size:12.5px;cursor:pointer">自定义锁屏图…</button>'
      + '<button id="prvImgDel" style="background:#2a2d36;color:#ff9d9d;border:1px solid #3a3e4a;border-radius:9px;'
      + 'padding:7px 12px;font-size:12.5px;cursor:pointer">恢复纯黑</button>'
      + '<input type="file" id="prvImgFile" accept="image/png,image/jpeg,image/webp" style="display:none">'
      + '<span id="prvImgMsg" style="font-size:12px;color:#6b7078"></span>'
      + '</div>'
      + '<label style="display:flex;gap:8px;align-items:center;margin-top:10px;color:#c9ccd1;font-size:12.5px;cursor:pointer">'
      + '<input type="checkbox" id="prvLock" checked> 同时锁住电脑前的键盘和鼠标（更彻底，推荐）</label>'
      + '<div style="color:#6b7078;font-size:11px;margin-top:4px">关掉则只拦 Win/Alt+Tab 这类能绕过遮罩的快捷键；手机上的操作始终不受影响。</div>');

    // 离线模式（没有互联网 / 没有 Tailscale）：局域网访问 + 电脑热点 + USB 网络共享
    body += setSection('定时开关机（这台电脑）', powerInner());
    body += setSection('没有网络时（离线模式）',
      '<div id="offBody" style="color:#868c96;font-size:12.5px;line-height:1.7">正在检测…</div>'
      + '<div style="color:#5c6169;font-size:11px;margin-top:8px;line-height:1.6">'
      + '没有互联网、也没装 Tailscale 时：电脑开热点（或手机开热点让电脑连），手机连上同一个网络后打开这里的地址。'
      + '局域网/热点现在用 https（电脑自签证书）：手机第一次打开会提示"不安全"，点「继续/高级→继续」即可。'
      + '这样才是安全上下文，WebCodecs 才可用；如果用 http 地址，会退回「MJPEG 低频」（约 5 帧/秒），明显更卡。'
      + '<br><b style="color:#8fb6ff">USB 直连最快</b>（传大文件首选）：手机用数据线连电脑 → 手机设置里打开「USB 网络共享」→ '
      + '几秒后这里会多出一个标记 USB 的地址，走 USB 带宽（USB 3 通常几十 MB/s，但比 Wi-Fi/热点稳定得多）。'
      + '<br>开启/关闭离线模式会弹一次管理员授权（放行局域网端口），点「是」即可。注意：开关状态会写进本机配置，用完请回到这里关掉。</div>');

    // 诊断导出（给卖家排查：编码参数 + 链路状态 + 最近日志，访问密钥已打码）
    body += setSection('出问题时导出诊断',
      '<div style="color:#aeb3bb;font-size:12.5px;line-height:1.75">画面、声音或连接出问题时，点一下生成一份报告发给作者，就能帮你排查。报告里不会有你的密码。</div>'
      + '<div style="display:flex;gap:10px;align-items:center;margin-top:10px;flex-wrap:wrap">'
      + '<button id="diagBtn" style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;border-radius:9px;'
      + 'padding:9px 14px;font-size:13px;cursor:pointer">导出诊断报告</button>'
      + '<span id="diagMsg" style="font-size:12.5px;color:#868c96"></span></div>');


    // 版本与更新
    body += setSection('版本与更新',
      setKv('当前版本', '<span style="color:#aeb3bb">' + escHtml(ver) + '</span>')
      + '<div style="display:flex;gap:10px;align-items:center;margin-top:11px;flex-wrap:wrap">'
      + '<button id="setCheckUpd" style="background:#2f6feb;color:#fff;border:0;border-radius:9px;'
      + 'padding:9px 15px;font-size:13px;cursor:pointer">检查更新</button>'
      + '<span id="setUpdMsg" style="font-size:12.5px;color:#868c96;flex:1;min-width:120px"></span>'
      + '</div>'
      + '<div id="setUpdBox" style="display:none;margin-top:10px;padding:10px 12px;border-radius:9px;'
      + 'background:#0f1014;border:1px solid #262932;font-size:12.5px;color:#c9ccd1"></div>'
      + installAltHtml(lic));

    // 底部操作
    body += '<div style="display:flex;gap:10px;margin-top:18px;flex-wrap:wrap">'
      + '<button id="setCopyUrl" style="flex:1;min-width:118px;background:#2a2d36;color:#e8eaee;'
      + 'border:1px solid #3a3e4a;border-radius:9px;padding:11px 14px;font-size:13.5px;cursor:pointer">复制完整地址</button>'
      + '<button id="setReload" style="flex:1;min-width:118px;background:#2a2d36;color:#e8eaee;'
      + 'border:1px solid #3a3e4a;border-radius:9px;padding:11px 14px;font-size:13.5px;cursor:pointer">重新连接</button></div>'
      + '<div style="margin-top:11px;color:#5c6169;font-size:11.5px;line-height:1.6">'
      + '完整地址里含访问密钥，只复制给你自己的设备。<br>'
      + '检查更新只在你点按钮时联网一次，产品平时不会主动连接任何服务器。'
      + '</div>';

    // 2026-11-08 UI 改版第 4 批：分页外壳。14 个分区按「常用 / 功能 / 网络 / 关于」过滤，
    // 各分区的内容一律没动，只是在外层加了个页签和显隐开关。
    body = '<div id="setTabs" class="paTabs">'
      + '<button type="button" data-tab="basic" class="on">常用</button>'
      + '<button type="button" data-tab="func">功能</button>'
      + '<button type="button" data-tab="net">网络</button>'
      + '<button type="button" data-tab="apps">应用</button>'
      + '<button type="button" data-tab="about">关于</button>'
      + '</div>' + body;

    const box = openSheet('设置', body, 'setClose');
    try { hevcRowBind(box); } catch (e) { }

    // 页签切换：只切 .setSec[data-tab] 的显隐，卡片内部的元素（含事件绑定）一直活着
    (function bindSetTabs() {
      const tabsEl = box.querySelector('#setTabs');
      if (!tabsEl) return;
      const show = function (key) {
        const secs = box.querySelectorAll('.setSec[data-tab]');
        for (let i = 0; i < secs.length; i++) {
          secs[i].style.display = (secs[i].getAttribute('data-tab') === key) ? '' : 'none';
        }
        const bs = tabsEl.querySelectorAll('button');
        for (let j = 0; j < bs.length; j++) {
          bs[j].classList.toggle('on', bs[j].getAttribute('data-tab') === key);
        }
      };
      tabsEl.addEventListener('click', function (e) {
        const t = e.target;
        const b = (t && t.closest) ? t.closest('button[data-tab]') : null;
        if (b) show(b.getAttribute('data-tab'));
      });
      show('basic');
    })();

    // 个性化 + 许可证粘贴激活的事件绑定（半免费）
    p13nBind(box, lic);
    interfaceBind(box);
    privacyBind(box);
    powerBind(box);
    offlineBind(box);
    // 状态数值开关（与 HUD 共用 localStorage 'hudvis'）
    const hudT = box.querySelector('#hudToggle');
    if (hudT) {
      try { hudT.checked = localStorage.getItem('hudvis') !== '0'; } catch (e) { }
      hudT.addEventListener('change', () => {
        try { localStorage.setItem('hudvis', hudT.checked ? '1' : '0'); } catch (e) { }
        try { if (window.__paHudVis) window.__paHudVis.apply(); } catch (e) { }
      });
    }
    // 诊断导出
    const diagBtn = box.querySelector('#diagBtn');
    if (diagBtn) diagBtn.addEventListener('click', async () => {
      const dm = box.querySelector('#diagMsg');
      diagBtn.disabled = true;
      try {
        // 2026-11-27【F52】：安卓 WebView 不支持 Blob + <a download>，点了没反应。
        // 现在让**电脑端**把诊断包写到桌面，手机上只显示路径（可一键复制）。
        const rs = await fetch("/diagnose?k=" + encodeURIComponent(KEY) + "&save=1", { cache: "no-store" });
        const jo = await rs.json();
        if (jo && jo.ok) {
          const _path = jo.zip || jo.dir || "";
          if (dm) dm.textContent = "已保存到电脑：" + _path;
          try {
            if (navigator.clipboard && _path) { await navigator.clipboard.writeText(_path); if (dm) dm.textContent += "（路径已复制）"; }
          } catch (eC) { }
          try { setNote("诊断包已生成在电脑上：" + _path, 9000); } catch (eN) { }
        } else {
          // 兜底：桌面浏览器仍走下载
          const r2 = await fetch("/diagnose?k=" + encodeURIComponent(KEY), { cache: "no-store" });
          const t2 = await r2.text();
          const a2 = document.createElement("a");
          a2.href = URL.createObjectURL(new Blob([t2], { type: "text/plain;charset=utf-8" }));
          a2.download = "phoneaccess-diagnose.txt";
          document.body.appendChild(a2); a2.click(); a2.remove();
          setTimeout(function () { try { URL.revokeObjectURL(a2.href); } catch (e) { } }, 5000);
          if (dm) dm.textContent = "已导出文本（" + Math.round(t2.length / 1024) + "KB）" + ((jo && jo.error) ? ("；电脑端保存失败：" + jo.error) : "");
        }
      } catch (e) {
        if (dm) dm.textContent = '导出失败：' + (e && e.message);
      }
      diagBtn.disabled = false;
    });
    bindLicencePaste(box);
    // 连接体检（Tailscale）：打开设置时自动检测一次，可手动重测/一键拉起安装包
    tsBind(box);
    // 文本剪贴板：读取/发送
    clipboardBind(box);
    // 小文件传输：上传/列表/下载
    fileBind(box);
    h264QualityBind(box);
    // 网页应用门户（添加 / 开关 / 打开 / 删除）
    webAppsBind(box);
    // 高性能模式（Moonlight）：状态 + 配对
    sunshineBind(box);

    // 复制机器码
    const cc = box.querySelector('#setCopyCode');
    if (cc) cc.addEventListener('click', () => {
      if (copyText(lic.machineCode)) { cc.textContent = '已复制'; setTimeout(() => { cc.textContent = '复制'; }, 1500); }
    });

    // 复制完整地址
    const cu = box.querySelector('#setCopyUrl');
    if (cu) cu.addEventListener('click', () => {
      if (copyText(location.href)) { cu.textContent = '已复制'; setTimeout(() => { cu.textContent = '复制完整地址'; }, 1500); }
    });
    const rl = box.querySelector('#setReload');
    // 2026-11-10：手动重连要连退避标记一起清掉，否则会一直停在 WS 回落路径上。
    if (rl) rl.addEventListener('click', () => {
      try { sessionStorage.removeItem('rtc264OffAt'); } catch (e) { }
      location.reload();
    });

    // 检查更新：客户主动点才发一次请求，平时不联网
    const ck = box.querySelector('#setCheckUpd');
    const msg = box.querySelector('#setUpdMsg');
    const ubox = box.querySelector('#setUpdBox');
    const setMsg = (t, c) => { if (msg) { msg.textContent = t; msg.style.color = c || '#868c96'; } };
    if (ck) ck.addEventListener('click', async () => {
      ck.disabled = true;
      ck.style.opacity = '.65';
      ck.textContent = '检查中…';
      setMsg('');
      if (ubox) { ubox.style.display = 'none'; ubox.innerHTML = ''; }
      let j = null;
      try {
        j = await fetch('/update-check', { cache: 'no-store' }).then((r) => r.json());
      } catch (e) { j = null; }
      ck.disabled = false;
      ck.style.opacity = '1';
      ck.textContent = '检查更新';
      if (!j) { setMsg('检查没成功，稍后再试', '#ff6b6b'); return; }
      if (j.error) {
        setMsg('检查更新失败', '#ff6b6b');
        if (ubox) {
          const alt = (j.mirrorPage || j.giteePage || j.githubPage) ? j : (lic.download || null);
          ubox.style.display = 'block';
          ubox.innerHTML = '<div style="color:#ff6b6b">' + escHtml(j.error) + '</div>'
            + '<div style="color:#868c96;margin-top:8px">不影响使用：当前版本照常能用。想装新版就走下面这些手动下载。</div>'
            + dlLinksHtml(alt, true);
        }
        return;
      }
      if (!j.configured) {
        setMsg('还没配置更新源', '#ffb454');
        if (ubox) {
          ubox.style.display = 'block';
          ubox.innerHTML = '当前版本 <b style="color:#e8eaee">' + escHtml(j.current || ver) + '</b>。<br>'
            + '需要新版时联系卖家拿安装包，双击安装即可——<b style="color:#8CE68C">配置和许可证都会保留</b>。'
            + dlLinksHtml(lic.download || null, true);
        }
        return;
      }
      if (j.hasUpdate) {
        setMsg('有新版本', '#8CE68C');
        if (ubox) {
          const hasDl = !!j.downloadUrl;
          ubox.style.display = 'block';
          ubox.innerHTML = '<div style="color:#8CE68C;font-weight:600;margin-bottom:6px">新版本 '
            + escHtml(j.latest) + '（当前 ' + escHtml(j.current) + '）</div>'
            + (j.notes ? '<div style="margin-bottom:8px;white-space:pre-wrap">' + escHtml(j.notes) + '</div>' : '')
            + '<div style="color:#868c96;margin-bottom:10px">安装新版不会丢配置和许可证。</div>'
            + (hasDl
              ? '<div id="updProgWrap" style="display:none;margin:0 0 8px">'
                  + '<div style="height:6px;background:#0f1014;border:1px solid #262932;border-radius:5px;overflow:hidden">'
                  + '<div id="updBar" style="height:100%;width:0;background:#8CE68C;transition:width .25s"></div></div>'
                  + '<div id="updProg" style="color:#868c96;margin-top:6px;font-size:12px"></div></div>'
                + '<button id="updGo" data-label="' + escHtml(j.downloadLabel || (j.mirror ? '国内镜像下载' : '下载并安装')) + '" style="background:#2f6b3a;color:#e8eaee;border:0;border-radius:9px;padding:9px 16px;font-size:13px;cursor:pointer">'
                + escHtml(j.downloadLabel || (j.mirror ? '国内镜像下载' : '下载并安装')) + '</button>'
                + (j.fallbackUrl ? ' <button id="updGo2" data-label="' + escHtml(j.fallbackLabel || '改用 GitHub 下载') + '" style="background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;border-radius:9px;padding:9px 14px;font-size:13px;cursor:pointer">'
                  + escHtml(j.fallbackLabel || '改用 GitHub 下载') + '</button>' : '')
                + '<div id="updGoMsg" style="color:#868c96;margin-top:8px;font-size:12px"></div>'
                + '<div style="margin-top:10px;color:#6b7078;font-size:11.5px;line-height:1.7">'
                + '默认走国内源（Gitee），下不动再换 GitHub 或网盘。<br>'
                + '<a href="' + escHtml(j.pageUrl || '#') + '" target="_blank" rel="noreferrer" style="color:#8fb6ff">打开发布页</a>'
                + ' · <a id="updCopy" href="#" style="color:#8fb6ff">复制下载地址</a>'
                + '</div>'
                + dlLinksHtml(j, true)
              : '<div style="color:#868c96">这次发布没有附安装包，去发布页手动下载：'
                + escHtml(j.pageUrl || '') + '</div>');
          const go = ubox.querySelector('#updGo');
          const go2 = ubox.querySelector('#updGo2');
          const m = ubox.querySelector('#updGoMsg');
          const bar = ubox.querySelector('#updBar');
          const prog = ubox.querySelector('#updProg');
          const wrap = ubox.querySelector('#updProgWrap');
          let pollTimer = 0;
          const stopPoll = () => { if (pollTimer) { clearInterval(pollTimer); pollTimer = 0; } };
          const fmtMb = (n) => (Number(n) / 1024 / 1024).toFixed(1) + ' MB';
          const poll = async () => {
            try {
              const p = await fetch('/update-progress?_=' + Date.now(), { cache: 'no-store' }).then((x) => x.json());
              if (!prog) return;
              if (p.phase === 'connecting') prog.textContent = '正在连接下载服务器…（20 秒没响应会自动失败）';
              else if (p.phase === 'downloading') {
                const pct = p.total ? p.pct : 0;
                if (bar) bar.style.width = (p.total ? pct : 5) + '%';
                prog.textContent = '已下载 ' + fmtMb(p.bytes) + (p.total ? ' / ' + fmtMb(p.total) + '（' + pct + '%）' : '')
                  + (p.speedKB ? ' · ' + (p.speedKB / 1024).toFixed(1) + ' MB/s' : '')
                  + (p.total && p.speedKB ? ' · 预计还需 ' + Math.max(1, Math.round((p.total - p.bytes) / (p.speedKB * 1024) / 60)) + ' 分钟' : '')
                  + (p.idleSec > 6 ? ' · 已 ' + p.idleSec + ' 秒没新数据…' : '');
              } else if (p.phase === 'done') prog.textContent = '下载完成，正在打开安装程序…';
              else if (p.phase === 'error') prog.textContent = p.error || '下载失败';
            } catch (e) { }
          };
          const start = async (url, btn) => {
            if (!url) return;
            if (wrap) wrap.style.display = 'block';
            if (bar) bar.style.width = '2%';
            if (prog) prog.textContent = '正在连接下载服务器…';
            if (m) m.textContent = '';
            [go, go2].forEach((b) => { if (b) { b.disabled = true; b.style.opacity = '.6'; } });
            if (btn) btn.textContent = '下载中…';
            stopPoll();
            pollTimer = setInterval(poll, 1000);
            poll();
            let r = null;
            try {
              r = await fetch('/update-install', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ url: url, sha256: j.sha256 || '' })
              }).then((x) => x.json());
            } catch (e) { r = null; }
            stopPoll();
            poll();
            [go, go2].forEach((b) => { if (b) { b.disabled = false; b.style.opacity = '1'; } });
            if (btn) btn.textContent = btn.dataset.label || '下载并安装';
            if (m) {
              m.style.color = (r && r.ok) ? '#8CE58C' : '#ff6b6b';
              m.textContent = (r && r.message) || '下载没成功：可以重试、改用另一个源，或用上方的网盘手动下载。';
            }
            if (r && r.ok && bar) bar.style.width = '100%';
          };
          if (go) go.addEventListener('click', () => start(j.downloadUrl, go));
          if (go2) go2.addEventListener('click', () => start(j.fallbackUrl, go2));
          const cp = ubox.querySelector('#updCopy');
          if (cp) cp.addEventListener('click', (ev) => {
            ev.preventDefault();
            if (copyText(j.downloadUrl || '')) {
              cp.textContent = '已复制';
              setTimeout(() => { cp.textContent = '复制下载地址'; }, 1500);
            }
          });
        }
      } else {
        setMsg('已是最新版本', '#8CE68C');
        if (ubox) {
          ubox.style.display = 'block';
          ubox.innerHTML = '当前 ' + escHtml(j.current) + '，没有更新的版本。'
            + '<div style="color:#6b7078;margin-top:6px;font-size:11.5px">想重装、或给另一台电脑装，用下面的安装备选。</div>'
            + dlLinksHtml((j.mirrorPage || j.giteePage || j.githubPage) ? j : (lic.download || null), true);
        }
      }
    });
  }


  // 套餐面板（2026-10-30）：三档价格的卡片页。内容全部来自 product.config.json 的 plans，
  // 卖家改价/改文案不用改代码；每张卡下方统一给收款码与联系方式（复用支持面板的渲染）。
  function openPlans(lic) {
    const plans = (lic && lic.plans) || {};
    const items = Array.isArray(plans.items) ? plans.items : [];
    let body = '';
    if (plans.note) {
      body += '<div style="color:#8b9098;font-size:13px;margin-bottom:10px">' + escHtml(plans.note) + '</div>';
    }
    items.forEach((p) => {
      const hl = !!p.highlight;
      const feats = (p.features || []).map((f) => '<li style="margin:3px 0">' + escHtml(f) + '</li>').join('');
      body += '<div style="border:1px solid ' + (hl ? '#3f7a4a' : '#2c2f38') + ';border-radius:12px;'
        + 'padding:13px 14px;margin-bottom:10px;background:' + (hl ? 'rgba(47,107,58,.16)' : '#1a1c22') + '">'
        + '<div style="display:flex;align-items:baseline;justify-content:space-between;gap:8px;flex-wrap:wrap">'
        + '<div style="font-size:15px;font-weight:600;color:' + (hl ? '#8CE68C' : '#e8eaee') + '">'
        + escHtml(p.name || '') + '</div>'
        + (p.tag ? '<span style="font-size:11px;color:' + (hl ? '#8CE68C' : '#868c96')
          + ';border:1px solid currentColor;border-radius:20px;padding:1px 8px">' + escHtml(p.tag) + '</span>' : '')
        + '</div>'
        + '<div style="margin:6px 0 2px"><span style="font-size:22px;font-weight:700;color:#e8eaee">'
        + escHtml(p.price || '') + '</span><span style="font-size:12px;color:#868c96;margin-left:6px">'
        + escHtml(p.unit || '') + '</span></div>'
        + (feats ? '<ul style="margin:8px 0 0;padding-left:18px;color:#aeb3bb;font-size:13px;line-height:1.65">'
          + feats + '</ul>' : '')
        + (p.small ? '<div style="margin-top:8px;color:#6b7078;font-size:11.5px">' + escHtml(p.small) + '</div>' : '')
        + '</div>';
    });
    body += '<div style="color:#868c96;font-size:12px;line-height:1.75;margin-top:4px">'
      + '· 完全免费：不用许可证、没有广告、不用注册账号<br>'
      + '· 只有需要按你的环境定制（多机位 / 批处理 / 特定软件适配）时，才走右边的「定制」<br>'
      + '· 换电脑时把机器码记下来，能用它找回自己的设置</div>'
      + '<div style="margin-top:10px">' + supportHtml(lic, true) + '</div>';
    openSheet(plans.title || '完全免费', body, 'plClose');
  }
  function openSupport(lic) {
    // 2026-11-06 免费化：这个面板原来叫「支持 / 购买」，展示专业版/试用/收款码/联系方式。
    // 现在只讲「这是什么 + 完全免费能做什么」+ 机器码（换机找回设置用）+ 分享。
    const title = (lic.support && lic.support.title) ? lic.support.title : '关于';
    const body = '<div style="color:#8CE58C;font-size:16px;font-weight:600;margin-bottom:8px">完全免费</div>'
      + '<div style="color:#aeb3bb;font-size:12.5px;line-height:1.9">'
      + '· 画面 / 触控 / 声音 / 文本剪贴板 / 大文件传输，全部功能都能用<br>'
      + '· 高清 1920 与超清 2560 都不限时；多台设备同时观看，不限台数<br>'
      + '· 无广告、不用注册账号、没有试用期倒计时<br>'
      + '· 个性化（主题 / 光标形状）和同时观看台数都不再有门槛</div>'
      // 2026-11-10：这一版改动很大（花屏 / 黑屏等待 / 音画不同步 / 弱机器保护），
      // 在「关于」里直接告诉用户修好了什么，比让他去猜"是不是缓存还是老样子"有用得多。
      + '<div style="margin:13px 0 0;padding:11px 13px;border-radius:10px;background:#14151a;'
      + 'border:1px solid #24262e;color:#aeb3bb;font-size:12px;line-height:1.8">'
      + '<span style="color:#8CE58C;font-weight:600">这一版（1.0.21）修好了</span><br>'
      + '· 全屏 / 最小化窗口时偶尔「花一下」——找到真因并修掉了<br>'
      + '· 切「清晰」以前要黑等好几秒，现在几乎立刻出画面<br>'
      + '· 声音越听越不同步（几分钟偏一点、突然跳一下）——现在会一直对齐<br>'
      + '· 弱电脑一开清晰就黑屏——现在自动识别，按设备能力降档，保证有画面<br>'
      + '· 240fps 下偶发黑屏、解码队列越拖越卡——都已修'
      + '</div>'
      + machineCodeHtml(lic)
      + (lic.licensed
        ? '<div style="color:#6b7078;font-size:11.5px;margin-top:10px">这台电脑已经装好许可证（可选项）。</div>'
        : '<div style="color:#6b7078;font-size:11.5px;margin-top:10px">许可证是可选项：不装不影响任何功能；需要时在「设置 → 许可证」里粘贴。</div>')
      + '<div style="margin-top:16px">' + supportHtml(lic, true) + '</div>'
      + biliBlockHtml(lic)
      + '<div style="color:#4f5561;font-size:10.5px;margin-top:14px">页面版本 ' + PA_PAGE_VER
      + '（如果你刚更新过电脑端却还看到老问题，多半是手机缓存了旧页面：下拉刷新或「清除缓存」一次）</div>'
      + shareBlockHtml(lic);
    const box = openSheet(title, body, 'spClose');
    const cp = box.querySelector('#licCopy');
    if (cp) cp.addEventListener('click', () => {
      if (copyText(lic.machineCode)) { cp.textContent = '已复制'; setTimeout(() => { cp.textContent = '复制'; }, 1500); }
    });
    // 分享给朋友：复制文案 / 系统分享（不支持 navigator.share 的环境自动退回复制）
    const shareTextEl = box.querySelector('#shareText');
    const shareText = () => (shareTextEl ? shareTextEl.textContent : '');
    const sc = box.querySelector('#shareCopy');
    if (sc) sc.addEventListener('click', () => {
      if (copyText(shareText())) {
        sc.textContent = '已复制';
        setTimeout(() => { sc.textContent = '复制分享文案'; }, 1500);
      } else {
        sc.textContent = '复制失败：长按上面文字手动复制';
      }
    });
    const ss = box.querySelector('#shareSend');
    if (ss) ss.addEventListener('click', async () => {
      try {
        await navigator.share({ title: (lic.share && lic.share.title) || '轻屏', text: shareText() });
      } catch (e) {
        if (copyText(shareText())) {
          ss.textContent = '已复制';
          setTimeout(() => { ss.textContent = '用系统分享…'; }, 1500);
        }
      }
    });
  }

  function bottomButtons(lic) {
    const wrap = document.createElement('div');
    wrap.id = 'paBtns';
    // 2026-11-08 UI 改版第 3 批补充：原来这三个圆按钮 fixed 在右下角，和缩放浮层、
    // 工具条把手挤成一竖列（用户横屏截图里"最右边一堆东西"）。
    // 现在 display:contents 让它们直接变成「更多」抽屉里的三个格子，右侧彻底清空。
    wrap.style.cssText = 'display:contents';
    const gear = makeBtn('paGear', ICON_GEAR, '设置');
    wrap.appendChild(gear);
    // 套餐按钮（2026-10-30 加）：三种方案写在这里，价格由 product.config.json 的 plans 提供，
    // 卖家改价格/改文案不用改代码。plans.enabled=false 就整个隐藏。
    const plans = lic.plans || null;
    const showPlans = !!(plans && plans.enabled !== false && Array.isArray(plans.items) && plans.items.length);
    let priceBtn = null;
    if (showPlans) {
      priceBtn = makeBtn('paPlans', ICON_PRICE, (plans.title || '套餐'));
      wrap.appendChild(priceBtn);
    }
    // 支持按钮：卖家可以在 product.config.json 里用 support.enabled=false 整体关掉
    const showSupport = !(lic.support && lic.support.enabled === false);
    let heart = null;
    if (showSupport) {
      heart = makeBtn('paSupport', ICON_HEART, ((lic.support && lic.support.title) || '关于'));
      wrap.appendChild(heart);
    }
    // 塞进抽屉的功能网格（#paSheet .paGrid），没有就退回 body 免得整块消失
    const grid = document.querySelector('#paSheet .paGrid');
    (grid || document.body).appendChild(wrap);
    // 抽屉里只有图标认不出来，给每个格子补一行小字。
    // 注意：makeBtn 写的是 inline 样式（圆形 34px），外部 CSS 压不过它，
    // 所以这里必须直接改 inline，否则它们在网格里还是三个小圆点挤成一团。
    // 2026-11-18（用户：手机上"每一个按钮大小都不一样"）：原来这里 height 写死 46px、
    // 字体写死 10.5px，而网格里的其它按钮是 clamp(30px,7.2vh,46px) —— 手机上一个是 30px、
    // 一个是 46px，并排就明显不齐。现在两边用同一套 clamp。
    [gear, priceBtn, heart].forEach(function (b) {
      if (!b) return;
      b.style.cssText = 'width:auto;min-width:0;height:clamp(30px,7.2vh,46px);'
        + 'border-radius:clamp(9px,1.5vh,14px);padding:0 clamp(3px,1vw,4px);'
        + 'display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;'
        + 'background:#1A1D25;border:1px solid rgba(255,255,255,.07);color:#C6CCD4;'
        + 'box-shadow:none;backdrop-filter:none;-webkit-backdrop-filter:none;cursor:pointer';
      const s = document.createElement('span');
      s.style.cssText = 'font-size:clamp(9px,1.3vh,10.5px);line-height:1;color:#A8B0BA';
      s.textContent = (b.id === 'paPlans') ? '套餐' : b.title;
      b.appendChild(s);
    });
    // 用最新的许可证信息而不是页面加载时那一份：页面可能开着跨过许可证到期，
    // 30 秒轮询会更新 window.__paLic，弹层每次都读最新的才不会显示过期状态。
    const latest = () => (window.__paLic || lic);
    gear.addEventListener('click', () => openSettings(latest()));
    if (priceBtn) priceBtn.addEventListener('click', () => openPlans(latest()));
    if (heart) heart.addEventListener('click', () => openSupport(latest()));
  }

  // 个性化锁定项点击"看看怎么解锁"时打开支持面板
  window.__paOpenSupport = (lic2) => openSupport(lic2 || window.__paLic || {});

  readLicence().then((lic) => {
    if (!lic) return;
    // 半免费（2026-10-29 起）：未授权不再整屏遮罩——基本功能全部可用。
    // 免费模式的限制：超清每天 1 小时（服务端出图强制）+ 个性化锁定（页面侧）。
    window.__paLic = lic;
    try { window.__paP13n.applyAll(true); } catch (e) { }
    bottomButtons(lic);
    if (false) {   // 2026-11-06 免费化：不再因未授权回落默认外观
      let noted = false;
      try { noted = !!sessionStorage.getItem('paFreeNoted'); sessionStorage.setItem('paFreeNoted', '1'); } catch (e) { }
      if (!noted) setTimeout(() => setNote('当前为免费版：超清每天 1 小时 · 个性化锁定。点右下角齿轮看详情或粘贴许可证', 9000), 1500);
    }
    // 低频轮询许可证状态：客户"放许可证文件/在另一台设备粘贴"后，本页不用刷新也能解锁
    setInterval(() => {
      readLicence().then((j) => {
        if (!j) return;
        const was = !!(window.__paLic && window.__paLic.usable);
        window.__paLic = j;
        if (!!j.usable !== was) {
          try { window.__paP13n.applyAll(true); } catch (e) { }
          if (j.usable) setNote('许可证已生效：超清不限时长 · 外观全开', 6000);
        }
      }).catch(() => { });
    }, 30000);
  }).catch(() => { /* 拿不到许可证信息时不打扰用户：画面照常能看，个性化保持默认 */ });

  // ===== 实验层（2026-11-07，?exp=...；不带参数时整段不执行）=================
  // 约束：这一段只能"新增"，不修改上面任何逻辑。所有异常都在内部吃掉，
  // 最坏情况是实验功能不出现，绝不影响画面、输入、音频。
  // 注意：整页是 String.raw 模板，所以这段代码里不能出现反引号和美元花括号。
  // 每个形状自带 viewBox 尺寸 w/h，热点 hx/hy 用的是**viewBox 内坐标**。
  // 2026-11-07 两次修正：
  //   ① 原来所有形状共用 16x16，而箭头路径画到 y=19.6 —— 底部被裁掉，看到的是个缺了尾巴的怪箭头；
  //   ② 用户实拍了自己电脑上的真实光标发过来对比：真实 Windows 光标是 32px 位图上的**瘦长**箭头
  //      （宽高比约 0.6），黑边只有 1px。上一版 0.73 宽 + 描边 1.1，看着又胖又假，所以按照片重画。
  var EXP_SHAPES = {
    arrow:    { w: 14, h: 19, hx: 1, hy: 1, s: '<path d="M1 1 L1 17.4 L5.3 13.4 L8.1 18.2 L10.5 17.3 L7.8 11.6 L13.4 11.6 Z" fill="#fff" stroke="#000" stroke-width="1" stroke-linejoin="round"/>' },
    ibeam:    { w: 10, h: 18, hx: 5, hy: 9, s: '<path d="M1.2 1.4 H8.8 M5 1.4 V16.6 M1.2 16.6 H8.8" fill="none" stroke="#000" stroke-width="2.6" stroke-linecap="round"/><path d="M1.2 1.4 H8.8 M5 1.4 V16.6 M1.2 16.6 H8.8" fill="none" stroke="#fff" stroke-width="0.95" stroke-linecap="round"/>' },
    hand:     { w: 15, h: 20, hx: 3.4, hy: 1.5, s: '<path d="M3.4 9.6 V3.6 M7.2 9.6 V2.6 M11 9.6 V4.4" fill="none" stroke="#000" stroke-width="2.6" stroke-linecap="round"/><path d="M3.4 9.6 V14 C3.4 17.1 5.7 19 8 19 C10.4 19 12.7 17.1 12.7 14 V9.6" fill="none" stroke="#000" stroke-width="2.6" stroke-linecap="round"/><path d="M3.4 9.6 V3.6 M7.2 9.6 V2.6 M11 9.6 V4.4" fill="none" stroke="#fff" stroke-width="0.95" stroke-linecap="round"/><path d="M3.4 9.6 V14 C3.4 17.1 5.7 19 8 19 C10.4 19 12.7 17.1 12.7 14 V9.6" fill="none" stroke="#fff" stroke-width="0.95" stroke-linecap="round"/>' },
    wait:     { w: 16, h: 16, hx: 8, hy: 8, s: '<circle cx="8" cy="8" r="6.4" fill="#fff" stroke="#000" stroke-width="1"/><path d="M8 4.2 V8 L11 9.8" fill="none" stroke="#000" stroke-width="1.4" stroke-linecap="round"/>' },
    progress: { w: 17, h: 24, hx: 1, hy: 1, s: '<path d="M1 1 L1 17.4 L5.3 13.4 L8.1 18.2 L10.5 17.3 L7.8 11.6 L13.4 11.6 Z" fill="#fff" stroke="#000" stroke-width="1" stroke-linejoin="round"/><circle cx="14" cy="5" r="3.3" fill="#fff" stroke="#000" stroke-width="1"/><path d="M14 3 V5 L15.3 5.9" fill="none" stroke="#000" stroke-width="1.1"/>' },
    cross:    { w: 16, h: 16, hx: 8, hy: 8, s: '<path d="M8 1 V15 M1 8 H15" stroke="#000" stroke-width="2" stroke-linecap="round"/><path d="M8 1 V15 M1 8 H15" stroke="#fff" stroke-width="0.85" stroke-linecap="round"/>' },
    sizeall:  { w: 16, h: 16, hx: 8, hy: 8, s: '<path d="M8 1.2 V14.8 M1.2 8 H14.8" stroke="#000" stroke-width="2" stroke-linecap="round"/><path d="M8 1.2 V14.8 M1.2 8 H14.8" stroke="#fff" stroke-width="0.85" stroke-linecap="round"/><path d="M8 0.6 L10.4 3.6 H5.6 Z M8 15.4 L10.4 12.4 H5.6 Z M0.6 8 L3.6 5.6 V10.4 Z M15.4 8 L12.4 5.6 V10.4 Z" fill="#fff" stroke="#000" stroke-width="1" stroke-linejoin="round"/>' },
    sizewe:   { w: 16, h: 16, hx: 8, hy: 8, s: '<path d="M1 8 H15 M1 8 L4.2 4.8 M1 8 L4.2 11.2 M15 8 L11.8 4.8 M15 8 L11.8 11.2" fill="none" stroke="#000" stroke-width="2.2" stroke-linecap="round"/><path d="M1 8 H15 M1 8 L4.2 4.8 M1 8 L4.2 11.2 M15 8 L11.8 4.8 M15 8 L11.8 11.2" fill="none" stroke="#fff" stroke-width="0.9" stroke-linecap="round"/>' },
    sizens:   { w: 16, h: 16, hx: 8, hy: 8, s: '<path d="M8 1 V15 M8 1 L4.8 4.2 M8 1 L11.2 4.2 M8 15 L4.8 11.8 M8 15 L11.2 11.8" fill="none" stroke="#000" stroke-width="2.2" stroke-linecap="round"/><path d="M8 1 V15 M8 1 L4.8 4.2 M8 1 L11.2 4.2 M8 15 L4.8 11.8 M8 15 L11.2 11.8" fill="none" stroke="#fff" stroke-width="0.9" stroke-linecap="round"/>' },
    no:       { w: 16, h: 16, hx: 8, hy: 8, s: '<circle cx="8" cy="8" r="6.3" fill="#fff" stroke="#000" stroke-width="1.1"/><path d="M4.1 4.1 L11.9 11.9" stroke="#d00" stroke-width="2" stroke-linecap="round"/>' },
    help:     { w: 17, h: 24, hx: 1, hy: 1, s: '<path d="M1 1 L1 17.4 L5.3 13.4 L8.1 18.2 L10.5 17.3 L7.8 11.6 L13.4 11.6 Z" fill="#fff" stroke="#000" stroke-width="1" stroke-linejoin="round"/><text x="11.6" y="7.6" font-size="8" font-weight="700" font-family="sans-serif" fill="#1546d8">?</text>' },
    uparrow:  { w: 13, h: 18, hx: 6.5, hy: 1, s: '<path d="M6.5 1 L12 7.4 H9 V16 H4 V7.4 H1 Z" fill="#fff" stroke="#000" stroke-width="1" stroke-linejoin="round"/>' }
  };
  function expShape(s) {
    if (EXP_SHAPES[s]) return EXP_SHAPES[s];
    if (s === 'sizenwse' || s === 'sizenesw') return EXP_SHAPES.sizeall;
    return EXP_SHAPES.arrow;
  }

  // E1：电脑真实光标。采集端 draw_mouse=0，视频里没有光标，这里靠 /ws-exp
  // 拿 {x,y,s,v}（屏幕物理像素），用 toPage() 换算成页面坐标后本地画一个。
  // 坐标换算必须复用 toPage —— 另写一套就会重演 2026-11-06 的触屏偏移事故。
  function expCursorStart() {
    var el = document.createElement('div');
    el.id = 'expCursor';
    el.style.cssText = 'position:fixed;left:0;top:0;pointer-events:none;z-index:9998;'
      + 'display:none;will-change:transform;background-repeat:no-repeat;';
    document.body.appendChild(el);

    var st = { rx: 0, ry: 0, tx: 0, ty: 0, x: 0, y: 0, hx: 1, hy: 1, k: 1, shape: '', shown: false, raf: 0, fails: 0, vis: true, got: false, cw: 0, ch: 0, chx: 0, chy: 0, hxr: 0, hyr: 0, pw: 0, ph: 0, imgs: {} };
    window.__paCurImgs = st.imgs;

    // 尺寸（2026-11-07 第三版，按用户实机反馈重定）：
    // 真实光标在 2560 宽的屏幕上占 32px（1.25%）。手机上按真实比例只剩 4~5px，根本看不见，
    // 所以放到约 2.7 倍：clamp(画面宽度 × 3.4%, 14, 26) CSS px。
    //
    // 2026-11-07 第三修：画面放大时**温和跟随**（缩放倍数的 0.35 次方）。
    //   完全不跟（上一版）：放大 2 倍后光标相对画面只剩一半大，用户反馈「自适应出问题」；
    //   线性跟：放大 4 倍光标变 106px，占半个屏幕，更糟。
    //   0.35 次方：scale 2→1.27 倍、4→1.62 倍、8→2.06 倍，放大看得清又不喧宾夺主。
    // 2026-11-07 第四版：按**系统光标的真实像素尺寸和热点**画，位置用本地预测、直接写 transform（不等下一帧）
    var MIN_PX = 10;      // 再真实也不能小到看不见
    var MAX_PX = 46;      // 也不至于糊住半个屏幕
    var BOOST = 1.2;      // 真实比例在手机上偏小，放大一点更实用
    function cssScale() {
      // 屏幕像素 → 页面 CSS 像素 的换算比例（含画面缩放/旋转）
      try {
        var a0 = toPage(0, 0), a1 = toPage(1000, 0);
        var w = Math.abs(a1.x - a0.x) / 1000;
        if (w > 0 && isFinite(w)) return w;
      } catch (e) { }
      return 0;
    }
    function drawnSize() {
      // 有真实尺寸就按真实比例算；没有就退回旧的启发式（保证任何情况下都能显示）
      if (st.cw > 0 && st.ch > 0) {
        var sc = cssScale() || 1;
        var w = st.cw * sc * BOOST;
        w = Math.max(MIN_PX, Math.min(MAX_PX, w));
        return { w: w, h: w * (st.ch / st.cw) };
      }
      var ww = 0;
      try { ww = stage.getBoundingClientRect().width; } catch (e) { ww = 0; }
      var px = ww > 0 ? Math.min(22, Math.max(11, ww * 0.028)) : 14;
      return { w: px, h: px };
    }
    function paint(s) {
      var d = expShape(s);
      var sz = drawnSize();
      // 真实热点（像素）归一化；没有真实数据就用形状自带的
      var hxr = (st.cw > 0 && st.cw > 0) ? (st.chx / st.cw) : (d.hx / d.w);
      var hyr = (st.ch > 0) ? (st.chy / st.ch) : (d.hy / d.h);
      st.hxr = Math.max(0, Math.min(1, hxr));
      st.hyr = Math.max(0, Math.min(1, hyr));
      st.pw = sz.w; st.ph = sz.h; st.k = sz.w;
      el.style.width = Math.round(sz.w) + 'px';
      el.style.height = Math.round(sz.h) + 'px';
      el.style.backgroundSize = Math.round(sz.w) + 'px ' + Math.round(sz.h) + 'px';
      var real = st.imgs[s] || '';
      if (real) {
        // 真实系统光标位图（PNG）。这是 Windows 自己的像素，外形/明暗/阴影都和电脑上一致
        el.style.backgroundImage = 'url("data:image/png;base64,' + real + '")';
        // 2026-11-21（用户两轮反馈"很多倒钩"）：**最近邻是倒钩的来源** —— 48px 位图被页面缩到
        // 约 26~39px（drawnSize），最近邻在斜边上会留下大小不一的台阶（截图可见锯齿箭头）。
        // 真实位图本身已经是系统原像素（彩色=双底色反解、单色=4×超采样），
        // 这里交给浏览器做双线性缩放 → 边缘自然抗锯齿，看起来就是"系统光标缩小版"。
        el.style.imageRendering = 'auto';
      } else {
        var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + d.w + '" height="' + d.h + '" viewBox="0 0 ' + d.w + ' ' + d.h + '">' + d.s + '</svg>';
        el.style.backgroundImage = 'url("data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg) + ')';
      }
    }
    function show(on) {
      // 2026-11-26【C】：有物理指针（电脑浏览器 / 外接鼠标）→ 不画远程光标，只留本机光标
      try {
        if (on && (IS_DESKTOP || document.body.classList.contains('ext-mouse'))) on = false;
      } catch (e0) { }
      if (st.shown === on) return;
      st.shown = on;
      el.style.display = on ? 'block' : 'none';
    }
    // 同步落位：鼠标/外接鼠标移动时立刻写 transform，不等 rAF（这是"拖泥带水"的直接来源）
    function placeNow(px, py) {
      st.x = px; st.y = py;
      el.style.transform = 'translate3d(' + (px - st.hxr * st.pw).toFixed(1) + 'px,'
        + (py - st.hyr * st.ph).toFixed(1) + 'px,0)';
    }
    var lastLocalMouseAt = 0;
    window.__paCurLocal = function (sx, sy) {
      st.rx = sx; st.ry = sy; st.got = true; st.vis = true; st.snap = true;
      lastLocalMouseAt = Date.now();
      try {
        var p0 = toPage(sx, sy);
        if (p0 && isFinite(p0.x) && isFinite(p0.y)) {
          if (!st.pw) paint(st.shape || 'arrow');
          placeNow(p0.x, p0.y);
          if (st.vis) show(true);
        }
      } catch (e) { }
      if (!st.raf) frame();
    };
    // 2026-11-22 深夜（用户：UU 更顺）：游戏模式（相对位移）本地预测光标。
    // 依据 = **已经发给电脑的同一组 mm 增量**（电脑端按 SendInput 相对移动处理），
    // 所以预测不需要猜 —— 唯一误差来自 Windows 的指针加速（实际位移 ≠ 请求增量）。
    // 校正：/ws-exp 的 {t:"cur"}（约 50Hz）回传真实位置；偏差大就吸附，偏差小就平滑跟随。
    window.__paCurPredictN = 0;
    // 2026-11-22：预测可一键关闭（localStorage.paPredOff=1 或地址加 ?nopred=1），
    // 出问题时不用等新包：页面控制台执行 localStorage.setItem('paPredOff','1') 再刷新即可。
    try {
      // 2026-11-22 深夜（用户实测：慢慢移动也闪，比之前更差）→ **默认关闭**，改成 opt-in：
      //   要试预测：localStorage.setItem('paPredOn','1') 或地址加 ?pred=1
      //   之前"慢慢移动不闪"的状态 = 预测关闭 + 跟随服务器回传，所以这里默认回到那个状态。
      window.__paPredOff = !((localStorage.getItem('paPredOn') === '1')
        || /[?&]pred=1/.test(location.search));
    } catch (e0) { window.__paPredOff = false; }
    window.__paCurPredict = function (dxScreen, dyScreen) {
      try {
        if (window.__paPredOff) return;
        if (!st.got || !st.vis) return;                 // 还没拿到过真实位置：先等一次回传
        if (!window.__paExp || !window.__paExp.real) return;
        st.rx += Number(dxScreen) || 0;
        st.ry += Number(dyScreen) || 0;
        // 边界保护：预测不能跑出采集画面（真实光标被屏幕边缘卡住时，预测会一路飘出去）
        try {
          var _vs = videoSourceSize();
          if (_vs && _vs.w > 10 && _vs.h > 10) {
            if (st.rx < 0) st.rx = 0; else if (st.rx > _vs.w - 1) st.rx = _vs.w - 1;
            if (st.ry < 0) st.ry = 0; else if (st.ry > _vs.h - 1) st.ry = _vs.h - 1;
          }
        } catch (e9) { }
        lastLocalMouseAt = Date.now();
        window.__paCurPredictN++;
        var p0 = toPage(st.rx, st.ry);
        if (p0 && isFinite(p0.x) && isFinite(p0.y)) {
          if (!st.pw) paint(st.shape || 'arrow');
          placeNow(p0.x, p0.y);
          if (st.vis) show(true);
        }
        if (!st.raf) frame();
      } catch (e) { }
    };
    function frame() {
      st.raf = requestAnimationFrame(frame);
      if (!st.got || !st.vis) { show(false); return; }
      if (!window.__paExp || !window.__paExp.real) { show(false); return; }   // 只有 real 模式才画真光标
      var vs;
      try { vs = videoSourceSize(); } catch (e) { return; }
      if (!vs || vs.w < 100 || vs.h < 100) { show(false); return; }   // 画面还没就绪
      var p;
      try { p = toPage(st.rx, st.ry); } catch (e) { return; }
      if (!p || !isFinite(p.x) || !isFinite(p.y)) { show(false); return; }
      // 尺寸随窗口/缩放变化时才重画（每帧比对一次，代价很小）
      var want = drawnSize();
      if (!st.pw || Math.abs(want.w - st.pw) > 0.5) paint(st.shape || 'arrow');
      if (!st.shown) { st.x = p.x; st.y = p.y; }
      // 2026-11-22 深夜：光标回传现在 ~85-224Hz（注入器主动推 + 事件驱动转发），
      // 已经比页面刷新还密，所以取消缓动、直接落位 —— 缓动在低频率下会变成「跳一下再滑」。
      // 2026-11-22 深夜（中和版）：平滑系数按实际更新间隔自适应 ——
      //   更新密（<=15ms）→ 直接落位；15~30ms → 轻度补间；>30ms（弱网/管道回退）→ 较强补间。
      var _kk;
      if (st.snap) { _kk = 1; st.snap = false; }
      else if (!st.dtEma) _kk = 1;
      else _kk = st.dtEma <= 15 ? 1 : (st.dtEma <= 30 ? 0.9 : 0.65);
      var kk = _kk;
      var dx = p.x - st.x, dy = p.y - st.y;
      if (Math.abs(dx) < 0.4 && Math.abs(dy) < 0.4) { st.x = p.x; st.y = p.y; }
      else { st.x += dx * kk; st.y += dy * kk; }
      el.style.transform = 'translate3d(' + (st.x - st.hxr * st.pw).toFixed(1) + 'px,'
        + (st.y - st.hyr * st.ph).toFixed(1) + 'px,0)';
      show(true);
    }
    function stop() {
      if (st.raf) { cancelAnimationFrame(st.raf); st.raf = 0; }
      show(false);
    }
    function connect() {
      var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      var w;
      try { w = new WebSocket(proto + '//' + location.host + '/ws-exp?k=' + encodeURIComponent(KEY) + '&s=' + SID); }
      catch (e) { return; }
      w.onopen = function () { st.fails = 0; };
      w.onmessage = function (ev) {
        var j;
        try { j = JSON.parse(ev.data); } catch (e) { return; }
        if (!j || j.t !== 'cur') return;
        if (typeof j.x !== 'number' || typeof j.y !== 'number') return;
        // 2026-11-07：鼠标刚动过的 400ms 内以本地预测为准，忽略电脑回传的旧位置（否则光标被"拽回去"）
        // 2026-11-22 深夜：游戏模式（相对位移）有本地预测，必须用**误差**校正，不能干等 1.5 秒 ——
        // Windows 指针加速会让预测慢慢偏离真实位置。规则：偏差 >120px 立刻吸附；否则只要停手 250ms
        // 就接受真实位置；快速移动过程中不打扰（避免把平滑轨迹拽回去）。
        var _gameCursor = false;
        try { _gameCursor = (typeof paGameOn === 'function') && paGameOn(); } catch (e0) { }
        var _age = Date.now() - lastLocalMouseAt;
        if (_gameCursor && !window.__paPredOff) {
          // 预测开启时的校正：小偏差停手 250ms 后平滑收敛，>400px 才一次性对齐
          var _ex = j.x - st.rx, _ey = j.y - st.ry;
          var _d = Math.hypot(_ex, _ey);
          if (!st.got) { st.rx = j.x; st.ry = j.y; st.snap = true; }
          else if (_d > 400) { st.rx = j.x; st.ry = j.y; st.snap = true; }
          else if (_age > 250) { st.rx += _ex * 0.35; st.ry += _ey * 0.35; }
          st.got = true;
        } else if (_age > 1500) {
          // 预测关闭（默认）：回到原来的行为 —— 本地刚动过就忽略回传，停手 1.5 秒后才接受
          st.rx = j.x; st.ry = j.y; st.got = true;      // 存原始屏幕坐标，换算交给 frame()
        } else {
          st.got = true;
        }
        // 自适应平滑依据：cur 消息到达间隔的指数平均（只统计合理区间）
        try {
          var _nw = performance.now();
          if (st.lastCurAt) {
            var _dt = _nw - st.lastCurAt;
            if (_dt > 0 && _dt < 500) st.dtEma = st.dtEma ? (st.dtEma * 0.8 + _dt * 0.2) : _dt;
          }
          st.lastCurAt = _nw;
        } catch (e9) { }
        // 2026-11-22 深夜（闪烁的另一半原因）：注入器偶尔报 v=0（切前台/游戏自绘光标），
        // 一帧隐藏一帧显示也会闪。改成迟滞：连续 3 次报不可见才隐藏，收到可见立即显示。
        if (j.v === 0) {
          st.hideN = (st.hideN || 0) + 1;
          if (st.hideN >= 8) st.vis = false;   // 高频推送下 3 次≈13ms 太急会闪，8 次≈36ms
        } else {
          st.hideN = 0; st.vis = true;
        }

        // 2026-11-07：注入器回传的系统光标真实像素尺寸与热点（用于按真实大小/热点绘制）
        var sizeChanged = false;
        if (typeof j.cw === 'number' && j.cw > 0 && j.cw !== st.cw) { st.cw = j.cw; sizeChanged = true; }
        if (typeof j.ch === 'number' && j.ch > 0 && j.ch !== st.ch) { st.ch = j.ch; sizeChanged = true; }
        if (typeof j.chx === 'number') { st.chx = j.chx; }
        if (typeof j.chy === 'number') { st.chy = j.chy; }
        if (typeof j.img === 'string' && j.img) {
          st.imgs[j.s || 'arrow'] = j.img;
          if ((j.s || 'arrow') === st.shape) paint(st.shape);
        }
        if (sizeChanged) paint(st.shape || 'arrow');
        var sh = j.s || 'arrow';
        if (sh !== st.shape) { st.shape = sh; paint(sh); }
        if (!st.raf) frame();
      };
      w.onclose = function () {
        stop();
        st.fails++;
        setTimeout(connect, st.fails <= 5 ? 2000 : 30000);
      };
      w.onerror = function () { try { w.close(); } catch (e) { } };
    }
    paint('arrow');
    connect();
  }

  // E2：矢量文字层（2026-11-07）。画面放大到 1.4 倍以上并停手 350ms 后，
  // 把「当前视口对应的原始画面矩形」发给 /exp/ocr，拿回每行的文字和位置，
  // 用矢量字重画一遍盖在视频上 —— 放大后不再是像素糊，而是真的清晰文字。
  //
  // 为什么只在放大时做：实测服务端 800x500 区域 OCR 稳定态约 500-700ms
  // （2560x1600 全屏要 6 秒，绝对不能全屏做），只有"用户主动放大看细节"这个场景
  // 值得等这半秒；平时看全屏时像素本来就够清楚。
  function expOcrStart() {
    var layer = null;
    var lastRect = null, lastAt = 0;
    var busy = false, gen = 0, lastScale = 1, timer = null, lastChangeAt = Date.now();
    var lastViewRect = null;   // 未裁剪的视口矩形：只用来判断「画面有没有动」，别和裁剪后的 lastRect 混用

    // 状态牌：让用户一眼看到 OCR 到底有没有在工作（不然"没感觉"完全无法判断）。
    // 只有 ?exp=ocr 才存在，不污染主线。
    var badge = document.createElement('div');
    badge.id = 'expOcrBadge';
    badge.style.cssText = 'position:fixed;right:8px;top:104px;z-index:9999;padding:5px 10px;border-radius:8px;'
      + 'background:rgba(16,18,22,.82);color:#8fb6ff;font-size:10.5px;line-height:1.45;'
      + 'max-width:calc(100vw - 20px);white-space:pre-line;box-sizing:border-box;'
      + 'font-family:system-ui,sans-serif;display:none;cursor:pointer;'
      + 'pointer-events:auto;user-select:none;';
    document.body.appendChild(badge);
    // 点状态牌 = 强制增强当前这块（绕过缩放倍数/去抖/节流的所有条件）
    badge.addEventListener('click', function (ev) {
      ev.preventDefault(); ev.stopPropagation();
      if (onForce) onForce();
    });
    var onForce = null;
    function badgeSet(t, color) {
      badge.textContent = t || '';
      badge.style.color = color || '#8fb6ff';
      badge.style.display = t ? 'block' : 'none';
    }

    function ensureLayer() {
      if (layer) return layer;
      layer = document.createElement('div');
      layer.id = 'expTextLayer';
      layer.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:9997;overflow:hidden;';
      document.body.appendChild(layer);
      return layer;
    }
    function clearLayer() { gen++; hdImg = null; hdRc = null; if (layer) layer.innerHTML = ''; }

    // 视口四角反算回"原始画面像素"矩形（复用主线的 toScreen，不另写一套）
    function viewRect() {
      var r = stage.getBoundingClientRect();
      var a = toScreen(r.left, r.top);
      var b = toScreen(r.left + r.width, r.top + r.height);
      return { x: a.x, y: a.y, w: Math.max(1, b.x - a.x), h: Math.max(1, b.y - a.y) };
    }

    function render(j, rc) {
      var el = ensureLayer();
      var box = contentBox();
      // 关键：k 必须是「屏幕物理像素 -> 页面像素」。
      // 分母用**采集区域的物理宽度**（state.rect.w，全屏时就是 2560），
      // 不是 rc.w（那只是这次请求的矩形宽），也不是视频宽（那是缩放后的 1920）。
      // 踩过的坑：一开始用 rc.w 做分母，字号被放大约 3 倍，文字比底图大一圈。
      var sw = (state.rect && state.rect.w) ? state.rect.w : 2560;
      var k = (box.width * view.scale) / sw;
      var html = '';
      for (var i = 0; i < j.lines.length; i++) {
        var L = j.lines[i];
        if (!L || L.score < 0.55) continue;            // 认不准的不画，宁可留像素
        var p = toPage(rc.x + L.x, rc.y + L.y);
        var W = L.w * k, H = L.h * k;
        var fs = H * 0.8;                              // bbox 高度 ≈ 字号 × 1.25
        if (fs < 7 || fs > 200) continue;
        // 必须先铺背景色把原来的模糊像素字盖掉，否则清晰字和糊字叠成双影。
        // 宽度只给 6%+2px 的余量：给多了（试过 25%）相邻两行的背景块会粘连成一片，
        // 看起来像贴了好几块灰胶布。字体不同导致少数行尾部被截是可以接受的代价。
        html += '<div style="position:absolute;left:' + p.x.toFixed(1) + 'px;top:' + p.y.toFixed(1) + 'px;'
          + 'width:' + (W * 1.06 + 2).toFixed(1) + 'px;height:' + H.toFixed(1) + 'px;overflow:hidden;'
          + 'border-radius:3px;'
          + 'background:' + (L.bg || 'transparent') + ';color:' + (L.fg || '#fff') + ';'
          + 'font-size:' + fs.toFixed(1) + 'px;line-height:' + H.toFixed(1) + 'px;'
          + 'white-space:nowrap;font-family:\'Microsoft YaHei\',\'PingFang SC\',system-ui,sans-serif;'
          + 'text-align:left;">' + escHtml(L.text) + '</div>';
      }
      el.innerHTML = html;
      badgeSet('OCR 已增强 ' + el.children.length + ' 行 · ' + Math.round(j.ms || 0) + 'ms', '#8CE68C');
    }

    function request() {
      if (!expHiresOn()) { clearLayer(); badgeSet('高清增强已关闭（设置 → 个性化）', '#8b9099'); return; }
      if (busy) return;
      var rawRc = viewRect();
      var rc = rawRc;
      if (rc.w < 180 || rc.h < 110) return;
      // 2026-11-07 修：原来区域超过 1200x900 就直接 return（静默放弃）——
      // 用户放大 1.38 倍时整屏对应 1852x1024，点了 + 也永远没反应，还看不到任何提示。
      // 现在改成只取视线中心的一块去增强，其余保持像素；中心才是用户真正在看的。
      // 高清贴图用完整视口：JPEG 编码很快（实测 1000x700 只要 106ms），
      // 只有真的特别大（全屏 2560x1600）才裁中心，避免一次传几百 KB。
      var MAXW = 1400, MAXH = 1000;
      if (rc.w * rc.h > MAXW * MAXH) {
        var kc = Math.sqrt((MAXW * MAXH) / (rc.w * rc.h));
        var nw = rc.w * kc, nh = rc.h * kc;
        rc = { x: rc.x + (rc.w - nw) / 2, y: rc.y + (rc.h - nh) / 2, w: nw, h: nh };
      }
      if (lastRect && Math.abs(lastRect.x - rc.x) < 24 && Math.abs(lastRect.y - rc.y) < 24
        && Math.abs(lastRect.w - rc.w) < 40 && Math.abs(lastRect.h - rc.h) < 40) return;
      // 节流只挡「同一区域」的重复请求（上面 lastRect 那步已经在挡了），
      // 这里从 2.5 秒降到 800ms —— 原来移动完画面要等 2.5 秒才重新识别，
      // 用户以为「一次性，移动一下就不继续了」。
      if (lastAt && Date.now() - lastAt < 800) return;   // lastAt=0 表示强制请求，跳过节流
      busy = true; lastRect = rc; lastViewRect = rawRc; lastAt = Date.now();
      badgeSet('取高清图…', '#ffb454');
      var my = ++gen;
      var tSend = Date.now();
      // 2026-11-07 换方案：不再 OCR 重画（字体不同 + bbox 矩形 + 背景色采样误差，
      // 在彩色气泡/密集文字上就是糊成一片、还和底图错位），改成向服务端要
      // **这一块的原生像素 JPEG** 直接贴上去。实测 1000x700 只要 106ms / 126KB，
      // 比 OCR 的 1700ms 快一个数量级，而且没有重画的任何副作用。
      fetch('/exp/hidpi?k=' + encodeURIComponent(KEY) + '&s=' + SID, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ rect: { x: Math.round(rc.x), y: Math.round(rc.y), w: Math.round(rc.w), h: Math.round(rc.h) } }),
        signal: (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(15000) : undefined,
      }).then(function (r) {
        if (!r.ok) throw new Error('status ' + r.status);
        return r.blob();
      }).then(function (b) {
        busy = false;
        if (my !== gen) return;
        var url = URL.createObjectURL(b);
        showHiRes(rc, url);
        badgeSet('高清图 ' + Math.round(b.size / 1024) + 'KB · ' + (Date.now() - tSend) + 'ms', '#8CE68C');
      }).catch(function () {
        busy = false;
        // 失败/超时也要更新状态牌，否则它会一直停在「取高清图…」，
        // 用户以为还在跑，其实早就断了。
        badgeSet('高清图失败，稍后自动重试', '#ff6b6b');
      });
    }

    // 高清图必须**跟着画面走**：平移/缩放时按 toPage 每帧重算位置。
    // 之前是固定坐标贴上去，用户移动画面后它就留在原地 —— 看起来是残影。
    var hdImg = null, hdRc = null;
    function repositionHd() {
      if (!hdImg || !hdRc) return;
      var p1, p2;
      try {
        p1 = toPage(hdRc.x, hdRc.y);
        p2 = toPage(hdRc.x + hdRc.w, hdRc.y + hdRc.h);
      } catch (e) { return; }
      var w = p2.x - p1.x, h = p2.y - p1.y;
      if (!(w > 1) || !(h > 1)) { hdImg.style.display = 'none'; return; }
      hdImg.style.display = 'block';
      hdImg.style.left = p1.x.toFixed(1) + 'px';
      hdImg.style.top = p1.y.toFixed(1) + 'px';
      hdImg.style.width = w.toFixed(1) + 'px';
      hdImg.style.height = h.toFixed(1) + 'px';
    }

    // 把高清图贴到 rc 对应的页面位置上，盖住视频层那一块
    function showHiRes(rc, url) {
      var el = ensureLayer();
      hdRc = rc;
      el.innerHTML = '<img alt="" src="' + url + '" style="position:absolute;display:block;left:0;top:0;width:1px;height:1px;">';
      hdImg = el.querySelector('img');
      repositionHd();
    }

// 点状态牌 = 强制对当前视口取一次高清图。绕过缩放倍数检查、去抖和节流 ——
    // 用户反馈「经常不触发」，这是最可靠的兜底入口。
    onForce = function () {
      lastRect = null; lastAt = 0; lastChangeAt = 0;
      badgeSet('强制取高清图…', '#ffb454');
      request();
    };

    // 250ms 看一次状态。三种情况要清掉旧文字层：
    //   ① 缩回原大小 ② 缩放倍数变了（位置会错）③ 画面内容动了（滚动/切窗口/换来源）
    // ③ 是新加的：文字层是"某一帧的坐标快照"，画面一动它立刻就对不上，
    // 留着不如不显示 —— 滚动过程中用像素，停手后 350ms 再重新增强。
    setInterval(function () {
      if (state.mode !== 'h264' && state.mode !== 'raw') { clearLayer(); return; }
      if (!expHiresOn()) { clearLayer(); badgeSet('高清增强已关闭（设置 → 个性化）', '#8b9099'); return; }
      var s = view.scale;
      if (s < 1.25) {
        clearLayer(); lastRect = null; lastScale = s;
        // 关键提示：很多人没意识到「画面缩放」和「系统缩放」是两个模式，
        // 系统缩放下 view.scale 永远是 1 —— 这里直接把当前倍数打在屏幕上。
        // 用真实换行（badge 是 textContent，写 &#10; 会被当成字面文本显示）。
        // 注意：这里不能用反斜杠 n 之外的转义写法 —— 整段是 String.raw 模板，
        // 而且不能出现反引号（会提前终止模板）。String.fromCharCode(10) 最稳。
        var tip = '';
        if (s <= 1.001) {
          var NL = String.fromCharCode(10);
          tip = (typeof zoomMode === 'string' && zoomMode === 'view')
            ? NL + '点右侧 + 放大'
            : NL + '先点「缩放」选「画面缩放」';
        }
        badgeSet('OCR 待机 ' + s.toFixed(2) + 'x（需 >1.25x）' + tip, '#8b9099');
        return;
      }
      // 2026-11-07 修核心 bug：原来这里每次都是 clearTimeout + setTimeout(350)，
      // 而外面 setInterval 是 250ms 一次 —— 250 < 350，定时器每轮都被重置，
      // request() 永远没机会执行（之前测试能过，都是靠调试钩子手动 fire 的）。
      // 现在改成记「最后一次变化时间」，停手满 350ms 才发请求，不依赖定时器链。
      var now = Date.now();
      if (Math.abs(s - lastScale) > 0.02) { clearLayer(); lastScale = s; lastChangeAt = now; schedule(380); }
      // 用未裁剪的视口矩形判断「画面有没有动」—— 之前拿裁剪后的 lastRect 比，
      // 尺寸永远差 600+ 像素，于是每轮都判成动了：刚渲染的文字层立刻被清掉。
      if (lastViewRect) {
        var vr = viewRect();
        if (Math.abs(vr.x - lastViewRect.x) > 30 || Math.abs(vr.y - lastViewRect.y) > 30
          || Math.abs(vr.w - lastViewRect.w) > 60 || Math.abs(vr.h - lastViewRect.h) > 60) {
          repositionHd(); lastChangeAt = now;   // 跟着走，不要清掉（清了就会闪回模糊视频）
        }
      }
      // 兜底触发：轮询发现「已经安静 350ms 且没有在跑」时补一次。
      // 正路是下面 pointerup 的 schedule()，这里只防"手势没走完/事件丢了"。
      repositionHd();
      if (!busy && !schedTimer && now - lastChangeAt >= 350) {
        lastChangeAt = now;
        request();
      }
    }, 250);

    // ---- 事件驱动的触发（2026-11-07 重写）----------------------------------
    // 之前全靠 setInterval 轮询判断"停手了没有"。链路里任何一个条件卡住
    // （某次 busy 没复位、rect 比较没过）就再也不触发，而且完全静默 ——
    // 用户实测「经常不触发、移动一下画面就没反应、好像只能触发一次」就是这么来的。
    //
    // 现在正路是：手指一抬起就调度一次请求（强制重置 lastRect/lastAt，
    // 不管上次取过没有、也不受节流限制）。轮询只做待机提示、缩放清层和兜底。
    var schedTimer = null;
    function schedule(ms) {
      if (schedTimer) { clearTimeout(schedTimer); schedTimer = null; }
      schedTimer = setTimeout(function () {
        schedTimer = null;
        if (state.mode !== 'h264' && state.mode !== 'raw') return;
        if (view.scale < 1.25) return;
        lastRect = null;      // 强制重新取
        lastAt = 0;           // 跳过 800ms 节流
        lastChangeAt = 0;
        request();
      }, ms || 380);
    }
// 拖动画面时先把高清图藏起来 —— 它是快照，手指比重新取图快得多，
    // 拖着走只会看到一张滞后的图"粘"在画面上。松手后 schedule() 会重新取。
    try {
      var dragFrom = null;
      overlay.addEventListener('pointerdown', function (e) {
        dragFrom = (e.pointerType === 'mouse') ? null : { x: e.clientX, y: e.clientY };
      }, true);
      overlay.addEventListener('pointermove', function (e) {
        if (!dragFrom) return;
        if (Math.abs(e.clientX - dragFrom.x) > 6 || Math.abs(e.clientY - dragFrom.y) > 6) {
          dragFrom = null;
          if (hdImg) hdImg.style.display = 'none';
        }
      }, true);
    } catch (e) { }

    try {
      ['pointerup', 'pointercancel', 'touchend'].forEach(function (ev) {
        overlay.addEventListener(ev, function () { schedule(420); }, true);
      });
    } catch (e) { console.warn('exp hidpi bind:', e); }

// 设置里切「高清放大增强」后从这儿回调：开启就立刻取一次，关闭就清掉图层
    window.__paExp.onHiresChange = function () {
      if (!expHiresOn()) { clearLayer(); badgeSet('高清增强已关闭（设置 → 个性化）', '#8b9099'); return; }
      lastRect = null; lastAt = 0; lastChangeAt = 0;
      schedule(200);
    };

    // 调试入口（只在 ?exp=ocr 时存在）：手机上放大是触摸手势，调试时没法模拟，
    // 这里直接改 view.scale + 手动触发一次，用来验证整条链路。
    window.__paExp.ocrDebug = {
      setScale: function (s) {
        view.scale = s; view.tx = 0; view.ty = 0;
        try { applyView(); } catch (e) { }
      },
      rect: viewRect,
      fire: function () { lastRect = null; lastAt = 0; request(); },
      size: function () { return layer ? layer.children.length : 0; },
    };
  }

  // E1 光标显示方式（2026-11-07 按用户规则重写）：
  //   · 两种模式**互斥**：dot = 跟随手指的黄点（默认）、real = 电脑真实光标
  //   · 开关在「设置 → 个性化 → 光标显示」，不再放画面角落
  //   · 检测到接了鼠标（pointerType === 'mouse'）自动切到 real —— 只自动切一次，
  //     之后尊重用户手动选择（否则他手动切回黄点会被下一帧鼠标移动再切走）
  // 真光标和黄点互斥必须用 body class + CSS !important：
  // 主线是直接改 dot.style.display 的内联样式，普通样式表规则压不住。
  // E2 高清增强开关（设置里切换，存 localStorage）。没设置过就默认开 ——
  // 能加载实验层本身就说明用户想用，默认关会让人以为功能坏了。
  function expHiresOn() {
    try {
      var v = localStorage.getItem('pa.exp.hires');
      return (v === null) ? true : (v === '1');
    } catch (e) { return true; }
  }

  var EXP_MODE_KEY = 'pa.exp.mode';
  function expMode() {
    try {
      var v = localStorage.getItem(EXP_MODE_KEY);
      if (v === 'real' || v === 'dot') return v;
      // 2026-11-23：没选过时的默认值 —— 电脑浏览器用真光标（画面里显示"电脑上的箭头"，最接近原系统鼠标）；
      // 手机/平板用黄点（手指点哪看哪）。用户可在 设置→个性化→光标显示 里切换并记住。
      return IS_DESKTOP ? 'real' : 'dot';
    } catch (e) { return 'dot'; }
  }
  // 2026-11-22 深夜（用户：切光标时安卓光标出现且不消失）——根因是"谁负责画光标"没有单一出口：
  // 隐藏系统光标的规则只覆盖 #overlay/#vid/#stage/canvas（真光标模式）或 body.gm-on（游戏模式），
  // 而 body/工具栏/抽屉 上仍按默认 cursor 走 → 鼠标移出画面区域，安卓箭头就冒出来；另外
  // mouse-real / ext-mouse / gm-on 三个类在 6 个地方各自加减，切换时很容易残留旧状态。
  // 现在统一成一个出口 applyCursorUI()：由它决定要不要全局隐藏（html.pa-hidecursor）。
  function applyCursorUI() {
    try {
      var real = false;
      try { real = (expMode() === 'real'); } catch (e0) { }
      var game = false;
      try { game = !!(window.__paGameMouse && window.__paGameMouse.on); } catch (e1) { }
      // 2026-11-23【用户要求】：电脑浏览器也要「**进画面隐藏系统光标 / 出画面显示系统光标**」。
      // 画面里由页面画光标（桌面默认真光标；手机默认黄点），指针一移到工具栏/抽屉/设置上就交还系统光标。
      if (IS_DESKTOP) { game = false; }        // 游戏模式仍禁用（pointer lock 会藏光标 + 错坐标）
      var outside = false;
      try { outside = document.body.classList.contains('outside-stage'); } catch (e2) { }
      // 2026-11-26【用户定案 C】：**有物理指针就别藏它**。
      // 电脑浏览器、或手机上接了外接鼠标（body.ext-mouse）→ 本机光标即时跟手，保留它；
      // 同时不再画远程光标（否则两个光标，且远程那个滞后 = 点不准）。
      // 纯触摸（手机/平板没必要藏——触摸本来就没有箭头）才画远程真光标。
      var extMouse = false;
      try { extMouse = document.body.classList.contains('ext-mouse'); } catch (e3) { }
      var physical = IS_DESKTOP || extMouse;
      try { document.body.classList.toggle('pa-physical', physical); } catch (e4) { }
      var pageOwnsCursor = physical ? false : ((real || game) && !outside);
      document.documentElement.classList.toggle('pa-hidecursor', pageOwnsCursor);
      document.documentElement.classList.toggle('gm-on', game);
      document.body.classList.toggle('gm-on', game);
      document.body.classList.toggle('mouse-real', real);
      // 电脑浏览器：real 模式下黄点不显示（真光标已画）；dot 模式必须保留黄点，否则画面里什么都没有
      document.body.classList.toggle('expNoDot', real);
      if (real || IS_DESKTOP) document.body.classList.remove('ext-mouse');
      if (window.__paExp) { window.__paExp.real = real; window.__paExp.mode = real ? 'real' : 'dot'; }
    } catch (e) { }
  }
  window.__paApplyCursorUI = applyCursorUI;
  // 2026-11-26【C】：接上外接鼠标/拔掉时，body.ext-mouse 是别处加的类 —— 这里监听它变化再重算一次，
  // 否则"物理指针 → 保留本机光标"要等到别的时机才生效（用户会觉得"还是老样子"）。
  try {
    var _lastExtMouse = document.body.classList.contains('ext-mouse');
    new MutationObserver(function () {
      try {
        var now = document.body.classList.contains('ext-mouse');
        if (now === _lastExtMouse) return;
        _lastExtMouse = now;
        applyCursorUI();
      } catch (e) { }
    }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
  } catch (e) { }
  function expApplyMode(m) {
    var real = (m === 'real');
    if (window.__paExp) { window.__paExp.mode = m; window.__paExp.real = real; }
    // 2026-11-23：电脑浏览器不接管光标（见 applyCursorUI 里的说明）——这里也不能把类加回来
    try { document.body.classList.toggle('mouse-real', !!real && !IS_DESKTOP); } catch (e) { }
    try { applyCursorUI(); } catch (e2) { }
    // 2026-11-07：切回「跟随手指」时必须把 ext-mouse 也清掉。
    // body.ext-mouse #dot { display:none !important } —— 之前只 toggle 了 expNoDot，
    // 这两个类留着，于是「先用真光标再切回来」黄点永远不显示（用户实测复现）。
    if (!real || IS_DESKTOP) { try { document.body.classList.remove('ext-mouse'); } catch (e) { } }
    document.body.classList.toggle('expNoDot', real);
    var row = document.getElementById('expModeRow');
    if (row) {
      var bs = row.querySelectorAll('.expMode');
      for (var i = 0; i < bs.length; i++) {
        var on = bs[i].getAttribute('data-m') === m;
        bs[i].style.background = on ? 'rgba(47,111,235,.22)' : '#242730';
        bs[i].style.color = on ? '#8fb6ff' : '#c9ccd1';
        bs[i].style.borderColor = on ? '#3f6fd0' : '#343842';
      }
    }
  }
  function expSetMode(m, save) {
    m = (m === 'real') ? 'real' : 'dot';
    if (save) { try { localStorage.setItem(EXP_MODE_KEY, m); } catch (e) { } }
    expApplyMode(m);
  }
  function expInitMode() {
    var css = document.createElement('style');
    css.textContent = 'html.pa-hidecursor, html.pa-hidecursor * { cursor: none !important; }'
      + ' body.expNoDot #dot, body.expNoDot #mcur { display:none !important; }'
      // 2026-11-23【线上事故修复】：电脑浏览器不隐藏本地光标（否则 overlay 滞后=光标看不见/点不准）
      + (IS_DESKTOP ? '' : ' body.ext-mouse #overlay, body.ext-mouse #stage, body.ext-mouse #vid, body.ext-mouse canvas { cursor: none !important; }')
      + ' body.ext-mouse #mcur, body.ext-mouse #dot { display:none !important; }'
      // real 模式下黄点的形状/大小/颜色没意义：置灰并禁点（CSS 跟着 body class 自动生效，不用重开面板）
      + ' body.expNoDot #p13nShapes, body.expNoDot #p13nImgRow, body.expNoDot #p13nSize, body.expNoDot #p13nColors { opacity:.3; pointer-events:none; }'
      // 2026-11-23【用户要求】：鼠标移到 UI 上时，一切"隐藏光标"的规则都被这一条压掉（放在最后 = 同优先级里最后生效）
      + ' body.outside-stage, body.outside-stage *, body.outside-stage #overlay, body.outside-stage #stage, body.outside-stage canvas { cursor: auto !important; }'
      // 2026-11-26【C】：有物理指针时，任何"隐藏光标"的规则都不生效。
      // ⚠ 必须写足 specificity：body.mouse-real:not(.pa-desktop) #vid 是 (1,2,1)，
      //   只写 body.pa-physical #vid (1,1,1) 会被它压过去（手机上接了外接鼠标就还是看不见光标）。
      //   这里对成 (1,2,1) 并放在最后（同优先级 → 后者生效）。
      + ' body.pa-physical.mouse-real #overlay, body.pa-physical.mouse-real #vid,'
      + ' body.pa-physical.mouse-real #stage, body.pa-physical.mouse-real canvas,'
      + ' body.pa-physical #overlay, body.pa-physical #vid, body.pa-physical #stage,'
      + ' body.pa-physical canvas, body.pa-physical, body.pa-physical * { cursor: auto !important; }'
      // 物理指针时也别再画我们那三个光标（避免"两个光标"）
      + ' body.pa-physical #expCursor, body.pa-physical #dot, body.pa-physical #mcur { display: none !important; }';
    document.head.appendChild(css);
    expApplyMode(expMode());
    try { applyCursorUI(); } catch (e) { }
    // 设置面板每次打开都重建 DOM，用事件委托绑一次就够
    document.addEventListener('click', function (ev) {
      var t = ev.target;
      if (!t || !t.closest) return;
      var b = t.closest('.expMode');
      if (b) { expSetMode(b.getAttribute('data-m'), true); return; }
      // 高清增强开关：切换后刷新按钮态，并通知高清层重新评估（开→立刻取一次）
      var h = t.closest('.expHires');
      if (h) {
        var on = h.getAttribute('data-v') === '1';
        try { localStorage.setItem('pa.exp.hires', on ? '1' : '0'); } catch (e) { }
        var row = document.getElementById('expHiresRow');
        if (row) {
          var bs = row.querySelectorAll('.expHires');
          for (var i = 0; i < bs.length; i++) {
            var isOn = bs[i].getAttribute('data-v') === (on ? '1' : '0');
            bs[i].style.background = isOn ? 'rgba(47,111,235,.22)' : '#242730';
            bs[i].style.color = isOn ? '#8fb6ff' : '#c9ccd1';
            bs[i].style.borderColor = isOn ? '#3f6fd0' : '#343842';
          }
        }
        if (window.__paExp && window.__paExp.onHiresChange) {
          try { window.__paExp.onHiresChange(); } catch (e) { }
        }
      }
    }, true);
    var auto = false;
    function onPtr(e) {
      if (auto || !e || e.pointerType !== 'mouse') return;
      auto = true;
      if (expMode() !== 'real') expSetMode('real', true);
    }
    window.addEventListener('pointermove', onPtr, true);
    window.addEventListener('pointerdown', onPtr, true);
  }

  // ============================================================================
  // 2026-11-23【用户要求】：鼠标移到页面 UI 上 → 立刻交还系统光标；回到画面 → 立刻复原。
  // 画面里继续用我们自己的光标（真光标/黄点/游戏），画面外用系统光标点按钮 —— 两边都不打架。
  // 为什么不用 pointerleave 判"离开画面"：overlay 是全屏的，鼠标永远在它几何范围内，leave 不触发。
  // 用 pointerover 看真正命中的 target 是否还在 #stage 里（UI 的 z-index 更高，会先命中 UI）。
  // ============================================================================
  try {
    document.addEventListener('pointerover', function (e) {
      try {
        if (!e || e.pointerType !== 'mouse') return;
        var t = e.target;
        var inStage = !!(t && t.closest && (t.closest('#stage') || t.closest('#paPad')));
        var b = document.body;
        if (inStage) {
          if (b.classList.contains('outside-stage')) {
            b.classList.remove('outside-stage');
            // 回到画面：按原逻辑恢复（真光标/黄点/游戏模式的类由 applyCursorUI 统一决定）
            try { if (window.__paApplyCursorUI) window.__paApplyCursorUI(); } catch (e1) { }
          }
        } else if (!b.classList.contains('outside-stage')) {
          b.classList.add('outside-stage');
          // 交还系统光标：先摘掉"全局隐藏"那一层，其余隐藏规则由 CSS 的 outside-stage 压住
          try { document.documentElement.classList.remove('pa-hidecursor'); } catch (e1) { }
        }
      } catch (e2) { }
    }, true);
  } catch (e) { }

  (function expInit() {
    var raw = '';
    try { raw = new URLSearchParams(location.search).get('exp') || ''; } catch (e) { raw = ''; }
    var want = {};
    raw.split(',').forEach(function (x) { x = x.trim(); if (x) want[x] = 1; });
    window.__paExp = { want: want, on: {} };

    // 2026-11-07：**真光标正式进产品**，不再要求 URL 参数。
    // 默认就加载（用户可以在 设置 → 个性化 → 光标显示 里切真假光标，
    // 规则：默认真光标关闭=黄点，显示电脑上的光标真光标）。
    // 需要临时关掉时用 ?exp=nocursor；服务端 features.realCursor=false 时 /ws-exp 404，
    // 页面这边会静默失败、不影响画面和输入。它是**正式功能**，不跟 experiments 开关联动。
    if (!want.nocursor) {
      // 2026-11-07 修 bug：设置里的「光标显示」要求 want.cursor 为真；want 只从 ?exp= 解析，
      // 默认没参数 → 设置项永远不渲染（用户找不到）。真光标默认开启，这里置 1。
      want.cursor = 1;
      try { expCursorStart(); window.__paExp.on.cursor = true; } catch (e) { console.warn('exp cursor:', e); }
      try { expInitMode(); window.__paExp.on.mode = true; } catch (e) { console.warn('exp mode:', e); }
    }
    // 高清放大增强仍是实验功能：只有显式 ?exp=ocr 才加载（设置里另有开关控制启用与否）
    if (want.ocr) {
      try { expOcrStart(); window.__paExp.on.ocr = true; } catch (e) { console.warn('exp ocr:', e); }
    }
  })();
})();
</script>

<style>
@media (max-width: 960px) {
  body { padding-top: 0 !important; }
  /* 第 3 批：#hud 已经住进顶部状态胶囊。2026-11-17：改成允许换行 ——
     手机上一行放不下全部数值时宁可占两行，也不能截断（用户反馈"数值显示不全"）。 */
  #hud { white-space: normal !important; text-align: left !important; }
}
</style>
<script>
(function () {
  try {
    var h = document.getElementById('hud');
    var KEYV = 'hudvis';
    function visible() { return localStorage.getItem(KEYV) !== '0'; }
    // 开关同时管 #hud（帧率/分辨率）和 #stat（状态栏实时值），否则平板横屏关掉一个还剩另一个在刷新
    function applyVis() {
      var on = visible();
      if (h) h.style.display = on ? '' : 'none';
      var s = document.getElementById('stat');
      // 2026-11-10：#hud 在 WebRTC264 模式下已经完整（直连·分辨率·帧率·码率·缓冲），
      // #stat 只是它的压缩版；横屏（>960px）时两个都露出来 → 用户看到重复的两份数值。
      // 只在 WebRTC264 模式隐藏 #stat；WebCodecs/低频/MJPEG 的 #hud 不完整，必须保留 #stat。
      var rtcMode = !!(window.__rtc264 && window.__rtc264.pc && h && (h.textContent || '').indexOf('WebRTC264') === 0);
      if (s) s.style.display = (on && !rtcMode) ? '' : 'none';
      // 2026-11-08：两个数值都关掉时，顶部胶囊不能留个空壳继续占着画面（用户反馈"关不掉"）
      var top = document.getElementById('paTop');
      if (top) top.style.display = on ? '' : 'none';
    }
    function fmt() {
      if (!h) return;
      applyVis();
      if (!matchMedia('(max-width:960px)').matches) return;
      var txt = h.textContent || '';
      if (txt.indexOf(' · ') >= 0) h.textContent = txt.split(' · ').join('\n');
    }
    if (h) { new MutationObserver(fmt).observe(h, { childList: true, characterData: true, subtree: true }); fmt(); }
    window.__paHudVis = { visible: visible, apply: applyVis, key: KEYV };
  } catch (e) {}
})();
</script><style>#zoomPop{z-index:10001 !important;}</style>
<script>
/* 2026-11-08：#mobSheet 这个元素从来没被创建过（页面里查不到），
   原来这段挂在它上面的点击收起脚本是空操作，已随死代码清理删除。 */
</script>
<script>
/* 2026-11-08 UI 改版第 3 批补充：工具条收起 / 从右边缘拉出（用户反馈底部条挡画面） */
(function () {
  try {
    var handle = document.getElementById('paHandle');
    var body = document.body;
    var timer = null;
    function open() { body.classList.add('uiopen'); if (timer) { clearTimeout(timer); timer = null; } }
    function close() { body.classList.remove('uiopen'); if (timer) { clearTimeout(timer); timer = null; } }
    window.__paUiOpen = open;
    window.__paUiClose = close;
    if (handle) {
      handle.addEventListener('pointerdown', function (e) { e.stopPropagation(); });
      handle.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); open(); });
    }
    // 点画面就把工具条收起来；这一下照常发给电脑（不吞点击，否则"想收工具条"会丢一次点击）
    var ov = document.getElementById('overlay');
    if (ov) ov.addEventListener('pointerdown', function () { close(); }, true);
    // 打开页面先亮出来，让人看见工具条在哪。
    // 2026-11-08：第一次进页面**不自动收起**（新用户很可能没注意到就收了，之后只剩一个
    // 没人认识的小竖条）；同时给一句提示。之后的访问仍然 4.5 秒自动收起。
    open();
    var firstVisit = false;
    try { firstVisit = !localStorage.getItem('pa.seen'); } catch (e) { }
    if (firstVisit) {
      try { localStorage.setItem('pa.seen', '1'); } catch (e) { }
      try { setNote('点画面任意处可收起工具条；收起后点左边缘的小竖条再叫出来', 7000); } catch (e) { }
    } else {
      timer = setTimeout(function () {
        var sh = document.getElementById('paSheet');
        if (sh && sh.classList.contains('on')) return;
        close();
      }, 4500);
    }
  } catch (e) { }
})();
(function () {
  try {
    var more = document.getElementById('moreBtn');
    var sheet = document.getElementById('paSheet');
    if (!more || !sheet) return;
    // 2026-11-24：更多菜单里的「应用」→ 打开网页应用面板（和设置里同一套）
    try {
      var appsBtn = document.getElementById('paApps');
      if (appsBtn) appsBtn.addEventListener('click', function (e) {
        try { e.preventDefault(); e.stopPropagation(); } catch (er) { }
        try { setOpen(false); } catch (er2) { }
        try { if (window.paOpenApps) window.paOpenApps(); } catch (er3) { }
      });
    } catch (er4) { }
    function setOpen(on) {
      sheet.classList.toggle('on', on);
      more.classList.toggle('on', on);
      more.textContent = on ? '收起' : '更多';
    }
    // 2026-11-14：给 App 壳的返回键用（页面里有抽屉/键盘/弹层时先关它们，别直接弹 App 菜单）。
    window.paCloseSheet = function () { try { setOpen(false); return true; } catch (e) { return false; } };
    window.paBackPressed = function () {
      try {
        var closed = false;
        try { if (window.paCloseSheet && window.paCloseSheet()) closed = true; } catch (e) { }
        // 2026-11-27：虚拟触控板开着时，返回键先收它（它是一块常驻浮窗，比抽屉更该先关）
        try { if (window.__paPad && window.__paPad.on && window.paPadClose) { window.paPadClose(); closed = true; } } catch (e0) { }
        var ids = ["srcSheet", "zoomPop", "kbbar", "cmdbar"];
        for (var i = 0; i < ids.length; i++) {
          var el = document.getElementById(ids[i]);
          if (el && el.classList && el.classList.contains("on")) { el.classList.remove("on"); closed = true; }
        }
        return closed;
      } catch (e) { return false; }
    };
    more.addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      setOpen(!sheet.classList.contains('on'));
    });
    // 抽屉里点了任何按钮 → 收起来，别一直挡着画面下半截
    sheet.addEventListener('click', function (e) {
      if (e.target && e.target.tagName === 'BUTTON') setTimeout(function () { setOpen(false); }, 90);
    });
    // 点画面其它地方也收起；这一下不往电脑发点击（否则"想关抽屉"会顺手点坏电脑上的东西）
    document.addEventListener('pointerdown', function (e) {
      if (!sheet.classList.contains('on')) return;
      if (sheet.contains(e.target) || more.contains(e.target)) return;
      setOpen(false);
      e.stopPropagation();
    }, true);

    // 2026-11-21（游戏适配）：游戏鼠标开关。开 = 拖动转视角（相对位移/真光标）；关 = 原来的触摸语义。
    var gmBtn = document.getElementById('gmBtn');
    if (gmBtn) {
      var paintGm = function () {
        var on = !!(window.__paGameMouse && window.__paGameMouse.on);
        gmBtn.classList.toggle('on', on);
        gmBtn.textContent = on ? '游戏鼠标 ✓' : '游戏鼠标';
      };
      paintGm();
      gmBtn.addEventListener('click', function (e) {
        e.preventDefault(); e.stopPropagation();
        try {
          window.__paGameMouse.on = !window.__paGameMouse.on;
          localStorage.setItem('paGameMouse', window.__paGameMouse.on ? '1' : '0');
        } catch (er) { }
        paintGm();
        try { if (window.__paApplyCursorUI) window.__paApplyCursorUI(); } catch (eg) { }
        // 2026-11-21（用户要求）：开启时用 toast 提示，**不写 HUD**（太碍眼）。
        // 游戏鼠标的操作对象是"电脑真实光标"，所以没选它就先告诉用户去哪儿开。
        try {
          if (window.__paGameMouse.on) {
            if (!(window.__paExp && window.__paExp.real)) {
              setNote('游戏鼠标需要「电脑真实光标」：设置 → 外观 → 光标显示 里选「电脑真实光标」', 5200);
            } else {
              // 2026-11-21（用户要求：剧烈运动时别卡）：开游戏鼠标时自动切到"低延迟档"。
              // 分辨率降一档 → 每帧像素少约 35% → 剧烈运动时帧不容易顶满 96KB 发送队列 → 延迟明显低。
              // 关掉游戏鼠标会自动恢复原来的档位（记在 localStorage）。只影响本机请求，不动别人的会话。
              try { (window.__paGameQuality || paGameQuality)(true); } catch (e3) { }
              setNote('游戏鼠标已开：拖动=转视角（电脑真实光标）· 已自动切到低延迟档 1920×1200@90（关掉会恢复）', 4200);
            }
          } else {
            try { (window.__paGameQuality || paGameQuality)(false); } catch (e4) { }
            setNote('游戏鼠标已关闭（恢复触摸语义与原来的画质档位）', 2600);
          }
        } catch (er2) { }
      });
    }
    // 2026-11-22：右键语义切换（按住 / 开关）。默认按住 = 松开就结束开镜。
    var gmRightBtn = document.getElementById('gmRightBtn');
    if (gmRightBtn) {
      var paintGmRight = function () {
        var tg = false;
        try { tg = window.__paGameMouse && window.__paGameMouse.rightMode === 'toggle'; } catch (e0) { }
        gmRightBtn.classList.toggle('on', tg);
        gmRightBtn.textContent = tg ? '右键：开关' : '右键：按住';
      };
      paintGmRight();
      gmRightBtn.addEventListener('click', function (e) {
        e.preventDefault(); e.stopPropagation();
        try {
          var tg2 = !(window.__paGameMouse && window.__paGameMouse.rightMode === 'toggle');
          window.__paGameMouse.rightMode = tg2 ? 'toggle' : 'hold';
          localStorage.setItem('paGameRightMode', tg2 ? 'toggle' : 'hold');
          // 切换时把可能"卡住"的右键补一个 up，避免电脑上一直按着
          try { if (window.__paMouseButton) window.__paMouseButton(1, false); } catch (e9) { }
        } catch (er) { }
        paintGmRight();
        try {
          setNote((window.__paGameMouse.rightMode === 'toggle')
            ? '右键已改为「开关」：点一下保持按住，再点一下松开（适合边瞄准边开火；松开右键不会结束）'
            : '右键已改为「按住」：按下开镜、松开就结束（物理鼠标语义）', 4200);
        } catch (e7) { }
      });
    }

    // ========================================================================
    // 2026-11-23【连接自检】客户点一下就知道断在哪一段：HTTP 通路 / WebSocket 握手 / 服务端出帧。
    // 只读：不加入观众、不改设置、不上报；结果用浮层显示，点一下关闭。
    // ========================================================================
    function paSelfTestShow(txt) {
      var d = document.getElementById('paSelfTestBox');
      if (!d) {
        d = document.createElement('div');
        d.id = 'paSelfTestBox';
        d.style.cssText = 'position:fixed;z-index:10000;left:4%;right:4%;top:8%;max-height:70vh;overflow:auto;'
          + 'background:rgba(12,14,18,.97);border:1px solid rgba(255,255,255,.14);border-radius:12px;'
          + 'padding:12px 14px;color:#dfe4ea;font:12px/1.6 ui-monospace,Consolas,monospace;white-space:pre-wrap;'
          + 'box-shadow:0 10px 40px rgba(0,0,0,.6);-webkit-user-select:text;user-select:text;';
        // 2026-11-23【客户反馈"打开了关不掉"】：右上角给一个明确的「× 关闭」按钮。
        // 原来只有底部一行"（点这里关闭）"文字提示，很多人不知道点哪，尤其悬浮在画面上时。
        var bar = document.createElement('div');
        bar.style.cssText = 'position:sticky;top:0;display:flex;justify-content:space-between;align-items:center;'
          + 'margin:-4px 0 8px;padding:2px 0;background:rgba(12,14,18,.97);white-space:nowrap;';
        var ttl = document.createElement('span');
        ttl.textContent = '连接体检';
        ttl.style.cssText = 'color:#8b939d;font-size:12px;';
        var x = document.createElement('button');
        x.type = 'button';
        x.textContent = '× 关闭';
        x.style.cssText = 'padding:7px 12px;border-radius:9px;border:1px solid rgba(255,255,255,.22);'
          + 'background:#2a3340;color:#e6e8eb;font:13px/1 -apple-system,"PingFang SC",sans-serif;cursor:pointer;';
        x.addEventListener('click', function (ev) {
          try { ev.stopPropagation(); } catch (e1) { }
          try { d.style.display = 'none'; } catch (e2) { }
        });
        bar.appendChild(ttl); bar.appendChild(x);
        d.appendChild(bar);
        var inner = document.createElement('div');
        inner.id = 'paSelfTestTxt';
        d.appendChild(inner);
        document.body.appendChild(d);
      }
      var c = document.getElementById('paSelfTestTxt');
      if (c) c.textContent = txt; else d.textContent = txt;
      d.style.display = 'block';
    }
    function paSelfTestOld() {
      var L = [];
      var t0 = Date.now();
      try { paSelfTestShow('自检中…（最多 8 秒）'); } catch (e0) { }
      function finish(wsOk, wsWhy, probe, extra) {
        var verdict = '';
        var httpOk = L.length && L[0].indexOf('：通') > 0;
        if (!httpOk) verdict = '页面根本连不上电脑：先查地址、密钥、以及手机是否连着 Tailscale。';
        else if (!wsOk) verdict = '页面能连、但视频流握手失败：多半是网络/代理/浏览器拦了，或服务端拒绝（看服务端日志里的 [ws-deny] / [ws-fail]）。';
        else if (probe && !probe.hasInit) verdict = '链路是通的，但服务端编码器还没产出参数集：等 2~3 秒再点一次，或打开「定位问题」看采集/编码两道探针。';
        else verdict = '链路正常。若画面仍不出，问题在解码侧：换浏览器或清站点数据再试。';
        L.push('');
        L.push('结论：' + verdict);
        if (extra) L.push('附注：' + extra);
        L.push('');
        L.push('（点这里关闭）');
        try { paSelfTestShow(L.join('\n')); } catch (e1) { }
      }
      // ① HTTP 通路
      fetch('/health', { cache: 'no-store' }).then(function (r) {
        L.push('① HTTP 通路   ：' + (r.ok ? '通' : ('失败 HTTP ' + r.status)) + '  ' + (Date.now() - t0) + 'ms');
      }).catch(function (e) {
        L.push('① HTTP 通路   ：不通（' + String((e && e.message) || e).slice(0, 60) + '）');
      }).then(function () {
        // ② WebSocket 握手（probe=1：服务端只回一条状态就关，不加入观众、不启动编码器）
        var done = false;
        function fin(v) {
          if (done) return;
          done = true;
          if (v.ok) {
            var p = v.probe || {};
            L.push('② WS 握手     ：通（服务端已接受）');
            L.push('   服务端编码器：' + (p.running ? ('在跑 ' + (p.encoder || '')) : '没在跑（没人观看时正常）'));
            L.push('   init 参数集 ：' + (p.hasInit ? ('有（' + (p.codec || '') + '）') : '还没有（编码器未起来）'));
            L.push('   当前观众数  ：' + (p.viewers | 0));
          } else {
            L.push('② WS 握手     ：失败 —— ' + (v.why || '未知'));
          }
          // ③ 出帧状态
          fetch('/h264-status', { cache: 'no-store' }).then(function (r2) { return r2.json(); }).then(function (hs) {
            var age = Number(hs && hs.frameAgeMs) || 0;
            L.push('③ 出帧状态    ：' + ((hs && hs.running === false) ? '编码器未运行'
              : (age > 0 ? ('最后帧 ' + Math.round(age) + 'ms 前') : '无数据'))
              + '  能力=' + ((hs && hs.capable === false) ? '暂不可用' : '可用')
              + '  后端=' + ((hs && hs.encoder) || ''));
            // 2026-11-23【关键补充】：前三项测的是"新建的干净连接"，测不到页面自己那条。
            // 这里把本页 WS 的真实状态报出来 —— 才能区分"根本没建连"还是"建了但没 init"。
            try {
              var _w = (typeof h264 !== 'undefined' && h264) ? h264.ws : null;
              var _rs = _w ? _w.readyState : -1;
              var _mAge = (typeof h264 !== 'undefined' && h264 && h264.lastMsgAt) ? Math.round((Date.now() - h264.lastMsgAt) / 1000) : -1;
              var _mode = (typeof state !== 'undefined' && state) ? String(state.mode) : '?';
              L.push('④ 本页通道   ：readyState=' + _rs + '（1=已连/-1=没建）'
                + ' ' + ((typeof h264 !== 'undefined' && h264 && h264.configured) ? '已配置' : '未配置')
                + '  最近收数据=' + (_mAge >= 0 ? (_mAge + 's 前') : '从未')
                + '  模式=' + _mode);
              if (_rs === 1 && !(h264 && h264.configured) && _mAge >= 3) {
                L.push('   → 连接在、但 3 秒以上没收到数据：服务端可能没发 init（看日志 [codec-switch-fallback]）');
              } else if (_rs === 3) {
                L.push('   → 连接已关闭：正在重连循环里（看服务端 [ws-deny] / [ws-fail]）');
              }
            } catch (e9) { L.push('④ 本页通道   ：读取失败'); }
            finish(v.ok, v.why, v.probe, '');
          }).catch(function (e2) {
            L.push('③ 出帧状态    ：查询失败（' + String((e2 && e2.message) || e2).slice(0, 40) + '）');
            finish(v.ok, v.why, v.probe, '');
          });
        }
        var sock = null, timer = null;
        try {
          var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
          sock = new WebSocket(proto + '//' + location.host + '/ws-h264?k=' + encodeURIComponent(KEY) + '&probe=1');
        } catch (e3) { fin({ ok: false, why: 'new WebSocket 抛错：' + String(e3) }); return; }
        timer = setTimeout(function () { try { sock.close(); } catch (e4) { } fin({ ok: false, why: '8 秒没有响应（握手被中间设备卡住）' }); }, 8000);
        sock.onmessage = function (ev) {
          if (typeof ev.data !== 'string') return;
          var m = null;
          try { m = JSON.parse(ev.data); } catch (e5) { return; }
          if (m && m.type === 'probe') { try { clearTimeout(timer); } catch (e6) { } try { sock.close(); } catch (e7) { } fin({ ok: true, probe: m }); }
        };
        sock.onclose = function (ev) {
          try { clearTimeout(timer); } catch (e8) { }
          fin({ ok: false, why: '连接被关闭 code=' + ((ev && ev.code) | 0) + ((ev && ev.reason) ? (' reason=' + ev.reason) : '') });
        };
      });
    }

    // ========================================================================
    // 2026-11-23【全面体检】一次点完：页面环境 / 三条 HTTP 链路 / 本页通道 /
    // 服务端编码器 / 服务端机器 / 已知问题标记 / 独立 WS 握手 / 综合结论。
    // 全部只读（probe=1 不加入观众、不启动编码器、不改设置）。旧版 paSelfTestOld 保留做对照。
    // ========================================================================
    function paSelfTest() {
      var L = [];
      // 2026-11-23【第二个用户·体检结论误导】：他的 ② 三个接口全「Failed to fetch」、⑩ WS 1006，
      // 说明"页面到电脑这条路根本不通"（页面能打开多半是 Service Worker 缓存里的旧副本）。
      // 但原结论让他"看服务端日志 [ws-deny]" —— 他连不上，根本看不到日志。
      // 这个变量记"三个接口里有没有一个通"，结论据此分流。
      var _serverReach = true;
      function P(s) { L.push(String(s)); try { paSelfTestShow(L.join('\n')); } catch (e) { } }
      function withTimeout(p, ms) {
        return Promise.race([p, new Promise(function (res) { setTimeout(function () { res(null); }, ms); })]);
      }
      function timedFetch(url, ms) {
        var s = Date.now();
        var pr = fetch(url, { cache: 'no-store' }).then(function (r) {
          return r.text().then(function (txt) { return { ok: r.ok, status: r.status, ms: Date.now() - s, body: txt }; });
        }).catch(function (e) { return { ok: false, status: 0, ms: Date.now() - s, err: String((e && e.message) || e) }; });
        return withTimeout(pr, ms).then(function (v) { return v || { ok: false, status: 0, ms: Date.now() - s, err: '超时' }; });
      }
      var ver = '?';
      try { ver = PA_PAGE_VER; } catch (e1) { }
      P('轻屏 · 连接体检   ' + new Date().toLocaleTimeString());
      P('页面 ' + ver);
      P('────────────────────');
      P('① 页面环境');
      try {
        P('   协议 ' + (window.isSecureContext ? 'HTTPS（有 WebCodecs）' : 'HTTP（没有 WebCodecs）'));
        var hc = window.__hevcCap || {};
        P('   WebCodecs ' + (window.VideoDecoder ? '有' : '无') + '  硬解HEVC wc=' + (hc.wc | 0) + '/hw=' + (hc.hw | 0) + '/m10=' + (hc.main10 | 0));
        P('   屏幕 ' + (window.screen ? (screen.width + 'x' + screen.height) : '?') + ' @' + ((window.devicePixelRatio || 1).toFixed(2)) + 'x'
          + '  rtt=' + ((typeof rttMs === 'number') ? rttMs : '?') + 'ms');
        P('   设备判定 ' + ((typeof IS_DESKTOP !== 'undefined' && IS_DESKTOP) ? '电脑浏览器' : '手机/平板'));
      } catch (e2) { P('   读取失败'); }
      Promise.all([
        timedFetch('/health', 8000),
        timedFetch('/h264-status', 8000),
        timedFetch('/clarity-diag?fmt=json', 20000)
      ]).then(function (arr) {
        var hr = arr[0], sr = arr[1], dr = arr[2];
        var st = null, dg = null;
        try { st = sr.ok ? JSON.parse(sr.body) : null; } catch (e4) { st = null; }
        try { dg = dr.ok ? JSON.parse(dr.body) : null; } catch (e5) { dg = null; }
        P('');
        P('② 页面→服务端');
        // 2026-11-23：三接口全失败 = "这条路不通"，不是"服务端拒绝"。
        // 页面本身还能显示，多半是 Service Worker 里缓存的旧副本（⑨ 里能看到 SW 是否接管）。
        _serverReach = !!(hr.ok || sr.ok || dr.ok);
        P('   /health       ' + (hr.ok ? ('200 ' + hr.ms + 'ms') : ('失败 ' + (hr.err || hr.status))));
        if (hr.ok && hr.body) {
          try {
            var hb = hr.body;
            var pick = function (k) { var m = new RegExp(k + '=([^\\s]+)').exec(hb); return m ? m[1] : '?'; };
            P('   观众 viewers=' + pick('viewers') + ' jv=' + pick('jv') + ' s264=' + pick('s264'));
            P('   source=' + pick('source') + ' age=' + pick('age') + ' lag=' + pick('lag') + ' drop10=' + pick('drop10'));
          } catch (e6) { }
        }
        P('   /h264-status  ' + (sr.ok ? ('200 ' + sr.ms + 'ms') : ('失败 ' + (sr.err || sr.status))));
        P('   /clarity-diag ' + (dr.ok ? ('200 ' + dr.ms + 'ms') : ('失败 ' + (dr.err || dr.status))));
        P('');
        P('③ 本页通道');
        try {
          var w = (typeof h264 !== 'undefined' && h264) ? h264.ws : null;
          var rs = w ? w.readyState : -1;
          var mAge = (typeof h264 !== 'undefined' && h264 && h264.lastMsgAt) ? Math.round((Date.now() - h264.lastMsgAt) / 1000) : -1;
          P('   WS readyState=' + rs + '（1连/3关/-1没建） ' + ((h264 && h264.configured) ? '已配置' : '未配置')
            + '  最近数据 ' + (mAge >= 0 ? (mAge + 's 前') : '从未'));
          P('   模式=' + ((typeof state !== 'undefined' && state) ? state.mode : '?')
            + ' 编码=' + ((h264 && h264.codec) || '?') + ' 流=' + ((((h264 && h264.stream) | 0) || 1))
            + ' 解码fps=' + Math.round((h264 && h264.fps) || 0) + ' 呈现fps=' + Math.round((h264 && h264.dispFps) || 0));
        } catch (e7) { P('   读取失败'); }
        P('');
        P('④ 服务端编码器');
        if (st) {
          P('   ' + (st.enabled ? '启用' : '未启用') + ' ' + (st.capable === false ? ('暂不可用(' + (st.reason || '') + ')') : '可用') + '  后端=' + (st.encoder || '?'));
          P('   ' + (st.width || 0) + 'x' + (st.height || 0) + '@' + (st.fps || 0) + ' ' + (st.kbps || 0) + 'k  abr=' + (st.abrKbps || 0)
            + '  最近帧 ' + Math.round(Number(st.frameAgeMs) || 0) + 'ms');
          P('   丢帧=' + (st.wsDrops || 0) + ' gap=' + (st.wsGaps1 || 0) + ' wsHevc=' + (st.wsHevc | 0) + ' native=' + (st.nativeEncoder ? 1 : 0)
            + ' dual=' + (st.dual ? ((st.dual.w || '?') + 'x' + (st.dual.h || '?')) : '关'));
          // 2026-11-24：wsHevc=0 时把原因写出来（以前完全没有，客户截图看不出为什么没有 HEVC）
          try {
            if (!(st.wsHevc | 0) && st.wsHevcWhy) P('   HEVC 未启用原因 ' + String(st.wsHevcWhy).slice(0, 90));
            if ((st.hevcEncOk === 0) && st.hevcEncWhy) P('   HEVC 实测编不出帧 ' + String(st.hevcEncWhy).slice(0, 80));
          } catch (eWH) { }
          // 2026-11-23【IPv6 视角】：这台被控电脑有没有公网 IPv6 —— 决定 "远程时能不能不经 NAT 直连"。
          try {
            const _v6 = String((st && st.ipv6) || '');
            P('   被控端 IPv6  ：' + (_v6
              ? ('有（' + _v6 + '）—— 手机也走 IPv6 就能直连，不需要打洞')
              : '没有 —— 远程只能靠 IPv4 打洞，对称 NAT 下会走中继'));
          } catch (eV6) { }
          // 2026-11-26【档位为什么被压·一行说清】：链路判定（中继/直连）+ 依据 + 阶梯 + 兜底帽。
          // 客户把「连接自检」截图发过来时，这一行就能回答"凭什么说我走中继、凭什么给我 1280"。
          try {
            var _lk = st.link || {};
            if (_lk.kind) {
              P('   链路判定     ：' + _lk.kind + (_lk.relay ? ('（' + _lk.relay + '）') : '')
                + '  依据 ' + String(_lk.why || '?').slice(0, 64)
                + (_lk.peerHsAgeMs != null ? ('；握手 ' + Math.round(Number(_lk.peerHsAgeMs) / 1000) + 's 前') : '')
                + '；' + Math.round((Number(_lk.ageMs) || 0) / 1000) + 's 前探测');
            } else {
              P('   链路判定     ：未判定（' + String(_lk.why || '没有活跃移动端 / 还没探到') + '）');
            }
            var _po = st.policy || {};
            if (_po.enforced && _po.caps) {
              P('   自动档策略   ：第 ' + ((_po.tier | 0) + 1) + '/' + (_po.ladder || 5) + ' 级 → 上限 '
                + _po.caps.w + ' 宽 / ' + _po.caps.fps + 'fps / ' + Math.round((Number(_po.caps.kbps) || 0) / 1000) + 'M（手动档不受此限）');
            }
            var _fc = st.fallbackCap;
            if (_fc && _fc.capped) {
              P('   兜底编码帽   ：' + _fc.enc + ' 最高 ' + _fc.width + ' 宽 / ' + _fc.fps + 'fps（你选的是 ' + _fc.askedW + 'x@' + _fc.askedFps + '）');
            }
          } catch (eLK) { }
          if (dg && dg.rtc) {
            P('   RTC会话=' + (dg.rtc.sessions | 0) + ' 第二路=' + (((dg.s2 && dg.s2.sessions) | 0))
              + ' 服务已运行 ' + (dg.uptimeSec || 0) + 's');
          }
        } else P('   查询失败');
        P('');
        P('⑤ 服务端机器');
        if (dg) {
          P('   ' + (dg.verdict || '?') + '  ' + (dg.human || ''));
          P('   类型=' + (dg.machine || '?') + ' 后端=' + (dg.encoderBackend || '?') + ' 等级=' + ((dg.device && dg.device.name) || '?'));
          var pr = dg.probes || {};
          P('   采集=' + (pr.capture && pr.capture.ok ? '通过' : '失败') + ' 编码=' + (pr.encode && pr.encode.ok ? '通过' : '失败')
            + (pr.encode && pr.encode.ok ? ('（' + (st && st.encKind === 'mf' ? 'h264_mf' : 'h264_nvenc') + '，硬件）') : ''));
          if (dg.reason) P('   上次失败 ' + String(dg.reason).slice(0, 80));
        } else P('   查询失败');
        P('');
        P('⑥ 已知标记');
        try {
          P('   HEVC暂停=' + (window.__hevcBlocked ? '是' : '否')
            + ' WS-HEVC失败=' + (window.__paWsHevcFailed === 1 ? '是' : '否')
            + ' RTC已关=' + (window.__paRtc264OffMem ? '是' : '否')
            + ' 原生接管=' + (window.__paNativeSusp ? '是' : '否'));
          if (window.__paLowWhy) P('   低频原因 ' + window.__paLowWhy);
          if (window.__paHevcSrvWhy) P('   电脑端原因 ' + window.__paHevcSrvWhy);
        } catch (e8) { }
        // ⑦ 音频（客户反馈"声音变怪/没声音"时唯一能看的地方）
        P('');
        P('⑦ 音频');
        try {
          var pcm = window.__pcm || null;
          var ac = pcm && pcm.ctx;
          P('   AudioContext ' + (ac ? (ac.state + ' ' + (ac.sampleRate | 0) + 'Hz') : '未建立')
            + '  引擎 ' + (pcm ? (pcm.worklet ? 'AudioWorklet' : 'ScriptProcessor(兼容模式)') : '-'));
          P('   已收块 ' + ((pcm && pcm.chunks) | 0) + '  声音开关 ' + ((typeof state !== 'undefined' && state && state.audio) ? '开' : '关'));
        } catch (e11) { P('   读取失败'); }
        // ⑧ 输入
        P('');
        P('⑧ 输入');
        try {
          // 输入实际走的是视频那条 WS（{"t":"in"}）或 /input POST，没有独立通道
          var _vw = (typeof h264 !== 'undefined' && h264) ? h264.ws : null;
          P('   控制开关 ' + ((typeof state !== 'undefined' && state && state.control) ? '开' : '关')
            + '  最近输入 ' + (window.__paLastInputAt ? (Math.round((Date.now() - window.__paLastInputAt) / 1000) + 's 前') : '从未'));
          P('   输入通道 ' + (_vw ? ('走视频 WS（readyState=' + _vw.readyState + '）') : 'WS 未建立 → 会退回 /input POST'));
        } catch (e12) { P('   读取失败'); }
        // ⑨ 版本 / 地址 / 缓存（"改了没生效"的头号原因）
        P('');
        P('⑨ 版本与地址');
        try {
          var sv = (st && st.pv) ? String(st.pv) : '?';
          P('   页面 ' + ver + '   服务端 ' + (sv === '?' ? '未取到（电脑端没应答）' : sv)
            + (sv === '?' ? '' : ((sv !== ver) ? '  ⚠ 不一致：页面是旧缓存，强制刷新一次' : '  一致')));
          P('   地址 ' + location.host + '  ' + (function () {
            var h = location.hostname || '';
            if (/^(127\.|localhost)/.test(h)) return '本机';
            if (/^100\./.test(h)) return 'Tailscale IP';
            if (/ts\.net$/i.test(h)) return 'Tailscale 域名';
            if (/^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(h)) return '局域网';
            return '未知';
          })());
          P('   Service Worker ' + ((navigator.serviceWorker && navigator.serviceWorker.controller) ? '已接管（旧缓存常见来源）' : '未接管')
            + '  App壳=' + (window.paAppBridge ? '是' : '否') + '  原生接管=' + (window.__paNativeSusp ? '是' : '否'));
        } catch (e13) { P('   读取失败'); }
        P('');
        P('⑩ 独立 WS 握手（不影响正在看的连接）…');
        var sock = null, timer = null, done = false;
        function conclude(s) {
     if (done) return;
     done = true;
     // 2026-11-24【网络与中继归因】用户第二常问的两句：「我有没有 IPv6？」「为什么电脑和手机走的不是同一个中继？」
     // 这里一次性给答案：电脑 IPv6 / 两端各自的家中继 / 是否直连 / 手机 v4·v6 实测。
     try {
       P('');
       P('⑪ 网络与中继（IPv4 / IPv6）');
       var nd = (st && st.netDiag) || {};
       var _pc6 = String((st && st.ipv6) || '');
       var _stOk = !!st;   // 2026-11-24：拿不到 /h264-status 时，"电脑 IPv6 没有 / 中继 ?" 是**假结论**，必须标明
       P('   电脑 IPv6 ' + (_stOk ? (_pc6 ? ('有（' + _pc6 + '）') : '没有') : '未取到（电脑端没应答）'));
       P('   电脑中继 ' + (_stOk ? (nd.selfDerpCity || nd.selfDerp || '?') : '未取到')
         + '   手机上中继 ' + (_stOk ? (nd.peerDirect ? '直连（不走中继）' : (nd.peerRelay || '?')) : '未取到'));
       if (!_stOk) P('   ⚠ 本节其余项都依赖电脑端应答：先修上面的三个接口超时（电脑没睡眠 / Tailscale 在线 / 同一账号），别把"没有/?"当真结论');
       if (!nd.peerDirect && nd.selfDerpCity && nd.peerRelay && nd.selfDerpCity !== nd.peerRelay) {
         P('   ⚠ 两端家不同 → 流量要 DERP→DERP 转发（往返 = 两段之和），这就是"绕路"');
       }
       try {
         var _ac = Number(nd.peerAddrCount) || 0;
         // 2026-11-24【实测修正】：真机出现过 Addrs=[] 但 CurAddr 有值（已经直连）——
         // 所以"候选 0 个"只在**没直连**时才说明问题，别把已直连的机器误报成只能中继。
         // 另外：电脑端没应答（!st）时这一整段都是空数据，不能输出"0 个"这种假结论。
         if (!_stOk) { /* 上面已经提示"未取到" */ }
         else if (nd.peerDirect) {
           P('   直连方式 ' + (nd.kind || '?') + '（' + String(nd.peerCurAddr || '').slice(0, 44) + '）→ 不经中继，延迟最低');
         } else if (_ac === 0) {
           P('   手机打洞地址 0 个 → 只能走中继（常见原因：手机上还有别的 VPN/代理接管、UDP 被禁、Tailscale 被电池限制）');
         } else {
           P('   手机打洞地址 ' + _ac + ' 个，但没打成（多为对称 NAT / 防火墙）');
         }
       } catch (ea) { }
       var p4 = window.__paV4Probe, p6 = window.__paV6Probe;
       if (p6 === undefined) {
         try {
           // 2026-11-27【F17】v4 / v6 必须分开探测：
           //  · 原来 v6 用的是 api64.ipify.org —— 它**不会告诉你返回的是 v4 还是 v6**，
           //    于是"手机能出网（返回了一个 v4）"会被当成"手机有 IPv6"；
           //  · 探测被拦（返回空）又被写成"没有 / 被拦"，再推出"手机侧没下发 IPv6"这种**假结论**。
           //    真实反馈：同一屏里 Tailscale 明明已经用 IPv6 直连，下面却让客户去"开 IPv6"。
           // 现在：api4 只收 v4 形态、api6 只收 v6 形态；拿不到就说"未探测到"，不下结论。
           fetch('https://api4.ipify.org', { cache: 'no-store' }).then(function (r) { return r.text(); })
             .then(function (t) {
               var s = String(t || '').trim();
               window.__paV4Probe = (s.indexOf('.') > 0 && s.indexOf(':') < 0) ? s.slice(0, 48) : '';
             }).catch(function () { window.__paV4Probe = ''; });
           fetch('https://api6.ipify.org', { cache: 'no-store' }).then(function (r) { return r.text(); })
             .then(function (t) {
               var s = String(t || '').trim();
               window.__paV6Probe = (s.indexOf(':') > 0) ? s.slice(0, 48) : '';
             }).catch(function () { window.__paV6Probe = ''; });
         } catch (e0) { }
       }
       // 硬证据：电脑端已经报"直连 + 地址是 IPv6" → 手机**确实**有 IPv6（比自己的探测可靠得多）
       var _peer6 = false;
       try {
         _peer6 = !!(nd.peerDirect && /ipv6/i.test(String(nd.kind || ''))
           && String(nd.peerCurAddr || '').indexOf(':') >= 0);
       } catch (e3) { _peer6 = false; }
       P('   手机 IPv4 ' + (p4 === undefined ? '探测中…（再点一次自检看结果）'
         : (p4 ? p4 : '未探测到（可能真没下发，也可能 api4.ipify.org 被拦）')));
       if (_peer6) {
         P('   手机 IPv6 有（Tailscale 已用它直连：' + String(nd.peerCurAddr || '').slice(0, 44) + '）→ 以这条为准');
       } else {
         P('   手机 IPv6 ' + (p6 === undefined ? '探测中…（再点一次自检看结果）'
           : (p6 ? p6 : '未探测到（可能真没下发，也可能 api6.ipify.org 被拦）')));
       }
       try {
         if (_peer6) P('   判定：已经在 IPv6 上直连（延迟最低）→ 不需要再纠结 IPv4 / IPv6 探测结果');
         else if (p6 && _pc6) P('   判定：两端都有 IPv6 → 具备直连前提；仍走中继就查 UDP 41641 / Tailscale 登录 / 防火墙');
         else if (p6 && !_pc6) P('   判定：手机有 IPv6、电脑没有 → 先在电脑或路由器打开 IPv6');
         else if (!p6 && _pc6) P('   判定：这次没探测到手机 IPv6（可能没下发，也可能探测被拦）→ 先看上面第①节的直连状态，别急着改网络');
       } catch (e1) { }
     } catch (e2) { }
     P(''); P('结论：' + s); P(''); P('（点这里关闭）');
   }
        var proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
        try { sock = new WebSocket(proto + '//' + location.host + '/ws-h264?k=' + encodeURIComponent(KEY) + '&probe=1'); }
        catch (e9) { conclude('浏览器无法创建 WebSocket：' + String(e9)); return; }
        timer = setTimeout(function () { try { sock.close(); } catch (e) { } conclude('WS 握手 8 秒无响应：被网络/代理卡住了。'); }, 8000);
        sock.onmessage = function (ev) {
          if (typeof ev.data !== 'string') return;
          var m = null; try { m = JSON.parse(ev.data); } catch (e) { }
          if (!m || m.type !== 'probe') return;
          try { clearTimeout(timer); } catch (e) { }
          try { sock.close(); } catch (e) { }
          if (done) return;
          P('   握手 通（服务端已接受）');
          P('   服务端编码器 ' + (m.running ? ('在跑 ' + (m.encoder || '')) : '没在跑') + '  init=' + (m.hasInit ? ('有 ' + (m.codec || '')) : '无'));
          var httpOk = hr.ok && sr.ok;
          var myWs = (typeof h264 !== 'undefined' && h264) ? h264.ws : null;
          var myRs = myWs ? myWs.readyState : -1;
          var myCfg = !!(typeof h264 !== 'undefined' && h264 && h264.configured);
          var v;
          if (!httpOk) v = '页面连不上电脑（HTTP 就失败）→ 查地址/密钥/Tailscale。';
          else if (!m.hasInit) v = '服务端编码器还没产出参数集 → 打开「定位问题」看采集/编码探针，或等几秒再测。';
          else if (myRs !== 1) v = '本页 WebSocket 没连上（readyState=' + myRs + '）→ 看服务端日志 [ws-deny] / [ws-fail]。';
          else if (!myCfg) v = '本页已连但解码器没配置 → 服务端没发 init（看日志 [codec-switch-fallback]）。';
          else v = '链路正常、正在收流。若画面不出，属解码/渲染侧：清站点数据或换浏览器。';
          conclude(v);
        };
        sock.onclose = function (ev) {
          try { clearTimeout(timer); } catch (e) { }
          if (done) return;
          P('   握手 失败 code=' + ((ev && ev.code) | 0) + ((ev && ev.reason) ? (' reason=' + ev.reason) : ''));
          // 2026-11-23【第二个用户】：等 ② 的结果落定再下结论（1006 往往比 ② 先到）。
          // ② 全失败 → 这台电脑现在压根连不上，首要是查 Tailscale / 电脑是否睡眠，而不是看日志。
          setTimeout(function () {
            if (done) return;
            if (_serverReach === false) {
              conclude('这台电脑现在**连不上**（页面能打开多半是缓存的旧副本）。'
                + '按顺序查：①电脑没睡眠/关机 ②电脑右下角 Tailscale 在运行且已登录（不是灰色/未登录）'
                + ' ③手机装的是同一个 Tailscale 账号。这三样都好了还不行，再点「重新连接」。');
            } else {
              conclude('视频流握手被拒或被网络阻断（1006 最常见）→ 看服务端日志 [ws-deny]，并试无痕模式。');
            }
          }, 600);
        };
      }).catch(function (e10) {
        P('');
        P('自检异常：' + String((e10 && e10.message) || e10));
        P('（点这里关闭）');
      });
    }

    var stBtn = document.getElementById('paSelfTest');
    if (stBtn) stBtn.addEventListener('click', function (e) {
      try { e.preventDefault(); e.stopPropagation(); } catch (e0) { }
      try { paSelfTest(); } catch (e1) { }
    });

    // 2026-11-09：抽屉里的「重新连接」——重新加载页面即重建 WebRTC 会话
    var rc = document.getElementById('paReconnect');
    if (rc) rc.addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      // 2026-11-10：重连先清掉 WebRTC 退避标记（否则会一直停在 WS 回落路径上）
      try { sessionStorage.removeItem('rtc264OffAt'); } catch (err0) { }
      try { location.reload(); } catch (err) { }
    });
  } catch (e) { }
})();
</script>
<script>
/* 2026-11-27（用户要求「抽屉合并」，以及右键那一格只在需要时出现）：
   ① 清晰 / 流畅 合成一个可见的「画质」格子。两个老按钮仍然留在 DOM 里当状态载体，
      也仍然是唯一的执行入口 —— 这里只做「读状态 + 转发点击」，不复制任何模式切换逻辑。
      别处那 10 个 btnCrisp / btnSmooth 调用点（:1703 / :5611 / :6337 / :9690 等）继续原样工作。
   ② 右键语义（按住 / 开关）只在游戏鼠标开启时才有意义：没开的时候那一格收起来。
   两条都用 MutationObserver 跟 class，不侵入原有 paint 函数，少一处耦合。 */
(function () {
  try {
    var qBtn = document.getElementById('qualityBtn');
    var qHi = document.getElementById('mCrisp');
    var qLo = document.getElementById('mSmooth');
    if (qBtn && qHi && qLo) {
      var paintQ = function () {
        var hi = qHi.classList.contains('on');
        qBtn.textContent = hi ? '画质：清晰' : '画质：流畅';
        qBtn.classList.toggle('on', hi);
        try { qBtn.title = hi ? '当前清晰（HEVC 高清）：点一下切到流畅' : '当前流畅（弱网/省流）：点一下切到清晰'; } catch (t0) { }
      };
      try { new MutationObserver(paintQ).observe(qHi, { attributes: true, attributeFilter: ['class'] }); } catch (m0) { }
      try { new MutationObserver(paintQ).observe(qLo, { attributes: true, attributeFilter: ['class'] }); } catch (m1) { }
      paintQ();
      qBtn.addEventListener('click', function (e) {
        try { e.preventDefault(); e.stopPropagation(); } catch (e0) { }
        try { (qHi.classList.contains('on') ? qLo : qHi).click(); } catch (e1) { }
        setTimeout(paintQ, 80);
      });
    }
    var gmEl = document.getElementById('gmBtn');
    var grEl = document.getElementById('gmRightBtn');
    if (gmEl && grEl) {
      var paintGr = function () {
        grEl.style.display = gmEl.classList.contains('on') ? '' : 'none';
      };
      try { new MutationObserver(paintGr).observe(gmEl, { attributes: true, attributeFilter: ['class'] }); } catch (m2) { }
      paintGr();
    }
    /* 2026-11-27（用户要求）：命令并进键盘栏。键盘栏 / 命令栏各有一排小页签，
       点「命令」= 调一次原来那个隐藏按钮 #cmdBtn（它负责关键盘、开命令栏），
       点「键盘」= 调 #kbBtn。**不复制任何显隐逻辑**，两个栏还是原来那套 .on 状态。
       ⚠ 只在目标没开时才转发，否则 toggle 会把已经打开的那条关掉。 */
    var kbBarEl = document.getElementById('kbbar');
    var cmdBarEl = document.getElementById('cmdbar');
    var kbToggle = document.getElementById('kbBtn');
    var cmdToggle = document.getElementById('cmdBtn');
    var tabBtns = document.querySelectorAll('.paBarTabs button');
    if (kbBarEl && cmdBarEl && kbToggle && cmdToggle && tabBtns.length) {
      var paintTabs = function () {
        var cmdOn = cmdBarEl.classList.contains('on');
        for (var ti = 0; ti < tabBtns.length; ti++) {
          tabBtns[ti].classList.toggle('on', tabBtns[ti].getAttribute('data-pa-tab') === (cmdOn ? 'cmd' : 'kb'));
        }
      };
      try { new MutationObserver(paintTabs).observe(kbBarEl, { attributes: true, attributeFilter: ['class'] }); } catch (m5) { }
      try { new MutationObserver(paintTabs).observe(cmdBarEl, { attributes: true, attributeFilter: ['class'] }); } catch (m6) { }
      for (var tb = 0; tb < tabBtns.length; tb++) {
        tabBtns[tb].addEventListener('click', function (ev) {
          try { ev.preventDefault(); ev.stopPropagation(); } catch (e0) { }
          var want = this.getAttribute('data-pa-tab');
          try {
            if (want === 'cmd') { if (!cmdBarEl.classList.contains('on')) cmdToggle.click(); }
            else { if (!kbBarEl.classList.contains('on')) kbToggle.click(); }
          } catch (e1) { }
          setTimeout(paintTabs, 40);
        });
      }
      paintTabs();
      var cmdX = document.getElementById('cmdClose');
      if (cmdX) cmdX.addEventListener('click', function (ev2) {
        try { ev2.preventDefault(); ev2.stopPropagation(); } catch (e2) { }
        try { cmdBarEl.classList.remove('on'); cmdToggle.classList.remove('on'); } catch (e3) { }
        setTimeout(paintTabs, 40);
      });
    }
    /* 2026-11-28：电脑浏览器的「键盘」按钮已按用户要求恢复显示，
       命令不再需要额外的抽屉入口（它就在键盘栏的第二个页签里），这里的东西整块删掉。 */
    /* ===== 剪贴板自动同步（2026-11-27，用户要求「只在 App 里做」）=================
       分工：页面负责 HTTP（它手里有 KEY，也替 WebView 处理过证书），壳负责剪贴板本身
       （浏览器里读写手机剪贴板都要用户手势，做不到自动）。
       协议：
         · 壳检测到手机剪贴板变了 → evaluateJavascript 调 window.paClipPush(文本) → 这里 POST /clipboard
         · 壳每 4 秒（仅前台 + 开关打开）调 window.paClipPull() → 这里 GET /clipboard，
           发现变了就交给壳 window.paAppBridge.setClipboard(文本) 写进手机剪贴板
       开关只在「设置 → 功能 → 剪贴板」里出现，且只在壳提供 setClipboard 时显示。
       ⚠ 没有 bridge（浏览器）时这里整套是空转，不发任何请求。 */
    var clipBridgeOk = !!(window.paAppBridge && typeof window.paAppBridge.setClipboard === 'function');
    var clipSyncOn = false;
    try { clipSyncOn = !!(clipBridgeOk && localStorage.getItem('pa.clipSync') === '1'); } catch (ec0) { }
    var clipLastSeen = '';
    function clipApply(on, restore) {
      clipSyncOn = !!(on && clipBridgeOk);
      try { localStorage.setItem('pa.clipSync', clipSyncOn ? '1' : '0'); } catch (ec1) { }
      try {
        var br = window.paAppBridge;
        if (br && br.clipSync) {
          if (restore) {
            // 页面加载恢复：告诉壳"这不是用户刚拨的开关"，别把刚复制的内容当成基线吞掉
            try { br.clipSync(clipSyncOn, true); } catch (eR) { br.clipSync(clipSyncOn); }
          } else {
            br.clipSync(clipSyncOn);
          }
        }
      } catch (ec2) { }
      if (clipSyncOn) setTimeout(function () { try { window.paClipPull(); } catch (ec3) { } }, 600);
    }
    window.__paClipSync = {
      on: function () { return clipSyncOn; },
      set: clipApply,
      supported: function () { return clipBridgeOk; }
    };
    window.paClipPush = function (text) {
      if (!clipSyncOn) return;
      var t = String(text == null ? '' : text);
      if (!t) return;
      try {
        fetch('/clipboard', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: t })
        }).catch(function () { });
      } catch (ec4) { }
    };
    window.paClipPull = function () {
      if (!clipSyncOn || !clipBridgeOk) return;
      try {
        fetch('/clipboard?_=' + Date.now(), { cache: 'no-store' })
          .then(function (r) { return r.json(); })
          .then(function (j) {
            if (!j || !j.ok) return;
            var t = String(j.text || '');
            if (!t || t === clipLastSeen) return;
            clipLastSeen = t;
            try { window.paAppBridge.setClipboard(t); } catch (ec5) { }
          })
          .catch(function () { });
      } catch (ec6) { }
    };
    // 上次开着同步、这次进来要接着生效 → 告诉壳重新开始监听与轮询。
    // 第二个参数 true = "这是页面恢复，不是用户刚拨开关"，壳据此不记基线（见 clipApply 注释）。
    if (clipSyncOn) {
      try {
        var br0 = window.paAppBridge;
        if (br0 && br0.clipSync) { try { br0.clipSync(true, true); } catch (eR0) { br0.clipSync(true); } }
      } catch (ec7) { }
    }
  } catch (e) { }
})();
</script>
</body></html>`;

// 页面版本：屏幕端和页面端共用同一个值（服务端 import 后做 __PAGE_VER__ 替换，
// 并在 /rtc264/offer 的日志里打出手机带上来 pv，用来识别"手机还在跑缓存旧页面"）。
export const PAGE_VER = '2026-11-29.01';
export const PAGE = (key, manifestHref = '/manifest.json') => PAGE_HTML
  .replace(/__PAGE_VER__/g, PAGE_VER)
  .replace(/__KEY__/g, encodeURIComponent(key))
  // 2026-11-17（补回被截断的一行）：这个文件尾部的替换链在一次编辑里被截掉了，
  // MANIFEST_HREF 占位符**永远没被替换** → 平板上 manifest 请求 401
  // （实测平板控制台：Manifest fetch from https://…/__MANIFEST_HREF__ failed, code 401），
  // 「添加到主屏幕」拿不到清单。这里用函数式替换把它接回来（避免 href 里的 $ 被当成替换模式）。
  .replace(/__MANIFEST_HREF__/g, () => String(manifestHref || '/manifest.json'))
  // 用函数式替换 + 全局：href 里带 & 和 sig，避免 $ 之类被 replace 当成替换模式；
  // 用 /g 是因为注释里也可能出现同一个占位符（踩过一次：只换第一处，href 反而没换）。
