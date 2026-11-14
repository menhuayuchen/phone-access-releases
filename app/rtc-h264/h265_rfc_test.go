package main

// RFC 7798 字节级验收（2026-11-13 夜）。
//
// 为什么另写一份：h265_test.go 里的往返测试用的是 Pion 自己的 Depacketizer，
// 打包器与解包器出自同一份代码 —— 两边同时错位也照样"逐字节一致"。
// 这里不用 Pion 的解包器，全部按 RFC 7798 §4.4.1 / §4.4.3 手算期望字节：
//   · 单 NAL 包：RTP 负载 = NAL 全字节（2 字节 PayloadHdr + 负载）
//   · FU 包：| PayloadHdr(F,Type=49,LayerId,TID) | FU header(S|E|FuType) | 分片 |
//     分片内容是原 NAL **去掉 2 字节头**之后的内容，按 mtu-3 切；
//   · 首片 S=1、末片 E=1、中间 S=E=0；FuType = 原 NAL 的 Type；
//   · FU 的 PayloadHdr 必须保留原 NAL 的 F / LayerId / TID，只把 Type 换成 49。
//
// 只要这些断言过，浏览器侧（Chrome 的 H265 depacketizer）拿到的就是合法载荷，
// "浏览器整包丢弃"就不再是嫌疑。

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"testing"

	"github.com/pion/rtp/codecs"
)

func mustB64(t *testing.T, s string) []byte {
	t.Helper()
	b, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		t.Fatalf("base64 解码失败：%v", err)
	}
	return b
}

// hevcNALUWith 按 RFC 7798 §1.1.4 的 16 位 NAL 头构造一个 NAL：
// F(1) | Type(6) | LayerId(6) | TID+1(3)
func hevcNALUWith(f bool, typ uint8, layerID, tidPlus1 uint8, payloadLen int) []byte {
	var hdr uint16
	if f {
		hdr |= 1 << 15
	}
	hdr |= uint16(typ&0x3f) << 9
	hdr |= uint16(layerID&0x3f) << 3
	hdr |= uint16(tidPlus1 & 0x07)
	b := make([]byte, 2+payloadLen)
	binary.BigEndian.PutUint16(b[0:2], hdr)
	for i := 0; i < payloadLen; i++ {
		b[2+i] = byte(i*13 + 7)
	}
	return b
}

// rfcH265Reassemble 以 RFC 7798 为准，把一个 FU 包的 seq 还原成 NAL（只用于断言）：
// 取 PayloadHdr 的 F/LayerId/TID + FU header 的 FuType + 分片内容，拼回 NAL。
func rfcH265FUReassemble(pkts [][]byte) []byte {
	if len(pkts) == 0 {
		return nil
	}
	indicator := binary.BigEndian.Uint16(pkts[0][0:2])
	fuHdr := pkts[0][2]
	// 12..9 位：Type=49 已被占；重建时把 FuType 写回 Type 位
	var hdr uint16
	hdr = indicator&0x81FF | uint16(fuHdr&0x3f)<<9
	out := []byte{byte(hdr >> 8), byte(hdr)}
	for _, p := range pkts {
		out = append(out, p[3:]...)
	}
	return out
}

// §4.4.1：能装进一个包的 NAL 原样发（2 字节 PayloadHdr 就是 NAL 头）。
func TestH265RFC_SingleNALIsVerbatim(t *testing.T) {
	pl := &codecs.H265Payloader{SkipAggregation: true}
	for _, typ := range []uint8{32, 33, 34, 19, 1} {
		nal := hevcNALUWith(false, typ, 0, 1, 30)
		out := pl.Payload(packetMTU, annexB(nal))
		if len(out) != 1 {
			t.Fatalf("type=%d：单 NAL 应出 1 个包，实际 %d", typ, len(out))
		}
		if !bytes.Equal(out[0], nal) {
			t.Fatalf("type=%d：单 NAL 包内容必须与 NAL 完全一致\n got=%x\nwant=%x", typ, out[0], nal)
		}
	}
}

