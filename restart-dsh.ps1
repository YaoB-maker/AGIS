# DSH 重启脚本 —— 由独立进程执行，不随 DSH 进程树一起被杀
# 延迟 15 秒，留出时间让 agent 把话说完
$log = Join-Path $env:TEMP "dsh-restart.log"

function Log($msg) {
    "$(Get-Date -Format 'HH:mm:ss') $msg" | Out-File -FilePath $log -Append -Encoding UTF8
}

Log "等待 15 秒后重启"
Start-Sleep -Seconds 15

$procs = Get-Process -Name "DeepSeek Harness" -ErrorAction SilentlyContinue
Log "找到 $($procs.Count) 个 DSH 进程"
$procs | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 4

$left = Get-Process -Name "DeepSeek Harness" -ErrorAction SilentlyContinue
if ($left) {
    Log "还有 $($left.Count) 个残留，强制清理"
    $left | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
}

$exe = "D:\DSH\DeepSeek Harness.exe"
if (-not (Test-Path $exe)) {
    Log "找不到 $exe"
    exit 1
}

Log "启动 DSH"
Start-Process -FilePath $exe -WorkingDirectory "D:\DSH"
Start-Sleep -Seconds 6

$now = Get-Process -Name "DeepSeek Harness" -ErrorAction SilentlyContinue
Log "重启后进程数：$($now.Count)"
Log "完成"
