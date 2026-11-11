$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Windows.Forms
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$owner = New-Object System.Windows.Forms.Form
try {
    $dialog.Description = '选择 AGIS 项目工作区（普通文件夹即可）'
    $dialog.ShowNewFolderButton = $true
    if ($env:AGIS_FOLDER_INITIAL -and (Test-Path -LiteralPath $env:AGIS_FOLDER_INITIAL -PathType Container)) {
        $dialog.SelectedPath = $env:AGIS_FOLDER_INITIAL
    }
    $owner.Text = 'AGIS · 打开工作区'
    $owner.TopMost = $true
    $owner.ShowInTaskbar = $false
    $owner.StartPosition = 'CenterScreen'
    $owner.Size = New-Object System.Drawing.Size(1, 1)
    $owner.Show()
    $owner.Activate()
    if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
        @{cancelled=$false;path=$dialog.SelectedPath} | ConvertTo-Json -Compress
    } else {
        @{cancelled=$true} | ConvertTo-Json -Compress
    }
} finally {
    $dialog.Dispose()
    $owner.Dispose()
}
