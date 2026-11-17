// 补丁：把"这台电脑能不能编 HEVC"告诉页面 —— AMD/Intel 机器上设置里那句
// 「本机支持 HEVC，当前是 H.264」是误导（手机支持，但电脑没有 HEVC 编码器）。
const fs = require('node:fs');
let n = 0;

// ---------- 服务端 ----------
{
  const p = 'app/screen-server.mjs';
  let t = fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
  const rep = (a, b, tag) => { if (t.indexOf(a) < 0) { console.log('srv 未命中: ' + tag); return; } t = t.replace(a, b); n++; console.log('srv 已改: ' + tag); };
  rep(`      nativeEncoder: h264NativeWanted(),
      // 2026-11-17（两路）：开关 + 第二路档位 + 各路帧数（排障用）`,
`      nativeEncoder: h264NativeWanted(),
      // 2026-11-17（软编优化）：把"这台电脑的编码能力"如实告诉页面 —— AMD/Intel 机器没有
      // NVENC，也就没有 HEVC 编码器（hevc_nvenc 是唯一路径）；页面据此解释为什么是 H.264。
      hevcAvail: HEVC_AVAIL ? 1 : 0,
      encKind: H264_ENCODER,              // nvenc | mf
      mfHw: H264_MF_HW ? 1 : 0,           // mf 是否为 Media Foundation 硬件编码（AMD/Intel）
      // 2026-11-17（两路）：开关 + 第二路档位 + 各路帧数（排障用）`, 'status 暴露编码能力');
  fs.writeFileSync(p, t.replace(/\n/g, '\r\n'), 'utf8');
}

// ---------- 页面 ----------
{
  const p = 'app/page.mjs';
  let t = fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
  const rep = (a, b, tag) => { if (t.indexOf(a) < 0) { console.log('page 未命中: ' + tag); return; } t = t.replace(a, b); n++; console.log('page 已改: ' + tag); };

  // startH264 拿到状态时记住电脑侧能力
  rep(`  try { if (st && st.nativeEncoder === true) window.__paNativeEncoder = true; } catch (e) { }`,
`  try { if (st && st.nativeEncoder === true) window.__paNativeEncoder = true; } catch (e) { }
  // 2026-11-17：电脑侧的编码能力（HEVC 只有 NVENC 一条路；AMD/Intel 只能 H.264 硬件编码）
  try {
    window.__paPcEnc = { hevc: !!(st && st.hevcAvail), kind: (st && st.encKind) || '', mfHw: !!(st && st.mfHw) };
  } catch (e) { }`, '记录电脑编码能力');

  // 设置行的文案：电脑没有 HEVC 编码器时不要再说"点右边可切回 HEVC"
  rep(`        } else if (s.codec === "hevc") {
          msg.textContent = "正在用 HEVC（更省流量、更清晰）";
        } else {
          msg.textContent = "本机支持 HEVC，当前是 H.264；点右边可切回 HEVC";
        }`,
`        } else if (s.codec === "hevc") {
          msg.textContent = "正在用 HEVC（更省流量、更清晰）";
        } else if (window.__paPcEnc && window.__paPcEnc.hevc === false) {
          // 2026-11-17：AMD/Intel 机器**没有 HEVC 编码器**（HEVC 只有 NVENC 一条路）。
          // 以前这里说“本机支持 HEVC，点右边可切回”，用户点了永远失败。
          msg.textContent = "这台电脑没有可用的 HEVC 编码器（只有 NVIDIA 显卡才能编 HEVC），画面固定用 H.264"
            + (window.__paPcEnc.mfHw ? "；已启用 AMD/Intel 的硬件编码（Media Foundation）" : "（当前是 CPU 软件编码）");
          try { btn.disabled = true; btn.style.opacity = '.45'; btn.style.cursor = 'not-allowed'; } catch (e2) { }
        } else {
          msg.textContent = "本机支持 HEVC，当前是 H.264；点右边可切回 HEVC";
        }`, '设置行文案按电脑能力');

  fs.writeFileSync(p, t.replace(/\n/g, '\r\n'), 'utf8');
}
console.log('改动 ' + n + ' 处');
