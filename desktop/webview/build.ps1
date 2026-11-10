[CmdletBinding()]
param(
    [string]$OutputDirectory,
    [string]$SdkPath = $env:WEBVIEW2_SDK_PATH,
    [string]$NuGetPackagePath
)

$ErrorActionPreference = 'Stop'
$projectRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
if (-not $OutputDirectory) {
    $OutputDirectory = Join-Path $projectRoot 'dist-desktop\webview-client'
}
$OutputDirectory = [IO.Path]::GetFullPath($OutputDirectory)

$sdkVersion = '1.0.3485.44'
$packageSha256 = 'BC09150B179246AC90189649B13BE8E6B11B3AC200E817E18DF106E1F3CF489E'
$cacheRoot = Join-Path $projectRoot 'desktop\.cache\webview2'
$extractedRoot = Join-Path $cacheRoot "sdk-$sdkVersion"

function Get-Sha256([string]$Path) {
    $stream = [IO.File]::OpenRead($Path)
    try {
        $sha = [Security.Cryptography.SHA256]::Create()
        try {
            return ([BitConverter]::ToString($sha.ComputeHash($stream))).Replace('-', '')
        } finally {
            $sha.Dispose()
        }
    } finally {
        $stream.Dispose()
    }
}

function Test-Sdk([string]$Path) {
    return (Test-Path -LiteralPath (Join-Path $Path 'lib\net462\Microsoft.Web.WebView2.Core.dll')) -and
        (Test-Path -LiteralPath (Join-Path $Path 'lib\net462\Microsoft.Web.WebView2.WinForms.dll')) -and
        (Test-Path -LiteralPath (Join-Path $Path 'build\native\x64\WebView2Loader.dll'))
}

if ($SdkPath) {
    $SdkPath = [IO.Path]::GetFullPath($SdkPath)
    if (-not (Test-Sdk $SdkPath)) {
        throw "WebView2 SDK is incomplete: $SdkPath"
    }
} elseif (Test-Sdk $extractedRoot) {
    $SdkPath = $extractedRoot
} else {
    New-Item -ItemType Directory -Path $cacheRoot -Force | Out-Null
    $packagePath = $NuGetPackagePath
    if (-not $packagePath) {
        $packagePath = Join-Path $cacheRoot "microsoft.web.webview2.$sdkVersion.nupkg"
    }
    $packagePath = [IO.Path]::GetFullPath($packagePath)
    if (-not (Test-Path -LiteralPath $packagePath)) {
        Invoke-WebRequest -UseBasicParsing `
            -Uri "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$sdkVersion/microsoft.web.webview2.$sdkVersion.nupkg" `
            -OutFile $packagePath
    }
    $actualHash = Get-Sha256 $packagePath
    if ($actualHash -ne $packageSha256) {
        throw "WebView2 SDK checksum mismatch: $actualHash"
    }
    if (Test-Path -LiteralPath $extractedRoot) {
        throw "Incomplete WebView2 SDK cache exists: $extractedRoot"
    }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory($packagePath, $extractedRoot)
    $SdkPath = $extractedRoot
}

New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
$assemblyNames = @(
    'Microsoft.Web.WebView2.Core.dll',
    'Microsoft.Web.WebView2.WinForms.dll'
)
foreach ($name in $assemblyNames) {
    Copy-Item -LiteralPath (Join-Path $SdkPath "lib\net462\$name") -Destination (Join-Path $OutputDirectory $name) -Force
}
Copy-Item -LiteralPath (Join-Path $SdkPath 'build\native\x64\WebView2Loader.dll') -Destination (Join-Path $OutputDirectory 'WebView2Loader.dll') -Force
$license = Join-Path $SdkPath 'LICENSE.txt'
if (Test-Path -LiteralPath $license) {
    Copy-Item -LiteralPath $license -Destination (Join-Path $OutputDirectory 'WEBVIEW2.LICENSE.txt') -Force
}

$cscCandidates = @(
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
)
$csc = $cscCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $csc) {
    throw 'C# compiler was not found. Enable .NET Framework 4.x on Windows.'
}

$frameworkRoots = @(
    'C:\Program Files (x86)\Reference Assemblies\Microsoft\Framework\.NETFramework\v4.8',
    'C:\Program Files (x86)\Reference Assemblies\Microsoft\Framework\.NETFramework\v4.7.2',
    'C:\Program Files (x86)\Reference Assemblies\Microsoft\Framework\.NETFramework\v4.7.1',
    'C:\Program Files (x86)\Reference Assemblies\Microsoft\Framework\.NETFramework\v4.7',
    'C:\Windows\Microsoft.NET\Framework64\v4.0.30319'
)
$frameworkRoot = $frameworkRoots | Where-Object {
    (Test-Path -LiteralPath (Join-Path $_ 'System.Windows.Forms.dll')) -and
    (Test-Path -LiteralPath (Join-Path $_ 'System.Web.Extensions.dll'))
} | Select-Object -First 1
if (-not $frameworkRoot) {
    throw '.NET Framework reference assemblies were not found.'
}

$source = Join-Path $PSScriptRoot 'AGIS.WebView2.cs'
$executable = Join-Path $OutputDirectory 'AGIS.exe'
$references = @(
    'System.dll',
    'System.Core.dll',
    'System.Drawing.dll',
    'System.Windows.Forms.dll',
    'System.Web.Extensions.dll'
) | ForEach-Object { '/reference:' + (Join-Path $frameworkRoot $_) }
$references += '/reference:' + (Join-Path $OutputDirectory 'Microsoft.Web.WebView2.Core.dll')
$references += '/reference:' + (Join-Path $OutputDirectory 'Microsoft.Web.WebView2.WinForms.dll')

$compilerArguments = @(
    '/nologo',
    '/target:winexe',
    '/platform:x64',
    '/optimize+',
    '/codepage:65001',
    ('/out:' + $executable)
) + $references + @($source)
$compilerOutput = & $csc $compilerArguments 2>&1
if ($LASTEXITCODE -ne 0) {
    throw ($compilerOutput -join [Environment]::NewLine)
}

$files = Get-ChildItem -LiteralPath $OutputDirectory -File | Sort-Object Name
$manifest = @{
    generatedAt = [DateTime]::UtcNow.ToString('o')
    webView2Sdk = $sdkVersion
    files = @{}
}
foreach ($file in $files) {
    $manifest.files[$file.Name] = (Get-Sha256 $file.FullName).ToLowerInvariant()
}
Add-Type -AssemblyName System.Web.Extensions
$manifestJson = (New-Object System.Web.Script.Serialization.JavaScriptSerializer).Serialize($manifest)
[IO.File]::WriteAllText(
    (Join-Path $OutputDirectory 'manifest.json'),
    $manifestJson,
    (New-Object Text.UTF8Encoding($false))
)

Write-Host "Built $executable"
