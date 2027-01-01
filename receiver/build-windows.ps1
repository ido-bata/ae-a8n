# build-windows.ps1 — build the ae-a8n A8NReceiver AEGP plug-in on
# Windows into an .aex binary (Issue #729).
#
# Mirrors build.sh's contract: compile the shared receiver sources,
# run the SDK's PiPL pipeline (cl /EP -> PiPLTool -> cl /EP -> .rc ->
# .res), link a DynamicLibrary named A8NReceiver.aex, and emit
# A8NReceiver.artifact.json binding version/arch to the binary SHA-256.
#
# This proves the *build/artifact* path only: plug-in load and
# execution inside After Effects remain UNVERIFIED until a real-AE
# session (see specs/in-ae-receiver.md).
#
# Usage:
#   $env:AE_SDK_ROOT = 'C:\path\to\AeSDK'
#   .\build-windows.ps1 [-Arch x64|arm64] [-OutDir <dir>]
[CmdletBinding()]
param(
    [ValidateSet('x64', 'arm64')]
    [string]$Arch = 'x64',
    [string]$OutDir = ''
)

$ErrorActionPreference = 'Stop'

$sdkRoot = if ($env:AE_SDK_ROOT) { $env:AE_SDK_ROOT } else { '' }
if (-not $sdkRoot) {
    Write-Error 'AE_SDK_ROOT is not set - point it at the local AE SDK root (the directory containing Examples/)'
    exit 2
}
$headers = Join-Path $sdkRoot 'Examples\Headers'
if (-not (Test-Path (Join-Path $headers 'AE_GeneralPlug.h'))) {
    Write-Error "$sdkRoot does not look like an AE SDK root (no Examples/Headers/AE_GeneralPlug.h)"
    exit 2
}
$piplTool = Join-Path $sdkRoot 'Examples\Resources\PiPLtool.exe'
if (-not (Test-Path $piplTool)) {
    Write-Error "PiPLtool.exe not found at $piplTool"
    exit 2
}

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $OutDir) { $OutDir = Join-Path $here 'build' }
$name = 'A8NReceiver'
$work = Join-Path $OutDir '.build-work'
New-Item -ItemType Directory -Force -Path $work | Out-Null

# Locate MSVC through vswhere (VS 2022 BuildTools/Community/Pro).
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
if (-not (Test-Path $vswhere)) {
    Write-Error "vswhere.exe not found at $vswhere - install Visual Studio 2022 C++ tools"
    exit 2
}
$vsPath = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $vsPath) {
    Write-Error 'No Visual Studio installation with the C++ toolset was found'
    exit 2
}
$vcvars = if ($Arch -eq 'arm64') {
    Join-Path $vsPath 'VC\Auxiliary\Build\vcvarsamd64_arm64.bat'
} else {
    Join-Path $vsPath 'VC\Auxiliary\Build\vcvars64.bat'
}
if (-not (Test-Path $vcvars)) {
    Write-Error "vcvars not found at $vcvars"
    exit 2
}

# Build identity, same contract as build.sh: version from package.json,
# arch tag the heartbeat reports, git sha as buildId.
$pkgVersion = (Get-Content (Join-Path $here '..\package.json') -Raw | ConvertFrom-Json).version
if (-not $pkgVersion) { $pkgVersion = '0.0.0-dev' }
$buildId = (git -C $here rev-parse --short HEAD 2>$null)
if (-not $buildId) { $buildId = 'unknown' }
$buildArch = if ($Arch -eq 'arm64') { 'arm64' } else { 'x86_64' }
$identityHeader = @"
#ifndef RX_BUILD_IDENTITY_GENERATED_H
#define RX_BUILD_IDENTITY_GENERATED_H
#define RX_PLUGIN_VERSION "$pkgVersion"
#define RX_PROTOCOL_VERSION 1
#define RX_BUILD_ARCH "$buildArch"
#define RX_BUILD_ID "$buildId"
#endif
"@
Set-Content -Path (Join-Path $work 'build_identity.h') -Value $identityHeader -NoNewline -Encoding ascii

