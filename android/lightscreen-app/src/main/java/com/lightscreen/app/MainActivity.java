package com.lightscreen.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.DialogInterface;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Display;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.PermissionRequest;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * 轻屏 Android 壳（2026-11-12 第二版）
 *
 * 内核不变：WebView 直接加载网页版，后端/前端一行不改。
 *
 * 本版重点修两件事（用户反馈）：
 *   ① **地址只能填一次** —— 现在有三个入口随时改：
 *        - 右上角半透明小按钮（最直观）
 *        - 长按屏幕任意位置
 *        - 返回键（不要直接退出，容易误触）
 *      并且首次连不上会主动弹出来让你改，不会黑着不动。
 *   ② **支持 https** —— 之前只有 http（明文）。现在：
 *        - 输入不带协议头时**先试 https，失败自动回落 http**
 *        - 顶部小字显示当前实际用的是哪个协议，一眼能看到
 *
 * 另外收掉几个可能引起"不稳定"的点：
 *   - 不再手动 setLayerType(HARDWARE)（WebView 默认就是硬件加速，叠加自定义层反而可能花屏）
 *   - 刷新率请求只在首次创建与 onCreate 时做，不在每次 resume 反复切 mode
 *   - 页面加载失败时不再停在黑屏，而是提示并给入口
 *
 * 刻意保持**零第三方依赖**（不引 AndroidX / 不写 lambda）：用 SDK 自带工具链就能手工打包。
 */
public class MainActivity extends Activity {

    private static final String PREF = "lightscreen";
    private static final String KEY_URL = "url";
    private static final String DEFAULT_HOST = "192.168.1.100:8660";   // 2026-11-13 发布前清理：只放通用示例地址，不能带任何真实主机/IP
    /** 2026-11-12：版本号写进"更多"菜单标题。
     *  起因：改完 UI 重新打包后，因为复制命令路径写错，下载目录里留的还是旧包，
     *  用户下了旧包以为"没改"。有了版本号，一眼就能确认装的是哪一版。 */
    private static final String APP_VER = "v2.1 · 11-14";

    /** v1.7：网络失败后的退避重连（3s / 10s / 30s，之后每 30s 一次），成功加载后清零 */
    private int retryCount = 0;
    private android.os.Handler retryHandler;
    /** v1.7：页面是否支持"音量键调本机播放音量"（window.paVolumeStep）。-1 未知 / 0 否 / 1 是 */
    private int pageVolSupported = -1;
    /** v1.7：PiP（画中画）是否可用；进入 PiP 后退回普通界面时恢复沉浸 */
    private boolean inPip = false;

    // ---- v1.9：自带小窗（悬浮窗），给没有系统画中画的机型用 ----
    // 原理：把**现有的 WebView 从 Activity 里摘下来塞进一个 TYPE_APPLICATION_OVERLAY 悬浮窗**，
    // 不新建会话、不重连、不重编码；进程由前台服务保活，画面在悬浮窗里继续画。
    // 需要用户授权"显示在其他应用上层"（Settings.canDrawOverlays）。
    private WindowManager floatWm;
    private FrameLayout floatRoot;
    private View floatBar;
    private View floatResize;
    private View floatResizeL;   // 左下角缩放把手（与右下角对称，2026-11-14）
    private WindowManager.LayoutParams floatLp;
    private boolean inFloat = false;
    // 2026-11-14：返回键处理（先让页面关抽屉，再兜底弹 App 菜单）
    private boolean backPending = false;
    private android.os.Handler backHandler;
    private float fDragX, fDragY;
    private int fDragPx, fDragPy;
    private float fResX, fResY;
    private int fResPx;
    private int fResW, fResH;

    private WebView web;
    private FrameLayout root;

    /** https 尝试失败后要回落到的 http 地址（只回落一次） */
    private String fallbackUrl = "";
    private boolean triedFallback = false;
    private boolean refreshAsked = false;
    /** 2026-11-13：当前内容实际帧率对应的屏幕刷新目标（60/90/120）。
     *  以前 APK 无条件把屏幕钉在最高刷 + 每帧 invalidate，60fps 内容也按 120Hz 空转，
     *  这是“浏览器不烫、软件端很烫”的根因。现在只在内容 ≥ 约 90fps 时才请求高刷，
     *  60fps/30fps 自动回到 60Hz，并且不再跑每帧保活绘制。 */
    private int targetRefresh = 60;
    private int lastAppliedRefresh = 0;

    /**
     * 2026-11-12：**让系统认为这个 App 一直在动画**，从而把屏幕钉在高刷档。
     *
     * 起因：APK 实测 rAF 在 60~120 之间跳，平均只有 ~91Hz —— 屏幕明明支持 120，却只给 ~91。
     * 原因是 Android 的自适应刷新率：远控观看时用户不碰屏幕、原生层也没有动画，
     * 系统判定"空闲"，就把面板降到 60。
     *
     * 对策：用一个**空的 Choreographer 帧回调**持续申请下一帧（每帧一次，开销几乎为零），
     * 让 SurfaceFlinger 认为前台有持续动画 → 维持最高刷新率；
     * 同时每秒重新断言一次 preferredRefreshRate（部分 ROM 在焦点变化后会重置）。
     */
    private boolean keepAlive = false;
    private long keepAliveFrames = 0;
    private final android.view.Choreographer.FrameCallback keepAliveCb = new android.view.Choreographer.FrameCallback() {
        @Override public void doFrame(long frameTimeNanos) {
            if (!keepAlive) return;
            keepAliveFrames++;
            if ((keepAliveFrames % 120) == 0) reassertRefreshRate();
            try { android.view.Choreographer.getInstance().postFrameCallback(this); } catch (Throwable ignored) { }
        }
    };

    private void startKeepAlive() {
        if (targetRefresh <= 60) { stopKeepAlive(); return; }
        try { if (keepAliveView != null) keepAliveView.setVisibility(View.VISIBLE); } catch (Throwable ignored) { }
        if (keepAlive) return;
        keepAlive = true;
        // 2026-11-13 v1.5：只靠 1px 视图的 postInvalidateOnAnimation 驱动，不再额外挂
        // Choreographer 空回调。两者每帧都跑一遍纯属重复；高刷保活只保留真正会产生绘制的那条。
    }

    private void stopKeepAlive() {
        keepAlive = false;
        try { if (keepAliveView != null) keepAliveView.setVisibility(View.GONE); } catch (Throwable ignored) { }
    }

    /** 只在 resume/焦点变化/定期时重新断言，不做无意义的频繁 setAttributes */
    private void reassertRefreshRate() {
        applyRefreshRate(targetRefresh);
    }

    /**
     * 2026-11-13：按内容帧率请求屏幕刷新率。
     * 以前这里无条件找最高刷（165/120），再叠加每帧 invalidate，60fps 内容也把屏钉在最高刷，
     * 所以浏览器不烫、软件端烫。现在：
     *   实际内容 <75fps  → 60Hz
     *   ≥75fps           → 90/120Hz 中最接近的档
     * 高刷时仍用 1px 保活视图维持，60Hz 时完全停掉。
     */
    private void applyRefreshRate(int target) {
        try {
            Display d = getWindowManager().getDefaultDisplay();
            if (d == null) return;
            Display.Mode best = null;
            float bestDiff = 9999f;
            for (Display.Mode m : d.getSupportedModes()) {
                float diff = Math.abs(m.getRefreshRate() - target);
                if (diff < bestDiff) { bestDiff = diff; best = m; }
            }
            if (best == null) return;
            WindowManager.LayoutParams lp = getWindow().getAttributes();
            if (lp.preferredDisplayModeId != best.getModeId()) {
                lp.preferredDisplayModeId = best.getModeId();
                lp.preferredRefreshRate = best.getRefreshRate();
                getWindow().setAttributes(lp);
            }
            lastAppliedRefresh = target;
        } catch (Throwable ignored) { }
    }

    /** 页面/桥接上报实际帧率后调用；60 以下不再跑保活绘制。 */
    private void setTargetRefresh(int fps) {
        int target = (fps >= 100) ? 120 : (fps >= 75 ? 90 : 60);
        if (target == targetRefresh && target == lastAppliedRefresh) {
            if (target <= 60) stopKeepAlive();
            return;
        }
        targetRefresh = target;
        applyRefreshRate(target);
        if (target > 60) startKeepAlive(); else stopKeepAlive();
    }

