$ErrorActionPreference = "Continue"
$dir = "C:\Users\ccj\AppData\Local\Temp\capture"
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$log = Join-Path $dir "capture.log"
$etl = Join-Path $dir "uu.etl"
$pcap = Join-Path $dir "uu.pcapng"
"start $(Get-Date -Format o)" | Out-File $log -Encoding utf8

# 清理旧过滤器并加一个 UDP 过滤器（只看 UDP，减少体积）
& pktmon filter remove 2>&1 | Out-Null
& pktmon filter add UDP 2>&1 | Out-File $log -Append -Encoding utf8

Remove-Item $etl -Force -ErrorAction SilentlyContinue
Remove-Item $pcap -Force -ErrorAction SilentlyContinue
& pktmon start --capture --pkt-size 0 --comp nics --file $etl 2>&1 | Out-File $log -Append -Encoding utf8
Start-Sleep -Seconds 12
& pktmon stop 2>&1 | Out-File $log -Append -Encoding utf8
Start-Sleep -Seconds 1
& pktmon etl2pcap $etl --out $pcap 2>&1 | Out-File $log -Append -Encoding utf8
$sz1 = if (Test-Path $etl) { (Get-Item $etl).Length } else { 0 }
$sz2 = if (Test-Path $pcap) { (Get-Item $pcap).Length } else { 0 }
"etl=$sz1 pcap=$sz2" | Out-File $log -Append -Encoding utf8
"done $(Get-Date -Format o)" | Out-File $log -Append -Encoding utf8
