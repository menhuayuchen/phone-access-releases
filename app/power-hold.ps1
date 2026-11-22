param([int]$Seconds = 1800)
# 保持"系统运行"指定秒数，但**不**要求屏幕（没有 ES_DISPLAY_REQUIRED）：
# 电脑会被唤醒并保持在线，屏幕仍然是黑的，等人连上或物理操作才亮。
# 2026-11-16 两处实测修正：
#   ① P/Invoke 用 int 而不是 uint —— 0x80000001 在 PowerShell 里解析成有符号 int
#      (-2147483647)，传 uint 参数必抛 "Cannot convert value ... to UInt32"，
#      [uint32] 强转也无效（转换发生在字面量解析之后）。int 位模式与 DWORD 相同。
#   ② 任务动作必须带 -ExecutionPolicy Bypass：任务以 SYSTEM 身份跑，它的执行策略
#      是 Restricted，不带这个参数脚本直接被拒（任务上次结果=1）。
Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public class PwHold { [DllImport("kernel32.dll")] public static extern int SetThreadExecutionState(int f); }'
[PwHold]::SetThreadExecutionState(0x80000001) | Out-Null
try { Start-Sleep -Seconds $Seconds }
finally { [PwHold]::SetThreadExecutionState(0x80000000) | Out-Null }
