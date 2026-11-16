package com.lightscreen.spike;

/**
 * 帧源接口：谁拿到 fMP4 谁实现它（WebSocket / 裸 TCP / 后续 RTC 都行）。
 *
 * 刻意**不 import 任何 android.***：这样 {@link WsFrameSource} 与它的测试可以在纯 JVM 上编译运行，
 * 不用等真机就能验证"握手 + 帧解析"是否正确（设备到手前先把协议层确认掉）。
 */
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
