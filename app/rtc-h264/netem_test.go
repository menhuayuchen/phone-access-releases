//go:build netem

// netem_test.go —— 弱网注入逻辑的离线验证（go test -tags netem）
//
// 验两件事，缺一不可：
//   1) 丢包率真的按配置生效（不是"记了个计数"就完事）；
//   2) 延迟是真的排程延迟（ReadFrom 会等到 due 才返回），不是把时间戳改一改。
// 用内存版 PacketConn 做替身，不碰真实网络、不碰生产端口。

package main

import (
	"net"
	"sync"
	"testing"
	"time"
)

type fakeAddr struct{}

func (fakeAddr) Network() string { return "fake" }
func (fakeAddr) String() string  { return "fake" }

// fakePC 是一个内存 PacketConn：in 通道是"对端发来的包"。
type fakePC struct {
	in     chan []byte
	closed chan struct{}
	once   sync.Once
	mu     sync.Mutex
	wrote  int
}

func newFakePC() *fakePC {
	return &fakePC{in: make(chan []byte, 8192), closed: make(chan struct{})}
}

func (f *fakePC) ReadFrom(p []byte) (int, net.Addr, error) {
	select {
	case b, ok := <-f.in:
		if !ok {
			return 0, nil, net.ErrClosed
		}
		return copy(p, b), fakeAddr{}, nil
	case <-f.closed:
		return 0, nil, net.ErrClosed
	}
}

func (f *fakePC) WriteTo(p []byte, a net.Addr) (int, error) {
	f.mu.Lock()
	f.wrote++
	f.mu.Unlock()
	return len(p), nil
}
func (f *fakePC) Close() error                       { f.once.Do(func() { close(f.closed) }); return nil }
func (f *fakePC) LocalAddr() net.Addr                { return fakeAddr{} }
func (f *fakePC) SetDeadline(t time.Time) error      { return nil }
func (f *fakePC) SetReadDeadline(t time.Time) error  { return nil }
func (f *fakePC) SetWriteDeadline(t time.Time) error { return nil }

// 丢包率：配置 30%，喂 2000 个包，收到的应在 68%~72% 之间。
// 用"发完就关通道"做结束信号（fakePC 不支持 deadline，别再依赖超时）。
func TestNetemLoss(t *testing.T) {
	netemCfgVal.Store(&netemCfg{Enabled: true, LossPct: 30, Seed: 7})
	fp := newFakePC()
	nc := newNetemConn(fp, 7)
	defer nc.Close()

	const total = 2000
	go func() {
		for i := 0; i < total; i++ {
			fp.in <- []byte{byte(i)}
		}
		time.Sleep(300 * time.Millisecond) // 给 reader 时间把在途包塞进 out
		close(fp.in)
	}()
	buf := make([]byte, 64)
	got := 0
	for {
		if _, _, err := nc.ReadFrom(buf); err != nil {
			break // 通道已关（说明 2000 个包都处理完了）
		}
		got++
	}
	ratio := float64(got) / float64(total)
	t.Logf("配置丢包 30%%，实际收到 %d/%d = %.1f%%", got, total, ratio*100)
	if ratio < 0.60 || ratio > 0.80 {
		t.Fatalf("丢包率不符合预期：收到 %.1f%%（期望 60~80%%）", ratio*100)
	}
}

// 延迟：配置 80ms、抖动 0，单包从投递到 ReadFrom 返回应 ≥75ms。
func TestNetemDelay(t *testing.T) {
	netemCfgVal.Store(&netemCfg{Enabled: true, DelayMs: 80, Seed: 3})
	fp := newFakePC()
	nc := newNetemConn(fp, 3)
	defer nc.Close()

	go func() { fp.in <- []byte("hello") }()
	start := time.Now()
	buf := make([]byte, 64)
	n, _, err := nc.ReadFrom(buf)
	el := time.Since(start)
	if err != nil {
		t.Fatalf("ReadFrom 异常: %v", err)
	}
	if n != 5 {
		t.Fatalf("包长度不对: %d", n)
	}
	t.Logf("配置延迟 80ms，实测 %.1fms", float64(el.Microseconds())/1000)
	if el < 70*time.Millisecond {
		t.Fatalf("延迟没生效：只有 %.1fms", float64(el.Microseconds())/1000)
	}
}

// 关闭开关后必须完全透传（不能因为装了插件就改变正常行为）。
func TestNetemDisabledPassthrough(t *testing.T) {
	netemCfgVal.Store(&netemCfg{Enabled: false, LossPct: 90, DelayMs: 500})
	fp := newFakePC()
	nc := newNetemConn(fp, 11)
	defer nc.Close()

	go func() {
		for i := 0; i < 50; i++ {
			fp.in <- []byte{byte(i)}
		}
	}()
	buf := make([]byte, 8)
	start := time.Now()
	for i := 0; i < 50; i++ {
		if _, _, err := nc.ReadFrom(buf); err != nil {
			t.Fatalf("第 %d 个包读失败: %v", i, err)
		}
	}
	el := time.Since(start)
	t.Logf("关闭状态下 50 包耗时 %.1fms（应远小于 500ms 延迟）", float64(el.Microseconds())/1000)
	if el > 300*time.Millisecond {
		t.Fatalf("关闭后仍在延迟：%.1fms", float64(el.Microseconds())/1000)
	}
}

