package com.lightscreen.spike;

import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaCodecList;
import android.media.MediaFormat;
import android.os.Build;
import android.view.Surface;

import java.nio.ByteBuffer;

/**
 * 原生解码原型（④ A2 的最小内核）：MediaCodec HEVC → SurfaceView 零拷贝。
 *
 * 为什么单独一个文件、不强耦合到主 Activity：
 *   · 主 App 是 WebView 壳（MainActivity 97KB），把解码塞进去风险大、也不好灰度；
 *   · 这个类**只依赖 android.media / android.view**，可以先用 javac 对着 android.jar 编译验证，
 *     等有设备时再用一个开关 Activity 接上去（见 android/native-spike/README.md）。
 *
 * 两个能力：
 *   ① {@link #probeHevc()} 打印这台设备 **MediaCodec** 的真实 HEVC 上限（宽高/帧率/是否硬解）。
 *      —— 这一条就能回答"平板到底能不能 2560x1600"（WebCodecs 报 1920 是它自己的保守判断）。
 *   ② {@link Decoder} 最小解码循环：hvcC 作为 csd-0，喂 AVCC（4 字节长度前缀）样本，直接出到 Surface。
 *
 * 传输层（WebSocket/裸 TCP）刻意不在这个文件里：见 {@link FrameSource}，
 * 这样解码核心可以先编译、后接线，不会因为网络部分没写完而没法验证解码路径。
 */
public final class NativeDecodeSpike {

    public static final String TAG = "NativeDecodeSpike";
    public static final String MIME_HEVC = "video/hevc";

    private NativeDecodeSpike() { }

    // ======================= ① 硬件能力探针 =======================

    /**
     * 遍历系统解码器，返回所有 HEVC **解码器**的能力描述（多行字符串）。
     * 关键信息：isHardwareAccelerated / 支持尺寸范围 / 支持帧率范围 / 2560x1600 是否直接支持。
     * 找不到解码器时返回 "no-hevc-decoder"。
     */
    public static String probeHevc() {
        StringBuilder sb = new StringBuilder();
        try {
            MediaCodecList list = new MediaCodecList(MediaCodecList.REGULAR_CODECS);
            MediaCodecInfo[] infos = list.getCodecInfos();
            for (int i = 0; i < infos.length; i++) {
                MediaCodecInfo ci = infos[i];
                if (ci == null || ci.isEncoder()) continue;
                String[] types = ci.getSupportedTypes();
                boolean hevc = false;
                if (types != null) {
                    for (int t = 0; t < types.length; t++) {
                        if (types[t] != null && types[t].equalsIgnoreCase(MIME_HEVC)) { hevc = true; break; }
                    }
                }
                if (!hevc) continue;
                sb.append(ci.getName());
                try {
                    if (Build.VERSION.SDK_INT >= 29) sb.append(" hw=").append(ci.isHardwareAccelerated() ? 1 : 0);
                } catch (Throwable ignored) { }
                try {
                    MediaCodecInfo.CodecCapabilities caps = ci.getCapabilitiesForType(MIME_HEVC);
                    MediaCodecInfo.VideoCapabilities vc = caps.getVideoCapabilities();
                    if (vc != null) {
                        sb.append(" size=").append(vc.getSupportedWidths())
                          .append("x").append(vc.getSupportedHeights())
                          .append(" fps=").append(vc.getSupportedFrameRates());
                        sb.append(" 2560x1600=").append(vc.isSizeSupported(2560, 1600) ? 1 : 0);
                        try {
                            sb.append(" 2560x1600@90=").append(vc.areSizeAndRateSupported(2560, 1600, 90) ? 1 : 0);
                            sb.append(" 2560x1600@60=").append(vc.areSizeAndRateSupported(2560, 1600, 60) ? 1 : 0);
                        } catch (Throwable ignored) { }
                    }
                } catch (Throwable e) {
                    sb.append(" capsErr=").append(String.valueOf(e.getMessage()));
                }
                sb.append("\n");
            }
        } catch (Throwable e) {
            return "err:" + String.valueOf(e.getMessage());
        }
        return sb.length() == 0 ? "no-hevc-decoder" : sb.toString().trim();
    }

    // ======================= ② 解码内核 =======================

