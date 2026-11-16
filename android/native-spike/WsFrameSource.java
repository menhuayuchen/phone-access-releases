package com.lightscreen.spike;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URI;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.List;

/**
 * 最小 WebSocket 帧源：连服务端现成的 {@code /ws-h264}，把 fMP4 帧喂给解码内核。
 *
 * 为什么自己写而不引第三方库：整个 APK 是**零第三方依赖**手工构建的（见 build-apk.ps1），
 * 引 okhttp/Java-WebSocket 就要把 Gradle/maven 也搬进来。我们只需要**读**方向：
 *   · 客户端 → 服务端只有握手请求和 pong（都不需要掩码之外的复杂逻辑）；
 *   · 服务端 → 客户端：小 JSON（init）+ 二进制帧（[ts int32BE][key u8][len u32BE][data]）。
 *
 * 已对齐服务端实现（`h264SendInit` / `h264SendFrame`）：
 *   init 文本帧：{"type":"h264-init","codec":"hvc1.1.6.L153.90","kind":"hevc","description":"<hvcC base64>","width":2560,"height":1600}
 *   视频二进制帧：前 9 字节 = ts int32BE + key(1) + len uint32BE，后面是 AVCC 样本。
 *
 * 状态：**编译通过**，运行时未验证（本机当前没有 adb 设备）。
 */
public final class WsFrameSource implements FrameSource {

    private final String host;
    private final int port;
    private final String pathAndQuery;
    private volatile boolean running = false;
    private Socket sock;
    private Thread reader;
    private Sink sink;

    public WsFrameSource(String wsUrl) {
        URI u = URI.create(wsUrl);
        String scheme = u.getScheme() == null ? "ws" : u.getScheme().toLowerCase();
        this.host = u.getHost();
        int p = u.getPort();
        this.port = p > 0 ? p : (scheme.equals("wss") ? 443 : 80);
        String path = u.getRawPath();
        if (path == null || path.isEmpty()) path = "/";
        String q = u.getRawQuery();
        this.pathAndQuery = (q == null || q.isEmpty()) ? path : (path + "?" + q);
        if (this.host == null) throw new IllegalArgumentException("wsUrl 缺少 host：" + wsUrl);
        // 说明：wss 需要 TLS（SSLSocket），这里只实现 ws —— 局域网/回环都用 ws，
        // 走 tailnet 的 https 时请把页面地址的 wss 换成同一主机的 http 端口（或后续再补 TLS）。
        if (scheme.equals("wss")) throw new IllegalArgumentException("暂不支持 wss（需要 TLS），请用 ws://");
    }

    @Override
    public void start(Sink sink) {
        this.sink = sink;
        running = true;
        reader = new Thread(new Runnable() {
            @Override public void run() { readLoop(); }
        }, "WsFrameSource");
        reader.setDaemon(true);
        reader.start();
    }

    @Override
    public void stop() {
        running = false;
        try { if (sock != null) sock.close(); } catch (Throwable ignored) { }
        sock = null;
        Thread t = reader;
        reader = null;
        if (t != null) { try { t.join(800); } catch (Throwable ignored) { } }
    }

    // ---------------- 内部 ----------------

    private void readLoop() {
        try {
            Socket s = new Socket();
            s.setTcpNoDelay(true);
            s.connect(new InetSocketAddress(host, port), 6000);
            sock = s;
            OutputStream out = s.getOutputStream();
            InputStream in = s.getInputStream();
            handshake(out, in);
            while (running) {
                int b0 = in.read();
                if (b0 < 0) break;
                int b1 = in.read();
                if (b1 < 0) break;
                boolean fin = (b0 & 0x80) != 0;
                int opcode = b0 & 0x0f;
                boolean masked = (b1 & 0x80) != 0;
                long len = b1 & 0x7f;
                if (len == 126) {
                    len = ((in.read() & 0xff) << 8) | (in.read() & 0xff);
                } else if (len == 127) {
                    len = 0;
                    for (int i = 0; i < 8; i++) len = (len << 8) | (in.read() & 0xff);
                }
                if (len < 0 || len > (16L << 20)) break;      // 单帧上限 16MB，防脏数据把内存吃光
                byte[] mask = null;
                if (masked) { mask = new byte[4]; readFully(in, mask, 4); }
                byte[] payload = new byte[(int) len];
                readFully(in, payload, (int) len);
                if (masked) { for (int i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]; }
                if (!fin) { /* 服务端不拆包；真拆了也按"整段"处理，忽略后续分片标志 */ }
                if (opcode == 0x8) {                   // close
                    break;
                } else if (opcode == 0x9) {            // ping -> pong
                    sendFrame(out, 0xA, payload);
                } else if (opcode == 0x1) {            // text: init JSON
                    handleInit(new String(payload, "UTF-8"));
                } else if (opcode == 0x2) {            // binary: one video frame
                    handleFrame(payload);
                }
            }
        } catch (Throwable ignored) {
        } finally {
            running = false;
            try { if (sock != null) sock.close(); } catch (Throwable ignored) { }
        }
    }

