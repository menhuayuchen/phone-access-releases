package com.lightscreen.spike;

import android.app.Activity;
import android.graphics.Color;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

/**
 * 原生解码验证 App：一个界面搞定两件事
 *   ① 启动即打印 **MediaCodec 的真实 HEVC 上限**（回答"这块屏到底能不能 2560x1600"）；
 *   ② 输入 /ws-h264 地址后，用 MediaCodec 把 HEVC 直接解码到 SurfaceView（验证零拷贝上屏）。
 *
 * 这是**验证用独立 App**，不并入发布版轻屏 APK。
 */
public final class SpikeActivity extends Activity {

    private final Handler ui = new Handler(Looper.getMainLooper());
    private TextView log;
    private SurfaceView surface;
    private EditText urlBox;
    private WsFrameSource src;
    private NativeDecodeSpike.Decoder dec;
    private long frames = 0, firstAt = 0;
    private String defaultUrl = "";
    // 2026-11-17（自动化验证）：adb 全自动驱动 —— --es url 传地址、--ez autostart true 立即开播。
    private boolean autoStart = false;
    private boolean started = false;

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        FrameLayout root = new FrameLayout(this);

        surface = new SurfaceView(this);
        root.addView(surface, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        LinearLayout panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setBackgroundColor(0xCC000000);
        int pad = dp(8);
        panel.setPadding(pad, pad, pad, pad);

        TextView title = new TextView(this);
        title.setText("轻屏 · 原生解码验证（MediaCodec → Surface）");
        title.setTextColor(Color.WHITE);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        panel.addView(title);

        urlBox = new EditText(this);
        urlBox.setHint("ws://主机:端口/ws-h264?k=密钥&s=spike");
        urlBox.setTextColor(Color.WHITE);
        urlBox.setHintTextColor(0xFF888888);
        urlBox.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        urlBox.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        try { defaultUrl = getIntent().getStringExtra("url"); } catch (Throwable ignored) { }
        try { autoStart = getIntent().getBooleanExtra("autostart", false); } catch (Throwable ignored) { }
        if (defaultUrl != null && !defaultUrl.isEmpty()) urlBox.setText(defaultUrl);
        panel.addView(urlBox);

        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);

        Button probe = new Button(this);
        probe.setText("探针");
        probe.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { runProbe(); }
        });
        row.addView(probe);

        Button play = new Button(this);
        play.setText("开始");
        play.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { startStream(); }
        });
        row.addView(play);

        Button stop = new Button(this);
        stop.setText("停止");
        stop.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { stopStream(); }
        });
        row.addView(stop);

        panel.addView(row);

        log = new TextView(this);
        log.setTextColor(0xFFB8E0FF);
        log.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        log.setText("点「探针」看本机 MediaCodec 的 HEVC 上限；填地址后点「开始」验证上屏。\n");
        ScrollView sc = new ScrollView(this);
        sc.addView(log);
        LinearLayout.LayoutParams slp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f);
        panel.addView(sc, slp);

        FrameLayout.LayoutParams plp = new FrameLayout.LayoutParams(dp(430), dp(300));
        plp.gravity = Gravity.TOP | Gravity.START;
        plp.leftMargin = dp(10);
        plp.topMargin = dp(10);
        root.addView(panel, plp);

        setContentView(root);

        // 进界面就把探针跑掉（这是最关键的一条信息）
        ui.postDelayed(new Runnable() { @Override public void run() { runProbe(); } }, 600);

        surface.getHolder().addCallback(new SurfaceHolder.Callback() {
            @Override public void surfaceCreated(SurfaceHolder h) {
                // 2026-11-17（自动化验证）：adb 启动时带 --ez autostart true，Surface 一就绪就开播，
                // 这样压测/量帧率全都能用命令行驱动，不用手点。
                if (autoStart && !started && defaultUrl != null && !defaultUrl.isEmpty()) {
                    started = true;
                    ui.postDelayed(new Runnable() { @Override public void run() { startStream(); } }, 300);
                }
            }
            @Override public void surfaceChanged(SurfaceHolder h, int f, int w, int hh) { }
            @Override public void surfaceDestroyed(SurfaceHolder h) { stopStream(); }
        });
    }

    private void runProbe() {
        new Thread(new Runnable() {
            @Override public void run() {
                final String r = NativeDecodeSpike.probeHevc();
                say("[MediaCodec HEVC 能力]\n" + r + "\n");
                ui.post(new Runnable() {
                    @Override public void run() {
                        try { Toast.makeText(SpikeActivity.this, r.length() > 120 ? r.substring(0, 120) + "…" : r, Toast.LENGTH_LONG).show(); } catch (Throwable ignored) { }
                    }
                });
            }
        }, "probe").start();
    }

    private void startStream() {
        stopStream();
        String u = String.valueOf(urlBox.getText()).trim();
        if (u.isEmpty()) { say("请先填 ws:// 地址（服务端 /ws-h264）\n"); return; }
        try {
            dec = new NativeDecodeSpike.Decoder(surface.getHolder().getSurface());
            src = new WsFrameSource(u);
            frames = 0; firstAt = 0;
            final NativeDecodeSpike.Decoder d2 = dec;
            src.start(new FrameSource.Sink() {
                @Override public void onInit(String codec, byte[] description, int w, int h) {
                    say("[init] " + codec + " " + w + "x" + h + " csd=" + (description == null ? 0 : description.length) + "B\n");
                    try { d2.onInit(codec, description, w, h); } catch (Throwable e) {
                        say("[init 失败] " + e.getMessage() + "\n");
                    }
                }
                @Override public void onFrame(byte[] data, long ptsUs, boolean key) {
                    frames++;
                    if (firstAt == 0) {
                        firstAt = System.currentTimeMillis();
                        say("[首帧] key=" + (key ? 1 : 0) + " " + data.length + "B\n");
                    }
                    try { d2.onFrame(data, ptsUs, key); } catch (Throwable ignored) { }
                }
            });
            say("[开始] " + u + "\n");
            startStats();
        } catch (Throwable e) {
            say("[启动失败] " + e.getMessage() + "\n");
        }
    }

    private void startStats() {
        ui.postDelayed(new Runnable() {
            @Override public void run() {
                if (src == null) return;
                long ms = firstAt > 0 ? Math.max(1, System.currentTimeMillis() - firstAt) : 0;
                String fps = ms > 0 ? String.format("%.1f", frames * 1000.0 / ms) : "-";
                String line = "[统计] frames=" + frames + " fps=" + fps
                        + (dec != null ? (" " + dec.stats()) : "");
                say(line + "\n");
                // 2026-11-17：同一行也打到 logcat —— 命令行就能读，不用截图。
                try { android.util.Log.i("NativeDecodeSpike", line); } catch (Throwable ignored) { }
                startStats();
            }
        }, 3000);
    }

    private void stopStream() {
        try { if (src != null) src.stop(); } catch (Throwable ignored) { }
        src = null;
        try { if (dec != null) dec.release(); } catch (Throwable ignored) { }
        dec = null;
    }

    private void say(final String s) {
        ui.post(new Runnable() {
            @Override public void run() {
                try { log.append(s); } catch (Throwable ignored) { }
            }
        });
    }

    private int dp(int v) {
        return (int) (v * getResources().getDisplayMetrics().density + 0.5f);
    }

    @Override
    protected void onDestroy() {
        stopStream();
        super.onDestroy();
    }
}
