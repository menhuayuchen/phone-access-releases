package com.lightscreen.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.os.Build;
import android.os.IBinder;

/**
 * 轻屏常驻服务（前台服务，2026-11-12）
 *
 * 为什么需要它：Android 在 App 切到后台一段时间后会冻结/回收进程，
 * 远控场景下这等于"切出去看条消息回来就要重连、画面黑一下"。
 * 用一个前台服务把进程保活，切出去再回来是**接着看**，不是重连。
 *
 * 这是原生壳相对浏览器的一个硬优势 —— 浏览器标签页切后台必被节流/冻结，没有对应手段。
 *
 * 注意（targetSdk 34 的规则）：
 *   - 必须在清单里声明 foregroundServiceType，并申请对应权限；
 *   - 通知在 API 33+ 需要 POST_NOTIFICATIONS 运行时授权，没授权时通知不显示，
 *     但服务本身仍然能跑（我们只用它保活，不依赖通知可见）。
 */
public class KeepAliveService extends Service {

    public static final String CHANNEL_ID = "lightscreen_keepalive";
    private static final int NOTIFY_ID = 1001;

    @Override
    public void onCreate() {
        super.onCreate();
        createChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        try {
            startForeground(NOTIFY_ID, buildNotification());
        } catch (Throwable t) {
            // 某些 ROM（少见）会拒绝；拒绝也不影响 Activity 自己跑
        }
        // START_STICKY：被系统回收后尝试重建（保活语义）
        return START_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    /**
     * 2026-11-14（P4 压测问题）：用户从最近任务划掉 App = 明确的"关闭"。
     *
     * 原来只有 START_STICKY：进程被划掉后服务会被系统重建，进程活着，
     * 页面（WebView）里的 WebRTC 还在收流、每 30 秒还在上报，用户以为关了其实还在传。
     * 生产实测：用户强杀 App 后服务端仍收到一次完整重连（answer 成功），
     * 侧车 rtp 涨到 123 万、ffmpeg 到 19:22:51 才停。
     *
     * 这里主动停掉服务（Manifest 里同时加了 stopWithTask="true" 做双保险）。
     */
    @Override
    public void onTaskRemoved(Intent rootIntent) {
        try { stopForeground(true); } catch (Throwable ignored) { }
        try { stopSelf(); } catch (Throwable ignored) { }
        super.onTaskRemoved(rootIntent);
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT < 26) return;
        try {
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm == null) return;
            NotificationChannel ch = new NotificationChannel(
                    CHANNEL_ID, "轻屏常驻", NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("保持远程画面连接不被系统冻结");
            ch.setShowBadge(false);
            ch.enableVibration(false);
            ch.setSound(null, null);
            nm.createNotificationChannel(ch);
        } catch (Throwable ignored) { }
    }

    private Notification buildNotification() {
        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_NEW_TASK);
        PendingIntent pi = null;
        try {
            int flags = (Build.VERSION.SDK_INT >= 23) ? PendingIntent.FLAG_IMMUTABLE : 0;
            pi = PendingIntent.getActivity(this, 0, open, flags);
        } catch (Throwable ignored) { }

        Notification.Builder b;
        if (Build.VERSION.SDK_INT >= 26) {
            b = new Notification.Builder(this, CHANNEL_ID);
        } else {
            b = new Notification.Builder(this);
            try { b.setPriority(Notification.PRIORITY_LOW); } catch (Throwable ignored) { }
        }
        // 用系统自带的图标（我们还没有自己的 drawable，技术验证阶段够用）
        b.setSmallIcon(android.R.drawable.ic_dialog_info)
                .setContentTitle("轻屏正在保持连接")
                .setContentText("切到其它应用不会断流")
                .setOngoing(true);
        if (pi != null) b.setContentIntent(pi);
        return b.build();
    }
}
