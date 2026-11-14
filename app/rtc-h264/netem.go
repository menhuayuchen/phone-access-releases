//go:build netem

// netem.go —— 弱网注入（**只用于测试构建**：go build -tags netem）
//
// 为什么要它：PC 上要模拟真实弱网，Clumsy/WinDivert/netsh 都要管理员权限（本项目不是管理员进程）；
// 而去真实弱网点测又不可复现。所以在侧车的 UDP 层做注入——这是唯一"免管理员 + 可复现 + 覆盖 SRTP/RTCP/DTLS/NACK 重传"的位置。
//
// 生产构建**不含**这个文件（build tag 挡住），所以生产二进制行为一字不变。
//
// 用法：
//   go build -tags netem -o rtc-h264-netem.exe .
//   set NETEM_CONFIG=netem.json & set NETEM_PORT=9814
//   rtc-h264-netem.exe -port 9813 -turn-port 0 -log netem.log
//
// 配置（每 2 秒重读，改文件即可换档，不用重启）：
//   {"enabled":true,"lossPct":3,"delayMs":80,"jitterMs":20,"seed":1}
//
// 注：只在**入向**（浏览器→侧车）生效。出向保持干净，理由是弱网丢包本来就双向，
// 而入向丢了会触发浏览器的 NACK/PLI 恢复逻辑，这正是我们要看的；出向丢包会让
// 侧车自己的重传也丢，测出来的东西不好解释。需要双向时把 bothDir 设成 true。

package main

import (
	"encoding/json"
	"math/rand"
	"net"
	"os"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/logging"
	"github.com/pion/webrtc/v4"
)

type netemCfg struct {
	Enabled   bool    `json:"enabled"`
	LossPct   float64 `json:"lossPct"`   // 入向丢包百分比
	DelayMs   float64 `json:"delayMs"`   // 固定延迟
	JitterMs  float64 `json:"jitterMs"`  // 抖动（±，均匀分布）
	BothDir   bool    `json:"bothDir"`   // 出向也注入
	Seed      int64   `json:"seed"`
}

var (
	netemCfgVal atomic.Value // *netemCfg
	netemDrops  atomic.Uint64
	netemPassed atomic.Uint64
)

type netemPkt struct {
	b   []byte
	a   net.Addr
	due time.Time
}

// netemConn 包装真实 UDP：ReadFrom 按配置丢包/延迟/抖动，其余透传。
type netemConn struct {
	pc  net.PacketConn
	out chan netemPkt
	rnd *rand.Rand
	mu  sync.Mutex
}

func newNetemConn(pc net.PacketConn, seed int64) *netemConn {
	c := &netemConn{pc: pc, out: make(chan netemPkt, 8192), rnd: rand.New(rand.NewSource(seed))}
	go c.reader()
	return c
}

func (c *netemConn) cfg() *netemCfg {
	if v := netemCfgVal.Load(); v != nil {
		return v.(*netemCfg)
	}
	return &netemCfg{}
}

// reader 从真实 socket 连续读，按配置算好投递时刻后塞进 out。
// ReadFrom 再从 out 里取，等到 due 才返回——这样"延迟"是真实的排程，不是假计数。
func (c *netemConn) reader() {
	buf := make([]byte, 2048)
	for {
		n, addr, err := c.pc.ReadFrom(buf)
		if err != nil {
			close(c.out)
			return
		}
		cf := c.cfg()
		if cf.Enabled && cf.LossPct > 0 {
			c.mu.Lock()
			hit := c.rnd.Float64()*100 < cf.LossPct
			c.mu.Unlock()
			if hit {
				netemDrops.Add(1)
				continue
			}
		}
		b := make([]byte, n)
		copy(b, buf[:n])
		due := time.Now()
		if cf.Enabled {
			d := cf.DelayMs
			if cf.JitterMs > 0 {
				c.mu.Lock()
				d += (c.rnd.Float64()*2 - 1) * cf.JitterMs
				c.mu.Unlock()
			}
			if d > 0 {
				due = due.Add(time.Duration(d * float64(time.Millisecond)))
			}
		}
		netemPassed.Add(1)
		select {
		case c.out <- netemPkt{b: b, a: addr, due: due}:
		default: // 队列满就当丢包，宁可丢也不阻塞真实读取
			netemDrops.Add(1)
		}
	}
}