    private void handshake(OutputStream out, InputStream in) throws Exception {
        byte[] nonce = new byte[16];
        new SecureRandom().nextBytes(nonce);
        String key = b64Encode(nonce);
        String req = "GET " + pathAndQuery + " HTTP/1.1\r\n"
                + "Host: " + host + ":" + port + "\r\n"
                + "Upgrade: websocket\r\n"
                + "Connection: Upgrade\r\n"
                + "Sec-WebSocket-Key: " + key + "\r\n"
                + "Sec-WebSocket-Version: 13\r\n"
                + "\r\n";
        out.write(req.getBytes("UTF-8"));
        out.flush();
        // 读到空行为止（跳过 HTTP 头）；状态行必须是 101
        StringBuilder head = new StringBuilder();
        int prev3 = 0, prev2 = 0, prev1 = 0, c;
        while ((c = in.read()) >= 0) {
            head.append((char) c);
            if (head.length() > 8192) break;
            if (prev3 == '\r' && prev2 == '\n' && prev1 == '\r' && c == '\n') break;
            prev3 = prev2; prev2 = prev1; prev1 = c;
        }
        String h = head.toString();
        if (h.indexOf(" 101 ") < 0) throw new IllegalStateException("握手失败：" + h.split("\r\n")[0]);
        // 可选校验 Sec-WebSocket-Accept（服务端实现都合规，这里只做日志级判断）
        String accept = expectAccept(key);
        if (h.indexOf(accept) < 0) {
            // 不阻断：部分反向代理会改写；连上后能否收到 init 才是真正的判据。
        }
    }

    private static String expectAccept(String key) throws Exception {
        MessageDigest sha1 = MessageDigest.getInstance("SHA-1");
        byte[] d = sha1.digest((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").getBytes("US-ASCII"));
        return b64Encode(d);
    }

    private void sendFrame(OutputStream out, int opcode, byte[] payload) {
        try {
            int len = payload == null ? 0 : payload.length;
            ByteArrayOutputStream b = new ByteArrayOutputStream(len + 14);
            b.write(0x80 | (opcode & 0x0f));
            if (len < 126) {
                b.write(0x80 | len);                       // 客户端必须掩码
            } else if (len < 65536) {
                b.write(0x80 | 126); b.write((len >> 8) & 0xff); b.write(len & 0xff);
            } else {
                b.write(0x80 | 127);
                for (int i = 7; i >= 0; i--) b.write((int) ((long) len >> (8 * i)) & 0xff);
            }
            byte[] mask = new byte[4];
            new SecureRandom().nextBytes(mask);
            b.write(mask);
            for (int i = 0; i < len; i++) b.write(payload[i] ^ mask[i & 3]);
            out.write(b.toByteArray());
            out.flush();
        } catch (Throwable ignored) { }
    }

    private void handleInit(String json) {
        try {
            Sink s = sink;
            if (s == null) return;
            if (json == null || json.indexOf("h264-init") < 0) return;
            String codec = jsonStr(json, "codec");
            String descB64 = jsonStr(json, "description");
            int w = jsonInt(json, "width");
            int h = jsonInt(json, "height");
            byte[] desc = null;
            if (descB64 != null && !descB64.isEmpty()) {
                try { desc = b64Decode(descB64); } catch (Throwable ignored) { desc = null; }
            }
            s.onInit(codec, desc, w, h);
        } catch (Throwable ignored) { }
    }

    private void handleFrame(byte[] p) {
        try {
            Sink s = sink;
            if (s == null || p == null || p.length < 9) return;
            long ts = ((long) (p[0] & 0xff) << 24) | ((p[1] & 0xff) << 16) | ((p[2] & 0xff) << 8) | (p[3] & 0xff);
            boolean key = p[4] == 1;
            long len = ((long) (p[5] & 0xff) << 24) | ((p[6] & 0xff) << 16) | ((p[7] & 0xff) << 8) | (p[8] & 0xff);
            if (len <= 0 || p.length < 9 + len) return;
            byte[] data = new byte[(int) len];
            System.arraycopy(p, 9, data, 0, (int) len);
            s.onFrame(data, ts, key);
        } catch (Throwable ignored) { }
    }

    private static void readFully(InputStream in, byte[] buf, int len) throws Exception {
        int off = 0;
        while (off < len) {
            int n = in.read(buf, off, len - off);
            if (n < 0) throw new java.io.EOFException("ws closed");
            off += n;
        }
    }

    /** 从扁平 JSON 里抠字符串字段（只处理我们自己的 init 报文，不引 JSON 库）。 */
    private static String jsonStr(String json, String key) {
        String pat = "\"" + key + "\"";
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

    private static int jsonInt(String json, String key) {
        String pat = "\"" + key + "\"";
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
    // ---------------- 纯 Java Base64（不依赖 android.util，方便在电脑上直接跑协议测试） ----------------
    private static final char[] B64C = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".toCharArray();

    static String b64Encode(byte[] src) {
        if (src == null) return "";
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

    static byte[] b64Decode(String s) {
        if (s == null) return null;
        StringBuilder clean = new StringBuilder(s.length());
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '=' || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '+' || c == '/') clean.append(c);
        }
        int n = clean.length();
        ByteArrayOutputStream out = new ByteArrayOutputStream(n * 3 / 4 + 3);
        int buf = 0, bits = 0;
        for (int i = 0; i < n; i++) {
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
}