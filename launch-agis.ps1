param(
    [ValidateRange(1, 65535)][int]$Port = 5180,
    [switch]$NoOpen,
    [switch]$Demo,
    [string]$ClientPath,
    [string]$SmokeDirectory
)

$ErrorActionPreference = 'Stop'
$projectRoot = $PSScriptRoot

function Get-CanonicalPath([string]$Value) {
    try {
        $path = (Resolve-Path -LiteralPath $Value -ErrorAction Stop).ProviderPath
    } catch {
        $path = [IO.Path]::GetFullPath($Value)
    }
    return $path.TrimEnd('\', '/').ToLowerInvariant()
}

function Test-AgisIdentity([string]$Url, [string]$ExpectedWorkspace) {
    try {
        $response = Invoke-WebRequest -Uri "$Url/api/identity" -Method Get -UseBasicParsing -TimeoutSec 2 -MaximumRedirection 0
        if ($response.StatusCode -ne 200) { return $false }
        $identity = $response.Content | ConvertFrom-Json
        return $identity.app -ceq 'agis' -and
            $identity.version -eq 1 -and
            $identity.protocolVersion -eq 1 -and
            -not [string]::IsNullOrWhiteSpace([string]$identity.appVersion) -and
            -not [string]::IsNullOrWhiteSpace([string]$identity.buildId) -and
            -not [string]::IsNullOrWhiteSpace([string]$identity.startupInstance) -and
            [string]::Equals(
                (Get-CanonicalPath ([string]$identity.workspace)),
                (Get-CanonicalPath $ExpectedWorkspace),
                [StringComparison]::OrdinalIgnoreCase
            ) -and
            [string]::Equals(
                (Get-CanonicalPath ([string]$identity.workbenchRoot)),
                (Get-CanonicalPath $ExpectedWorkspace),
                [StringComparison]::OrdinalIgnoreCase
            )
    } catch { return $false }
}

function Test-LocalPort([int]$Value) {
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $pending = $client.BeginConnect('127.0.0.1', $Value, $null, $null)
        if (-not $pending.AsyncWaitHandle.WaitOne(500)) { return $false }
        $client.EndConnect($pending)
        return $true
    } catch { return $false }
    finally { $client.Dispose() }
}

function Open-AgisWindow([string]$Url, [int]$OwnedPid = 0) {
    $clientCandidates = @()
    if ($ClientPath) {
        if ([IO.Path]::IsPathRooted($ClientPath)) { $clientCandidates += $ClientPath }
        else { $clientCandidates += (Join-Path $projectRoot $ClientPath) }
    }
    $clientCandidates += (Join-Path $projectRoot 'dist-desktop\webview-client\AGIS.exe')
    $client = $clientCandidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
    if ($client) {
        $webViewProfile = Join-Path $projectRoot '.agis\webview2'
        $arguments = @(
            ('--url="' + $Url + '"'),
            ('--agis-user-data="' + $webViewProfile + '"'),
            ('--workspace="' + $projectRoot + '"')
        )
        if ($OwnedPid -gt 0) { $arguments += ('--owned-pid=' + $OwnedPid) }
        if ($SmokeDirectory) {
            $smoke = [IO.Path]::GetFullPath($SmokeDirectory)
            $arguments += ('--smoke-dir="' + $smoke + '"')
        }
        $processInfo = New-Object Diagnostics.ProcessStartInfo
        $processInfo.FileName = $client
        $processInfo.Arguments = $arguments -join ' '
        $processInfo.WorkingDirectory = $projectRoot
        $processInfo.UseShellExecute = $false
        $processInfo.CreateNoWindow = $true
        [Diagnostics.Process]::Start($processInfo) | Out-Null
        return
    }

    $candidates = @(
        "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
        "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
        "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
        "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
        "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
    )
    $browser = $candidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
    # This is the visible app window requested by the user; the service stays hidden.
    if ($browser) { Start-Process -FilePath $browser -ArgumentList "--app=$Url", '--window-size=1400,880' | Out-Null }
    else { Start-Process $Url | Out-Null }
}

try {
    $nodeCommand = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $nodeCommand) { throw 'Node.js 20+ is required. Install Node.js and restart this launcher.' }
    $nodeExe = $nodeCommand.Source
    $nodeVersion = & $nodeExe -p 'process.versions.node'
    if ($LASTEXITCODE -ne 0 -or [int]($nodeVersion.Split('.')[0]) -lt 20) { throw 'Node.js 20+ is required.' }

    Push-Location -LiteralPath $projectRoot
    try {
        if ($Demo) {
            & $nodeExe (Join-Path $projectRoot 'agis.mjs') demo
            if ($LASTEXITCODE -ne 0) { throw 'AGIS demo failed.' }
            exit 0
        }
        & $nodeExe (Join-Path $projectRoot 'agis.mjs') launch-check
        if ($LASTEXITCODE -ne 0) { throw 'AGIS configuration check failed. See the message above and .env.example.' }
    } finally { Pop-Location }

    $url = "http://127.0.0.1:$Port"
    $ownedPid = 0
    if (Test-LocalPort $Port) {
        if (-not (Test-AgisIdentity $url $projectRoot)) { throw "Port $Port is occupied; GET /api/identity did not confirm a compatible app=agis identity, protocol=1, build metadata and workspace=$projectRoot. Use -Port or stop the other application." }
        Write-Host "Reusing AGIS: $url"
    } else {
        $logDir = Join-Path $projectRoot '.agis'
        New-Item -ItemType Directory -Path $logDir -Force | Out-Null
        $stamp = [Guid]::NewGuid().ToString('N')
        $outLog = Join-Path $logDir "launch-$stamp.out.log"
        $errLog = Join-Path $logDir "launch-$stamp.err.log"
        # Quote the script path because Start-Process joins ArgumentList into a Windows command line.
        $service = Start-Process -FilePath $nodeExe -ArgumentList ('"' + (Join-Path $projectRoot 'agis.mjs') + '"'), 'web', '--no-open', '--port', $Port -WorkingDirectory $projectRoot -WindowStyle Hidden -RedirectStandardOutput $outLog -RedirectStandardError $errLog -PassThru
        $ready = $false
        $deadline = [DateTime]::UtcNow.AddSeconds(15)
        while ([DateTime]::UtcNow -lt $deadline) {
            if (Test-AgisIdentity $url $projectRoot) { $ready = $true; break }
            $service.Refresh()
            if ($service.HasExited) { break }
            Start-Sleep -Milliseconds 250
        }
        if (-not $ready) {
            # Stop only the process created by this invocation, never an existing listener.
            $service.Refresh()
            if (-not $service.HasExited) { Stop-Process -Id $service.Id -ErrorAction SilentlyContinue }
            throw "AGIS did not become ready (compatible app=agis identity, protocol=1, build metadata and workspace=$projectRoot required). Logs: $outLog ; $errLog"
        }
        $service.Refresh()
        if (-not $service.HasExited) {
            $ownedPid = $service.Id
            Set-Content -LiteralPath (Join-Path $logDir "web-$Port.pid") -Value $service.Id -Encoding ascii
        }
        Write-Host "AGIS ready: $url"
    }
    if (-not $NoOpen) { Open-AgisWindow $url $ownedPid }
    exit 0
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