# One cmd script runs the whole toolchain inside the vcvars
# environment: the SDK PiPL pipeline needs cl for /EP, so nothing
# compiler-related may run before vcvars loads.
$sources = @(
    'src\receiver.cpp',
    'src\channel\receiver_state.cpp',
    'src\channel\receiver_support.cpp',
    'src\channel\receiver_json.cpp',
    'src\channel\receiver_sha256.cpp',
    'src\channel\receiver_suites.cpp',
    'src\intake\receiver_job.cpp'
)
$compileLines = foreach ($src in $sources) {
    $obj = Join-Path $work (([IO.Path]::GetFileNameWithoutExtension($src)) + '.obj')
    "cl /nologo /c /EHsc /std:c++17 /O2 /W3 /utf-8 /D MSWindows /D WIN32 /D _WINDOWS /I `"$work`" /I `"$here\src`" /I `"$headers`" /I `"$headers\SP`" `"$here\$src`" /Fo`"$obj`" || exit /b 1"
}
$objects = ($sources | ForEach-Object { '"' + (Join-Path $work (([IO.Path]::GetFileNameWithoutExtension($_)) + '.obj')) + '"' }) -join ' '
$piplRr = Join-Path $work 'PiPL.rr'
$piplRrc = Join-Path $work 'PiPL.rrc'
$rcFile = Join-Path $work 'A8NReceiver.rc'
$resFile = Join-Path $work 'A8NReceiver.res'
$aex = Join-Path $OutDir "$name.aex"

$buildCmd = Join-Path $work 'build.cmd'
@"
@echo off
cl /nologo /I "$headers" /EP "$here\PiPL.r" > "$piplRr" || exit /b 1
"$piplTool" "$piplRr" "$piplRrc" || exit /b 1
cl /nologo /D MSWindows /EP "$piplRrc" > "$rcFile" || exit /b 1
rc /nologo /fo "$resFile" "$rcFile" || exit /b 1
$($compileLines -join "`r`n")
link /nologo /DLL /OUT:"$aex" $objects "$resFile" bcrypt.lib advapi32.lib || exit /b 1
"@ | Set-Content -Path $buildCmd -Encoding ascii

Write-Host "=== compiling $name ($buildArch, MSVC) ==="
# cl/rc/link write progress to stderr; native stderr must not trip
# ErrorActionPreference — the exit code is the verdict.
$ErrorActionPreference = 'Continue'
& cmd /c "call `"$vcvars`" >nul 2>&1 && `"$buildCmd`""
$buildRc = $LASTEXITCODE
$ErrorActionPreference = 'Stop'
if ($buildRc -ne 0) { Write-Error "MSVC build failed - rerun $buildCmd inside a vcvars prompt for full output"; exit 1 }

$sha256 = [System.Security.Cryptography.SHA256]::Create()
$fs = [IO.File]::OpenRead($aex)
try {
    $exeSha = -join ($sha256.ComputeHash($fs) | ForEach-Object { $_.ToString('x2') })
} finally {
    $fs.Close()
    $sha256.Dispose()
}
$exeSha | Set-Content -Path (Join-Path $OutDir "$name.sha256") -NoNewline -Encoding ascii
$builtAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$manifest = @"
{"v":1,"name":"$name","os":"windows","arch":"$buildArch","pluginVersion":"$pkgVersion","buildId":"$buildId","protocol":1,"executableSha256":"$exeSha","builtAt":$builtAt}
"@
Set-Content -Path (Join-Path $OutDir "$name.artifact.json") -Value $manifest -NoNewline -Encoding ascii

Write-Host "=== $name.aex built: $aex ==="
Write-Host "=== artifact manifest: $(Join-Path $OutDir "$name.artifact.json") ==="