    /**
     * 2026-11-12（v0.6）：**真正每帧绘制**的 1px 视图。
     *
     * 上一个版本用的"空 Choreographer 帧回调"只申请回调、不产生任何绘制，
     * 系统的自适应刷新率仍可能认为前台"没有动画"而降到 60。
     * 这个 1x1 的透明视图在 onDraw 里重新 invalidate → 每一帧都真的会走一次绘制，
     * SurfaceFlinger 必须按当前刷新率合成这个窗口，屏才能被钉在 120Hz。
     *
     * 代价：多一个 1px 的图层，每帧一次空绘制，可以忽略。
     */
    private class KeepAliveView extends View {
        KeepAliveView(android.content.Context c) { super(c); }
        @Override protected void onDraw(android.graphics.Canvas canvas) {
            if (keepAlive && targetRefresh > 60) postInvalidateOnAnimation();
        }
    }

    private KeepAliveView keepAliveView;

    private void installKeepAliveView() {
        if (keepAliveView != null) return;
        keepAliveView = new KeepAliveView(this);
        keepAliveView.setAlpha(0.01f);   // 几乎不可见，但仍然是"可见"的（太透明会被优化掉）
        keepAliveView.setBackgroundColor(0x01000000);
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(1, 1);
        lp.gravity = Gravity.BOTTOM | Gravity.END;
        root.addView(keepAliveView, lp);
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        requestImmersive();

        root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);

        // v1.7：WebView 的创建挪到 attachWebView()，渲染进程崩溃（onRenderProcessGone）
        // 之后可以用完全相同的参数重建一个，用户不需要杀进程重进。
        // 2026-11-12 第三版：**去掉 App 自己的浮层按钮**。
        // 用户要求：入口放进页面自己的「更多」抽屉里（那里本来就有 键盘/声音/控制/缩放/更多）。
        // 做法：addJavascriptInterface 注入 window.paAppBridge，页面检测到它就多显示一个"改地址"按钮，
        // 点它回调 openSettings()。浏览器里没有这个桥，所以那个按钮自然不出现 —— 一套页面两种体验。
        attachWebView();

        setContentView(root);
        // 2026-11-13 v1.6：不再安装 1px 保活视图。120fps 时页面本身每帧都在画，
        // WebView 持续出帧就足以让系统维持 120Hz；额外那层 1px 重绘是重复合成。
        // 若实测高刷掉档，再回退到 v1.5 的 keepAliveView。
        requestMaxRefreshRate();
        updatePipParams();   // v1.8：先把 PiP 参数挂上（不锁宽高比），进出 PiP 都用这套

        startKeepAliveService();
        startPageVersionWatch();   // v1.3：页面热更新（服务端版本一变就自动 reload）
        startFpsWatch();           // v1.4：按页面实际帧率自适应 60/90/120Hz，60fps 不再空转高刷

