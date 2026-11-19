# 原生播放器"卡不卡"探针（2026-11-19）
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File release-tools\native-jank-probe.ps1 -Seconds 10
#
# 做什么：
#   App 里每秒会打一行**纯 ASCII** 统计（NativePlayerActivity.statsTick）：
#     stat present=<上屏fps> decode=<解码/s> drop=<丢帧/s> gapmax=<呈现最长间隔ms> jank=<>33ms次数>
#          arrgap=<到达最长间隔ms> arrjank=<到达>33ms次数> rebuild=<解码器重建次数> sz=<宽x高>
#
# 怎么读（2026-11-19 实测口径）：
#   · arrgap ≈ gapmax  -> 卡顿在上游（网络/服务端），别改客户端代码。
#   · arrgap 小、gapmax 大 -> 才是解码/上屏自己慢。
#   · present 才是"真帧率"。旧版本 HUD 显示的是**从首帧起的累计平均**，会把早期卡顿永久摊进来，
#     曾因此把 89fps 误判成 41/61fps（见 AGENTS §12.2 更正）。
#
# 前提：设备已安装调试构建（NativePlayerActivity 的 exported 对 adb 打开才用得上），或用页面按钮进原生播放器。
param(
    [int]$Seconds = 10,
    [string]$Adb = 'D:\android-toolchain\sdk\platform-tools\adb.exe'
)
if (-not (Test-Path $Adb)) { Write-Output ('找不到 adb: ' + $Adb); exit 1 }
& $Adb logcat -c | Out-Null
Start-Sleep -Seconds $Seconds
$lines = & $Adb logcat -d -s NativePlayer 2>&1
$present = @(); $decode = @(); $drop = @(); $gapmax = @(); $jank = @(); $arrgap = @(); $arrjank = @(); $sz = ''
foreach ($ln in $lines) {
    if ($ln -match 'stat present=([\d.]+) decode=([\d.]+) drop=([\d.]+) gapmax=(\d+)ms jank=(\d+) arrgap=(\d+)ms arrjank=(\d+) rebuild=(\d+) sz=(\d+x\d+)') {
        $present += [double]$Matches[1]; $decode += [double]$Matches[2]; $drop += [double]$Matches[3]
        $gapmax += [int]$Matches[4]; $jank += [int]$Matches[5]
        $arrgap += [int]$Matches[6]; $arrjank += [int]$Matches[7]; $sz = $Matches[9]
    }
}
if ($present.Count -eq 0) {
    Write-Output '没有采到样本：确认原生播放器正在前台播放（不是网页版），并且是 2026-11-19 之后的构建。'
    exit 0
}
if ($present.Count -gt 1) {
    # 第一行可能是"上个窗口的尾巴"，丢掉
    if ($present.Count -gt 3) {
        $present = $present[1..($present.Count-1)]; $decode = $decode[1..($decode.Count-1)]; $drop = $drop[1..($drop.Count-1)]
        $gapmax = $gapmax[1..($gapmax.Count-1)]; $jank = $jank[1..($jank.Count-1)]
        $arrgap = $arrgap[1..($arrgap.Count-1)]; $arrjank = $arrjank[1..($arrjank.Count-1)]
    }
}
$avgPresent = [math]::Round((($present | Measure-Object -Average).Average), 1)
$minPresent = ($present | Measure-Object -Minimum).Minimum
$avgDrop = [math]::Round((($drop | Measure-Object -Average).Average), 2)
$jankTotal = ($jank | Measure-Object -Sum).Sum
$arrJankTotal = ($arrjank | Measure-Object -Sum).Sum
$gapMaxMax = ($gapmax | Measure-Object -Maximum).Maximum
$arrMax = ($arrgap | Measure-Object -Maximum).Maximum
$arrOver80 = ($arrgap | Where-Object { $_ -ge 80 }).Count
Write-Output ('画面 ' + $sz + '   窗口数 ' + $present.Count)
Write-Output ('上屏 present: 平均 ' + $avgPresent + 'fps  最低 ' + $minPresent + 'fps   丢帧 ' + $avgDrop + '/s')
Write-Output ('呈现 gapmax: 最大 ' + $gapMaxMax + 'ms   卡顿 ' + $jankTotal + ' 次   (>33ms 计一次)')
Write-Output ('到达 arrgap: 最大 ' + $arrMax + 'ms   到达卡顿 ' + $arrJankTotal + ' 次   >=80ms 的窗口 ' + $arrOver80 + '/' + $present.Count)
if ($arrMax -ge 80 -and $arrOver80 -ge 2) {
    Write-Output '=> 结论：**上游（网络/服务端）在卡**。先用码率扫描确认是不是带宽不够，别动客户端。'
} elseif ($gapMaxMax -ge 80) {
    Write-Output '=> 结论：到达均匀但呈现有缺口 → 问题在**解码/上屏**（此时再看 drop 与 rebuild）。'
} else {
    Write-Output '=> 结论：这一段是顺的（无 >=80ms 空档）。'
}
