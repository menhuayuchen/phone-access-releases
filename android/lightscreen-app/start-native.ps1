# 启动壳层原生播放器（灰度）
# 用法：.\start-native.ps1 -Base "wss://dsh-laptop.tailb9b4f0.ts.net" -Key "<密钥>"
param(
    [string]$Base = 'wss://dsh-laptop.tailb9b4f0.ts.net',
    [string]$Key = '',
    [string]$Client = 'native-test',
    [string]$Codec = 'hevc'
)
$adb = 'D:\android-toolchain\sdk\platform-tools\adb.exe'
if (-not $Key) { Write-Host '缺少 -Key（页面地址里的 k= 参数）'; exit 1 }
& $adb shell am start -n com.lightscreen.app/.NativePlayerActivity --es base $Base --es key $Key --es client $Client --es codec $Codec
Write-Host '已拉起。看日志：'
Write-Host ('  ' + $adb + ' logcat -s NativePlayer')
