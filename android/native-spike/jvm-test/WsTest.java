package com.lightscreen.spike;

/**
 * 纯 JVM 上的协议自测：不需要 Android 设备，直接连服务端的 /ws-h264，
 * 验证「握手 + init JSON + 二进制帧格式 + 关键帧标记」是否和 Java 实现对齐。
 *
 * 用法（电脑上）：
 *   javac -d out FrameSource.java WsFrameSource.java jvm-test/WsTest.java   （不要带 android.jar）
 *   java -cp out com.lightscreen.spike.WsTest "ws://127.0.0.1:8671/ws-h264?k=<密钥>&s=probe"
 *
 * 2026-11-17：把 WsFrameSource 从 android.util.Base64 解耦就是为了能跑这个测试。
 */
public final class WsTest {

    public static void main(String[] args) throws Exception {
        if (args.length < 1) {
            System.out.println("usage: WsTest ws://host:port/ws-h264?k=KEY");
            return;
        }
        final String url = args[0];
        final int[] frames = {0};
        final long[] bytes = {0};
        final long t0 = System.currentTimeMillis();
        final StringBuilder init = new StringBuilder("(none)");

        WsFrameSource src = new WsFrameSource(url);
        src.start(new FrameSource.Sink() {
            @Override
            public void onInit(String codec, byte[] description, int width, int height) {
                init.setLength(0);
                init.append("codec=").append(codec).append(" ").append(width).append("x").append(height)
                    .append(" desc=").append(description == null ? 0 : description.length).append("B");
                System.out.println("[init] " + init);
            }

            @Override
            public void onFrame(byte[] data, long ptsUs, boolean key) {
                frames[0]++;
                bytes[0] += (data == null ? 0 : data.length);
                if (frames[0] <= 5 || frames[0] % 100 == 0) {
                    System.out.println("[frame#" + frames[0] + "] ts=" + ptsUs + " key=" + (key ? 1 : 0)
                        + " bytes=" + (data == null ? 0 : data.length));
                }
            }
        });

        long waitMs = 8000;
        if (args.length >= 2) {
            try { waitMs = Long.parseLong(args[1]); } catch (Throwable ignored) { }
        }
        Thread.sleep(waitMs);
        src.stop();

        long dt = Math.max(1, System.currentTimeMillis() - t0);
        double mbps = bytes[0] * 8.0 / dt / 1000.0;
        double fps = frames[0] * 1000.0 / dt;
        System.out.println();
        System.out.println("=== RESULT ===");
        System.out.println("init: " + init);
        System.out.println("frames=" + frames[0] + "  fps=" + String.format("%.1f", fps)
            + "  mbps=" + String.format("%.2f", mbps) + "  wall=" + dt + "ms");
        System.out.println(frames[0] > 0 ? "PASS（收到视频帧）" : "FAIL（没收到帧）");
    }
}