    /** 传输层适配接口：谁拿到 fMP4 谁实现它（WebSocket / 裸 TCP / 后续 RTC 都行）。 */
    public interface FrameSource {
        void start(Sink sink);
        void stop();
        interface Sink {
            /** 收到 init（对应服务端 /ws-h264 的 h264-init 消息）。 */
            void onInit(String codec, byte[] description, int width, int height);
            /** 收到一帧（data 已是 4 字节长度前缀的 AVCC）。ptsUs 用服务端时间轴即可。 */
            void onFrame(byte[] data, long ptsUs, boolean key);
        }
    }

    /**
     * HEVC 解码器：把 AVCC 样本解码到 Surface（零拷贝上屏）。
     *
     * 用法：
     *   Decoder d = new Decoder(surfaceView);
     *   source.start(d);          // 收到 init 时内部 configure，收到帧时 decode
     *   ... 页面退后台时 d.release()
     */
    public static final class Decoder implements FrameSource.Sink {
        private final Surface surface;
        private MediaCodec codec;
        private int width, height;
        private final MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
        private volatile boolean released = false;
        /** 关键帧守卫：configure/flush 之后第一帧必须是关键帧（WebCodecs 上踩过同样的坑）。 */
        private volatile boolean needKey = true;
        private long frames = 0, drops = 0;
        // 2026-11-17（壳层验证）：**真正上屏**的帧数。MediaCodec 的 OnFrameRenderedListener 是
        // 和网页端 requestVideoFrameCallback 同一语义 —— 只有它才能回答'到底有没有突破 80fps'。
        private volatile long rendered = 0;
        private volatile long renderedT0 = 0;

        public Decoder(Surface surface) {
            this.surface = surface;
        }

        @Override
        public synchronized void onInit(String codecName, byte[] description, int w, int h) {
            if (released) return;
            releaseCodec();
            width = w; height = h;
            try {
                MediaFormat fmt = MediaFormat.createVideoFormat(MIME_HEVC, Math.max(16, w), Math.max(16, h));
                // 2026-11-17（真机踩到：rendered 一直 0、drops 暴涨）：
                // Android MediaCodec 的 HEVC 解码器要的是 **Annex-B（起始码 00000001）**，
                // 而不是 hvcC 记录 / AVCC 长度前缀。所以：
                //   · csd-0 = 起始码 + VPS + 起始码 + SPS
                //   · csd-1 = 起始码 + PPS
                // 之前把整个 hvcC 记录塞进 csd-0、帧再喂 AVCC → MTK 解码器不出任何输出。
                byte[] csd0 = null, csd1 = null;
                if (description != null && description.length > 22) {
                    // 解析 hvcC 里的数组段（offset 22 起），按类型收集 VPS/SPS/PPS
                    java.io.ByteArrayOutputStream vps = new java.io.ByteArrayOutputStream();
                    java.io.ByteArrayOutputStream sps = new java.io.ByteArrayOutputStream();
                    java.io.ByteArrayOutputStream pps = new java.io.ByteArrayOutputStream();
                    extractParamSets(description, vps, sps, pps);
                    java.io.ByteArrayOutputStream a = new java.io.ByteArrayOutputStream();
                    appendAnnexB(a, vps.toByteArray());
                    appendAnnexB(a, sps.toByteArray());
                    java.io.ByteArrayOutputStream c = new java.io.ByteArrayOutputStream();
                    appendAnnexB(c, pps.toByteArray());
                    if (a.size() > 0) csd0 = a.toByteArray();
                    if (c.size() > 0) csd1 = c.toByteArray();
                    try { android.util.Log.i(TAG, "csd: vps=" + vps.size() + " sps=" + sps.size() + " pps=" + pps.size()
                            + " csd0=" + (csd0 == null ? 0 : csd0.length) + " csd1=" + (csd1 == null ? 0 : csd1.length)); } catch (Throwable ignored) { }
                }
                if (csd0 != null) fmt.setByteBuffer("csd-0", ByteBuffer.wrap(csd0));
                if (csd1 != null) fmt.setByteBuffer("csd-1", ByteBuffer.wrap(csd1));
                codec = MediaCodec.createDecoderByType(MIME_HEVC);
                codec.configure(fmt, surface, null, 0);
                codec.start();
                needKey = true;
                // 2026-11-17（壳层验证）：注册"真正上屏"回调。这是唯一能回答
                // "壳层硬解能不能突破 WebView 那条 ~80fps 上限" 的指标（与网页端 rVFC 同义）。
                try {
                    codec.setOnFrameRenderedListener(new MediaCodec.OnFrameRenderedListener() {
                        @Override public void onFrameRendered(MediaCodec c, long ptsUs, long nanoTime) {
                            rendered++;
                            // 注意：回调里的 nanoTime 与 System.nanoTime() **不同源**（用它算 fps 会得到 0.0），
                            // 所以这里统一用 System.nanoTime() 做基准。
                            if (renderedT0 == 0) renderedT0 = System.nanoTime();
                        }
                    }, new android.os.Handler(android.os.Looper.getMainLooper()));
                } catch (Throwable ignored) { }
            } catch (Throwable e) {
                codec = null;
                throw new RuntimeException("configure failed: " + e.getMessage(), e);
            }
        }

