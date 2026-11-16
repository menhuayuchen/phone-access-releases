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
                if (description != null && description.length > 0) {
                    fmt.setByteBuffer("csd-0", ByteBuffer.wrap(description));   // hvcC 原样作为 csd-0
                }
                codec = MediaCodec.createDecoderByType(MIME_HEVC);
                codec.configure(fmt, surface, null, 0);
                codec.start();
                needKey = true;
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
                int idx = c.dequeueInputBuffer(10000);
                if (idx < 0) { drops++; return; }
                ByteBuffer in = c.getInputBuffer(idx);
                if (in == null) { drops++; return; }
                in.clear();
                in.put(data);
                c.queueInputBuffer(idx, 0, data.length, ptsUs,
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

        /** 统计（给页面/日志用）：解码帧数、丢弃数、当前尺寸。 */
        public String stats() {
            return "frames=" + frames + " drops=" + drops + " size=" + width + "x" + height;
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