func (c *netemConn) ReadFrom(p []byte) (int, net.Addr, error) {
	pkt, ok := <-c.out
	if !ok {
		return 0, nil, net.ErrClosed
	}
	if wait := time.Until(pkt.due); wait > 0 {
		time.Sleep(wait)
	}
	n := copy(p, pkt.b)
	return n, pkt.a, nil
}

func (c *netemConn) WriteTo(p []byte, addr net.Addr) (int, error) {
	cf := c.cfg()
	if cf.Enabled && cf.BothDir && cf.LossPct > 0 {
		c.mu.Lock()
		hit := c.rnd.Float64()*100 < cf.LossPct
		c.mu.Unlock()
		if hit {
			netemDrops.Add(1)
			return len(p), nil // 装作写出去了
		}
	}
	return c.pc.WriteTo(p, addr)
}

func (c *netemConn) Close() error                       { return c.pc.Close() }
func (c *netemConn) LocalAddr() net.Addr                { return c.pc.LocalAddr() }
func (c *netemConn) SetDeadline(t time.Time) error      { return c.pc.SetDeadline(t) }
func (c *netemConn) SetReadDeadline(t time.Time) error  { return c.pc.SetReadDeadline(t) }
func (c *netemConn) SetWriteDeadline(t time.Time) error { return c.pc.SetWriteDeadline(t) }

func netemLoadCfg(path string) *netemCfg {
	cf := &netemCfg{}
	raw, err := os.ReadFile(path)
	if err != nil {
		return cf
	}
	if err := json.Unmarshal(raw, cf); err != nil {
		logf("netem: 配置解析失败（沿用上一档）：%v", err)
		if v := netemCfgVal.Load(); v != nil {
			return v.(*netemCfg)
		}
		return cf
	}
	return cf
}

// init 在 main() 之前把 ICE 的 UDP 通道换成带注入的版本。
// 走 ICEUDPMux：所有会话共用一个 UDP 端口，SRTP/RTCP/DTLS/NACK 重传全部经过同一个 PacketConn。
func init() {
	// 单元测试时不绑定端口：`go test` 会带上 -test.* 参数，此时注入逻辑由测试自己驱动。
	for _, a := range os.Args {
		if len(a) >= 6 && a[:6] == "-test." {
			return
		}
	}
	path := os.Getenv("NETEM_CONFIG")
	if path == "" {
		path = "netem.json"
	}
	port := 9814
	if s := os.Getenv("NETEM_PORT"); s != "" {
		if n, err := strconv.Atoi(s); err == nil && n > 0 {
			port = n
		}
	}
	// 护栏：绝不占用生产端口
	switch port {
	case 9800, 9801, 9811:
		panic("netem: 拒绝占用生产端口 " + strconv.Itoa(port))
	}

	cf := netemLoadCfg(path)
	netemCfgVal.Store(cf)

	pc, err := net.ListenPacket("udp4", "0.0.0.0:"+strconv.Itoa(port))
	if err != nil {
		logf("netem: 监听 %d 失败：%v（弱网注入不启用）", port, err)
		return
	}
	nc := newNetemConn(pc, cf.Seed)
	logger := logging.NewDefaultLoggerFactory().NewLogger("netem")
	settingEngine.SetICEUDPMux(webrtc.NewICEUDPMux(logger, nc))
	logf("netem: 已启用，UDP 口 %d，配置 %s（enabled=%v loss=%.1f%% delay=%.0fms jitter=±%.0fms bothDir=%v）",
		port, path, cf.Enabled, cf.LossPct, cf.DelayMs, cf.JitterMs, cf.BothDir)

	// 每 2 秒重读配置：换档只改 JSON，不用重启
	go func() {
		last := ""
		for {
			time.Sleep(2 * time.Second)
			n := netemLoadCfg(path)
			netemCfgVal.Store(n)
			cur := ""
			if b, err := json.Marshal(n); err == nil {
				cur = string(b)
			}
			if cur != last {
				last = cur
				logf("netem: 换档 %s", cur)
			}
		}
	}()
}
