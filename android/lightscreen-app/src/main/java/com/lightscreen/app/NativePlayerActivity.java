package com.lightscreen.app;

import android.app.Activity;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Path;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioTrack;
import android.media.MediaCodec;
import android.media.MediaFormat;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.Surface;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.GridLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URI;
import java.net.URL;
import java.nio.ByteBuffer;
import android.util.Base64;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.security.cert.X509Certificate;

import javax.net.ssl.HostnameVerifier;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSession;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

/**
 * 壳层原生播放器（灰度版 v1）：MediaCodec 硬解 → SurfaceView 零拷贝上屏。
 *
 * 为什么要有它：WebView 的 WebCodecs 路线在真机上呈现只有 75~85fps，而同一台设备
 * 用 MediaCodec → SurfaceView 实测能到 118fps（见 android/native-spike 的验证）。
 * 这个 Activity 就是把那条验证过的通路接进产品 App 的最小实现。
 *
 * 设计要点（都是为了"不炸、好退"）：
 *   · **自包含单文件**：WS 客户端、解码器、输入、HUD 都在这里，不动 MainActivity 一行；
 *   · 用 Intent extras 传参（base/key/client），不读全局状态，便于从 WebView 页或 adb 拉起；
 *   · 任何一步失败都只 finish() 回 WebView，不影响原有链路（灰度开关就是"别进这个 Activity"）；
 *   · 只做**视频 + 输入**，音频先不接（音频通道还要对齐 /ws-audio 与音画同步，单独一轮做）。
 *
 * 启动（真机调试）：
 *   adb shell am start -n com.lightscreen.app/.NativePlayerActivity \
 *       --es base "wss://<你的机器名>.<tailnet>.ts.net" --es key "<访问密钥>" --es client "native-test"
 */
public class NativePlayerActivity extends Activity implements SurfaceHolder.Callback {

    static final String TAG = "NativePlayer";

    // ---- Intent 参数 ----
    static final String EX_BASE = "base";      // wss://host（不带路径）或 ws://host:port
    static final String EX_KEY = "key";        // 访问密钥
    static final String EX_CLIENT = "client";  // 设备标识（可空，服务端会补一个）
    static final String EX_CODEC = "codec";    // hevc（默认）/ h264
    // 2026-11-19（按钮回归入口）：`--es action about|cmd|addr|pip|desktop|full|quality-crisp|quality-smooth|quality-auto`
    // 用 adb 直接触发某个按钮的处理逻辑，不用盲点坐标 —— 和项目里其它探针一个思路。
    // 生产里没人传这个参数，行为完全不变。
    static final String EX_ACTION = "action";

    private String base = "";
    private String key = "";
    private String client = "";
    private String wantCodec = "hevc";

    private VideoSurface surfaceView;
    // =========================================================================
    //   光标显示（2026-11-24 夜）—— **逐行照抄** `app/page.mjs` 的光标子系统
    //
    // 页面里只有两个"光标作者"，不许再加第三条路：
    //   ① `expCursorStart()`（真光标）：/ws-exp 推 {t:"cur",x,y,s,v,cw,ch,chx,chy,img}，
    //      按**归一化热点**（hxr = chx/cw）贴系统位图，缩放用 `image-rendering:auto`（双线性）；
    //   ② p13n 的 `#dot`（圆点）：**本地跟随**手指/鼠标，不依赖服务端；五种内置形状
    //      （dot/ring/cross/arrow/square，页面 CURSOR_SHAPES，大小 6~24、可调色）+ 自定义图片
    //      （页面 localStorage['pa.cursorImg'] → 原生存私有目录里的一张 PNG）。
    // 用户可切（页面：设置 → 个性化 → 光标显示）：real=真光标 / dot=圆点（含自定义图片）。
    //
    // 两条最容易抄漏的规则：
    //   · **尺寸**（页面 `drawnSize()`）：clamp(位图宽 × cssScale × 1.2, 10, 46) **CSS px**。
    //     不是"位图宽 × 缩放倍数"—— 线性放大是页面 2026-11-07 就否决的做法（放大 4 倍变半个屏）。
    //   · **本地落位**（页面 `__paCurLocal` + onmessage 的 `_age > 1500`）：我们自己发出去的
    //     那组坐标必须**立刻画上**；之后 1500ms 内的服务端回传一律忽略。少了这条就是
    //     "本地动一次 + 回传再动一次"= 重影/抖（交接文档怀疑的正是这个）。
    //   · 预测开关 `paPredOn`（页面默认**关**）：只管捕获模式（相对位移 mm）的本地外推，
    //     以及"按误差校正"（>400px 吸附 / 停手 250ms 收敛 35%）。默认关 = 以服务端回传为准。
    // =========================================================================
    private CursorOverlay cursorView;
    // 2026-11-22：/ws-exp（与网页版同一图源）。2026-11-24：旧 /cursor 轮询那条已删（死代码，且是第二条路）。
    private WsClient expWs;
    private final java.util.Map<String, Bitmap> cursorImgs = new java.util.HashMap<String, Bitmap>();
    private volatile String curMode = "real";        // real（系统真光标）/ dot（圆点）
    private volatile String dotShape = "dot";        // dot|ring|cross|arrow|square|custom（页面 CURSOR_SHAPE_KEYS）
    private volatile int dotSize = 10;               // 页面 DOT_DEFAULT.size（6..24）
    private volatile int dotColor = 0xFFFFD166;      // 页面 DOT_DEFAULT.color #ffd166
    private volatile boolean predOn = false;         // 页面 paPredOn（默认关）
    private volatile Bitmap dotCustomImg = null;     // 自定义图片 = 页面 localStorage['pa.cursorImg']
    private volatile int curMsgN = 0;
    private volatile int expFails = 0;          // /ws-exp 连续失败次数（重连间隔用，页面同款）
    // ---- 服务端回传（/ws-exp 的 {t:"cur"}，坐标是**采集坐标**）----
    private volatile float cursorCx = -1, cursorCy = -1;
    private volatile long cursorAt = 0;
    private volatile String cursorShape = "arrow";
    private volatile int curCw = 0, curCh = 0;       // 位图尺寸（服务端 cw/ch，用来归一化热点）
    private volatile float curChx = 0, curChy = 0;   // 热点（位图像素，服务端 chx/chy）
    private volatile boolean curSrvVisible = false;  // 页面 v 的**迟滞**结果（连续 8 次 v=0 才隐藏）
    private volatile int curHideN = 0;
    private volatile long curDtEma = 0, curLastMsgAt = 0;   // 回传间隔的指数平均（决定直接落位/补间）
    // ---- 本地落位（页面 window.__paCurLocal）----
    private volatile float locX = 0, locY = 0;       // 采集坐标
    private volatile long locAt = 0;
    private volatile boolean locValid = false;
    // ---- 绘制状态（页面 st.x / st.y / st.pw / st.ph / st.hxr / st.hyr / st.snap）----
    private volatile float drawX = 0, drawY = 0;
    private volatile boolean drawInited = false, curSnap = true;
    private volatile float curSizeW = 0, curSizeH = 0, curHxr = 0, curHyr = 0;
    // ---- dot 模式的本地点（叠加层画布坐标）----
    private volatile float dotX = 0, dotY = 0;
    private volatile long dotAt = 0;
    // 2026-11-22（稳定性）：缓存 Surface 屏幕偏移（不再每帧 IPC）
    private volatile int surfOffX = 0, surfOffY = 0;
    // 2026-11-23（光标对位真凶）：光标叠加层**自己也在屏幕上有偏移** —— 横屏时窗口被挖孔裁掉左边
    // 116px（uiautomator 实测：root=[116,0][2354,1080]、SurfaceView=[371,0][2099,1080]）。
    // 原来把"SurfaceView 的屏幕坐标"直接当画布坐标用 → 整个箭头恒定右偏 116px（约屏宽 5%），
    // 看起来就是"点得准但光标偏右"。现在画之前先减掉叠加层自己的屏幕原点。
    private volatile int ovOffX = 0, ovOffY = 0;
    // 2026-11-23（P0：解不动 → codec 级重建 → 降档，替换掉"无上屏就 recreate"的临时看门狗）：
    //   freezeTicks     = 连续满足"帧还在到达、但解码帧率掉到个位数"的秒数
    //   lastFreezeFixAt = 上次 codec 重建的时刻（20 秒内重建过还解不动 → 判定"这一档对本机太大"）
    //   noFrameTicks    = 连续多少秒**一帧都没收到**（WS 半死：TCP 还连着、服务端不再发）
    private volatile int freezeTicks = 0;
    private volatile long lastFreezeFixAt = 0;
    private volatile int noFrameTicks = 0;
    private volatile long lastVideoReconnectAt = 0;
    private LinearLayout bar;
    private TextView hud;
    private TextView handle;   // 2026-11-18：边缘把手（点它才弹出工具排，平时几乎不挡画面）
    private volatile Decoder decoder;
    private WsClient videoWs;
    // 2026-11-23：视频连接"代次"。旧代次的 onClose **不许**自动重连（僵尸连接会让服务端看到 2 个观众）。
    private volatile long videoConnId = 0;
    // 2026-11-23：请求帧率的**硬上限**（不是目标值）。
    // 真正的选档判据是**设备自检得到的解码像素率预算** pixBudget()（起步 300M，靠积压证据自己降、
    // 30 分钟无失败自己抬）—— 2354x1470 会自己落到 90，1920x1200 才会给 120。
    // 所以这里放开成 120（面板 60Hz 的手机仍然只会要 60；测试口 --es maxfps 可覆盖）。
    private volatile int maxFpsCap = 120;
    private InputClient inputWs;
    private volatile AudioPlayer audio;

    private volatile int streamW = 0, streamH = 0, streamFps = 0;
    // 2026-11-23：最近一次请求成功的面板刷新档（避免每秒重复 setAttributes）
    private volatile int lastAppliedRefresh = 0;
    // 2026-11-19：最近一次请求成功的码率（健康时写进 goodK，自动档据此收敛）
    private volatile int lastReqKbps = 0;
    // 2026-11-18（触屏不准 · 实测 0.75 倍）：输入注入用的是**远程桌面（采集分辨率）**坐标系，
    // 不是推流分辨率。实测这台电脑 采集=2560x1600、流=1920x1200，按流宽算就只到 75%。
    // serverCapW = 启动时从 /h264-quality 拿到的 maxCapture；capH 按流的宽高比反算。
    private volatile int serverCapW = 0;
    private volatile int capW = 0, capH = 0;
    private volatile long lastStatsAt = 0;
    // 2026-11-19（"偶发卡一下"定位）：帧**到达**间隔。与 Decoder 里的"呈现间隔"对比，
    // 就能判断卡顿在上游（网络/服务端）还是在我们自己（解码/上屏）。
    private volatile long lastArriveNs = 0;
    private volatile long arrGapMaxNs = 0;
    private volatile int arrJank = 0;
    // 2026-11-19：给服务端 ABR 的"到达空档"上报，5 秒一个窗口（与 ABR tick 对齐）。
    // 必须**抗噪**：实测 2368×1480@90 即使在 22M 也会有偶发 90~104ms 的单次空档（链路抖动/服务端丢帧等），
    // 只看"5 秒内最大值"会把码率一路扣到 16M（真跑过，画质白降）。
    // 所以上报两个数：最近 5 秒的**最大**空档 + 其中 **≥120ms 的秒数**，由服务端判"是不是持续卡"。
    private volatile long hGapMaxNs = 0;
    private volatile int hJank = 0;
    private final int[] hSecGapMs = new int[5];   // 最近 5 个 1 秒窗口各自的最大到达空档
    private int hSecIdx = 0;
    // 2026-11-19：本路从"开始拉流"到现在的秒数，跟着上报走。
    // 必须报：编码器重启/等关键帧会造出 1 秒以上的空档（实测 1286ms），服务端如果当真，
    // 会把它当成"持续卡"把码率砸到 8M 并锁 3 分钟 —— 用户看到的就是"一进就糊"。
    private volatile long streamStartNs = 0;
    // 2026-11-19（设备多样）：这条会话选定的线路（0=还没问过服务端 / 1=主路 / 2=第二路）。
    // 只问一次；「重新连接」会清零重新问（别的设备来去会改变主路宽度和分流结果）。
    private volatile int chosenStream = 0;
    private volatile String chosenCodec = null;
    private volatile boolean pickInFlight = false;
    // 2026-11-19（自愈）：这条会话里已经判定"主路解不动"→ 请求服务端给我低一档/第二路
    private volatile boolean needLowPath = false;
    private volatile long lastNeedLowFixAt = 0;

    // 2026-11-19（触摸语义补全，对齐网页版）：单击/拖动/双击/长按右键/双指滚轮。
    // 原生端原来只有"按下=左键 down、抬起=左键 up"——右键永远用不了、轻微手抖就变成拖拽、
    // 双指滚动完全没有。这三件事在远控里都是"用不了"级别的缺陷。
    private static final int TM_NONE = 0, TM_PENDING = 1, TM_DRAG = 2, TM_RIGHT = 3, TM_SCROLL = 4, TM_ZOOM = 5, TM_PAN = 6, TM_ZOOM_SYS = 7;

    // 2026-11-25（缩放手势 · 按网页版口径重做）
    //
    // 页面（`app/page.mjs:817/865/886/897`）那套的完整口径：
    //   · 两种模式：`view`（放大手机画面，本机操作）/ `system`（三指＝给电脑发 Ctrl+滚轮）
    //   · 画面缩放：scale 夹在 **1~5**，以**手心**为锚点（起始下压点对应的内容点钉在当前位置），
    //     tx/ty 夹到"内容框始终盖住视口"（不能拖出黑边）
    //   · **＋/－/⟳ 浮条与手势共用同一套数学**（`zoomViewAt` → `viewApplyGesture`），
    //     页面注释原话："保证两个控制源永远一致"
    //   · 2026-11-21 用户定的死规矩：**双指只许滚轮**；**缩放别依赖三指**（系统手势会吃事件），
    //     唯一可靠通道是右侧 ＋/－/⟳ 浮条 —— 所以浮条是必须的，不是装饰
    private static final float MAX_ZOOM = 5f;      // 页面 `viewApplyGesture` 里 Math.min(5, …)
    private volatile float viewScale = 1f, viewTx = 0, viewTy = 0;
    private float zoomStartSpan = 0, zoomStartScale = 1f, zoomStartTx = 0, zoomStartTy = 0;
    private float zoomStartCx = 0, zoomStartCy = 0, panStartTx = 0, panStartTy = 0;
    /** true=画面缩放（默认，手机口径）/ false=系统缩放（三指＝Ctrl+滚轮） */
    private volatile boolean zoomViewMode = true;
    /** 2026-11-25：手选档位是否写进电脑配置（页面「固定这个选择」同义；默认关，防误改别人档位） */
    private volatile boolean pinQuality = false;
    private android.widget.LinearLayout zoomCtl = null;
    // 系统缩放（三指 → Ctrl+滚轮）的累计器
    private double sysAcc = 0;
    private float sysLastSpan = 0;
    private boolean sysCtrlDown = false;

    private void applyZoom() {
        try {
            if (surfaceView == null) return;
            surfaceView.setPivotX(surfaceView.getWidth() / 2f);
            surfaceView.setPivotY(surfaceView.getHeight() / 2f);
            surfaceView.setScaleX(viewScale);
            surfaceView.setScaleY(viewScale);
            surfaceView.setTranslationX(viewTx);
            surfaceView.setTranslationY(viewTy);
        } catch (Throwable ignored) { }
    }

    /** 平移夹取：画面必须一直盖住视口（页面 `Math.min(0, Math.max(w*(1-k), tx))` 的中心轴等价式）。 */
    private void clampViewPan() {
        try {
            if (surfaceView == null) return;
            float mx = surfaceView.getWidth() * (viewScale - 1f) / 2f;
            float my = surfaceView.getHeight() * (viewScale - 1f) / 2f;
            viewTx = Math.max(-mx, Math.min(mx, viewTx));
            viewTy = Math.max(-my, Math.min(my, viewTy));
        } catch (Throwable ignored) { }
    }

    /**
     * 以视口点 (cx,cy) 为**不动点**缩放画面 —— 页面 `zoomViewAt()` 的同款：
     * 手势和 ＋/－ 按钮都走这里，保证"两个控制源一致"（页面注释原话）。
     */
    private void zoomViewAt(float cx, float cy, float factor) {
        try {
            if (surfaceView == null) return;
            float s0 = viewScale;
            float s1 = Math.max(1f, Math.min(MAX_ZOOM, s0 * factor));
            if (s1 <= 1.0001f) { resetZoom(); return; }          // 缩到底 = 复位（与页面一致）
            if (Math.abs(s1 - s0) < 0.0005f) return;
            float px = surfaceView.getWidth() / 2f, py = surfaceView.getHeight() / 2f;
            // (cx,cy) 下面那个内容点，缩放前后必须还落在 (cx,cy)
            float kx = (cx - px - viewTx) / s0 + px;
            float ky = (cy - py - viewTy) / s0 + py;
            viewScale = s1;
            viewTx = cx - px - (kx - px) * s1;
            viewTy = cy - py - (ky - py) * s1;
            clampViewPan();
            applyZoom();
            updateZoomCtl();
        } catch (Throwable ignored) { }
    }

    private void resetZoom() {
        viewScale = 1f; viewTx = 0; viewTy = 0;
        applyZoom();
        updateZoomCtl();
    }

    private void setZoomMode(boolean view, boolean persist) {
        zoomViewMode = view;
        if (!view) resetZoom();          // 切到系统缩放时复位画面（页面 `setZoomMode` 同款）
        if (persist) {
            try { nativePrefs().edit().putBoolean("zoomView", view).apply(); } catch (Throwable ignored) { }
        }
        updateZoomCtl();
        setHud(view ? "原生播放器 · 画面缩放（只放大手机画面；右侧 ＋/－/⟳）"
                    : "原生播放器 · 系统缩放（三指＝Ctrl+滚轮给电脑，手机画面不动）");
    }

    /** 右侧 ＋/－/⟳ 浮条（页面 `#zoomCtl`）：28dp 按钮、半透明、仅在「画面缩放」模式显示。 */
    private void buildZoomCtl(android.widget.FrameLayout root) {
        try {
            LinearLayout box = new LinearLayout(this);
            box.setOrientation(LinearLayout.VERTICAL);
            box.setBackground(pill(0x3812141A, C_STROKE, 16));      // rgba(20,22,26,.22) 的半透明观感
            box.setPadding(dp(3), dp(3), dp(3), dp(3));
            box.setAlpha(0.62f);
            String[] items = { "＋", "－", "⟳" };
            for (int i = 0; i < items.length; i++) {
                final int idx = i;
                Button b = new Button(this);
                b.setText(items[i]);
                b.setAllCaps(false);
                b.setTextSize(15f);
                b.setTextColor(C_TX);
                b.setBackground(pill(0x00000000, 0, 14));           // 透明底（浮条本身给底色）
                try { b.setStateListAnimator(null); } catch (Throwable ignored) { }
                b.setMinWidth(0); b.setMinimumWidth(0);
                b.setMinHeight(0); b.setMinimumHeight(0);
                b.setPadding(0, 0, 0, 0);
                LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(dp(30), dp(30));
                lp.setMargins(0, dp(2), 0, dp(2));
                b.setLayoutParams(lp);
                b.setOnClickListener(new View.OnClickListener() {
                    @Override public void onClick(View v) {
                        try {
                            if (surfaceView == null) return;
                            float cx = surfaceView.getWidth() / 2f, cy = surfaceView.getHeight() / 2f;
                            if (idx == 0) zoomViewAt(cx, cy, 1.25f);
                            else if (idx == 1) zoomViewAt(cx, cy, 0.8f);
                            else resetZoom();
                            box.setAlpha(0.95f);
                        } catch (Throwable ignored) { }
                    }
                });
                box.addView(b);
            }
            FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(
                    FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT);
            lp.gravity = Gravity.END | Gravity.CENTER_VERTICAL;
            lp.rightMargin = dp(34);
            root.addView(box, lp);
            zoomCtl = box;
            updateZoomCtl();
        } catch (Throwable e) { Log.w(TAG, "buildZoomCtl: " + e); }
    }

    private void updateZoomCtl() {
        try {
            if (zoomCtl == null) return;
            zoomCtl.setVisibility(zoomViewMode ? View.VISIBLE : View.GONE);
        } catch (Throwable ignored) { }
    }

    /** 系统缩放结束：必须把 Ctrl 补起来，否则电脑上一直卡着 Ctrl（全选/快捷键全乱）。 */
    private void sysReleaseCtrl() {
        if (!sysCtrlDown) return;
        sysCtrlDown = false;
        sendEvJson("{\"t\":\"key\",\"vk\":17,\"down\":0}");
        Log.i(TAG, "系统缩放结束 → Ctrl up");
    }

    /** 视图坐标 → 画面内容坐标（把 scale + translation 逆回去）。放大态下所有落点都必须走这里。 */
    private float contentX(float x) {
        if (surfaceView == null || viewScale <= 0.01f) return x;
        float pivot = surfaceView.getWidth() / 2f;
        return (x - pivot - viewTx) / viewScale + pivot;
    }

    private float contentY(float y) {
        if (surfaceView == null || viewScale <= 0.01f) return y;
        float pivot = surfaceView.getHeight() / 2f;
        return (y - pivot - viewTy) / viewScale + pivot;
    }

    /** 所有手指两两距离取最大 —— 3 指及以上都用全部手指算"张开程度"。 */
    private static float spanOfThree(MotionEvent e) {
        try {
            int n = e.getPointerCount();
            if (n < 2) return 1f;
            float max = 1f;
            for (int i = 0; i < n; i++) {
                for (int j = i + 1; j < n; j++) {
                    float d = (float) Math.hypot(e.getX(i) - e.getX(j), e.getY(i) - e.getY(j));
                    if (d > max) max = d;
                }
            }
            return max;
        } catch (Throwable t) { return 1f; }
    }

    // 2026-11-19（用户指正）：**焦点要跟随"所有手指"的中心**，不是前三根。
    // 用户原话："三指及三指以上，而且（焦点）要跟随多指的中心移动"。
    private static float centroidX(MotionEvent e, int unused) {
        int n = Math.max(1, e.getPointerCount());
        float s = 0; for (int i = 0; i < n; i++) s += e.getX(i);
        return s / n;
    }

    private static float centroidY(MotionEvent e, int unused) {
        int n = Math.max(1, e.getPointerCount());
        float s = 0; for (int i = 0; i < n; i++) s += e.getY(i);
        return s / n;
    }
    private int touchMode = TM_NONE;
    private float touchDownX = 0, touchDownY = 0, scrollLastY = 0, scrollAccum = 0;
    private long lastTapAt = 0;
    private Runnable longPressRun = null;
    private volatile boolean swallowGesture = false;   // （2026-11-19 已废弃：操作条开着时也照样把点击下发）
    private final Handler ui = new Handler(Looper.getMainLooper());

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        Log.e(TAG, "ENTRY onCreate");
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        try {
            base = str(getIntent().getStringExtra(EX_BASE));
            key = str(getIntent().getStringExtra(EX_KEY));
            client = str(getIntent().getStringExtra(EX_CLIENT));
            String c = str(getIntent().getStringExtra(EX_CODEC));
            if (c.length() > 0) wantCodec = c.toLowerCase();
            // 2026-11-23：测试口 —— 请求帧率上限（默认 120，只是硬上限；真正的判据是设备解码预算）
            try {
                String mf = str(getIntent().getStringExtra("maxfps"));
                if (mf.length() > 0) { int v = Integer.parseInt(mf.trim()); if (v >= 30 && v <= 240) maxFpsCap = v; }
            } catch (Throwable ignored) { }
            // 2026-11-23（设备自检）测试口：
            //   --es decPix <n>    强制这台设备的解码像素率预算（排查用，不写盘）
            //   --es noBudget 1    完全不按预算夹（复现"硬顶面板帧率"的老行为）
            //   --es noPerfHints 1 不下发 operating-rate/priority/low-latency（做 A/B）
            try {
                String dp = str(getIntent().getStringExtra("decPix"));
                if (dp.length() > 0) { long v = Long.parseLong(dp.trim()); if (v > 0) forcePixBudget = v; }
                if ("1".equals(str(getIntent().getStringExtra("noBudget")))) forcePixBudget = DEC_PIXEL_BUDGET_MAX;
                if ("1".equals(str(getIntent().getStringExtra("noPerfHints")))) noPerfHints = true;
            } catch (Throwable ignored) { }
        } catch (Throwable ignored) { }
        if (base.length() == 0) {
            Log.e(TAG, "缺少 base 参数，直接退出");
            finish();
            return;
        }
        if (client.length() == 0) client = "native-" + Long.toHexString(System.currentTimeMillis() & 0xffffff);

        // 2026-11-19（按钮回归入口）：等流起来以后再触发，避免和连线抢资源
        try {
            final String act = str(getIntent().getStringExtra(EX_ACTION));
            if (act.length() > 0) {
                ui.postDelayed(new Runnable() {
                    @Override public void run() { runTestAction(act); }
                }, 2500);
            }
        } catch (Throwable ignored) { }

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);
        surfaceView = new VideoSurface(this);
        // 2026-11-24（外接鼠标）：捕获模式的事件从 SurfaceView 转回来（Activity 没有这个回调）
        try {
            surfaceView.setPointerSink(new VideoSurface.PointerSink() {
                @Override public boolean onCapturedPointer(MotionEvent ev) { return handleCapturedPointer(ev); }
            });
        } catch (Throwable ignored) { }
        surfaceView.getHolder().addCallback(this);
        // 2026-11-18（2% 拉伸）：原先是 MATCH_PARENT，于是 1920x1200 的视频被拉到 2560x1570
        // （1.63 vs 1.60）。现在这个 SurfaceView 自己 onMeasure 成"视频宽高比 + 居中"，
        // 多出来的地方是黑边，同时触摸坐标也就不用再考虑黑边偏移了。
        FrameLayout.LayoutParams sp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT);
        sp.gravity = Gravity.CENTER;
        root.addView(surfaceView, sp);
        // 2026-11-22（P0·真光标）：光标层放在视频之上、HUD/按钮之下。
        cursorView = new CursorOverlay(this);
        cursorView.setClickable(false);
        cursorView.setFocusable(false);
        root.addView(cursorView, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        // 2026-11-24（光标显示 · 页面 `html.pa-hidecursor` / `cursor:none` 的等价物）：
        // Android 自己会画一个系统指针图标，和我们叠层画的远端光标是**两个东西**——
        // 鼠标一动，系统箭头立刻到、我们画的还在路上 → 屏幕上两个箭头，就是"显示很奇怪"。
        // 把视频区的指针图标换成 TYPE_NULL（不可见）；工具排/抽屉不设，鼠标移到按钮上仍有系统箭头
        // （页面也是"画面里藏，出了画面交还"）。
        hideSystemPointer();
        loadCursorPrefs();   // 光标样式（页面 p13n 那套）+ 预测开关，都记住
        // 2026-11-25：按宽推送开关（默认开 = 照页面 `_dispCapW()` 只送"画面能占到的宽"）
        try { fitWidth = nativePrefs().getBoolean("fitWidth", true); } catch (Throwable ignored) { }
        // 2026-11-25：控制总闸（页面「控制」按钮 = 只读）记忆
        try { controlOn = nativePrefs().getBoolean("ctl", true); } catch (Throwable ignored) { }
        // 2026-11-25：缩放模式（页面 zoomMode：手机默认 view=画面缩放）
        try { zoomViewMode = nativePrefs().getBoolean("zoomView", true); } catch (Throwable ignored) { }
        try { pinQuality = nativePrefs().getBoolean("pinQuality", false); } catch (Throwable ignored) { }
        // 2026-11-25：游戏右键语义（页面 paGameRightMode：默认 hold=按住）
        try { gameRightToggle = "toggle".equals(nativePrefs().getString("gameRight", "hold")); } catch (Throwable ignored) { }
        // 2026-11-25：设置面板初始页签（自检用）
        try { initTab = str(getIntent().getStringExtra("tab")); } catch (Throwable ignored) { }

        hud = new TextView(this);
        // 2026-11-24（P1·UI token）：颜色/圆角照页面 CSS（--s1/--tx/--stroke + 10px 圆角）
        hud.setTextColor(C_TX);
        hud.setTextSize(12f);
        hud.setPadding(dp(10), dp(6), dp(10), dp(6));
        hud.setBackground(pill(0xCC12141A, C_STROKE, 10));
        hud.setText("原生播放器 · 正在连接…");
        FrameLayout.LayoutParams hp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT);
        hp.gravity = Gravity.TOP | Gravity.START;
        root.addView(hud, hp);

        // 2026-11-18（用户："就不能像网页版那样基本没有东西挡画面？只搞一个透明度较高的折叠窗式的，
        // 放在左边或右边可以自己调，然后会掉出一小排按钮…"）：
        // 工具排不再常驻。平时只有一个半透明把手贴在右边缘，点它才弹出；点画面任意位置收起。
        handle = new TextView(this);
        handle.setText("〈");
        handle.setTextColor(C_TX2);
        handle.setTextSize(15f);
        handle.setGravity(Gravity.CENTER);
        handle.setPadding(0, dp(26), 0, dp(26));
        // 2026-11-24（P1·UI token）：把手 = 半透明 s1 + accent-line 描边（页面 #paHandle 的观感）
        handle.setBackground(pill(0xCC12141A, C_ACCENT_LINE, 12));
        FrameLayout.LayoutParams hlp = new FrameLayout.LayoutParams(dp(24), FrameLayout.LayoutParams.WRAP_CONTENT);
        hlp.gravity = Gravity.END | Gravity.CENTER_VERTICAL;
        root.addView(handle, hlp);
        handle.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                if (bar != null && bar.getVisibility() == View.VISIBLE) hideBarNow();
                else showBar();
            }
        });

        bar = buildBar();
        FrameLayout.LayoutParams bp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT);
        bp.gravity = Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL;
        bp.bottomMargin = Math.round(18 * getResources().getDisplayMetrics().density);
        root.addView(bar, bp);
        bar.setVisibility(View.GONE);
        hud.setVisibility(View.GONE);

        buildZoomCtl(root);   // 2026-11-25：右侧 ＋/－/⟳ 浮条（与手势共用同一套缩放数学）
        setContentView(root);
        // 2026-11-19：每次窗口尺寸变化都重算（PiP/小窗/分屏/旋转都走这里）
        try {
            root.addOnLayoutChangeListener(new View.OnLayoutChangeListener() {
                @Override public void onLayoutChange(View v, int l2, int t2, int r2, int b2, int ol, int ot, int or, int ob) {
                    updateUiScale();
                }
            });
        } catch (Throwable ignored) { }
        buildSheet(root);   // 2026-11-18：更多抽屉（网页版 #paSheet 的移植）
        applyImmersive();
        Log.e(TAG, "ENTRY before startAux");
        startAux();   // 输入 + 音频：只建一次（与视频的 Surface 无关）
        Log.e(TAG, "ENTRY after startAux");
        Log.e(TAG, "ENTRY before startCursorStream");
        startCursorStream();   // 2026-11-22（P0）：真光标走 /ws-exp（与网页版同一图源）
        Log.e(TAG, "ENTRY after startCursorStream");
        fetchCaptureSpace();   // 后台问一次"采集分辨率"，异步回来，不阻塞首帧

        // 触摸 → 服务端输入通道
        // 2026-11-18（用户："点一下窗口外的屏幕就可以了"）：工具排展开时，点画面 = 收起它。
        // 2026-11-19（重要修正）：**收起归收起，这一下照样要下发给电脑**。
        // 原来把整次手势吞掉（swallowGesture），于是只要操作条开着，用户每点一次电脑都得先"空点"一次
        // 把它关掉 —— 实测就是用户说的"能点开但要点半天"。
        surfaceView.setOnTouchListener(new View.OnTouchListener() {
            @Override public boolean onTouch(View v, MotionEvent e) {
                if (e.getActionMasked() == MotionEvent.ACTION_DOWN
                        && bar != null && bar.getVisibility() == View.VISIBLE) {
                    hideBarNow();
                }
                handleTouch(e);
                return true;
            }
        });
    }

    /** 全屏沉浸：状态栏/导航栏都收起来（视频播放器的常规做法，避免上边被顶掉一截）。 */
    private void applyImmersive() {
        try {
            getWindow().getDecorView().setSystemUiVisibility(
                    View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                            | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                            | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                            | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                            | View.SYSTEM_UI_FLAG_FULLSCREEN
                            | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY);
        } catch (Throwable ignored) { }
    }

    // ---------------- 操作条（对齐网页版：键盘/声音/控制/缩放/更多） ----------------
    //
    // 2026-11-18（用户："补 UI 的话确实可以直接移植"）：原先只有 返回/设置/重连 三个，
    // 和网页版完全不是一套。这里改成网页版同款的 5 个入口，功能逐个接：
    //   键盘 → 弹输入框发文字；声音 → 开/关 PCM；控制 → 触控/鼠标；缩放 → 三指方式；更多 → 抽屉。

    private LinearLayout buildBar() {
        LinearLayout l = new LinearLayout(this);
        barRef = l;   // 缩放时统一调整
        l.setOrientation(LinearLayout.HORIZONTAL);
        l.setGravity(Gravity.CENTER);
        l.setBackground(pill(0xE612141A, C_STROKE, 14));   // 2026-11-24（P1·UI token）：底部工具排＝圆角卡片
        l.setElevation(dp(6));
        l.setPadding(dp(8), dp(5), dp(8), dp(5));
        l.addView(makeBarButton("键盘", new View.OnClickListener() {
            @Override public void onClick(View v) { openKeyboard(); }
        }));
        l.addView(makeBarButton("声音", new View.OnClickListener() {
            @Override public void onClick(View v) { toggleAudio(); }
        }));
        l.addView(makeBarButton("控制", new View.OnClickListener() {
            @Override public void onClick(View v) { toggleControlOn(); }
        }));
        l.addView(makeBarButton("缩放", new View.OnClickListener() {
            @Override public void onClick(View v) { toggleZoomMode(); }
        }));
        l.addView(makeBarButton("更多", new View.OnClickListener() {
            @Override public void onClick(View v) { openSheet(); }
        }));
        return l;
    }

    /** 键盘：弹一个输入框，回车把文字发到电脑（复用已有的 input WS）。 */
    private void openKeyboard() {
        try {
            final android.widget.EditText et = new android.widget.EditText(this);
            et.setHint("在这里打字，发给电脑…");
            et.setTextSize(16f);
            et.setSingleLine(false);
            et.setMinLines(2);
            et.setPadding(dp(14), dp(12), dp(14), dp(12));
            final android.app.AlertDialog dlg = new android.app.AlertDialog.Builder(this)
                    .setTitle("发送文字到电脑")
                    .setView(et)
                    .setPositiveButton("发送", new android.content.DialogInterface.OnClickListener() {
                        @Override public void onClick(android.content.DialogInterface d, int w) {
                            String s = et.getText() == null ? "" : et.getText().toString();
                            if (s.length() > 0) sendTextToPc(s);
                        }
                    })
                    .setNegativeButton("取消", null)
                    .create();
            dlg.show();
            et.requestFocus();
            try { dlg.getWindow().setSoftInputMode(android.view.WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_VISIBLE); } catch (Throwable ignored) { }
        } catch (Throwable e) {
            Log.w(TAG, "openKeyboard: " + e);
        }
    }

    /** 一段文字 → input 通道。格式必须和网页版 postEvents 完全一致：
     *  外层 {"t":"in","ev":[...]}，内层 {"t":"text","s":"..."}。发裸文字服务端不认。
     *  2026-11-25：**单个 ASCII 字母/数字/控制符改走真实按键**（游戏只认按键事件），见 vkFromChar。 */
    private void sendTextToPc(String s) {
        if (s == null || s.length() == 0) return;
        if (!controlOn) { setHud("原生播放器 · 控制已关（只读），文字没有发出去"); return; }
        InputClient ic = inputWs;
        if (ic == null) { setHud("原生播放器 · 输入通道未就绪"); return; }
        try {
            int vk = vkFromChar(s);
            if (vk != 0) {
                sendKey(vk, true);
                sendKey(vk, false);
                setHud("原生播放器 · 已发送按键 vk=" + vk);
                return;
            }
            String json = "{\"t\":\"in\",\"ev\":[{\"t\":\"text\",\"s\":\"" + jsonEsc(s) + "\"}]}";
            ic.sendInput(json);
            setHud("原生播放器 · 已发送 " + s.length() + " 字");
        } catch (Throwable e) {
            Log.w(TAG, "sendTextToPc: " + e);
        }
    }

    /** 最小的 JSON 字符串转义（够发文字用；控制字符走 \\u 形式）。 */
    private static String jsonEsc(String s) {
        StringBuilder b = new StringBuilder(s.length() + 16);
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"': b.append("\\\""); break;
                case '\\': b.append("\\\\"); break;
                case '\n': b.append("\\n"); break;
                case '\r': b.append("\\r"); break;
                case '\t': b.append("\\t"); break;
                default:
                    if (c < 0x20) b.append(String.format("\\u%04x", (int) c));
                    else b.append(c);
            }
        }
        return b.toString();
    }

    /** 声音：开/关 PCM 播放（省流量 / 避免外放尴尬）。 */
    private void toggleAudio() {
        try {
            if (audio == null) { setHud("原生播放器 · 声音通道未就绪"); return; }
            audioToggle = !audioToggle;
            audio.setMuted(!audioToggle);
            setHud("原生播放器 · 声音" + (audioToggle ? "开" : "关"));
        } catch (Throwable e) {
            Log.w(TAG, "toggleAudio: " + e);
        }
    }

    /** 控制：触控直点 ↔ 鼠标模式（鼠标模式下拖动 = 拖拽窗口）。 */
    private void toggleControl() {
        controlMouse = !controlMouse;
        setHud("原生播放器 · " + (controlMouse ? "鼠标模式（拖动=拖拽）" : "触控模式（点哪指哪）"));
    }

    /** 缩放：已经放大过 → 先复位 1:1；否则切「画面缩放 / 系统缩放」（与页面「缩放」菜单同义）。 */
    private void toggleZoomMode() {
        if (viewScale > 1.01f || Math.abs(viewTx) > 1 || Math.abs(viewTy) > 1) {
            resetZoom();
            setHud("原生播放器 · 缩放已复位（1:1）");
            closeSheet();
            return;
        }
        setZoomMode(!zoomViewMode, true);
    }

    private volatile boolean audioToggle = true;
    private volatile boolean controlMouse = false;

    /**
     * 2026-11-25（**控制总闸** · 页面的「控制」按钮 = 只读模式）：
     * 页面里 `state.control=false` 时触摸/鼠标/键盘**一律不注入**，只剩画面可看（"只读"）。
     * 原生原来的「控制」按钮其实是"鼠标模式"，语义跟页面不是一回事 —— 现在按页面对齐：
     *   · 这里 = 总闸（false → sendEvJson / sendTextToPc / dispatchKeyEvent 全部不发）
     *   · 「鼠标模式」（拖动=拖拽窗口）挪进「更多」抽屉
     * 注意：画面缩放/平移是**本机操作**，不受这个开关限制（AGENTS R6 的口径）。
     */
    private volatile boolean controlOn = true;

    private void setControlOn(boolean on, boolean persist) {
        controlOn = on;
        if (persist) {
            try { nativePrefs().edit().putBoolean("ctl", on).apply(); } catch (Throwable ignored) { }
        }
        setHud(on ? "原生播放器 · 控制已开（触摸/鼠标/键盘都会发到电脑）"
                : "原生播放器 · 控制已关（只读：画面照看，触摸/鼠标/键盘都不发到电脑）");
        Log.i(TAG, "controlOn=" + on);
        // 关的时候把按着的东西全收干净，别让电脑那头卡着按键
        if (!on) { try { releaseAllKeys("控制关闭"); } catch (Throwable ignored) { } }
    }

    private void toggleControlOn() { setControlOn(!controlOn, true); }

    private int dp(int v) { return Math.round(v * getResources().getDisplayMetrics().density); }

    // ---- 2026-11-19（用户：按画面自行调整按钮比例，特别是小窗模式）----
    // 参考 800dp（平板横屏最短边≈800dp → 1.0，保持"看着正好"的比例）；
    // 小窗/PiP/分屏时最短边变小 → 系数变小，按钮跟着缩，不会在小窗里挤成一坨。
    private float uiScale = 1f;
    private LinearLayout barRef = null;
    private final java.util.List<Button> sheetBtnList = new java.util.ArrayList<>();
    private int lastUiW = 0, lastUiH = 0;

    private int dpu(int v) { return Math.round(v * getResources().getDisplayMetrics().density * uiScale); }

    private void updateUiScale() {
        try {
            View root = findViewById(android.R.id.content);
            if (root == null) return;
            int w = root.getWidth(), h = root.getHeight();
            if (w < 2 || h < 2) return;
            rootW = w; rootH = h;                 // displayCapW() 的基准（见字段注释）
            if (w == lastUiW && h == lastUiH) return;
            lastUiW = w; lastUiH = h;
            float d = getResources().getDisplayMetrics().density;
            float s = Math.min(w / d, h / d) / 800f;
            if (s < 0.6f) s = 0.6f;
            if (s > 1.15f) s = 1.15f;
            if (Math.abs(s - uiScale) < 0.02f) return;
            uiScale = s;
            applyUiScale();
        } catch (Throwable ignored) { }
    }

    private void applyUiScale() {
        try {
            if (hud != null) hud.setTextSize(11f * uiScale);
            if (barRef != null) {
                barRef.setPadding(dpu(8), dpu(5), dpu(8), dpu(5));
                for (int i = 0; i < barRef.getChildCount(); i++) {
                    View c = barRef.getChildAt(i);
                    if (!(c instanceof Button)) continue;
                    Button b = (Button) c;
                    b.setTextSize(15f * uiScale);
                    b.setPadding(dpu(22), dpu(8), dpu(22), dpu(8));
                }
            }
            if (handle != null) {
                handle.setTextSize(16f * uiScale);
                handle.setPadding(0, dpu(26), 0, dpu(26));
                android.view.ViewGroup.LayoutParams hl = handle.getLayoutParams();
                if (hl != null) { hl.width = dpu(24); handle.setLayoutParams(hl); }
            }
            for (Button b : sheetBtnList) {
                b.setTextSize(14f * uiScale);
                b.setPadding(dpu(6), dpu(10), dpu(6), dpu(10));
                android.view.ViewGroup.LayoutParams lp = b.getLayoutParams();
                if (lp instanceof GridLayout.LayoutParams) {
                    GridLayout.LayoutParams gl = (GridLayout.LayoutParams) lp;
                    gl.width = dpu(104); gl.height = dpu(52);
                    gl.setMargins(dpu(3), dpu(3), dpu(3), dpu(3));
                    b.setLayoutParams(gl);
                } else if (lp != null) {
                    lp.width = dpu(104); lp.height = dpu(52);
                    b.setLayoutParams(lp);
                }
            }
            Log.i(TAG, "ui-scale=" + uiScale + " 画面=" + lastUiW + "x" + lastUiH + "px");
        } catch (Throwable ignored) { }
    }


    // ---------------- 更多抽屉（对齐网页版 #paSheet） ----------------
    //
    // 2026-11-18（用户："补 UI 的话确实可以直接移植"）：网页版那套 3 列网格原样搬过来。
    // 13 个格子全部保留，功能按类别接：能直接用的（返回/设置/重连/桌面/全部屏幕）直接调，
    // 需要服务端接口的走 httpGet（和网页版 fetch 同一条路），还没实现的给明确提示而不是静默失败。

    private FrameLayout sheet;

    private void buildSheet(FrameLayout root) {
        sheet = new FrameLayout(this);
        sheet.setBackgroundColor(C_SCRIM);
        sheet.setVisibility(View.GONE);
        // 点空白关闭（对应网页版"点一下屏幕就关掉"）
        sheet.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { closeSheet(); }
        });

        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setBackground(pill(C_S1, C_STROKE, 18));   // 页面 #paSheet 的 18px 圆角 + --stroke 描边
        box.setElevation(dp(8));
        box.setPadding(dp(14), dp(12), dp(14), dp(12));
        // 拦掉点击，避免点到卡片内部也触发"关闭"
        box.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { }
        });

        TextView title = new TextView(this);
        title.setText("更多功能");
        title.setTextColor(C_TX);
        title.setTextSize(15f);
        title.setPadding(dp(2), 0, 0, dp(10));
        box.addView(title);

        GridLayout g = new GridLayout(this);
        g.setColumnCount(3);
        g.setPadding(0, 0, 0, 0);
        // 第一行
        g.addView(makeSheetBtn("清晰", new Runnable() { public void run() { setQualityTier(true); } }));
        g.addView(makeSheetBtn("流畅", new Runnable() { public void run() { setQualityTier(false); } }));
        g.addView(makeSheetBtn("全部屏幕", new Runnable() { public void run() { captureWholeScreen(); } }));
        // 第二行
        g.addView(makeSheetBtn("桌面", new Runnable() { public void run() { showDesktopNow(); } }));
        g.addView(makeSheetBtn("命令", new Runnable() { public void run() { showCommandDialog(); } }));
        // 2026-11-25（按网页版口径删掉「铺满」）：页面 2026-11-19 已拍板「不要铺满了，要全屏就得了，
        // 画面永远 contain：完整、不裁、不变形」——cover 会裁掉桌面第一排图标和任务栏（真机截图对比过）。
        // 这里不再提供 cover 入口；黑边要不要由服务端按可显示宽出流解决（displayCapW）。
        // 第三行
        g.addView(makeSheetBtn("改地址", new Runnable() { public void run() { showAddressDialog(); } }));
        g.addView(makeSheetBtn("小窗", new Runnable() { public void run() { enterMiniWindow(); } }));
        g.addView(makeSheetBtn("设置", new Runnable() { public void run() { openNativeSettings(); } }));
        // 2026-11-24：外接鼠标的"游戏/指针锁定"开关（等价网页版「更多 → 鼠标捕获」）
        g.addView(makeSheetBtn("鼠标捕获", new Runnable() { public void run() { toggleMouseCapture(); closeSheet(); } }));
        // 2026-11-25：老的「控制」按钮其实语义是"鼠标模式（拖动=拖拽窗口）"—— 总闸已按页面对齐到工具排，
        // 这个策略开关挪进抽屉，避免两个"控制"打架。
        g.addView(makeSheetBtn("鼠标模式", new Runnable() { public void run() { toggleControl(); closeSheet(); } }));
        // 2026-11-24：光标显示（真光标 / 圆点）一键切换 —— 用户要对比页面那两种样式，不用进两层设置
        g.addView(makeSheetBtn("光标", new Runnable() { public void run() {
            setCursorMode("dot".equals(curMode) ? "real" : "dot");
            setHud("原生播放器 · 光标显示：" + ("dot".equals(curMode) ? "圆点（跟手）" : "系统真光标"));
            closeSheet();
        } }));
        // 2026-11-19（剪贴板）：与网页版同一个服务端接口（GET/POST /clipboard，≤64KB），语义也一致：
        //   ①「粘贴到电脑」= 把本机剪贴板写进电脑剪贴板（然后电脑上 Ctrl+V）
        //   ②「取电脑剪贴板」= 把电脑剪贴板读回本机（然后在本机任意输入框粘贴）
        // 2026-11-19（移植补齐）：网页端有的「来源选择」「键盘快捷键」原生也要有
        g.addView(makeSheetBtn("来源", new Runnable() { public void run() { showSourcesDialog(); } }));
        g.addView(makeSheetBtn("快捷键", new Runnable() { public void run() { showKeysDialog(); } }));
        // 2026-11-25（完美移植）：网页版底部「输入」条 —— 中文/整段文字打到电脑（走 {"t":"text"}）
        g.addView(makeSheetBtn("输入文字", new Runnable() { public void run() { closeSheet(); openKeyboard(); } }));
        g.addView(makeSheetBtn("粘贴到电脑", new Runnable() { public void run() { pushClipboardToPc(); } }));
        g.addView(makeSheetBtn("取电脑剪贴板", new Runnable() { public void run() { pullClipboardFromPc(); } }));
        // 第四行
        g.addView(makeSheetBtn("套餐", new Runnable() { public void run() { openWebSettings(); closeSheet(); } }));
        g.addView(makeSheetBtn("关于", new Runnable() { public void run() { showAbout(); } }));
        g.addView(makeSheetBtn("重新连接", new Runnable() { public void run() { reconnectNow(); closeSheet(); } }));
        // 第五行：返回网页版（用户明确要求：返回要回到"非原生播放器"）
        g.addView(makeSheetBtn("返回网页版", new Runnable() { public void run() { explicitExit = true; finish(); } }));

        box.addView(g);
        // 2026-11-24（P1·UI）：抽屉里 19 个按钮会超过一屏 —— 页面靠"整页滚动"，原生这里包一层 ScrollView，
        // 高度最多占屏 86%、卡片居中；否则最后几行会被屏幕/底部工具排切掉（实测截图里就看不到"粘贴到电脑"）。
        android.widget.ScrollView sc = new android.widget.ScrollView(this);
        sc.setVerticalScrollBarEnabled(false);
        sc.addView(box, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT));
        int maxH = (int) (getResources().getDisplayMetrics().heightPixels * 0.86f);
        FrameLayout.LayoutParams bp = new FrameLayout.LayoutParams(FrameLayout.LayoutParams.WRAP_CONTENT, maxH);
        bp.gravity = Gravity.CENTER;
        sheet.addView(sc, bp);
        // 抽屉层级要高于底部工具排（工具排有 elevation，不加这句会被压在下面）
        sheet.setElevation(dp(12));
        root.addView(sheet, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
    }

    // =========================================================================
    //      设计 token（2026-11-24 P1·UI 移植）
    //
    // 量值来源：`app/page.mjs` 的根 CSS 变量（第 222~225 行）—— 不自己编颜色：
    //   --bg #0A0B0D   --s1 #12141A   --s2 #181B22   --s3 #212530
    //   --stroke rgba(255,255,255,.09)   --tx #E8EAEE   --tx2 #9AA1AB   --tx3 #697079
    //   --accent #35D6C4   --accent-soft rgba(53,214,196,.15)   --accent-line rgba(53,214,196,.40)
    //   #paSheet { border-radius: 18px; padding: 6px 8px 8px } · 面板按钮 font-size: calc(13px * var(--uis))
    // 说明：CSS px → dp 按 Android 惯例 1:1（同一个产品语言，不追求像素级同尺寸），
    //       圆角/描边比例照搬；字号保留可读的 12~14sp（页面靠 --uis 放大，这里直接用最终值）。
    // =========================================================================
    private static final int C_BG = 0xFF0A0B0D;
    private static final int C_S1 = 0xFF12141A;
    private static final int C_S2 = 0xFF181B22;
    private static final int C_S3 = 0xFF212530;
    private static final int C_TX = 0xFFE8EAEE;
    private static final int C_TX2 = 0xFF9AA1AB;
    private static final int C_ACCENT = 0xFF35D6C4;
    private static final int C_STROKE = 0x17FFFFFF;      // rgba(255,255,255,.09)
    private static final int C_SCRIM = 0xCC0A0B0D;       // 抽屉背后的压暗层
    private static final int C_ACCENT_SOFT = 0x2635D6C4; // 选中/按下态
    private static final int C_ACCENT_LINE = 0x6635D6C4; // 把手描边

    /** 圆角 + 可选 1dp 描边的实心底（替代各处的 setBackgroundColor，页面里的卡片/按钮都是圆角）。 */
    private android.graphics.drawable.GradientDrawable pill(int fill, int stroke, int radiusDp) {
        android.graphics.drawable.GradientDrawable d = new android.graphics.drawable.GradientDrawable();
        d.setShape(android.graphics.drawable.GradientDrawable.RECTANGLE);
        d.setColor(fill);
        d.setCornerRadius(dp(radiusDp));
        if (stroke != 0) d.setStroke(dp(1), stroke);
        return d;
    }

    /** 按钮底：常态 s2 + 描边，按下时 accent-soft（页面 `:active` 的感觉）。 */
    private android.graphics.drawable.Drawable btnBg(int radiusDp) {
        android.graphics.drawable.StateListDrawable sl = new android.graphics.drawable.StateListDrawable();
        sl.addState(new int[] { android.R.attr.state_pressed }, pill(C_ACCENT_SOFT, C_ACCENT_LINE, radiusDp));
        sl.addState(new int[] { android.R.attr.state_focused }, pill(C_ACCENT_SOFT, C_ACCENT_LINE, radiusDp));
        sl.addState(new int[] { }, pill(C_S2, C_STROKE, radiusDp));
        return sl;
    }

    private Button makeSheetBtn(String text, final Runnable cb) {
        Button b = new Button(this);
        b.setText(text);
        b.setTextSize(13f);
        b.setTextColor(C_TX);
        b.setAllCaps(false);
        b.setBackground(btnBg(10));
        try { b.setStateListAnimator(null); } catch (Throwable ignored) { }
        b.setMinWidth(0); b.setMinimumWidth(0);
        b.setMinHeight(0); b.setMinimumHeight(0);
        b.setPadding(dp(6), dp(10), dp(6), dp(10));
        GridLayout.LayoutParams lp = new GridLayout.LayoutParams();
        lp.width = dp(104);
        lp.height = dp(52);
        lp.setMargins(dp(3), dp(3), dp(3), dp(3));
        b.setLayoutParams(lp);
        b.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { try { cb.run(); } catch (Throwable e) { Log.w(TAG, "sheet action: " + e); } }
        });
        return b;
    }

    private void openSheet() {
        if (sheet != null) sheet.setVisibility(View.VISIBLE);
    }

    private void closeSheet() {
        if (sheet != null) sheet.setVisibility(View.GONE);
    }

    /** 调一次服务端接口（和网页版 fetch 同一条路，只是换成 java 的 httpGet）。 */
    private void callApi(final String path) {
        final String base0 = base;
        final String key0 = key;
        new Thread(new Runnable() {
            @Override public void run() {
                try {
                    String url = joinHttp(base0, path + (path.indexOf('?') >= 0 ? "&" : "?") + "k=" + enc(key0));
                    String r = httpGet(url, false);
                    Log.i(TAG, "api " + path + " -> " + (r == null ? "null" : r.substring(0, Math.min(80, r.length()))));
                } catch (Throwable e) {
                    Log.w(TAG, "api " + path + ": " + e);
                }
            }
        }).start();
    }

    // ---------------- 剪贴板（与网页版共用 /clipboard 接口） ----------------

    /** 本机 → 电脑：把本机剪贴板写进电脑剪贴板（不直接打字，语义与网页版一致：电脑上 Ctrl+V）。 */
    private void pushClipboardToPc() {
        closeSheet();
        String text = "";
        try {
            android.content.ClipboardManager cm = (android.content.ClipboardManager)
                    getSystemService(android.content.Context.CLIPBOARD_SERVICE);
            if (cm != null && cm.hasPrimaryClip() && cm.getPrimaryClip() != null
                    && cm.getPrimaryClip().getItemCount() > 0) {
                CharSequence cs = cm.getPrimaryClip().getItemAt(0).coerceToText(this);
                if (cs != null) text = cs.toString();
            }
        } catch (Throwable e) {
            setHud("原生播放器 · 读本机剪贴板失败：" + e);
            return;
        }
        if (text == null || text.length() == 0) {
            setHud("原生播放器 · 本机剪贴板是空的（先复制一段文字再来）");
            return;
        }
        final String body = "{\"text\":\"" + jsonEsc(text) + "\"}";
        final String url = joinHttp(base, "/clipboard") + "?k=" + enc(key);
        setHud("原生播放器 · 正在发送 " + text.length() + " 字到电脑…");
        new Thread(new Runnable() {
            @Override public void run() {
                try {
                    String resp = httpPostForBody(url, body);
                    boolean ok = resp != null && resp.indexOf("\"ok\":true") >= 0;
                    setHud(ok ? "原生播放器 · 已写入电脑剪贴板，去电脑上 Ctrl+V"
                              : "原生播放器 · 发送失败：" + (resp == null ? "无响应" : resp));
                } catch (Throwable e) {
                    setHud("原生播放器 · 发送失败：" + e.getMessage());
                }
            }
        }, "clip-push").start();
    }

    /** 电脑 → 本机：读电脑剪贴板并写进本机剪贴板（随后在本机任意输入框粘贴）。 */
    private void pullClipboardFromPc() {
        closeSheet();
        final String url = joinHttp(base, "/clipboard") + "?k=" + enc(key) + "&_=" + System.currentTimeMillis();
        setHud("原生播放器 · 正在读电脑剪贴板…");
        new Thread(new Runnable() {
            @Override public void run() {
                try {
                    String resp = null;
                    try {
                        resp = httpGet(url, false);
                    } catch (Throwable e1) {
                        if (base.toLowerCase().startsWith("wss") && isPrivateHost(hostOf(base))) resp = httpGet(url, true);
                        else throw e1;
                    }
                    String txt = jStr(resp, "text");
                    if (txt == null) txt = "";
                    if (txt.length() == 0) {
                        setHud("原生播放器 · 电脑剪贴板是空的");
                        return;
                    }
                    try {
                        android.content.ClipboardManager cm = (android.content.ClipboardManager)
                                getSystemService(android.content.Context.CLIPBOARD_SERVICE);
                        if (cm != null) cm.setPrimaryClip(android.content.ClipData.newPlainText("轻屏", txt));
                    } catch (Throwable ignored) { }
                    setHud("原生播放器 · 已取回 " + txt.length() + " 字（在本机任意输入框长按粘贴）");
                } catch (Throwable e) {
                    setHud("原生播放器 · 读取失败：" + e.getMessage());
                }
            }
        }, "clip-pull").start();
    }

    // ---------------- 服务端接口（POST 版：/mode /showdesktop /exec 都只认 POST） ----------------

    /**
     * 2026-11-19（按钮审计抓到的真 bug）：`/mode`、`/showdesktop`、`/exec` 在服务端**都只接受 POST**
     * （`if (url.pathname === '/mode' && req.method === 'POST')`），而原生这边原来用 GET 调，
     * 结果「清晰/流畅/全部屏幕/桌面」四个按钮**点了什么也不会发生**（只留一行日志）。
     */
    private void callApiPost(final String path, final String json) {
        new Thread(new Runnable() {
            @Override public void run() {
                try {
                    String url = joinHttp(base, path) + (path.indexOf('?') >= 0 ? "&" : "?") + "k=" + enc(key);
                    String r = httpPostBody(url, json == null ? "{}" : json, false);
                    Log.i(TAG, "api POST " + path + " -> " + (r == null ? "null" : r.substring(0, Math.min(120, r.length()))));
                    if (r != null && r.indexOf("\"ok\":false") >= 0) {
                        setHud("原生播放器 · 服务端拒绝：" + jStr(r, "err"));
                    }
                } catch (Throwable e) {
                    Log.w(TAG, "api POST " + path + ": " + e);
                    setHud("原生播放器 · 请求失败：" + e.getMessage());
                }
            }
        }, "api-post").start();
    }

    /** 取服务端 caps（上限）与当前档位，用来生成"设置"面板里的选项。 */
    private int[] fetchQualityCaps() {
        // 返回 [maxWidth, maxFps, maxKbps, curWidth, curFps, curKbps]；失败返回全 0
        int[] out = new int[6];
        try {
            String r;
            String url = joinHttp(base, "/h264-quality") + "?k=" + enc(key);
            try { r = httpGet(url, false); }
            catch (Throwable e1) {
                if (base.toLowerCase().startsWith("wss") && isPrivateHost(hostOf(base))) r = httpGet(url, true);
                else throw e1;
            }
            out[0] = jNum(r, "maxWidth");
            out[1] = jNum(r, "maxFps");
            out[2] = jNum(r, "maxKbps");
            out[3] = jNum(r, "width");
            out[4] = jNum(r, "fps");
            out[5] = jNum(r, "kbps");
            lastQualityJson = r == null ? "" : r;
            // 2026-11-25（与页面同口径）：把桌面**宽高比**学下来 —— /h264-quality 的 width/height 就是
            // 当前流的宽高，比例与采集区域一致（页面 `PA_STREAM_ASPECT` 也是这么学的）。
            // displayCapW() 用它算"画面在屏上实际能占多宽"。
            try {
                int aw = jNum(r, "width"), ah = jNum(r, "height");
                if (aw > 0 && ah > 0) deskAspect = (float) aw / (float) ah;
            } catch (Throwable ignored) { }
        } catch (Throwable e) {
            Log.w(TAG, "fetchQualityCaps: " + e);
        }
        return out;
    }

    private static int jNum(String json, String k) {
        if (json == null) return 0;
        try {
            int i = json.indexOf("\"" + k + "\"");
            if (i < 0) return 0;
            int c = json.indexOf(':', i + k.length() + 2);
            if (c < 0) return 0;
            int j = c + 1;
            while (j < json.length() && (json.charAt(j) == ' ' || json.charAt(j) == '"')) j++;
            int st = j;
            while (j < json.length() && (Character.isDigit(json.charAt(j)) || json.charAt(j) == '-')) j++;
            if (j <= st) return 0;
            return Integer.parseInt(json.substring(st, j));
        } catch (Throwable t) { return 0; }
    }

    // ---------------- 画质（清晰/流畅） ----------------

    /** 清晰 = 拉满这台设备能吃的高度；流畅 = 1600×1000@60 低码率。都是用户显式选择 → persist 允许落盘。 */
    private void setQualityTier(final boolean crisp) {
        closeSheet();
        setHud(crisp ? "原生播放器 · 正在切到「清晰」…" : "原生播放器 · 正在切到「流畅」…");
        new Thread(new Runnable() {
            @Override public void run() {
                // 2026-11-19（现场事故）：「清晰（拉满）」原来取 caps.maxKbps（产品上限 100M）当目标 →
                // VBR 吐出 1.1MB 关键帧 → 队头阻塞 + 整帧丢 → **画面直接黑**；而且它带 persist:true，
                // 把这个 100M 写进了产品配置（所有设备跟着坏）。现在：
                //   · 码率封在 50M（今天在这条链路上验证稳定的上限）
                //   · 宽度取"这台设备跑稳过的最高档"（没有记忆才用产品上限）——"拉满"要拉这台设备的满，
                //     不是拉产品的满；否则弱设备一按就黑。
                int[] c = fetchQualityCaps();
                int maxW = c[0] > 0 ? c[0] : 2368;
                int maxF = c[1] > 0 ? c[1] : 90;
                int memW0 = 0, memF0 = 0;
                try {
                    memW0 = getSharedPreferences("pa-native", MODE_PRIVATE).getInt("goodW", 0);
                    memF0 = getSharedPreferences("pa-native", MODE_PRIVATE).getInt("goodF", 0);
                } catch (Throwable ignored) { }
                int k = crisp ? Math.min(c[2] > 0 ? c[2] : 50000, 50000) : 8000;
                int w = crisp ? (memW0 > 0 ? Math.min(memW0, maxW) : maxW) : 1600;
                // 2026-11-19（"自动档升不上去"的真凶之一）：以前「清晰」用 pa-native.goodF 记忆当目标，
                // 而这台设备的记忆被录成 60 → 每次按「清晰」都把**全局配置**写成 60（persist:true），
                // 自动档天花板跟着变 60。现在：「清晰」= 这台设备的**上限**（maxF），不吃过期记忆。
                int f = crisp ? Math.max(1, maxF) : 60;
                String body = "{\"client\":\"" + client + "\",\"width\":" + w + ",\"fps\":" + f
                        + ",\"kbps\":" + k + ",\"persist\":true" + screenAspectJson() + "}";
                try {
                    String url = joinHttp(base, "/h264-quality") + "?k=" + enc(key);
                    String r = httpPostBody(url, body, false);
                    int nw = jNum(r, "width"), nf = jNum(r, "fps"), nk = jNum(r, "kbps");
                    setHud("原生播放器 · 已切到「" + (crisp ? "清晰" : "流畅") + "」" + nw + "×" + nf + " " + (nk / 1000) + "M");
                } catch (Throwable e) {
                    setHud("原生播放器 · 切换失败：" + e.getMessage());
                }
            }
        }, "quality").start();
    }

    // ---------------- 桌面 / 全部屏幕 / 命令 / 小窗 / 关于 / 改地址 / 原生设置 ----------------

    private void showDesktopNow() {
        closeSheet();
        setHud("原生播放器 · 显示桌面…");
        callApiPost("/showdesktop", "{}");
    }

    /** 全部屏幕 = 抓整块显示器（window:0），与「桌面（最小化所有窗口）」不是一回事。 */
    private void captureWholeScreen() {
        closeSheet();
        setHud("原生播放器 · 切到全部屏幕…");
        callApiPost("/mode", "{\"window\":0}");
    }

    private void showCommandDialog() {
        closeSheet();
        try {
            final android.widget.EditText et = new android.widget.EditText(this);
            et.setHint("PowerShell 命令，在这台电脑上执行…");
            et.setTextSize(14f);
            final android.app.AlertDialog.Builder bb = new android.app.AlertDialog.Builder(this);
            bb.setTitle("命令");
            bb.setView(et);
            bb.setNegativeButton("取消", null);
            bb.setPositiveButton("执行", new android.content.DialogInterface.OnClickListener() {
                @Override public void onClick(android.content.DialogInterface d, int w) {
                    final String cmd = et.getText() == null ? "" : et.getText().toString().trim();
                    if (cmd.length() == 0) return;
                    setHud("原生播放器 · 正在执行命令…");
                    new Thread(new Runnable() {
                        @Override public void run() {
                            try {
                                String url = joinHttp(base, "/exec") + "?k=" + enc(key);
                                String r = httpPostBody(url, "{\"cmd\":\"" + jsonEsc(cmd) + "\"}", false);
                                String out = jStr(r, "out");
                                if (out == null) out = r == null ? "无响应" : r;
                                if (out.length() > 400) out = out.substring(0, 400) + "…";
                                showTextDialog("命令输出", out);
                            } catch (Throwable e) {
                                setHud("原生播放器 · 执行失败：" + e.getMessage());
                            }
                        }
                    }, "exec").start();
                }
            });
            bb.show();
        } catch (Throwable e) {
            setHud("原生播放器 · 命令面板不可用：" + e);
        }
    }

    private void showTextDialog(String title, String text) {
        try {
            runOnUiThread(new Runnable() {
                @Override public void run() {
                    try {
                        android.widget.TextView tv = new android.widget.TextView(NativePlayerActivity.this);
                        tv.setText(text);
                        tv.setTextSize(12f);
                        tv.setPadding(dp(12), dp(8), dp(12), dp(8));
                        android.widget.ScrollView sv = new android.widget.ScrollView(NativePlayerActivity.this);
                        sv.addView(tv);
                        new android.app.AlertDialog.Builder(NativePlayerActivity.this)
                                .setTitle(title).setView(sv).setPositiveButton("好", null).show();
                    } catch (Throwable ignored) { }
                }
            });
        } catch (Throwable ignored) { }
    }

    /** 小窗：用系统画中画（Android 8+）。SurfaceView 在 PiP 里能正常显示，不需要改解码链。 */
    private void enterMiniWindow() {
        closeSheet();
        try {
            if (android.os.Build.VERSION.SDK_INT >= 26) {
                // API 26+ 用带参数的版本（返回 boolean）；无参版本在 26 上返回 void，不能接 boolean
                android.app.PictureInPictureParams.Builder pb = new android.app.PictureInPictureParams.Builder();
                try { pb.setAspectRatio(new android.util.Rational(16, 9)); } catch (Throwable ignored) { }
                boolean ok = enterPictureInPictureMode(pb.build());
                setHud(ok ? "原生播放器 · 已进入小窗（可拖动/返回全屏）" : "原生播放器 · 系统不允许小窗");
            } else {
                setHud("原生播放器 · 这台系统不支持小窗（需要 Android 8+）");
            }
        } catch (Throwable e) {
            setHud("原生播放器 · 小窗失败：" + e);
        }
    }

    private void showAbout() {
        closeSheet();
        String ver = "2.0.278";
        try {
            ver = getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
        } catch (Throwable ignored) { }
        int sw = streamW, sh = streamH, sf = streamFps;
        try {
            Decoder dd = decoder;
            if (sw <= 0 && dd != null) { sw = dd.width; sh = dd.height; }
            if (sf <= 0 && dd != null) sf = Math.round((float) dd.lastPresentFps);
        } catch (Throwable ignored) { }
        String info = "轻屏 原生播放器 " + ver + "\n"
                + "服务端：" + base + "\n"
                + "设备：" + android.os.Build.MODEL + " · Android " + android.os.Build.VERSION.RELEASE + "\n"
                + "解码：" + (wantCodec == null ? "hevc" : wantCodec) + " · " + (chosenStream == 2 ? "第二路" : "主路") + "\n"
                + "画面：" + sw + "×" + sh + " @ " + sf + "fps\n"
                + "缩放：" + String.format("%.2f", viewScale) + "×"
                + (viewScale > 1.01f ? "（单指拖动=平移，「缩放」按钮复位）" : "");
        showTextDialog("关于", info);
    }

    private void showAddressDialog() {
        closeSheet();
        try {
            final android.widget.LinearLayout box = new android.widget.LinearLayout(this);
            box.setOrientation(android.widget.LinearLayout.VERTICAL);
            box.setPadding(dp(14), dp(8), dp(14), dp(4));
            final android.widget.EditText eBase = new android.widget.EditText(this);
            eBase.setHint("wss://你的机器.tailnet.ts.net");
            eBase.setText(base);
            eBase.setTextSize(13f);
            final android.widget.EditText eKey = new android.widget.EditText(this);
            eKey.setHint("密钥");
            eKey.setText(key);
            eKey.setTextSize(13f);
            android.widget.TextView tip = new android.widget.TextView(this);
            tip.setText("改完会自动重连。地址在电脑上的「手机入口」里能看到。");
            tip.setTextSize(11f);
            box.addView(eBase);
            box.addView(eKey);
            box.addView(tip);
            new android.app.AlertDialog.Builder(this)
                    .setTitle("改地址")
                    .setView(box)
                    .setNegativeButton("取消", null)
                    .setPositiveButton("保存并重连", new android.content.DialogInterface.OnClickListener() {
                        @Override public void onClick(android.content.DialogInterface d, int w) {
                            String nb = eBase.getText() == null ? "" : eBase.getText().toString().trim();
                            String nk = eKey.getText() == null ? "" : eKey.getText().toString().trim();
                            if (nb.length() == 0) { setHud("原生播放器 · 地址不能为空"); return; }
                            try {
                                getSharedPreferences("pa-native", MODE_PRIVATE).edit()
                                        .putString("base", nb).putString("key", nk).apply();
                            } catch (Throwable ignored) { }
                            base = nb;
                            key = nk;
                            chosenStream = 0;
                            chosenCodec = null;
                            setHud("原生播放器 · 地址已更新，正在重连…");
                            Surface s = surfaceView == null ? null : surfaceView.getHolder().getSurface();
                            if (s != null && s.isValid()) startStream(s);
                        }
                    })
                    .show();
        } catch (Throwable e) {
            setHud("原生播放器 · 改地址不可用：" + e);
        }
    }

    /** 原生设置面板：用户显式选择才允许落盘（persist=true）。 */
    // =========================================================================
    //  设置面板 v2（2026-11-25 · 完美移植 #4）：照页面 `app/page.mjs:13117 setTabs` 的五个页签
    //     常用 / 功能 / 网络 / 应用 / 关于
    //
    // 页面那边是 14 个 `setSection(...)`，其中一部分是**桌面侧**才做得成的（防窥屏/定时开关机/离线模式/
    // 许可证/机器码/版本更新）—— 那些不搬逻辑，只留一个「打开网页设置」的入口，避免同一件事两套实现打架。
    // 播放器自己该有的（画质与流量/连接与画面/界面/光标/输入/网络体检/网页应用）全部搬过来。
    // 旧的 19 项扁平清单保留为 `onSettingsPick(idx)`（adb 自检口在用），新面板直接调同一批方法。
    // =========================================================================
    private void openNativeSettings() {
        closeSheet();
        setHud("原生播放器 · 正在读取服务端档位…");
        new Thread(new Runnable() {
            @Override public void run() {
                final int[] c = fetchQualityCaps();
                // 网络页要的服务端状态 + 应用页要的网页应用清单（都在后台线程拿，UI 线程不碰网络）
                String st = "";
                String apps = "";
                try {
                    st = httpGet(joinHttp(base, "/h264-status") + "?k=" + enc(key), false);
                } catch (Throwable e1) {
                    try {
                        if (base.toLowerCase().startsWith("wss") && isPrivateHost(hostOf(base)))
                            st = httpGet(joinHttp(base, "/h264-status") + "?k=" + enc(key), true);
                    } catch (Throwable ignored) { }
                }
                try {
                    apps = httpGet(joinHttp(base, "/webapps") + "?k=" + enc(key), false);
                } catch (Throwable ignored) { }
                final String fSt = st, fApps = apps;
                runOnUiThread(new Runnable() {
                    @Override public void run() { showSettingsDialog(c, fSt, fApps); }
                });
            }
        }, "settings").start();
    }

    private void showSettingsDialog(int[] c, String statusJson, String appsJson) {
        try {
            // 2026-11-25：自检口 `--es tab net|apps|about` 直接落到某一页（截图验收用）
            int startIdx = 0;
            if ("func".equals(initTab)) startIdx = 1;
            else if ("net".equals(initTab)) startIdx = 2;
            else if ("apps".equals(initTab)) startIdx = 3;
            else if ("about".equals(initTab)) startIdx = 4;
            final android.widget.LinearLayout root = new android.widget.LinearLayout(this);
            root.setOrientation(android.widget.LinearLayout.VERTICAL);
            root.setBackgroundColor(C_BG);
            root.setPadding(dp(10), dp(8), dp(10), dp(6));

            final String[] names = { "常用", "功能", "网络", "应用", "关于" };
            final android.widget.LinearLayout[] page = new android.widget.LinearLayout[names.length];
            final Button[] tabBtn = new Button[names.length];
            for (int i = 0; i < names.length; i++) {
                page[i] = new android.widget.LinearLayout(this);
                page[i].setOrientation(android.widget.LinearLayout.VERTICAL);
                page[i].setVisibility(i == startIdx ? View.VISIBLE : View.GONE);
            }
            buildSetBasic(page[0], c, statusJson);
            buildSetFunc(page[1], c);
            buildSetNet(page[2], statusJson);
            buildSetApps(page[3], appsJson);
            buildSetAbout(page[4], statusJson);

            android.widget.LinearLayout tabs = new android.widget.LinearLayout(this);
            tabs.setOrientation(android.widget.LinearLayout.HORIZONTAL);
            android.widget.HorizontalScrollView hs = new android.widget.HorizontalScrollView(this);
            hs.setHorizontalScrollBarEnabled(false);
            final android.widget.ScrollView sv = new android.widget.ScrollView(this);
            for (int i = 0; i < names.length; i++) {
                final int idx = i;
                Button b = new Button(this);
                b.setText(names[i]);
                b.setTextSize(13f);
                b.setAllCaps(false);
                b.setBackground(btnBg(10));
                b.setMinWidth(0); b.setMinimumWidth(0);
                b.setMinHeight(0); b.setMinimumHeight(0);
                b.setPadding(dp(14), dp(7), dp(14), dp(7));
                b.setTextColor(i == startIdx ? C_ACCENT : C_TX);
                android.widget.LinearLayout.LayoutParams lp = new android.widget.LinearLayout.LayoutParams(
                        android.widget.LinearLayout.LayoutParams.WRAP_CONTENT,
                        android.widget.LinearLayout.LayoutParams.WRAP_CONTENT);
                lp.setMargins(dp(3), dp(2), dp(3), dp(2));
                b.setLayoutParams(lp);
                b.setOnClickListener(new View.OnClickListener() {
                    @Override public void onClick(View v) {
                        for (int j = 0; j < names.length; j++) {
                            page[j].setVisibility(j == idx ? View.VISIBLE : View.GONE);
                            tabBtn[j].setTextColor(j == idx ? C_ACCENT : C_TX);
                        }
                        try { sv.scrollTo(0, 0); } catch (Throwable ignored) { }
                    }
                });
                tabBtn[i] = b;
                tabs.addView(b);
            }
            hs.addView(tabs);
            android.widget.TextView title = new android.widget.TextView(this);
            title.setText("设置");
            title.setTextColor(C_TX);
            title.setTextSize(18f);
            title.setPadding(dp(14), dp(12), dp(14), dp(4));
            root.addView(title);
            root.addView(hs, new android.widget.LinearLayout.LayoutParams(
                    android.widget.LinearLayout.LayoutParams.MATCH_PARENT,
                    android.widget.LinearLayout.LayoutParams.WRAP_CONTENT));
            android.widget.LinearLayout pages = new android.widget.LinearLayout(this);
            pages.setOrientation(android.widget.LinearLayout.VERTICAL);
            for (int i = 0; i < names.length; i++) pages.addView(page[i]);
            sv.addView(pages);
            // 2026-11-25：不让子控件抢焦点 —— 否则 ScrollView 一打开就"自动滚到第一个按钮"，
            // 面板看起来像从中间开始的（实测：打开 常用 直接停在"重新连接"）。
            sv.setDescendantFocusability(android.view.ViewGroup.FOCUS_BLOCK_DESCENDANTS);
            // 2026-11-25：**不用 AlertDialog**（它自己的标题栏 + 按钮栏会把内容挤到只剩一条缝，
            // 实测 88% 高度里内容区只有 ~320px）。这里用裸 Dialog + 自己的标题/页签/内容/关闭四段。
            // 2026-11-25：**不用 Dialog**（试过两版：AlertDialog 的标题栏+按钮栏把内容挤成一条缝；
            // 裸 Dialog + 定高滚动区又会被窗口 WRAP_CONTENT 量歪）。最终和「更多」抽屉同一种做法 ——
            // 直接往 Activity 根上加一层覆盖层（遮罩 + 固定尺寸卡片 + weight=1 的滚动区）。
            root.addView(sv, new android.widget.LinearLayout.LayoutParams(
                    android.widget.LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f));
            Button closeBtn = new Button(this);
            closeBtn.setText("关闭");
            closeBtn.setAllCaps(false);
            closeBtn.setTextSize(14f);
            closeBtn.setTextColor(C_TX);
            closeBtn.setBackground(btnBg(10));
            try { closeBtn.setStateListAnimator(null); } catch (Throwable ignored) { }
            android.widget.LinearLayout.LayoutParams clp = new android.widget.LinearLayout.LayoutParams(
                    android.widget.LinearLayout.LayoutParams.MATCH_PARENT, dp(38));
            clp.setMargins(dp(2), dp(6), dp(2), dp(2));
            closeBtn.setLayoutParams(clp);
            closeBtn.setOnClickListener(new View.OnClickListener() {
                @Override public void onClick(View v) { dismissSettings(); }
            });
            root.addView(closeBtn);

            // 遮罩层（点空白=关闭）
            final android.widget.FrameLayout overlay = new android.widget.FrameLayout(this);
            overlay.setBackgroundColor(C_SCRIM);
            overlay.setOnClickListener(new View.OnClickListener() {
                @Override public void onClick(View v) { dismissSettings(); }
            });
            // 卡片（拦掉点击，免得点卡片内部也关掉）
            root.setBackground(pill(C_BG, C_STROKE, 16));
            root.setElevation(dp(12));
            root.setOnClickListener(new View.OnClickListener() {
                @Override public void onClick(View v) { }
            });
            android.util.DisplayMetrics dm = getResources().getDisplayMetrics();
            int cw = Math.round(dm.widthPixels * 0.92f);
            int chh = Math.round(dm.heightPixels * 0.96f);
            android.widget.FrameLayout.LayoutParams cardLp = new android.widget.FrameLayout.LayoutParams(cw, chh);
            cardLp.gravity = Gravity.CENTER;
            overlay.addView(root, cardLp);
            android.view.ViewGroup contentView = (android.view.ViewGroup) findViewById(android.R.id.content);
            contentView.addView(overlay, new android.widget.FrameLayout.LayoutParams(
                    android.widget.FrameLayout.LayoutParams.MATCH_PARENT,
                    android.widget.FrameLayout.LayoutParams.MATCH_PARENT));
            setOverlay = overlay;
            overlay.post(new Runnable() {
                @Override public void run() {
                    try { sv.scrollTo(0, 0); } catch (Throwable ignored) { }
                    Log.i(TAG, "settings-layout 卡片=" + root.getHeight() + " 页签行=" + hs.getHeight()
                            + " 滚动区=" + sv.getHeight() + " 关闭=" + closeBtn.getHeight()
                            + " 内容=" + pages.getHeight());
                }
            });
        } catch (Throwable e) {
            setHud("原生播放器 · 设置面板失败：" + e);
        }
    }

    private android.widget.FrameLayout setOverlay = null;

    /** 关掉设置覆盖层（以及顺带那些 Dialog）。 */
    private void dismissSettings() {
        try {
            if (setOverlay != null && setOverlay.getParent() instanceof android.view.ViewGroup) {
                ((android.view.ViewGroup) setOverlay.getParent()).removeView(setOverlay);
            }
        } catch (Throwable ignored) { }
        setOverlay = null;
        try { if (dlgRef[0] != null) { dlgRef[0].dismiss(); dlgRef[0] = null; } } catch (Throwable ignored) { }
    }

    // ---- 面板小工具（卡片标题 / 整行按钮 / 灰字说明）----
    private android.widget.TextView setHead(String t) {
        android.widget.TextView v = new android.widget.TextView(this);
        v.setText(t);
        v.setTextColor(C_TX);
        v.setTextSize(14f);
        v.setPadding(dp(2), dp(12), dp(2), dp(4));
        return v;
    }
    private android.widget.TextView setNoteTxt(String t) {
        android.widget.TextView v = new android.widget.TextView(this);
        v.setText(t);
        v.setTextColor(C_TX2);
        v.setTextSize(11f);
        v.setPadding(dp(4), dp(2), dp(4), dp(6));
        return v;
    }
    private Button setItem(android.widget.LinearLayout box, String label, final Runnable cb) {
        Button b = new Button(this);
        b.setText(label);
        b.setAllCaps(false);
        b.setTextSize(13.5f);
        b.setTextColor(C_TX);
        b.setBackground(btnBg(10));
        try { b.setStateListAnimator(null); } catch (Throwable ignored) { }
        b.setMinWidth(0); b.setMinimumWidth(0);
        android.widget.LinearLayout.LayoutParams lp = new android.widget.LinearLayout.LayoutParams(
                android.widget.LinearLayout.LayoutParams.MATCH_PARENT,
                android.widget.LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.setMargins(dp(2), dp(3), dp(2), dp(3));
        b.setLayoutParams(lp);
        b.setPadding(dp(12), dp(11), dp(12), dp(11));
        b.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                try { cb.run(); } catch (Throwable e) { Log.w(TAG, "setItem: " + e); }
            }
        });
        box.addView(b);
        return b;
    }
    private void reopenSettings() {
        try { dismissSettings(); } catch (Throwable ignored) { }
        ui.postDelayed(new Runnable() { @Override public void run() { openNativeSettings(); } }, 250);
    }

    /** 常用：画质与流量 + 连接与画面 + 界面（页面「连接与画面」「画质与流量」「界面」三节） */
    private void buildSetBasic(android.widget.LinearLayout box, int[] c, String statusJson) {
        int maxW = c[0] > 0 ? c[0] : 2560, maxF = c[1] > 0 ? c[1] : 120, maxK = c[2] > 0 ? c[2] : 50000;
        int curW = c[3] > 0 ? c[3] : streamW, curF = c[4] > 0 ? c[4] : streamFps, curK = c[5] > 0 ? c[5] : lastReqKbps;
        box.addView(setHead("画质与流量"));
        box.addView(setNoteTxt("这台电脑上限：" + maxW + " 宽 · " + maxF + "fps · " + (maxK / 1000) + "M"
                + "　当前：" + curW + "×" + curF + "fps · " + (curK / 1000) + "M"
                + "\n流量只由码率决定；分辨率/帧率改的是清晰度和流畅度。"));
        setItem(box, "清晰（拉满）", new Runnable() { public void run() { onSettingsPick(0); } });
        setItem(box, "流畅（1600 宽 · 8M）", new Runnable() { public void run() { onSettingsPick(1); } });
        setItem(box, "自动（按这台设备收敛）", new Runnable() { public void run() { onSettingsPick(2); openNativeSettings(); } });
        setItem(box, "分辨率：" + curW + " 宽（点开选档）", new Runnable() { public void run() { onSettingsPick(3); } });
        setItem(box, "帧率：" + curF + "fps（点开选档）", new Runnable() { public void run() { onSettingsPick(4); } });
        setItem(box, "码率：" + (curK / 1000) + "M（点开选档）", new Runnable() { public void run() { onSettingsPick(5); } });
        // 2026-11-25（照页面「固定这个选择」）：默认不落盘 —— 否则一个查看端随手点 1280，
        // 就把**电脑配置永久降档**（我自己测试时就这么干了一次，见文档 §16）。
        setItem(box, "固定画质选择：" + (pinQuality ? "开（写进电脑配置）" : "关（只在本次生效）"),
                new Runnable() { public void run() { onSettingsPick(19); reopenSettings(); } });
        setItem(box, "按宽送流：" + (fitWidth ? "开（只送 " + displayCapW() + " 宽）" : "关（按面板宽）"),
                new Runnable() { public void run() { onSettingsPick(17); reopenSettings(); } });

        box.addView(setHead("连接与画面"));
        setItem(box, "声音：" + (audio != null && audio.isMuted() ? "关" : "开"), new Runnable() { public void run() { toggleAudio(); reopenSettings(); } });
        setItem(box, "缩放复位 1:1", new Runnable() { public void run() { resetZoom(); setHud("原生播放器 · 缩放已复位（1:1）"); } });
        box.addView(setNoteTxt("画面：完整（不裁不变形，与网页版一致）—— 黑边由「按宽送流」按可显示宽度出流解决。"));
        setItem(box, "小窗（画中画）", new Runnable() { public void run() { enterMiniWindow(); } });
        setItem(box, "改地址 / 密钥", new Runnable() { public void run() { showAddressDialog(); } });
        setItem(box, "重新连接", new Runnable() { public void run() { reconnectNow(); } });

        box.addView(setHead("界面"));
        setItem(box, (hud != null && hud.getVisibility() == View.VISIBLE ? "状态数值：显示中（点一下隐藏）" : "状态数值：已隐藏（点一下显示）"),
                new Runnable() { public void run() {
                    try { hud.setVisibility(hud.getVisibility() == View.VISIBLE ? View.GONE : View.VISIBLE); } catch (Throwable ignored) { }
                    reopenSettings();
                } });
        setItem(box, "全部屏幕（多显示器）", new Runnable() { public void run() { captureWholeScreen(); } });
        setItem(box, "桌面（最小化所有窗口）", new Runnable() { public void run() { showDesktopNow(); } });
    }

    /** 功能：光标 / 鼠标 / 键盘 —— 与页面「外观（主题 / 光标）」+「更多」里的功能开关对齐 */
    private void buildSetFunc(android.widget.LinearLayout box, int[] c) {
        box.addView(setHead("光标"));
        setItem(box, "光标显示：" + ("dot".equals(curMode) ? "圆点（跟手）" : "系统真光标"),
                new Runnable() { public void run() { onSettingsPick(12); reopenSettings(); } });
        setItem(box, "光标形状：" + shapeName(dotShape), new Runnable() { public void run() { onSettingsPick(13); reopenSettings(); } });
        setItem(box, "光标大小：" + dotSize + "（6~24）", new Runnable() { public void run() { onSettingsPick(14); reopenSettings(); } });
        setItem(box, "光标预测：" + (predOn ? "开" : "关（默认）"), new Runnable() { public void run() { onSettingsPick(15); reopenSettings(); } });
        setItem(box, dotCustomImg != null ? "重新导入自定义光标图片" : "导入自定义光标图片",
                new Runnable() { public void run() { try { dismissSettings(); } catch (Throwable ignored) { } pickCursorImage(); } });

        box.addView(setHead("鼠标 / 键盘"));
        setItem(box, "鼠标捕获（游戏 / 指针锁定）：" + (mouseCapture ? "开" : "关"),
                new Runnable() { public void run() { toggleMouseCapture(); reopenSettings(); } });
        setItem(box, "游戏右键：" + (gameRightToggle ? "开关（点一下保持）" : "按住（默认）"),
                new Runnable() { public void run() { onSettingsPick(18); reopenSettings(); } });
        setItem(box, "鼠标模式（拖动 = 拖拽窗口）：" + (controlMouse ? "开" : "关"),
                new Runnable() { public void run() { toggleControl(); reopenSettings(); } });
        setItem(box, "输入文字到电脑（中文可直接打）", new Runnable() { public void run() { try { dismissSettings(); } catch (Throwable ignored) { } openKeyboard(); } });
        setItem(box, "键盘快捷键", new Runnable() { public void run() { try { dismissSettings(); } catch (Throwable ignored) { } showKeysDialog(); } });

        box.addView(setHead("控制"));
        setItem(box, "控制总闸：" + (controlOn ? "开（会注入到电脑）" : "关（只读）"),
                new Runnable() { public void run() { toggleControlOn(); reopenSettings(); } });
        setItem(box, "命令（在电脑上执行 PowerShell）", new Runnable() { public void run() { try { dismissSettings(); } catch (Throwable ignored) { } showCommandDialog(); } });
    }

    /** 网络：连接体检 + 剪贴板（页面「网络连接体检」「剪贴板」） */
    private void buildSetNet(android.widget.LinearLayout box, String statusJson) {
        String kind = jStr(statusJson, "linkKind");
        String pv = jStr(statusJson, "pv");
        boolean direct = statusJson != null && statusJson.indexOf("\"peerDirect\":true") >= 0;
        String relay = jStr(statusJson, "peerRelay");
        String peerHost = jStr(statusJson, "peerHost");
        box.addView(setHead("连接"));
        box.addView(setNoteTxt("入口：" + base
                + "\n链路：" + (kind == null || kind.length() == 0 ? "-" : kind)
                + (direct ? " · 直连" : (relay != null && relay.length() > 0 ? " · 中继（" + relay + "）" : ""))
                + (peerHost != null && peerHost.length() > 0 ? "\n对端：" + peerHost : "")
                + "\n服务端版本：" + (pv == null ? "-" : pv)));
        setItem(box, "重新连接", new Runnable() { public void run() { reconnectNow(); } });
        setItem(box, "打开网页设置（网络体检 / 体检报告在那边）", new Runnable() { public void run() { openWebSettings(); } });

        box.addView(setHead("剪贴板（手机 ↔ 电脑）"));
        setItem(box, "粘贴到电脑（把本机剪贴板写进电脑）", new Runnable() { public void run() { try { dismissSettings(); } catch (Throwable ignored) { } pushClipboardToPc(); } });
        setItem(box, "取电脑剪贴板（读回本机）", new Runnable() { public void run() { try { dismissSettings(); } catch (Throwable ignored) { } pullClipboardFromPc(); } });
        box.addView(setNoteTxt("传文件 / 离线模式 / 防窥屏 / 定时开关机 这些要桌面侧配合，在网页设置里。"));
    }

    /** 应用：网页应用（页面「网页应用」一节）—— 原生播放器里点一下用系统浏览器打开 */
    private void buildSetApps(android.widget.LinearLayout box, String appsJson) {
        box.addView(setHead("网页应用"));
        boolean any = false;
        try {
            org.json.JSONObject j = new org.json.JSONObject(appsJson == null ? "{}" : appsJson);
            org.json.JSONArray arr = j.optJSONArray("apps");
            if (arr != null) {
                for (int i = 0; i < arr.length(); i++) {
                    final org.json.JSONObject a = arr.optJSONObject(i);
                    if (a == null) continue;
                    final String name = a.optString("name", "应用");
                    final String url = a.optString("url", "");
                    if (url.length() == 0) continue;
                    any = true;
                    boolean on = a.optBoolean("enabled", true);
                    setItem(box, (on ? "打开：" : "（已停用）") + name, new Runnable() {
                        public void run() {
                            try {
                                android.content.Intent it = new android.content.Intent(android.content.Intent.ACTION_VIEW, android.net.Uri.parse(url));
                                it.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK);
                                startActivity(it);
                                setHud("原生播放器 · 已在浏览器打开 " + name);
                            } catch (Throwable e) { setHud("原生播放器 · 打不开：" + e); }
                        }
                    });
                }
            }
        } catch (Throwable ignored) { }
        if (!any) box.addView(setNoteTxt("还没有网页应用。加/改/删在网页设置 →「应用」里（跟这里同一份清单）。"));
        setItem(box, "打开网页设置（管理网页应用）", new Runnable() { public void run() { openWebSettings(); } });
    }

    /** 关于：版本 / 诊断导出（页面「版本与更新」「出问题时导出诊断」） */
    private void buildSetAbout(android.widget.LinearLayout box, String statusJson) {
        String ver = "?";
        try { ver = getPackageManager().getPackageInfo(getPackageName(), 0).versionName; } catch (Throwable ignored) { }
        String pv = jStr(statusJson, "pv");
        String enc = jStr(statusJson, "encoder");
        String codec = jStr(statusJson, "codec");
        box.addView(setHead("版本"));
        box.addView(setNoteTxt("轻屏 原生播放器 " + ver
                + "\n服务端：" + (pv == null ? "-" : pv)
                + "\n编码：" + (enc == null ? "-" : enc) + " / " + (codec == null ? "-" : codec)
                + "\n设备：" + android.os.Build.MODEL + " · Android " + android.os.Build.VERSION.RELEASE));
        setItem(box, "关于（当前连接与画面详情）", new Runnable() { public void run() { try { dismissSettings(); } catch (Throwable ignored) { } showAbout(); } });
        setItem(box, "导出诊断（存到 App 私有目录）", new Runnable() { public void run() { exportDiagnose(); } });
        setItem(box, "返回网页版", new Runnable() { public void run() {
            try { dismissSettings(); } catch (Throwable ignored) { }
            explicitExit = true; finish();
        } });
        box.addView(setNoteTxt("版本更新、许可证、机器码在网页设置里（那边才能联网检查更新）。"));
    }

    /** 诊断导出：GET /diagnose 存到 App 私有目录（不需要存储权限），再把路径告诉用户。 */
    private void exportDiagnose() {
        setHud("原生播放器 · 正在导出诊断…");
        new Thread(new Runnable() {
            @Override public void run() {
                try {
                    String t = httpGet(joinHttp(base, "/diagnose") + "?k=" + enc(key), false);
                    java.io.File f = new java.io.File(getFilesDir(), "diagnose-" + System.currentTimeMillis() + ".txt");
                    java.io.FileOutputStream fo = new java.io.FileOutputStream(f);
                    fo.write((t == null ? "" : t).getBytes("UTF-8"));
                    fo.close();
                    final String msg = "已导出 " + Math.round(f.length() / 1024.0) + "KB →\n" + f.getAbsolutePath();
                    Log.i(TAG, "诊断导出 " + msg);
                    ui.post(new Runnable() { @Override public void run() { setHud("原生播放器 · " + msg.replace("\n", " ")); } });
                } catch (Throwable e) {
                    setHud("原生播放器 · 导出诊断失败：" + e);
                }
            }
        }, "diagnose").start();
    }

    private final android.app.Dialog[] dlgRef = new android.app.Dialog[1];

    /** 2026-11-19：按钮回归入口（adb：--es action xxx）。只由测试参数触发，正常启动不跑。 */
    private void runTestAction(String act) {
        // 2026-11-25：支持 "--es action a,b,c" 逗号分隔顺序执行（自检常要连着开捕获 + 切模式 + 打事件）
        try {
            if (act != null && act.indexOf(',') > 0) {
                final String[] parts = act.split(",");
                for (int i = 0; i < parts.length; i++) {
                    final String one = parts[i].trim();
                    if (one.length() == 0) continue;
                    ui.postDelayed(new Runnable() {
                        @Override public void run() { runTestAction(one); }
                    }, i * 400L);
                }
                return;
            }
        } catch (Throwable ignored) { }
        Log.i(TAG, "test-action " + act);
        try {
            switch (act) {
                case "about": showAbout(); break;
                case "cmd": showCommandDialog(); break;
                case "addr": showAddressDialog(); break;
                case "pip": enterMiniWindow(); break;
                case "desktop": showDesktopNow(); break;
                case "full": captureWholeScreen(); break;
                case "settings": openNativeSettings(); break;
                case "quality-crisp": setQualityTier(true); break;
                case "quality-smooth": setQualityTier(false); break;
                case "quality-auto": onSettingsPick(2); break;
                case "sources": showSourcesDialog(); break;
                case "keys": showKeysDialog(); break;
                case "clip-push": pushClipboardToPc(); break;
                case "clip-pull": pullClipboardFromPc(); break;
                case "reconnect": reconnectNow(); break;
                // 2026-11-23（P0 验证口）：人为让解码器停止取输出 = 复现"输出缓冲被卡住"的冻结现场，
                // 用来验证 freeze 判定 + codec 级重建**真的**能自己救回来（rebuild 会解除模拟）。
                case "freeze":
                    if (decoder != null) { decoder.simFreeze = true; Log.w(TAG, "test-action: 已注入解码器冻结（等看门狗重建）"); }
                    else setHud("原生播放器 · 解码器还没起来");
                    break;
                // 2026-11-25：`fill` 测试动作已废（铺满=cover 按网页版口径删掉，画面永远 contain）
                case "fill": setHud("原生播放器 · 画面已固定为「完整」（铺满按网页版口径已删）"); break;
                // 2026-11-24（外接鼠标自检）：这台机没有鼠标设备，用这两条直接打协议，
                // 服务端 /h264-status 的 inRecent / input.log 里能看到 ↓ 的 wheel / down / up，即"线通了"。
                case "wheel-test":
                    handleWheelAxes(-1f, 0f);   // 一格向上
                    handleWheelAxes(1f, 0f);    // 一格向下
                    setHud("原生播放器 · 已发 wheel d=-1/+1（看服务端 inRecent）");
                    break;
                case "mouse-test":
                    Log.i(TAG, "mouse-test: 直接发 right-down / right-up / middle-down / middle-up");
                    sendEvJson("{\"t\":\"down\",\"b\":1}"); sendEvJson("{\"t\":\"up\",\"b\":1}");
                    sendEvJson("{\"t\":\"down\",\"b\":2}"); sendEvJson("{\"t\":\"up\",\"b\":2}");
                    setHud("原生播放器 · 已发 right/middle 按下抬起");
                    break;
                case "mousecap": toggleMouseCapture(); break;
                // UI 自检：直接打开「更多」抽屉（点按路径容易被"打开即被同一次抬手关掉"干扰）
                case "sheet": openSheet(); break;
                case "sound": toggleAudio(); break;
                case "zoom-reset": resetZoom(); break;
                case "zoom-in": if (surfaceView != null) zoomViewAt(surfaceView.getWidth() / 2f, surfaceView.getHeight() / 2f, 1.25f); Log.i(TAG, "zoom-in → " + viewScale); break;
                case "zoom-out": if (surfaceView != null) zoomViewAt(surfaceView.getWidth() / 2f, surfaceView.getHeight() / 2f, 0.8f); Log.i(TAG, "zoom-out → " + viewScale); break;
                case "zoom-mode": setZoomMode(!zoomViewMode, true); break;
                case "quality-w": case "quality-f": case "quality-k": {
                    // 自检：--es action quality-w --es v 1920（不走对话框，直接按档位下发）
                    // 2026-11-25：fetchQualityCaps 是网络调用，**必须在后台线程**（第一版放主线程直接
                    // NetworkOnMainThreadException → 全 0 兜底 → 把 width 写成了运行中的 1728，污染了配置）
                    final int v = parseIntSafe(str(getIntent().getStringExtra("v")), 0);
                    final String act0 = act;
                    if (v > 0) new Thread(new Runnable() { @Override public void run() {
                        int[] cc = fetchQualityCaps();
                        int w0 = cc[3] > 0 ? cc[3] : streamW;
                        int f0 = cc[4] > 0 ? cc[4] : streamFps;
                        int k0 = cc[5] > 0 ? cc[5] : 30000;
                        if (act0.endsWith("-w")) postQualityManual(v, f0, k0, "分辨率 " + v);
                        else if (act0.endsWith("-f")) postQualityManual(w0, v, k0, "帧率 " + v);
                        else postQualityManual(w0, f0, v, "码率 " + (v / 1000) + "M");
                    } }, "q-test").start();
                    break;
                }
                case "quality-pin": pinQuality = !pinQuality; try { nativePrefs().edit().putBoolean("pinQuality", pinQuality).apply(); } catch (Throwable ignored) { } setHud("原生播放器 · 固定画质选择：" + (pinQuality ? "开（写进电脑配置）" : "关（只在本次生效）")); break;
                case "zoom-at": {
                    // 自检：以 (zx,zy) 为不动点放大 1.25，看 tx/ty 是否等于公式值
                    float zx = 0, zy = 0;
                    try { zx = Float.parseFloat(str(getIntent().getStringExtra("zx")).trim()); zy = Float.parseFloat(str(getIntent().getStringExtra("zy")).trim()); } catch (Throwable ignored) { }
                    zoomViewAt(zx, zy, 1.25f);
                    Log.i(TAG, "zoom-at (" + zx + "," + zy + ") → scale=" + viewScale + " tx=" + viewTx + " ty=" + viewTy
                            + " surf=" + (surfaceView == null ? 0 : surfaceView.getWidth()) + "x" + (surfaceView == null ? 0 : surfaceView.getHeight()));
                    break;
                }
                case "zoom-state": Log.i(TAG, "zoom-state scale=" + viewScale + " tx=" + viewTx + " ty=" + viewTy + " mode=" + (zoomViewMode ? "view" : "system") + " surf=" + (surfaceView == null ? 0 : surfaceView.getWidth()) + "x" + (surfaceView == null ? 0 : surfaceView.getHeight())); break;
                // 2026-11-24（光标显示自检）：adb 直接切模式/形状/大小/预测，不用手点设置面板。
                case "cursor-real": setCursorMode("real"); setHud("光标显示 → 系统真光标"); break;
                case "cursor-dot": setCursorMode("dot"); setHud("光标显示 → 圆点（跟手）"); break;
                case "cursor-shape": {
                    // `--es shape ring|dot|cross|arrow|square|custom` 直接指定（自检用），否则循环切换
                    String want = str(getIntent().getStringExtra("shape"));
                    if (want.length() > 0 && shapeOk(want)) {
                        dotShape = want; saveCursorPrefs();
                        setHud("原生播放器 · 光标形状：" + shapeName(want));
                    } else onSettingsPick(13);
                    break;
                }
                case "cursor-size": onSettingsPick(14); break;
                case "cursor-pred": onSettingsPick(15); break;
                case "cursor-state":
                    Log.i(TAG, "cursor-state mode=" + curMode + " shape=" + ("dot".equals(curMode) ? dotShape : cursorShape)
                            + " size=" + dotSize + " pred=" + predOn
                            + " srv=" + cursorCx + "," + cursorCy + " srvVis=" + curSrvVisible
                            + " local=" + locX + "," + locY + " localAge=" + (System.currentTimeMillis() - locAt)
                            + " draw=" + drawX + "," + drawY + " drawn=" + curSizeW + "x" + curSizeH
                            + " hxr=" + curHxr + " bmp=" + curCw + "x" + curCh
                            + " cap=" + capW + "x" + capH + " surf=" + (surfaceView == null ? 0 : surfaceView.getWidth())
                            + "x" + (surfaceView == null ? 0 : surfaceView.getHeight())
                            + " zoom=" + viewScale + " dens=" + den()
                            + " ov=" + (cursorView == null ? 0 : cursorView.getLeft()) + ","
                            + (surfaceView == null ? 0 : surfaceView.getLeft()) + ","
                            + (surfaceView == null ? 0 : surfaceView.getTop()));
                    break;
                // 无鼠标时的截图自检口：把圆点放在画面正中（只影响本地点，不改任何显示逻辑）
                case "dot-test": {
                    String ws = str(getIntent().getStringExtra("shape"));
                    if (ws.length() > 0 && shapeOk(ws)) { dotShape = ws; saveCursorPrefs(); }
                    String zs = str(getIntent().getStringExtra("size"));
                    if (zs.length() > 0) {
                        try { dotSize = Math.max(6, Math.min(24, Integer.parseInt(zs.trim()))); saveCursorPrefs(); }
                        catch (Throwable ignored) { }
                    }
                    setCursorMode("dot");
                    if (surfaceView != null && cursorView != null) {
                        dotX = surfaceView.getLeft() + surfaceView.getWidth() / 2f;
                        dotY = surfaceView.getTop() + surfaceView.getHeight() / 2f;
                        dotAt = System.currentTimeMillis();
                        cursorView.postInvalidateOnAnimation();
                    }
                    setHud("光标显示 → 圆点 " + dotShape + "@" + dotSize + "（放在画面中心供截图）");
                    break;
                }
                case "zoom-2": viewScale = 2f; viewTx = 0; viewTy = 0; applyZoom(); setHud("缩放 2.0×（测试）"); break;
                case "mouse-synth": {
                    // 2026-11-25（自检）：不接鼠标也能验"一次点击只发一次"——
                    // 先模拟触摸那条（SOURCE_MOUSE 的 ACTION_DOWN，应当只发 move、不发按钮），
                    // 再模拟通用运动那条（BUTTON_PRESS/RELEASE，应当发 down/up b:0 各一次）。
                    // 判据看 input.log：整段只应出现 1 条 move + 1 条 down b:0 + 1 条 up b:0。
                    try {
                        long t = android.os.SystemClock.uptimeMillis();
                        MotionEvent d = MotionEvent.obtain(t, t, MotionEvent.ACTION_DOWN, 600, 500, 0);
                        d.setSource(android.view.InputDevice.SOURCE_MOUSE);
                        if (surfaceView != null) surfaceView.dispatchTouchEvent(d);
                        d.recycle();
                        MotionEvent p = MotionEvent.obtain(t, t + 10, MotionEvent.ACTION_BUTTON_PRESS, 600, 500, 0);
                        p.setSource(android.view.InputDevice.SOURCE_MOUSE);
                        onGenericMotionEvent(p);
                        p.recycle();
                        MotionEvent u = MotionEvent.obtain(t, t + 20, MotionEvent.ACTION_BUTTON_RELEASE, 600, 500, 0);
                        u.setSource(android.view.InputDevice.SOURCE_MOUSE);
                        onGenericMotionEvent(u);
                        u.recycle();
                        setHud("mouse-synth：已注入 触摸DOWN + BUTTON_PRESS/RELEASE（看 input.log 应各 1 条）");
                        Log.i(TAG, "mouse-synth 完成");
                    } catch (Throwable e) { Log.w(TAG, "mouse-synth: " + e); }
                    break;
                }
                // 2026-11-25（hover 坐标等价性自检，没鼠标也能验）：`--es hx 600 --es hy 500`
                // 走的是 hover 那条换算（toViewLocal），日志里给它算出的采集坐标；
                // 再在同一个屏幕点 `input tap` 一次，两者的 capture 坐标必须一致（= 没有"飞一下"）。
                case "hover-probe": {
                    float hx = 0, hy = 0;
                    try {
                        hx = Float.parseFloat(str(getIntent().getStringExtra("hx")).trim());
                        hy = Float.parseFloat(str(getIntent().getStringExtra("hy")).trim());
                    } catch (Throwable ignored) { }
                    float[] lc = toViewLocal(hx, hy);
                    Log.i(TAG, "hover-probe raw=(" + Math.round(hx) + "," + Math.round(hy) + ")"
                            + " zoom=" + viewScale + " surfLeft/Top=" + (surfaceView == null ? "?" : surfaceView.getLeft() + "/" + surfaceView.getTop())
                            + " → local=(" + Math.round(lc[0]) + "," + Math.round(lc[1]) + ")"
                            + " → capture=(" + mapX(lc[0]) + "," + mapY(lc[1]) + ")");
                    break;
                }
                case "fit-width": onSettingsPick(17); break;   // 按宽送流开关（A/B 用）
                // 2026-11-25（键盘/文字自检）：一条走按键通道（单 ASCII），一条走 text 通道（中文）。
                // 判据看 C:\Program Files\PhoneAccessInput\input.log：应出现 {"t":"key","vk":65,..} 与 {"t":"text","s":"你好"}
                case "text-test":
                    sendTextToPc("a");
                    sendTextToPc("你好");
                    break;
                case "key-test":
                    Log.i(TAG, "key-test: 直接发 A down/up（vk=65）");
                    sendKey(0x41, true); sendKey(0x41, false);
                    break;
                case "control-off": setControlOn(false, true); break;
                case "control-on": setControlOn(true, true); break;
                case "control-toggle": toggleControlOn(); break;
                // 2026-11-25（弱网音频自检）：这两条平时只有真卡才会走到
                case "audio-stat": Log.i(TAG, "audiostream " + (audio == null ? "no player" : audio.stat())); break;
                case "audio-skip-test": if (audio != null) audio.testSkip(); break;
                case "audio-stale-test": if (audio != null) audio.testStale(); break;
                // 2026-11-25（#2/#3 自检）：捕获模式开关、右键语义、右键物理事件序列
                case "capture": toggleMouseCapture(); break;
                case "right-mode": onSettingsPick(18); break;
                case "right-test":
                    Log.i(TAG, "right-test：模拟 4 次物理按下（开关式=翻转两次，结束时必须是「松开」）");
                    for (int i = 0; i < 4; i++) {
                        onRightButtonPhysical(true);
                        onRightButtonPhysical(false);
                        Log.i(TAG, "right-test[" + i + "] gameRightHeld=" + gameRightHeld
                                + " mode=" + (gameRightToggle ? "toggle" : "hold") + " cap=" + mouseCapture);
                    }
                    releaseGameRight("right-test 收尾");
                    break;
                // 2026-11-25（按宽推送自检）：把"面板 / 窗口 / 桌面比例 / 可显示宽 / 预算 / 最终请求"一次打全
                case "quality-state": {
                    int pw = 0, ph = 0;
                    try {
                        android.util.DisplayMetrics dm = new android.util.DisplayMetrics();
                        android.view.WindowManager wm = (android.view.WindowManager) getSystemService(WINDOW_SERVICE);
                        if (wm != null) {
                            try { wm.getDefaultDisplay().getRealMetrics(dm); } catch (Throwable e) { wm.getDefaultDisplay().getMetrics(dm); }
                            pw = Math.max(dm.widthPixels, dm.heightPixels);
                            ph = Math.min(dm.widthPixels, dm.heightPixels);
                        }
                    } catch (Throwable ignored) { }
                    int dcw = displayCapW();
                    int base = (fitWidth && dcw > 0 && dcw < pw) ? dcw : pw;
                    int[] tier = chooseAutoTier(base);
                    int th = estStreamH(tier[0]);
                    Log.i(TAG, "quality-state fitWidth=" + fitWidth + " panel=" + pw + "x" + ph
                            + " root=" + rootW + "x" + rootH
                            + " aspect=" + String.format(java.util.Locale.US, "%.3f", deskAspect)
                            + " displayCapW=" + dcw + " budget=" + (pixBudget() / 1000000L) + "Msps"
                            + " panelMaxHz=" + panelMaxHz() + " targetFps=" + targetFpsOf(lastQualityJson)
                            + " → 请求 " + tier[0] + "x" + th + "@" + tier[1]
                            + "（" + ((long) tier[0] * th * tier[1] / 1000000L) + " Mpix/s）"
                            + " 当前流 " + streamW + "x" + streamH + "@" + streamFps
                            + " surf=" + (surfaceView == null ? 0 : surfaceView.getWidth())
                            + "x" + (surfaceView == null ? 0 : surfaceView.getHeight()));
                    break;
                }
                case "cursor-img-clear":
                    try { java.io.File f = cursorImgFile(); if (f.exists()) f.delete(); } catch (Throwable ignored) { }
                    dotCustomImg = null;
                    if ("custom".equals(dotShape)) dotShape = "dot";
                    saveCursorPrefs();
                    setHud("已清掉自定义光标图片");
                    break;
                // 自检用：生成一张测试图存成"自定义光标"，验证③自定义图片整条路（存盘/解码/缩放/贴图）
                case "cursor-img-test": {
                    Bitmap tb = Bitmap.createBitmap(64, 64, Bitmap.Config.ARGB_8888);
                    Canvas cc = new Canvas(tb);
                    Paint pp = new Paint(Paint.ANTI_ALIAS_FLAG);
                    pp.setStyle(Paint.Style.FILL); pp.setColor(0xFFFF00FF);
                    cc.drawCircle(32, 32, 30, pp);
                    pp.setStyle(Paint.Style.STROKE); pp.setStrokeWidth(6); pp.setColor(0xFFFFFFFF);
                    cc.drawLine(12, 12, 52, 52, pp);
                    cc.drawLine(52, 12, 12, 52, pp);
                    java.io.FileOutputStream fo = new java.io.FileOutputStream(cursorImgFile());
                    tb.compress(Bitmap.CompressFormat.PNG, 100, fo);
                    fo.close();
                    dotCustomImg = tb;
                    dotShape = "custom";
                    setCursorMode("dot");
                    if (surfaceView != null && cursorView != null) {
                        dotX = surfaceView.getLeft() + surfaceView.getWidth() / 2f;
                        dotY = surfaceView.getTop() + surfaceView.getHeight() / 2f;
                        dotAt = System.currentTimeMillis();
                        cursorView.postInvalidateOnAnimation();
                    }
                    setHud("光标 → 自定义图片（测试图已生成并落盘）");
                    break;
                }
                default: setHud("原生播放器 · 未知测试动作 " + act); break;
            }
        } catch (Throwable e) {
            Log.e(TAG, "test-action " + act + " 失败: " + e);
        }
    }

    private void onSettingsPick(int idx) {
        switch (idx) {
            case 0: setQualityTier(true); break;
            case 1: setQualityTier(false); break;
            case 2: {
                // 2026-11-19（实测修正）：服务端的 `auto:true` 只是**把请求值按设备上限夹**，
                // 自己不会挑宽度 —— 只发 {auto:true} 什么也不会变（第一次就是这么点的，白点了）。
                // 正确做法：按"这台电脑的上限"申请，再让服务端按**本机的档位记忆**夹下来。
                new Thread(new Runnable() { @Override public void run() {
                    int[] c = fetchQualityCaps();
                    int hardW = c[0] > 0 ? c[0] : 2560;
                    int memW = 0, memF = 0, memK = 0;
                    try {
                        memW = getSharedPreferences("pa-native", MODE_PRIVATE).getInt("goodW", 0);
                        memF = getSharedPreferences("pa-native", MODE_PRIVATE).getInt("goodF", 0);
                        memK = getSharedPreferences("pa-native", MODE_PRIVATE).getInt("goodK", 0);
                    } catch (Throwable ignored) { }
                    // 有"跑稳过"的记忆就用它（这才是"按这台设备收敛"），没有才退回产品上限让服务端夹
                    int w = memW > 0 ? Math.min(memW, hardW) : hardW;
                    int hr = 90;
                    try { hr = Math.round(getDisplay() == null ? 90f : getDisplay().getRefreshRate()); } catch (Throwable ignored) { }
                    int f = memF > 0 ? Math.min(memF, c[1] > 0 ? c[1] : memF) : (c[1] > 0 ? Math.min(c[1], Math.max(60, hr)) : Math.max(60, hr));
                    // 码率**绝不**用产品上限（100M 会吐出 1.1MB 关键帧 → 队头阻塞 → 黑屏）。
                    // 有记忆用记忆，否则封在 30M（今天在这条链路上稳定的量级）。
                    int k = memK > 0 ? Math.min(memK, 50000) : Math.min(c[2] > 0 ? c[2] : 30000, 30000);
                    try {
                        String url = joinHttp(base, "/h264-quality") + "?k=" + enc(key);
                        String r = httpPostBody(url, "{\"client\":\"" + client + "\",\"width\":" + w + ",\"fps\":" + f
                                + ",\"kbps\":" + k + screenAspectJson() + ",\"auto\":true,\"persist\":false}", false);
                        setHud("原生播放器 · 已切到自动档：" + jNum(r, "width") + "×" + jNum(r, "fps")
                                + " " + (jNum(r, "kbps") / 1000) + "M");
                    } catch (Throwable e) { setHud("原生播放器 · 切自动失败：" + e.getMessage()); }
                } }, "auto").start();
                break;
            }
            case 3: pickQualityWidth(); break;
            case 4: pickQualityFps(); break;
            case 5: pickQualityKbps(); break;
            case 6: toggleAudio(); break;
            case 7: setHud("原生播放器 · 画面固定「完整」（铺满已按网页版口径删除）"); break;
            case 8: resetZoom(); setHud("原生播放器 · 缩放已复位（1:1）"); break;
            case 9: showAddressDialog(); break;
            case 10: showAbout(); break;
            case 11: openWebSettings(); break;
            // ---- 2026-11-24：光标显示（页面「设置 → 个性化 → 光标显示」的四项搬到原生）----
            case 12: {
                setCursorMode("dot".equals(curMode) ? "real" : "dot");
                setHud("原生播放器 · 光标显示：" + ("dot".equals(curMode) ? "圆点（跟手）" : "系统真光标"));
                break;
            }
            case 13: {
                if (!"dot".equals(curMode)) { setHud("原生播放器 · 先在上一项切到「圆点」再选形状"); break; }
                int i = 0;
                for (int k = 0; k < CUR_SHAPE_KEYS.length; k++) if (CUR_SHAPE_KEYS[k].equals(dotShape)) i = k;
                dotShape = CUR_SHAPE_KEYS[(i + 1) % CUR_SHAPE_KEYS.length];
                if ("custom".equals(dotShape) && dotCustomImg == null) {
                    setHud("原生播放器 · 形状=自定义，但还没导入图片（会先画圆点）→ 用最后一项导入");
                } else {
                    setHud("原生播放器 · 光标形状：" + shapeName(dotShape));
                }
                saveCursorPrefs();
                if (cursorView != null) cursorView.postInvalidateOnAnimation();
                break;
            }
            case 14: {
                dotSize = dotSize >= 24 ? 6 : dotSize + 2;
                saveCursorPrefs();
                setHud("原生播放器 · 光标大小：" + dotSize + "（6~24）");
                if (cursorView != null) cursorView.postInvalidateOnAnimation();
                break;
            }
            case 15: {
                predOn = !predOn;
                saveCursorPrefs();
                setHud("原生播放器 · 光标预测：" + (predOn ? "开（捕获模式本地外推 + 误差校正）" : "关（默认，以电脑回传为准）"));
                break;
            }
            case 16: pickCursorImage(); break;
            // 2026-11-25：按宽送流开关（改完直接重连一次让它生效；可随时切回"按面板宽"）
            case 17: {
                fitWidth = !fitWidth;
                try { nativePrefs().edit().putBoolean("fitWidth", fitWidth).apply(); } catch (Throwable ignored) { }
                setHud("原生播放器 · 按宽送流：" + (fitWidth ? "开（只送画面能占到的 " + displayCapW() + " 宽）"
                        : "关（按面板宽要，缩放看细节更清楚但多送 30%+）"));
                Log.i(TAG, "fitWidth=" + fitWidth + " displayCapW=" + displayCapW()
                        + " panel=" + Math.max(rootW, rootH) + " root=" + rootW + "x" + rootH
                        + " aspect=" + deskAspect);
                ui.postDelayed(new Runnable() {
                    @Override public void run() { reconnectNow(); }
                }, 600);
                break;
            }
            case 18: {
                gameRightToggle = !gameRightToggle;
                try { nativePrefs().edit().putString("gameRight", gameRightToggle ? "toggle" : "hold").apply(); } catch (Throwable ignored) { }
                setHud("原生播放器 · 游戏右键：" + (gameRightToggle
                        ? "开关（点一下保持，适合边瞄准边开火）—— 记得再点一下松开"
                        : "按住（按下开镜、松开结束）"));
                Log.i(TAG, "gameRight=" + (gameRightToggle ? "toggle" : "hold") + "（只在鼠标捕获模式下生效）");
                break;
            }
            case 19: {
                pinQuality = !pinQuality;
                try { nativePrefs().edit().putBoolean("pinQuality", pinQuality).apply(); } catch (Throwable ignored) { }
                setHud("原生播放器 · 固定画质选择：" + (pinQuality ? "开（手选的档位写进电脑配置，下次打开还生效）" : "关（只在本次生效，不动电脑配置）"));
                break;
            }
            default: break;
        }
    }

    /** 网页设置（套餐/许可证/设备信息都在那边）。用系统浏览器打开，不再把播放器踢掉。 */
    private void openWebSettings() {
        try {
            String u = joinHttp(base, "/") + "?k=" + enc(key) + "#settings";
            android.content.Intent it = new android.content.Intent(android.content.Intent.ACTION_VIEW, android.net.Uri.parse(u));
            it.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(it);
            setHud("原生播放器 · 已在浏览器打开网页设置");
        } catch (Throwable e) {
            setHud("原生播放器 · 打不开浏览器：" + e);
        }
    }

    // ---------------- 来源选择（显示器 / 窗口）· 2026-11-19 补齐网页端已有能力 ----------------

    private void showSourcesDialog() {
        closeSheet();
        setHud("原生播放器 · 正在读取来源列表…");
        new Thread(new Runnable() {
            @Override public void run() {
                String r = null;
                try {
                    String url = joinHttp(base, "/sources") + "?k=" + enc(key);
                    try { r = httpGet(url, false); }
                    catch (Throwable e1) {
                        if (base.toLowerCase().startsWith("wss") && isPrivateHost(hostOf(base))) r = httpGet(url, true);
                        else throw e1;
                    }
                } catch (Throwable e) {
                    setHud("原生播放器 · 读取来源失败：" + e.getMessage());
                    return;
                }
                final java.util.List<String> labels = new java.util.ArrayList<>();
                final java.util.List<String> bodies = new java.util.ArrayList<>();
                labels.add("全部屏幕（整个桌面）");
                bodies.add("{\"window\":0}");
                int mon = 0, win = 0;
                try {
                    java.util.regex.Matcher m = java.util.regex.Pattern
                            .compile("\"i\"\\s*:\\s*(\\d+)\\s*,\\s*\"x\"\\s*:\\s*-?\\d+\\s*,\\s*\"y\"\\s*:\\s*-?\\d+\\s*,\\s*\"w\"\\s*:\\s*(\\d+)\\s*,\\s*\"h\"\\s*:\\s*(\\d+)")
                            .matcher(r == null ? "" : r);
                    while (m.find() && mon < 8) {
                        mon++;
                        labels.add("显示器 " + m.group(1) + "（" + m.group(2) + "×" + m.group(3) + "）");
                        bodies.add("{\"monitor\":" + m.group(1) + "}");
                    }
                } catch (Throwable ignored) { }
                try {
                    java.util.regex.Matcher m = java.util.regex.Pattern
                            .compile("\"id\"\\s*:\\s*(\\d+)\\s*,\\s*\"title\"\\s*:\\s*\"([^\"]{0,60})\"")
                            .matcher(r == null ? "" : r);
                    while (m.find() && win < 20) {
                        win++;
                        labels.add(m.group(2));
                        bodies.add("{\"window\":" + m.group(1) + "}");
                    }
                } catch (Throwable ignored) { }
                final int nMon = mon, nWin = win;
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        final String[] arr = labels.toArray(new String[0]);
                        new android.app.AlertDialog.Builder(NativePlayerActivity.this)
                                .setTitle("选择显示来源（显示器 " + nMon + " · 窗口 " + nWin + "）")
                                .setItems(arr, new android.content.DialogInterface.OnClickListener() {
                                    @Override public void onClick(android.content.DialogInterface d, int which) {
                                        callApiPost("/mode", bodies.get(which));
                                        setHud("原生播放器 · 已切换来源：" + arr[which]);
                                    }
                                })
                                .setNegativeButton("取消", null)
                                .show();
                    }
                });
            }
        }, "sources").start();
    }

    // ---------------- 键盘虚拟键（退格 / 回车 / Esc / Tab / 方向键 / Ctrl+Z）· 2026-11-19 补齐 ----------------

    /** 与网页端同一个协议：{t:'key', vk, down}（网页端 keyBtnDown → queueKey）。 */
    private void sendVk(int vk, int down) {
        sendEvJson("{\"t\":\"key\",\"vk\":" + vk + ",\"down\":" + down + "}");
    }

    private void sendVkTap(int vk) {
        sendVk(vk, 1);
        sendVk(vk, 0);
        setHud("原生播放器 · 已发送按键 " + vk);
    }

    private void showKeysDialog() {
        closeSheet();
        try {
            final int[] vks = {8, 46, 13, 27, 9, 37, 38, 40, 39};
            final String[] names = {"退格", "删除", "回车", "Esc", "Tab", "←", "↑", "↓", "→"};
            android.widget.GridLayout g = new android.widget.GridLayout(this);
            g.setColumnCount(3);
            g.setPadding(dp(10), dp(6), dp(10), dp(2));
            for (int i = 0; i < vks.length; i++) {
                final int vk = vks[i];
                android.widget.Button b = new android.widget.Button(this);
                b.setText(names[i]);
                b.setAllCaps(false);
                b.setTextSize(14f);
                b.setOnClickListener(new View.OnClickListener() {
                    @Override public void onClick(View v) { sendVkTap(vk); }
                });
                android.widget.GridLayout.LayoutParams lp = new android.widget.GridLayout.LayoutParams();
                lp.width = 0;
                lp.columnSpec = android.widget.GridLayout.spec(android.widget.GridLayout.UNDEFINED, 1f);
                lp.setMargins(dp(3), dp(3), dp(3), dp(3));
                g.addView(b, lp);
            }
            android.widget.Button undo = new android.widget.Button(this);
            undo.setText("撤销（Ctrl+Z）");
            undo.setAllCaps(false);
            undo.setTextSize(14f);
            undo.setOnClickListener(new View.OnClickListener() {
                @Override public void onClick(View v) {
                    // 组合键必须按顺序发：Ctrl 下 → Z 下/上 → Ctrl 上
                    sendVk(17, 1); sendVk(90, 1); sendVk(90, 0); sendVk(17, 0);
                    setHud("原生播放器 · 已发送 Ctrl+Z");
                }
            });
            android.widget.LinearLayout box = new android.widget.LinearLayout(this);
            box.setOrientation(android.widget.LinearLayout.VERTICAL);
            box.addView(g);
            android.widget.LinearLayout.LayoutParams ulp = new android.widget.LinearLayout.LayoutParams(
                    android.widget.LinearLayout.LayoutParams.MATCH_PARENT, android.widget.LinearLayout.LayoutParams.WRAP_CONTENT);
            ulp.setMargins(dp(13), dp(0), dp(13), dp(8));
            box.addView(undo, ulp);
            new android.app.AlertDialog.Builder(this)
                    .setTitle("键盘快捷键")
                    .setView(box)
                    .setNegativeButton("关闭", null)
                    .show();
        } catch (Throwable e) {
            setHud("原生播放器 · 快捷键面板失败：" + e);
        }
    }

    /** 2026-11-19（A 方案·设备多样）：把本机**真实屏幕比例**报给服务端，让它按这个比例出流。 */
    private String screenAspectJson() {
        try {
            android.util.DisplayMetrics dm = new android.util.DisplayMetrics();
            android.view.WindowManager wm = (android.view.WindowManager) getSystemService(WINDOW_SERVICE);
            if (wm == null) return "";
            try { wm.getDefaultDisplay().getRealMetrics(dm); } catch (Throwable e) { wm.getDefaultDisplay().getMetrics(dm); }
            int w = dm.widthPixels, h = dm.heightPixels;
            if (w < 200 || h < 200) return "";
            return ",\"vw\":" + w + ",\"vh\":" + h;
        } catch (Throwable e) { return ""; }
    }

    /**
     * 2026-11-19（用户现场："开设备又是 2 路"）：把**这台设备真实的解码能力**报给服务端。
     * 为什么必须有：以前 App 的 client 档案 cap 是早期启发式留下的 2048（从来自报过），
     * 主路被推到 2560 时 `2048 < 容差 2355` → 被判"低档"直接扔进第二路 —— 设备明明没问题。
     * 现在每次选路/调档都带上真实屏幕尺寸与刷新率，服务端就用"设备自报"而不是陈旧记忆。
     */
    /**
     * 2026-11-23（P0：自动档对齐 · 必须先改这里，否则后面怎么请求都白搭）：
     * 原来 hz 用的是 `getRefreshRate()` = **当前模式**的刷新率。这台手机当前是 60Hz 档，
     * 于是我们自报 `max.f=60 / hz=60` → 服务端 `devProfCapFromDevCap` 把设备上限记成 **60fps**
     * → 自动档永远拿不到 120（replan 只降不升，再也回不去）。而这块面板实际支持到 165Hz。
     * 现在报**面板最高刷新率**（能力，不是当前模式）+ 标准帧率档（与服务端 fpsForHz 同一套台阶）。
     */
    private String screenCapJson() {
        try {
            android.util.DisplayMetrics dm = new android.util.DisplayMetrics();
            android.view.WindowManager wm = (android.view.WindowManager) getSystemService(WINDOW_SERVICE);
            if (wm == null) return "";
            try { wm.getDefaultDisplay().getRealMetrics(dm); } catch (Throwable e) { wm.getDefaultDisplay().getMetrics(dm); }
            int w = dm.widthPixels, h = dm.heightPixels;
            if (w < 200 || h < 200) return "";
            int hz = panelMaxHz();
            int f = tierFpsForHz(hz);
            return ",\"devCap\":{\"w\":" + w + ",\"h\":" + h + ",\"fps\":" + f + ",\"hz\":" + hz
                    + ",\"max\":{\"w\":" + w + ",\"h\":" + h + ",\"f\":" + f + ",\"hz\":" + hz + "}}";
        } catch (Throwable e) { return ""; }
    }

    /** 面板支持的最高刷新率（只算与当前物理分辨率相同的模式），拿不到就退回当前刷新率。 */
    private int panelMaxHz() {
        int hz = 0;
        try {
            android.view.Display d = getWindowManager().getDefaultDisplay();
            android.view.Display.Mode cur = d.getMode();
            int pw = cur.getPhysicalWidth(), ph = cur.getPhysicalHeight();
            for (android.view.Display.Mode m : d.getSupportedModes()) {
                if (m.getPhysicalWidth() != pw || m.getPhysicalHeight() != ph) continue;   // 别把"换分辨率"的档算进来
                float r = m.getRefreshRate();
                if (r > hz) hz = Math.round(r);
            }
            if (hz <= 0) { float r = d.getRefreshRate(); if (r > 1) hz = Math.round(r); }
        } catch (Throwable ignored) { }
        return hz > 0 ? hz : 60;
    }

    /** 刷新率 → 标准帧率档（与服务端 `fpsForHz` 同一套台阶，否则两边会互相压）。 */
    private static int tierFpsForHz(int hz) {
        if (hz >= 100) return 120;
        if (hz >= 70) return 90;
        if (hz >= 48) return 60;
        return 30;
    }

    private void reconnectNow() {
        try {
            // 2026-11-19：重新连接 = 重新问一次"我该走哪一路"（别的设备可能已经来了/走了，
            // 主路宽度可能变了，所以缓存不能一直用）。
            chosenStream = 0;
            chosenCodec = null;
            Surface s = surfaceView == null ? null : surfaceView.getHolder().getSurface();
            if (s != null && s.isValid()) startStream(s);
        } catch (Throwable ignored) { }
        showBar();
    }

    // 2026-11-25（按网页版口径**删除「铺满/cover」**）：
    //   `app/page.mjs:6737 paFitMode()` 恒为 contain，注释是用户 2026-11-19 的原话
    //   「不要铺满了，要全屏就得了… 画面永远 contain：完整、不裁、不变形」。
    //   真机截图对比过：cover 会裁掉桌面**第一排图标**和**整条任务栏**（上下各裁 ~182 桌面 px），
    //   同时还要多编多解 67% 像素（2238×1399 vs 1728×1080），屏幕上却看不见 —— 纯负收益。
    //   所以 fillMode / setFillMode / displayCapW 里的 cover 分支全部删除，画面永远完整。

    private Button makeBarButton(String text, View.OnClickListener cb) {
        Button b = new Button(this);
        b.setText(text);
        b.setTextSize(14f);
        b.setTextColor(C_TX);
        b.setAllCaps(false);
        b.setBackground(btnBg(12));
        try { b.setStateListAnimator(null); } catch (Throwable ignored) { }
        b.setMinWidth(0);
        b.setMinimumWidth(0);
        b.setMinHeight(0);
        b.setMinimumHeight(0);
        b.setPadding(dp(22), dp(8), dp(22), dp(8));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        lp.setMargins(dp(6), 0, dp(6), 0);
        b.setLayoutParams(lp);
        b.setOnClickListener(cb);
        return b;
    }

    private final Runnable hideBar = new Runnable() {
        @Override public void run() {
            if (bar != null) bar.setVisibility(View.GONE);
            if (hud != null) hud.setVisibility(View.GONE);
            if (handle != null) handle.setVisibility(View.VISIBLE);
        }
    };

    // 2026-11-18（用户："不用过几秒自动收起，点一下窗口外的屏幕就可以了"）：
    // 去掉 3 秒自动隐藏。现在只有两种收起方式：点画面、或点把手本身。
    private void showBar() {
        if (bar != null) bar.setVisibility(View.VISIBLE);
        if (hud != null) hud.setVisibility(View.VISIBLE);
        if (handle != null) handle.setVisibility(View.GONE);
        ui.removeCallbacks(hideBar);
    }

    /** 收起工具排（点画面/点把手都会走这里）。 */
    private void hideBarNow() {
        ui.removeCallbacks(hideBar);
        hideBar.run();
    }

    /** "设置"：带着结果回 WebView，由 MainActivity 点一下页面右上角的齿轮（画质/设置都在那儿）。 */
    private void finishToSettings() {
        explicitExit = true;   // 主动去设置：回来后不要被自动拉回播放器
        try { setResult(RESULT_OK, new android.content.Intent().putExtra("action", "settings")); } catch (Throwable ignored) { }
        finish();
    }

    // ---------------- 采集分辨率（触屏坐标的正确参照系） ----------------

    /**
     * 2026-11-18（触屏不准，比例 0.75）：服务端 input.exe 的 move 是**绝对桌面坐标**，
     * 而页面那边（toScreen）用的参照系是"采集矩形"（显示器/窗口的物理矩形）。
     * 我们只拿到流尺寸时算出来的坐标只有正确值的 75%（1920/2560）。
     * 这里问服务端要一次 maxCapture（物理采集宽），采集高按流的宽高比反算。
     */
    private void fetchCaptureSpace() {
        Thread t = new Thread(new Runnable() {
            @Override public void run() {
                String url = joinHttp(base, "/h264-quality?k=" + enc(key) + "&client=" + enc(client));
                String body = null;
                String err = "";
                try {
                    body = httpGet(url, false);
                } catch (Throwable e1) {
                    err = String.valueOf(e1.getMessage());
                    // 局域网自签证书：第一次握手必失败。只对私有地址放宽一次，
                    // 而且这条请求只是"读采集宽"，不带任何可写指令（画质变更走 POST，不在这里）。
                    try {
                        if (base.toLowerCase().startsWith("wss") && isPrivateHost(hostOf(base))) {
                            body = httpGet(url, true);
                            err = "";
                        }
                    } catch (Throwable e2) {
                        err = err + " / " + String.valueOf(e2.getMessage());
                    }
                }
                int w = 0;
                if (body != null) w = jInt(body, "maxCapture");
                if (w > 0) {
                    serverCapW = w;
                    applyCaptureSpace();
                } else {
                    Log.w(TAG, "采集分辨率未知（" + err + "）→ 坐标按流尺寸算，触屏会偏小");
                }
            }
        }, "cap-space");
        t.setDaemon(true);
        t.start();
    }

    /** serverCapW + 流尺寸 → 采集坐标系（capW × capH）。init 还没到就先不算，等 init 再算一次。 */
    private void applyCaptureSpace() {
        int cw = serverCapW;
        int sw = streamW, sh = streamH;
        if (cw <= 0) return;
        int ch = (sw > 0 && sh > 0) ? Math.round(cw * (float) sh / sw) : 0;
        capW = cw;
        capH = ch;
        if (ch > 0) {
            // 采集坐标系的比例 = 桌面比例（displayCapW 用它算"画面能占多宽"）
            deskAspect = (float) cw / (float) ch;
            Log.i(TAG, "采集坐标系 " + cw + "x" + ch + "（流 " + sw + "x" + sh + "，桌面比例 "
                    + String.format(java.util.Locale.US, "%.3f", deskAspect) + "）");
        }
    }

    private static String httpGet(String url, boolean insecureTls) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(4000);
        c.setReadTimeout(4000);
        c.setRequestProperty("accept", "application/json");
        if (insecureTls && c instanceof javax.net.ssl.HttpsURLConnection) {
            javax.net.ssl.HttpsURLConnection h = (javax.net.ssl.HttpsURLConnection) c;
            SSLContext ctx = SSLContext.getInstance("TLS");
            ctx.init(null, new TrustManager[] { new AllowAllTrust() }, new SecureRandom());
            h.setSSLSocketFactory(ctx.getSocketFactory());
            h.setHostnameVerifier(new AllowAllHost());
        }
        int code = c.getResponseCode();
        InputStream in = code >= 400 ? c.getErrorStream() : c.getInputStream();
        ByteArrayOutputStream b = new ByteArrayOutputStream();
        if (in != null) {
            byte[] buf = new byte[4096];
            int n;
            while ((n = in.read(buf)) > 0) b.write(buf, 0, n);
            try { in.close(); } catch (Throwable ignored) { }
        }
        try { c.disconnect(); } catch (Throwable ignored) { }
        if (code != 200) throw new IllegalStateException("http " + code);
        return new String(b.toByteArray(), "UTF-8");
    }

    static final class AllowAllTrust implements X509TrustManager {
        @Override public void checkClientTrusted(X509Certificate[] c, String a) { }
        @Override public void checkServerTrusted(X509Certificate[] c, String a) { }
        @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
    }

    static final class AllowAllHost implements HostnameVerifier {
        @Override public boolean verify(String h, SSLSession s) { return true; }
    }

    /**
     * 按视频宽高比自适应的 SurfaceView（居中 letterbox）。
     * 父容器给多大不一定用多大 —— 多出来的部分留黑边，别把 1920x1200 拉成 1.63。
     */
    static final class VideoSurface extends SurfaceView {
        /** 2026-11-24（外接鼠标·捕获模式）：指针捕获的事件只到 View，得从这里转回 Activity。 */
        interface PointerSink { boolean onCapturedPointer(android.view.MotionEvent ev); }
        private PointerSink pointerSink;
        void setPointerSink(PointerSink s) { pointerSink = s; }
        @Override public boolean onCapturedPointerEvent(android.view.MotionEvent ev) {
            try { if (pointerSink != null) return pointerSink.onCapturedPointer(ev); } catch (Throwable ignored) { }
            return super.onCapturedPointerEvent(ev);
        }
        private volatile int vw = 0, vh = 0;

        VideoSurface(android.content.Context c) { super(c); }

        void setVideoSize(int w, int h) {
            if (w <= 0 || h <= 0) return;
            if (w == vw && h == vh) return;
            vw = w; vh = h;
            try {
                post(new Runnable() {
                    @Override public void run() { requestLayout(); }
                });
            } catch (Throwable ignored) { }
        }

        @Override protected void onMeasure(int ws, int hs) {
            int availW = MeasureSpec.getSize(ws);
            int availH = MeasureSpec.getSize(hs);
            int mw = vw, mh = vh;
            if (mw > 0 && mh > 0 && availW > 0 && availH > 0) {
                // 2026-11-25：**只做 contain**（min）—— 与页面 `paFitMode()` 恒 contain 一致；
                // cover 会把桌面上下沿裁掉（第一排图标/任务栏），已按 2026-11-19 的决策删除。
                float s = Math.min((float) availW / mw, (float) availH / mh);
                int w = Math.max(1, Math.round(mw * s));
                int h = Math.max(1, Math.round(mh * s));
                setMeasuredDimension(w, h);
                return;
            }
            super.onMeasure(ws, hs);
        }
    }

    // ---------------- 常驻辅助通道（输入/音频） ----------------
    private synchronized void startAux() {
        try {
            if (inputWs == null) {
                String inUrl = joinWs(base, "/ws-input") + "?k=" + enc(key) + "&client=" + enc(client) + "&stream=1";
                inputWs = new InputClient(inUrl);
                inputWs.start();
            }
        } catch (Throwable e) { Log.w(TAG, "input start: " + e); }
        try { startAudio(); } catch (Throwable e) { Log.w(TAG, "audio start: " + e); }
    }

    // 2026-11-19（真机实测）：音频要能单独关。切后台时视频会随 Surface 销毁停掉，
    // 但音频通道原来只在 onDestroy 才关 —— 平板切到桌面/锁屏还在出声，还一直从电脑拉 PCM。
    private synchronized void startAudio() {
        try {
            if (audio == null) {
                audio = new AudioPlayer();
                audio.start(joinWs(base, "/ws-audio") + "?k=" + enc(key));
            }
        } catch (Throwable e) { Log.w(TAG, "audio start: " + e); }
    }

    private synchronized void stopAudio() {
        try { if (audio != null) audio.stop(); } catch (Throwable ignored) { }
        audio = null;
    }

    private synchronized void stopAux() {
        try { if (inputWs != null) inputWs.stop(); } catch (Throwable ignored) { }
        inputWs = null;
        stopAudio();
    }

    // ---------------- Surface 生命周期 ----------------

    @Override public void surfaceCreated(SurfaceHolder h) {
        startStream(h.getSurface());
    }

    @Override public void surfaceChanged(SurfaceHolder h, int f, int w, int hh) { }

    @Override public void surfaceDestroyed(SurfaceHolder h) {
        stopStream();
    }

    /**
     * 2026-11-23（**设备自检** · 规则照搬网页版 `paWsCapW()`，见 app/page.mjs:3450-3513）
     *
     * 统一口径：帧率不是"面板多少给多少"，而是受**这台设备的解码像素率**约束。
     * 同一台 RMX8899 三组背靠背实测：2354x1470@90（311 Mpix/s）6 分钟 0 抽停；
     * 1920x1200@120（230）稳；2354x1470@120（415）每 4~5 秒抽 2 秒 —— 所以判据是"宽×高×帧"。
     *
     * 为什么不能写成一个常量（服务广大用户）：每台设备的解码能力差 2~5 倍。
     * 这里只放一个**产品级起步默认**，之后由设备证据自己长：
     *   ① **降**：15 秒内积压 2 次（网页版同判据 `backlogWaits>=2 && <15s`）→ 预算 ×0.8 并记住（fails+1）；
     *   ② **升**：30 分钟没有新失败、且累计失败 <3 次 → 惰性抬回一档（×1.25，下次请求生效，
     *      不打断正在看的画面）—— 与网页版"逐档恢复、不一次跳到顶"完全同款；
     *   ③ **探测（纸面能力）只当上限夹**，不直接采用（AGENTS R5：探测只证明纸面支持）；
     *   ④ 记忆落在 SharedPreferences("pa-native")，换设备/清数据自然重来。
     */
    private static final long DEC_PIXEL_BUDGET_DEFAULT = 330_000_000L;   // 起步默认＝旗舰实测值（2354x1470@90 稳）
    private static final long DEC_PIXEL_BUDGET_MIN = 100_000_000L;       // 地板 ≈1280x800@120
    private static final long DEC_PIXEL_BUDGET_MAX = 700_000_000L;       // 顶 ≈防呆，不限制高端设备
    private static final long BUDGET_RAISE_QUIET_MS = 30 * 60 * 1000L;   // 30 分钟无失败才抬（网页版同款）
    private static final int BUDGET_RAISE_MAX_FAILS = 3;
    private static final int[] FPS_STEPS = { 30, 60, 90, 120, 240 };
    /** 降宽阶梯（照网页版 PA_WS_WIDTHS 同一套值，从高到低）——只在"连 60fps 都放不下"时才用。 */
    private static final int[] WIDTH_LADDER = { 2432, 2368, 2304, 2048, 1920, 1600, 1440, 1280 };
    /** 测试口 --es decPix <n> / --es noBudget 1 */
    private volatile long forcePixBudget = 0;
    /** 测试口 --es noPerfHints 1：不下发解码器性能提示（A/B 用） */
    private volatile boolean noPerfHints = false;
    /** 2026-11-25：hover 坐标换算只打一次日志（外接鼠标偏移排查用） */
    private volatile boolean hoverLogged = false;
    /** 2026-11-25：设置面板初始页签（自检口 `--es tab net|apps|about`） */
    private volatile String initTab = "";

    // =========================================================================
    //   2026-11-25（**按宽推送** · 照抄网页版 `_dispCapW()`）
    //
    // 面板物理宽 ≠ 该送多宽的流。桌面 16:10 在 1080 高的屏上 contain 之后，
    // 画面只占 1080×1.6 = 1728 宽，剩下 626px 全是黑边；按面板宽 2354 去要，
    // 那 626px 会被缩掉（实测：原生 `sz=2354x1470` 而 `surf=1729x1080` → 多编多解 36%，
    // 像素率 311 vs 168 Mpix/s，后者在同一台机上够跑 120fps）。
    //
    // 页面的算法（`app/page.mjs:1797 _dispCapW()`）：
    //   pw = 可视宽(物理) = visualViewport.width × dpr；ph = 可视高(物理)
    //   w = min(pw, round(ph × 桌面比例))  →  round8 → 下限 1280 → 不能超 pw → 下限 640
    // 原生这边的 pw/ph 用**根视图**尺寸（横屏挖孔会把窗口左边裁掉 116px，面板宽 2354 里
    // 这 116px 本来就用不到）；桌面比例从 /h264-quality 回包的 width/height 学（页面同款，不写死）。
    //
    // `fitWidth=false` 可一键回到"按面板宽要"（缩放看细节时更大更清楚，代价是多送 36%）。
    // =========================================================================
    private volatile boolean fitWidth = true;
    private volatile float deskAspect = 0f;          // 桌面宽高比（0 = 还没学到，按 1.6 保守）
    private volatile int rootW = 0, rootH = 0;       // 根视图尺寸（物理 px，已排除挖孔）
    private volatile String lastQualityJson = "";    // 最近一次 /h264-quality 回包（学比例 / 取 target.fps）

    private android.content.SharedPreferences nativePrefs() {
        return getSharedPreferences("pa-native", MODE_PRIVATE);
    }

    /** 这台设备当前的解码像素率预算（含惰性抬档 / 测试口覆盖）。 */
    private long pixBudget() {
        try {
            if (forcePixBudget > 0) return forcePixBudget;
            android.content.SharedPreferences sp = nativePrefs();
            long v = sp.getLong("decPix", 0);
            if (v <= 0) return DEC_PIXEL_BUDGET_DEFAULT;
            int fails = sp.getInt("decPix.fails", 0);
            long at = sp.getLong("decPix.at", 0);
            // ② 自我恢复（惰性、只在读取时抬，不打断当前观看）：30 分钟无失败且失败<3 → 抬一档
            if (fails < BUDGET_RAISE_MAX_FAILS && at > 0 && (System.currentTimeMillis() - at) > BUDGET_RAISE_QUIET_MS) {
                long up = Math.min(DEC_PIXEL_BUDGET_MAX, Math.round(v * 1.25));
                if (up > v) {
                    sp.edit().putLong("decPix", up).putInt("decPix.fails", 0)
                            .putLong("decPix.at", System.currentTimeMillis()).apply();
                    Log.i(TAG, "解码预算自恢复 " + v + " → " + up + "（30 分钟无失败，逐档抬）");
                    return up;
                }
            }
            if (v < DEC_PIXEL_BUDGET_MIN) v = DEC_PIXEL_BUDGET_MIN;
            if (v > DEC_PIXEL_BUDGET_MAX) v = DEC_PIXEL_BUDGET_MAX;
            return v;
        } catch (Throwable e) {
            return DEC_PIXEL_BUDGET_DEFAULT;
        }
    }

    /**
     * 设备自检的"降"那一半：解码跟不上（积压）时下调预算并记住。
     * 只在**证据出现时**降，且降得不狠（×0.8），避免"一次抖动压死一台好设备"。
     */
    private void onDecoderOverload(int w, int h, int fps) {
        try {
            long now = System.currentTimeMillis();
            // 限流：同一轮积压只算一次（15 秒窗口），避免狂刷
            long lastAt = nativePrefs().getLong("decPix.overAt", 0);
            if (now - lastAt < 15000) return;
            if (w <= 0 || h <= 0) return;
            long cur = pixBudget();
            long need = (long) w * (long) h * Math.max(1, fps);
            long next = Math.round(Math.min(cur, need) * 0.8);
            if (next < DEC_PIXEL_BUDGET_MIN) next = DEC_PIXEL_BUDGET_MIN;
            if (next >= cur) next = Math.round(cur * 0.8);
            int fails = nativePrefs().getInt("decPix.fails", 0) + 1;
            nativePrefs().edit().putLong("decPix", next).putInt("decPix.fails", fails)
                    .putLong("decPix.at", now).putLong("decPix.overAt", now).apply();
            Log.w(TAG, "解码跟不上（" + w + "x" + h + "@" + fps + " = " + (need / 1000000L)
                    + " Mpix/s）→ 这台设备的解码预算 " + (cur / 1000000L) + " → " + (next / 1000000L)
                    + " Mpix/s（第 " + fails + " 次），下次请求生效");
            // 降了要**当场生效**：否则下一次自动请求可能是几分钟后（网页版有 8 秒轮询，天然会立刻生效）。
            // 用当前实际流宽去要（不是屏幕宽 —— 屏幕宽那份可能正是它吃不动的原因）。
            try {
                final int wantW = streamW > 0 ? streamW : w;
                final int hh = streamH > 0 ? streamH : estStreamH(wantW);
                final int wantF = Math.max(60, fpsForPixels(wantW, hh));
                Thread th = new Thread(new Runnable() {
                    @Override public void run() {
                        try { Thread.sleep(1500); } catch (Throwable ignored2) { }
                        try { postAutoQuality(wantW, wantF); } catch (Throwable ignored2) { }
                    }
                }, "budget-apply");
                th.setDaemon(true);
                th.start();
            } catch (Throwable ignored2) { }
        } catch (Throwable ignored) { }
    }

    /** 这个分辨率下"能跑稳"的最高标准帧率档（受设备预算约束，不含面板/测试口夹取）。 */
    private int fpsForPixels(int w, int h) {
        try {
            long px = (long) w * (long) h;
            if (px <= 0) return 0;
            long raw = pixBudget() / px;
            int pick = 0;
            for (int s : FPS_STEPS) { if (s <= raw) pick = s; }
            return pick;
        } catch (Throwable e) { return 0; }
    }

    /** 这个宽度对应的流高度估计（有采集尺寸就用桌面宽高比，否则按 16:10 —— 偏保守）。 */
    private int estStreamH(int w) {
        try {
            if (capW > 0 && capH > 0) return Math.max(1, Math.round((float) w * capH / capW));
        } catch (Throwable ignored) { }
        return Math.max(1, Math.round(w * 0.625f));
    }

    /**
     * 2026-11-25（**照抄网页版 `_dispCapW()`**）：画面在这块屏上**实际能占多少像素宽**。
     *
     * 面板 2354 宽不等于该送 2354：16:10 的桌面在 1080 高的屏上 contain 后只占 1728，
     * 剩下 626px 是黑边（实测：原生 `sz=2354x1470` vs `surf=1729x1080` → 多编多解 36%）。
     * 取整与夹取**完全照页面的规则**：8 的倍数 → 下限 1280 → 不超 pw → 下限 640。
     * 基准用**根视图**宽高（横屏挖孔把窗口左边裁掉 116px，那部分面板宽也用不到），
     * 与页面用 visualViewport 同口径；拿不到就退回面板物理尺寸。
     *
     * @return 0 = 算不出来（调用方沿用面板宽）
     */
    private int displayCapW() {
        int pw = rootW, ph = rootH;
        if (pw <= 0 || ph <= 0) {
            try {
                android.util.DisplayMetrics dm = new android.util.DisplayMetrics();
                android.view.WindowManager wm = (android.view.WindowManager) getSystemService(WINDOW_SERVICE);
                if (wm != null) {
                    try { wm.getDefaultDisplay().getRealMetrics(dm); } catch (Throwable e) { wm.getDefaultDisplay().getMetrics(dm); }
                    pw = Math.max(dm.widthPixels, dm.heightPixels);
                    ph = Math.min(dm.widthPixels, dm.heightPixels);
                }
            } catch (Throwable ignored) { }
        }
        if (pw <= 0 || ph <= 0) return 0;
        float asp = (deskAspect > 0.5f && deskAspect < 4f) ? deskAspect : 1.6f;
        int w = Math.round(Math.min(pw, ph * asp));
        w = Math.round(w / 8f) * 8;                 // 页面同款：8 的倍数
        if (w < 1280) w = 1280;
        if (pw > 0 && w > pw) w = (pw / 8) * 8;     // 下限也不能超过可用宽
        if (w < 640) w = 640;
        return w;
    }

    /**
     * 2026-11-25（照页面 `capF = min(caps.maxFps, target.fps)` 的口径）：
     * 自动档请求的帧率不得越过**配置目标**（本机配置 90）—— 否则每次连上都会白提一次
     * "预算内可 120fps"，服务端再夹回 90，日志里看着像没生效。
     */
    private int targetFpsOf(String r) {
        if (r == null || r.length() == 0) return 0;
        try {
            int t = r.indexOf("\"target\"");
            if (t < 0) return 0;
            int f = r.indexOf("\"fps\"", t);
            if (f < 0) return 0;
            int c = r.indexOf(':', f);
            if (c < 0) return 0;
            int j = c + 1;
            while (j < r.length() && !Character.isDigit(r.charAt(j))) j++;
            int st = j;
            while (j < r.length() && Character.isDigit(r.charAt(j))) j++;
            if (j <= st) return 0;
            return Integer.parseInt(r.substring(st, j));
        } catch (Throwable e) { return 0; }
    }

    /**
     * 选档（**分辨率优先**，产品口径）：先保"画面能占到的宽"（= displayCapW()，见字段注释），
     * 把帧率降到地板 60；连 60 都放不下才按阶梯降宽度（这时掉的是清晰度，但保住了流畅）。
     * @param usableW 本机画面能占到的最大宽度（fitWidth 关时就是面板长边）
     * @return {宽, 帧率}
     */
    private int[] chooseAutoTier(int usableW) {
        int maxF = tierFpsForHz(panelMaxHz());
        if (maxFpsCap > 0 && maxF > maxFpsCap) maxF = maxFpsCap;
        if (maxF < 30) maxF = 30;
        long budget = pixBudget();
        // ① 保"可显示宽"，帧率从高往低试到 60
        int hW = estStreamH(usableW);
        for (int i = FPS_STEPS.length - 1; i >= 0; i--) {
            int f = FPS_STEPS[i];
            if (f > maxF || f < 60) continue;
            if ((long) usableW * hW * f <= budget) return new int[] { usableW, f };
        }
        // ② 60fps 都放不下 → 按阶梯降宽
        for (int w : WIDTH_LADDER) {
            if (w >= usableW) continue;
            int h = estStreamH(w);
            for (int i = FPS_STEPS.length - 1; i >= 0; i--) {
                int f = FPS_STEPS[i];
                if (f > maxF || f < 60) continue;
                if ((long) w * h * f <= budget) return new int[] { w, f };
            }
        }
        // ③ 兜底：最窄档 + 最低可用帧率（宁可糊也不卡）
        return new int[] { 1280, Math.min(maxF, 60) };
    }

    /** 首次连上后：实际到的档如果和"这个尺寸的预算"不一致，补提/补降一次帧率（宽度不动）。 */
    private void maybeRaiseFpsForResolution() {
        try {
            if (chosenStream == 2) return;      // 第二路是兜底路（H.264 小档），不折腾
            if (fpsRaiseTried) return;
            if (streamW <= 0 || streamH <= 0) return;
            // 只纠正"我自己要的档"：服务端/用户给的值一律不动（手动选择永远优先）
            if (lastAskedFps > 0 && streamFps != lastAskedFps) {
                Log.i(TAG, "实际档 " + streamW + "x" + streamH + "@" + streamFps
                        + " 不是我请求的（要 " + lastAskedFps + "）→ 按服务端/用户的决定，不补提帧率");
                return;
            }
            int want = fpsForPixels(streamW, streamH);
            int hzTier = tierFpsForHz(panelMaxHz());
            if (hzTier > 0 && want > hzTier) want = hzTier;      // 面板跑不了那么多
            if (maxFpsCap > 0 && want > maxFpsCap) want = maxFpsCap;
            // 2026-11-25：也不越过配置目标帧率（否则每次都白提一次、服务端再夹回来）
            try {
                int tFps = targetFpsOf(lastQualityJson);
                if (tFps > 0 && want > tFps) want = tFps;
            } catch (Throwable ignored) { }
            if (want <= 0 || Math.abs(want - streamFps) <= 2) return;   // 已经匹配
            fpsRaiseTried = true;
            final int f = want;
            Log.i(TAG, "实际档 " + streamW + "x" + streamH + "@" + streamFps
                    + "（" + ((long) streamW * streamH * Math.max(1, streamFps) / 1000000L) + " Mpix/s，预算内可 "
                    + want + "fps）→ 补一次自动档请求 " + f + "fps（宽度不动）");
            // 必须走后台线程：HTTP POST 在主线程会抛 NetworkOnMainThread（表现为 okhttp 内部 NPE）
            Thread th = new Thread(new Runnable() {
                @Override public void run() {
                    try { Thread.sleep(1500); } catch (Throwable ignored) { }
                    try { postAutoQuality(streamW, f); } catch (Throwable ignored) { }
                }
            }, "fps-reconcile");
            th.setDaemon(true);
            th.start();
        } catch (Throwable ignored) { }
    }

    /** 每次连上只对齐一次（用户手动改档/服务端降档后不反复顶回去）。 */
    private volatile boolean fpsRaiseTried = false;
    /** 我最近一次**主动请求**的帧率 —— 用来区分"这是我算错的"还是"服务端/用户定的"。 */
    private volatile int lastAskedFps = 0;

    /**
     * 2026-11-23（P0：自动档对齐 · 四路径方案 §2「自动档改为吃服务端参数」）
     *
     * 实测事故（改前）：原生启动时把请求写死成 `width=1920, fps=60, kbps=20000`，
     * 于是服务端把主路定成 **1280x800@60**；自动档码率上限 = 像素率×0.12bpp = **7373kbps**，
     * 而 `h264ReplanMain` 是"只降不升"，**没有任何东西能把它抬回 2354x1470@120** ——
     * 用户看到的就是"同一台手机，网页版很清楚、原生很糊"。
     *
     * 现在的做法（与页面同款）：把**本机屏幕尺寸 + 面板刷新率**报上去，让服务端算最终参数，
     * 客户端只按回包应用。拿不到回包就返回 {0,0}（调用方沿用现有值，绝不因为一个辅助请求不出画面）。
     *
     * @return [最终宽度, 最终帧率]（服务端钳过之后的值）
     */
    private int[] askAutoQuality() {
        int[] out = new int[] { 0, 0 };
        try {
            int[] cap = fetchQualityCaps();     // [maxWidth, maxFps, maxKbps, curW, curF, curK]
            int sw = 0, sh = 0;
            try {
                android.util.DisplayMetrics dm = new android.util.DisplayMetrics();
                android.view.WindowManager wm = (android.view.WindowManager) getSystemService(WINDOW_SERVICE);
                if (wm != null) {
                    try { wm.getDefaultDisplay().getRealMetrics(dm); } catch (Throwable e) { wm.getDefaultDisplay().getMetrics(dm); }
                    sw = Math.max(dm.widthPixels, dm.heightPixels);   // 横屏宽（原生播放器是横屏）
                    sh = Math.min(dm.widthPixels, dm.heightPixels);
                }
            } catch (Throwable ignored) { }
            if (sw < 200) return out;
            // 2026-11-25（按宽推送）：**请求宽 = 画面在屏上实际能占的宽**，不是面板宽。
            // 页面是同一套（`_dispCapW()`）；关掉可回滚到"按面板宽要"（缩放看细节更清楚，但多送 36%）。
            int baseW = sw;
            if (fitWidth) {
                int capw = displayCapW();
                if (capw > 0 && capw < baseW) {
                    baseW = capw;
                    Log.i(TAG, "按宽推送：请求 " + sw + " → " + baseW + "（窗口 " + rootW + "x" + rootH
                            + " + 桌面比例 " + String.format(java.util.Locale.US, "%.3f", deskAspect > 0 ? deskAspect : 1.6f)
                            + " → 画面只占 " + baseW + " 宽，其余是黑边）");
                }
            }
            // 2026-11-23（设备自检 · 规则照网页版）：档位由「这台设备的解码预算」+「面板帧率档」共同决定，
            // 分辨率优先（先保屏幕宽、帧率降到底线 60；连 60 都放不下才按阶梯降宽）。见 chooseAutoTier()。
            int[] tier = chooseAutoTier(baseW);
            int fps = tier[1];
            int wantW = tier[0];
            if (cap[1] > 0 && fps > cap[1]) fps = cap[1];                  // 服务端上限
            int tFps = targetFpsOf(lastQualityJson);                       // 配置目标（页面 capF 同口径）
            if (tFps > 0 && fps > tFps) fps = tFps;
            if (wantW != baseW) {
                Log.i(TAG, "解码预算不足 → 主动降宽请求 " + baseW + " → " + wantW + "（预算 "
                        + (pixBudget() / 1000000L) + " Mpix/s）");
            }
            return postAutoQuality(wantW, fps);
        } catch (Throwable e) {
            Log.w(TAG, "auto-quality 失败（沿用当前档）：" + e);
        }
        return out;
    }

    /**
     * 真正发 /h264-quality（auto:true、不落盘）。宽度/帧率由调用方给：
     * 首次连上是"屏幕长边 + 预算帧率"，补提帧率时是"服务端已给的宽度 + 更高的帧率"。
     *
     * @return [服务端最终宽度, 服务端最终帧率]，失败 {0,0}
     */
    private int[] postAutoQuality(int width, int fps) {
        int[] out = new int[] { 0, 0 };
        try {
            if (width < 200 || fps <= 0) return out;
            int[] cap = fetchQualityCaps();     // [maxWidth, maxFps, maxKbps, curW, curF, curK]
            int hz = panelMaxHz();
            if (cap[1] > 0 && fps > cap[1]) fps = cap[1];
            // 2026-11-25（页面 `capF` 同口径）：不越过配置目标帧率（本机 90）—— 越过也只是被服务端夹回来。
            int tFps = targetFpsOf(lastQualityJson);
            if (tFps > 0 && fps > tFps) fps = tFps;
            // 2026-11-23（唯一的收口）：**任何**自动请求都不许超这台设备的解码像素预算。
            // 放在这里是因为踩过一次：首次请求被"非主人"回绝后，实际到的是网页版那档 1728x1080，
            // 补提逻辑按 1728x1080 算"能给 120"，但请求宽度用的是屏幕 2354 → 变成 2354x1470@120
            // （415 Mpix/s，正是会每 4~5 秒抽停的那一档）。所以按**这次要请求的宽度**再夹一次。
            try {
                int hEst = (streamH > 0 && width == streamW) ? streamH : estStreamH(width);
                int capFps = fpsForPixels(width, hEst);
                if (capFps > 0 && fps > capFps) {
                    Log.i(TAG, "按解码预算(" + (pixBudget() / 1000000L) + " Mpix/s) 夹帧率 " + fps + " → " + capFps
                            + "fps（" + width + "x" + hEst + " = " + ((long) width * hEst * fps / 1000000L) + " Mpix/s）");
                    fps = capFps;
                }
            } catch (Throwable ignored) { }
            lastAskedFps = fps;
            int kbps = cap[2] > 0 ? Math.min(cap[2], 50000) : 50000;       // AGENTS R1：客户端码率上限 50M
            String url = joinHttp(base, "/h264-quality") + "?k=" + enc(key);
            // 2026-11-23（协议 v2 · 客户端只上报能力）：把**本机当前学到的解码像素率预算**报上去。
            // 服务端"自动升档"（[auto-up]）原来只看"当前档跑得稳"就 ×1.25 往上顶 ——
            // 实测把她从 2354x1470@90 顶到 @113（391 Mpix/s）之后就每 4~5 秒抽停一次。
            // 报上这个数，服务端就知道"升到多少这台机器还能吃"。
            String body = "{\"client\":\"" + client + "\",\"auto\":true,\"persist\":false"
                    + ",\"width\":" + width + ",\"fps\":" + fps + ",\"kbps\":" + kbps
                    + ",\"decPix\":" + pixBudget()
                    + screenCapJson() + screenAspectJson() + "}";
            String resp = httpPostForBody(url, body);
            if (resp != null) {
                int w = jNum(resp, "width"), h2 = jNum(resp, "height");
                int f = jNum(resp, "fps"), k = jNum(resp, "kbps");
                if (f > 0) streamFps = f;
                if (k > 0) lastReqKbps = k;
                if (w > 0) out[0] = w;
                if (f > 0) out[1] = f;
                Log.i(TAG, "auto-quality 请求 " + width + "@" + fps + "/" + kbps
                        + "（面板 " + hz + "Hz）→ 服务端给 " + w + "x" + h2 + "@" + f + " " + k + "kbps");
            } else {
                Log.w(TAG, "auto-quality 空回包（沿用当前档）");
            }
        } catch (Throwable e) {
            Log.w(TAG, "auto-quality 失败（沿用当前档）：" + e);
        }
        return out;
    }

    /**
     * 2026-11-19（设备多样）：先问服务端"我该走哪一路"，再连视频。
     *
     * 原来这里写死 `&stream=1` —— 永远只走主路。主路宽度是**全设备共享**的：
     * 一旦有更强的设备把主路拉到 2560，这台只吃得下 2368 的设备就只能收错误流（黑屏/花屏）。
     * 现在启动时先 POST /h264-stream-pick（带 client/codec），服务端按"这台设备的档位 vs 主路"
     * 决定给它主路还是第二路（第二路默认 H.264，能喂更多设备）。
     *
     * 护栏：① 单设备时服务端永远给主路（不把唯一设备塞进低档第二路）；
     *      ② 只选一次（chosenStream 缓存）；"重新连接"会清缓存重新问；
     *      ③ 拿不到答案就按主路走（不能让辅助请求阻塞出画面）。
     */
    private synchronized void startStream(final Surface surface) {
        if (pickInFlight) return;   // 正在问线路：别重复起（surfaceCreated 与 onResume 会各调一次）
        stopStream();
        streamStartNs = System.nanoTime();
        if (chosenStream > 0) {
            connectVideo(surface, chosenStream, chosenCodec != null ? chosenCodec : wantCodec);
            return;
        }
        pickInFlight = true;
        Thread t = new Thread(new Runnable() {
            @Override public void run() {
                int st = 1;
                String codec = wantCodec;
                // 2026-11-23（P0：自动档对齐）：先问服务端"这台设备该给什么档"，再按它去选路。
                // 以前这里写死 width=1920/fps=60/kbps=20000 → 服务端把主路定成 1280x800@60 且不肯升回来。
                int[] want = askAutoQuality();
                int wantW = want[0] > 0 ? want[0] : (streamW > 0 ? streamW : 1920);
                int wantF = want[1] > 0 ? want[1] : (streamFps > 0 ? streamFps : 60);
                int wantK = lastReqKbps > 0 ? lastReqKbps : 50000;
                try {
                    String url = joinHttp(base, "/h264-stream-pick") + "?k=" + enc(key);
                    String body = "{\"client\":\"" + client + "\",\"codec\":\"" + wantCodec + "\""
                            + ",\"width\":" + wantW
                            + ",\"fps\":" + wantF + ",\"kbps\":" + wantK + screenCapJson()
                            + ",\"auto\":true"
                            + ",\"needLow\":" + (needLowPath ? "true" : "false") + "}";
                    String resp = httpPostForBody(url, body);
                    if (resp != null) {
                        if (jInt(resp, "stream") == 2) {
                            st = 2;
                            String sc = jStr(resp, "s2codec");
                            if (sc != null && sc.length() > 0) codec = sc.toLowerCase();
                        }
                        Log.i(TAG, "stream-pick → stream=" + st + " codec=" + codec + " s2w=" + jInt(resp, "s2w")
                                + " capW=" + jInt(resp, "capW") + " why=" + jStr(resp, "why"));
                    }
                } catch (Throwable e) {
                    Log.w(TAG, "stream-pick 失败（按主路走）：" + e);
                }
                final int fst = st;
                final String fcodec = codec;
                chosenStream = fst;
                chosenCodec = fcodec;
                pickInFlight = false;
                ui.post(new Runnable() {
                    @Override public void run() {
                        try {
                            if (!isFinishing() && surface != null && surface.isValid()) connectVideo(surface, fst, fcodec);
                        } catch (Throwable ignored) { }
                    }
                });
            }
        }, "stream-pick");
        t.setDaemon(true);
        t.start();
    }

    /** 真正建立视频 WS。stream=1 主路 / stream=2 第二路（默认 H.264）。 */
    private synchronized void connectVideo(Surface surface, final int stream, final String codec) {
        // 2026-11-23（排查 120fps 断流时抓到的真 bug）：旧连接的 onClose 会**无条件**在 3 秒后再连一次。
        // 于是只要主动重连/换档一次（stopStream 关掉旧 socket → 旧连接走 onClose），3 秒后就多出一条
        // **僵尸连接**：服务端看到 2 个观众、档位被反复 replan、bwcap 判不了（maxSess>1）。
        // 现在每次建连都带一个"代次"，旧代次的 onClose 一律不再自动重连。
        videoConnId++;
        stopStream();
        streamStartNs = System.nanoTime();
        decoder = new Decoder(this, surface);
        final long myConn = videoConnId;
        String url = joinWs(base, "/ws-h264")
                + "?k=" + enc(key) + "&client=" + enc(client)
                + "&codec=" + enc(codec) + "&stream=" + (stream == 2 ? 2 : 1);
        Log.i(TAG, "视频连接 stream=" + stream + " codec=" + codec + " conn=" + myConn);
        videoWs = new WsClient(url, new WsClient.Listener() {
            @Override public void onOpen() {
                Log.i(TAG, "视频 WS 已连上 conn=" + myConn);
                setHud("已连接（" + (stream == 2 ? "第二路" : "主路") + "），等待首帧…");
            }
            @Override public void onText(String t) {
                handleInit(t);
            }
            @Override public void onBinary(byte[] p) {
                handleFrame(p);
            }
            @Override public void onClose(String why) {
                // 2026-11-23（120fps 断流排查）：断开原因必须进 logcat —— 以前只写 HUD，
                // 所以"为什么断"永远看不到。同时带上断开瞬间的健康快照（谁在排队、谁在丢帧）。
                Decoder dd = decoder;
                long ageMs = lastArriveNs > 0 ? (System.nanoTime() - lastArriveNs) / 1000000L : -1;
                String snap = "why=" + why + " conn=" + myConn
                        + " size=" + streamW + "x" + streamH
                        + " present=" + (dd == null ? -1 : dd.lastPresentFps)
                        + " decode=" + (dd == null ? -1 : dd.lastDecodeFps)
                        + " dropFps=" + (dd == null ? -1 : dd.lastDropFps)
                        + " backlog=" + (dd == null ? -1 : dd.pendingOut)
                        + " lastFrameAgeMs=" + ageMs
                        + " 已播=" + (streamStartNs > 0 ? (System.nanoTime() - streamStartNs) / 1000000000L : 0) + "s";
                if (myConn != videoConnId) {
                    Log.i(TAG, "视频 WS 关闭（旧连接，不重连）：" + snap);
                    return;
                }
                Log.w(TAG, "视频 WS 断开：" + snap);
                setHud("连接断开：" + why);
                // 简单重连（3 秒后一次，避免风暴）
                ui.postDelayed(new Runnable() {
                    @Override public void run() {
                        if (myConn != videoConnId) return;   // 期间已经建立过新连接/主动停过 → 不要叠加
                        if (!isFinishing() && surfaceView != null && surfaceView.getHolder().getSurface() != null) {
                            Surface s2 = surfaceView.getHolder().getSurface();
                            if (s2 != null && s2.isValid()) connectVideo(s2, stream, codec);
                        }
                    }
                }, 3000);
            }
        });
        videoWs.start();

        // 2026-11-18（真机踩到）：输入/音频通道**不能**跟着视频重连重建 ——
        // 每次 startStream 都 new 一个，旧的 socket 还活着（心跳跑在它上面），
        // 而 inputWs 指向新实例（可能还没连上）→ 触摸事件发进了一个空壳。
        // 现在：输入/音频在 onCreate 建一次，视频重连只碰视频。
        ui.removeCallbacks(statsTick);
        ui.postDelayed(statsTick, 1000);
        ui.removeCallbacks(healthTick);
        ui.postDelayed(healthTick, 5000);
    }

    private synchronized void stopStream() {
        // 2026-11-23：先作废"代次"，这样下面关 socket 引发的 onClose 不会再去自动重连（僵尸连接源）
        videoConnId++;
        fpsRaiseTried = false;      // 新一次连接可以重新评估"这个尺寸还能不能提帧率"
        try { if (videoWs != null) videoWs.stop(); } catch (Throwable ignored) { }
        // 输入/音频是常驻通道，不随视频重连关闭（见 startAux 的注释）
        videoWs = null;
        // 2026-11-18（真机踩到）：这里原来还有一行 inputWs = null —— 把常驻通道清掉了，
        // 表现就是 touch 有反应但事件永远发不出去。已删除。
        try { if (decoder != null) decoder.release(); } catch (Throwable ignored) { }
        decoder = null;
        try { ui.removeCallbacks(statsTick); } catch (Throwable ignored) { }
        try { ui.removeCallbacks(healthTick); } catch (Throwable ignored) { }
        hGapMaxNs = 0;
        hJank = 0;
    }

    @Override protected void onDestroy() {
        try { if (expWs != null) expWs.stop(); } catch (Throwable ignored) { }
        expWs = null;
        try { ui.removeCallbacksAndMessages(null); } catch (Throwable ignored) { }
        stopStream();
        stopAux();
        super.onDestroy();
    }

    /**
     * 2026-11-19（真机实测）：切后台必须停视频 + 停音频。
     *
     * 原来只有 surfaceDestroyed → stopStream，音频通道一直活着：平板切到桌面/锁屏后还在出声、
     * 还在从电脑拉 PCM（48kHz 立体声约 190KB/s），既费电也费流量；用户回来时又因为音频缓冲里
     * 全是旧数据，前一两秒是"错位的声音"。
     *
     * 输入通道**故意不停**：它是常驻的（见 startAux 注释），回来立刻能点，不会丢第一批触摸。
     */
    @Override
    public void onPictureInPictureModeChanged(boolean inPip, android.content.res.Configuration cfg) {
        try { super.onPictureInPictureModeChanged(inPip, cfg); } catch (Throwable ignored) { }
        try { getWindow().getDecorView().post(new Runnable() { public void run() { updateUiScale(); } }); } catch (Throwable ignored) { }
    }

    @Override protected void onPause() {
        super.onPause();
        try {
            // 2026-11-19：给 MainActivity 留一个"刚才用户在看原生播放器"的标记。
            // 原因：MainActivity 是 singleTask —— 从桌面点图标回来时系统会把本 Activity **结束掉**，
            // 用户看到的是网页版，得重新走一遍「设置→画质→原生播放器」。这里有标记，MainActivity
            // 在 onResume 时就能把原生播放器拉回来（用户主动退出/点设置的不拉，见 explicitExit）。
            getSharedPreferences("pa-native", MODE_PRIVATE).edit()
                    .putLong("lastAt", System.currentTimeMillis())
                    .putBoolean("wants", !explicitExit)
                    .apply();
        } catch (Throwable ignored) { }
        // 2026-11-25（硬件键盘）：切后台必须把按着的键全部补 up —— 否则电脑上一直卡着 Ctrl/Shift。
        try { releaseAllKeys("onPause"); } catch (Throwable ignored) { }
        // 2026-11-25（游戏右键开关式）：切后台也要把"点一下保持"的右键补 up。
        try { releaseGameRight("onPause"); } catch (Throwable ignored) { }
        // 2026-11-25（系统缩放）：切后台必须松 Ctrl，否则电脑上卡着 Ctrl
        try { sysReleaseCtrl(); } catch (Throwable ignored) { }
        // 2026-11-24（外接鼠标）：切后台必须把捕获和"按住的键"都收干净 ——
        // 否则远端会留下一只**按住不放**的鼠标键（用户的电脑就点不了东西了）。
        try {
            if (mouseCapture) { mouseCapture = false; surfaceView.releasePointerCapture(); }
            for (int i = 0; i < mouseHeld.size(); i++) {
                sendEvJson("{\"t\":\"up\",\"b\":" + mouseHeld.get(i).intValue() + "}");
            }
            mouseHeld.clear();
            mouseBtnState = 0;
        } catch (Throwable ignored) { }
        try { stopStream(); } catch (Throwable ignored) { }
        try { stopAudio(); } catch (Throwable ignored) { }
    }

    /** 用户是不是"主动离开"（返回键 / 返回网页版 / 去设置）。主动离开就不该被自动拉回来。 */
    private volatile boolean explicitExit = false;

    @Override public void onBackPressed() {
        explicitExit = true;
        super.onBackPressed();
    }

    @Override protected void onResume() {
        super.onResume();
        try { startAudio(); } catch (Throwable e) { Log.w(TAG, "audio start: " + e); }
        try {
            SurfaceHolder h = surfaceView == null ? null : surfaceView.getHolder();
            Surface s = h == null ? null : h.getSurface();
            // surfaceCreated 也会拉起一次，这里只补"回到前台但 Surface 还在"的情况，避免双开
            if (s != null && s.isValid() && videoWs == null) startStream(s);
        } catch (Throwable ignored) { }
    }

    // ---------------- 协议处理 ----------------

    private void handleInit(String json) {
        try {
            if (json == null || json.indexOf("h264-init") < 0) return;
            String codec = jStr(json, "codec");
            String kind = jStr(json, "kind");
            String descB64 = jStr(json, "description");
            int w = jInt(json, "width");
            int h = jInt(json, "height");
            byte[] desc = (descB64 != null && descB64.length() > 0) ? b64Decode(descB64) : null;
            String k = (kind != null && kind.length() > 0) ? kind.toLowerCase() : "";
            if (k.length() == 0) k = (codec != null && codec.toLowerCase().startsWith("hvc")) ? "hevc" : "h264";
            streamW = w;
            streamH = h;
            Decoder d = decoder;
            if (d != null) d.onInit(k, desc, w, h);
            // 画面按真实宽高比 letterbox（不拉伸）；采集坐标系可能比 init 早到，这里再算一次
            try { if (surfaceView != null) surfaceView.setVideoSize(w, h); } catch (Throwable ignored) { }
            applyCaptureSpace();
            // 2026-11-18（用户："我怎么判断我开启的是原生播放器？"）：HUD 里明确写出"原生播放器"，
            // 与网页里的"（WebSocket·页面解码）"形成对照，一眼能分清现在走的是哪条解码路径。
            setHud("原生播放器 · 已连接 " + w + "x" + h + " " + k.toUpperCase()
                    + "（" + (chosenStream == 2 ? "第二路" : "主路") + "）"
                    + (capW > 0 ? "  桌面 " + capW + "x" + capH : ""));
            Log.i(TAG, "init codec=" + codec + " kind=" + k + " " + w + "x" + h + " desc=" + (desc == null ? 0 : desc.length));
            // 2026-11-23（高刷才是原生播放器存在的意义）：按流帧率请求面板刷新率。
            // 以前从来没请求过 → 面板一直停在自己的当前档（这台手机默认 60Hz），120fps 的流被 60Hz 吃掉。
            // 2026-11-24（真机抓到）：handleInit 跑在 **WebSocket 读线程** 上，而这里要改 Window 属性 /
            // Display 模式 → 必须回 UI 线程。以前偶发能成，所以一直没暴露；出错时是
            // ViewRootImpl$CalledFromWrongThreadException（被 catch 吞掉 = 面板留在 60Hz，没人知道）。
            try {
                ui.post(new Runnable() {
                    @Override public void run() {
                        try { applyRefreshRate(streamFps > 0 ? streamFps : 60); } catch (Throwable ignored) { }
                    }
                });
            } catch (Throwable ignored) { }
            // 2026-11-23（像素率预算）：服务端给的宽度比屏幕小时（用户手选 1920 / 带宽上限压宽），
            // 这个尺寸下还能跑更高帧率 → 补提一次。宽度不动，只提帧率。
            try { maybeRaiseFpsForResolution(); } catch (Throwable ignored) { }
        } catch (Throwable e) {
            Log.w(TAG, "handleInit: " + e);
        }
    }

    /**
     * 2026-11-23（高刷）：按内容帧率请求屏幕刷新率（与 MainActivity 的 applyRefreshRate 同一套判据）。
     * 只在与**当前物理分辨率相同**的模式里挑 —— 这台手机的 getSupportedModes() 里既有 1080x2354
     * 也有 1272x2772 的档，挑错一档 = 整个界面换分辨率（布局/坐标全变，触屏立刻偏）。
     */
    private void applyRefreshRate(int fps) {
        try {
            int target = fps >= 100 ? 120 : (fps >= 75 ? 90 : 60);
            if (target == lastAppliedRefresh) return;
            android.view.Display d = getWindowManager().getDefaultDisplay();
            android.view.Display.Mode cur = d.getMode();
            int pw = cur.getPhysicalWidth(), ph = cur.getPhysicalHeight();
            android.view.Display.Mode best = null;
            float bestDiff = 9999f;
            for (android.view.Display.Mode m : d.getSupportedModes()) {
                if (m.getPhysicalWidth() != pw || m.getPhysicalHeight() != ph) continue;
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
            Log.i(TAG, "面板刷新率 → " + Math.round(best.getRefreshRate()) + "Hz（流 " + fps + "fps，目标档 " + target + "）");
        } catch (Throwable e) { Log.w(TAG, "applyRefreshRate: " + e); }
    }

    private void handleFrame(byte[] p) {
        // 2026-11-19（定位"偶发卡一下"）：记录**帧到达**的间隔。有它才能区分
        // "网络/传输把帧卡住了"（到达就有缺口）和"解码/上屏自己慢"（到达均匀、呈现有缺口）。
        try {
            long now = System.nanoTime();
            long prev = lastArriveNs;
            lastArriveNs = now;
            if (prev > 0) {
                long g = now - prev;
                if (g > arrGapMaxNs) arrGapMaxNs = g;
                if (g > 33000000L) arrJank++;
                if (g > hGapMaxNs) hGapMaxNs = g;
                if (g > 33000000L) hJank++;
            }
        } catch (Throwable ignored) { }
        try {
            if (p == null || p.length < 9) return;
            // 两种布局都要兼容（单路 9 字节 / 双路 10 字节，服务端按 h264DualOn 决定）
            int off = -1;
            long len = 0;
            if (p.length >= 9) {
                long l9 = u32(p, 5);
                if (l9 > 0 && p.length == 9 + l9) { off = 0; len = l9; }
            }
            if (off < 0 && p.length >= 10) {
                long l10 = u32(p, 6);
                if (l10 > 0 && p.length == 10 + l10) { off = 1; len = l10; }
            }
            if (off < 0 || len <= 0 || len > (16 << 20)) return;
            int hdr = 9 + off;
            long ts = u32(p, off);         // 服务端时间戳（毫秒/微秒由服务端定义，这里仅作 pts 传入）
            boolean kf = p[off + 4] == 1;
            byte[] data = new byte[(int) len];
            System.arraycopy(p, hdr, data, 0, (int) len);
            Decoder d = decoder;
            if (d != null) d.onFrame(data, ts * 1000L, kf);
        } catch (Throwable ignored) { }
    }

    // ---------------- 输入 ----------------

    private void handleTouch(MotionEvent e) {
        final int a = e.getActionMasked();
        final int n = e.getPointerCount();

        // 2026-11-24（P1·外接鼠标）：鼠标点击**不能走触摸语义** —— 右键会被翻译成"长按→右键"、
        // 中键直接丢，而且手指那套"点哪指哪/双击/拖动"对鼠标是错的。这里按设备来源分流。
        //
        // 2026-11-25（用户实测「左键又默认按了一下右键」）：**同一次物理点击，Android 会两条路都送**——
        // 通用运动那条（`dispatchGenericMotionEvent` 的 ACTION_BUTTON_PRESS/RELEASE）和触摸这条
        // （ACTION_DOWN/UP）。两条都调 handleMouseButtons 就会各发一次，实测 input.log：
        //     {"t":"down","b":1}   ← 通用运动那条（它按 buttonState 位掩码算，这台机算错了按钮）
        //     {"t":"down","b":0}   ← 触摸这条（位掩码已被上一条清空，落到"else → 左键"）
        // 规则：**位置走触摸/悬停，按键身份只认通用运动那条**。触摸这条不再碰按钮。
        try {
            if ((e.getSource() & android.view.InputDevice.SOURCE_MOUSE) == android.view.InputDevice.SOURCE_MOUSE) {
                if (a == MotionEvent.ACTION_DOWN || a == MotionEvent.ACTION_MOVE) sendEvJson(moveJson(e.getX(), e.getY()));
                return;
            }
        } catch (Throwable ignored) { }

        // 2026-11-19（三指缩放）：三根手指落下 = 缩放（捏合放大/张开缩小），与网页版一致。
        // 2026-11-25（按页面口径）：只有「画面缩放」模式才真的缩放画面；「系统缩放」模式下
        // 三指 = 给电脑发 **Ctrl+滚轮**（页面 `zoomG` 那段：每累计 10% 张开/捏合走一格滚轮）。
        if (a == MotionEvent.ACTION_POINTER_DOWN && n >= 3) {
            stopLongPress();
            if (zoomViewMode) {
                touchMode = TM_ZOOM;
                zoomStartSpan = spanOfThree(e);
                zoomStartScale = viewScale;
                zoomStartTx = viewTx;
                zoomStartTy = viewTy;
                zoomStartCx = centroidX(e, 3);
                zoomStartCy = centroidY(e, 3);
            } else {
                touchMode = TM_ZOOM_SYS;
                sysAcc = 0;
                sysLastSpan = spanOfThree(e);
                if (!sysCtrlDown) {
                    // 先发 Ctrl down，后面的滚轮才是"缩放"；同时把光标放到手心
                    sendEvJson("{\"t\":\"key\",\"vk\":17,\"down\":1}");
                    sysCtrlDown = true;
                }
                sendEvJson(moveJson(centroidX(e, 3), centroidY(e, 3)));
                setHud("原生播放器 · 系统缩放：以手心为中心，张开放大 / 捏合缩小");
            }
            return;
        }

        if (a == MotionEvent.ACTION_DOWN) {
            touchDownX = e.getX();
            touchDownY = e.getY();
            scrollAccum = 0;
            if (n >= 2) { startScroll(e); return; }
            // 放大态：单指拖动 = 平移画面（不下发给电脑），点一下仍然是点击
            if (viewScale > 1.01f) {
                touchMode = TM_PAN;
                panStartTx = viewTx;
                panStartTy = viewTy;
                return;
            }
            touchMode = TM_PENDING;
            sendEvJson(moveJson(touchDownX, touchDownY));   // 点哪指哪：按下就把光标放过去
            startLongPress(touchDownX, touchDownY);
            return;
        }
        if (a == MotionEvent.ACTION_POINTER_DOWN) {
            if (n >= 2) startScroll(e);                    // 第二根手指落下 → 切滚轮（光标固定在两指中点）
            return;
        }
        if (a == MotionEvent.ACTION_MOVE) {
            if (touchMode == TM_ZOOM) {
                // 2026-11-25（照页面 `viewApplyGesture`）：**把起始手心下的那个内容点钉在当前手心**，
                // 而不是"绕中心缩放 + 平移手心增量" —— 后者手心一动锚点就漂（页面 2026-11-19 踩过）。
                float span0 = Math.max(1f, zoomStartSpan);
                float ns = Math.max(1f, Math.min(MAX_ZOOM, zoomStartScale * (spanOfThree(e) / span0)));
                float cx = centroidX(e, 3), cy = centroidY(e, 3);
                float vw = surfaceView == null ? 1 : Math.max(1, surfaceView.getWidth());
                float vh = surfaceView == null ? 1 : Math.max(1, surfaceView.getHeight());
                float pvx = vw / 2f, pvy = vh / 2f;
                float kx = (zoomStartCx - pvx - zoomStartTx) / zoomStartScale + pvx;
                float ky = (zoomStartCy - pvy - zoomStartTy) / zoomStartScale + pvy;
                viewScale = ns;
                viewTx = cx - pvx - (kx - pvx) * ns;
                viewTy = cy - pvy - (ky - pvy) * ns;
                clampViewPan();
                applyZoom();
                updateZoomCtl();
                // 页面同款：捏合时黄点仍跟着手心
                curShowDotOnly(cx, cy);
                return;
            }
            if (touchMode == TM_ZOOM_SYS) {
                // 页面 `zoomG` 同款：每累计 10% 的张开/捏合走一格滚轮，光标跟着手心
                float sp = spanOfThree(e);
                float cx = centroidX(e, 3), cy = centroidY(e, 3);
                sendEvJson(moveJson(cx, cy));
                curShowDotOnly(cx, cy);
                if (sp > 1 && sysLastSpan > 1) sysAcc += Math.log(sp / sysLastSpan);
                sysLastSpan = sp;
                final double STEP = 0.10;
                if (Math.abs(sysAcc) >= STEP) {
                    int steps = (int) (sysAcc / STEP);
                    sysAcc -= steps * STEP;
                    if (steps != 0) sendEvJson("{\"t\":\"wheel\",\"d\":" + steps + "}");
                }
                return;
            }
            if (touchMode == TM_PAN) {
                float maxTx = (surfaceView == null ? 0 : surfaceView.getWidth()) * (viewScale - 1f) / 2f;
                float maxTy = (surfaceView == null ? 0 : surfaceView.getHeight()) * (viewScale - 1f) / 2f;
                viewTx = Math.max(-maxTx, Math.min(maxTx, panStartTx + (e.getX() - touchDownX)));
                viewTy = Math.max(-maxTy, Math.min(maxTy, panStartTy + (e.getY() - touchDownY)));
                applyZoom();
                // 页面原话：「放大平移时黄点仍跟着手指走」
                curShowDotOnly(e.getX(), e.getY());
                return;
            }
            if (touchMode == TM_SCROLL) { scrollStep(e); return; }
            if (touchMode == TM_RIGHT) {
                // 右键已按下时移动光标是正常鼠标行为（拖右键选中/移动文件都要用），网页版也这么做
                sendEvJson(moveJson(e.getX(), e.getY()));
                return;
            }
            if (touchMode == TM_PENDING) {
                // 拖动阈值（12dp）：没有它，手指落点的 5~20px 抖动会被当成拖拽，
                // 于是"想点一下"变成"把窗口拖走了" —— 网页版 2026-11-06 也踩过同一个坑。
                if (Math.hypot(e.getX() - touchDownX, e.getY() - touchDownY) < dp(12)) return;
                touchMode = TM_DRAG;
                stopLongPress();
                sendEvJson("{\"t\":\"down\",\"b\":0}");
            }
            if (touchMode == TM_DRAG) sendEvJson(moveJson(e.getX(), e.getY()));
            return;
        }
        if (a == MotionEvent.ACTION_POINTER_UP) {
            if (touchMode == TM_ZOOM || touchMode == TM_ZOOM_SYS) sysReleaseCtrl();
            if (touchMode == TM_SCROLL || touchMode == TM_ZOOM || touchMode == TM_ZOOM_SYS) touchMode = TM_NONE;
            return;
        }
        if (a == MotionEvent.ACTION_UP) {
            stopLongPress();
            if (touchMode == TM_ZOOM || touchMode == TM_SCROLL || touchMode == TM_ZOOM_SYS) {
                sysReleaseCtrl(); touchMode = TM_NONE; return;
            }
            if (touchMode == TM_PAN) {
                // 放大态：真拖动过就只平移（不点），没动过才算点击
                if (Math.hypot(e.getX() - touchDownX, e.getY() - touchDownY) < dp(10)) {
                    sendEvJson(moveJson(touchDownX, touchDownY));
                    long nowMs = System.currentTimeMillis();
                    boolean dbl = (nowMs - lastTapAt) < 320;
                    lastTapAt = dbl ? 0 : nowMs;
                    sendEvJson("{\"t\":\"click\",\"b\":0,\"n\":" + (dbl ? 2 : 1) + "}");
                }
                touchMode = TM_NONE;
                return;
            }
            if (touchMode == TM_RIGHT) {
                sendEvJson("{\"t\":\"up\",\"b\":1}");
                touchMode = TM_NONE;
                return;
            }
            if (touchMode == TM_SCROLL) { touchMode = TM_NONE; return; }
            if (touchMode == TM_DRAG) {
                sendEvJson(moveJson(e.getX(), e.getY()));
                sendEvJson("{\"t\":\"up\",\"b\":0}");
                touchMode = TM_NONE;
                return;
            }
            if (touchMode == TM_PENDING) {
                // 单击：落点用**按下点**（手指按下到抬起抖 5~20px 是常态，用抬手点会点哪偏哪）。
                // 用注入器的 click 事件（一次做完 down+up），不会留"按键卡住"。
                long nowMs = System.currentTimeMillis();
                boolean dbl = (nowMs - lastTapAt) < 320;
                lastTapAt = dbl ? 0 : nowMs;
                sendEvJson(moveJson(touchDownX, touchDownY));
                sendEvJson("{\"t\":\"click\",\"b\":0,\"n\":" + (dbl ? 2 : 1) + "}");
                touchMode = TM_NONE;
            }
            return;
        }
        if (a == MotionEvent.ACTION_CANCEL) {
            stopLongPress();
            if (touchMode == TM_DRAG) sendEvJson("{\"t\":\"up\",\"b\":0}");
            if (touchMode == TM_RIGHT) sendEvJson("{\"t\":\"up\",\"b\":1}");
            touchMode = TM_NONE;
        }
    }

    // 2026-11-25（#3 长按进度环 · 页面 `#paRing`）：按住 550ms 才触发右键，这 0.55 秒里原来屏幕上
    // 什么都没有 → 用户以为没按到就提前松手（页面注释原话）。现在画一圈进度，转满变绿 = 右键已触发。
    // 尺寸/颜色全照页面 CSS：40dp 圆、2.5dp 描边、底环 rgba(53,214,196,.25)、本体 #35D6C4、完成 #6EE7A0。
    private static final long PA_LONG_MS = 550;
    private volatile boolean ringActive = false, ringOk = false;
    private volatile long ringAt = 0, ringOkAt = 0;
    private volatile float ringX = 0, ringY = 0;

    /** 长按 550ms = 右键（与网页版同一套语义；远控里没有右键等于用不了上下文菜单）。 */
    private void startLongPress(float vx, float vy) {
        stopLongPress();
        ringX = ovX(vx);
        ringY = ovY(vy);
        ringAt = System.currentTimeMillis();
        // 控制关着（只读）时不给进度环：页面那边 overlay 是 pointer-events:none，本来就不会有反馈，
        // 而且这里也不会有右键真的发出去 —— 画个进度环等于骗用户。
        ringActive = controlOn;
        ringOk = false; ringOkAt = 0;
        longPressRun = new Runnable() {
            @Override public void run() {
                if (touchMode != TM_PENDING) return;
                touchMode = TM_RIGHT;
                sendEvJson("{\"t\":\"down\",\"b\":1}");
                ringOk = true;
                ringOkAt = System.currentTimeMillis();    // 变绿，300ms 后自己消失
            }
        };
        ui.postDelayed(longPressRun, PA_LONG_MS);
    }

    private void stopLongPress() {
        try { if (longPressRun != null) ui.removeCallbacks(longPressRun); } catch (Throwable ignored) { }
        longPressRun = null;
        // 环：没触发就立刻撤；已经触发过的留给绘制那边 300ms 淡出（页面 stopLongRing 同款）
        if (ringActive && !ringOk) ringActive = false;
    }

    /** 双指：光标固定在两指中点，只累计纵向位移发滚轮（网页版同款，18dp 一格）。 */
    private void startScroll(MotionEvent e) {
        stopLongPress();
        touchMode = TM_SCROLL;
        scrollAccum = 0;
        float cy = (e.getY(0) + e.getY(1)) / 2f;
        float cx = (e.getX(0) + e.getX(1)) / 2f;
        scrollLastY = cy;
        sendEvJson(moveJson(cx, cy));
    }

    private void scrollStep(MotionEvent e) {
        int cnt = e.getPointerCount();
        if (cnt < 2) return;
        float cy = (e.getY(0) + e.getY(1)) / 2f;
        scrollAccum += (scrollLastY - cy);   // 手指上滑 → 正值 → 滚轮向上（与网页版符号一致）
        scrollLastY = cy;
        int step = Math.max(1, dp(18));
        int notch = (int) (scrollAccum / step);
        if (notch == 0) return;
        scrollAccum -= notch * step;
        sendEvJson("{\"t\":\"wheel\",\"d\":" + notch + "}");
    }

    private String moveJson(float vx, float vy) {
        int cx = mapX(vx), cy = mapY(vy);
        // 2026-11-25（控制总闸）：只读模式下连"本地落位"都不做 —— 电脑没动，画面上就不该动。
        if (controlOn) curLocalPlace(cx, cy, vx, vy);
        // 2026-11-24（光标显示）：**每一条下发的 move 都顺带做一次本地落位**。
        // 这就是页面 `window.__paCurLocal(pm.x, pm.y)` 的调用点 —— 页面在触摸/外接鼠标两条路上
        // 都是"发 move 的同时立刻把光标画到那儿"，原生原来只等 /ws-exp 回传，所以光标永远慢半拍、
        // 停了还往回跳（用户说的"显示很奇怪"）。放在这里 = 覆盖所有发 move 的地方，不用逐处加。
        curLocalPlace(cx, cy, vx, vy);
        return "{\"t\":\"move\",\"x\":" + cx + ",\"y\":" + cy + "}";
    }

    // =========================================================================
    //      外接鼠标（2026-11-24 P1·完美移植的最后一块真缺口）
    //
    // 网页版那条路是现成范本（`MainActivity.PaWebView.onGenericMotionEvent` +
    // `Activity.onGenericMotionEvent` 的按键位掩码差分 + `requestPointerCapture`），
    // 原生这边**一个都没有** —— 所以滚轮无效、右键被当左键、游戏（指针锁定）完全不能用。
    //
    // 协议与页面/壳体完全一致（服务端 `/ws-input` 直接透传给 `input.exe`）：
    //   {"t":"wheel","d":±n}  滚轮，单位=格（input.cs 里 ×120）
    //   {"t":"hwheel","d":±n} 横向滚轮（倾斜滚轮/触控板）
    //   {"t":"down"|"up","b":0|1|2}  左/右/中键（input.cs 的 FlagFor：0=左 1=右 2=中）
    //   {"t":"mm","dx":..,"dy":..}   相对位移（捕获模式，3D/指针锁定程序只认这个）
    //
    // 这台 RMX8899 没有鼠标设备，编码逻辑用 `--es action wheel-test` 打协议自检；
    // 真滚轮/右键的手感由用户接鼠标验（判据见交接文档）。
    // =========================================================================
    private float wheelAcc = 0;                    // 一格 = 1.0（与 PaWebView 同一口径；余量留着，慢滚不丢、快滚不翻倍）
    private int mouseBtnState = 0;                 // getButtonState() 位掩码快照
    private final java.util.List<Integer> mouseHeld = new java.util.ArrayList<Integer>();
    private volatile boolean mouseCapture = false; // 捕获模式（游戏/指针锁定）
    private long lastHoverMoveAt = 0;

    /** 滚轮只取"整格"，余量累积（AXIS_VSCROLL 正 = 向上，页面约定 d>0 = 向上 → 直接透传，与网页版一致）。 */
    private void handleWheelAxes(float v, float h) {
        if (v != 0f) {
            wheelAcc += v;
            int steps = (int) wheelAcc;
            if (steps != 0) {
                wheelAcc -= steps;
                sendEvJson("{\"t\":\"wheel\",\"d\":" + steps + "}");
                Log.i(TAG, "鼠标滚轮 d=" + steps + "（axis=" + v + "）");
            }
        }
        if (h != 0f) {
            int hs = (int) h;
            if (hs != 0) {
                sendEvJson("{\"t\":\"hwheel\",\"d\":" + hs + "}");
                Log.i(TAG, "鼠标横向滚轮 d=" + hs);
            }
        }
    }

    /**
     * 按键身份**只认 `getButtonState()` 位掩码**（AGENTS §9 实测：这台机 getActionButton() 恒 0，
     * 组合键时 state 只报最后按下的那个）。所以：按下看"新增的位"，抬起看"消失的位"，
     * 位没变（组合键）就按最常用的推断成左键 —— 宁可多发也不漏发（服务端按 b 去重）。
     */
    private void handleMouseButtons(MotionEvent ev, boolean press) {
        int st = ev.getButtonState();
        // 2026-11-25（用户实测「左键又默认按了一下右键」）：
        //   ① 同一次物理点击原来被"通用运动 + 触摸"两条路各处理一次 → 现在只有通用运动这条调这里；
        //   ② 按钮身份**优先用 getActionButton()**（它是"这一下具体是哪个键"，位掩码差分在
        //      state 丢掉前一次按键时会把左键算成右键）；拿不到（这台机可能是恒 0）才退回差分。
        //   ③ 抬起时**不要先 remove 再交给 onRightButtonPhysical** —— 那样它里面 remove 失败、
        //      补发的 up 就发不出去 → 电脑上右键卡住（日志里 down b:1 比 up b:1 多 4 次就是这么来的）。
        int ab = 0;
        try { ab = ev.getActionButton(); } catch (Throwable ignored) { }
        if (press) {
            int newBits = st & ~mouseBtnState;
            mouseBtnState = st;
            int b;
            if (ab == MotionEvent.BUTTON_SECONDARY) b = 1;
            else if (ab == MotionEvent.BUTTON_TERTIARY) b = 2;
            else if (ab == MotionEvent.BUTTON_PRIMARY) b = 0;
            else if ((newBits & MotionEvent.BUTTON_SECONDARY) != 0) b = 1;
            else if ((newBits & MotionEvent.BUTTON_TERTIARY) != 0) b = 2;
            else if ((newBits & MotionEvent.BUTTON_PRIMARY) != 0) b = 0;
            else b = 0;
            btnDiag(press, st, ab, b);
            // 2026-11-25（页面 paGameRightToggle 语义）：右键在**捕获模式 + 开关式**下走"点一下保持"
            if (b == 1) { onRightButtonPhysical(true); return; }
            if (!mouseHeld.contains(Integer.valueOf(b))) {
                mouseHeld.add(Integer.valueOf(b));
                sendEvJson("{\"t\":\"down\",\"b\":" + b + "}");
                Log.i(TAG, "鼠标按下 b=" + b + "（state=" + st + " ab=" + ab + "）");
            }
        } else {
            mouseBtnState = st;
            int b = -1;
            if (st == 0) {
                if (!mouseHeld.isEmpty()) b = mouseHeld.get(mouseHeld.size() - 1).intValue();   // 只看不删
            } else {
                for (int i = mouseHeld.size() - 1; i >= 0; i--) {
                    int cand = mouseHeld.get(i).intValue();
                    int bit = cand == 1 ? MotionEvent.BUTTON_SECONDARY
                            : cand == 2 ? MotionEvent.BUTTON_TERTIARY : MotionEvent.BUTTON_PRIMARY;
                    if ((st & bit) == 0) { b = cand; break; }                                    // 只看不删
                }
            }
            btnDiag(press, st, ab, b);
            // 2026-11-25：右键抬起交给开关式那一支（内部自己 remove + 发 up）
            if (b == 1) { onRightButtonPhysical(false); return; }
            if (b >= 0) {
                mouseHeld.remove(Integer.valueOf(b));
                sendEvJson("{\"t\":\"up\",\"b\":" + b + "}");
                Log.i(TAG, "鼠标抬起 b=" + b + "（state=" + st + " ab=" + ab + "）");
            }
        }
    }

    /** 鼠标按键前 12 次打点：真机上一眼看出"这台机到底把左键报成哪一位"。 */
    private volatile int btnDiagN = 0;
    private void btnDiag(boolean press, int st, int ab, int b) {
        if (btnDiagN >= 12) return;
        btnDiagN++;
        try {
            Log.i(TAG, "mouse-btn #" + btnDiagN + (press ? " 按下" : " 抬起") + " state=" + st + " actionButton=" + ab
                    + " → b=" + b + "（0=左 1=右 2=中）");
        } catch (Throwable ignored) { }
    }

    /** 2026-11-25：容错的 parseInt（别的地方都用 try/catch，这里做个小的）。 */
    private static int parseIntSafe(String s, int def) {
        try { return Integer.parseInt(str(s).trim()); } catch (Throwable ignored) { return def; }
    }

    // =========================================================================
    // 画质档位选择（2026-11-25 · 照页面 `app/page.mjs:12999` 的三个下拉框）
    //
    // 页面档位表（一字不差搬过来）：
    //   分辨率 20 档 640/800/960/1024/1152/1280/1366/1440/1536/1600/1680/1728/1800/1920/2048/2160/2304/2368/2432/2560
    //   帧率     30 / 60 / 90 / 120 / 240（需设备支持）
    //   码率     8 / 12 / 15 / 20 / 30 / 50 / 80 / 100 Mbps（页面带"≈GB/时"估算）
    //   页面原话："流量只由码率决定；分辨率/帧率改的是清晰度和流畅度，几乎不加减流量"
    //
    // 原生原来只有"切到下一档"的循环 —— 用户没法直接点到想要的档（我自己设 1728/60/30M 时就得算循环次数）。
    // =========================================================================
    private static final int[] Q_WIDTHS = { 640, 800, 960, 1024, 1152, 1280, 1366, 1440, 1536, 1600, 1680,
            1728, 1800, 1920, 2048, 2160, 2304, 2368, 2432, 2560 };
    private static final int[] Q_FPS = { 30, 60, 90, 120, 240 };
    private static final int[] Q_KBPS = { 8000, 12000, 15000, 20000, 30000, 50000, 80000, 100000 };

    /** 2026-11-25 真机事故修正：页面手选档位**默认不落盘**（「固定这个选择」不勾就不写电脑配置），
     *  否则一个查看端随手点 1280 就把所有人的配置永久降档。这里同款：`pinQuality` 关（默认）→ persist:false。 */
    private void postQualityManual(final int w, final int f, final int k, final String why) {
        setHud("原生播放器 · " + why + "…");
        new Thread(new Runnable() {
            @Override public void run() {
                try {
                    String url = joinHttp(base, "/h264-quality") + "?k=" + enc(key);
                    String body = "{\"client\":\"" + client + "\",\"width\":" + w + ",\"fps\":" + f
                            + ",\"kbps\":" + k + ",\"auto\":false,\"persist\":" + (pinQuality ? "true" : "false")
                            + ",\"explicitDown\":true}";   // 用户手选 = 允许下调（服务端 persist-guard 只放行显式降档）
                    String r = httpPostBody(url, body, false);
                    int rw = jNum(r, "width"), rf = jNum(r, "fps"), rk = jNum(r, "kbps");
                    // 2026-11-25（真机踩到）：手选 30fps 后，`maybeRaiseFpsForResolution`（"按像素预算补提帧率"）
                    // 把 30 当成"自己算错的档"又顶回 60。用户手选必须赢：标记已提过 + 记住这次是用户要的帧率。
                    fpsRaiseTried = true;
                    lastAskedFps = rf > 0 ? rf : f;
                    Log.i(TAG, "手动画质 请求 " + w + "@" + f + "/" + (k / 1000) + "M → 服务端给 "
                            + rw + "x" + rf + "@" + (rk / 1000) + "M");
                    setHud("原生播放器 · 已切到 " + rw + " 宽 · " + rf + "fps · " + (rk / 1000) + "M");
                    // 改完把设置面板重开一次，让里面的"当前档"跟着变
                    ui.postDelayed(new Runnable() { @Override public void run() { reopenSettingsSafely(); } }, 900);
                } catch (Throwable e) {
                    setHud("原生播放器 · 改画质失败：" + e.getMessage());
                }
            }
        }, "quality").start();
    }

    private void reopenSettingsSafely() {
        try { if (setOverlay != null) openNativeSettings(); } catch (Throwable ignored) { }
    }

    /** 通用：竖向滚动单选列表（三个档位选择器共用；20 项要能滚）。 */
    private void pickList(String title, final String[] labels, final Runnable[] actions) {
        try {
            android.widget.LinearLayout box = new android.widget.LinearLayout(this);
            box.setOrientation(android.widget.LinearLayout.VERTICAL);
            box.setPadding(dp(6), dp(4), dp(6), dp(4));
            final android.app.AlertDialog dlg = new android.app.AlertDialog.Builder(this)
                    .setTitle(title).setNegativeButton("取消", null).create();
            for (int i = 0; i < labels.length; i++) {
                final Runnable a = actions[i];
                Button b = new Button(this);
                b.setText(labels[i]);
                b.setAllCaps(false);
                b.setTextSize(13f);
                b.setTextColor(C_TX);
                b.setBackground(btnBg(10));
                try { b.setStateListAnimator(null); } catch (Throwable ignored) { }
                b.setPadding(dp(8), dp(10), dp(8), dp(10));
                android.widget.LinearLayout.LayoutParams lp = new android.widget.LinearLayout.LayoutParams(
                        android.widget.LinearLayout.LayoutParams.MATCH_PARENT,
                        android.widget.LinearLayout.LayoutParams.WRAP_CONTENT);
                lp.setMargins(dp(2), dp(2), dp(2), dp(2));
                b.setLayoutParams(lp);
                b.setOnClickListener(new View.OnClickListener() {
                    @Override public void onClick(View v) {
                        try { dlg.dismiss(); } catch (Throwable ignored) { }
                        try { a.run(); } catch (Throwable e) { Log.w(TAG, "pickList: " + e); }
                    }
                });
                box.addView(b);
            }
            android.widget.ScrollView sv = new android.widget.ScrollView(this);
            sv.addView(box);
            dlg.setView(sv);
            dlg.show();
            try {
                android.view.Window w = dlg.getWindow();
                if (w != null) {
                    android.util.DisplayMetrics dm = getResources().getDisplayMetrics();
                    w.setLayout(Math.round(dm.widthPixels * 0.46f), Math.round(dm.heightPixels * 0.78f));
                }
            } catch (Throwable ignored) { }
        } catch (Throwable e) { setHud("原生播放器 · 列表失败：" + e); }
    }

    private void pickQualityWidth() {
        new Thread(new Runnable() { @Override public void run() {
            final int[] c = fetchQualityCaps();
            runOnUiThread(new Runnable() { @Override public void run() {
                int maxW = c[0] > 0 ? c[0] : 2560;
                int cur = c[3] > 0 ? c[3] : streamW;
                final int f = c[4] > 0 ? c[4] : streamFps;
                final int k = c[5] > 0 ? c[5] : 30000;
                java.util.List<String> lb = new java.util.ArrayList<String>();
                java.util.List<Runnable> ac = new java.util.ArrayList<Runnable>();
                for (final int wv : Q_WIDTHS) {
                    if (wv > maxW) continue;
                    lb.add(wv + " 宽" + (wv == cur ? "　← 当前" : ""));
                    ac.add(new Runnable() { public void run() { postQualityManual(wv, f, k, "改分辨率到 " + wv); } });
                }
                pickList("分辨率（这台电脑上限 " + maxW + "）", lb.toArray(new String[0]), ac.toArray(new Runnable[0]));
            } });
        } }, "q-pick-w").start();
    }

    private void pickQualityFps() {
        new Thread(new Runnable() { @Override public void run() {
            final int[] c = fetchQualityCaps();
            runOnUiThread(new Runnable() { @Override public void run() {
                int maxF = c[1] > 0 ? c[1] : 120;
                int cur = c[4] > 0 ? c[4] : streamFps;
                final int w = c[3] > 0 ? c[3] : streamW;
                final int k = c[5] > 0 ? c[5] : 30000;
                java.util.List<String> lb = new java.util.ArrayList<String>();
                java.util.List<Runnable> ac = new java.util.ArrayList<Runnable>();
                for (final int fv : Q_FPS) {
                    if (fv > maxF) continue;
                    lb.add(fv + " fps" + (fv == 240 ? "（需设备支持）" : "") + (fv == cur ? "　← 当前" : ""));
                    ac.add(new Runnable() { public void run() { postQualityManual(w, fv, k, "改帧率到 " + fv); } });
                }
                pickList("帧率（这台电脑上限 " + maxF + "）", lb.toArray(new String[0]), ac.toArray(new Runnable[0]));
            } });
        } }, "q-pick-f").start();
    }

    private void pickQualityKbps() {
        new Thread(new Runnable() { @Override public void run() {
            final int[] c = fetchQualityCaps();
            runOnUiThread(new Runnable() { @Override public void run() {
                int maxK = c[2] > 0 ? c[2] : 50000;
                int cur = c[5] > 0 ? c[5] : 30000;
                final int w = c[3] > 0 ? c[3] : streamW;
                final int f = c[4] > 0 ? c[4] : streamFps;
                java.util.List<String> lb = new java.util.ArrayList<String>();
                java.util.List<Runnable> ac = new java.util.ArrayList<Runnable>();
                for (final int kv : Q_KBPS) {
                    if (kv > maxK) continue;
                    // 页面同款估算：1 Mbps ≈ 0.45 GB/时
                    String gb = String.format(java.util.Locale.US, "%.1f", kv / 1000.0 * 0.45);
                    lb.add((kv / 1000) + " Mbps（≈" + gb + " GB/时）" + (kv == cur ? "　← 当前" : ""));
                    ac.add(new Runnable() { public void run() { postQualityManual(w, f, kv, "改码率到 " + (kv / 1000) + "M"); } });
                }
                pickList("码率（上限 " + (maxK / 1000) + "M；流量只由码率决定）", lb.toArray(new String[0]), ac.toArray(new Runnable[0]));
            } });
        } }, "q-pick-k").start();
    }
    // =========================================================================
    //   #2 右键「按住 / 开关」语义（2026-11-25 完美移植 · 页面 `__paGameMouse.rightMode`）
    //
    // 背景（页面注释原话）：游戏模式右键原来只有"开关式"（点一下一直按住），那是 2026-11-21 为了
    // 绕开"系统不投递第二个鼠标键、没法边瞄准边开火"的权宜之计；2026-11-22 改成可选，默认 **hold**
    // （物理语义：按下开镜、松开结束）。toggle 才能"边瞄准边开火"。
    // 只在**捕获模式**（游戏/指针锁定）下生效 —— 页面也是只在 paGameOn() 时走这套。
    // =========================================================================
    private volatile boolean gameRightToggle = false;   // false=按住（默认）/ true=点一下保持
    private volatile boolean gameRightHeld = false;     // 开关式下"当前是否按着"

    private void onRightButtonPhysical(boolean down) {
        if (mouseCapture && gameRightToggle) {
            if (!down) return;                          // 开关式：物理抬起不影响
            if (gameRightHeld) {
                gameRightHeld = false;
                sendEvJson("{\"t\":\"up\",\"b\":1}");
            } else {
                gameRightHeld = true;
                sendEvJson("{\"t\":\"down\",\"b\":1}");
            }
            Log.i(TAG, "右键（开关式）→ " + (gameRightHeld ? "按住" : "松开"));
            return;
        }
        if (down) {
            if (!mouseHeld.contains(Integer.valueOf(1))) {
                mouseHeld.add(Integer.valueOf(1));
                sendEvJson("{\"t\":\"down\",\"b\":1}");
                Log.i(TAG, "鼠标按下 b=1（按住式）");
            }
        } else {
            if (mouseHeld.remove(Integer.valueOf(1))) {
                sendEvJson("{\"t\":\"up\",\"b\":1}");
                Log.i(TAG, "鼠标抬起 b=1（按住式）");
            }
        }
    }

    /** 开关式留下的"按住的右键"必须收干净（切捕获/切后台/退出），否则远端右键一直按着。 */
    private void releaseGameRight(String why) {
        if (!gameRightHeld) return;
        gameRightHeld = false;
        sendEvJson("{\"t\":\"up\",\"b\":1}");
        Log.i(TAG, "右键（开关式）补发 up（" + why + "）");
    }

    /** 滚轮/悬停/侧键都在这里（Activity 级，因为 SurfaceView 只吃触摸）。 */
    @Override public boolean onGenericMotionEvent(MotionEvent ev) {
        try {
            if (ev == null) return super.onGenericMotionEvent(ev);
            int a = ev.getActionMasked();
            boolean isMouse = (ev.getSource() & android.view.InputDevice.SOURCE_MOUSE) == android.view.InputDevice.SOURCE_MOUSE;
            if (a == MotionEvent.ACTION_SCROLL) {
                handleWheelAxes(ev.getAxisValue(MotionEvent.AXIS_VSCROLL), ev.getAxisValue(MotionEvent.AXIS_HSCROLL));
                return true;
            }
            if (isMouse && a == MotionEvent.ACTION_HOVER_MOVE && !mouseCapture) {
                // 不按键也能看到远端光标跟着走（网页版同源；8ms 节流够 120Hz 鼠标）
                //
                // 2026-11-25（用户实测："点一下鼠标，光标就飞一下"）——真因就在这一行：
                //   · **hover 事件到的是 Activity**，坐标系是**窗口坐标**（rawX - 116 挖孔偏移）；
                //   · 而**点击/触摸**走 `surfaceView.setOnTouchListener`，坐标系是**视图局部坐标**。
                //   SurfaceView 是居中 letterbox 的，在窗口里 left=254 → 两条路差 254 视图 px
                //   （换算到采集坐标 254/1728*2560 ≈ 376 px）。于是：移动时发的是偏了的位置
                //   （本地落位也一起偏，所以"鼠标和光标对不上但不跳"），一按下左键走的又是正确坐标
                //   → 光标当场跳回去 = "飞一下"；再一动又跳回偏的位置。
                // 修法：hover 也换算成**视图局部坐标**，和点击走同一套。
                long now = System.currentTimeMillis();
                if (now - lastHoverMoveAt >= 8) {
                    lastHoverMoveAt = now;
                    // 窗口坐标 → 视图局部未缩放坐标（和点击同一个参照系；见 toViewLocal 的注释）
                    float[] lc = toViewLocal(ev.getRawX(), ev.getRawY());
                    float hx = lc[0], hy = lc[1];
                    if (!hoverLogged) {
                        hoverLogged = true;
                        try {
                            Log.i(TAG, "hover 坐标换算 window=(" + Math.round(ev.getX()) + "," + Math.round(ev.getY())
                                    + ") raw=(" + Math.round(ev.getRawX()) + "," + Math.round(ev.getRawY()) + ")"
                                    + " surfLeft/Top=" + (surfaceView == null ? "?" : surfaceView.getLeft() + "/" + surfaceView.getTop())
                                    + " zoom=" + viewScale
                                    + " → local=(" + Math.round(hx) + "," + Math.round(hy) + ")"
                                    + " → capture=(" + mapX(hx) + "," + mapY(hy) + ")");
                        } catch (Throwable ignored) { }
                    }
                    sendEvJson(moveJson(hx, hy));
                }
                return true;
            }
            if (a == MotionEvent.ACTION_BUTTON_PRESS || a == MotionEvent.ACTION_BUTTON_RELEASE) {
                handleMouseButtons(ev, a == MotionEvent.ACTION_BUTTON_PRESS);
                return true;
            }
        } catch (Throwable t) {
            try { Log.w(TAG, "genericMotion: " + t); } catch (Throwable ignored) { }
        }
        return super.onGenericMotionEvent(ev);
    }

    /** 捕获模式（游戏/指针锁定）：绝对定位对每帧把光标锁回中心的 3D 程序完全无效，只能发相对位移。 */
    private boolean handleCapturedPointer(MotionEvent ev) {
        try {
            int a = ev.getActionMasked();
            if (a == MotionEvent.ACTION_MOVE || a == MotionEvent.ACTION_HOVER_MOVE) {
                float dx = ev.getAxisValue(MotionEvent.AXIS_RELATIVE_X);
                float dy = ev.getAxisValue(MotionEvent.AXIS_RELATIVE_Y);
                if (dx == 0f && dy == 0f) { dx = ev.getX(); dy = ev.getY(); }   // 捕获态里 X/Y 本身就是增量
                if (dx != 0f || dy != 0f) {
                    sendEvJson("{\"t\":\"mm\",\"dx\":" + Math.round(dx) + ",\"dy\":" + Math.round(dy) + "}");
                    // 页面 `__paCurPredict(dx,dy)` 的调用点：预测开关（paPredOn）开着才外推，默认关
                    curPredict(dx, dy);
                }
            } else if (a == MotionEvent.ACTION_BUTTON_PRESS || a == MotionEvent.ACTION_BUTTON_RELEASE) {
                handleMouseButtons(ev, a == MotionEvent.ACTION_BUTTON_PRESS);
            } else if (a == MotionEvent.ACTION_DOWN || a == MotionEvent.ACTION_UP) {
                handleMouseButtons(ev, a == MotionEvent.ACTION_DOWN);
            }
            return true;
        } catch (Throwable ignored) { }
        return false;
    }

    private void toggleMouseCapture() {
        try {
            mouseCapture = !mouseCapture;
            if (mouseCapture) {
                surfaceView.setFocusable(true);
                surfaceView.setFocusableInTouchMode(true);
                surfaceView.requestFocus();
                surfaceView.requestPointerCapture();
                setHud("原生播放器 · 鼠标捕获已开（游戏/3D 用；左键=点，右键="
                        + (gameRightToggle ? "开关式（点一下保持）" : "按住（松开即结束）")
                        + "，Esc 类功能用「快捷键」）");
            } else {
                try { surfaceView.releasePointerCapture(); } catch (Throwable ignored) { }
                // 2026-11-25：开关式留下的"按住的右键"也要收，否则远端一直按着右键
                releaseGameRight("关捕获");
                mouseHeld.clear();
                mouseBtnState = 0;
                setHud("原生播放器 · 鼠标捕获已关（回到触屏语义）");
            }
            Log.i(TAG, "鼠标捕获 = " + mouseCapture);
        } catch (Throwable t) {
            mouseCapture = false;
            try { Log.w(TAG, "pointerCapture 失败: " + t); } catch (Throwable ignored) { }
            setHud("原生播放器 · 这台设备不支持鼠标捕获");
        }
    }

    // =========================================================================
    //   2026-11-25（**完美移植**：硬件键盘 + 文字输入）—— 网页版有、原生原来一条都没有
    //
    // 页面那条路：`MainActivity.dispatchKeyEvent`（Android 键 → DOM code/key）→ 页面
    //   `keydown/keyup` → `{t:'key', vk, down}`；中文走「输入」条 → `{t:'text', s}`
    //   （input.exe 用 KEYEVENTF_UNICODE 直接敲字符）。原生这两条都缺：
    //   接上键盘只能看到电脑毫无反应、也没法把一段中文打到电脑上。
    //
    // 必须守住的三点（与页面注释同源，都是踩过的坑）：
    //   ① 修饰键 down/up 必须成对 —— 少了 up 电脑上会卡住 Ctrl/Shift（粘键），
    //      表现为「莫名其妙全选 / 快捷键全乱」，用户只会以为电脑坏了；
    //   ② 长按自动重复要自己转（SendInput 注入的键电脑那边不会自己重复）；
    //   ③ 切后台/失焦要把按着的键全部补 up。
    // =========================================================================

    /** Android 物理键 → Windows 虚拟键码（照页面 `VK_BY_CODE` / `vkFromCode` 同一张表）。0 = 不转发。 */
    private static int vkFromAndroid(int kc) {
        if (kc >= android.view.KeyEvent.KEYCODE_A && kc <= android.view.KeyEvent.KEYCODE_Z) {
            return 'A' + (kc - android.view.KeyEvent.KEYCODE_A);
        }
        if (kc >= android.view.KeyEvent.KEYCODE_0 && kc <= android.view.KeyEvent.KEYCODE_9) {
            return '0' + (kc - android.view.KeyEvent.KEYCODE_0);
        }
        if (kc >= android.view.KeyEvent.KEYCODE_F1 && kc <= android.view.KeyEvent.KEYCODE_F12) {
            return 0x70 + (kc - android.view.KeyEvent.KEYCODE_F1);
        }
        if (kc >= android.view.KeyEvent.KEYCODE_NUMPAD_0 && kc <= android.view.KeyEvent.KEYCODE_NUMPAD_9) {
            return 0x60 + (kc - android.view.KeyEvent.KEYCODE_NUMPAD_0);
        }
        switch (kc) {
            case android.view.KeyEvent.KEYCODE_DEL: return 0x08;            // Backspace
            case android.view.KeyEvent.KEYCODE_TAB: return 0x09;
            case android.view.KeyEvent.KEYCODE_ENTER: return 0x0D;
            case android.view.KeyEvent.KEYCODE_NUMPAD_ENTER: return 0x0D;
            case android.view.KeyEvent.KEYCODE_ESCAPE: return 0x1B;
            case android.view.KeyEvent.KEYCODE_SPACE: return 0x20;
            case android.view.KeyEvent.KEYCODE_CAPS_LOCK: return 0x14;
            case android.view.KeyEvent.KEYCODE_SHIFT_LEFT:
            case android.view.KeyEvent.KEYCODE_SHIFT_RIGHT: return 0x10;
            case android.view.KeyEvent.KEYCODE_CTRL_LEFT:
            case android.view.KeyEvent.KEYCODE_CTRL_RIGHT: return 0x11;
            case android.view.KeyEvent.KEYCODE_ALT_LEFT:
            case android.view.KeyEvent.KEYCODE_ALT_RIGHT: return 0x12;
            case android.view.KeyEvent.KEYCODE_META_LEFT: return 0x5B;
            case android.view.KeyEvent.KEYCODE_META_RIGHT: return 0x5C;
            case android.view.KeyEvent.KEYCODE_FORWARD_DEL: return 0x2E;
            case android.view.KeyEvent.KEYCODE_INSERT: return 0x2D;
            case android.view.KeyEvent.KEYCODE_MOVE_HOME: return 0x24;
            case android.view.KeyEvent.KEYCODE_MOVE_END: return 0x23;
            case android.view.KeyEvent.KEYCODE_PAGE_UP: return 0x21;
            case android.view.KeyEvent.KEYCODE_PAGE_DOWN: return 0x22;
            case android.view.KeyEvent.KEYCODE_DPAD_LEFT: return 0x25;
            case android.view.KeyEvent.KEYCODE_DPAD_UP: return 0x26;
            case android.view.KeyEvent.KEYCODE_DPAD_RIGHT: return 0x27;
            case android.view.KeyEvent.KEYCODE_DPAD_DOWN: return 0x28;
            case android.view.KeyEvent.KEYCODE_SEMICOLON: return 0xBA;
            case android.view.KeyEvent.KEYCODE_EQUALS: return 0xBB;
            case android.view.KeyEvent.KEYCODE_COMMA: return 0xBC;
            case android.view.KeyEvent.KEYCODE_MINUS: return 0xBD;
            case android.view.KeyEvent.KEYCODE_PERIOD: return 0xBE;
            case android.view.KeyEvent.KEYCODE_SLASH: return 0xBF;
            case android.view.KeyEvent.KEYCODE_GRAVE: return 0xC0;
            case android.view.KeyEvent.KEYCODE_LEFT_BRACKET: return 0xDB;
            case android.view.KeyEvent.KEYCODE_BACKSLASH: return 0xDC;
            case android.view.KeyEvent.KEYCODE_RIGHT_BRACKET: return 0xDD;
            case android.view.KeyEvent.KEYCODE_APOSTROPHE: return 0xDE;
            case android.view.KeyEvent.KEYCODE_NUMPAD_ADD: return 0x6B;
            case android.view.KeyEvent.KEYCODE_NUMPAD_SUBTRACT: return 0x6D;
            case android.view.KeyEvent.KEYCODE_NUMPAD_MULTIPLY: return 0x6A;
            case android.view.KeyEvent.KEYCODE_NUMPAD_DIVIDE: return 0x6F;
            case android.view.KeyEvent.KEYCODE_NUMPAD_DOT: return 0x6E;
            default: return 0;
        }
    }

    // 按着的物理键（keyCode → vk）与"同一个 vk 按了几个"（左右 Shift 共用 0x10，不能提前发 up）
    private final java.util.Map<Integer, Integer> heldKeyVk = new java.util.HashMap<Integer, Integer>();
    private final java.util.Map<Integer, Integer> heldVkCount = new java.util.HashMap<Integer, Integer>();

    private void sendKey(int vk, boolean down) {
        sendEvJson("{\"t\":\"key\",\"vk\":" + vk + ",\"down\":" + (down ? 1 : 0) + "}");
    }

    /** 切后台/失焦/退出时把按着的键全部补 up（只补 up，绝不补 down）。 */
    private void releaseAllKeys(String why) {
        try {
            if (heldKeyVk.isEmpty()) return;
            java.util.Set<Integer> vks = new java.util.HashSet<Integer>(heldKeyVk.values());
            heldKeyVk.clear();
            heldVkCount.clear();
            for (Integer vk : vks) if (vk != null) sendKey(vk.intValue(), false);
            Log.i(TAG, "键盘：补发 " + vks.size() + " 个键的 up（" + why + "）");
        } catch (Throwable ignored) { }
    }

    /**
     * 硬件键盘直通：外接键盘的每个按键都注入电脑（页面 `keydown/keyup` → `{t:'key'}` 的同一条协议）。
     * 返回/音量/Home 保留系统语义；自己弹的对话框（AlertDialog）有独立窗口，不会走到这里。
     */
    @Override public boolean dispatchKeyEvent(android.view.KeyEvent ev) {
        try {
            if (ev == null) return super.dispatchKeyEvent(ev);
            // 2026-11-25（控制总闸）：只读模式下键盘不转发，也不吞键（交给系统）。
            if (!controlOn) return super.dispatchKeyEvent(ev);
            int kc = ev.getKeyCode();
            if (kc == android.view.KeyEvent.KEYCODE_BACK || kc == android.view.KeyEvent.KEYCODE_HOME
                    || kc == android.view.KeyEvent.KEYCODE_MENU
                    || kc == android.view.KeyEvent.KEYCODE_VOLUME_UP
                    || kc == android.view.KeyEvent.KEYCODE_VOLUME_DOWN
                    || kc == android.view.KeyEvent.KEYCODE_VOLUME_MUTE) {
                return super.dispatchKeyEvent(ev);          // 既有语义：返回/音量交给系统
            }
            int vk = vkFromAndroid(kc);
            if (vk == 0) return super.dispatchKeyEvent(ev);  // 认不出的键也交回系统
            boolean mod = (vk == 0x10 || vk == 0x11 || vk == 0x12 || vk == 0x5B || vk == 0x5C);
            int act = ev.getAction();
            if (act == android.view.KeyEvent.ACTION_DOWN) {
                if (ev.getRepeatCount() == 0) {
                    if (heldKeyVk.containsKey(Integer.valueOf(kc))) return true;   // 已经按着
                    heldKeyVk.put(Integer.valueOf(kc), Integer.valueOf(vk));
                    Integer n0 = heldVkCount.get(Integer.valueOf(vk));
                    int n = (n0 == null ? 0 : n0.intValue()) + 1;
                    heldVkCount.put(Integer.valueOf(vk), Integer.valueOf(n));
                    if (n == 1) sendKey(vk, true);
                } else if (!mod) {
                    // 长按自动重复：注入的键电脑那边不会自己重复，得自己转过去（修饰键不转）
                    sendKey(vk, true);
                }
                return true;
            }
            if (act == android.view.KeyEvent.ACTION_UP) {
                if (heldKeyVk.remove(Integer.valueOf(kc)) == null) return true;
                Integer n0 = heldVkCount.get(Integer.valueOf(vk));
                int n = (n0 == null ? 0 : n0.intValue()) - 1;
                if (n <= 0) { heldVkCount.remove(Integer.valueOf(vk)); sendKey(vk, false); }
                else heldVkCount.put(Integer.valueOf(vk), Integer.valueOf(n));
                return true;
            }
            if (act == android.view.KeyEvent.ACTION_MULTIPLE) {
                String s = ev.getCharacters();
                if (s != null && s.length() > 0) { sendTextToPc(s); return true; }
            }
        } catch (Throwable ignored) { }
        return super.dispatchKeyEvent(ev);
    }

    /**
     * 2026-11-25（页面 `sendText()` 的原样移植）：**单个 ASCII 字母/数字/控制符走真实 keydown+keyup**，
     * 其余（中文/多字符）走 KEYEVENTF_UNICODE 的 text 通道。
     * 为什么：游戏（Raw Input / DirectInput）只认按键事件，只发 text 的话游戏里打字/按 WASD 完全没反应
     * （页面 2026-11-24 踩过同一个坑）。
     */
    private static int vkFromChar(String s) {
        try {
            if (s == null || s.length() != 1) return 0;
            char c = s.charAt(0);
            if (c == '\r' || c == '\n') return 13;
            if (c == '\t') return 9;
            if (c == ' ') return 32;
            if (c == '\b') return 8;
            if (c == 0x1B) return 27;
            char u = Character.toUpperCase(c);
            if (u >= 'A' && u <= 'Z') return u;
            if (c >= '0' && c <= '9') return c;
        } catch (Throwable ignored) { }
        return 0;
    }

    // 2026-11-22（P0·真光标同源移植）：订阅 /ws-exp 的 {t:"cur"}，图片与网页版完全一致（含形状切换）。
    private void startCursorStream() {
        Log.e(TAG, "ENTRY startCursorStream");
        try {
            String url = joinWs(base, "/ws-exp") + "?k=" + enc(key) + "&client=" + enc(client);
            expWs = new WsClient(url, new WsClient.Listener() {
                @Override public void onOpen() { expFails = 0; try { Log.i(TAG, "exp ws open"); } catch (Throwable ignored) { } }
                @Override public void onText(String s) {
                    if (curMsgN < 2) { curMsgN++; try { Log.i(TAG, "exp msg: " + (s == null ? "null" : s.substring(0, Math.min(200, s.length())))); } catch (Throwable ignored) { } }
                    try {
                        org.json.JSONObject j = new org.json.JSONObject(s);
                        if (!"cur".equals(j.optString("t"))) return;
                        double x = j.optDouble("x", -1), y = j.optDouble("y", -1);
                        if (x < 0 || y < 0) return;
                        long now = System.currentTimeMillis();
                        // 回传间隔的指数平均（页面 st.dtEma）：<=15ms 直接落位、<=30ms 系数 0.9、再慢 0.65 补间。
                        if (curLastMsgAt > 0) {
                            long dt = now - curLastMsgAt;
                            if (dt > 0 && dt < 500) curDtEma = curDtEma > 0 ? (curDtEma * 8 + dt * 2) / 10 : dt;
                        }
                        curLastMsgAt = now;
                        // 可见性**迟滞**（页面 2026-11-22 深夜那次）：注入器偶尔报 v=0（切前台/游戏自绘光标），
                        // 一帧隐藏一帧显示也会闪 → 连续 8 次（≈36ms）才隐藏，收到可见立即显示。
                        if (j.optInt("v", 1) == 0) { curHideN++; if (curHideN >= 8) curSrvVisible = false; }
                        else { curHideN = 0; curSrvVisible = true; }
                        // 2026-11-23（光标对位 · 交接文档第 2 项）：服务端字段是 **chx/chy**（热点，位图像素）
                        // 和 cw/ch（位图尺寸），**不是** hx/hy —— 原来读 hx/hy 永远拿到 0，
                        // 于是箭头整体往右下偏了 (热点) 那一截。网页版用的是归一化热点（hxr = chx / cw），照抄。
                        if (j.has("chx")) curChx = (float) j.optDouble("chx", curChx);
                        if (j.has("chy")) curChy = (float) j.optDouble("chy", curChy);
                        if (j.has("hx")) curChx = (float) j.optDouble("hx", curChx);
                        if (j.has("hy")) curChy = (float) j.optDouble("hy", curChy);
                        int _w = j.optInt("cw", 0), _h = j.optInt("ch", 0);
                        if (_w > 0) curCw = _w;
                        if (_h > 0) curCh = _h;
                        String sh = j.optString("s", "arrow");
                        if (sh == null || sh.length() == 0) sh = "arrow";
                        String img = j.optString("img", "");
                        if (img != null && img.length() > 64 && !cursorImgs.containsKey(sh)) {
                            try {
                                byte[] b = Base64.decode(img, Base64.DEFAULT);
                                Bitmap bm = BitmapFactory.decodeByteArray(b, 0, b.length);
                                if (bm != null) cursorImgs.put(sh, bm);
                            } catch (Throwable ignored) { }
                        }
                        cursorShape = sh;
                        // 位置（页面 onmessage 的三分支，照抄）：
                        //   ① 捕获模式 + 预测开 → 本地外推之后按**误差**校正（指针加速会让外推慢慢偏）；
                        //   ② 本地刚动过 1500ms 内 → **不采纳**回传（否则本地落位和回传各画一次 = 重影/抖）；
                        //   ③ 其余 → 以回传为准（落位立刻吸附，之后每帧跟回传）。
                        long age = now - locAt;
                        if (mouseCapture && predOn) {
                            float ex = (float) x - locX, ey = (float) y - locY;
                            double dist = Math.hypot(ex, ey);
                            if (!locValid) { locX = (float) x; locY = (float) y; curSnap = true; }
                            else if (dist > 400) { locX = (float) x; locY = (float) y; curSnap = true; }
                            else if (age > 250) { locX += ex * 0.35f; locY += ey * 0.35f; curSnap = true; }
                        } else if (!locValid || age > 1500) {
                            locX = (float) x; locY = (float) y; locAt = 0; locValid = true; curSnap = true;
                        }
                        cursorCx = (float) x; cursorCy = (float) y; cursorAt = now;
                    } catch (Throwable ignored) { }
                }
                @Override public void onBinary(byte[] p) { }
                @Override public void onClose(String why) {
                    try { Log.i(TAG, "exp ws close: " + why); } catch (Throwable ignored) { }
                    // 页面 expCursorStart().connect() 的重连口径（照抄）：前 5 次 2 秒，之后 30 秒。
                    // 少了这条，/ws-exp 一断光标就永久冻住（画面/输入照常，最难察觉）。
                    expFails++;
                    long delay = expFails <= 5 ? 2000L : 30000L;
                    try {
                        ui.postDelayed(new Runnable() {
                            @Override public void run() {
                                try {
                                    if (isFinishing() || isDestroyed()) return;
                                    startCursorStream();
                                } catch (Throwable ignored) { }
                            }
                        }, delay);
                    } catch (Throwable ignored) { }
                }
            });
            expWs.start();
        } catch (Throwable e) { try { Log.e(TAG, "exp ws fail: " + e); } catch (Throwable ignored) { } }
    }

    // =========================================================================
    //   光标：样式（页面 p13n）+ 本地落位（页面 __paCurLocal）+ 预测（页面 paPredOn）
    // =========================================================================
    private static final String[] CUR_SHAPE_KEYS = { "dot", "ring", "cross", "arrow", "square", "custom" };
    private float den() { return getResources().getDisplayMetrics().density; }
    private float dpf(float v) { return v * den(); }

    private static String shapeName(String k) {
        if ("ring".equals(k)) return "圆环";
        if ("cross".equals(k)) return "十字";
        if ("arrow".equals(k)) return "箭头";
        if ("square".equals(k)) return "方框";
        if ("custom".equals(k)) return "自定义图片";
        return "圆点";
    }

    private static boolean shapeOk(String s) {
        for (int i = 0; i < CUR_SHAPE_KEYS.length; i++) if (CUR_SHAPE_KEYS[i].equals(s)) return true;
        return false;
    }

    /**
     * 页面 `html.pa-hidecursor` / `cursor:none` 的等价物：把视频区的系统指针图标设成不可见（TYPE_NULL）。
     * 不设它，Android 自己那个箭头和我们画的远端光标会同时出现（鼠标一动系统箭头立刻到、我们画的还在路上）。
     */
    private void hideSystemPointer() {
        try {
            if (android.os.Build.VERSION.SDK_INT < 24) return;
            android.view.PointerIcon none = android.view.PointerIcon.getSystemIcon(this, android.view.PointerIcon.TYPE_NULL);
            if (surfaceView != null) surfaceView.setPointerIcon(none);
            if (cursorView != null) cursorView.setPointerIcon(none);
            Log.i(TAG, "系统指针图标已在画面区隐藏（TYPE_NULL）——避免「系统箭头 + 我们画的远端光标」两个光标");
        } catch (Throwable e) { Log.w(TAG, "hideSystemPointer: " + e); }
    }

    private java.io.File cursorImgFile() { return new java.io.File(getFilesDir(), "cursor-custom.png"); }

    private Bitmap loadCursorImgFile() {
        try {
            java.io.File f = cursorImgFile();
            if (!f.exists()) return null;
            return BitmapFactory.decodeFile(f.getAbsolutePath());
        } catch (Throwable e) { return null; }
    }

    /** 读光标预置（页面 localStorage['pa.cursor'] + 'pa.cursorImg' + 'paPredOn' 的等价物）。 */
    private void loadCursorPrefs() {
        try {
            android.content.SharedPreferences sp = getSharedPreferences("pa-native", MODE_PRIVATE);
            curMode = "dot".equals(sp.getString("curMode", "real")) ? "dot" : "real";
            String s = sp.getString("dotShape", "dot");
            dotShape = shapeOk(s) ? s : "dot";
            dotSize = Math.max(6, Math.min(24, sp.getInt("dotSize", 10)));
            dotColor = sp.getInt("dotColor", 0xFFFFD166);
            predOn = sp.getBoolean("predOn", false);
            dotCustomImg = loadCursorImgFile();
            Log.i(TAG, "光标预置 mode=" + curMode + " shape=" + dotShape + " size=" + dotSize
                    + " pred=" + predOn + " customImg=" + (dotCustomImg != null));
        } catch (Throwable e) { Log.w(TAG, "loadCursorPrefs: " + e); }
    }

    private void saveCursorPrefs() {
        try {
            getSharedPreferences("pa-native", MODE_PRIVATE).edit()
                    .putString("curMode", curMode)
                    .putString("dotShape", dotShape)
                    .putInt("dotSize", dotSize)
                    .putInt("dotColor", dotColor)
                    .putBoolean("predOn", predOn)
                    .apply();
        } catch (Throwable ignored) { }
    }

    private void setCursorMode(String m) {
        curMode = "dot".equals(m) ? "dot" : "real";
        if ("dot".equals(curMode)) dotAt = System.currentTimeMillis();   // 切过去立刻有一次可见
        saveCursorPrefs();
        if (cursorView != null) cursorView.postInvalidateOnAnimation();
    }

    /** 视图坐标 → 叠加层画布坐标（两者是同一个 FrameLayout 的子 View，只差 left/top）。 */
    private float ovX(float vx) {
        if (surfaceView == null || cursorView == null) return vx;
        return vx + surfaceView.getLeft() - cursorView.getLeft();
    }
    private float ovY(float vy) {
        if (surfaceView == null || cursorView == null) return vy;
        return vy + surfaceView.getTop() - cursorView.getTop();
    }

    /**
     * 页面 `window.__paCurLocal` 的原样移植：**把刚发给电脑的那组坐标立刻画上**。
     * 这不是"第二条路"：预测关闭（默认）时它只负责"跟手"，1500ms 内的服务端回传会被忽略，
     * 停手之后照样以回传为准（见 onText 的三分支）。
     */
    private void curLocalPlace(int capX, int capY, float viewX, float viewY) {
        locX = capX; locY = capY;
        locAt = System.currentTimeMillis();
        locValid = true; curSnap = true;
        curSrvVisible = true;          // 页面 __paCurLocal 里也置 st.vis = true
        curShowDotOnly(viewX, viewY);
    }

    /** 只挪本地点、不发事件（页面：放大/平移时 `showDot` 仍跟着手指走）。 */
    private void curShowDotOnly(float viewX, float viewY) {
        dotX = ovX(viewX); dotY = ovY(viewY);
        dotAt = System.currentTimeMillis();
        if (cursorView != null) cursorView.postInvalidateOnAnimation();
    }

    /** 页面 `window.__paCurPredict`：捕获模式（相对位移 mm）的本地外推，受 paPredOn 门禁（默认关）。 */
    private void curPredict(float dx, float dy) {
        if (!predOn) return;
        if (!locValid || !curSrvVisible) return;      // 还没拿到过真实位置：先等一次回传（页面同款）
        int w = capW > 0 ? capW : (streamW > 0 ? streamW : 1920);
        int h = capH > 0 ? capH : (streamH > 0 ? streamH : 1200);
        locX += dx; locY += dy;
        if (locX < 0) locX = 0; else if (locX > w - 1) locX = w - 1;    // 预测不许跑出采集画面
        if (locY < 0) locY = 0; else if (locY > h - 1) locY = h - 1;
        locAt = System.currentTimeMillis(); curSnap = true;
        if (cursorView != null) cursorView.postInvalidateOnAnimation();
    }

    // 自定义图片（= 页面「光标 → 自定义 → 导入图片」，限制照抄：≤512×512）
    private static final int REQ_CURSOR_IMG = 0x5A11;

    private void pickCursorImage() {
        try {
            android.content.Intent it = new android.content.Intent(android.content.Intent.ACTION_GET_CONTENT);
            it.setType("image/*");
            it.addCategory(android.content.Intent.CATEGORY_OPENABLE);
            startActivityForResult(it, REQ_CURSOR_IMG);
        } catch (Throwable e) {
            setHud("原生播放器 · 打不开图片选择器：" + e);
        }
    }

    @Override protected void onActivityResult(int req, int res, android.content.Intent data) {
        super.onActivityResult(req, res, data);
        if (req != REQ_CURSOR_IMG) return;
        try {
            if (res != RESULT_OK || data == null || data.getData() == null) return;
            InputStream in = getContentResolver().openInputStream(data.getData());
            Bitmap raw = BitmapFactory.decodeStream(in);
            try { if (in != null) in.close(); } catch (Throwable ignored) { }
            if (raw == null) { setHud("原生播放器 · 这张图读不出来"); return; }
            int w = raw.getWidth(), h = raw.getHeight();
            float k = Math.min(1f, Math.min(512f / Math.max(1, w), 512f / Math.max(1, h)));
            Bitmap sc = (k < 0.999f)
                    ? Bitmap.createScaledBitmap(raw, Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k)), true)
                    : raw;
            java.io.FileOutputStream fo = new java.io.FileOutputStream(cursorImgFile());
            sc.compress(Bitmap.CompressFormat.PNG, 100, fo);
            fo.close();
            dotCustomImg = sc;
            dotShape = "custom";
            setCursorMode("dot");
            setHud("原生播放器 · 已导入自定义光标（" + sc.getWidth() + "×" + sc.getHeight() + "）");
            Log.i(TAG, "自定义光标已导入 " + sc.getWidth() + "x" + sc.getHeight() + " → " + cursorImgFile());
        } catch (Throwable e) {
            setHud("原生播放器 · 导入光标图片失败：" + e);
        }
    }

    /**
     * 光标叠加层 —— 页面那两个"光标作者"（`#expCursor` 真光标元素 + `#dot` 黄点）的原生合体。
     * 两种模式互斥，和页面一致（`body.expNoDot #dot { display:none }` / `body.mouse-real #dot`）。
     */
    private final class CursorOverlay extends View {
        private final Paint pFill = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint pStroke = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint pGlow = new Paint(Paint.ANTI_ALIAS_FLAG);
        // 2026-11-24（页面 `image-rendering:auto` 的等价物）：真光标位图必须**双线性**缩放。
        // 原来这里是 drawBitmap(bm, null, dst, null) —— 没有 filter 就是最近邻，48px 位图缩到 30px
        // 斜边上全是大小不一的台阶。页面 2026-11-21 踩过同一个坑（用户原话"很多倒钩"），照抄双线性。
        private final Paint pBmp = new Paint(Paint.FILTER_BITMAP_FLAG);
        private final Path path = new Path();
        private final android.graphics.RectF rf = new android.graphics.RectF();

        CursorOverlay(android.content.Context c) {
            super(c);
            pFill.setStyle(Paint.Style.FILL);
            pFill.setColor(0xFFFFFFFF);
            pStroke.setStyle(Paint.Style.STROKE);
            pStroke.setStrokeWidth(dp(1));
            pStroke.setColor(0xCC000000);
            pGlow.setStyle(Paint.Style.FILL);
            pGlow.setColor(0x66000000);
        }

        @Override protected void onDraw(Canvas canvas) {
            super.onDraw(canvas);
            try {
                if ("dot".equals(curMode)) drawDot(canvas);
                else drawReal(canvas);
                drawRing(canvas);      // 长按进度环（页面 #paRing）与光标模式无关，独立画
            } catch (Throwable ignored) { }
            postInvalidateOnAnimation();
        }

        /** 长按进度环（页面 `#paRing`）：40dp 圆环，550ms 转满，转满变绿、300ms 后消失。 */
        private void drawRing(Canvas canvas) {
            if (!ringActive) return;
            long now = System.currentTimeMillis();
            if (ringOk && ringOkAt > 0 && now - ringOkAt > 300) { ringActive = false; return; }
            float d = dpf(40), stroke = dpf(2.5f), r = d / 2f - stroke;
            float p = Math.min(1f, (now - ringAt) / (float) PA_LONG_MS);
            if (ringOk) p = 1f;
            pStroke.setStyle(Paint.Style.STROKE);
            pStroke.setStrokeWidth(stroke);
            pStroke.setColor(0x4035D6C4);                     // rgba(53,214,196,.25) 底环
            canvas.drawCircle(ringX, ringY, r, pStroke);
            rf.set(ringX - r, ringY - r, ringX + r, ringY + r);
            pStroke.setColor(ringOk ? 0xFF6EE7A0 : 0xFF35D6C4);  // 完成变绿 #6EE7A0
            pStroke.setStrokeCap(Paint.Cap.ROUND);
            canvas.drawArc(rf, -90f, 360f * p, false, pStroke);
            pStroke.setStrokeCap(Paint.Cap.BUTT);
        }

        /** 页面 `#dot`（p13n `styleShapeEl`）的原生版：**本地跟随**手指/鼠标，完全不依赖服务端。 */
        private void drawDot(Canvas canvas) {
            long now = System.currentTimeMillis();
            if (dotAt == 0 || now - dotAt > 5000) return;      // 页面 scheduleDotHide：5 秒没动就隐藏
            float d = Math.max(6, Math.min(24, dotSize)) * den();  // 页面 size 6~24（CSS px == dp）
            float x = dotX, y = dotY;
            String sh = dotShape;
            int col = dotColor;
            if ("custom".equals(sh)) {
                Bitmap bm = dotCustomImg;
                if (bm != null) {
                    float w = d, h = d * (bm.getHeight() / (float) Math.max(1, bm.getWidth()));
                    rf.set(x - w / 2f, y - h / 2f, x + w / 2f, y + h / 2f);
                    canvas.drawBitmap(bm, null, rf, pBmp);
                    return;
                }
                sh = "dot";        // 选了自定义但没导入图片 → 回落圆点（页面同款，别让人看到隐形光标）
            }
            float r = d / 2f;
            // 页面每个形状都有黑色投影（dot 是 box-shadow 0 0 6px #000，其余 drop-shadow(0 0 2px)）。
            // Android 硬件画布对 BlurMaskFilter 支持不一致（老机直接不画），所以用"逐级放粗 + 逐级降 alpha"
            // 三层近似模糊 —— 观感接近页面那个软阴影，又不会在某种机型上突然消失。
            if ("dot".equals(sh)) {
                pGlow.setStyle(Paint.Style.FILL);
                float[] eg = { dpf(1.8f), dpf(1.1f), dpf(0.5f) };
                int[] al = { 0x33000000, 0x4D000000, 0x66000000 };
                for (int i = 0; i < eg.length; i++) { pGlow.setColor(al[i]); canvas.drawCircle(x, y, r + eg[i], pGlow); }
                pFill.setColor(col);
                canvas.drawCircle(x, y, r, pFill);
            } else if ("arrow".equals(sh)) {
                // arrow：页面 clip-path polygon(10% 2%, 10% 75%, 28% 60%, 42% 90%, 56% 83%, 41% 55%, 65% 53%)
                float bx = x - r, by = y - r;
                path.reset();
                path.moveTo(bx + 0.10f * d, by + 0.02f * d);
                path.lineTo(bx + 0.10f * d, by + 0.75f * d);
                path.lineTo(bx + 0.28f * d, by + 0.60f * d);
                path.lineTo(bx + 0.42f * d, by + 0.90f * d);
                path.lineTo(bx + 0.56f * d, by + 0.83f * d);
                path.lineTo(bx + 0.41f * d, by + 0.55f * d);
                path.lineTo(bx + 0.65f * d, by + 0.53f * d);
                path.close();
                canvas.save();
                canvas.translate(dpf(0.6f), dpf(0.6f));      // 页面 drop-shadow 的偏移感
                pGlow.setStyle(Paint.Style.FILL);
                pGlow.setColor(0x66000000);
                canvas.drawPath(path, pGlow);
                canvas.restore();
                pFill.setColor(col);
                canvas.drawPath(path, pFill);
            } else {
                // ring / square / cross：先用三层加粗的暗线做投影，再画 2dp 的本体
                int kind = "ring".equals(sh) ? 0 : ("square".equals(sh) ? 1 : 2);
                pGlow.setStyle(Paint.Style.STROKE);
                float[] eg = { dpf(2.4f), dpf(1.5f), dpf(0.7f) };
                int[] al = { 0x33000000, 0x4D000000, 0x59000000 };
                for (int i = 0; i < eg.length; i++) {
                    pGlow.setColor(al[i]);
                    pGlow.setStrokeWidth(dpf(2) + eg[i]);
                    if (kind == 0) canvas.drawCircle(x, y, r - dp(1), pGlow);
                    else if (kind == 1) { rf.set(x - r, y - r, x + r, y + r); canvas.drawRoundRect(rf, dp(2), dp(2), pGlow); }
                    else { canvas.drawLine(x - r, y, x + r, y, pGlow); canvas.drawLine(x, y - r, x, y + r, pGlow); }
                }
                pStroke.setColor(col);
                pStroke.setStrokeWidth(dpf(2));
                if (kind == 0) canvas.drawCircle(x, y, r - dp(1), pStroke);
                else if (kind == 1) { rf.set(x - r, y - r, x + r, y + r); canvas.drawRoundRect(rf, dp(2), dp(2), pStroke); }
                else { canvas.drawLine(x - r, y, x + r, y, pStroke); canvas.drawLine(x, y - r, x, y + r, pStroke); }
            }
        }

        /** 页面 `#expCursor`：采集坐标 → 视口坐标（缩放/平移的**正向**），按真实位图 + 归一化热点贴图。 */
        private void drawReal(Canvas canvas) {
            long now = System.currentTimeMillis();
            if (!locValid || !curSrvVisible) return;                     // 页面：!st.got || !st.vis → 隐藏
            if (cursorAt <= 0 || now - cursorAt > 600000L) return;       // 注入器断了：别把旧位置一直画着
            if (surfaceView == null || surfaceView.getWidth() < 100) return;
            int capw = capW > 0 ? capW : (streamW > 0 ? streamW : 1920);
            int caph = capH > 0 ? capH : (streamH > 0 ? streamH : 1200);
            // 目标位置：本地刚动过（1500ms 内）→ 本地落位的坐标；否则 → 服务端回传
            boolean useLocal = locAt > 0 && (now - locAt) <= 1500;
            float sx = useLocal ? locX : cursorCx;
            float sy = useLocal ? locY : cursorCy;
            float vw = surfaceView.getWidth(), vh = surfaceView.getHeight();
            // 采集坐标 → 视口坐标（页面 toPage 同款）：先按采集分辨率归一化，再套 view 的缩放/平移。
            // 偏移必须用**布局坐标**（getLeft/getTop）：getLocationOnScreen 给的是缩放后的位置，
            // 拿它再乘一次 viewScale 等于把缩放算两遍（放大态下光标会整体外飘）。
            float cx = sx / (float) capw * vw, cy = sy / (float) caph * vh;
            float px = vw / 2f, py = vh / 2f;
            float tx = (cx - px) * viewScale + px + viewTx + (surfaceView.getLeft() - getLeft());
            float ty = (cy - py) * viewScale + py + viewTy + (surfaceView.getTop() - getTop());
            float[] sz = drawnSize(capw);
            float dw = sz[0], dh = sz[1];
            // 热点：服务端 chx/chy ÷ 位图 cw/ch（页面 hxr = chx / cw），夹 0~1
            float hxr = curCw > 0 ? Math.max(0f, Math.min(1f, curChx / (float) curCw)) : 0f;
            float hyr = curCh > 0 ? Math.max(0f, Math.min(1f, curChy / (float) curCh)) : 0f;
            curSizeW = dw; curSizeH = dh; curHxr = hxr; curHyr = hyr;
            // 平滑（页面 frame() 的 kk）：本地落位/尺寸变化 → 直接落位；否则按回传间隔补间
            if (!drawInited || curSnap) { drawX = tx; drawY = ty; drawInited = true; curSnap = false; }
            else {
                float kk = curDtEma <= 0 ? 1f : (curDtEma <= 15 ? 1f : (curDtEma <= 30 ? 0.9f : 0.65f));
                float dx = tx - drawX, dy = ty - drawY;
                if (Math.abs(dx) < 0.4f && Math.abs(dy) < 0.4f) { drawX = tx; drawY = ty; }
                else { drawX += dx * kk; drawY += dy * kk; }
            }
            Bitmap bm = cursorImgs.get(cursorShape);
            if (bm == null) bm = cursorImgs.get("arrow");
            if (bm != null) {
                float left = drawX - hxr * dw, top = drawY - hyr * dh;
                rf.set(left, top, left + dw, top + dh);
                canvas.drawBitmap(bm, null, rf, pBmp);
            } else {
                // 图还没到：画一个小圆点兜底（位图到了就换成真光标图）
                pFill.setColor(0xFFFFFFFF);
                pStroke.setStrokeWidth(dp(1));
                canvas.drawCircle(drawX, drawY, dp(3), pStroke);
                canvas.drawCircle(drawX, drawY, dp(3), pFill);
            }
        }

        /**
         * 页面 `drawnSize()`：有真实位图尺寸就按真实比例（×1.2，夹 10~46 **CSS px** = dp），
         * 没有就退回旧启发式。**绝不按缩放倍数线性放大**（放大 4 倍会变半个屏幕，页面早已否决）。
         */
        private float[] drawnSize(int capw) {
            float d = den();
            if (curCw > 0 && curCh > 0) {
                float vw = surfaceView == null ? 1f : Math.max(1f, surfaceView.getWidth());
                // 采集像素 → 视口像素的比例（含 view.scale）；页面里这一步是 CSS px，等价于这里的 dp，
                // 所以夹取上下限也要按 dp 换算成 px，不能拿 dp 的值直接和 px 的界比（会永远贴上界）。
                float scPx = (vw / (float) Math.max(1, capw)) * Math.max(0.01f, viewScale);
                float w = curCw * scPx * 1.2f;                            // BOOST = 1.2
                w = Math.max(10f * d, Math.min(46f * d, w));               // MIN_PX = 10dp / MAX_PX = 46dp
                return new float[] { w, w * (curCh / (float) curCw) };
            }
            float ww = surfaceView == null ? 0 : surfaceView.getWidth();
            float px = ww > 0 ? Math.min(22f, Math.max(11f, (ww / d) * 0.028f)) * d : 14f * d;
            return new float[] { px, px };
        }
    }

    // 视图坐标 → **采集（远程桌面）坐标**。参照系必须是采集分辨率，不是流分辨率（见 fetchCaptureSpace）。
    //
    // 2026-11-25（真机量出来的双重缩放 bug）：这里原来又套了一次 `contentX()` 的逆变换，但
    // **Android 已经把触摸坐标逆变换到子视图的未缩放局部坐标了**（View 带 setScaleX 时，
    // dispatch 会用逆矩阵把点折算回来）→ 再逆一次就是双重缩放。实测：zoom=2 点屏幕 (600,500)，
    // 注入的是 (1044,785)，而正确值应该是 (810,770)（偏 ~15%，放大越多偏越多）。
    // 现在约定：**所有调用方传进来的都是"视图局部未缩放坐标"**（触摸原生就是、hover 已换算好）。
    private int mapX(float x) {
        float vw = surfaceView == null ? 1 : Math.max(1, surfaceView.getWidth());
        int w = capW > 0 ? capW : (streamW > 0 ? streamW : 1920);
        float v = x / vw * w;
        int out = (int) v;
        return Math.max(0, Math.min(w - 1, out));
    }

    private int mapY(float y) {
        float vh = surfaceView == null ? 1 : Math.max(1, surfaceView.getHeight());
        int h = capH > 0 ? capH : (streamH > 0 ? streamH : 1200);
        float v = y / vh * h;
        int out = (int) v;
        return Math.max(0, Math.min(h - 1, out));
    }

    /**
     * 2026-11-25：把 **Activity 级（窗口/屏幕）坐标** 换成 **SurfaceView 局部未缩放坐标** ——
     * 也就是和 `setOnTouchListener` 里 `e.getX()/e.getY()` 同一个参照系。
     * 用在 hover（`onGenericMotionEvent`）上：它拿到的是窗口坐标，直接喂给 mapX 会整体偏
     * 一个 SurfaceView 的 left（这台机 254px ≈ 采集 376px），一按下左键又走正确坐标 → "光标飞一下"。
     */
    private float[] toViewLocal(float rawX, float rawY) {
        if (surfaceView == null) return new float[] { rawX, rawY };
        float ox = 0, oy = 0;
        try {
            android.view.View content = findViewById(android.R.id.content);
            if (content != null) {
                int[] cl = new int[2];
                content.getLocationOnScreen(cl);
                ox = cl[0]; oy = cl[1];
            }
        } catch (Throwable ignored) { }
        // 先换成"窗口/父容器坐标"，再用和 contentX 同一个式子逆掉 缩放/平移
        float px = rawX - ox - surfaceView.getLeft();
        float py = rawY - oy - surfaceView.getTop();
        return new float[] { contentX(px), contentY(py) };
    }

    // 2026-11-18（真机踩到）：原来把 {t:'down',b:0} 只做"单引号→双引号"就发出去 ——
    // **键名没引号**，服务端 JSON.parse 直接抛异常（被 catch 吞掉），所以点了没反应。
    // 现在事件体由调用方直接给合法 JSON。
    private void sendEvJson(String evJson) {
        // 2026-11-25（控制总闸）：关掉「控制」= 只读，一个事件都不许注入（页面 state.control 同款）
        if (!controlOn) return;
        InputClient c = inputWs;
        if (c == null) return;
        String msg = "{\"t\":\"in\",\"ev\":[" + evJson + "]}";
        // 2026-11-19（拖动发涩的一个真实来源）：原来这里每条事件都 Log.i 一次。
        // 实测拖 6.4 秒产生 558 条日志 —— 90 次/秒的 logcat binder 写入全部压在 **UI 线程**上
        // （触摸回调就在 UI 线程），和画面/工具栏抢同一个线程。改成默认不打印。
        if (TRACE_TOUCH) { try { Log.i(TAG, "send " + msg); } catch (Throwable ignored) { } }
        c.sendInput(msg);
    }

    private static final boolean TRACE_TOUCH = false;

    // ---------------- HUD ----------------

    private final Runnable statsTick = new Runnable() {
        @Override public void run() {
            Decoder d = decoder;
            if (d != null) {
                String s = d.stats();
                setHud(s);
                // 2026-11-19（自愈 · 设备多样）：**我能看到"我解不动"，服务端看不到**。
                // 现象：主路被更强设备拉到 2560，这台设备只能整帧丢掉（present=0、drop≈帧率），
                // 却没有任何信号告诉服务端"我不行" —— 于是它永远卡在这一路（AGENTS §12.1 的"陌生设备首连"）。
                // 判据：连着 5 秒 present=0 而解码在跑（说明不是没数据，是解不出来）。
                // 动作：记 needLow → 重新问一次线路（服务端据此把它分到第二路），限 90 秒一次。
                try {
                    // 2026-11-23：这里的"连续 5 秒 decode≈0.01 就报 decodeFail"已并入下面 statsTick 的
                    // 统一判定（先 codec 重建、再降档重选路），避免两套阈值互相打脸。
                } catch (Throwable ignored) { }
                try {
                    // 机器可读的一行（纯 ASCII，方便脚本/CI 断言"帧率够不够、有没有卡"）。
                    // arrgap/arrjank = 帧**到达**的缺口（网络+服务端），gapmax/jank = 帧**呈现**的缺口（客户端）。
                    // 两者差不多 → 锅在上游；只有呈现有缺口 → 锅在解码/上屏。
                    long thisSecGap = arrGapMaxNs;
                    // 2026-11-22（稳定性）：每秒刷新 Surface 偏移（供光标叠加层用，避免每帧 IPC）
                    try {
                        int[] p2 = new int[2];
                        if (surfaceView != null) { surfaceView.getLocationOnScreen(p2); surfOffX = p2[0]; surfOffY = p2[1]; }
                        if (cursorView != null) { cursorView.getLocationOnScreen(p2); ovOffX = p2[0]; ovOffY = p2[1]; }
                    } catch (Throwable ignored3) { }
                    // 2026-11-23（P0：**"解不动"统一判定** —— 交接文档第 1 项）
                    // 现场有三种，必须分开处理，否则要么不恢复、要么来回跳：
                    //   ① 偶发卡死（输出缓冲被 Surface 扣住）：帧在到、解码几乎为零 → **codec 级重建**（实测 53ms，2 秒内恢复）
                    //   ② 这一档对本机真的太大（软解/超规格）：重建也没用 → 报服务端降档 + 重新选路（90 秒限流）
                    //   ③ WS 半死（TCP 还连着但没数据）：12 秒一帧都没有 → 重连视频通道（不碰 codec）
                    // 判据只用硬证据：**帧还在到达**（不是"没数据"）+ **解码帧率掉到个位数**。
                    try {
                        long __now = System.nanoTime();
                        boolean arriving = lastArriveNs > 0 && (__now - lastArriveNs) < 1_500_000_000L;
                        boolean started = streamStartNs > 0 && (__now - streamStartNs) > 4_000_000_000L;
                        // "解不动"：帧还在到（不是没数据）+ 解码帧率掉到个位数 + **有排队/在丢帧**。
                        // 2026-11-23 实测补上的第三个条件：2354x1470@120 时出现过一次"8 秒一帧都没收到"
                        // （arrgap=0、drop=0、backlog=1=客户端完全健康，是上游/传输停了），
                        // 只看前两条会把它误判成"解码器解不动"→ 白重建一次、还白降了一档设备档案。
                        // 加了 backlog/drop 证据后：卡死时 backlog 会顶到 12、drop≈输入帧率；纯传输停顿时两者都小。
                        boolean stuck = started && arriving && d.lastDecodeFps < 10
                                && (d.pendingOut >= 6 || d.lastDropFps > 20);                        if (stuck) freezeTicks++; else freezeTicks = 0;
                        if (!arriving && started) noFrameTicks++; else noFrameTicks = 0;
                        // 2026-11-23（实测教训 · 阈值从 2 秒放宽到 4 秒）：2354x1470@90 的实际表现是
                        // **每几分钟来一次 1~3 秒的抽停，然后自己恢复**（帧一直在到、decoder 输出停、backlog 顶满）。
                        // 2 秒就判"解不动"会把这种瞬时抽停当成"这一档太大"→ 报 decodeFail + 降档 + 换到第二路，
                        // 10 分钟压测里就这样从 2354x1470@90 一路掉到 1920x1198@90（画面白糊一档）。
                        // 现在：必须连续 4 秒解不出来（且真的在丢帧）才算，抽停只会触发重建/等待，不会降档。
                        if (freezeTicks >= 4) {
                            freezeTicks = 0;
                            final long __t = System.currentTimeMillis();
                            if (__t - lastFreezeFixAt > 20000L) {
                                // ① 先重建 codec（不碰 WS/Surface）：实测 2354x1470 卡死后 53ms 重建、2 秒恢复
                                lastFreezeFixAt = __t;
                                Log.w(TAG, "解不动（decode=" + String.format(java.util.Locale.US, "%.1f", d.lastDecodeFps)
                                        + "fps drop=" + String.format(java.util.Locale.US, "%.1f", d.lastDropFps)
                                        + " backlog=" + d.pendingOut + " 尺寸=" + d.width + "x" + d.height
                                        + "）→ codec 级重建（WS/Surface 不动）");
                                boolean okRebuild = false;
                                try { okRebuild = d.rebuild("解不动"); } catch (Throwable ignoredR) { }
                                if (!okRebuild) {
                                    Log.w(TAG, "codec 重建失败（配置不全）→ 退回 Activity 硬重置");
                                    try { ui.post(new Runnable() { @Override public void run() { try { recreate(); } catch (Throwable ignored6) { } } }); } catch (Throwable ignored4) { }
                                }
                            } else if (__t - lastNeedLowFixAt > 90000L) {
                                // ② 20 秒内已经重建过还是解不动 → 不是偶发卡死，是**这一档真的解不了**。
                                // 2026-11-19 的老规则是"只记录、不自动切"（当时自动切路会形成主路/二路来回跳的环）；
                                // 现在不同了：服务端档位记忆"只降不升"、这里又有 90 秒限流，切一次只会落到更低一档。
                                lastNeedLowFixAt = __t;
                                needLowPath = true;
                                final int fw = streamW > 0 ? streamW : 0;
                                Log.w(TAG, "重建也没救回来 → 判定这一档对本机太大（" + fw + " 宽）→ 报服务端降档 + 重新选路");
                                // 设备多样（AGENTS §1）：这条硬证据只进这台设备的档案（device-profiles），
                                // 不写 product.config.json、不影响别的设备。
                                Thread hb = new Thread(new Runnable() {
                                    @Override public void run() {
                                        try {
                                            String u = joinHttp(base, "/h264-quality") + "?k=" + enc(key);
                                            httpPostBody(u, "{\"client\":\"" + client + "\",\"auto\":true,\"persist\":false" + screenAspectJson()
                                                    + ",\"decodeFail\":true,\"failW\":" + fw + "}", false);
                                        } catch (Throwable ignored) { }
                                    }
                                }, "devprof-fail");
                                hb.setDaemon(true);
                                hb.start();
                                // 等 2.5 秒（让上面的 POST 先落盘）再重新选路
                                ui.postDelayed(new Runnable() {
                                    @Override public void run() {
                                        try { if (!isFinishing()) reconnectNow(); } catch (Throwable ignored2) { }
                                    }
                                }, 2500);
                            }
                        }
                        // ③ WS 半死：连续 8 秒一帧都没到（120fps 时 2 秒就有 240 帧；实测出现过一次 8 秒停顿）
                        // → 重连视频通道。限流 30 秒一次，避免"服务端本来就没画面"时自己打自己。
                        if (noFrameTicks >= 8 && (System.currentTimeMillis() - lastVideoReconnectAt) > 30000L && !pickInFlight) {
                            noFrameTicks = 0;
                            lastVideoReconnectAt = System.currentTimeMillis();
                            Surface __s = surfaceView == null ? null : surfaceView.getHolder().getSurface();
                            if (__s != null && __s.isValid()) {
                                Log.w(TAG, "12 秒无任何视频帧（WS 半死？）→ 重连视频通道（不重建解码器）");
                                try { connectVideo(__s, chosenStream == 2 ? 2 : 1, chosenCodec != null ? chosenCodec : wantCodec); } catch (Throwable ignored7) { }
                            }
                        }
                    } catch (Throwable ignored5) { }
                    // 2026-11-23（光标对位验证用）：最近一次 /ws-exp 的采集坐标 + 采集坐标系。
                    // 有这行才能把"服务端说光标在哪"和"屏幕上箭头画在哪"对齐来看，不用猜。
                    // 2026-11-24：再补 mode/shape/draw/size —— 光标"显示"对不对，只能靠这行对账。
                    String curDesc = " curmode=" + curMode
                            + "(" + ("dot".equals(curMode) ? dotShape + "@" + dotSize : cursorShape) + ")"
                            + " cur=" + (int) cursorCx + "," + (int) cursorCy + "/" + capW + "x" + capH
                            + " draw=" + Math.round(drawX) + "," + Math.round(drawY)
                            + " csize=" + Math.round(curSizeW) + "x" + Math.round(curSizeH)
                            + " hxr=" + String.format(java.util.Locale.US, "%.3f", curHxr)
                            + " pred=" + (predOn ? 1 : 0) + " srvvis=" + (curSrvVisible ? 1 : 0)
                            // 2026-11-25（按宽推送验证一句话）：sz ≈ surf 就说明"送的就是显示的"
                            + " surf=" + (surfaceView == null ? 0 : surfaceView.getWidth())
                            + "x" + (surfaceView == null ? 0 : surfaceView.getHeight())
                            + " fit=" + (fitWidth ? 1 : 0) + " capW=" + displayCapW()
                            // 2026-11-25（弱网音频）：水位/欠载/丢块一眼可查
                            + " " + (audio != null ? audio.stat() : "audio=-");
                    Log.i(TAG, String.format(java.util.Locale.US,
                            "stat present=%.1f decode=%.1f drop=%.1f gapmax=%dms jank=%d arrgap=%dms arrjank=%d backlog=%d backlogN=%d ovf=%d budget=%dMsps rebuild=%d freeze=%d sz=%dx%d",
                            d.lastPresentFps, d.lastDecodeFps, d.lastDropFps, d.lastGapMaxMs, d.lastJank,
                            thisSecGap / 1000000L, arrJank, d.pendingOut, d.backlogWaits, d.overflowWaits,
                            pixBudget() / 1000000L, d.rebuilds, d.freezeCount, d.width, d.height) + curDesc);
                    // 记进"最近 5 秒"环形表（给 ABR 上报用）
                    hSecGapMs[hSecIdx] = (int) (thisSecGap / 1000000L);
                    hSecIdx = (hSecIdx + 1) % hSecGapMs.length;
                    arrGapMaxNs = 0;
                    arrJank = 0;
                } catch (Throwable ignored) { }
            }
            ui.postDelayed(this, 1000);
        }
    };

    /**
     * 2026-11-19（"让自动档自己收敛到不卡的码率"）：每 5 秒把**帧到达空档**报给服务端。
     *
     * 为什么只能由客户端报：服务端唯一的弱网信号是"发送队列满"，那是迟到信号；等它出现，
     * 帧已经堆在 socket 里了，而且 5 秒窗口里常常是 0 → ABR 以为链路很好，一直往码率上限爬。
     * 平板实测：2368×1480@90 下，45M/40M/30M 的码率上限会让客户端出现 p50 106~139ms 的到达空档，
     * 25M 时只有 55~66ms。ABR 拿到这个数才能停在"不卡的那一档"。
     */
    private final Runnable healthTick = new Runnable() {
        @Override public void run() {
            if (decoder != null) postClientHealth();
            ui.postDelayed(this, 5000);
        }
    };

    private void postClientHealth() {
        // 最近 5 个 1 秒窗口的最大到达空档 + 其中 ≥120ms 的秒数（抗噪口径，见字段注释）
        int maxMs = 0;
        int badSec = 0;
        for (int i = 0; i < hSecGapMs.length; i++) {
            int v = hSecGapMs[i];
            if (v > maxMs) maxMs = v;
            if (v >= 120) badSec++;
            hSecGapMs[i] = 0;
        }
        hSecIdx = 0;
        final int jankAll = hJank;
        hGapMaxNs = 0;
        hJank = 0;
        final Decoder d = decoder;
        if (d == null) return;
        final int upSec = streamStartNs > 0 ? (int) ((System.nanoTime() - streamStartNs) / 1000000000L) : 0;
        // 2026-11-19（"自动档"要有依据）：服务端的 auto 只按**设备档案**夹，而原生端在服务端往往没有档案
        // （第一次连的 client 什么记录都没有）→ 自动档会直接顶到产品上限（2560），这台平板解不动。
        // 所以本地记一条"我最近一次跑稳的档位"，自动档按它申请；解失败时由 decodeFail 路径压下来。
        try {
            if (upSec > 12 && d.lastPresentFps > 5 && d.lastDropFps < 2 && streamW > 0) {
                int ow = getSharedPreferences("pa-native", MODE_PRIVATE).getInt("goodW", 0);
                int of = getSharedPreferences("pa-native", MODE_PRIVATE).getInt("goodF", 0);
                if (streamW > ow || (streamW == ow && streamFps > of)) {
                    getSharedPreferences("pa-native", MODE_PRIVATE).edit()
                            .putInt("goodW", streamW).putInt("goodF", streamFps)
                            .putInt("goodK", lastReqKbps > 0 ? lastReqKbps : 30000).apply();
                }
            }
        } catch (Throwable ignored) { }
        final String body = "{\"client\":\"" + client + "\",\"arrGapMs\":" + maxMs
                + ",\"badSec\":" + badSec
                + ",\"upSec\":" + upSec
                + ",\"arrJank\":" + jankAll
                + ",\"presentFps\":" + String.format(java.util.Locale.US, "%.1f", d.lastPresentFps)
                + ",\"dropFps\":" + String.format(java.util.Locale.US, "%.1f", d.lastDropFps)
                // 2026-11-22（协议 v2）：和网页端同一口径 —— 解码/上屏耗时 + 模式/流号
                + ",\"decMs\":" + String.format(java.util.Locale.US, "%.1f", d.decEmaMs)
                + ",\"presentMs\":" + String.format(java.util.Locale.US, "%.1f", d.presEmaMs)
                + ",\"decFps\":" + String.format(java.util.Locale.US, "%.1f", d.lastDecodeFps)
                + ",\"dispFps\":" + String.format(java.util.Locale.US, "%.1f", d.lastPresentFps)
                // 2026-11-23（设备自检上报）：积压触发次数 + 当前解码预算，服务端/排查时能看见"这台设备学到多少"
                + ",\"backlogWaits\":" + d.backlogWaits
                + ",\"decPix\":" + pixBudget()
                + ",\"mode\":\"native\",\"stream\":" + (chosenStream == 2 ? 2 : 1) + "}";
        final String url = joinHttp(base, "/h264-client-health") + "?k=" + enc(key) + "&client=" + enc(client);
        Thread t = new Thread(new Runnable() {
            @Override public void run() {
                try {
                    if (!httpPost(url, body, false)) {
                        // 局域网自签证书：与 fetchCaptureSpace 同一套"只对私有地址放宽一次"的规则
                        if (base.toLowerCase().startsWith("wss") && isPrivateHost(hostOf(base))) {
                            httpPost(url, body, true);
                        }
                    }
                } catch (Throwable ignored) { }
            }
        }, "health-post");
        t.setDaemon(true);
        t.start();
    }

    private static boolean httpPost(String url, String body, boolean insecureTls) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(4000);
        c.setReadTimeout(4000);
        c.setRequestMethod("POST");
        c.setDoOutput(true);
        c.setRequestProperty("content-type", "application/json");
        if (insecureTls && c instanceof javax.net.ssl.HttpsURLConnection) {
            javax.net.ssl.HttpsURLConnection h = (javax.net.ssl.HttpsURLConnection) c;
            SSLContext ctx = SSLContext.getInstance("TLS");
            ctx.init(null, new TrustManager[] { new AllowAllTrust() }, new SecureRandom());
            h.setSSLSocketFactory(ctx.getSocketFactory());
            h.setHostnameVerifier(new AllowAllHost());
        }
        byte[] b = body.getBytes("UTF-8");
        c.setFixedLengthStreamingMode(b.length);
        try {
            java.io.OutputStream o = c.getOutputStream();
            o.write(b);
            o.flush();
            o.close();
        } catch (Throwable ignored) { }
        int code = c.getResponseCode();
        try { c.disconnect(); } catch (Throwable ignored) { }
        return code == 200;
    }

    /** 2026-11-19：POST 并返回响应体（`/h264-stream-pick` 需要读回 stream/s2codec）。 */
    private String httpPostForBody(String url, String body) throws Exception {
        try {
            return httpPostBody(url, body, false);
        } catch (Exception e1) {
            // 局域网自签证书：与 fetchCaptureSpace 同一套"只对私有地址放宽一次"的规则
            if (base.toLowerCase().startsWith("wss") && isPrivateHost(hostOf(base))) {
                return httpPostBody(url, body, true);
            }
            throw e1;
        }
    }

    private static String httpPostBody(String url, String body, boolean insecureTls) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(4000);
        c.setReadTimeout(4000);
        c.setRequestMethod("POST");
        c.setDoOutput(true);
        c.setRequestProperty("content-type", "application/json");
        if (insecureTls && c instanceof javax.net.ssl.HttpsURLConnection) {
            javax.net.ssl.HttpsURLConnection h = (javax.net.ssl.HttpsURLConnection) c;
            SSLContext ctx = SSLContext.getInstance("TLS");
            ctx.init(null, new TrustManager[] { new AllowAllTrust() }, new SecureRandom());
            h.setSSLSocketFactory(ctx.getSocketFactory());
            h.setHostnameVerifier(new AllowAllHost());
        }
        byte[] b = body.getBytes("UTF-8");
        c.setFixedLengthStreamingMode(b.length);
        try {
            java.io.OutputStream o = c.getOutputStream();
            o.write(b);
            o.flush();
            o.close();
        } catch (Throwable ignored) { }
        int code = c.getResponseCode();
        InputStream in = code >= 400 ? c.getErrorStream() : c.getInputStream();
        ByteArrayOutputStream bo = new ByteArrayOutputStream();
        if (in != null) {
            byte[] buf = new byte[4096];
            int n;
            while ((n = in.read(buf)) > 0) bo.write(buf, 0, n);
            try { in.close(); } catch (Throwable ignored) { }
        }
        try { c.disconnect(); } catch (Throwable ignored) { }
        if (code != 200) throw new IllegalStateException("http " + code);
        return new String(bo.toByteArray(), "UTF-8");
    }

    private void setHud(final String s) {
        ui.post(new Runnable() {
            @Override public void run() {
                if (hud != null) hud.setText(s);
            }
        });
    }

    // ---------------- 工具 ----------------

    static String str(String s) { return s == null ? "" : s; }

    static String enc(String s) {
        try { return java.net.URLEncoder.encode(str(s), "UTF-8"); } catch (Throwable e) { return str(s); }
    }

    static long u32(byte[] p, int i) {
        return ((long) (p[i] & 0xff) << 24) | ((p[i + 1] & 0xff) << 16) | ((p[i + 2] & 0xff) << 8) | (p[i + 3] & 0xff);
    }

    /** 把 base（wss://host 或 ws://host:port）拼成完整的 ws 地址。 */
    static String joinWs(String base, String path) {
        String b = str(base);
        if (b.endsWith("/")) b = b.substring(0, b.length() - 1);
        return b + path;
    }

    /** 同一个 base 拼成 HTTP(S) 地址（ws://host:port → http://host:port，wss → https）。 */
    static String joinHttp(String wsBase, String path) {
        String b = str(wsBase);
        if (b.startsWith("wss://")) b = "https://" + b.substring(6);
        else if (b.startsWith("ws://")) b = "http://" + b.substring(5);
        if (b.endsWith("/")) b = b.substring(0, b.length() - 1);
        return b + path;
    }

    static String hostOf(String wsBase) {
        try {
            String h = URI.create(str(wsBase)).getHost();
            return h == null ? "" : h;
        } catch (Throwable e) { return ""; }
    }

    /** 私有地址判定（决定要不要为自签证书放宽一次 TLS —— 只对局域网内网开放）。 */
    static boolean isPrivateHost(String host) {
        String s = str(host).toLowerCase();
        if (s.equals("") ) return false;
        if (s.equals("localhost") || s.equals("127.0.0.1") || s.endsWith(".local") || s.endsWith(".lan")) return true;
        String[] p = s.split("\\.");
        if (p.length == 4) {
            try {
                int a = Integer.parseInt(p[0]);
                int b = Integer.parseInt(p[1]);
                if (a == 127 || a == 10) return true;
                if (a == 192 && b == 168) return true;
                if (a == 172 && b >= 16 && b <= 31) return true;
            } catch (Throwable ignored) { }
        }
        return false;
    }

    // ---- 极简 JSON 取值（只处理服务端自己的 init 报文） ----
    static String jStr(String json, String k) {
        String pat = "\"" + k + "\"";
        int i = json.indexOf(pat);
        if (i < 0) return null;
        int c = json.indexOf(':', i + pat.length());
        if (c < 0) return null;
        int q1 = json.indexOf('"', c + 1);
        if (q1 < 0) return null;
        int q2 = json.indexOf('"', q1 + 1);
        if (q2 < 0) return null;
        return json.substring(q1 + 1, q2);
    }

    static int jInt(String json, String k) {
        String pat = "\"" + k + "\"";
        int i = json.indexOf(pat);
        if (i < 0) return 0;
        int c = json.indexOf(':', i + pat.length());
        if (c < 0) return 0;
        int j = c + 1;
        while (j < json.length() && (json.charAt(j) == ' ' || json.charAt(j) == '\t')) j++;
        int st = j;
        while (j < json.length() && (json.charAt(j) == '-' || (json.charAt(j) >= '0' && json.charAt(j) <= '9'))) j++;
        try { return Integer.parseInt(json.substring(st, j)); } catch (Throwable t) { return 0; }
    }

    // =========================================================================
    //                              输入通道
    // =========================================================================
    static final class InputClient {
        private final String url;
        private WsClient ws;
        // 2026-11-18（真机踩到）：触摸回调跑在 UI 线程，直接写 socket 会抛
        // NetworkOnMainThreadException（事件全部丢失、日志里只有 ws write failed）。
        // 所以这里做一个小队列 + 专用写线程，UI 线程只 offer。
        //
        // 2026-11-19（手感"迟到"）：弱网下发一大就阻塞在 sendText 上，队列里会攒下几十条
        // 已经过期的 move，手指停下后光标还要再挪 1~2 秒。move 是**绝对坐标**，中间点毫无意义，
        // 所以只保留**队尾那一条**（必须保留顺序：down/up 绝不能和 move 换位，见 E42/E43）。
        private final java.util.ArrayDeque<String> q = new java.util.ArrayDeque<String>();
        private volatile boolean running;

        InputClient(String url) { this.url = url; }

        void start() {
            ws = new WsClient(url, new WsClient.Listener() {
                @Override public void onOpen() {
                    Log.i(TAG, "input ws open");
                    // 2026-11-18：2 秒心跳（服务端会回 pong）。它同时是"这条通道能不能双向"的探针。
                    Thread hb = new Thread(new Runnable() {
                        @Override public void run() {
                            for (int i = 0; i < 600 && ws != null; i++) {
                                try { Thread.sleep(2000); } catch (Throwable e) { return; }
                                try { ws.sendText("{\"t\":\"ping\",\"n\":" + i + "}"); } catch (Throwable ignored) { }
                            }
                        }
                    }, "in-hb");
                    hb.setDaemon(true);
                    hb.start();
                }
                @Override public void onText(String t) { try { Log.i(TAG, "input recv " + t); } catch (Throwable ignored) { } }
                @Override public void onBinary(byte[] p) { }
                @Override public void onClose(String why) { Log.i(TAG, "input ws close: " + why); }
            });
            ws.start();
            running = true;
            Thread wr = new Thread(new Runnable() {
                @Override public void run() {
                    while (running) {
                        String s2 = take();
                        if (s2 == null) {
                            try { Thread.sleep(2); } catch (Throwable e) { return; }
                            continue;
                        }
                        WsClient w = ws;
                        if (w != null) w.sendText(s2);
                    }
                }
            }, "in-writer");
            wr.setDaemon(true);
            wr.start();
        }

        void sendInput(String json) {
            if (json == null) return;
            synchronized (q) {
                // 连续的 move 只留最后一条（队尾是 move 且新的也是 move → 顶掉旧的）
                if (json.indexOf("\"t\":\"move\"") >= 0 && !q.isEmpty()) {
                    String last = q.peekLast();
                    if (last != null && last.indexOf("\"t\":\"move\"") >= 0) q.pollLast();
                }
                while (q.size() > 200) q.pollFirst();   // 防积压（断线时别无限增长）
                q.addLast(json);
            }
        }

        private String take() {
            synchronized (q) { return q.pollFirst(); }
        }

        void stop() { running = false; if (ws != null) ws.stop(); }
    }

    // =========================================================================
    //                         极简 WebSocket 客户端（ws / wss）
    // =========================================================================
    static final class WsClient {
        interface Listener {
            void onOpen();
            void onText(String t);
            void onBinary(byte[] p);
            void onClose(String why);
        }

        private final String url;
        private final Listener cb;
        private volatile boolean running;
        private Socket sock;
        private OutputStream out;
        private Thread reader;

        WsClient(String url, Listener cb) { this.url = url; this.cb = cb; }

        void start() {
            running = true;
            reader = new Thread(new Runnable() {
                @Override public void run() { loop(); }
            }, "ws");
            reader.setDaemon(true);
            reader.start();
        }

        void stop() {
            running = false;
            try { if (sock != null) sock.close(); } catch (Throwable ignored) { }
            sock = null;
            Thread t = reader;
            reader = null;
            if (t != null) { try { t.join(600); } catch (Throwable ignored) { } }
        }

        synchronized void sendText(String s) {
            try {
                if (out == null || s == null) { Log.w(TAG, "ws send skipped out=" + (out != null) + " s=" + (s != null)); return; }
                writeFrame(out, 0x1, s.getBytes("UTF-8"));
            } catch (Throwable ignored) { }
        }

        private void loop() {
            String why = "closed";
            try {
                URI u = URI.create(url);
                String scheme = u.getScheme() == null ? "ws" : u.getScheme().toLowerCase();
                String host = u.getHost();
                int port = u.getPort() > 0 ? u.getPort() : (scheme.equals("wss") ? 443 : 80);
                String path = u.getRawPath() == null || u.getRawPath().isEmpty() ? "/" : u.getRawPath();
                String q = u.getRawQuery();
                String pathQ = (q == null || q.isEmpty()) ? path : (path + "?" + q);
                if (host == null) throw new IllegalStateException("bad url " + url);

                Socket raw = new Socket();
                raw.setTcpNoDelay(true);
                raw.connect(new InetSocketAddress(host, port), 6000);
                Socket s;
                if (scheme.equals("wss")) {
                    SSLSocket ssl = (SSLSocket) ((SSLSocketFactory) SSLSocketFactory.getDefault())
                            .createSocket(raw, host, port, true);
                    // 2026-11-18：必须做主机名校验（否则任意受信 CA 签的证书都能冒充服务器）
                    try {
                        javax.net.ssl.SSLParameters sp = ssl.getSSLParameters();
                        sp.setEndpointIdentificationAlgorithm("HTTPS");
                        ssl.setSSLParameters(sp);
                    } catch (Throwable ignored) { }
                    ssl.startHandshake();
                    s = ssl;
                } else {
                    s = raw;
                }
                sock = s;
                InputStream in = s.getInputStream();
                out = s.getOutputStream();

                byte[] nonce = new byte[16];
                new SecureRandom().nextBytes(nonce);
                String k = b64(nonce);
                String req = "GET " + pathQ + " HTTP/1.1\r\n"
                        + "Host: " + host + ":" + port + "\r\n"
                        + "Upgrade: websocket\r\n"
                        + "Connection: Upgrade\r\n"
                        + "Sec-WebSocket-Key: " + k + "\r\n"
                        + "Sec-WebSocket-Version: 13\r\n\r\n";
                out.write(req.getBytes("UTF-8"));
                out.flush();
                String head = readHeaders(in);
                if (head.indexOf(" 101 ") < 0) throw new IllegalStateException("handshake: " + firstLine(head));
                cb.onOpen();

                while (running) {
                    int b0 = in.read();
                    if (b0 < 0) break;
                    int b1 = in.read();
                    if (b1 < 0) break;
                    int opcode = b0 & 0x0f;
                    boolean masked = (b1 & 0x80) != 0;
                    long len = b1 & 0x7f;
                    if (len == 126) len = ((in.read() & 0xff) << 8) | (in.read() & 0xff);
                    else if (len == 127) { len = 0; for (int i = 0; i < 8; i++) len = (len << 8) | (in.read() & 0xff); }
                    if (len < 0 || len > (16 << 20)) break;
                    byte[] mask = null;
                    if (masked) { mask = new byte[4]; readFully(in, mask, 4); }
                    byte[] payload = new byte[(int) len];
                    readFully(in, payload, (int) len);
                    if (masked) for (int i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
                    if (opcode == 0x8) { why = "server-close"; break; }
                    else if (opcode == 0x9) writeFrame(out, 0xA, payload);
                    else if (opcode == 0x1) cb.onText(new String(payload, "UTF-8"));
                    else if (opcode == 0x2) cb.onBinary(payload);
                }
            } catch (Throwable e) {
                why = String.valueOf(e.getMessage());
            } finally {
                running = false;
                try { if (sock != null) sock.close(); } catch (Throwable ignored) { }
                sock = null;
                out = null;
                try { cb.onClose(why); } catch (Throwable ignored) { }
            }
        }

        private static String firstLine(String h) {
            int i = h.indexOf("\r\n");
            return i < 0 ? h : h.substring(0, i);
        }

        private static String readHeaders(InputStream in) throws Exception {
            ByteArrayOutputStream b = new ByteArrayOutputStream(1024);
            int p1 = 0, p2 = 0, p3 = 0, c;
            while ((c = in.read()) >= 0) {
                b.write(c);
                if (b.size() > 16384) break;
                if (p1 == '\r' && p2 == '\n' && p3 == '\r' && c == '\n') break;
                p1 = p2; p2 = p3; p3 = c;
            }
            return new String(b.toByteArray(), "ISO-8859-1");
        }

        private static void readFully(InputStream in, byte[] buf, int len) throws Exception {
            int off = 0;
            while (off < len) {
                int n = in.read(buf, off, len - off);
                if (n < 0) throw new java.io.EOFException("eof");
                off += n;
            }
        }

        private static void writeFrame(OutputStream out, int opcode, byte[] payload) {
            try {
                int len = payload == null ? 0 : payload.length;
                ByteArrayOutputStream b = new ByteArrayOutputStream(len + 14);
                b.write(0x80 | (opcode & 0x0f));
                if (len < 126) b.write(0x80 | len);
                else if (len < 65536) { b.write(0x80 | 126); b.write((len >> 8) & 0xff); b.write(len & 0xff); }
                else { b.write(0x80 | 127); for (int i = 7; i >= 0; i--) b.write((int) ((long) len >> (8 * i)) & 0xff); }
                byte[] mask = new byte[4];
                new SecureRandom().nextBytes(mask);
                b.write(mask);
                for (int i = 0; i < len; i++) b.write(payload[i] ^ mask[i & 3]);
                out.write(b.toByteArray());
                out.flush();
            } catch (Throwable e) { Log.w(TAG, "ws write failed: " + e); }
        }

        private static final char[] B64C = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".toCharArray();

        static String b64(byte[] src) {
            StringBuilder sb = new StringBuilder((src.length + 2) / 3 * 4);
            int i = 0;
            while (i + 3 <= src.length) {
                int n = ((src[i] & 0xff) << 16) | ((src[i + 1] & 0xff) << 8) | (src[i + 2] & 0xff);
                sb.append(B64C[(n >>> 18) & 63]).append(B64C[(n >>> 12) & 63]).append(B64C[(n >>> 6) & 63]).append(B64C[n & 63]);
                i += 3;
            }
            int rem = src.length - i;
            if (rem == 1) {
                int n = (src[i] & 0xff) << 16;
                sb.append(B64C[(n >>> 18) & 63]).append(B64C[(n >>> 12) & 63]).append("==");
            } else if (rem == 2) {
                int n = ((src[i] & 0xff) << 16) | ((src[i + 1] & 0xff) << 8);
                sb.append(B64C[(n >>> 18) & 63]).append(B64C[(n >>> 12) & 63]).append(B64C[(n >>> 6) & 63]).append('=');
            }
            return sb.toString();
        }
    }

    static byte[] b64Decode(String s) {
        if (s == null) return null;
        StringBuilder clean = new StringBuilder(s.length());
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '=' || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '+' || c == '/') clean.append(c);
        }
        ByteArrayOutputStream out = new ByteArrayOutputStream(clean.length() * 3 / 4 + 3);
        int buf = 0, bits = 0;
        for (int i = 0; i < clean.length(); i++) {
            char c = clean.charAt(i);
            if (c == '=') break;
            int v;
            if (c >= 'A' && c <= 'Z') v = c - 'A';
            else if (c >= 'a' && c <= 'z') v = c - 'a' + 26;
            else if (c >= '0' && c <= '9') v = c - '0' + 52;
            else if (c == '+') v = 62;
            else v = 63;
            buf = (buf << 6) | v; bits += 6;
            if (bits >= 8) { bits -= 8; out.write((buf >>> bits) & 0xff); }
        }
        return out.toByteArray();
    }

    // =========================================================================
    //                          MediaCodec 解码器
    // =========================================================================
    static final class Decoder {
        private final Surface surface;
        private MediaCodec codec;
        private String mime = "";
        private volatile String codecName = "";   // 实际用的解码器实现名（软/硬件是画质差异的关键，必须能看见）
        private int width, height;
        private final MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        private volatile boolean released = false;
        private volatile boolean needKey = true;
        private volatile long frames = 0, drops = 0, rendered = 0, pumped = 0;
        // 2026-11-23（**对齐网页版规则** · 见 app/wc264-worker.js:549-584）：
        // 网页版的积压阈值是**按时间算**的 —— `round(250ms / 每帧毫秒)`，夹在 [8,120] 帧：
        //   120fps → 30 帧（250ms）、60fps → 15 帧、240fps → 60 帧。
        // 原生原来写死 12 帧 ⇒ 在 120fps 下只有 **100ms** 的余量（比网页版严格 2.5 倍），
        // 于是稍微抖一下就闯进"等关键帧"分支；而 GOP=2 秒，等一次就是 **2 秒黑洞**
        // —— 这正是"每 4~5 秒抽 2 秒"的直接原因（同一块解码器，网页版有 250ms 余量所以不触发）。
        // 阈值按时间 = 换任何帧率/任何设备都成立，不是给某台机器调参。
        private static final int BACKLOG_MS = 250;
        private static final int BACKLOG_MIN = 8, BACKLOG_MAX = 120;
        private volatile int pendingOut = 0;
        private volatile int backlogWaits = 0;
        private volatile boolean backlogOn = false;
        private long lastBacklogLogAt = 0;
        // 2026-11-23（设备自检）：最近 15 秒内积压次数（网页版用同样判据 `backlogWaits>=2 && <15s` 判"hot"）
        private volatile int overflowWaits = 0;
        private volatile long overflowFirstAt = 0;

        /** 当前帧率下该给的积压上限（网页版同口径：250ms 的帧数，夹 8~120）。 */
        private int backlogLimit() {
            int fps = owner.streamFps > 0 ? owner.streamFps : 60;
            int msPerFrame = Math.max(4, Math.round(1000f / Math.max(1, fps)));
            int q = Math.round((float) BACKLOG_MS / msPerFrame);
            if (q < BACKLOG_MIN) q = BACKLOG_MIN;
            if (q > BACKLOG_MAX) q = BACKLOG_MAX;
            return q;
        }
        // 2026-11-19（指标口径修正）：原来"上屏 fps"= rendered / (now - 首帧时刻)，是**从首帧起算的
        // 累计平均**。它有两个致命毛病：①一次早期卡顿会永久把数字拖低；②恢复速度 = 每秒 +0.1fps
        // （数学上它只能渐近收敛）。今天实测：解码 88/s、实际呈现 89fps，HUD 却只显示 61→78fps，
        // 差点又一次被写成"APP 端性能问题"（AGENTS §12.2 那条 41fps 很可能就是这个假象）。
        // 现在改成"上次采样到现在"的增量 / 实际间隔 —— 拿到的是**真实瞬时帧率**。
        private long lastFrames = 0, lastDrops = 0, lastRendered = 0, lastPumped = 0, lastAtNs = 0;
        private volatile long gapMaxNs = 0;   // 本窗口内最长的一次呈现间隔
        private volatile int gapJank = 0;     // 本窗口内 >33ms（掉到 30Hz 以下）的次数
        private volatile long lastPresentNs = 0;
        // 2026-11-22（协议 v2）：解码/上屏耗时 EMA（dec=提交→release，present=release→OnFrameRendered）
        private volatile long lastInNs = 0;
        private volatile long lastOutNs = 0;
        private volatile double decEmaMs = 0, presEmaMs = 0;
        private volatile int rebuilds = 0;    // 解码器重建次数（换档/换 codec 会重建，期间无帧）
        // 2026-11-23（P0：codec 级重建）：想"原地重建"就必须能自己复原配置 ——
        // 所以把最近一次 init（kind + hvcC/avcC 描述）留着，冻结时不必等 WS 再发一次 init。
        private String lastKind = "";
        private byte[] lastDesc = null;
        private volatile long graceUntilNs = 0;   // 新 codec 的起步宽限（在等首帧，别当冻结）
        private volatile int freezeCount = 0;     // 累计冻结次数（HUD/日志可读）
        // 仅测试用：让 drain() 停止取输出（模拟"输出缓冲被卡住"的现场），rebuild() 会清掉它
        private volatile boolean simFreeze = false;
        // 最近一次 stats() 算出的数字，给 statsTick 打一行 ASCII 日志用
        // （logcat 里中文/换行都不好解析，机器读的那行必须只有 ASCII）。
        volatile double lastPresentFps = 0, lastDecodeFps = 0, lastDropFps = 0;
        volatile long lastGapMaxMs = 0;
        volatile int lastJank = 0;

        private final NativePlayerActivity owner;
        Decoder(NativePlayerActivity o, Surface s) { this.owner = o; this.surface = s; }

        synchronized void onInit(String kind, byte[] description, int w, int h) {
            if (released) return;
            // 2026-11-23：留下最近一次 init —— 冻结时 rebuild() 用它自行复原，不必等 WS 重发 init
            lastKind = kind;
            lastDesc = description;
            boolean hevc = "hevc".equalsIgnoreCase(kind);
            String wantMime = hevc ? "video/hevc" : "video/avc";
            // 同一格式且尺寸没变：保持现有解码器，只重置关键帧守卫
            if (codec != null && wantMime.equals(mime) && w == width && h == height) {
                needKey = true;
                try { codec.flush(); } catch (Throwable ignored) { }
                // 帧率可能变了（服务端热更新）→ 性能提示要跟着更新，否则 operating-rate 还是老值
                applyPerfHints(codec, Math.max(owner.streamFps, owner.lastAskedFps) > 0 ? Math.max(owner.streamFps, owner.lastAskedFps) : 60);
                return;
            }
            boolean codecWasPresent = codec != null;
            releaseCodec();
            if (codecWasPresent) rebuilds++;   // 换档/换 codec：重建期间是无帧的，HUD 要能看见
            startCodec(kind, description, w, h, wantMime);
        }

        /**
         * 2026-11-23（P0：codec 级重建 · 交接文档第 1 项）：
         * 把 configure/start/回调整段抽出来，让「首次 init」与「冻结后原地重建」走**同一条**代码路径
         * （两份副本迟早会漂移）。只碰 codec，不动 Surface / Activity / WS。
         */
        private synchronized void startCodec(String kind, byte[] description, int w, int h, String wantMime) {
            boolean hevc = "hevc".equalsIgnoreCase(kind);
            width = Math.max(16, w);
            height = Math.max(16, h);
            mime = wantMime;
            // 重建时旧的队列/计数必须清零，否则 backlog 一上来就"停喂等关键帧"，画面起不来
            pendingOut = 0; backlogOn = false; needKey = true;
            lastInNs = 0; lastOutNs = 0; lastPresentNs = 0;
            gapMaxNs = 0; gapJank = 0;
            graceUntilNs = System.nanoTime() + 3_000_000_000L;   // 等首帧的宽限，别把"还没出第一帧"当冻结
            try {
                MediaFormat fmt = MediaFormat.createVideoFormat(wantMime, width, height);
                if (description != null && description.length > 0) {
                    if (hevc) {
                        // HEVC：MediaCodec 要 Annex-B 的 VPS/SPS/PPS（不是 hvcC 记录）
                        ByteArrayOutputStream vps = new ByteArrayOutputStream();
                        ByteArrayOutputStream sps = new ByteArrayOutputStream();
                        ByteArrayOutputStream pps = new ByteArrayOutputStream();
                        extractHvcC(description, vps, sps, pps);
                        ByteArrayOutputStream a = new ByteArrayOutputStream();
                        annexB(a, vps.toByteArray());
                        annexB(a, sps.toByteArray());
                        ByteArrayOutputStream c = new ByteArrayOutputStream();
                        annexB(c, pps.toByteArray());
                        if (a.size() > 0) fmt.setByteBuffer("csd-0", ByteBuffer.wrap(a.toByteArray()));
                        if (c.size() > 0) fmt.setByteBuffer("csd-1", ByteBuffer.wrap(c.toByteArray()));
                    } else {
                        // 2026-11-19（H.264 第二路黑屏·真根因）：Android MediaCodec 的 AVC 解码器要 **Annex-B**
                        // （start code + NALU）；服务端发的是 AVCC（4 字节长度前缀）。把 AVCC 直接喂进去
                        // **不报错、但一个输出帧都不出**（实测 decode 在涨、present 恒 0、随后输入缓冲耗尽全丢）。
                        // HEVC 那条路一直有 avccToAnnexB，H.264 漏了。两处一起补：
                        //   ① csd-0 拆成 Annex-B 的 SPS+PPS；② 每帧 AVCC → Annex-B（见 onFrame）。
                        ByteArrayOutputStream sps0 = new ByteArrayOutputStream();
                        ByteArrayOutputStream pps0 = new ByteArrayOutputStream();
                        extractAvcC(description, sps0, pps0);
                        ByteArrayOutputStream csd = new ByteArrayOutputStream();
                        annexB(csd, sps0.toByteArray());
                        annexB(csd, pps0.toByteArray());
                        if (csd.size() > 0) fmt.setByteBuffer("csd-0", ByteBuffer.wrap(csd.toByteArray()));
                        else fmt.setByteBuffer("csd-0", ByteBuffer.wrap(description));   // 拆不出来就退回原样，别更糟
                    }
                }
                // 2026-11-23（实测事故）：2354x1470@120 present 只有 2~4fps、drop 116/s、backlog 12 ——
                // `createDecoderByType` 在这台手机上选到了**软解**，软解扛不住这个尺寸。
                // 显式优先硬件解码器（排除 c2.android.* / OMX.google.* / 名字带 software/sw 的）。
                // 2026-11-23 再补：候选按"低延迟优先"排序，但**逐个试**——
                // 某些机的 `*.low_latency` 变体不吃我们的 profile/level，试失败就退回普通实现，
                // 绝不能因为"想更快"把画面搞没（服务广大用户，优先能出画面）。
                java.util.List<String> cands = pickDecoderCandidates(wantMime);
                Throwable lastErr = null;
                for (String name : cands) {
                    try {
                        codec = (name != null) ? MediaCodec.createByCodecName(name) : MediaCodec.createDecoderByType(wantMime);
                        codecName = (name != null) ? name : "default";
                        codec.configure(fmt, surface, null, 0);
                        codec.start();
                        lastErr = null;
                        break;
                    } catch (Throwable e1) {
                        lastErr = e1;
                        Log.w(TAG, "解码器 " + name + " 起不来，换下一个：" + e1);
                        try { if (codec != null) { codec.release(); } } catch (Throwable ignored3) { }
                        codec = null;
                    }
                }
                if (codec == null) throw (lastErr != null ? lastErr : new RuntimeException("no decoder"));
                // 2026-11-23（**对齐网页版**）：网页版 WebCodecs 带 optimizeForLatency:true，
                // Chromium 会自动给解码器设 realtime priority + operating rate。
                // 原生原来 configure/start 之后就什么都没设 → vendor 组件按"标称帧率"调度，
                // 高像素率下更容易掉链子（实测原生天花板 311 Mpix/s，网页版能到 ~352）。
                applyPerfHints(codec, Math.max(owner.streamFps, owner.lastAskedFps) > 0 ? Math.max(owner.streamFps, owner.lastAskedFps) : 60);
                needKey = true;
                try {
                    // 2026-11-19：**不要**用 new Handler(主线程) —— 90fps 就是每秒 90 次主线程回调，
                    // 和触摸/工具栏抢同一个线程；拖动时最容易表现为"手感发涩"。
                    // 传 null 表示在 MediaCodec 自己的线程上回调，只做几次自增，几乎零成本。
                    codec.setOnFrameRenderedListener(new MediaCodec.OnFrameRenderedListener() {
                        @Override public void onFrameRendered(MediaCodec c, long ptsUs, long nanoTime) {
                            rendered++;
                            long now = System.nanoTime();
                            try {
                                if (lastOutNs > 0) {
                                    double __pres = (now - lastOutNs) / 1000000.0;
                                    if (__pres >= 0 && __pres < 2000) presEmaMs = presEmaMs * 0.9 + __pres * 0.1;
                                }
                            } catch (Throwable ignored2) { }
                            long prev = lastPresentNs;
                            lastPresentNs = now;
                            if (prev > 0) {
                                long g = now - prev;
                                if (g > gapMaxNs) gapMaxNs = g;
                                if (g > 33000000L) gapJank++;
                            }
                        }
                    }, null);
                } catch (Throwable ignored) { }
                Log.i(TAG, "decoder start " + wantMime + " " + width + "x" + height
                        + " csd=" + (description == null ? 0 : description.length)
                        + " impl=" + codecName);
            } catch (Throwable e) {
                Log.e(TAG, "configure failed: " + e);
                codec = null;
            }
        }

        void onFrame(byte[] data, long ptsUs, boolean key) {
            MediaCodec c = codec;
            if (c == null || released || data == null || data.length == 0) { drops++; return; }
            // 2026-11-19（对齐网页版 · 积压保护）：**已排队但还没吐出的帧**堆太多 = 解码器吃不下。
            // 继续喂只会让延迟越积越大（用户感觉"发闷、越用越慢"）。网页版的做法是"停喂 + 等关键帧"
            // （page.mjs 的 backlog 处理，9 处），原生端原来完全没有这一层。
            // 2026-11-23：阈值改成**按时间**（见 backlogLimit）——原写死 12 帧在 120fps 下只有 100ms。
            final int limit = backlogLimit();
            if (pendingOut >= limit) {
                if (!backlogOn) {
                    backlogOn = true;
                    backlogWaits++;
                    // 设备自检用：网页版判"过热"是「**15 秒内** ≥2 次积压」（wc264-worker 的 overflowWaits +
                    // page.mjs:4244 `_bw>=2 && now-backlogAt<15s`），这里同口径：按 15 秒窗口计数。
                    long nowMs = System.currentTimeMillis();
                    if (overflowFirstAt <= 0 || nowMs - overflowFirstAt > 15000) { overflowFirstAt = nowMs; overflowWaits = 0; }
                    overflowWaits++;
                    if (nowMs - lastBacklogLogAt > 2000) {
                        lastBacklogLogAt = nowMs;
                        Log.w(TAG, "解码积压 " + pendingOut + " 帧（上限 " + limit + " = " + BACKLOG_MS
                                + "ms@" + owner.streamFps + "fps）→ 停喂等关键帧（累计 " + backlogWaits
                                + " 次，15 秒窗口内 " + overflowWaits + " 次）");
                    }
                    if (overflowWaits >= 2) { try { owner.onDecoderOverload(width, height, owner.streamFps); } catch (Throwable ignored) { } }
                }
                needKey = true;
                if (!key) { drops++; return; }
            }
            if (needKey) {
                if (!key) { drops++; return; }
                needKey = false;
            }
            try {
                int idx = c.dequeueInputBuffer(2000);
                if (idx < 0) { drops++; return; }
                ByteBuffer in = c.getInputBuffer(idx);
                if (in == null) { drops++; return; }
                in.clear();
                // 2026-11-19：**两种 codec 都要 AVCC → Annex-B**（MediaCodec 要 Annex-B）。
                // HEVC 一直是这么做的；H.264 漏了，于是第二路（H.264）只有解码计数、一个输出帧都没有。
                // avccToAnnexB 自带长度校验，遇到已经是 Annex-B 的数据会原样返回，不会二次破坏。
                byte[] payload = avccToAnnexB(data);
                if (payload.length > in.capacity()) { drops++; return; }
                in.put(payload);
                c.queueInputBuffer(idx, 0, payload.length, ptsUs, key ? MediaCodec.BUFFER_FLAG_KEY_FRAME : 0);
                lastInNs = System.nanoTime();
                frames++;
                pendingOut++;
                if (pendingOut < backlogLimit()) backlogOn = false;
                drain(c);
            } catch (Throwable ignored) {
                drops++;
            }
        }

        private void drain(MediaCodec c) {
            if (simFreeze) return;   // 仅测试用：模拟"输出缓冲被卡住"（见 test-action freeze）
            try {
                for (;;) {
                    int out = c.dequeueOutputBuffer(info, 0);
                    // 2026-11-19（H.264 上"上屏帧率"恒为 0 的根因）：MediaCodec 的
                    // OnFrameRenderedListener **不是所有 codec/设备都回调**（这台平板 HEVC 会、H.264 不会）。
                    // 原来只认它 → H.264 第二路里 present 恒 0（其实画面在动），还会误触发"解不动"自愈。
                    // 现在同时数 releaseOutputBuffer(render=true) 的次数，二者取大（互不重复计）。
                    if (out >= 0) {
                        pumped++;
                        if (pendingOut > 0) pendingOut--;
                        if (pendingOut < backlogLimit()) backlogOn = false;
                        long __outNs = System.nanoTime();
                        if (lastInNs > 0) {
                            double __dec = (__outNs - lastInNs) / 1000000.0;
                            if (__dec >= 0 && __dec < 2000) decEmaMs = decEmaMs * 0.9 + __dec * 0.1;
                        }
                        lastOutNs = __outNs;
                        c.releaseOutputBuffer(out, true);
                        continue;
                    }
                    if (out == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) continue;
                    return;
                }
            } catch (Throwable ignored) { }
        }

        String stats() {
            long nowNs = System.nanoTime();
            long f = frames, d = drops, r = rendered, p = pumped;
            double sec = lastAtNs == 0 ? 0 : (nowNs - lastAtNs) / 1e9;
            if (sec < 0.2) sec = 0.2;   // 采样太密时不要放大噪声
            long df = f - lastFrames, dd = d - lastDrops, dr = r - lastRendered, dp = p - lastPumped;
            lastFrames = f; lastDrops = d; lastRendered = r; lastPumped = p; lastAtNs = nowNs;
            // 上屏：优先用 codec 的渲染回调；某些 codec（这台平板的 H.264）不回调 → 用"已提交渲染"的次数兜底
            long dPresent = dr > 0 ? dr : dp;
            long gmax = gapMaxNs;
            int jank = gapJank;
            gapMaxNs = 0;
            gapJank = 0;
            String kind = "video/hevc".equals(mime) ? "HEVC" : ("video/avc".equals(mime) ? "H.264" : "-");
            lastPresentFps = dPresent / sec;
            lastDecodeFps = df / sec;
            lastDropFps = dd / sec;
            lastGapMaxMs = gmax / 1000000L;
            lastJank = jank;
            // 一行给"现在怎么样"，第二行给"顺不顺"（间隔/卡顿）。掉帧率单独算，绝对值没意义。
            return "原生播放器 · " + width + "x" + height + " · " + kind
                    + "\n上屏 " + String.format("%.1f", dr / sec) + "fps   解 " + String.format("%.1f", df / sec)
                    + "/s   丢 " + String.format("%.1f", dd / sec) + "/s"
                    + "\n呈现间隔 最大 " + (gmax / 1000000L) + "ms   卡顿 " + jank + " 次"
                    + (rebuilds > 0 ? ("   重建 " + rebuilds + " 次") : "")
                    + "   累计 解 " + f + " 丢 " + d;
        }

        /**
         * 2026-11-23（P0）：**codec 级重建**。
         *
         * 现场（交接文档第 1 项）：`present=0 drop=110+/s backlog=12`，而且 `reconnectNow()`（重连 WS）
         * **不恢复** —— 因为输出缓冲还捏在被 Surface 卡住的 codec 手里，重连只会再排一队新帧。
         * 只有 `stop()/release()` 才能把它们真正还回去。
         *
         * 与旧的 `recreate()` 的区别：这里**保留 Surface / Activity / WS / 输入 / 光标**，
         * 恢复时间从"整页重来 1~2 秒"降到"等下一个 IDR（GOP 2 秒内，实测 0.5 秒档）"。
         *
         * @return 重建后 codec 是否可用（false = 调用方该退回硬重置）
         */
        synchronized boolean rebuild(String why) {
            if (released) return false;
            if (lastKind == null || lastKind.length() == 0 || mime.length() == 0 || width <= 0) return false;
            long t0 = System.nanoTime();
            freezeCount++;
            rebuilds++;
            simFreeze = false;      // 测试用的冻结由重建自己解除（模拟"真重建能救回来"）
            try { releaseCodec(); } catch (Throwable ignored) { }
            startCodec(lastKind, lastDesc, width, height, mime);
            boolean ok = codec != null;
            Log.w(TAG, "decoder rebuild(" + why + ") " + (ok ? "ok" : "FAIL")
                    + " " + width + "x" + height + " in " + ((System.nanoTime() - t0) / 1000000L) + "ms"
                    + " 累计冻结=" + freezeCount + " 累计重建=" + rebuilds);
            return ok;
        }

        synchronized void release() {
            released = true;
            releaseCodec();
        }

        private void releaseCodec() {
            MediaCodec c = codec;
            codec = null;
            if (c != null) {
                try { c.stop(); } catch (Throwable ignored) { }
                try { c.release(); } catch (Throwable ignored) { }
            }
        }

        /**
         * 2026-11-23（实测事故 · 软解 vs 硬解）：`createDecoderByType` 只保证"有解码器"，
         * 不保证选到**硬件**那一个。这台手机在 2354x1470@120 下 present 只有 2~4fps、drop 116/s、
         * backlog 12（典型的软解现场）；同机 1440x900@120 却是 118fps —— 差别就是实现不同。
         * 这里按 MediaCodecList 显式挑硬件解码器，并把它的能力范围打进日志（换设备时能一眼看出上限）。
         */
        /**
         * 挑解码器实现（**设备自检可见性**）：把所有候选打出来，按"低延迟优先、普通硬件次之、默认最后"排序。
         *
         * 为什么不只取第一个（2026-11-23）：
         *  · 同一颗 SoC 常有 `xxx.decoder` 与 `xxx.decoder.low_latency` 两个实现，缓冲策略不同，
         *    高帧率下的表现差得很明显；网页版在 `optimizeForLatency:true` 下就是这么挑的。
         *  · 只取第一个=瞎猜；打全候选，换设备时一眼能看出这台机有什么。
         * 返回值最后一定带一个 null 兜底（= createDecoderByType），保证"再差也能尝试出画面"。
         */
        private static java.util.List<String> pickDecoderCandidates(String mime) {
            java.util.List<String> out = new java.util.ArrayList<String>();
            try {
                android.media.MediaCodecList list = new android.media.MediaCodecList(android.media.MediaCodecList.REGULAR_CODECS);
                String firstHw = null, lowLat = null;
                int cand = 0;
                for (android.media.MediaCodecInfo ci : list.getCodecInfos()) {
                    if (ci.isEncoder()) continue;
                    boolean match = false;
                    try {
                        for (String t : ci.getSupportedTypes()) if (t != null && t.equalsIgnoreCase(mime)) { match = true; break; }
                    } catch (Throwable ignored) { }
                    if (!match) continue;
                    String n = ci.getName() == null ? "" : ci.getName();
                    String low = n.toLowerCase();
                    if (low.startsWith("c2.android.") || low.startsWith("omx.google.")
                            || low.contains("software") || low.endsWith(".sw")) continue;
                    cand++;
                    boolean isLowLat = low.contains("low_latency") || low.contains("lowlatency");
                    if (firstHw == null) firstHw = n;
                    if (isLowLat && lowLat == null) lowLat = n;
                    try {
                        android.media.MediaCodecInfo.VideoCapabilities vc = ci.getCapabilitiesForType(mime).getVideoCapabilities();
                        if (vc != null) {
                            Log.i(TAG, "解码器候选[" + cand + "] " + n + (isLowLat ? "  ← low_latency" : "")
                                    + "  宽 " + vc.getSupportedWidths() + "  高 " + vc.getSupportedHeights());
                        }
                    } catch (Throwable ignored2) { }
                }
                if (lowLat != null) out.add(lowLat);
                if (firstHw != null && !out.contains(firstHw)) out.add(firstHw);
            } catch (Throwable ignored) { }
            if (out.isEmpty()) {
                Log.w(TAG, "没找到硬件解码器，退回 createDecoderByType（可能是软解）");
                out.add(null);
            } else {
                Log.i(TAG, "解码器尝试顺序：" + out);
                if (out.size() > 1) out.add(null);   // 硬件全失败时给默认实现一次机会
            }
            return out;
        }

        /**
         * 2026-11-23（**对齐网页版 optimizeForLatency**）：给解码器下性能提示。
         *
         * 网页版 WebCodecs 的 `optimizeForLatency: true` 会让 Chromium 自动设上 realtime priority
         * 与 operating rate；原生这条路原来**一个都没设**（configure(fmt,surface,null,0) 之后就 start），
         * vendor 组件可能按"标称帧率"调度 → 高像素率下提前撞墙（实测原生天花板 311 Mpix/s，
         * 网页版同机同解码器到 ~352）。
         *
         * 参数名各家不完全一致（AOSP 读 "operating-rate"/"priority"/"low-latency"，
         * 部分厂商还认 "video-fps"），**不认识的 key 会被静默忽略**，所以一起塞是安全的；
         * 真被拒绝会抛 IllegalArgumentException —— 抓住继续，绝不影响出画面。
         * 测试口：`--es noPerfHints 1` 关掉做 A/B。
         */
        private void applyPerfHints(MediaCodec c, int fps) {
            if (c == null || owner.noPerfHints) return;
            int f = fps > 0 ? fps : 60;
            try {
                android.os.Bundle b = new android.os.Bundle();
                b.putInt("operating-rate", f);
                b.putInt("video-fps", f);      // 部分厂商组件认这个
                b.putInt("priority", 0);       // 0 = realtime（AOSP 语义）
                b.putInt("low-latency", 1);
                c.setParameters(b);
                Log.i(TAG, "解码器性能提示已下发 operating-rate=" + f + " priority=0 low-latency=1");
            } catch (Throwable e) {
                Log.w(TAG, "解码器性能提示被拒（继续，不影响出画面）：" + e);
            }
        }

        // AVCC（4 字节长度前缀）→ Annex-B（00 00 00 01 起始码）
        static byte[] avccToAnnexB(byte[] d) {
            if (d == null || d.length < 5) return d == null ? new byte[0] : d;
            ByteArrayOutputStream out = new ByteArrayOutputStream(d.length + 16);
            int i = 0;
            while (i + 4 <= d.length) {
                int len = ((d[i] & 0xFF) << 24) | ((d[i + 1] & 0xFF) << 16) | ((d[i + 2] & 0xFF) << 8) | (d[i + 3] & 0xFF);
                i += 4;
                if (len <= 0 || i + len > d.length) { out.reset(); break; }
                out.write(0); out.write(0); out.write(0); out.write(1);
                out.write(d, i, len);
                i += len;
            }
            return out.size() == 0 ? d : out.toByteArray();
        }

        static void annexB(ByteArrayOutputStream out, byte[] nal) {
            if (nal == null || nal.length == 0) return;
            out.write(0); out.write(0); out.write(0); out.write(1);
            out.write(nal, 0, nal.length);
        }

        /**
         * 2026-11-19：从 avcC（AVCDecoderConfigurationRecord）里拆出 SPS/PPS。
         * 布局：0 version / 1 profile / 2 compat / 3 level / 4 (0xFC|lengthSize-1) / 5 (0xE0|numSPS)
         *       然后 [SPS 长度2B][SPS] …，接着 numPPS(1B)、[PPS 长度2B][PPS] …
         * 用途：Android MediaCodec 的 AVC 解码器要 **Annex-B** 的 csd-0（start code + SPS + start code + PPS），
         * 直接把 avcC 整段塞进去它不报错、但一帧都不出（实测 decode 有、present 恒 0）。
         */
        static void extractAvcC(byte[] avcC, ByteArrayOutputStream sps, ByteArrayOutputStream pps) {
            try {
                if (avcC == null || avcC.length < 8) return;
                int p = 5;
                int nSps = avcC[p] & 0x1F; p++;
                for (int i = 0; i < nSps && p + 2 <= avcC.length; i++) {
                    int len = ((avcC[p] & 0xFF) << 8) | (avcC[p + 1] & 0xFF); p += 2;
                    if (len <= 0 || p + len > avcC.length) return;
                    if (i == 0) sps.write(avcC, p, len);
                    p += len;
                }
                if (p >= avcC.length) return;
                int nPps = avcC[p] & 0xFF; p++;
                for (int i = 0; i < nPps && p + 2 <= avcC.length; i++) {
                    int len = ((avcC[p] & 0xFF) << 8) | (avcC[p + 1] & 0xFF); p += 2;
                    if (len <= 0 || p + len > avcC.length) return;
                    if (i == 0) pps.write(avcC, p, len);
                    p += len;
                }
            } catch (Throwable ignored) { }
        }

        // hvcC 记录里的 VPS(32)/SPS(33)/PPS(34)，数组段从 offset 22 开始
        static void extractHvcC(byte[] hvcC, ByteArrayOutputStream vps, ByteArrayOutputStream sps, ByteArrayOutputStream pps) {
            try {
                int p = 22;
                int nArrays = hvcC[p] & 0xFF; p++;
                for (int a = 0; a < nArrays && p + 3 <= hvcC.length; a++) {
                    int type = hvcC[p] & 0x3F; p++;
                    int n = ((hvcC[p] & 0xFF) << 8) | (hvcC[p + 1] & 0xFF); p += 2;
                    for (int k = 0; k < n && p + 2 <= hvcC.length; k++) {
                        int len = ((hvcC[p] & 0xFF) << 8) | (hvcC[p + 1] & 0xFF); p += 2;
                        if (len <= 0 || p + len > hvcC.length) return;
                        if (type == 32) vps.write(hvcC, p, len);
                        else if (type == 33) sps.write(hvcC, p, len);
                        else if (type == 34) pps.write(hvcC, p, len);
                        p += len;
                    }
                }
            } catch (Throwable ignored) { }
        }
    }
    // =========================================================================
    //                          音频播放（/ws-audio）
    // =========================================================================
    // 协议：连上先收一条 text（{"type":"audio","sampleRate":48000,"channels":2,"bits":16,"chunkMs":10}），
    //       之后是裸 PCM（s16le 交织，1920B = 480 帧 = 10ms）；丢块时另发 {"type":"audio-skip","ms":N}。
    //
    // 2026-11-25（**完美移植 · 弱网音频**）：照 `app/pcm-worklet.js` 的抖动缓冲重写。旧实现两个硬伤：
    //   ① **在 WS 读线程上直接 AudioTrack.write()**：缓冲一满就阻塞 → 音频 WS 停收 → 服务端 64KB 阈值
    //      开始丢块 → 恢复时陈旧块一次性补发 → 越积越迟 + 音画不同步（这正是页面上"越听越慢"的那个坑）；
    //   ② 没有任何水位/欠载处理：欠载 = 硬切零（咔哒/爆音），补发的陈旧块照播（走调）。
    // 现在：WS 线程**只入环形缓冲（永不阻塞）**，独立播放线程按水位出音：
    //   · 目标水位 120ms，欠载频繁 → 自适应抬到 260ms，连续 2 秒零欠载 → 每 0.5s 降 10ms 回 120
    //   · 超目标 100ms → 一次性跳回目标（TCP 恢复那 1~2 秒陈旧块不再"快进播放"= 走调）
    //   · 超 40ms → 每块丢 40ms；低于 40ms → 死区不抖；低 40ms 以上 → 重复最后一帧
    //   · 欠载 → 从上一采样 64 采样内线性淡出（不硬切）；所有读指针跳变都给 64 采样交叉淡化
    //   · text {"audio-skip"} → 清空重攒（500ms 内只做一次，成批到达时不会碎片化）
    //   · 到达间隔 >300ms → 说明卡过，丢掉 min(间隔,1500)ms 的陈旧块（页面 2026-11-21 同款）
    // 采样率直接按 48000 建 AudioTrack（服务端固定 48k），不用像页面那样重采样。
    static final class AudioPlayer {
        private WsClient ws;
        private volatile AudioTrack track;
        private int sampleRate = 48000;
        private int channels = 2;
        private volatile boolean running;

        // ---- 环形缓冲：16bit 交织，单位是"采样"（L/R 各算一个），3 秒容量 ----
        private static final long MS = 48L * 2;                // 1ms 的采样数（48k × 2ch）
        private final Object lock = new Object();
        private final short[] ring = new short[(int) (MS * 1000 * 3)];
        private int rd = 0, wr = 0, avail = 0;
        private boolean playing = false;
        private long target = MS * 120;                        // 120ms
        private final long targetBase = MS * 120;
        private final long targetMax = MS * 260;
        private long urSeen = 0, ur = 0, sk = 0, dp = 0, hd = 0;
        private long frames = 0, cb = 0, calmWin = 0;
        private int lastL = 0, lastR = 0;
        private int xfade = 0;
        private static final int RAMP = 64;                    // 64 采样 ≈ 1.33ms
        private long lastMsgAt = 0, skipMsLeft = 0, lastResetAt = 0;
        private long staleSkips = 0, skipMsgs = 0;

        void start(String url) {
            running = true;
            ws = new WsClient(url, new WsClient.Listener() {
                @Override public void onOpen() { Log.i(TAG, "audio ws open"); }
                @Override public void onText(String t) {
                    try {
                        if (t == null) return;
                        if (t.indexOf("audio-skip") >= 0) { onSkipMsg(); return; }
                        parseDecl(t);
                    } catch (Throwable ignored) { }
                }
                @Override public void onBinary(byte[] p) { push(p); }        // 只入缓冲，绝不阻塞
                @Override public void onClose(String why) { Log.i(TAG, "audio ws close: " + why); }
            });
            ws.start();
            Thread th = new Thread(new Runnable() {
                @Override public void run() { playerLoop(); }
            }, "audio-out");
            th.setDaemon(true);
            th.start();
        }

        private void parseDecl(String t) {
            try {
                if (t.indexOf("audio") < 0) return;
                int sr = NativePlayerActivity.jInt(t, "sampleRate");
                int ch = NativePlayerActivity.jInt(t, "channels");
                if (sr > 8000) sampleRate = sr;
                if (ch == 1 || ch == 2) channels = ch;
                ensureTrack();
            } catch (Throwable ignored) { }
        }

        private synchronized void ensureTrack() {
            if (track != null || !running) return;
            try {
                int chMask = (channels == 1) ? AudioFormat.CHANNEL_OUT_MONO : AudioFormat.CHANNEL_OUT_STEREO;
                AudioFormat fmt = new AudioFormat.Builder()
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setSampleRate(sampleRate)
                        .setChannelMask(chMask)
                        .build();
                int min = AudioTrack.getMinBufferSize(sampleRate, chMask, AudioFormat.ENCODING_PCM_16BIT);
                // AudioTrack 这一层只是"交给混音器的手里那一小段"，真正的抖动缓冲在 ring（120ms）。
                // 4 块 10ms 足够；再大只是白白增加端到端延迟。
                int buf = Math.max(min, sampleRate / 100 * channels * 2 * 4);
                track = new AudioTrack.Builder()
                        .setAudioAttributes(new AudioAttributes.Builder()
                                .setUsage(AudioAttributes.USAGE_MEDIA)
                                .setContentType(AudioAttributes.CONTENT_TYPE_MOVIE)
                                .build())
                        .setAudioFormat(fmt)
                        .setTransferMode(AudioTrack.MODE_STREAM)
                        .setBufferSizeInBytes(buf)
                        .setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY)
                        .build();
                track.play();
                Log.i(TAG, "audio track " + sampleRate + "Hz ch=" + channels + " buf=" + buf
                        + " ring=" + (ring.length / (MS)) + "ms 水位=" + (target / MS) + "ms");
            } catch (Throwable e) {
                Log.w(TAG, "audio track failed: " + e);
                track = null;
            }
        }

        /** 服务端丢块通知（成批到达：每 200ms 一条）→ 清空重攒，但 500ms 内只做一次。 */
        private void onSkipMsg() {
            skipMsgs++;
            long now = System.currentTimeMillis();
            if (now - lastResetAt > 500) { lastResetAt = now; resetRing("服务端丢块 audio-skip"); }
        }

        private void resetRing(String why) {
            synchronized (lock) {
                avail = 0; rd = 0; wr = 0; playing = false; lastL = 0; lastR = 0; xfade = 0;
            }
            Log.i(TAG, "音频缓冲清空重攒（" + why + "）");
        }

        private void advRd(int n) {
            if (n <= 0) return;
            rd = (rd + n) % ring.length;
            avail -= n;
            if (avail < 0) avail = 0;
        }

        /** WS 线程：裸 PCM → 环形缓冲。永不阻塞（这是"弱网不越积越迟"的关键）。 */
        private void push(byte[] pcm) {
            if (pcm == null || pcm.length < 4) return;
            if (muted) return;                        // 静音：连缓冲都不入，恢复时是"干净的开头"
            long now = System.currentTimeMillis();
            // ① 卡过一段（>300ms）：浏览器/内核会把陈旧块一次性补发，直接播 = 走调/回声。
            //    按"累计丢弃时长"计数（上限 1.5s），10ms 一块地扣（页面 2026-11-21 实测口径）。
            if (lastMsgAt > 0 && now - lastMsgAt > 300) {
                long gap = Math.min(now - lastMsgAt, 1500);
                skipMsLeft = gap;
                staleSkips++;
                resetRing("到达间隔 " + gap + "ms，丢弃陈旧块");
            }
            lastMsgAt = now;
            if (skipMsLeft > 0) { skipMsLeft = Math.max(0, skipMsLeft - 10); return; }

            int n = (pcm.length / 2) & ~1;            // 16bit 且**偶数个采样**（奇数会让左右声道永久错位）
            if (n <= 0) return;
            synchronized (lock) {
                int cap = ring.length;
                // ② 写不下：丢最旧（帧对齐）+ 交叉淡化
                if (avail + n > cap) {
                    advRd(((avail + n - cap) + 1) & ~1);
                    sk++; xfade = RAMP;
                }
                // ③ 硬上限 400ms：再多就是"已经晚了"，丢到 400ms
                if (avail > MS * 400) { advRd((int) (((avail - MS * 400) + 1) & ~1)); hd++; xfade = RAMP; }
                // ④ 写入（转成 short）
                int s = 0;
                while (s < n) {
                    int chunk = Math.min(n - s, cap - wr);
                    for (int i = 0; i < chunk; i++) {
                        int bi = (s + i) * 2;
                        ring[wr + i] = (short) ((pcm[bi] & 0xFF) | (pcm[bi + 1] << 8));
                    }
                    wr = (wr + chunk) % cap;
                    s += chunk;
                }
                avail += n;
                // ⑤ 攒够目标水位才开播（淡入）
                if (avail >= target && !playing) { playing = true; xfade = RAMP; lastL = 0; lastR = 0; }
            }
        }

        /** 播放线程：每 10ms 生成一块交给 AudioTrack（write 阻塞 = 天然按实时节奏走）。 */
        private void playerLoop() {
            final int framesPerBlock = 480;           // 10ms @48k
            short[] out = new short[framesPerBlock * 2];
            byte[] outB = new byte[framesPerBlock * 4];
            while (running) {
                if (muted) { try { Thread.sleep(20); } catch (Throwable ignored) { } continue; }
                AudioTrack t = track;
                if (t == null) { ensureTrack(); t = track; if (t == null) { try { Thread.sleep(30); } catch (Throwable ignored) { } continue; } }
                synchronized (lock) { fillLocked(out, framesPerBlock); }
                for (int i = 0; i < framesPerBlock * 2; i++) {
                    int v = out[i];
                    outB[i * 2] = (byte) (v & 0xFF);
                    outB[i * 2 + 1] = (byte) ((v >> 8) & 0xFF);
                }
                try { t.write(outB, 0, outB.length); } catch (Throwable ignored) { }
            }
        }

        /** 生成一块 10ms PCM（调用方持 lock）。所有数字都来自 `pcm-worklet.js`。 */
        private void fillLocked(short[] out, int framesPerBlock) {
            int need = framesPerBlock * 2;
            int cap = ring.length;
            if (!playing || avail < need) {
                // 欠载：从上一块最后一个采样 64 采样内线性淡到 0（不再硬切零 → 不咔哒）
                for (int i = 0; i < framesPerBlock; i++) {
                    float g = (i < RAMP) ? (1f - i / (float) RAMP) : 0f;
                    out[i * 2] = (short) (lastL * g);
                    out[i * 2 + 1] = (short) (lastR * g);
                }
                lastL = 0; lastR = 0;
                xfade = RAMP;                       // 恢复时淡入
                if (playing) ur++;
                tickLocked();
                return;
            }
            boolean dup = false;
            long over = avail - target;
            if (over > MS * 100) {
                // 超目标 100ms：一次性跳回目标水位（只留一个交叉淡化断口）
                int ex = (int) (((avail - target) + 1) & ~1);
                if (ex > 0) { advRd(ex); hd++; xfade = RAMP; }
            } else if (over > MS * 40) {
                int d2 = (int) (Math.min(over, MS * 40) & ~1);
                advRd(d2); sk++; xfade = RAMP;
            } else if (over > 0) {
                // 目标附近：40ms 死区（抖动全吃掉，不每拍微调）
            } else if (over < -MS * 40) {
                dup = true; dp++;
            }
            int pl0 = lastL, pr0 = lastR;
            int pl = pl0, pr = pr0;
            for (int i = 0; i < framesPerBlock; i++) {
                int sl = ring[rd], sr = ring[(rd + 1) % cap];
                rd = (rd + 2) % cap;
                if (i < xfade) {
                    float g = i / (float) xfade;
                    out[i * 2] = (short) (pl0 * (1 - g) + sl * g);
                    out[i * 2 + 1] = (short) (pr0 * (1 - g) + sr * g);
                } else {
                    out[i * 2] = (short) sl;
                    out[i * 2 + 1] = (short) sr;
                }
                pl = sl; pr = sr;
            }
            lastL = pl; lastR = pr; xfade = 0;
            avail -= need;
            if (dup) { out[(framesPerBlock - 1) * 2] = (short) pl; out[(framesPerBlock - 1) * 2 + 1] = (short) pr; }
            tickLocked();
        }

        /** 水位自适应（每 ~0.5s 一次）+ 每秒一条统计（坏在哪个环节一眼能看出来）。 */
        private void tickLocked() {
            frames++;
            if (++cb >= 50) {                       // 50 块 × 10ms = 0.5s
                cb = 0;
                long urNow = ur - urSeen;
                urSeen = ur;
                if (urNow >= 2) {                   // 欠载频繁 → 抬水位（最高 260ms）
                    calmWin = 0;
                    if (target < targetMax) {
                        target = Math.min(targetMax, target + MS * 20);
                        Log.i(TAG, "音频水位抬高 → " + (target / MS) + "ms（0.5s 内欠载 " + urNow + " 次）");
                    }
                } else if (urNow == 0) {            // 连续 2 秒零欠载 → 慢慢降回 120ms
                    calmWin++;
                    if (calmWin >= 4 && target > targetBase) target = Math.max(targetBase, target - MS * 10);
                } else {
                    calmWin = 0;
                }
            }
            if ((frames % 300) == 0) {              // 每 3 秒一条
                Log.i(TAG, "audio avail=" + (avail / MS) + "ms target=" + (target / MS) + "ms ur=" + ur
                        + " sk=" + sk + " dp=" + dp + " hd=" + hd
                        + " skipMsg=" + skipMsgs + " stale=" + staleSkips);
            }
        }

        /** 统计行（给 stat 用）：一眼看出音频是不是在欠载/被丢块。 */
        private String stat() {
            synchronized (lock) {
                return "audio=" + (avail / MS) + "/" + (target / MS) + "ms ur=" + ur + " sk=" + sk
                        + " dp=" + dp + " hd=" + hd + " skip=" + skipMsgs + " stale=" + staleSkips;
            }
        }

        // 自检口（--es action audio-skip-test / audio-stale-test）：验证"清空重攒"与"陈旧块丢弃"两条路，
        // 这两条平时只有弱网才会走到，没有它就只能等真卡。
        void testSkip() { onSkipMsg(); Log.i(TAG, "testSkip → " + stat()); }
        void testStale() { lastMsgAt = System.currentTimeMillis() - 800; Log.i(TAG, "testStale：把上次到达时间往前拨 800ms"); }

        /** 2026-11-18：声音开关（网页版 #snd 的对应实现）。 */
        private volatile boolean muted = false;
        void setMuted(boolean m) {
            muted = m;
            try { if (track != null) track.setVolume(m ? 0f : 1f); } catch (Throwable ignored) { }
            if (m) resetRing("静音");               // 不攒旧数据，放开时是干净的开头
        }
        boolean isMuted() { return muted; }

        void stop() {
            running = false;
            try { if (ws != null) ws.stop(); } catch (Throwable ignored) { }
            ws = null;
            AudioTrack t = track;
            track = null;
            if (t != null) {
                try { t.pause(); } catch (Throwable ignored) { }
                try { t.flush(); } catch (Throwable ignored) { }
                try { t.release(); } catch (Throwable ignored) { }
            }
            resetRing("停止");
        }
    }
}