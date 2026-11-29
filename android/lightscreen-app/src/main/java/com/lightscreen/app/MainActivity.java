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
import android.view.InputDevice;
import android.view.PointerIcon;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.view.inputmethod.InputMethodManager;   // 2026-11-21：硬件按键时压掉系统键盘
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
    /** 2026-11-19：是否使用原生播放器（默认 false = 网页版，用户定"原生慢慢搞"）。 */
    private static final String KEY_USE_NATIVE = "useNativePlayer";
    private static final String KEY_URL = "url";
    private static final String DEFAULT_HOST = "192.168.1.100:8660";   // 2026-11-13 发布前清理：只放通用示例地址，不能带任何真实主机/IP
    /** 2026-11-12：版本号写进"更多"菜单标题。
     *  起因：改完 UI 重新打包后，因为复制命令路径写错，下载目录里留的还是旧包，
     *  用户下了旧包以为"没改"。有了版本号，一眼就能确认装的是哪一版。 */
    private static final String APP_VER = "v2.5";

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
    private FrameLayout floatCard;   // 圆角黑色卡片（窗口本身透明）
    private FrameLayout floatRotWrap; // 旋转包裹层：黑框+黑边+按钮+把手一起转（2026-11-14）
    private float floatCardRatio = 0.5375f;
    private int floatRot = 0;   // 小窗内容旋转角度：0 / 90 / 180 / 270（2026-11-14）   // 卡片高/宽 = 0.86 / 视频宽高比（左右各留 7% 黑边放按钮）
    private int floatBottomGap = 0;          // 窗口底部透明条高度（放"蚯蚓"把手，在黑框外面）
    private WindowManager.LayoutParams floatLp;
    private boolean inFloat = false;
    // 2026-11-14（P4 真机实测补充）：WebView 退后台时 JS 定时器会被一并暂停，
    // 页面里那个 120 秒 setTimeout 在真机上**根本不触发**（实测：手机切后台 2 分钟，
    // 服务端一条 page-bg-120s 都没有）。所以计时放到原生：退后台起 120 秒 → 到点让页面停流；
    // 回前台取消计时并让页面恢复。小窗/画中画里画面是给人看的，一律不停。
    private static final long BG_STOP_DELAY_MS = 120000L;
    private final android.os.Handler bgStopHandler = new android.os.Handler(android.os.Looper.getMainLooper());
    private final Runnable bgStopRunnable = new Runnable() {
        @Override
        public void run() {
            try {
                if (web == null || inFloat || inPip) { return; }
                if (isFinishing() || isDestroyed()) { return; }
                web.evaluateJavascript("(window.__paBgStop&&window.__paBgStop('app-bg-120s'))", new ValueCallback<String>() {
                    @Override
                    public void onReceiveValue(String r) {
                        try { android.util.Log.i("LightScreen", "bgStop -> " + r); } catch (Throwable ignored) { }
                    }
                });
            } catch (Throwable ignored) { }
        }
    };
    // 2026-11-14：返回键处理（先让页面关抽屉，再兜底弹 App 菜单）
    private boolean backPending = false;
    private android.os.Handler backHandler;
    private float fDragX, fDragY;
    private int fDragPx, fDragPy;
    private float fResX, fResY;
    private int fResPx;
    private int fResLocalW;   // 旋转前的内容空间宽度（2026-11-14）
    private int fResW, fResH;

    private WebView web;

    /* ===== 2026-11-27：剪贴板自动同步（只在 App 里做；开关在页面的「剪贴板」栏里）=====
       分工：壳负责读写手机剪贴板（浏览器里这两件事都要用户手势，做不到自动），
       页面负责 HTTP（它手里有访问密钥，也替 WebView 处理过证书）。
       页面 → 壳：paAppBridge.clipSync(on) / paAppBridge.setClipboard(text)
       壳 → 页面：evaluateJavascript 调 window.paClipPush(text) / window.paClipPull() */
    private android.content.ClipboardManager clipMgr;
    private android.content.ClipboardManager.OnPrimaryClipChangedListener clipListener;
    private final android.os.Handler clipHandler = new android.os.Handler(android.os.Looper.getMainLooper());
    private boolean clipSyncWanted = false;   // 用户在页面上把开关打开了
    private boolean clipPolling = false;
    private String clipLastSet = "";          // 刚由电脑写进手机的文本（防止回声又发回电脑）
    private String clipLastPushed = null;     // 最近一次已经从手机推到电脑的文本（去重；null = 还没从 prefs 读）
    private boolean clipBaselinePending = false; // 只有"用户刚把开关打开"那一次才记基线，不把旧内容倒给电脑
    private long clipLastSetAt = 0L;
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

        // 2026-11-28（素材拍摄/自动化需要）：WebView 调试口，**默认关闭**，
        // 只有系统设置 ls_webview_debug=1 时才开 —— 发布版不背"任意 adb 都能看 DOM"的风险。
        // 打开：adb shell settings put global ls_webview_debug 1（重建进程后生效）
        // 关回去：settings put global ls_webview_debug 0
        try {
            int _wvd = android.provider.Settings.Global.getInt(getContentResolver(), "ls_webview_debug", 0);
            if (_wvd == 1) {
                android.webkit.WebView.setWebContentsDebuggingEnabled(true);
                android.util.Log.i("LS", "WebView 调试口已开（ls_webview_debug=1）");
            }
        } catch (Throwable ignored) { }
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
     * 2026-11-18：拉起壳层原生播放器（MediaCodec → SurfaceView）。
     * base 取当前页面地址的 scheme/host/port：https → wss，http → ws。
     */
    private void startNativePlayer(String webUrl, android.net.Uri req) {
        try {
            android.net.Uri w = android.net.Uri.parse(webUrl == null ? "" : webUrl);
            String host = w.getHost();
            if (host == null || host.length() == 0) {
                toastShort("还没连接到电脑，无法启动原生播放器");
                return;
            }
            String scheme = "https".equalsIgnoreCase(w.getScheme()) ? "wss" : "ws";
            int port = w.getPort();
            String base = scheme + "://" + host + (port > 0 ? (":" + port) : "");
            String key = keyOf(webUrl);
            String codec = null;
            try { codec = req == null ? null : req.getQueryParameter("codec"); } catch (Throwable ignored) { }
            if (codec == null || codec.length() == 0) codec = "hevc";
            android.content.Intent it = new android.content.Intent(this, NativePlayerActivity.class);
            it.putExtra("base", base);
            it.putExtra("key", key);
            it.putExtra("client", "native-" + String.valueOf(android.os.Build.MODEL).replaceAll("\\s+", ""));
            it.putExtra("codec", codec);
            // 2026-11-23（交接文档 §二·七 第 2 项）：先让网页版**真的断流**，再拉原生。
            // 只靠 MainActivity.onPause() 里的 web.onPause() 不够 —— 那只停 JS 定时器，
            // 页面已经建好的 /ws-h264 + /ws-audio 还开着，服务端就看到 2 个观众、
            // 主路主人仍是页面那一档（实测 1728x1080@60），原生请求的自动档会被直接回绝。
            // resume 交给 onResume（从原生返回时）去做，避免页面永远停在黑屏。
            pendingPageResume = suspendPageForNative();
            // 2026-11-18：用 startActivityForResult —— 原生播放器里的「设置」按钮要把用户送回
            // 页面的设置面板（画质/码率都在那儿），靠结果码区分"只是返回"和"返回并开设置"。
            try {
                startActivityForResult(it, REQ_NATIVE);
            } catch (Throwable e2) {
                // 起不来就必须把页面接回来，否则用户看到一片黑（onResume 不会触发，没人负责恢复）
                if (pendingPageResume) { pendingPageResume = false; resumePageFromNative(); }
                throw e2;
            }
        } catch (Throwable e) {
            toastShort("启动原生播放器失败：" + e.getMessage());
        }
    }

    /**
     * 2026-11-23：把网页版暂停 + 断流（调用页面的 window.__paSuspendForNative）。
     * 返回 true = 页面还活着、需要回来时恢复（about:blank/没加载过页面则 false）。
     */
    private boolean suspendPageForNative() {
        try {
            if (web == null) return false;
            final String u = web.getUrl();
            if (u == null || u.length() == 0 || u.startsWith("about:")) return false;
            web.evaluateJavascript(
                    "(function(){try{return window.__paSuspendForNative?window.__paSuspendForNative():'no-api';}catch(e){return 'err';}})()",
                    new android.webkit.ValueCallback<String>() {
                        @Override public void onReceiveValue(String v) {
                            try { android.util.Log.i("LightScreen", "页面交接给原生：" + v); } catch (Throwable ignored) { }
                        }
                    });
            return true;
        } catch (Throwable e) {
            try { android.util.Log.w("LightScreen", "页面交接失败（继续拉原生）：" + e); } catch (Throwable ignored) { }
            return false;
        }
    }

    /** 与 {@link #suspendPageForNative()} 成对：让页面重新接流（window.__paResumeFromNative）。 */
    private void resumePageFromNative() {
        try {
            if (web == null) return;
            web.evaluateJavascript(
                    "(function(){try{return window.__paResumeFromNative?window.__paResumeFromNative():'no-api';}catch(e){return 'err';}})()",
                    new android.webkit.ValueCallback<String>() {
                        @Override public void onReceiveValue(String v) {
                            try { android.util.Log.i("LightScreen", "页面从原生返回：" + v); } catch (Throwable ignored) { }
                        }
                    });
        } catch (Throwable ignored) { }
    }

    /** 2026-11-23：页面是否正被"交接"给原生播放器（进原生时置位，回前台时恢复一次）。 */
    private volatile boolean pendingPageResume = false;

    private void toastShort(String m) {
        try {
            android.widget.Toast.makeText(this, m, android.widget.Toast.LENGTH_SHORT).show();
        } catch (Throwable ignored) { }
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
    // ---- 2026-11-27：剪贴板自动同步的壳侧实现 -------------------------------
    /**
     * 页面开关落地：打开就挂监听 + 起 4 秒轮询，关掉就全部摘掉。
     *
     * 2026-11-27 第二轮真机（冷启动复现）：**基线不能"每个进程第一次都算"** ——
     * 用户先在别的 App 复制、再打开轻屏时，冷启动的那次基线会把刚复制的文字当"起点"吞掉
     * （所以"还是没通"）。现在改成：
     *   · 只有 **用户把开关从关拨到开** 那一次记基线（防止把手上的旧内容倒给电脑）；
     *   · 开关状态与"上次推过的文本"都落 SharedPreferences，
     *     之后每次冷启动/回前台都按"跟上次推过的比，变了才推"来判断。
     */
    private void setClipSyncEnabled(boolean on) { setClipSyncEnabled(on, false); }

    private void setClipSyncEnabled(boolean on, boolean restore) {
        clipSyncWanted = on;
        try { prefs().edit().putBoolean("clipSync", on).apply(); } catch (Throwable ignored) { }
        if (on) {
            // 只有"用户刚把开关拨开"才记基线；页面加载恢复（restore）不记，
            // 否则冷启动会把用户刚在别处复制的内容当起点吞掉。
            clipBaselinePending = !restore;
            startClipSync();
        } else {
            clipBaselinePending = false;
            stopClipSync();
        }
    }

    private String clipPushed() {
        if (clipLastPushed == null) {
            try { clipLastPushed = prefs().getString("clipLastPushed", ""); } catch (Throwable ignored) { clipLastPushed = ""; }
        }
        return clipLastPushed;
    }

    private void rememberPushed(String t) {
        clipLastPushed = t;
        try { prefs().edit().putString("clipLastPushed", t).apply(); } catch (Throwable ignored) { }
    }

    private void startClipSync() {
        try {
            if (clipMgr == null) clipMgr = (android.content.ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
            if (clipListener == null) {
                clipListener = new android.content.ClipboardManager.OnPrimaryClipChangedListener() {
                    @Override public void onPrimaryClipChanged() { onPhoneClipboardChanged(); }
                };
            }
            try { clipMgr.removePrimaryClipChangedListener(clipListener); } catch (Throwable ignored) { }
            clipMgr.addPrimaryClipChangedListener(clipListener);
            startClipPolling();
            // Android 10+ 在别的 App 里复制时我们读不到剪贴板，
            // 只能等「切回轻屏 / 重新挂监听」这一刻补一次。
            final boolean baseline = clipBaselinePending;
            clipBaselinePending = false;
            clipHandler.postDelayed(new Runnable() {
                @Override public void run() { pushCurrentClipboard(baseline); }
            }, baseline ? 300 : 900);
        } catch (Throwable ignored) { }
    }

    private void stopClipSync() {
        try {
            if (clipMgr != null && clipListener != null) clipMgr.removePrimaryClipChangedListener(clipListener);
        } catch (Throwable ignored) { }
        stopClipPolling();
    }

    private void startClipPolling() {
        if (clipPolling) return;
        clipPolling = true;
        clipHandler.postDelayed(clipPollTick, 4000);
    }

    private void stopClipPolling() {
        clipPolling = false;
        try { clipHandler.removeCallbacks(clipPollTick); } catch (Throwable ignored) { }
    }

    /** 每 4 秒让页面去问一次电脑剪贴板（只在 App 前台 + 开关打开时跑）。 */
    private final Runnable clipPollTick = new Runnable() {
        @Override public void run() {
            if (!clipPolling || !clipSyncWanted) return;
            try { if (web != null) web.evaluateJavascript("(window.paClipPull&&window.paClipPull())", null); } catch (Throwable ignored) { }
            clipHandler.postDelayed(this, 4000);
        }
    };

    /**
     * 手机 → 电脑：把当前手机剪贴板推给页面。
     *
     * 2026-11-27 真机（RMX8899 / Android 16）两轮反馈后的修法：
     * ① Android 10+ 只允许**有输入焦点**的 App 读剪贴板 —— 在微信/QQ 里复制那一刻轻屏在后台，
     *    监听器即使触发，getPrimaryClip() 也返回 null。所以补了「回到前台主动读一次」。
     * ② **页面可能还没加载完**：冷启动时 onResume 立刻跑，WebView 里的 window.paClipPush 还不存在，
     *    evaluateJavascript 静默失败 —— 而旧代码先把 clipLastPushed 记成了这段文字，
     *    于是这条内容**永远不会再发**（真机「还是没通」很可能就是这个）。
     *    现在改成：页面回话 "ok" 才算推成功；否则 1.5 秒后重试（最多 3 次），
     *    重试时重新读一次剪贴板，期间又复制了新内容就发最新的。
     * baseline=true 表示只记起点（刚打开开关时不要把手机上早先的旧内容倒给电脑）。
     */
    private void pushCurrentClipboard(final boolean baseline) {
        pushCurrentClipboard(baseline, 0);
    }

    private void pushCurrentClipboard(final boolean baseline, final int attempt) {
        if (!clipSyncWanted) return;
        runOnUiThread(new Runnable() {
            @Override public void run() {
                try {
                    if (clipMgr == null) clipMgr = (android.content.ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
                    if (clipMgr == null) return;
                    android.content.ClipData clip = clipMgr.getPrimaryClip();
                    if (clip == null || clip.getItemCount() <= 0) return;
                    CharSequence cs = clip.getItemAt(0).coerceToText(MainActivity.this);
                    if (cs == null) return;
                    String t = cs.toString();
                    if (t == null || t.length() == 0) return;
                    if (t.length() > 60000) return;   // 与服务端 64KB 上限对齐，超长的直接不发
                    if (baseline) { rememberPushed(t); return; }           // 只记起点，不发送
                    if (t.equals(clipPushed())) return;                    // 没换过（跨进程也认得出）
                    // 防回声：刚由电脑写进来的文本不要再发回电脑
                    if (t.equals(clipLastSet) && (System.currentTimeMillis() - clipLastSetAt) < 8000L) return;
                    sendClipToPage(t, attempt);
                } catch (Throwable ignored) { }
            }
        });
    }

    /** 把文字交给页面发出去；页面回 "ok" 才记成已推，否则稍后重试。 */
    private void sendClipToPage(final String t, final int attempt) {
        try {
            if (web == null) { retryClipLater(attempt); return; }
            String expr = "(function(){try{if(!window.paClipPush)return 'no';window.paClipPush("
                + jsString(t) + ");return 'ok';}catch(e){return 'no';}})()";
            web.evaluateJavascript(expr, new android.webkit.ValueCallback<String>() {
                @Override public void onReceiveValue(String value) {
                    boolean ok = value != null && value.indexOf("ok") >= 0;
                    if (ok) { rememberPushed(t); return; }
                    retryClipLater(attempt);   // 页面还没就绪（冷启动）→ 稍后重来
                }
            });
        } catch (Throwable ignored) {
            retryClipLater(attempt);
        }
    }

    private void retryClipLater(final int attempt) {
        if (attempt >= 3) return;   // 约 4.5 秒都没就绪就放弃这一条，下次回前台再补
        clipHandler.postDelayed(new Runnable() {
            @Override public void run() { pushCurrentClipboard(false, attempt + 1); }
        }, 1500);
    }

    /** 手机剪贴板变了（监听器入口）→ 走同一条推送路径。 */
    private void onPhoneClipboardChanged() {
        pushCurrentClipboard(false);
    }

    /** 电脑 → 手机：写进系统剪贴板，并记下来防止回声。 */
    private void writePhoneClipboard(String text) {
        try {
            if (clipMgr == null) clipMgr = (android.content.ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
            clipLastSet = text == null ? "" : text;
            clipLastSetAt = System.currentTimeMillis();
            // 这段文字本来就在电脑上，不需要再推回去（也落盘，冷启动后仍然认得出）
            rememberPushed(clipLastSet);
            clipMgr.setPrimaryClip(android.content.ClipData.newPlainText("轻屏", clipLastSet));
        } catch (Throwable ignored) { }
    }

    /** 把任意文本转成安全的 JS 字符串字面量（evaluateJavascript 里用）。 */
    private static String jsString(String s) {
        if (s == null) return "''";
        StringBuilder sb = new StringBuilder(s.length() + 16);
        sb.append('\'');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '\\': sb.append("\\\\"); break;
                case '\'': sb.append("\\'"); break;
                case '\n': sb.append("\\n"); break;
                case '\r': sb.append("\\r"); break;
                case '\t': sb.append("\\t"); break;
                case '\u2028': sb.append("\\u2028"); break;
                case '\u2029': sb.append("\\u2029"); break;
                default:
                    if (c < 0x20) sb.append(String.format("\\u%04x", (int) c));
                    else sb.append(c);
            }
        }
        sb.append('\'');
        return sb.toString();
    }

    private class AppBridge {

        @android.webkit.JavascriptInterface
        public String version() { return APP_VER; }

        /**
         * 2026-11-27：剪贴板自动同步的总开关（页面「设置 → 功能 → 剪贴板」里的勾选框调这里）。
         * 关掉就立刻摘掉监听、停掉轮询，不在后台偷读剪贴板。
         * 单参数版 = 老页面 / 用户点击，按"用户操作"处理（可触发一次基线）。
         */
        @android.webkit.JavascriptInterface
        public void clipSync(final boolean on) { clipSync(on, false); }

        /**
         * 2026-11-27：带 restore 的版本 —— 页面**加载时恢复**上次的开关状态用这个。
         * restore=true 表示"不是用户刚拨的开关"，所以不记基线：
         * 否则冷启动时会把用户刚在别的 App 复制的内容当起点吞掉（真机「还是没通」的原因）。
         */
        @android.webkit.JavascriptInterface
        public void clipSync(final boolean on, final boolean restore) {
            runOnUiThread(new Runnable() {
                @Override public void run() { setClipSyncEnabled(on, restore); }
            });
        }

        /**
         * 2026-11-27：电脑剪贴板 → 手机剪贴板。页面拿到文本后交过来，
         * 由壳写进系统剪贴板（浏览器做不到不需要手势的写入）。
         */
        @android.webkit.JavascriptInterface
        public void setClipboard(final String text) {
            runOnUiThread(new Runnable() {
                @Override public void run() { writePhoneClipboard(text); }
            });
        }

        /**
         * 2026-11-21：页面「键盘」按钮主动要求弹软键盘。
         * 因为 WebView 已关掉 setShowSoftInputOnFocus（否则外接键盘打字会一路弹出系统键盘），
         * 软键盘改由这里显式打开。
         */
        @android.webkit.JavascriptInterface
        public void showKeyboard() {
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    try {
                        if (web == null) return;
                        web.requestFocus();
                        InputMethodManager imm = (InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
                        if (imm != null) imm.showSoftInput(web, 0);
                    } catch (Throwable ignored) { }
                }
            });
        }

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
        // 2026-11-19（用户定："默认还是网页版吧，原生得慢慢搞"）：
        // 播放器选择做成**显式菜单项**，默认网页版；原生播放器只在用户主动选过之后才进，
        // 并且**不再自动把用户拉回原生**（旧的 maybeResumeNative 才是"默认像原生"的根因）。
        final boolean useNative = prefs().getBoolean(KEY_USE_NATIVE, false);
        final String[] items = {"修改电脑地址", "最近地址", "检查更新", "重新连接", "刷新画面",
                useNative ? "播放器：原生（实验）→ 切回网页版" : "播放器：网页版 → 试用原生（实验）",
                "小窗（兼容模式）", "退出"};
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
                        } else if (label.startsWith("播放器：")) {
                            boolean now = prefs().getBoolean(KEY_USE_NATIVE, false);
                            boolean next = !now;
                            prefs().edit().putBoolean(KEY_USE_NATIVE, next).apply();
                            if (next) {
                                String u = null;
                                try { u = web == null ? null : web.getUrl(); } catch (Throwable ignored) { }
                                if (u == null || u.length() == 0) u = prefs().getString(KEY_URL, "");
                                toastShort("已切到原生播放器（实验）");
                                startNativePlayer(u, null);
                            } else {
                                toastShort("已切回网页版播放器");
                                try { if (web != null) web.reload(); } catch (Throwable ignored) { }
                            }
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
    private static final int APP_CODE = 400;   // 与 build-apk.ps1 的 -VersionCode 保持同步（2026-11-27 发 2.4）
    private static final String UPDATE_JSON = "https://menhuayuchen.github.io/phone-access-releases/android/version.json";
    // 2026-11-18：原生播放器的请求码（它的「设置」按钮要把用户送回页面的设置面板）
    private static final int REQ_NATIVE = 0x4E41;
    // 2026-11-20（用户报：App 里「传文件 → 选择文件」点了没反应）：
    // WebView 的 <input type="file"> 必须由 onShowFileChooser 接住并自己去开系统选择器，
    // 否则根本不弹框（WebChromeClient 默认返回 false）。这里记住回调，等 onActivityResult 回填。
    private static final int REQ_PICK_FILE = 0x51;
    private android.webkit.ValueCallback<android.net.Uri[]> fileCb;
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
    // ---------------- 2026-11-21：鼠标接管（去双指针 / 防系统指针移出屏幕） ----------------
    // 用户实测：外接鼠标时能看到安卓自己的箭头，且它跑到屏幕边缘会打断操作。
    // 做法：页面「游戏鼠标」开着时，把 WebView 的 pointer icon 换成 1×1 全透明（系统箭头彻底不画），
    // 并在 Activity 层直接读相对轴（AXIS_RELATIVE_X/Y —— 内核 REL_X/REL_Y，到屏幕边缘也继续有值），
    // 通过 JS 交给页面现有的 mm 通路。关闭游戏鼠标时一切照旧。
    private volatile boolean rawMouseOn = false;
    private volatile int rawOffStreak = 0;
    private volatile int rawBtnState = 0;
    private volatile int capBtnState = 0;
    private volatile int captureLostCount = 0;   // 指针捕获被系统收回的次数（补过几次）   // 指针捕获期间的按键位（捕获事件里自带完整掩码）
    private final java.util.ArrayList<Integer> apkHeld = new java.util.ArrayList<>();   // APK 侧推断的已按下键（栈：后按的在后面）   // 上一次的鼠标按键位掩码（用于差分判定按了哪个键）   // 连续多少次明确的"关"（防页面重载瞬间闪回箭头）
    private PointerIcon transparentPointer = null;

    private PointerIcon getTransparentPointer() {
        try {
            if (transparentPointer == null) {
                android.graphics.Bitmap bmp = android.graphics.Bitmap.createBitmap(1, 1, android.graphics.Bitmap.Config.ARGB_8888);
                transparentPointer = PointerIcon.create(bmp, 0f, 0f);
            }
        } catch (Throwable ignored) { }
        return transparentPointer;
    }

    /** 2026-11-21（用户实测：开了游戏鼠标偶尔还看得到安卓箭头）：指针图标要在**所有层级**都改，
     * 并且系统在窗口获得焦点/恢复时会把它重置 —— 所以焦点变化时再设一次。 */
    private void applyPointerIconEverywhere() {
        try {
            // 2026-11-21：指针捕获（Android 原生 pointer capture）—— 捕获后指针不再被屏幕边缘卡住
            try {
                if (web != null) {
                    if (rawMouseOn) { web.requestFocus(); web.requestPointerCapture(); }
                    else { web.releasePointerCapture(); }
                }
            } catch (Throwable e9) { try { android.util.Log.d("LSIN", "pointerCapture fail " + e9); } catch (Throwable ignored) { } }
            PointerIcon ic = rawMouseOn ? getTransparentPointer() : null;
            if (web != null) web.setPointerIcon(ic);
            if (root != null) root.setPointerIcon(ic);
            if (getWindow() != null && getWindow().getDecorView() != null) getWindow().getDecorView().setPointerIcon(ic);
        } catch (Throwable ignored) { }
    }

    private void applyRawMouse(boolean on) {
        if (on == rawMouseOn) return;
        rawMouseOn = on;
        try {
            runOnUiThread(new Runnable() {
                @Override public void run() { applyPointerIconEverywhere(); }
            });
        } catch (Throwable ignored) { }
    }

    private void injectMouseDelta(float dx, float dy) {
        try {
            if (web == null) return;
            String js = "(function(){try{if(window.__paMouseDelta)window.__paMouseDelta(" + dx + "," + dy + ");}catch(e){}})()";
            web.evaluateJavascript(js, null);
        } catch (Throwable ignored) { }
    }

    /** 把"第 2 个及以后按下的鼠标键"告诉页面（页面复用它的 down/up 通路，含去重与兜底补抬）。 */
    private void injectMouseButton(int b, boolean down) {
        try {
            if (web == null) return;
            String js = "(function(){try{if(window.__paMouseButton)window.__paMouseButton(" + b + ","
                + (down ? "true" : "false") + ");}catch(e){}})()";
            web.evaluateJavascript(js, null);
        } catch (Throwable ignored) { }
    }

    /** 2026-11-22 深夜（真机实测结论）：轻屏 App 的 WebView 会把鼠标滚轮（ACTION_SCROLL）**吞掉** ——
     *  内核层能抓到 1616 条 REL_WHEEL，页面里的 DOM wheel 事件却恒为 0；
     *  同一个页面用手机 Chrome 打开则完全正常（wh.ev 11→14）。
     *  所以在这里（Activity.dispatchGenericMotionEvent，早于 View 树）先截住 ACTION_SCROLL，
     *  直接通过 JS 桥交给页面走它自己的滚轮通路。只对 SOURCE_MOUSE 生效，其它指针/触控不受影响。 */
    /** 2026-11-22 深夜（真机定案）：App 的 WebView 会吞掉 ACTION_SCROLL ——
     *  内核层 1616 条 REL_WHEEL，页面 DOM wheel 恒为 0；同一页面用手机 Chrome 打开则正常（wh.ev 11→14）。
     *  Activity.dispatchGenericMotionEvent 也收不到（事件先到 View 树、被 WebView 消费），
     *  所以必须继承 WebView，在它自己的 onGenericMotionEvent 里截住再经 JS 桥转给页面。 */
    static class PaWebView extends android.webkit.WebView {
        interface WheelSink { void onWheel(int d); }
        private WheelSink sink;
        private float acc = 0;
        PaWebView(android.content.Context c) { super(c); }
        void setWheelSink(WheelSink s) { sink = s; }
        @Override
        public boolean onGenericMotionEvent(android.view.MotionEvent ev) {
            try {
                android.util.Log.d("LSIN", "gm act=" + (ev == null ? -1 : ev.getAction()) + " src=" + (ev == null ? -1 : ev.getSource()));
            } catch (Throwable ignored) { }
            try {
                if (ev != null && (ev.getSource() & InputDevice.SOURCE_MOUSE) == InputDevice.SOURCE_MOUSE
                        && ev.getAction() == android.view.MotionEvent.ACTION_SCROLL) {
                    float v = ev.getAxisValue(android.view.MotionEvent.AXIS_VSCROLL);
                    if (v != 0f) {
                        acc += v;                        // 安卓：正 = 向下
                        int steps = (int) acc;           // 一格 = 1.0
                        if (steps != 0) {
                            acc -= steps;
                            if (sink != null) sink.onWheel(steps);    // 实测：AXIS_VSCROLL 正 = 向上，页面约定 d>0 = 向上，直接透传
                            android.util.Log.d("LSIN", "wheel v=" + v + " steps=" + steps + " (v>0=up)");
                        }
                        return true;
                    }
                }
            } catch (Throwable ignored) { }
            return super.onGenericMotionEvent(ev);
        }
    }

    private void injectWheel(int d) {
        try {
            if (web == null) return;
            String js = "(function(){try{if(window.__paWheelFromApp)window.__paWheelFromApp(" + d + ");}catch(e){}})()";
            web.evaluateJavascript(js, null);
        } catch (Throwable ignored) { }
    }

    private float apkWheelAcc = 0;
    private float capWheelAcc = 0;


    /** 只在游戏鼠标开着时才吃鼠标事件；关闭时完全交回系统（不影响正常点击/悬停）。 */
    @Override
    public boolean onGenericMotionEvent(android.view.MotionEvent ev) {
        try {
            int src = ev.getSource();
            try {
                if ((src & InputDevice.SOURCE_MOUSE) == InputDevice.SOURCE_MOUSE) {
                    android.util.Log.d("LSIN", "motion act=" + ev.getAction() + " btn=" + ev.getActionButton()
                        + " state=" + ev.getButtonState() + " raw=" + rawMouseOn);
                }
            } catch (Throwable ignored) { }
            boolean isMouse = (src & InputDevice.SOURCE_MOUSE) == InputDevice.SOURCE_MOUSE;
            if (isMouse && rawMouseOn && ev.getAction() == android.view.MotionEvent.ACTION_HOVER_MOVE) {
                float dx = ev.getAxisValue(android.view.MotionEvent.AXIS_RELATIVE_X);
                float dy = ev.getAxisValue(android.view.MotionEvent.AXIS_RELATIVE_Y);
                if (dx != 0f || dy != 0f) { injectMouseDelta(dx, dy); return true; }
            }
            // 2026-11-21（用户实测"按住右键再点左键没反应"）：Android 对鼠标的**第 2 个及以后的键**
            // 发的是 ACTION_BUTTON_PRESS/RELEASE（第一个键才是 ACTION_DOWN），而 WebView 不把它转成
            // pointerdown → 页面完全收不到。这里自己收下来，直接告诉页面哪个键按下/抬起了。
            // 2026-11-21（真机日志实测两次）：这台设备 getActionButton() **恒为 0**，
            // 而且组合键时 getButtonState() 也只有最后按下的那个键（state 一直是 2，不会变 3）。
            // 也就是说 Android 层拿不到"第二个键是谁"。既然如此：**能确定的就确定，不能确定的按最常用的推断**
            //  —— 已有键按住时又来了一个按下事件 → 推断为左键（鼠标上最常见的就是 右键+左键）。
            // 页面侧 mouseBtns 是集合，重复的 down 会被自动丢掉，所以这里宁可多发也不错发。
            if (isMouse && rawMouseOn && (ev.getAction() == android.view.MotionEvent.ACTION_BUTTON_PRESS
                    || ev.getAction() == android.view.MotionEvent.ACTION_BUTTON_RELEASE)) {
                int st = ev.getButtonState();
                boolean isPress = (ev.getAction() == android.view.MotionEvent.ACTION_BUTTON_PRESS);
                if (isPress) {
                    int newBits = st & ~rawBtnState;
                    rawBtnState = st;
                    int b;
                    if ((newBits & android.view.MotionEvent.BUTTON_SECONDARY) != 0) b = 1;
                    else if ((newBits & android.view.MotionEvent.BUTTON_TERTIARY) != 0) b = 2;
                    else if ((newBits & android.view.MotionEvent.BUTTON_PRIMARY) != 0) b = 0;
                    else b = 0;                       // 位没变（组合键）→ 推断为左键
                    if (!apkHeld.contains(b)) { apkHeld.add(b); injectMouseButton(b, true); }
                } else {
                    rawBtnState = st;
                    int b = -1;
                    if (st == 0) {
                        if (!apkHeld.isEmpty()) b = apkHeld.remove(apkHeld.size() - 1);   // 松开最后按下的那个
                    } else {
                        for (int i = apkHeld.size() - 1; i >= 0; i--) {
                            int cand = apkHeld.get(i);
                            int bit = cand == 1 ? android.view.MotionEvent.BUTTON_SECONDARY
                                    : cand == 2 ? android.view.MotionEvent.BUTTON_TERTIARY
                                    : android.view.MotionEvent.BUTTON_PRIMARY;
                            if ((st & bit) == 0) { b = cand; apkHeld.remove(i); break; }
                        }
                    }
                    if (b >= 0) injectMouseButton(b, false);
                }
                return true;
            }
        } catch (Throwable ignored) { }
        return super.onGenericMotionEvent(ev);
    }

    /** 400ms 轮询页面状态，决定是否接管鼠标（页面切开关后最多 0.4 秒生效）。 */
    private void startRawMousePoll() {
        final android.os.Handler h = new android.os.Handler(android.os.Looper.getMainLooper());
        h.postDelayed(new Runnable() {
            @Override public void run() {
                try {
                    if (web != null) {
                        web.evaluateJavascript("(function(){try{return (window.__paGameMouse&&window.__paGameMouse.on)?'1':'0';}catch(e){return '0';}})()", new ValueCallback<String>() {
                            @Override public void onReceiveValue(String v) {
                                // 2026-11-21（用户实测"还是偶尔看得到安卓箭头"）：原来只认 '1'，
                                // 页面重载/evaluate 失败时拿到 null 或空串就当成"关闭" → 箭头闪回来。
                                // 现在：拿不到结果就当没变化；要连续两次明确的 '0' 才关。
                                if (v == null || v.trim().isEmpty() || v.contains("null")) return;
                                if (v.contains("1")) {
                                    rawOffStreak = 0;
                                    applyRawMouse(true);
                                    applyGestureExclusion();
                                    // 2026-11-21（用户实测"我们的箭头和系统箭头分开"= 两个光标）：根因是
                                    // **指针捕获掉了** —— 捕获一丢，系统指针（48px，看着就像电脑光标）就回来了，
                                    // 而页面的真实光标叠加层照旧显示。这里每 400ms 巡检一次，掉了立刻补。
                                    try {
                                        if (web != null && !web.hasPointerCapture()) {
                                            web.requestFocus();
                                            web.requestPointerCapture();
                                            captureLostCount++;
                                            android.util.Log.d("LSIN", "pointerCapture re-req #" + captureLostCount);
                                        }
                                    } catch (Throwable e) { }
                                }
                                else if (++rawOffStreak >= 2) { rawOffStreak = 0; applyRawMouse(false); }
                            }
                        });
                    }
                } catch (Throwable ignored) { }
                h.postDelayed(this, 400);
            }
        }, 800);
    }

    /** 2026-11-21：把四边排除掉，系统边缘手势不再抢输入（真机上只设一次常常不生效，所以定时补）。 */
    private void applyGestureExclusion() {
        try {
            if (Build.VERSION.SDK_INT < 29 || web == null) return;
            int w = web.getWidth(), h = web.getHeight();
            if (w <= 0 || h <= 0) return;
            int edge = (int) (16 * getResources().getDisplayMetrics().density);
            java.util.List<android.graphics.Rect> list = new java.util.ArrayList<>();
            list.add(new android.graphics.Rect(0, 0, w, edge));
            list.add(new android.graphics.Rect(0, h - edge, w, h));
            list.add(new android.graphics.Rect(0, 0, edge, h));
            list.add(new android.graphics.Rect(w - edge, 0, w, h));
            web.setSystemGestureExclusionRects(list);
            try {
                if (getWindow() != null && getWindow().getDecorView() != null) {
                    getWindow().getDecorView().setSystemGestureExclusionRects(list);   // 双写 DecorView
                }
            } catch (Throwable ignored2) { }
            try { android.util.Log.d("LSIN", "gestureExcl w=" + w + " h=" + h + " edge=" + edge); } catch (Throwable ignored3) { }
        } catch (Throwable e) { try { android.util.Log.d("LSIN", "gestureExcl fail " + e); } catch (Throwable ignored) { } }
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
            web = new PaWebView(this);
            try {
                ((PaWebView) web).setWheelSink(new PaWebView.WheelSink() {
                    @Override public void onWheel(int d) { injectWheel(d); }
                });
            } catch (Throwable ignored) { }
            web.setBackgroundColor(Color.BLACK);
            web.addJavascriptInterface(new AppBridge(), "paAppBridge");
            // 2026-11-21（用户实测：**安卓指针到屏幕边缘就卡住不再产生移动事件** → 游戏里也跟着停）：
            // Android 原生 pointer capture 能解决这个 —— 捕获后指针不再受屏幕边界限制，
            // 持续给出相对位移（AXIS_RELATIVE_X/Y）。这是平台级"指针锁"，不需要 WebView 支持 pointer lock。
            try {
                web.setOnCapturedPointerListener(new View.OnCapturedPointerListener() {
                    @Override public boolean onCapturedPointer(View v, android.view.MotionEvent ev) {
                        try {
                            if (!rawMouseOn) return false;
                            int act = ev.getAction();
                            // 2026-11-22 深夜（真机定案）：游戏模式开了**原生指针捕获**后，
                            // 所有鼠标事件都改走这个回调（Activity/WebView 的 generic motion 一次都不触发，
                            // logcat 里 0 条），而这里原来只处理移动/按键 → **滚轮被静默丢弃**。
                            // 这就是"手机上滚轮不生效"的真正原因（同一页面用 Chrome 打开正常）。
                            if (act == android.view.MotionEvent.ACTION_SCROLL) {
                                float sv = ev.getAxisValue(android.view.MotionEvent.AXIS_VSCROLL);
                                if (sv != 0f) {
                                    capWheelAcc += sv;                 // 安卓：正 = 向下
                                    int stp = (int) capWheelAcc;
                                    if (stp != 0) {
                                        capWheelAcc -= stp;
                                        injectWheel(stp);              // 实测：AXIS_VSCROLL 正 = 向上，直接透传 d>0=向上
                                        android.util.Log.d("LSIN", "capWheel v=" + sv + " steps=" + stp);
                                    }
                                    return true;
                                }
                            }
                            if (act == android.view.MotionEvent.ACTION_MOVE
                                    || act == android.view.MotionEvent.ACTION_HOVER_MOVE) {
                                float dx = ev.getAxisValue(android.view.MotionEvent.AXIS_RELATIVE_X);
                                float dy = ev.getAxisValue(android.view.MotionEvent.AXIS_RELATIVE_Y);
                                if (dx != 0f || dy != 0f) { injectMouseDelta(dx, dy); return true; }
                            }
                            // 2026-11-21（用户实测"捕获之后左右键失灵"）：捕获后 WebView 收不到 pointerdown，
                            // 按键事件全都进了这个回调 —— 必须在这里自己转发给页面。
                            int st = ev.getButtonState();
                            int diff = st ^ capBtnState;
                            if (diff != 0) {
                                int pressed = st & diff;
                                int released = capBtnState & diff;
                                capBtnState = st;
                                try { android.util.Log.d("LSIN", "capBtn act=" + act + " st=" + st + " +" + pressed + " -" + released); } catch (Throwable ignored0) { }
                                if ((pressed & android.view.MotionEvent.BUTTON_PRIMARY) != 0) injectMouseButton(0, true);
                                if ((pressed & android.view.MotionEvent.BUTTON_SECONDARY) != 0) injectMouseButton(1, true);
                                if ((pressed & android.view.MotionEvent.BUTTON_TERTIARY) != 0) injectMouseButton(2, true);
                                if ((released & android.view.MotionEvent.BUTTON_PRIMARY) != 0) injectMouseButton(0, false);
                                if ((released & android.view.MotionEvent.BUTTON_SECONDARY) != 0) injectMouseButton(1, false);
                                if ((released & android.view.MotionEvent.BUTTON_TERTIARY) != 0) injectMouseButton(2, false);
                                return true;
                            }
                            if (act == android.view.MotionEvent.ACTION_BUTTON_PRESS
                                    || act == android.view.MotionEvent.ACTION_BUTTON_RELEASE
                                    || act == android.view.MotionEvent.ACTION_DOWN
                                    || act == android.view.MotionEvent.ACTION_UP) return true;
                        } catch (Throwable ignored) { }
                        return false;
                    }
                });
            } catch (Throwable ignored) { }
            setupWebView();
            startRawMousePoll();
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
                // 2026-11-18：壳层原生播放器入口。页面里 location.href = 'lightscreen://native' 即可拉起。
                // 默认仍走 WebView；这个分支只是"多一个入口"，出问题不用它就行。
                try {
                    android.net.Uri u = req == null ? null : req.getUrl();
                    if (u != null && "lightscreen".equals(u.getScheme())) {
                        startNativePlayer(view == null ? null : view.getUrl(), u);
                        return true;
                    }
                } catch (Throwable ignored) { }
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

            // 2026-11-20：让页面里的 <input type="file">（传文件、头像等）真的能打开系统选择器。
            @Override
            public boolean onShowFileChooser(WebView v, android.webkit.ValueCallback<android.net.Uri[]> cb,
                                             FileChooserParams params) {
                try {
                    if (fileCb != null) { try { fileCb.onReceiveValue(null); } catch (Throwable ignored) { } }
                    fileCb = cb;
                    Intent i = new Intent(Intent.ACTION_GET_CONTENT);
                    i.addCategory(Intent.CATEGORY_OPENABLE);
                    i.setType("*/*");                       // 页面允许多选、任意类型
                    if (params != null && params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) {
                        i.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                    } else {
                        i.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);   // 页面写的是 multiple
                    }
                    startActivityForResult(Intent.createChooser(i, "选择文件"), REQ_PICK_FILE);
                    return true;
                } catch (Throwable t) {
                    fileCb = null;
                    return false;
                }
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
        // 2026-11-14（P4 压测）：画中画同样是"人在看画面" —— 别让页面按"后台 2 分钟"停流。
        try {
            if (web != null) web.evaluateJavascript("window.__paKeepBgStream=" + (isIn ? "true" : "false"), null);
        } catch (Throwable ignored) { }
    }

    // ================= v1.9：自带小窗（兼容没有系统画中画的机型）=================
    // 思路：不开新会话、不重连 —— 直接把当前这块 WebView 从 Activity 摘下来，
    // 放进一个 TYPE_APPLICATION_OVERLAY 悬浮窗里继续渲染；Activity 退到后台，
    // 进程靠前台服务（KeepAliveService）保活。小窗可拖动、可拖角缩放、点"⤢"收回全屏。
    /** 2026-11-14：屏幕的**自然方向**尺寸（竖屏：宽<高）。
     *  为什么不用 getRealMetrics：它返回的是"当前方向"的尺寸。App 强制横屏时它给 2354x1080，
     *  而小窗最终驻留的桌面是竖屏 1080x2354 —— 用横屏尺寸校验会把越界坐标判成"合法"，
     *  于是 x=1419 的窗口永远在屏幕右边外面（真机实测两轮都没修好，就是踩了这个）。
     *  Resources.getSystem() 走系统配置、不随 Activity 旋转，才是窗口该待的那个坐标系。 */
    private int[] naturalScreenSize() {
        try {
            android.util.DisplayMetrics sys = android.content.res.Resources.getSystem().getDisplayMetrics();
            int a = Math.min(sys.widthPixels, sys.heightPixels);
            int b = Math.max(sys.widthPixels, sys.heightPixels);
            if (a > 0 && b > 0) return new int[]{ a, b };
        } catch (Throwable ignored) { }
        return new int[]{ 1080, 2340 };
    }

    /** 2026-11-14（真机：小窗"已开启"但看不见）：把悬浮窗位置拉回屏幕内（按自然方向坐标）。
     *  根因：窗口坐标按创建时的方向算（横屏 x=1419），退到桌面变竖屏(宽 1080)后直接出屏。 */
    private void clampFloatToScreen() {
        try {
            if (!inFloat || floatLp == null || floatWm == null || floatRoot == null) return;
            int[] ns = naturalScreenSize();
            int maxX = Math.max(0, ns[0] - floatLp.width);
            int maxY = Math.max(0, ns[1] - floatLp.height);
            int nx = Math.min(Math.max(0, floatLp.x), maxX);
            int ny = Math.min(Math.max(0, floatLp.y), maxY);
            if (nx != floatLp.x || ny != floatLp.y) {
                floatLp.x = nx;
                floatLp.y = ny;
                try { floatWm.updateViewLayout(floatRoot, floatLp); } catch (Throwable ignored) { }
                try {
                    prefIntSet("floatX", Math.round(floatLp.x / (float) dp(1)));
                    prefIntSet("floatY", Math.round(floatLp.y / (float) dp(1)));
                } catch (Throwable ignored) { }
                android.util.Log.i("LightScreen", "小窗位置拉回屏幕内 -> (" + nx + "," + ny + ") 自然屏" + ns[0] + "x" + ns[1]);
            }
        } catch (Throwable ignored) { }
    }

    @Override
    public void onConfigurationChanged(android.content.res.Configuration cfg) {
        super.onConfigurationChanged(cfg);
        // 方向一变（横屏 App → 竖屏桌面）就把窗口拉回屏幕内；旋转动画有延迟，补一次。
        if (inFloat) {
            clampFloatToScreen();
            try {
                new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(new Runnable() {
                    @Override public void run() { clampFloatToScreen(); }
                }, 400);
            } catch (Throwable ignored) { }
        }
    }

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
            // 2026-11-14（对齐系统小窗外观，第二版）：
            //   窗口本身是**透明**的（PixelFormat.TRANSLUCENT），里面放一张**圆角黑色卡片**；
            //   这样"黑框"也是圆的（上一版只把视频裁成了圆角，外面的窗口还是方的）。
            floatRoot.setBackgroundColor(0x00000000);
            floatCard = new FrameLayout(this);
            {
                android.graphics.drawable.GradientDrawable bg = new android.graphics.drawable.GradientDrawable();
                bg.setShape(android.graphics.drawable.GradientDrawable.RECTANGLE);
                bg.setCornerRadius(dp(16));
                bg.setColor(0xFF000000);
                floatCard.setBackground(bg);
                try { floatCard.setClipToOutline(true); } catch (Throwable ignored) { }
            }
            floatBottomGap = dp(18);
            floatRotWrap = new FrameLayout(this);
            floatRoot.addView(floatRotWrap, new FrameLayout.LayoutParams(
                    FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
            {
                FrameLayout.LayoutParams clp2 = new FrameLayout.LayoutParams(
                        FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT);
                clp2.bottomMargin = floatBottomGap;
                floatRotWrap.addView(floatCard, clp2);
            }
            floatCard.addView(web, new FrameLayout.LayoutParams(
                    FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

            // 顶部拖动条：拖动 = 移动窗口；"⤢" = 收回全屏；"✕" = 收回全屏（不杀进程）
            floatBar = buildFloatBar();
            // 覆盖层：FrameLayout 里后加的在上面，视频仍然铺满整个窗口（不再像以前那样被黑条占掉高度）
            FrameLayout.LayoutParams blp = new FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, dp(20));
            blp.gravity = Gravity.TOP;
            floatCard.addView(floatBar, blp);

            // 右下角 + 左下角缩放把手（对称，2026-11-14）：拖 = 改窗口大小
            // 左右下角缩放把手（对齐系统小窗）：贴边的一小块白色圆角，**平时全透明**，按住时才半透明显示
            floatResize = buildFloatResize(false);
            // 贴边椭圆：宽 44dp、高 16dp，贴在下边框左右两端（系统小窗那种"抹着边框"的半透明块）
            // 2026-11-14（第二版）：把手像"蚯蚓"——贴在黑框**外面**的底部透明条里，
            // 短（40dp）、两头细中间粗（椭圆）、平时全透明，按住拖才半透明白。
            FrameLayout.LayoutParams rlp = new FrameLayout.LayoutParams(dp(40), dp(40));
            rlp.gravity = Gravity.BOTTOM | Gravity.END;
            rlp.rightMargin = dp(-6);
            rlp.bottomMargin = dp(-8);
            floatRotWrap.addView(floatResize, rlp);
            floatResizeL = buildFloatResize(true);
            FrameLayout.LayoutParams llp = new FrameLayout.LayoutParams(dp(40), dp(40));
            llp.gravity = Gravity.BOTTOM | Gravity.START;
            llp.leftMargin = dp(-6);
            llp.bottomMargin = dp(-8);
            floatRotWrap.addView(floatResizeL, llp);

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
                @Override public void onClick(View v) { try { exitCompatFloat(true); } catch (Throwable ignored) { } }   // 收回全屏
            });

            // 2026-11-14：旋转按钮（0/90/180/270）——整个小窗（黑框+黑边+按钮+顶部拖动条）一起转
            TextView rotBtn = new TextView(this);
            rotBtn.setText("↻");
            rotBtn.setTextColor(0xE6FFFFFF);
            rotBtn.setTextSize(12);
            rotBtn.setGravity(Gravity.CENTER);
            android.graphics.drawable.GradientDrawable rg2 = new android.graphics.drawable.GradientDrawable();
            rg2.setShape(android.graphics.drawable.GradientDrawable.OVAL);
            rg2.setColor(0x33000000);
            rotBtn.setBackground(rg2);
            rotBtn.setOnClickListener(new View.OnClickListener() {
                @Override public void onClick(View v) { try { rotateFloatBy90(); } catch (Throwable ignored) { } }
            });
            FrameLayout.LayoutParams rlp2 = new FrameLayout.LayoutParams(dp(18), dp(18));
            rlp2.gravity = Gravity.TOP | Gravity.END;
            rlp2.topMargin = dp(22);
            rlp2.rightMargin = dp(2);
            floatCard.addView(rotBtn, rlp2);

            FrameLayout.LayoutParams elp = new FrameLayout.LayoutParams(dp(18), dp(18));
            elp.gravity = Gravity.TOP | Gravity.END;
            elp.topMargin = dp(2);
            elp.rightMargin = dp(2);
            floatCard.addView(expand, elp);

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
                @Override public void onClick(View v) { try { exitCompatFloat(false); } catch (Throwable ignored) { } }   // 只擦掉小窗，不切回 App
            });
            FrameLayout.LayoutParams clp = new FrameLayout.LayoutParams(dp(18), dp(18));
            clp.gravity = Gravity.TOP | Gravity.START;
            clp.topMargin = dp(2);
            clp.leftMargin = dp(2);
            floatCard.addView(closeBtn, clp);

            int w = dp(Math.max(120, prefInt("floatW", 300)));
            floatBottomGap = dp(18);
            int h = Math.max(dp(80), (int) (w * floatCardRatio) + floatBottomGap);
            floatLp = new WindowManager.LayoutParams(
                    w, h,
                    Build.VERSION.SDK_INT >= 26
                            ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                            : WindowManager.LayoutParams.TYPE_PHONE,
                    WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                            | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS
                            | WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON,
                    android.graphics.PixelFormat.TRANSLUCENT);
            // 2026-11-14（真机四轮后的最终方案）：
            //   用 CENTER 兜底虽然"一定可见"，但 x/y 的语义会变成"相对中心偏移"，
            //   拖动条切 gravity 时和系统居中计算打架 → 表现为"能按但拖不动"（用户实测）。
            //   所以改成：**gravity 永远 TOP|START**，坐标校验不通过就用左上角 (10,70)。
            //   10/70 这种小偏移在横竖屏任何坐标系里都不可能出屏，也不影响拖动语义。
            int fx = dp(prefInt("floatX", -1));
            int fy = dp(prefInt("floatY", -1));
            boolean usePref = false;
            try {
                int[] ns = naturalScreenSize();
                int maxX = Math.max(0, ns[0] - w);
                int maxY = Math.max(0, ns[1] - h);
                if (fx >= 0 && fy >= 0 && fx <= maxX && fy <= maxY) usePref = true;
                android.util.Log.i("LightScreen", "小窗定位：保存=(" + fx + "," + fy + ") 自然屏=" + ns[0] + "x" + ns[1]
                        + " 窗=" + w + "x" + h + " → " + (usePref ? "用保存位置" : "回左上角(10,70)"));
            } catch (Throwable ignored) { }
            if (!usePref) {
                fx = dp(10);
                fy = dp(70);
                try { prefs().edit().putInt("floatX", 10).putInt("floatY", 70).apply(); } catch (Throwable ignored) { }
            }
            floatLp.gravity = Gravity.TOP | Gravity.START;
            floatLp.x = fx;
            floatLp.y = fy;
            floatWm.addView(floatRoot, floatLp);
            inFloat = true;
            // 2026-11-14（P4 压测）：小窗是"人在看画面"的状态 —— 告诉页面别因为切后台就停流。
            try { if (web != null) web.evaluateJavascript("window.__paKeepBgStream=true", null); } catch (Throwable ignored) { }
            // 2026-11-14：按实际视频比例把窗口高度贴合画面（上下抵边、左右留一点点空）；
            // 探不到就保持默认 16:10。
            try {
                web.evaluateJavascript("(function(){try{var v=document.getElementById('vid');return (v&&v.videoWidth&&v.videoHeight)?(v.videoWidth+'x'+v.videoHeight):'';}catch(e){return '';}})()", new ValueCallback<String>() {
                    @Override public void onReceiveValue(String r) {
                        try {
                            if (r == null) return;
                            String s = r.replace("\"", "").trim();
                            int xi = s.indexOf("x");
                            if (xi <= 0) return;
                            int vw = Integer.parseInt(s.substring(0, xi));
                            int vh = Integer.parseInt(s.substring(xi + 1));
                            if (vw <= 0 || vh <= 0) return;
                            if (floatLp == null || floatWm == null || floatRoot == null) return;
                            // 2026-11-14：窗口比例 = 0.86 / 视频宽高比 → 画面**上下抵边**，左右各留 7% 黑边（正好放按钮）
                            float av = (float) vw / (float) vh;
                            floatCardRatio = 0.86f / av;
                            int nh = Math.max(dp(80), (int) (floatLp.width * floatCardRatio) + floatBottomGap);
                            floatLp.height = nh;
                            try { floatWm.updateViewLayout(floatRoot, floatLp); } catch (Throwable ignored) { }
                        } catch (Throwable ignored) { }
                    }
                });
            } catch (Throwable ignored) { }
            try { web.evaluateJavascript("(window.paMini&&window.paMini(true))", null); } catch (Throwable ignored) { }
            // 2) Activity 退到后台；悬浮窗留在屏幕上继续画
            moveTaskToBack(true);
            // 退到桌面后屏幕会从横屏转回竖屏，坐标必须重算 —— 这里在旋转动画前后各拉一次。
            try {
                floatRoot.postDelayed(new Runnable() { @Override public void run() { clampFloatToScreen(); } }, 500);
                floatRoot.postDelayed(new Runnable() { @Override public void run() { clampFloatToScreen(); } }, 1200);
            } catch (Throwable ignored) { }
            // 2026-11-14：把实际位置/尺寸显示出来 —— 用户反馈"提示生效了但看不到窗"时，
            // 这一行就能判断到底是"窗口在屏幕外"还是"渲染没出来"，不用再猜。
            String _pos = "";
            try {
                android.util.DisplayMetrics _dm = new android.util.DisplayMetrics();
                getWindowManager().getDefaultDisplay().getRealMetrics(_dm);
                _pos = " @(" + floatLp.x + "," + floatLp.y + ") 屏" + _dm.widthPixels + "x" + _dm.heightPixels
                        + " 窗" + floatLp.width + "x" + floatLp.height;
            } catch (Throwable ignored) { }
            android.widget.Toast.makeText(this, "小窗已开启" + _pos, android.widget.Toast.LENGTH_LONG).show();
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
    /**
     * 2026-11-14（第三版）：把手 = 贴着黑框圆角的**弧线**（像抹黄油一样顺着下角的弯曲），
     * 画在窗口底部的透明条里（黑框之外）。平时淡白可见，按住拖拽变亮；
     * 拖拽仍然是"改宽度、高度按比例联动"，不破坏画面比例。
     */
    private View buildFloatResize(final boolean leftSide) {
        View h = new View(this);
        h.setBackground(new CornerWormDrawable(leftSide));
        h.setOnTouchListener(new View.OnTouchListener() {
            @Override public boolean onTouch(View v, MotionEvent e) {
                switch (e.getActionMasked()) {
                    case MotionEvent.ACTION_DOWN:
                        fResX = e.getRawX(); fResY = e.getRawY();
                        fResW = floatLp.width; fResH = floatLp.height;
                        fResPx = floatLp.x;
                        // 旋转 90/270 时窗口宽高是对调的，这里换算回"内容宽度"
                        fResLocalW = (floatRot == 90 || floatRot == 270) ? Math.max(dp(120), floatLp.height - floatBottomGap) : floatLp.width;
                        setWormActive(v, true);
                        return true;
                    case MotionEvent.ACTION_MOVE:
                        if (floatLp != null && floatWm != null) {
                            int dxs = (int) (e.getRawX() - fResX);
                            int dys = (int) (e.getRawY() - fResY);
                            // 把"屏幕方向"的拖拽量换算成"内容方向"（转 90° 后左右拖 = 内容上下拖）
                            int dxl;
                            // 屏幕 -> 内容 的逆旋转：90° 时屏幕的"下"= 内容的"右"，270° 反过来
                            if (floatRot == 90) dxl = dys;
                            else if (floatRot == 180) dxl = -dxs;
                            else if (floatRot == 270) dxl = -dys;
                            else dxl = dxs;
                            int Lw = leftSide ? (fResLocalW - dxl) : (fResLocalW + dxl);
                            Lw = Math.max(dp(120), Lw);
                            int Lh = (int) (Lw * floatCardRatio);
                            boolean swap = (floatRot == 90 || floatRot == 270);
                            int wrapH = Lh + floatBottomGap;
                            floatLp.width = swap ? wrapH : Lw;
                            floatLp.height = swap ? Lw : wrapH;
                            if (leftSide && floatRot == 0) floatLp.x = fResPx + (fResLocalW - Lw);   // 没旋转时保持右边框不动
                            // 包裹层也要跟着改尺寸（否则画面不缩放）
                            if (floatRotWrap != null) {
                                FrameLayout.LayoutParams wlp = (FrameLayout.LayoutParams) floatRotWrap.getLayoutParams();
                                if (wlp != null) {
                                    wlp.width = Lw; wlp.height = wrapH;
                                    floatRotWrap.setLayoutParams(wlp);
                                    if (floatRot == 90) { floatRotWrap.setTranslationX(floatLp.width); floatRotWrap.setTranslationY(0); }
                                    else if (floatRot == 180) { floatRotWrap.setTranslationX(floatLp.width); floatRotWrap.setTranslationY(floatLp.height); }
                                    else if (floatRot == 270) { floatRotWrap.setTranslationX(0); floatRotWrap.setTranslationY(floatLp.height); }
                                }
                            }
                            try { floatWm.updateViewLayout(floatRoot, floatLp); } catch (Throwable ignored) { }
                        }
                        return true;
                    case MotionEvent.ACTION_UP:
                    case MotionEvent.ACTION_CANCEL:
                        setWormActive(v, false);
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

    /** 把把手切到"拖拽中/平常"两种透明度。 */
    private void setWormActive(View v, boolean active) {
        try { ((CornerWormDrawable) v.getBackground()).setActive(active); v.invalidate(); } catch (Throwable ignored) { }
    }

    /** 沿窗口左下/右下圆角画一段弧（stroke 圆头）——"抹黄油"那一条。 */
    private class CornerWormDrawable extends android.graphics.drawable.Drawable {
        private final boolean left;
        private boolean active;
        private final android.graphics.Paint paint = new android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG);
        CornerWormDrawable(boolean left) {
            this.left = left;
            paint.setStyle(android.graphics.Paint.Style.STROKE);
            paint.setStrokeCap(android.graphics.Paint.Cap.ROUND);
            paint.setStrokeWidth(dp(6));
            paint.setColor(0x33FFFFFF);
        }
        void setActive(boolean a) { active = a; paint.setColor(active ? 0x99FFFFFF : 0x33FFFFFF); }
        @Override public void draw(android.graphics.Canvas c) {
            try {
                float w = getBounds().width(), h = getBounds().height();
                float r = Math.min(w, h) - dp(4);          // 贴着圆角外沿
                android.graphics.RectF oval = new android.graphics.RectF();
                if (left) oval.set(dp(2), dp(2), dp(2) + 2 * r, dp(2) + 2 * r);
                else oval.set(w - dp(2) - 2 * r, dp(2), w - dp(2), dp(2) + 2 * r);
                // 左下角只画 90°~180° 那一段；右下角画 0°~90°
                c.drawArc(oval, left ? 90f : 0f, 90f, false, paint);
            } catch (Throwable ignored) { }
        }
        @Override public void setAlpha(int alpha) { paint.setAlpha(alpha); }
        @Override public void setColorFilter(android.graphics.ColorFilter cf) { paint.setColorFilter(cf); }
        @Override public int getOpacity() { return android.graphics.PixelFormat.TRANSLUCENT; }
    }

    /**
     * 2026-11-14：缩放把手 = "蚯蚓"：触摸区 56×22dp，中间画一条 40×12dp 的椭圆；
     * 平时 alpha 很低（约 20% 白，能看见但很淡），按住拖拽时变亮（约 50% 白）。
     * 之所以留大触摸区：椭圆的"两头"太细，直接点很难点中。
     */
    private void applyWormBg(View v, boolean active) {
        try {
            android.graphics.drawable.GradientDrawable g = new android.graphics.drawable.GradientDrawable();
            g.setShape(android.graphics.drawable.GradientDrawable.OVAL);
            g.setColor(active ? 0x80FFFFFF : 0x33FFFFFF);
            android.graphics.drawable.InsetDrawable ins = new android.graphics.drawable.InsetDrawable(g, dp(8), dp(5), dp(8), dp(5));
            v.setBackground(ins);
        } catch (Throwable ignored) { }
    }

    /**
     * 2026-11-14：小窗里的"旋转"按钮 —— 0/90/180/270 循环。
     * 做法：把 WebView 的布局尺寸按角度对调、绕左上角旋转再平移，正好铺满卡片；
     * 旋转 90/270 时窗口宽高也跟着对调（保持"画面上下抵边"的比例规则）。
     */
    /**
     * 2026-11-14：整个小窗旋转 90°（0/90/180/270）。
     * 旋转的是**包裹层**：黑框、黑边、按钮、顶部拖动条、弧形把手全在里面 → 一起转；
     * 触摸由 Android 的视图矩阵自动换算，不会偏移；窗口宽高在 90/270 时对调。
     */
    private void rotateFloatBy90() {
        if (!inFloat || floatLp == null || floatRotWrap == null) return;
        try {
            // 先算出当前"内容空间"的尺寸
            int localW = (floatRot == 90 || floatRot == 270) ? Math.max(dp(120), floatLp.height - floatBottomGap) : floatLp.width;
            int localH = (int) (localW * floatCardRatio);
            int wrapH = localH + floatBottomGap;
            floatRot = (floatRot + 90) % 360;
            boolean swap = (floatRot == 90 || floatRot == 270);
            floatLp.width = swap ? wrapH : localW;
            floatLp.height = swap ? localW : wrapH;
            FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams) floatRotWrap.getLayoutParams();
            if (lp == null) lp = new FrameLayout.LayoutParams(localW, wrapH);
            lp.width = localW;
            lp.height = wrapH;
            floatRotWrap.setLayoutParams(lp);
            floatRotWrap.setPivotX(0);
            floatRotWrap.setPivotY(0);
            if (floatRot == 90) { floatRotWrap.setTranslationX(floatLp.width); floatRotWrap.setTranslationY(0); }
            else if (floatRot == 180) { floatRotWrap.setTranslationX(floatLp.width); floatRotWrap.setTranslationY(floatLp.height); }
            else if (floatRot == 270) { floatRotWrap.setTranslationX(0); floatRotWrap.setTranslationY(floatLp.height); }
            else { floatRotWrap.setTranslationX(0); floatRotWrap.setTranslationY(0); }
            floatRotWrap.setRotation(floatRot);
            if (floatWm != null) { try { floatWm.updateViewLayout(floatRoot, floatLp); } catch (Throwable ignored) { } }
        } catch (Throwable ignored) { }
    }
    private void exitCompatFloat() { exitCompatFloat(true); }

    /**
     * @param foreground true = 收回全屏（把 App 拉到前台）；false = 只擦掉小窗（留在桌面，不切回 App）
     */
    private void exitCompatFloat(final boolean foreground) {
        // 2026-11-14：onResume 也会自动调用这里，加个重入保护，避免"移除两次/拉两次前台"。
        if (!inFloat && floatRoot == null) return;
        try {
            if (floatRoot != null && floatWm != null) {
                try { floatWm.removeView(floatRoot); } catch (Throwable ignored) { }
            }
            if (floatRoot != null && web != null) {
                // 2026-11-14：先还原旋转变换，否则"恢复全屏"后画面还是歪的/挤的
                try {
                    web.setRotation(0);
                    web.setScaleX(1f); web.setScaleY(1f);
                    web.setPivotX(0); web.setPivotY(0);
                    web.setTranslationX(0); web.setTranslationY(0);
                    web.setLayoutParams(new FrameLayout.LayoutParams(
                            FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
                } catch (Throwable ignored) { }
                try { if (web.getParent() instanceof android.view.ViewGroup) ((android.view.ViewGroup) web.getParent()).removeView(web); } catch (Throwable ignored) { }
                try {
                    root.addView(web, 0, new FrameLayout.LayoutParams(
                            FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
                } catch (Throwable ignored) { }
            }
        } catch (Throwable ignored) { }
        floatRoot = null; floatCard = null; floatRotWrap = null; floatBar = null; floatResize = null; floatResizeL = null; floatRot = 0; inFloat = false;
        try { if (web != null) web.evaluateJavascript("(window.paMini&&window.paMini(false))", null); } catch (Throwable ignored) { }
        // 2026-11-14（P4 压测）：退出小窗 → 恢复"后台 2 分钟自动停流"的省电策略。
        try { if (web != null) web.evaluateJavascript("window.__paKeepBgStream=false", null); } catch (Throwable ignored) { }
        if (!foreground) { return; }   // × = 只擦掉窗口，保持当前桌面/其它 App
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
    /**
     * 2026-11-21（用户实测：外接键盘在 App 里完全没反应）：**硬件键盘转发**。
     * 真因：Activity 原来只处理返回键/音量键，其余键交给 super —— WebView 也不会把它们转给 JS，
     * 于是页面根本收不到 keydown（手指和鼠标都正常，只有键盘死）。这里在 Activity 层拦截，
     * 映射成 DOM 的 code/key 后注入页面 KeyboardEvent，页面现有的转发逻辑（vkFromCode/keyup/
     * 长按重复/失焦补 up）原样接管，所以电脑端就是一颗真键盘。
     * 不碰返回键与音量键（那两个有既有语义）。
     */
    @Override
    public boolean dispatchKeyEvent(KeyEvent ev) {
        try {
            if (web == null) return super.dispatchKeyEvent(ev);
            int kc = ev.getKeyCode();
            if (kc == KeyEvent.KEYCODE_BACK || kc == KeyEvent.KEYCODE_HOME || kc == KeyEvent.KEYCODE_MENU
                || kc == KeyEvent.KEYCODE_VOLUME_UP || kc == KeyEvent.KEYCODE_VOLUME_DOWN
                || kc == KeyEvent.KEYCODE_VOLUME_MUTE) {
                return super.dispatchKeyEvent(ev);   // 既有语义：返回键/音量键走 onKeyDown
            }
            String code = domCode(kc);
            if (code == null) return super.dispatchKeyEvent(ev);   // 认不出的键交回系统
            String key = domKey(kc, ev);
            int action = ev.getAction();
            if (action == KeyEvent.ACTION_DOWN) {
                if (ev.getRepeatCount() == 0 || !isModifierKey(kc)) injectKey(code, key, ev.getMetaState(), true);
                hideImeForHardwareKey();   // 2026-11-21：硬件按键不唤系统键盘（用户实测"打字会弹出平板键盘"）
                return true;
            }
            if (action == KeyEvent.ACTION_UP) {
                injectKey(code, key, ev.getMetaState(), false);
                hideImeForHardwareKey();
                return true;
            }
        } catch (Throwable ignored) { }
        return super.dispatchKeyEvent(ev);
    }

    /** 2026-11-21：硬件按键时把系统软键盘压掉 —— 打游戏按 WASD 不该弹出平板键盘。 */
    private void hideImeForHardwareKey() {
        try {
            if (web == null) return;
            final InputMethodManager imm = (InputMethodManager) getSystemService(INPUT_METHOD_SERVICE);
            if (imm != null) {
                imm.hideSoftInputFromWindow(web.getWindowToken(), 0);
                // 按键后 IME 可能刚被唤起 → 80ms 后再压一次（实测单次不够）
                web.postDelayed(new Runnable() {
                    @Override public void run() {
                        try { if (web != null) imm.hideSoftInputFromWindow(web.getWindowToken(), 0); } catch (Throwable ignored2) { }
                    }
                }, 80);
            }
        } catch (Throwable ignored) { }
    }

    private static boolean isModifierKey(int kc) {
        return kc == KeyEvent.KEYCODE_SHIFT_LEFT || kc == KeyEvent.KEYCODE_SHIFT_RIGHT
            || kc == KeyEvent.KEYCODE_CTRL_LEFT || kc == KeyEvent.KEYCODE_CTRL_RIGHT
            || kc == KeyEvent.KEYCODE_ALT_LEFT || kc == KeyEvent.KEYCODE_ALT_RIGHT;
    }

    /** Android keyCode → DOM event.code（页面用它换 Windows 虚拟键码，必须准） */
    private static String domCode(int kc) {
        if (kc >= KeyEvent.KEYCODE_A && kc <= KeyEvent.KEYCODE_Z) {
            return "Key" + (char) ('A' + (kc - KeyEvent.KEYCODE_A));
        }
        if (kc >= KeyEvent.KEYCODE_0 && kc <= KeyEvent.KEYCODE_9) {
            return "Digit" + (kc - KeyEvent.KEYCODE_0);
        }
        if (kc >= KeyEvent.KEYCODE_F1 && kc <= KeyEvent.KEYCODE_F12) {
            return "F" + (1 + (kc - KeyEvent.KEYCODE_F1));
        }
        switch (kc) {
            case KeyEvent.KEYCODE_SPACE: return "Space";
            case KeyEvent.KEYCODE_ENTER: return "Enter";
            case KeyEvent.KEYCODE_TAB: return "Tab";
            case KeyEvent.KEYCODE_ESCAPE: return "Escape";
            case KeyEvent.KEYCODE_DEL: return "Backspace";
            case KeyEvent.KEYCODE_FORWARD_DEL: return "Delete";
            case KeyEvent.KEYCODE_DPAD_UP: return "ArrowUp";
            case KeyEvent.KEYCODE_DPAD_DOWN: return "ArrowDown";
            case KeyEvent.KEYCODE_DPAD_LEFT: return "ArrowLeft";
            case KeyEvent.KEYCODE_DPAD_RIGHT: return "ArrowRight";
            case KeyEvent.KEYCODE_MOVE_HOME: return "Home";
            case KeyEvent.KEYCODE_MOVE_END: return "End";
            case KeyEvent.KEYCODE_PAGE_UP: return "PageUp";
            case KeyEvent.KEYCODE_PAGE_DOWN: return "PageDown";
            case KeyEvent.KEYCODE_SHIFT_LEFT: return "ShiftLeft";
            case KeyEvent.KEYCODE_SHIFT_RIGHT: return "ShiftRight";
            case KeyEvent.KEYCODE_CTRL_LEFT: return "ControlLeft";
            case KeyEvent.KEYCODE_CTRL_RIGHT: return "ControlRight";
            case KeyEvent.KEYCODE_ALT_LEFT: return "AltLeft";
            case KeyEvent.KEYCODE_ALT_RIGHT: return "AltRight";
            case KeyEvent.KEYCODE_MINUS: return "Minus";
            case KeyEvent.KEYCODE_EQUALS: return "Equal";
            case KeyEvent.KEYCODE_LEFT_BRACKET: return "BracketLeft";
            case KeyEvent.KEYCODE_RIGHT_BRACKET: return "BracketRight";
            case KeyEvent.KEYCODE_BACKSLASH: return "Backslash";
            case KeyEvent.KEYCODE_SEMICOLON: return "Semicolon";
            case KeyEvent.KEYCODE_APOSTROPHE: return "Quote";
            case KeyEvent.KEYCODE_GRAVE: return "Backquote";
            case KeyEvent.KEYCODE_COMMA: return "Comma";
            case KeyEvent.KEYCODE_PERIOD: return "Period";
            case KeyEvent.KEYCODE_SLASH: return "Slash";
            case KeyEvent.KEYCODE_INSERT: return "Insert";
            case KeyEvent.KEYCODE_CAPS_LOCK: return "CapsLock";
            default: return null;
        }
    }

    /** 给 page 的 e.key（页面在认不出 code 时用它兜底，也用于本机输入框打字） */
    private static String domKey(int kc, KeyEvent ev) {
        String code = domCode(kc);
        if (code == null) return "Unidentified";
        if (code.startsWith("Key")) return code.substring(3).toLowerCase();
        if (code.startsWith("Digit")) return code.substring(5);
        if (code.startsWith("F") && code.length() <= 3) return code;
        if ("Space".equals(code)) return " ";
        if ("Minus".equals(code)) return "-";
        if ("Equal".equals(code)) return "=";
        if ("BracketLeft".equals(code)) return "[";
        if ("BracketRight".equals(code)) return "]";
        if ("Backslash".equals(code)) return "\\";
        if ("Semicolon".equals(code)) return ";";
        if ("Quote".equals(code)) return "'";
        if ("Backquote".equals(code)) return "`";
        if ("Comma".equals(code)) return ",";
        if ("Period".equals(code)) return ".";
        if ("Slash".equals(code)) return "/";
        if ("ArrowUp".equals(code)) return "ArrowUp";
        if ("ArrowDown".equals(code)) return "ArrowDown";
        if ("ArrowLeft".equals(code)) return "ArrowLeft";
        if ("ArrowRight".equals(code)) return "ArrowRight";
        if (code.startsWith("Shift")) return "Shift";
        if (code.startsWith("Control")) return "Control";
        if (code.startsWith("Alt")) return "Alt";
        return code;
    }

    /** 把一次按键注入页面（页面会转发到电脑）。焦点在页面自己的输入框里时，顺手把字符打进去。 */
    private void injectKey(String code, String key, int metaState, final boolean down) {
        try {
            int m = 0;
            if ((metaState & KeyEvent.META_SHIFT_ON) != 0) m |= 1;
            if ((metaState & KeyEvent.META_ALT_ON) != 0) m |= 2;
            if ((metaState & KeyEvent.META_CTRL_ON) != 0) m |= 4096;
            if ((metaState & KeyEvent.META_META_ON) != 0) m |= 65536;
            String c = jsStr(code), k = jsStr(key);
            String js = "(function(c,k,m,d){try{"
                + "var a=document.activeElement,ed=false;"
                + "try{ed=!!a&&(a.tagName==='INPUT'||a.tagName==='TEXTAREA'||a.isContentEditable===true);}catch(e0){}"
                // 2026-11-21（用户实测：打游戏时输入会弹出平板自带系统键盘）：
                // 页面自己的键盘栏没开时，说明用户不是在打字 —— 若焦点停在某个隐藏输入框里，
                // 立刻 blur 掉：否则 Android 的 WebView 会因为"可编辑元素获得按键"把系统键盘弹出来，
                // 而且按键会被那个输入框吃掉（游戏里 WASD 就失效）。
                + "var bar=document.getElementById('kbbar');"
                + "var barOn=!!bar&&bar.classList&&bar.classList.contains('on');"
                // 2026-11-21：**不看键盘栏开没开** —— 只要焦点在可编辑元素上就用 blur 掉（用户是外接键盘，
                // 不需要软键盘；焦点留在 textarea 上安卓会一直把系统键盘弹出来）。
                + "if(ed&&d){try{a.blur();}catch(e1){}}"
                + "var o={bubbles:true,cancelable:true,code:c,key:k,shiftKey:!!(m&1),ctrlKey:!!(m&4096),altKey:!!(m&2),metaKey:!!(m&65536)};"
                + "var e=new KeyboardEvent(d?'keydown':'keyup',o);document.dispatchEvent(e);"
                + "if(d&&ed&&barOn&&k&&k.length===1){try{document.execCommand('insertText',false,k);}catch(e2){}}"
                + "}catch(e){}})(" + c + "," + k + "," + m + "," + (down ? "1" : "0") + ")";
            web.evaluateJavascript(js, null);
        } catch (Throwable ignored) { }
    }

    private static String jsStr(String s) {
        if (s == null) return "''";
        StringBuilder b = new StringBuilder("'");
        for (int i = 0; i < s.length(); i++) {
            char ch = s.charAt(i);
            if (ch == '\\' || ch == '\'') b.append('\\').append(ch);
            else b.append(ch);
        }
        return b.append("'").toString();
    }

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

    /**
     * 原生播放器返回：如果它点的是「设置」，顺手把页面的设置面板打开
     * （用户在原生播放器里最想改的就是画质；不这样他得先回来再找齿轮）。
     */
    @Override
    protected void onActivityResult(int requestCode, int resultCode, android.content.Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        // 2026-11-20：文件选择器返回 → 把选中的 URI 回填给 WebView（支持多选）
        if (requestCode == REQ_PICK_FILE) {
            android.net.Uri[] out = null;
            try {
                if (resultCode == RESULT_OK && data != null) {
                    android.content.ClipData cp = data.getClipData();
                    if (cp != null && cp.getItemCount() > 0) {
                        out = new android.net.Uri[cp.getItemCount()];
                        for (int i = 0; i < cp.getItemCount(); i++) out[i] = cp.getItemAt(i).getUri();
                    } else if (data.getData() != null) {
                        out = new android.net.Uri[]{ data.getData() };
                    }
                }
            } catch (Throwable ignored) { }
            android.webkit.ValueCallback<android.net.Uri[]> cb = fileCb;
            fileCb = null;
            if (cb != null) { try { cb.onReceiveValue(out); } catch (Throwable ignored) { } }
            return;
        }
        if (requestCode != REQ_NATIVE) return;
        String action = null;
        try { action = data == null ? null : data.getStringExtra("action"); } catch (Throwable ignored) { }
        if (!"settings".equals(action)) return;
        openPageSettings();
    }

    private void openPageSettings() {
        final String js = "(function(){try{var g=document.getElementById('paGear');"
                + "if(g){g.click();return 'ok';}return 'no-gear';}catch(e){return 'err';}})()";
        try {
            if (web == null) { toastShort("已回主界面：右上角齿轮里改画质"); return; }
            web.evaluateJavascript(js, new android.webkit.ValueCallback<String>() {
                @Override public void onReceiveValue(String v) {
                    try {
                        if (v == null || v.indexOf("ok") < 0) toastShort("已回主界面：右上角齿轮里改画质");
                    } catch (Throwable ignored) { }
                }
            });
        } catch (Throwable e) {
            toastShort("已回主界面：右上角齿轮里改画质");
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        // 2026-11-27：剪贴板同步开着的话，回到前台重新挂监听 + 起轮询（后台时不读剪贴板）
        try { if (clipSyncWanted) startClipSync(); } catch (Throwable ignored) { }
        // 2026-11-14：用户点图标/切换回 App 时，小窗自动关掉、画面回到 App 内（不用手动再点一次小窗）
        if (inFloat) { try { exitCompatFloat(); } catch (Throwable ignored) { } }
        requestImmersive();
        reassertRefreshRate();
        if (targetRefresh > 60) startKeepAlive(); else stopKeepAlive();
        pollPageFps();
        requestAudioFocus();   // v0.9：长期持有媒体焦点，声音不被别的 App 混掉
        try { if (web != null && !inPip) web.evaluateJavascript("(window.paMini&&window.paMini(false))", null); } catch (Throwable ignored) { }   // v1.8：回到前台恢复正常界面
        // 2026-11-14（P4）：回前台 → 取消后台停流计时，并通知页面恢复（若之前停过）。
        try {
            bgStopHandler.removeCallbacks(bgStopRunnable);
            if (web != null) web.evaluateJavascript("(window.__paBgResume&&window.__paBgResume())", null);
        } catch (Throwable ignored) { }
        if (web != null) web.onResume();
        // 2026-11-23（交接文档 §二·七 第 2 项）：从原生播放器回来 → 把网页版接回流。
        // 进原生之前调过 __paSuspendForNative（页面断流，把主路主人让给原生），
        // 这里必须成对恢复，否则用户看到的是"回到网页版一片黑、要手动重连"。
        if (pendingPageResume) {
            pendingPageResume = false;
            resumePageFromNative();
        }
        maybeResumeNative();
    }

    /**
     * 2026-11-19（用户："回前台自动恢复"）：把用户拉回原生播放器。
     *
     * 背景：本 Activity 是 `singleTask` —— 用户在原生播放器里按 Home，再从桌面点图标回来时，
     * 系统会把压在它上面的 NativePlayerActivity **结束掉**，于是用户看到的是网页版，
     * 还得重新走一趟「设置→画质→原生播放器」。
     *
     * 做法：NativePlayerActivity 在 onPause 留一个标记（wants=用户不是主动退出的）；
     * 这里消费一次就清掉（**只恢复一次**，防止变成死循环）。
     */
    private void maybeResumeNative() {
        try {
            if (inPip || inFloat) return;   // 小窗/画中画是"故意不在前台"，别抢
            // 2026-11-19（用户定：默认网页版）：只有用户显式选了"原生播放器"才自动回原生；
            // 否则从原生返回网页版后，这里会把用户又拽回原生 —— 那正是"默认像原生"的观感来源。
            if (!prefs().getBoolean(KEY_USE_NATIVE, false)) return;
            android.content.SharedPreferences sp = getSharedPreferences("pa-native", MODE_PRIVATE);
            if (!sp.getBoolean("wants", false)) return;
            long at = sp.getLong("lastAt", 0);
            sp.edit().putBoolean("wants", false).apply();   // 先消费掉，避免任何形式的循环
            if (at <= 0 || System.currentTimeMillis() - at > 5 * 60 * 1000) return;
            String url = null;
            try { url = web == null ? null : web.getUrl(); } catch (Throwable ignored) { }
            if (url == null || url.length() == 0) return;
            startNativePlayer(url, null);
        } catch (Throwable ignored) { }
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        // 2026-11-21：开游戏鼠标时，系统会在窗口获得焦点后把指针图标重置 —— 这里重设一次
        if (hasFocus && rawMouseOn) { try { applyPointerIconEverywhere(); applyGestureExclusion(); } catch (Throwable ignored) { } }

        super.onWindowFocusChanged(hasFocus);
        // 焦点变化后部分 ROM 会把刷新率重置，这里补一次
        if (hasFocus) { requestImmersive(); reassertRefreshRate(); if (targetRefresh > 60) startKeepAlive(); else stopKeepAlive(); pollPageFps(); }
    }

    @Override
    protected void onPause() {
        stopKeepAlive();       // 退到后台就不再空转帧回调（省电）
        // 2026-11-27：退后台立刻停剪贴板监听与轮询（不动 clipSyncWanted，回前台自动恢复）
        try { stopClipSync(); } catch (Throwable ignored) { }
        // v1.9：小窗模式下 Activity 退到后台是**故意的**（画面在悬浮窗里继续），
        // 这时绝不能 web.onPause()，否则 WebView 的定时器/渲染会被暂停，小窗就冻住了。
        if (!inFloat && web != null) web.onPause();
        // 2026-11-14（P4 final）：这里**不再**起原生的 120 秒计时。
        // 原因（真机第三轮实测）：原生计时和服务端兜底会在同一毫秒到点 → 同一件事停两遍
        // （日志里 app-bg-120s 与 bg-server-120s 同时出现），页面被打两次直接重连风暴、
        // offer 并发 → already answered → 回落 H264 第二路。
        // 现在后台停流只由服务端做（客户端进后台报一次 bg:1 就够了，实测真机能发出去）。
        // 原生这边只保留"回前台取消计时 + 让页面恢复"。
        try { bgStopHandler.removeCallbacks(bgStopRunnable); } catch (Throwable ignored) { }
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