        String saved = prefs().getString(KEY_URL, "");
        if (saved == null || saved.trim().isEmpty() || !hasKey(saved)) {   // v1.2：地址里没有有效密钥就弹对话框（否则服务端拒绝 → 停在待机页，看着像黑屏）
            askUrl(firstRunSuggestion(), false);
        } else {
            loadSmart(saved);
        }
    }

    /** 地址里是否带了非空的密钥（?k=xxxx 或 &k=xxxx） */
    private boolean hasKey(String url) {
        try {
            return java.util.regex.Pattern.compile("[?&]k=[^&\\s]+").matcher(url).find();
        } catch (Throwable t) { return false; }
    }

    private int dp(int v) {
        return (int) (v * getResources().getDisplayMetrics().density + 0.5f);
    }

    /**
     * 2026-11-13：内网 / 本机地址判定（决定"自签名证书要不要放行"）。
     * 只认：localhost、127.0.0.1、::1、*.local/*.lan/*.internal、
     *       10/8、192.168/16、169.254/16、172.16-31/12、100.64-127/10（CGNAT / 自建内网）。
     * 公网域名/公网 IP 一律不放行 —— 这类地址应当有可信任证书，放行等于关掉证书校验。
     */
    private static boolean isPrivateHost(String host) {
        if (host == null) return false;
        String h = host.trim().toLowerCase();
        if (h.isEmpty()) return false;
        if (h.equals("localhost") || h.equals("127.0.0.1") || h.equals("::1") || h.equals("[::1]")) return true;
        if (h.endsWith(".local") || h.endsWith(".lan") || h.endsWith(".internal")) return true;
        if (h.startsWith("10.") || h.startsWith("192.168.") || h.startsWith("169.254.")) return true;
        try {
            if (h.startsWith("172.")) {
                int second = Integer.parseInt(h.split("\\.")[1]);
                return second >= 16 && second <= 31;
            }
            if (h.startsWith("100.")) {
                int second = Integer.parseInt(h.split("\\.")[1]);
                return second >= 64 && second <= 127;
            }
        } catch (Throwable ignored) { }
        return false;
    }

    // ---------------- 音频焦点（2026-11-12 v0.9） ----------------
    //
    // 为什么需要：没有音频焦点时，远端声音会和手机上的其它声音混在一起，
    // 来电话/放音乐也不会让位；更常见的问题是"切出去再回来声音没了"。
    //
    // 做法：申请 AUDIOFOCUS_GAIN（长期独占媒体焦点），拿到后正常播放；
    // 被别人抢走时把页面里的 <audio> 暂停，重新拿回时再播。
    // 页面的音频元素由网页自己创建，所以这里用 evaluateJavascript 控制它。
    private android.media.AudioManager audioMgr;
    private Object audioFocusReq;   // API26+ 用 AudioFocusRequest，低版本走老接口
    private boolean audioFocusHeld = false;

    private void requestAudioFocus() {
        try {
            if (audioFocusHeld) return;
            if (audioMgr == null) audioMgr = (android.media.AudioManager) getSystemService(AUDIO_SERVICE);
            if (audioMgr == null) return;
            if (Build.VERSION.SDK_INT >= 26) {
                android.media.AudioFocusRequest req = new android.media.AudioFocusRequest.Builder(
                        android.media.AudioManager.AUDIOFOCUS_GAIN)
                        .setAudioAttributes(new android.media.AudioAttributes.Builder()
                                .setUsage(android.media.AudioAttributes.USAGE_MEDIA)
                                .setContentType(android.media.AudioAttributes.CONTENT_TYPE_MOVIE)
                                .build())
                        .setWillPauseWhenDucked(true)
                        .setOnAudioFocusChangeListener(new android.media.AudioManager.OnAudioFocusChangeListener() {
                            @Override public void onAudioFocusChange(int change) { handleFocusChange(change); }
                        })
                        .build();
                audioFocusReq = req;
                audioFocusHeld = (audioMgr.requestAudioFocus(req) == android.media.AudioManager.AUDIOFOCUS_REQUEST_GRANTED);
            } else {
                audioFocusHeld = (audioMgr.requestAudioFocus(null,
                        android.media.AudioManager.STREAM_MUSIC,
                        android.media.AudioManager.AUDIOFOCUS_GAIN) == android.media.AudioManager.AUDIOFOCUS_REQUEST_GRANTED);
            }
        } catch (Throwable ignored) { }
    }

    private void abandonAudioFocus() {
        try {
            if (audioMgr == null) return;
            if (Build.VERSION.SDK_INT >= 26 && audioFocusReq != null) {
                audioMgr.abandonAudioFocusRequest((android.media.AudioFocusRequest) audioFocusReq);
            } else {
                audioMgr.abandonAudioFocus(null);
            }
        } catch (Throwable ignored) { }
        audioFocusHeld = false;
    }

    private void handleFocusChange(int change) {
        try {
            if (change == android.media.AudioManager.AUDIOFOCUS_LOSS ||
                change == android.media.AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
                audioFocusHeld = false;
                callPageAudio(false);
            } else if (change == android.media.AudioManager.AUDIOFOCUS_GAIN) {
                audioFocusHeld = true;
                callPageAudio(true);
            }
        } catch (Throwable ignored) { }
    }

    /**
     * 让页面暂停/继续播放声音。
     *
     * 2026-11-12 修（v1.1）：上一版去查 document.querySelectorAll('audio') —— 实测页面
     * **根本不用 <audio> 元素**，而是用 AudioContext + ScriptProcessor 直接灌 PCM
     * （页面里挂在 window.__pcm = { ctx, node, ... }）。所以那个实现等于空操作，
     * 用户反馈"没生效"就是这个原因。
     * 现在：优先 suspend/resume 那个 AudioContext；找不到再退回 <audio> 元素（兼容旧页面）。
     */
    private void callPageAudio(final boolean play) {
        try {
            String js = "(function(){"
                    + "try{var p=window.__pcm;if(p&&p.ctx){"
                    + (play ? "p.ctx.resume();" : "p.ctx.suspend();")
                    + "return;}}catch(e){}"
                    + "try{var a=document.querySelectorAll('audio');for(var i=0;i<a.length;i++){"
                    + (play ? "try{a[i].play();}catch(e2){}" : "try{a[i].pause();}catch(e2){}")
                    + "}}catch(e3){}"
                    + "})()";
            web.evaluateJavascript(js, null);
        } catch (Throwable ignored) { }
    }
    // ---------------- 页面热更新（2026-11-12 v1.3） ----------------
    //
    // 页面本身就在电脑上，改完立刻生效 —— 问题是 WebView 会一直用内存里的旧页面，
    // 用户得杀掉重开才看得到新版本。这里让 App 自己盯着服务端的页面版本：
    // 每 45 秒问一次 /page-ver?k=…，版本变了就自动 reload + 提示。
    // 以后改页面，手机上什么都不用做。
    private String pageVerSeen = "";
    private android.os.Handler verHandler;
    private Runnable verTask;

    private void startPageVersionWatch() {
        if (verTask != null) return;
        verHandler = new android.os.Handler(android.os.Looper.getMainLooper());
        verTask = new Runnable() {
            @Override public void run() {
                checkPageVersion();
                if (verHandler != null) verHandler.postDelayed(this, 45000);
            }
        };
        verHandler.postDelayed(verTask, 8000);
    }

    private void stopPageVersionWatch() {
        if (verHandler != null && verTask != null) verHandler.removeCallbacks(verTask);
        verHandler = null;
        verTask = null;
    }

    private void checkPageVersion() {
        final String url = prefs().getString(KEY_URL, "");
        if (url == null || url.isEmpty()) return;
        final String origin = originOf(url);
        final String key = keyOf(url);
        if (origin == null) return;
        new Thread(new Runnable() {
            @Override public void run() {
                try {
                    String endpoint = origin + "/page-ver" + (key.isEmpty() ? "" : ("?k=" + key));
                    java.net.HttpURLConnection c = (java.net.HttpURLConnection) new java.net.URL(endpoint).openConnection();
                    c.setConnectTimeout(6000);
                    c.setReadTimeout(6000);
                    c.setRequestProperty("cache-control", "no-store");
                    int code = c.getResponseCode();
                    if (code != 200) { c.disconnect(); return; }
                    java.io.InputStream is = c.getInputStream();
                    java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream();
                    byte[] buf = new byte[512];
                    int n;
                    while ((n = is.read(buf)) > 0) bo.write(buf, 0, n);
                    is.close();
                    c.disconnect();
                    String ver = new org.json.JSONObject(bo.toString("UTF-8")).optString("ver", "");
                    if (ver.isEmpty()) return;
                    if (pageVerSeen.isEmpty()) { pageVerSeen = ver; return; }
                    if (!ver.equals(pageVerSeen)) {
                        pageVerSeen = ver;
                        runOnUiThread(new Runnable() {
                            @Override public void run() {
                                try {
                                    android.widget.Toast.makeText(MainActivity.this, "页面已更新，自动重载", android.widget.Toast.LENGTH_SHORT).show();
                                } catch (Throwable ignored) { }
                                try { web.reload(); } catch (Throwable ignored) { }
                            }
                        });
                    }
                } catch (Throwable ignored) { }
            }
        }).start();
    }

    // ---------------- 自适应刷新率：页面实际帧率轮询 ----------------
    // 页面里的 window.__hqm.effFps 是服务端实际生效帧率（自动降档后也会变）。
    // 每 3 秒读一次，60fps 就 60Hz，90/120 才请求高刷；页面桥 setFps 也会即时推送。
    private android.os.Handler fpsHandler;
    private Runnable fpsTask;

    private void startFpsWatch() {
        if (fpsTask != null) return;
        fpsHandler = new android.os.Handler(android.os.Looper.getMainLooper());
        fpsTask = new Runnable() {
            @Override public void run() {
                pollPageFps();
                if (fpsHandler != null) fpsHandler.postDelayed(this, 3000);
            }
        };
        fpsHandler.postDelayed(fpsTask, 1500);
    }

    private void pollPageFps() {
        try {
            if (web == null) return;
            String js = "(function(){try{var h=window.__hqm;if(!h)return '';"
                    + "var f=Number(h.effFps||h.reqFps||0);return f>0?String(Math.round(f)):'';}catch(e){return '';}})()";
            web.evaluateJavascript(js, new ValueCallback<String>() {
                @Override public void onReceiveValue(String value) {
                    try {
                        if (value == null) return;
                        String v = value.replace("\"", "").trim();
                        if (v.isEmpty() || "null".equals(v)) return;
                        int f = Integer.parseInt(v);
                        if (f > 0) setTargetRefresh(f);
                    } catch (Throwable ignored) { }
                }
            });
        } catch (Throwable ignored) { }
    }

    private void stopFpsWatch() {
        if (fpsHandler != null && fpsTask != null) fpsHandler.removeCallbacks(fpsTask);
        fpsHandler = null;
        fpsTask = null;
    }

    /** 从完整地址里取 scheme://host[:port] */
    private String originOf(String url) {
        try {
            java.util.regex.Matcher m = java.util.regex.Pattern
                    .compile("^(https?://[^/?#]+)").matcher(url.trim());
            return m.find() ? m.group(1) : null;
        } catch (Throwable t) { return null; }
    }

    /** 从完整地址里取 ?k= 的值（没有就返回空串） */
    private String keyOf(String url) {
        try {
            java.util.regex.Matcher m = java.util.regex.Pattern
                    .compile("[?&]k=([^&\\s]+)").matcher(url);
            return m.find() ? m.group(1) : "";
        } catch (Throwable t) { return ""; }
    }
    /**
     * 注入给网页的桥（window.paAppBridge）。
     *
     * 只暴露两个方法：
     *   version()      → 版本号（页面可以显示在提示里）
     *   openSettings() → 弹出"修改电脑地址"对话框
     *
     * 注意：@JavascriptInterface 的方法在**后台线程**被调用，碰 UI 必须切回主线程。
     */
    private class AppBridge {
        @android.webkit.JavascriptInterface
        public String version() { return APP_VER; }

        /** 页面把“实际解码/呈现帧率”报给壳：60fps 就回 60Hz，不再把屏钉在 120。 */
        @android.webkit.JavascriptInterface
        public void setFps(final int fps) {
            runOnUiThread(new Runnable() {
                @Override public void run() { setTargetRefresh(fps); }
            });
        }

        @android.webkit.JavascriptInterface
        public void openSettings() {
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    askUrl(prefs().getString(KEY_URL, firstRunSuggestion()), false);
                }
            });
        }

        /** v2.0：页面「更多」里的小窗入口 → 把当前 WebView 搬进系统悬浮窗（不重连）。 */
        @android.webkit.JavascriptInterface
        public void floatWindow() {
            runOnUiThread(new Runnable() {
                @Override public void run() { toggleCompatFloat(); }
            });
        }

        /** 2026-11-14：页面返回键没东西可关时，让壳弹出自己的菜单（改地址/重连/小窗/退出）。 */
        @android.webkit.JavascriptInterface
        public void showAppMenu() {
            runOnUiThread(new Runnable() { @Override public void run() { showMenu(); } });
        }

        /** v2.0：页面可以据此判断"在 App 壳里"，决定要不要显示小窗按钮。 */
        @android.webkit.JavascriptInterface
        public boolean canFloat() { return true; }
    }

    private SharedPreferences prefs() {
        return getSharedPreferences(PREF, MODE_PRIVATE);
    }

    /** 首次运行给一个占位建议（用户自己改成自己的地址/密钥） */
    private String firstRunSuggestion() {
        return "https://" + DEFAULT_HOST + "/?k=";
    }

    // ---------------- 自适应刷新率（2026-11-13） ----------------
    // 不再在启动时无条件请求最高刷；等页面通过 paAppBridge.setFps() 上报实际帧率，
    // 或由 App 定时读取 window.__hqm.effFps 后决定 60/90/120。
    private void requestMaxRefreshRate() {
        setTargetRefresh(60);
    }

    private void requestImmersive() {
        try {
            Window w = getWindow();
            if (Build.VERSION.SDK_INT >= 30) {
                w.setDecorFitsSystemWindows(false);
                WindowInsetsControllerShim.hide(w);
            } else {
                w.getDecorView().setSystemUiVisibility(
                        View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                                | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                                | View.SYSTEM_UI_FLAG_FULLSCREEN
                                | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY);
            }
        } catch (Throwable ignored) { }
    }

    /** 把 API 30+ 的 insets controller 调用隔离开，避免低版本类加载问题 */
    private static final class WindowInsetsControllerShim {
        static void hide(Window w) {
            try {
                android.view.WindowInsetsController c = w.getInsetsController();
                if (c != null) {
                    c.hide(android.view.WindowInsets.Type.statusBars() | android.view.WindowInsets.Type.navigationBars());
                    c.setSystemBarsBehavior(android.view.WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                }
            } catch (Throwable ignored) { }
        }
    }

    // ---------------- 地址处理 ----------------
    /**
     * 智能加载：
     *   - 带 http:// 或 https:// → 直接用
     *   - 不带协议头 → **先试 https**（加密、优先），失败自动回落 http
     */
    private void loadSmart(String raw) {
        String u = (raw == null) ? "" : raw.trim();
        if (u.isEmpty()) return;

        boolean explicitHttp = u.regionMatches(true, 0, "http://", 0, 7);
        boolean explicitHttps = u.regionMatches(true, 0, "https://", 0, 8);

        if (explicitHttp || explicitHttps) {
            fallbackUrl = "";
            triedFallback = true;      // 用户显式指定协议 → 不自动改
            status(explicitHttps ? "HTTPS（加密）" : "HTTP（明文）");
            web.loadUrl(u);
            return;
        }

        // 没写协议：先 https，准备好 http 备胎
        String hostPart = u;
        if (hostPart.startsWith("//")) hostPart = hostPart.substring(2);
        fallbackUrl = "http://" + hostPart;
        triedFallback = false;
        status("先试 HTTPS…");
        web.loadUrl("https://" + hostPart);
    }

    private void status(String s) {
        // 用户明确要求不摆常驻状态文字（加密/明文/地址都不显示）。
        // 这里保留空实现：以后想改成"仅在出错时短暂提示"，在这里挂一个 2 秒后自动消失的 toast 即可。
    }

    private void remember(String url) {
        try { prefs().edit().putString(KEY_URL, url).apply(); } catch (Throwable ignored) { }
        try { addRecentUrl(url); } catch (Throwable ignored) { }
    }

    /** 地址输入框。allowClear 为 true 时给一个"清空重填"的提示 */
    private void askUrl(String initial, boolean fromFailure) {
        final EditText et = new EditText(this);
        et.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        et.setText(initial == null ? "" : initial);
        et.setSelectAllOnFocus(true);
        et.setHint("https://192.168.1.100:8660/?k=密钥");

        AlertDialog.Builder b = new AlertDialog.Builder(this)
                .setTitle("电脑地址")
                .setMessage(fromFailure
                        ? "这个地址打不开。可以改一下（填完整地址，含 ?k=密钥）"
                        : "填完整地址（含 ?k=密钥）。不写 http:// 或 https:// 时先试 HTTPS，失败自动回落 HTTP。")
                .setView(et)
                .setPositiveButton("连接", new DialogInterface.OnClickListener() {
                    @Override public void onClick(DialogInterface d, int w) {
                        String u = et.getText().toString().trim();
                        if (!u.isEmpty()) {
                            remember(u);
                            triedFallback = false;
                            loadSmart(u);
                        }
                    }
                })
                .setNegativeButton("取消", null);

        if (fromFailure) {
            b.setNeutralButton("用 HTTP 试", new DialogInterface.OnClickListener() {
                @Override public void onClick(DialogInterface d, int w) {
                    String u = et.getText().toString().trim();
                    if (!u.isEmpty()) {
                        if (u.startsWith("https://")) u = "http://" + u.substring(8);
                        else if (!u.startsWith("http://")) u = "http://" + u;
                        remember(u);
                        triedFallback = true;
                        loadSmart(u);
                    }
                }
            });
        }
        b.show();
    }

    // ---------------- 菜单 ----------------
    /** v1.7：菜单标题带上 WebView 内核版本，排障时一眼能看出"是不是老内核"。 */
    private String menuTitle() {
        return "轻屏 " + APP_VER + "  ·  WebView " + webViewVersion();
    }

    private void showMenu() {
        final String[] items = {"修改电脑地址", "最近地址", "检查更新", "重新连接", "刷新画面", "小窗（兼容模式）", "退出"};
        new AlertDialog.Builder(this)
                .setTitle(menuTitle())
                .setItems(items, new DialogInterface.OnClickListener() {
                    @Override public void onClick(DialogInterface d, int which) {
                        String label = items[which];
                        if (label.equals("修改电脑地址")) {
                            askUrl(prefs().getString(KEY_URL, firstRunSuggestion()), false);
                        } else if (label.equals("最近地址")) {
                            showRecentUrls();
                        } else if (label.equals("检查更新")) {
                            checkAppUpdate();
                        } else if (label.equals("重新连接")) {
                            triedFallback = false;
                            retryCount = 0;
                            loadSmart(prefs().getString(KEY_URL, ""));
                        } else if (label.equals("刷新画面")) {
                            triedFallback = false;
                            retryCount = 0;
                            web.reload();
                        } else if (label.equals("小窗（兼容模式）")) {
                            toggleCompatFloat();
                        } else {
                            finish();
                        }
                    }
                })
                .show();
    }

    // 2026-11-14：最近地址（最多 3 个，去重）—— 家里/公司/临时网络不用反复输地址和密钥
    private static final String KEY_RECENT = "recentUrls";
    private void addRecentUrl(String url) {
        try {
            if (url == null || url.trim().isEmpty()) return;
            String u = url.trim();
            java.util.ArrayList<String> list = new java.util.ArrayList<String>();
            String old = prefs().getString(KEY_RECENT, "");
            if (old != null && !old.isEmpty()) { for (String s : old.split("\\n")) { if (!s.trim().isEmpty()) list.add(s.trim()); } }
            list.remove(u);
            list.add(0, u);
            while (list.size() > 3) list.remove(list.size() - 1);
            StringBuilder sb = new StringBuilder();
            for (String s : list) { if (sb.length() > 0) sb.append("\\n"); sb.append(s); }
            prefs().edit().putString(KEY_RECENT, sb.toString()).apply();
        } catch (Throwable ignored) { }
    }
    private void showRecentUrls() {
        final java.util.ArrayList<String> list = new java.util.ArrayList<String>();
        try {
            String old = prefs().getString(KEY_RECENT, "");
            if (old != null && !old.isEmpty()) { for (String s : old.split("\\n")) { if (!s.trim().isEmpty()) list.add(s.trim()); } }
        } catch (Throwable ignored) { }
        if (list.isEmpty()) { toast("还没有最近使用的地址"); return; }
        final CharSequence[] labels = new CharSequence[list.size()];
        for (int k = 0; k < list.size(); k++) labels[k] = shorten(list.get(k));
        new AlertDialog.Builder(this).setTitle("最近地址")
                .setItems(labels, new DialogInterface.OnClickListener() {
                    @Override public void onClick(DialogInterface d, int which) {
                        String u = list.get(which);
                        remember(u);
                        triedFallback = false;
                        retryCount = 0;
                        loadSmart(u);
                    }
                }).show();
    }

    // 2026-11-14：检查安卓壳更新（读官网 version.json，只比 versionCode；有新版给下载按钮）
    private static final int APP_CODE = 210;   // 与 build-apk.ps1 的 -VersionCode 保持同步
    private static final String UPDATE_JSON = "https://menhuayuchen.github.io/phone-access-releases/android/version.json";
    private void checkAppUpdate() {
        new Thread(new Runnable() {
            @Override public void run() {
                String ver = "", url = "", notes = "";
                int code = 0;
                try {
                    java.net.HttpURLConnection c = (java.net.HttpURLConnection) new java.net.URL(UPDATE_JSON).openConnection();
                    c.setConnectTimeout(8000); c.setReadTimeout(8000);
                    c.setRequestProperty("cache-control", "no-store");
                    int rc = c.getResponseCode();
                    if (rc != 200) { c.disconnect(); toast("检查更新失败：HTTP " + rc); return; }
                    java.io.InputStream is = c.getInputStream();
                    java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream();
                    byte[] buf = new byte[1024]; int r;
                    while ((r = is.read(buf)) > 0) bo.write(buf, 0, r);
                    is.close(); c.disconnect();
                    org.json.JSONObject jo = new org.json.JSONObject(bo.toString("UTF-8"));
                    code = jo.optInt("versionCode", 0);
                    ver = jo.optString("versionName", "");
                    url = jo.optString("url", "");
                    notes = jo.optString("notes", "");
                } catch (Throwable e) { toast("检查更新失败：" + e.getMessage()); return; }
                if (code > 0 && code > APP_CODE && !url.isEmpty()) {
                    final String fv = ver, fu = url, fn = notes;
                    runOnUiThread(new Runnable() {
                        @Override public void run() {
                            try {
                                new AlertDialog.Builder(MainActivity.this)
                                        .setTitle("有新版本 v" + fv)
                                        .setMessage((fn.isEmpty() ? "" : (fn + "\n\n")) + "是否现在下载？下载后点安装即可覆盖升级。")
                                        .setPositiveButton("下载", new DialogInterface.OnClickListener() {
                                            @Override public void onClick(DialogInterface d, int w) {
                                                try { startActivity(new Intent(Intent.ACTION_VIEW, android.net.Uri.parse(fu))); } catch (Throwable ignored) { }
                                            }
                                        })
                                        .setNegativeButton("以后", null)
                                        .show();
                            } catch (Throwable ignored) { }
                        }
                    });
                } else {
                    toast("已是最新版本（" + APP_VER + "）");
                }
            }
        }).start();
    }
    private void toast(final String s) {
        runOnUiThread(new Runnable() { @Override public void run() {
            try { android.widget.Toast.makeText(MainActivity.this, s, android.widget.Toast.LENGTH_LONG).show(); } catch (Throwable ignored) { }
        } });
    }
    // ---------------- WebView ----------------
    /**
     * v1.7：创建一个带完整配置的 WebView 并挂到 root 最底层。
     * 之所以单独成函数：渲染进程被系统杀掉（onRenderProcessGone）后，必须能把旧的
     * 销毁、再按同一套参数重建一个 —— 以前没有这条路径，用户只能杀掉 App 重进（黑屏）。
     */
    private void attachWebView() {
        if (web != null) return;
        try {
            web = new WebView(this);
            web.setBackgroundColor(Color.BLACK);
            web.addJavascriptInterface(new AppBridge(), "paAppBridge");
            setupWebView();
            root.addView(web, 0, new FrameLayout.LayoutParams(
                    FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        } catch (Throwable ignored) { }
    }

    private void setupWebView() {
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);

        web.setBackgroundColor(Color.BLACK);
        // 2026-11-13 v1.5：减少 WebView 合成/滚动层开销；渲染进程优先级提高，切后台回来不容易被降级。
        try { web.setVerticalScrollBarEnabled(false); web.setHorizontalScrollBarEnabled(false); web.setOverScrollMode(View.OVER_SCROLL_NEVER); } catch (Throwable ignored) { }
        try { if (Build.VERSION.SDK_INT >= 26) web.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false); } catch (Throwable ignored) { }
        // 不再手动 setLayerType(HARDWARE)：WebView 默认硬件加速，叠加自定义层反而可能异常

        web.setWebViewClient(new WebViewClient() {
            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                // 2026-11-13 发布前安全收紧：只对**内网 / 本机地址**放行自签名证书，公网一律拒绝。
                // 之前是无条件 handler.proceed() —— 用户一旦填了公网 https 地址，等于关掉证书校验
                // （可被中间人劫持画面/键盘输入）。内网自签是产品特性（多数用户没有可信任证书），
                // 所以保留放行，但把范围收紧到私有地址段。
                try {
                    String host = null;
                    try {
                        host = (error != null && error.getUrl() != null)
                                ? android.net.Uri.parse(error.getUrl()).getHost() : null;
                    } catch (Throwable ignored) { }
                    if (isPrivateHost(host)) { handler.proceed(); return; }
                } catch (Throwable ignored) { }
                handler.cancel();
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                return false;   // 站内跳转都留在 App 里
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                retryCount = 0;    // v1.7：页面真的加载完成 → 退避重连计数清零
                String scheme = url != null && url.startsWith("https://") ? "HTTPS（加密）" : "HTTP（明文）";
                status(scheme + "  ·  " + shorten(url));
            }

            /**
             * v1.7：渲染进程崩溃/被系统杀掉时的自愈。
             * 返回 true = 我们自己处理，别让系统把整个 App 杀掉（默认行为是杀掉进程）。
             * 处理方式：销毁旧 WebView → 重建 → 重新加载保存的地址，用户看到的是"画面闪一下回来"。
             */
            @Override
            public boolean onRenderProcessGone(WebView view, android.webkit.RenderProcessGoneDetail detail) {
                try {
                    android.widget.Toast.makeText(MainActivity.this,
                            "渲染进程重启中…（画面会自动回来）", android.widget.Toast.LENGTH_SHORT).show();
                } catch (Throwable ignored) { }
                try {
                    if (web != null) { web.destroy(); }
                } catch (Throwable ignored) { }
                web = null;
                attachWebView();
                try {
                    String saved = prefs().getString(KEY_URL, "");
                    if (saved != null && !saved.trim().isEmpty()) { triedFallback = false; loadSmart(saved); }
                } catch (Throwable ignored) { }
                return true;
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
                if (req == null || !req.isForMainFrame()) return;
                // https 试失败 → 自动回落 http 一次（很多内网/自签环境就是这样）
                if (!triedFallback && fallbackUrl != null && !fallbackUrl.isEmpty()) {
                    triedFallback = true;
                    status("HTTPS 不通，改试 HTTP…");
                    web.loadUrl(fallbackUrl);
                    return;
                }
                // v1.7：退避重连（3s / 10s / 30s，之后每 30s），弱网/漫游时不用手动点。
                // 第 4 次以后弹地址框（真的连不上，让用户改地址）。
                retryCount++;
                if (retryCount <= 3) {
                    int delay = retryCount == 1 ? 3000 : (retryCount == 2 ? 10000 : 30000);
                    scheduleRetry(delay, retryCount);
                    status("连不上，第 " + retryCount + " 次重试（" + (delay / 1000) + "s 后）");
                } else {
                    retryCount = 0;
                    status("连不上：" + shorten(String.valueOf(err.getDescription())));
                    askUrl(prefs().getString(KEY_URL, firstRunSuggestion()), true);
                }
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                try { request.grant(request.getResources()); } catch (Throwable ignored) { }
            }
        });

        // 上一版挂了并返回 true，结果网页永远收不到长按 → 远控里长按出不来右键菜单。
        // 改地址的入口已经放进页面自己的「更多」里（JS 桥接），不需要再抢这个手势。
    }

    // ---------------- v1.7 新增：退避重连 / 低延迟触控 / 内存压力 / 画中画 / 音量键 ----------------

    /** 退避重连：把"再加载一次"排到主线程（3s / 10s / 30s），成功加载后由 onPageFinished 清零 */
    private void scheduleRetry(final int delayMs, final int attempt) {
        try {
            if (retryHandler == null) retryHandler = new android.os.Handler(android.os.Looper.getMainLooper());
            retryHandler.postDelayed(new Runnable() {
                @Override public void run() {
                    try {
                        String u = prefs().getString(KEY_URL, "");
                        if (u == null || u.isEmpty() || web == null) return;
                        triedFallback = false;
                        loadSmart(u);
                    } catch (Throwable ignored) { }
                }
            }, delayMs);
        } catch (Throwable ignored) { }
    }

    /**
     * v1.7：触控低延迟。默认输入事件会被系统攒到下一个 vsync 再分发；
     * 远控场景里多出来的一帧就是 8~16ms 的"手到画面动"延迟。
     * requestUnbufferedDispatch 让这条手势立刻分发。
     */
    @Override
    public boolean dispatchTouchEvent(MotionEvent ev) {
        try {
            if (Build.VERSION.SDK_INT >= 21 && ev != null && ev.getActionMasked() == MotionEvent.ACTION_DOWN) {
                View d = getWindow() != null ? getWindow().getDecorView() : null;
                if (d != null) d.requestUnbufferedDispatch(ev);
            }
        } catch (Throwable ignored) { }
        return super.dispatchTouchEvent(ev);
    }

    /** v1.7：内存压力下主动让 WebView 吐缓存，降低被系统整进程杀掉（→黑屏）的概率。 */
    @Override
    public void onTrimMemory(int level) {
        super.onTrimMemory(level);
        try {
            if (web == null) return;
            if (level >= android.content.ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL) {
                web.freeMemory();
            } else if (level >= android.content.ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW) {
                web.clearCache(false);
            }
        } catch (Throwable ignored) { }
    }

    // ---- 画中画（PiP）：按 Home / 切出去仍然能看到画面 ----
    /**
     * 2026-11-13 v1.8：**不再锁 16:9 宽高比**。
     * 之前 setAspectRatio(16,9) 把窗口形状钉死，用户没法自由拖动改大小（系统也不让缩放到别的比例）；
     * 现在按 Activity 自己的比例，Android 12+ 还能拖角缩放，并且开 seamless resize 让画面平滑跟随。
     */
    private android.app.PictureInPictureParams buildPipParams() {
        android.app.PictureInPictureParams.Builder b = new android.app.PictureInPictureParams.Builder();
        try { if (Build.VERSION.SDK_INT >= 31) b.setSeamlessResizeEnabled(true); } catch (Throwable ignored) { }
        return b.build();
    }

    private void updatePipParams() {
        try { if (Build.VERSION.SDK_INT >= 26) setPictureInPictureParams(buildPipParams()); } catch (Throwable ignored) { }
    }

    private void enterPipIfPossible() {
        try {
            if (!hasPip()) return;
            enterPictureInPictureMode(buildPipParams());
        } catch (Throwable ignored) { }
    }

    @Override
    public void onUserLeaveHint() {
        // 2026-11-14 用户要求：**按 Home 不再自动进画中画/小窗**，只保留页面「更多 → 小窗」显式开启。
        // 原因：Home 自动进 PiP 会打断"切出去干别的"的意图，且部分 ROM 的系统 PiP 显示不全。
        super.onUserLeaveHint();
    }

    /** 这台机器有没有系统画中画能力（Android 8.0+ 且有 PiP 特性） */
    private boolean hasPip() {
        try {
            if (Build.VERSION.SDK_INT < 26) return false;
            return getPackageManager().hasSystemFeature(android.content.pm.PackageManager.FEATURE_PICTURE_IN_PICTURE);
        } catch (Throwable t) { return false; }
    }

    @Override
    public void onPictureInPictureModeChanged(boolean isIn, android.content.res.Configuration cfg) {
        super.onPictureInPictureModeChanged(isIn, cfg);
        inPip = isIn;
        try {
            if (!isIn) requestImmersive();
        } catch (Throwable ignored) { }
        // 2026-11-13 v1.8：告诉页面切到"mini 模式"（藏掉顶栏/提示/键盘栏，画面 contain 铺满），
        // 这样画中画窗口里能看到**整个远程屏幕**，而不是被界面元素挤得只剩一条。
        try {
            if (web != null) web.evaluateJavascript("(window.paMini&&window.paMini(" + isIn + "))", null);
        } catch (Throwable ignored) { }
    }

    // ================= v1.9：自带小窗（兼容没有系统画中画的机型）=================
    // 思路：不开新会话、不重连 —— 直接把当前这块 WebView 从 Activity 摘下来，
    // 放进一个 TYPE_APPLICATION_OVERLAY 悬浮窗里继续渲染；Activity 退到后台，
    // 进程靠前台服务（KeepAliveService）保活。小窗可拖动、可拖角缩放、点"⤢"收回全屏。
    private boolean canOverlay() {
        try {
            if (Build.VERSION.SDK_INT >= 23) return android.provider.Settings.canDrawOverlays(this);
            return true;
        } catch (Throwable t) { return false; }
    }

    private void requestOverlayPerm() {
        try {
            android.widget.Toast.makeText(this, "请打开「显示在其他应用上层」，回来再点一次小窗",
                    android.widget.Toast.LENGTH_LONG).show();
            startActivity(new Intent(android.provider.Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                    android.net.Uri.parse("package:" + getPackageName())));
        } catch (Throwable t) {
            try { startActivity(new Intent(android.provider.Settings.ACTION_MANAGE_OVERLAY_PERMISSION)); } catch (Throwable ignored) { }
        }
    }

    private void toggleCompatFloat() {
        if (inFloat) { exitCompatFloat(); return; }
        if (!canOverlay()) { requestOverlayPerm(); return; }
        enterCompatFloat();
    }

    private int prefInt(String k, int def) {
        try { return prefs().getInt(k, def); } catch (Throwable t) { return def; }
    }

    private void prefIntSet(String k, int v) {
        try { prefs().edit().putInt(k, v).apply(); } catch (Throwable ignored) { }
    }

    private void enterCompatFloat() {
        try {
            if (web == null) return;
            if (floatWm == null) floatWm = (WindowManager) getSystemService(WINDOW_SERVICE);
            // 1) 把 WebView 从 Activity 摘下来（同一个对象，页面/会话都不动）
            try { root.removeView(web); } catch (Throwable ignored) { }
            floatRoot = new FrameLayout(this);
            // 2026-11-14（对齐系统小窗外观）：圆角黑色底 + clipToOutline，画面四角跟着圆角裁
            {
                android.graphics.drawable.GradientDrawable bg = new android.graphics.drawable.GradientDrawable();
                bg.setShape(android.graphics.drawable.GradientDrawable.RECTANGLE);
                bg.setCornerRadius(dp(14));
                bg.setColor(0xFF000000);
                floatRoot.setBackground(bg);
                try { floatRoot.setClipToOutline(true); } catch (Throwable ignored) { }
            }
            floatRoot.addView(web, new FrameLayout.LayoutParams(
                    FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

            // 顶部拖动条：拖动 = 移动窗口；"⤢" = 收回全屏；"✕" = 收回全屏（不杀进程）
            floatBar = buildFloatBar();
            // 覆盖层：FrameLayout 里后加的在上面，视频仍然铺满整个窗口（不再像以前那样被黑条占掉高度）
            FrameLayout.LayoutParams blp = new FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, dp(20));
            blp.gravity = Gravity.TOP;
            floatRoot.addView(floatBar, blp);

            // 右下角 + 左下角缩放把手（对称，2026-11-14）：拖 = 改窗口大小
            // 左右下角缩放把手（对齐系统小窗）：贴边的一小块白色圆角，**平时全透明**，按住时才半透明显示
            floatResize = buildFloatResize(false);
            FrameLayout.LayoutParams rlp = new FrameLayout.LayoutParams(dp(26), dp(26));
            rlp.gravity = Gravity.BOTTOM | Gravity.END;
            floatRoot.addView(floatResize, rlp);
            floatResizeL = buildFloatResize(true);
            FrameLayout.LayoutParams llp = new FrameLayout.LayoutParams(dp(26), dp(26));
            llp.gravity = Gravity.BOTTOM | Gravity.START;
            floatRoot.addView(floatResizeL, llp);

            // 右上角「放大全屏」按钮（贴边、半透明；平时也可见一点，方便找到）
            TextView expand = new TextView(this);
            expand.setText("⤢");
            expand.setTextColor(0xE6FFFFFF);
            expand.setTextSize(13);
            expand.setGravity(Gravity.CENTER);
            android.graphics.drawable.GradientDrawable eg = new android.graphics.drawable.GradientDrawable();
            eg.setShape(android.graphics.drawable.GradientDrawable.OVAL);
            eg.setColor(0x4D000000);
            expand.setBackground(eg);
            expand.setOnClickListener(new View.OnClickListener() {
                @Override public void onClick(View v) { try { exitCompatFloat(); } catch (Throwable ignored) { } }
            });
            FrameLayout.LayoutParams elp = new FrameLayout.LayoutParams(dp(26), dp(26));
            elp.gravity = Gravity.TOP | Gravity.END;
            elp.topMargin = dp(4);
            elp.rightMargin = dp(4);
            floatRoot.addView(expand, elp);

            // 左上角「关闭小窗」（很小，贴着边）：点了回到 App（不杀进程）
            TextView closeBtn = new TextView(this);
            closeBtn.setText("×");
            closeBtn.setTextColor(0xE6FFFFFF);
            closeBtn.setTextSize(11);
            closeBtn.setGravity(Gravity.CENTER);
            android.graphics.drawable.GradientDrawable cg = new android.graphics.drawable.GradientDrawable();
            cg.setShape(android.graphics.drawable.GradientDrawable.OVAL);
            cg.setColor(0x4D000000);
            closeBtn.setBackground(cg);
            closeBtn.setOnClickListener(new View.OnClickListener() {
                @Override public void onClick(View v) { try { exitCompatFloat(); } catch (Throwable ignored) { } }
            });
            FrameLayout.LayoutParams clp = new FrameLayout.LayoutParams(dp(20), dp(20));
            clp.gravity = Gravity.TOP | Gravity.START;
            clp.topMargin = dp(4);
            clp.leftMargin = dp(4);
            floatRoot.addView(closeBtn, clp);

            int w = dp(Math.max(120, prefInt("floatW", 240)));
            int h = dp(Math.max(75, prefInt("floatH", 152)));
            floatLp = new WindowManager.LayoutParams(
                    w, h,
                    Build.VERSION.SDK_INT >= 26
                            ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                            : WindowManager.LayoutParams.TYPE_PHONE,
                    WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                            | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS
                            | WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON,
                    android.graphics.PixelFormat.OPAQUE);
            floatLp.gravity = Gravity.TOP | Gravity.START;
            floatLp.x = dp(prefInt("floatX", 10));
            floatLp.y = dp(prefInt("floatY", 70));
            floatWm.addView(floatRoot, floatLp);
            inFloat = true;
            try { web.evaluateJavascript("(window.paMini&&window.paMini(true))", null); } catch (Throwable ignored) { }
            // 2) Activity 退到后台；悬浮窗留在屏幕上继续画
            moveTaskToBack(true);
            android.widget.Toast.makeText(this, "小窗已开启：拖动顶部条移动，右下角拖角缩放", android.widget.Toast.LENGTH_SHORT).show();
        } catch (Throwable t) {
            try { exitCompatFloat(); } catch (Throwable ignored) { }
            try { android.widget.Toast.makeText(this, "小窗启动失败，已回到全屏", android.widget.Toast.LENGTH_LONG).show(); } catch (Throwable ignored) { }
        }
    }

    /**
     * 2026-11-14（用户要求）：去掉顶部那条「小窗 · 拖动这里」的黑色提示条 —— 它让画面上下少了 28dp，
     * 看着就是一道大黑边。现在改成**一条完全透明的拖拽区**（18dp，不留背景、不显示文字）：
     *   · 按住拖动 = 移动小窗；
     *   · 双击 = 收回全屏（替代原来右上角那个 ⤢ 按钮）。
     * 画面本身仍然铺满，视觉上没有黑条。
     */
    private View buildFloatBar() {
        View bar = new View(this);
        bar.setBackgroundColor(0x00000000);
        final android.view.GestureDetector gd = new android.view.GestureDetector(this,
                new android.view.GestureDetector.SimpleOnGestureListener() {
                    @Override public boolean onDown(MotionEvent e) { return true; }
                    @Override public boolean onDoubleTap(MotionEvent e) {
                        try { exitCompatFloat(); } catch (Throwable ignored) { }
                        return true;
                    }
                });
        bar.setOnTouchListener(new View.OnTouchListener() {
            @Override public boolean onTouch(View v, MotionEvent e) {
                try { gd.onTouchEvent(e); } catch (Throwable ignored) { }
                switch (e.getActionMasked()) {
                    case MotionEvent.ACTION_DOWN:
                        fDragX = e.getRawX(); fDragY = e.getRawY();
                        fDragPx = floatLp != null ? floatLp.x : 0;
                        fDragPy = floatLp != null ? floatLp.y : 0;
                        return true;
                    case MotionEvent.ACTION_MOVE:
                        if (floatLp != null && floatWm != null) {
                            floatLp.x = fDragPx + (int) (e.getRawX() - fDragX);
                            floatLp.y = fDragPy + (int) (e.getRawY() - fDragY);
                            try { floatWm.updateViewLayout(floatRoot, floatLp); } catch (Throwable ignored) { }
                        }
                        return true;
                    case MotionEvent.ACTION_UP:
                    case MotionEvent.ACTION_CANCEL:
                        if (floatLp != null) {
                            prefIntSet("floatX", Math.round(floatLp.x / (float) dp(1)));
                            prefIntSet("floatY", Math.round(floatLp.y / (float) dp(1)));
                        }
                        return true;
                }
                return false;
            }
        });
        return bar;
    }
    /**
     * 2026-11-14：缩放把手做成左右对称 —— 右下角拖 = 改宽高；左下角拖 = 反过来改宽（左边框跟着走）。
     * leftSide=false 右下角；leftSide=true 左下角（宽 = 初始宽 - dx，x = 初始x + dx）。
     */
    private View buildFloatResize(final boolean leftSide) {
        TextView h = new TextView(this);
        // 2026-11-14（对齐系统小窗）：不是图标，而是贴着边框的一小块白色圆角；
        // **平时完全透明**（看不见），按住拖拽时才变成半透明白（透明度变低 = 更明显一点）。
        h.setText("");
        {
            android.graphics.drawable.GradientDrawable g = new android.graphics.drawable.GradientDrawable();
            g.setShape(android.graphics.drawable.GradientDrawable.RECTANGLE);
            g.setCornerRadius(dp(leftSide ? 10 : 10));
            g.setColor(0x00FFFFFF);
            h.setBackground(g);
        }
        h.setOnTouchListener(new View.OnTouchListener() {
            @Override public boolean onTouch(View v, MotionEvent e) {
                switch (e.getActionMasked()) {
                    case MotionEvent.ACTION_DOWN:
                        fResX = e.getRawX(); fResY = e.getRawY();
                        fResW = floatLp.width; fResH = floatLp.height;
                        fResPx = floatLp.x;
                        setHandleBg(v, 0x59FFFFFF);   // 拖拽中：半透明白，提示"这里能拉"
                        return true;
                    case MotionEvent.ACTION_MOVE:
                        if (floatLp != null && floatWm != null) {
                            int dx = (int) (e.getRawX() - fResX);
                            int dy = (int) (e.getRawY() - fResY);
                            int w = leftSide ? (fResW - dx) : (fResW + dx);
                            w = Math.max(dp(120), w);
                            if (leftSide) {
                                // 左边框：宽度变化多少，x 就补回多少（保证右边框不动）
                                floatLp.x = fResPx + (fResW - w);
                            }
                            floatLp.width = w;
                            floatLp.height = Math.max(dp(75), fResH + dy);
                            try { floatWm.updateViewLayout(floatRoot, floatLp); } catch (Throwable ignored) { }
                        }
                        return true;
                    case MotionEvent.ACTION_UP:
                    case MotionEvent.ACTION_CANCEL:
                        setHandleBg(v, 0x00FFFFFF);   // 松手：恢复全透明（看不见）
                        if (floatLp != null) {
                            prefIntSet("floatW", Math.round(floatLp.width / (float) dp(1)));
                            prefIntSet("floatH", Math.round(floatLp.height / (float) dp(1)));
                            prefIntSet("floatX", Math.round(floatLp.x / (float) dp(1)));
                        }
                        return true;
                }
                return false;
            }
        });
        return h;
    }
    /** 2026-11-14：缩放把手平时全透明，拖拽时才显示（对齐系统小窗的手感）。 */
    private void setHandleBg(View v, int color) {
        try {
            android.graphics.drawable.GradientDrawable g = new android.graphics.drawable.GradientDrawable();
            g.setShape(android.graphics.drawable.GradientDrawable.RECTANGLE);
            g.setCornerRadius(dp(10));
            g.setColor(color);
            v.setBackground(g);
        } catch (Throwable ignored) { }
    }

    private void exitCompatFloat() {
        // 2026-11-14：onResume 也会自动调用这里，加个重入保护，避免"移除两次/拉两次前台"。
        if (!inFloat && floatRoot == null) return;
        try {
            if (floatRoot != null && floatWm != null) {
                try { floatWm.removeView(floatRoot); } catch (Throwable ignored) { }
            }
            if (floatRoot != null && web != null) {
                try { floatRoot.removeView(web); } catch (Throwable ignored) { }
                try {
                    root.addView(web, 0, new FrameLayout.LayoutParams(
                            FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
                } catch (Throwable ignored) { }
            }
        } catch (Throwable ignored) { }
        floatRoot = null; floatBar = null; floatResize = null; floatResizeL = null; inFloat = false;
        try { if (web != null) web.evaluateJavascript("(window.paMini&&window.paMini(false))", null); } catch (Throwable ignored) { }
        // 把 Activity 拉回前台：优先 moveTaskToFront（有 REORDER_TASKS 权限，后台也能用），
        // 失败再退回 startActivity（Android 10+ 后台启动 Activity 可能被系统拦）。
        try {
            android.app.ActivityManager am = (android.app.ActivityManager) getSystemService(ACTIVITY_SERVICE);
            if (am != null) am.moveTaskToFront(getTaskId(), 0);
        } catch (Throwable ignored) { }
        try {
            Intent it = new Intent(this, MainActivity.class);
            it.addFlags(Intent.FLAG_ACTIVITY_REORDER_TO_FRONT);
            startActivity(it);
            requestImmersive();
        } catch (Throwable ignored) { }
    }

    // ---- 音量键：优先调"本机播放音量"（页面提供 window.paVolumeStep），不支持则回落系统音量 ----
    private void handleVolumeKey(final int dir) {
        if (web == null) { systemVolume(dir); return; }
        if (pageVolSupported == 1) { callPageVolume(dir, false); return; }
        callPageVolume(dir, true);   // 第一次顺便探测页面是否支持
    }

    private void callPageVolume(final int dir, final boolean probe) {
        try {
            String js = "(function(){try{if(typeof window.paVolumeStep!=='function')return '-1';"
                    + "return String(window.paVolumeStep(" + dir + "));}catch(e){return '-1';}})()";
            web.evaluateJavascript(js, new ValueCallback<String>() {
                @Override public void onReceiveValue(String v) {
                    boolean ok = v != null && !v.contains("-1");
                    if (probe) pageVolSupported = ok ? 1 : 0;
                    if (!ok) systemVolume(dir);
                }
            });
        } catch (Throwable t) { systemVolume(dir); }
    }

    private void systemVolume(int dir) {
        try {
            android.media.AudioManager am = (android.media.AudioManager) getSystemService(AUDIO_SERVICE);
            if (am == null) return;
            am.adjustStreamVolume(android.media.AudioManager.STREAM_MUSIC,
                    dir > 0 ? android.media.AudioManager.ADJUST_RAISE : android.media.AudioManager.ADJUST_LOWER,
                    android.media.AudioManager.FLAG_SHOW_UI);
        } catch (Throwable ignored) { }
    }

    /** v1.7：菜单里显示 WebView 内核版本（HEVC/WebCodecs 能力与内核强绑定，排障一眼定位）。 */
    private String webViewVersion() {
        try {
            if (Build.VERSION.SDK_INT >= 26) {
                android.content.pm.PackageInfo pi = WebView.getCurrentWebViewPackage();
                if (pi != null) {
                    String n = pi.versionName == null ? "" : pi.versionName;
                    return n.isEmpty() ? "?" : n;
                }
            }
        } catch (Throwable ignored) { }
        return "?";
    }

    private String shorten(String u) {
        if (u == null) return "";
        String s = u;
        if (s.length() > 46) s = s.substring(0, 24) + "…" + s.substring(s.length() - 18);
        return s;
    }

    // ---------------- 生命周期 / 按键 ----------------
    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK) {
            // 2026-11-14：返回键先交给页面 —— 有抽屉/键盘/弹层就关掉；没有才弹 App 菜单。
            // 页面旧版本没有 paBackPressed 时会返回 "no"，300ms 后兜底弹菜单，不会"返回键失灵"。
            backPending = true;
            try {
                web.evaluateJavascript("(function(){try{if(typeof window.paBackPressed==='function')return String(window.paBackPressed());return 'no';}catch(e){return 'no';}})()", new ValueCallback<String>() {
                    @Override public void onReceiveValue(String v) {
                        if (v != null && v.contains("true")) backPending = false;
                    }
                });
            } catch (Throwable ignored) { backPending = false; }
            if (backHandler == null) backHandler = new android.os.Handler(android.os.Looper.getMainLooper());
            backHandler.postDelayed(new Runnable() {
                @Override public void run() {
                    if (backPending) { backPending = false; showMenu(); }   // 远控场景不直接退出（容易误触）
                }
            }, 300);
            return true;
        }
        // v1.7：音量键优先调"本机播放音量"（页面 paVolumeStep），页面不支持时回落系统音量
        if (keyCode == KeyEvent.KEYCODE_VOLUME_UP) { handleVolumeKey(1); return true; }
        if (keyCode == KeyEvent.KEYCODE_VOLUME_DOWN) { handleVolumeKey(-1); return true; }
        return super.onKeyDown(keyCode, event);
    }

    @Override
    protected void onResume() {
        super.onResume();
        // 2026-11-14：用户点图标/切换回 App 时，小窗自动关掉、画面回到 App 内（不用手动再点一次小窗）
        if (inFloat) { try { exitCompatFloat(); } catch (Throwable ignored) { } }
        requestImmersive();
        reassertRefreshRate();
        if (targetRefresh > 60) startKeepAlive(); else stopKeepAlive();
        pollPageFps();
        requestAudioFocus();   // v0.9：长期持有媒体焦点，声音不被别的 App 混掉
        try { if (web != null && !inPip) web.evaluateJavascript("(window.paMini&&window.paMini(false))", null); } catch (Throwable ignored) { }   // v1.8：回到前台恢复正常界面
        if (web != null) web.onResume();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        // 焦点变化后部分 ROM 会把刷新率重置，这里补一次
        if (hasFocus) { requestImmersive(); reassertRefreshRate(); if (targetRefresh > 60) startKeepAlive(); else stopKeepAlive(); pollPageFps(); }
    }

    @Override
    protected void onPause() {
        stopKeepAlive();       // 退到后台就不再空转帧回调（省电）
        // v1.9：小窗模式下 Activity 退到后台是**故意的**（画面在悬浮窗里继续），
        // 这时绝不能 web.onPause()，否则 WebView 的定时器/渲染会被暂停，小窗就冻住了。
        if (!inFloat && web != null) web.onPause();
        super.onPause();
    }

    /**
     * 2026-11-12（v0.8）：启动前台服务保活。
     * 切到别的 App 后 Android 会冻结/回收后台进程，远控里表现就是"回来又要重连"。
     * 前台服务能让进程活着，切回来接着看。
     * API 33+ 还需要 POST_NOTIFICATIONS 才能显示通知，但**没有通知也照样能保活**，
     * 所以这里只在有权限时顺手申请一次，失败不影响功能。
     */
    private void startKeepAliveService() {
        boolean ok = false;
        try {
            Intent svc = new Intent(this, KeepAliveService.class);
            if (Build.VERSION.SDK_INT >= 26) startForegroundService(svc);
            else startService(svc);
            ok = true;
        } catch (Throwable t) {
            ok = false;
        }
        // 2026-11-12：用户反馈"这些改动似乎没生效" —— 光靠猜不行，启动时直接把状态亮出来。
        try {
            android.widget.Toast.makeText(this,
                    "轻屏 " + APP_VER + (ok ? " · 保活已启动" : " · 保活启动失败（后台可能被冻结）"),
                    android.widget.Toast.LENGTH_LONG).show();
        } catch (Throwable ignored) { }
        try {
            if (Build.VERSION.SDK_INT >= 33 &&
                checkSelfPermission("android.permission.POST_NOTIFICATIONS") != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, 1001);
            }
        } catch (Throwable ignored) { }
    }

    @Override
    protected void onDestroy() {
        try {
            if (web != null) {
                web.loadUrl("about:blank");
                web.destroy();
            }
        } catch (Throwable ignored) { }
        // v1.9：进程真的要走了，把悬浮窗也收掉，别留下孤儿窗口（下次启动会重加）
        try { if (floatRoot != null && floatWm != null) floatWm.removeView(floatRoot); } catch (Throwable ignored) { }
        floatRoot = null; inFloat = false;
        abandonAudioFocus();
        stopPageVersionWatch();
        stopFpsWatch();
        try { if (retryHandler != null) retryHandler.removeCallbacksAndMessages(null); } catch (Throwable ignored) { }
        super.onDestroy();
    }
}