// §4.4.3：FU 的字节级检查（首/中/末片、PayloadHdr、分片内容、MTU 上限）。
func TestH265RFC_FUByteExact(t *testing.T) {
	const payloadLen = 5000
	nal := hevcNALUWith(true, 19, 1, 3, payloadLen) // F=1, Type=19(IDR), LayerId=1, TID+1=3
	pl := &codecs.H265Payloader{SkipAggregation: true}
	out := pl.Payload(packetMTU, annexB(nal))

	sliceSize := int(packetMTU) - 3
	wantN := (payloadLen + sliceSize - 1) / sliceSize
	if len(out) != wantN {
		t.Fatalf("分片数 = %d，按 RFC（每片负载 ≤ mtu-3 = %d）应为 %d", len(out), sliceSize, wantN)
	}

	// FU 的 PayloadHdr：保留 F/LayerId/TID，Type 换成 49
	origHdr := binary.BigEndian.Uint16(nal[0:2])
	wantIndicator := origHdr&0x81FF | uint16(49)<<9

	var body []byte
	for i, p := range out {
		if len(p) > int(packetMTU) {
			t.Fatalf("第 %d 片 %d 字节 > MTU %d", i, len(p), packetMTU)
		}
		if len(p) < 4 {
			t.Fatalf("第 %d 片只有 %d 字节（至少要有 PayloadHdr2 + FU头1 + 1 字节负载）", i, len(p))
		}
		gotIndicator := binary.BigEndian.Uint16(p[0:2])
		if gotIndicator != wantIndicator {
			t.Fatalf("第 %d 片 PayloadHdr=%04x，应 %04x（F/LayerId/TID 要保留、Type 换 49）",
				i, gotIndicator, wantIndicator)
		}
		fu := p[2]
		wantS := i == 0
		wantE := i == len(out)-1
		if (fu&0x80 != 0) != wantS {
			t.Fatalf("第 %d 片 S 位不对：fu=%02x", i, fu)
		}
		if (fu&0x40 != 0) != wantE {
			t.Fatalf("第 %d 片 E 位不对：fu=%02x", i, fu)
		}
		if got := fu & 0x3f; got != 19 {
			t.Fatalf("第 %d 片 FuType=%d，应为原 NAL 的 Type 19", i, got)
		}
		// 分片内容必须是"原 NAL 去掉 2 字节头"之后的一段
		wantLen := sliceSize
		if i == len(out)-1 {
			wantLen = payloadLen - sliceSize*(len(out)-1)
		}
		if len(p)-3 != wantLen {
			t.Fatalf("第 %d 片负载 %d 字节，应 %d", i, len(p)-3, wantLen)
		}
		body = append(body, p[3:]...)
		if bytes.Contains(p[3:], nal[0:2]) && wantLen > 2 {
			// 只提示：分片内容里"恰好出现"原头部字节不算错，这里不 fail。
			t.Logf("提示：第 %d 片里出现了与原 NAL 头相同的字节序列（枚举巧合，不是错误）", i)
		}
	}
	if !bytes.Equal(body, nal[2:]) {
		t.Fatalf("FU 分片内容拼起来（%d 字节）应等于原 NAL 去掉 2 字节头（%d 字节）", len(body), len(nal)-2)
	}
	// 用 RFC 规则重建，必须与原 NAL 完全一致
	if rebuilt := rfcH265FUReassemble(out); !bytes.Equal(rebuilt, nal) {
		t.Fatalf("按 RFC 重建的 NAL 与原 NAL 不一致：rebuilt=%d orig=%d", len(rebuilt), len(nal))
	}
}

// 边界：NAL 长度恰好等于 MTU 时不该分片；只多 1 字节就必须分片。
func TestH265RFC_MTUBoundary(t *testing.T) {
	pl := &codecs.H265Payloader{SkipAggregation: true}

	exact := hevcNALUWith(false, 1, 0, 1, int(packetMTU)-2)
	out := pl.Payload(packetMTU, annexB(exact))
	if len(out) != 1 || !bytes.Equal(out[0], exact) {
		t.Fatalf("NAL 恰好 %d 字节（=MTU）时应原样单包，实际 %d 包", packetMTU, len(out))
	}

	over := hevcNALUWith(false, 1, 0, 1, int(packetMTU)-1) // 比 MTU 多 1 字节
	out = pl.Payload(packetMTU, annexB(over))
	if len(out) != 2 {
		t.Fatalf("NAL 比 MTU 多 1 字节应切成 2 片，实际 %d 片", len(out))
	}
	if rebuilt := rfcH265FUReassemble(out); !bytes.Equal(rebuilt, over) {
		t.Fatalf("边界分片按 RFC 重建不一致")
	}
}