        @Override
        public void onFrame(byte[] data, long ptsUs, boolean key) {
            MediaCodec c = codec;
            if (c == null || released || data == null || data.length == 0) { drops++; return; }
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
                // AVCC（4 字节长度前缀）→ Annex-B（起始码）。MediaCodec 的 HEVC 解码器认后者。
                byte[] ab = avccToAnnexB(data);
                if (ab.length > 0) in.put(ab);
                c.queueInputBuffer(idx, 0, ab.length, ptsUs,
                        key ? MediaCodec.BUFFER_FLAG_KEY_FRAME : 0);
                frames++;
                drain(c);
            } catch (Throwable ignored) {
                drops++;
            }
        }

        private void drain(MediaCodec c) {
            try {
                for (;;) {
                    int out = c.dequeueOutputBuffer(info, 0);
                    if (out >= 0) {
                        c.releaseOutputBuffer(out, true);      // true = 直接渲染到 Surface
                        continue;
                    }
                    if (out == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) continue;
                    if (out == MediaCodec.INFO_TRY_AGAIN_LATER) return;
                    return;
                }
            } catch (Throwable ignored) { }
        }

        // ======================= 格式转换工具 =======================

        /** AVCC（连续 [长度 u32][NAL]）→ Annex-B（[00000001][NAL]）。已经是 Annex-B 就原样返回。 */
        static byte[] avccToAnnexB(byte[] d) {
            if (d == null || d.length < 5) return d == null ? new byte[0] : d;
            java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream(d.length + 16);
            int i = 0;
            while (i + 4 <= d.length) {
                int len = ((d[i] & 0xFF) << 24) | ((d[i + 1] & 0xFF) << 16) | ((d[i + 2] & 0xFF) << 8) | (d[i + 3] & 0xFF);
                i += 4;
                if (len <= 0 || len > d.length || i + len > d.length) { out.reset(); break; }
                out.write(0); out.write(0); out.write(0); out.write(1);
                out.write(d, i, len);
                i += len;
            }
            // 解析失败/不是 AVCC（长度字段对不上）→ 认为已经是 Annex-B，原样交给解码器
            return out.size() == 0 ? d : out.toByteArray();
        }

        static void appendAnnexB(java.io.ByteArrayOutputStream out, byte[] nal) {
            if (nal == null || nal.length == 0) return;
            out.write(0); out.write(0); out.write(0); out.write(1);
            out.write(nal, 0, nal.length);
        }

        /** 从 hvcC 记录取 VPS/SPS/PPS（数组段从 offset 22 开始，每项 [类型 u8][数量 u16][长度 u16][NAL]）。 */
        static void extractParamSets(byte[] hvcC, java.io.ByteArrayOutputStream vps,
                                     java.io.ByteArrayOutputStream sps, java.io.ByteArrayOutputStream pps) {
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

        /** 统计（给页面/日志用）：解码帧数、丢弃数、**真实上屏帧率**、当前尺寸。 */
        public String stats() {
            long r = rendered; long t0 = renderedT0;
            String rf = "-";
            if (r > 1 && t0 > 0) {
                double sec = (System.nanoTime() - t0) / 1e9;
                if (sec > 0.2) rf = String.format("%.1f", r / sec);
            }
            return "frames=" + frames + " drops=" + drops + " rendered=" + r + " renderedFps=" + rf
                    + " size=" + width + "x" + height;
        }

        public synchronized void release() {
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
    }
}