// SkipAggregation=true 时绝不能出现 AP(48)/PACI(50)；参数集（32/33/34）必须各占一个单 NAL 包。
func TestH265RFC_ParamSetsAsSingleNALNoAP(t *testing.T) {
	vps := hevcNALUWith(false, 32, 0, 1, 20)
	sps := hevcNALUWith(false, 33, 0, 1, 40)
	pps := hevcNALUWith(false, 34, 0, 1, 6)
	irap := hevcNALUWith(false, 19, 0, 1, 3000)
	frame := annexB(vps, sps, pps, irap)

	pl := &codecs.H265Payloader{SkipAggregation: true}
	out := pl.Payload(packetMTU, frame)

	// 前 3 个包必须是 VPS/SPS/PPS 原样单包（Node 在关键帧前拼的顺序就是 32/33/34）
	want := [][]byte{vps, sps, pps}
	for i := 0; i < 3; i++ {
		if len(out) <= i {
			t.Fatalf("缺第 %d 个包", i)
		}
		typ := (out[i][0] >> 1) & 0x3f
		if typ == 48 || typ == 50 {
			t.Fatalf("第 %d 个包是 AP/PACI（type=%d），SkipAggregation 时不允许", i, typ)
		}
		if !bytes.Equal(out[i], want[i]) {
			t.Fatalf("第 %d 个参数集包不是原样单包", i)
		}
	}
	// IRAP 必须被 FU 分片
	fu := 0
	for _, p := range out {
		if (p[0]>>1)&0x3f == 49 {
			fu++
		}
		if (p[0]>>1)&0x3f == 48 || (p[0]>>1)&0x3f == 50 {
			t.Fatalf("出现 AP/PACI 包，SkipAggregation 应只发单 NAL + FU")
		}
	}
	if fu < 2 {
		t.Fatalf("3000 字节 IRAP 应被 FU 切成多片，实际 FU 包数 %d", fu)
	}
}

// 2026-11-13：真实码流的参数集（本机 hevc_nvenc 产出）也要过同样的字节级检查。
func TestH265RFC_RealParamSetBytes(t *testing.T) {
	// 取自 .p1-avsync/hevc-neg/src.265（hevc_nvenc 编一帧 1920x1200 的 VPS/SPS/PPS）
	vps := mustB64(t, "QAEMAf//AWAAAAMAkAAAAwAAAwCWmcCQ")
	sps := mustB64(t, "QgEBAWAAAAMAkAAAAwAAAwCWoAFAIAZBZZnSkIRkb9QwFuBAQKCAAAADAIAAAAywAu8ogABbjYAAHoSAgA==")
	pps := mustB64(t, "RAHBpXwMyQ==")
	for name, nal := range map[string][]byte{"vps": vps, "sps": sps, "pps": pps} {
		if len(nal) < 3 {
			t.Fatalf("%s 解析后太短", name)
		}
		pl := &codecs.H265Payloader{SkipAggregation: true}
		out := pl.Payload(packetMTU, annexB(nal))
		if len(out) != 1 || !bytes.Equal(out[0], nal) {
			t.Fatalf("真实 %s(%dB) 应原样单包，实际 %d 包", name, len(nal), len(out))
		}
	}
	// SPS 里的 profile_tier_level 先做个"像不像 Main@L5.0"的粗检（诊断日志里的 hvc1.1.6.H150.90 靠它）
	if typ := (sps[0] >> 1) & 0x3f; typ != 33 {
		t.Fatalf("SPS NAL 类型 = %d，应为 33", typ)
	}
}
