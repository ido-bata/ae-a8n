# install-windows.ps1  Emanaged install / verify / uninstall of the
# A8NReceiver plug-in on Windows (#729 Windows counterpart of
# install.sh, issue #761 transport).
#
# Placement: per-AE-version PluginInstallPath recorded in
# HKLM:\SOFTWARE\Adobe\After Effects\<ver>  Ee.g.
#   <AE install>\Support Files\Plug-ins\
# The shared MediaCore directory under Program Files is deliberately
# NOT a target: it needs elevation and separate owner approval (#729).
# Per-version dirs are user-writable on this host and scope the plug-in
# to exactly the installs listed.
#
# Conditions carried from install.sh: only A8NReceiver.* files are
# touched, deployed bytes are hash-verified against the artifact
# manifest, an existing .aex is replaced or removed only when it
# provably is one of ours, and nothing else in the directory  Eor any
# running After Effects  Eis disturbed.
#
# Usage:
#   install-windows.ps1 install    <build-outdir> [-AeVersion <key>] [-TargetDir <dir>]
#   install-windows.ps1 verify     [-AeVersion <key>] [-TargetDir <dir>]
#   install-windows.ps1 uninstall  [-AeVersion <key>] [-TargetDir <dir>]
#
# <build-outdir> is the directory receiver/build-windows.ps1 wrote:
#   A8NReceiver.aex               the plug-in binary
#   A8NReceiver.artifact.json     the manifest (executableSha256 etc.)
#
# -TargetDir exists for tests and staging; it replaces version
# discovery entirely. -AeVersion narrows discovery to one registry
# key (e.g. 27.0). A8N_INSTALL_SKIP_AE_CHECK=1 is a test hook for
# hosts where the census cannot run.
#
# Exit codes: 0 ok, 2 usage, 3 refused, 4 verify failed.
[CmdletBinding()]
param(
  [Parameter(Position = 0, Mandatory = $true)]
  [ValidateSet('install', 'verify', 'uninstall')]
  [string]$Command,
  [Parameter(Position = 1)]
  [string]$BuildDir,
  [string]$AeVersion,
  [string]$TargetDir
)

$ErrorActionPreference = 'Stop'
$NAME = 'A8NReceiver'
$PLUGIN = "$NAME.aex"
$MANIFEST = "$NAME.artifact.json"
$MARKER = "$NAME.ae-a8n.json"
$RETAINED_PREFIX = "$NAME.retained-"
$AE_REG_ROOT = 'HKLM:\SOFTWARE\Adobe\After Effects'

function Stop-Refused([string]$Message) {
  # Write-Error would throw under $ErrorActionPreference='Stop' before
  # the exit code is reached; write stderr directly instead.
  [Console]::Error.WriteLine("install-windows.ps1: REFUSED: $Message")
  exit 3
}

function Get-Sha256([string]$Path) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  $fs = [System.IO.File]::OpenRead($Path)
  try {
    return ([BitConverter]::ToString($sha.ComputeHash($fs))).Replace('-', '').ToLowerInvariant()
  } finally {
    $fs.Close()
    $sha.Dispose()
  }
}

function Get-ManifestSha([string]$Path) {
  # executableSha256 out of a manifest-shaped JSON file, or $null.
  try {
    $m = Get-Content -Raw -LiteralPath $Path | ConvertFrom-Json
    if ($null -ne $m.executableSha256) { return [string]$m.executableSha256 }
  } catch { }
  return $null
}

function Test-AeRunning {
  if ($env:A8N_INSTALL_SKIP_AE_CHECK -eq '1') { return $false }
  $procs = Get-CimInstance Win32_Process -Filter "Name='AfterFX.exe'" -ErrorAction SilentlyContinue
  return ($null -ne $procs -and @($procs).Count -gt 0)
}

function Get-TargetDirs {
  # The directories this command acts on. -TargetDir is the test
  # seam; otherwise every AE version key with a PluginInstallPath that
  # exists on disk, narrowed by -AeVersion.
  if (-not [string]::IsNullOrEmpty($TargetDir)) {
    if (-not (Test-Path -LiteralPath $TargetDir -PathType Container)) {
      Stop-Refused "target dir does not exist: $TargetDir"
    }
    return @($TargetDir)
  }
  if (-not (Test-Path $AE_REG_ROOT)) {
    Stop-Refused "no After Effects registry root at $AE_REG_ROOT"
  }
  $keys = Get-ChildItem $AE_REG_ROOT | Select-Object -ExpandProperty PSChildName
  if (-not [string]::IsNullOrEmpty($AeVersion)) {
    if ($keys -notcontains $AeVersion) {
      Stop-Refused "no After Effects version key '$AeVersion' under $AE_REG_ROOT (have: $($keys -join ', '))"
    }
    $keys = @($AeVersion)
  }
  $dirs = @()
  foreach ($k in $keys) {
    $pp = (Get-ItemProperty "$AE_REG_ROOT\$k" -ErrorAction SilentlyContinue).PluginInstallPath
    if ([string]::IsNullOrEmpty($pp)) { continue }
    if (-not (Test-Path -LiteralPath $pp -PathType Container)) { continue }
    $dirs += $pp
  }
  if ($dirs.Count -eq 0) {
    Stop-Refused "no usable PluginInstallPath found under $AE_REG_ROOT"
  }
  return $dirs
}

function Test-DirWritable([string]$Dir) {
  # Transient probe: create + delete a uniquely named file. A directory
  # that cannot take the probe cannot take the plug-in either.
  $probe = Join-Path $Dir (".a8n-probe-" + [guid]::NewGuid().ToString('N'))
  try {
    [System.IO.File]::WriteAllText($probe, '')
    Remove-Item -LiteralPath $probe -Force
    return $true
  } catch {
    return $false
  }
}

function Get-InstalledSha([string]$Dir) {
  $p = Join-Path $Dir $PLUGIN
  if (Test-Path -LiteralPath $p -PathType Leaf) { return Get-Sha256 $p }
  return $null
}

function Test-OursProof([string]$Dir, [string]$Sha, [string]$Want) {
  # Deployed sha is provably ours when it equals the manifest being
  # installed/verified, or the marker recorded at install time.
  if ([string]::IsNullOrEmpty($Sha)) { return $false }
  if ($Sha -eq $Want) { return $true }
  $marker = Join-Path $Dir $MARKER
  if (Test-Path -LiteralPath $marker -PathType Leaf) {
    return ((Get-ManifestSha $marker) -eq $Sha)
  }
  return $false
}

# ---------- argument checks ----------
if ($Command -eq 'install') {
  if ([string]::IsNullOrEmpty($BuildDir)) {
    Write-Error 'usage: install-windows.ps1 install <build-outdir> [-AeVersion <key>] [-TargetDir <dir>]'
    exit 2
  }
}

# ---------- install ----------
if ($Command -eq 'install') {
  $manifestPath = Join-Path $BuildDir $MANIFEST
  $pluginPath = Join-Path $BuildDir $PLUGIN
  if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
    Stop-Refused "no artifact manifest at $manifestPath  Ebuild with receiver/build-windows.ps1 first"
  }
  if (-not (Test-Path -LiteralPath $pluginPath -PathType Leaf)) {
    Stop-Refused "no plug-in binary at $pluginPath"
  }
  $m = Get-Content -Raw -LiteralPath $manifestPath | ConvertFrom-Json
  if ($m.os -ne 'windows') { Stop-Refused "artifact manifest os is '$($m.os)', not windows" }
  if ([string]::IsNullOrEmpty([string]$m.executableSha256)) { Stop-Refused 'artifact manifest has no executableSha256' }
  if ([int]$m.protocol -ne 1) { Stop-Refused "artifact manifest protocol is '$($m.protocol)', not 1" }
  $want = ([string]$m.executableSha256).ToLowerInvariant()
  $have = Get-Sha256 $pluginPath
  if ($have -ne $want) { Stop-Refused "build output hash mismatch: manifest $want, binary $have" }
  if (Test-AeRunning) { Stop-Refused 'an After Effects process is running  Equit AE before installing (#729: no update while loading)' }

  $targets = Get-TargetDirs
  # Preflight EVERY target before touching any: a refusal discovered
  # mid-write would leave the versions half-installed.
  foreach ($t in $targets) {
    if (-not (Test-DirWritable $t)) { Stop-Refused "target dir is not writable by this user: $t" }
    $cur = Get-InstalledSha $t
    if (-not [string]::IsNullOrEmpty($cur) -and -not (Test-OursProof $t $cur $want)) {
      Stop-Refused "existing $PLUGIN at $t is not provably ours (sha256 $cur)  Eleaving it untouched"
    }
  }

  # The marker is the manifest plus install provenance; it lives next
  # to the binary so the deployed .aex stays byte-identical. Written
  # once, without a BOM, for every target.
  $markerObj = $m | Add-Member -NotePropertyName installedAt -NotePropertyValue ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) -PassThru
  $markerJson = $markerObj | ConvertTo-Json -Depth 8 -Compress

  foreach ($t in $targets) {
    $dst = Join-Path $t $PLUGIN
    $cur = Get-InstalledSha $t
    if (-not [string]::IsNullOrEmpty($cur) -and $cur -ne $want) {
      # Preserve the pre-update artifact for restore (#729 condition):
      # the retained copy carries no .aex suffix so AE never scans it.
      Get-ChildItem -LiteralPath $t -Filter "$RETAINED_PREFIX*" -ErrorAction SilentlyContinue |
        Remove-Item -Force
      $short = $cur.Substring(0, 12)
      Move-Item -LiteralPath $dst -Destination (Join-Path $t "$RETAINED_PREFIX$short") -Force
    }
    # Stage beside the target and rename: same-volume move is atomic,
    # so AE never scans a half-written .aex.
    $stage = Join-Path $t (".$PLUGIN.tmp-" + [guid]::NewGuid().ToString('N'))
    Copy-Item -LiteralPath $pluginPath -Destination $stage
    if (Test-Path -LiteralPath $dst) { Remove-Item -LiteralPath $dst -Force }
    Move-Item -LiteralPath $stage -Destination $dst
    $got = Get-Sha256 $dst
    if ($got -ne $want) { Stop-Refused "post-install hash mismatch at $t (manifest $want, deployed $got)" }
    Copy-Item -LiteralPath $manifestPath -Destination (Join-Path $t $MANIFEST) -Force
    [System.IO.File]::WriteAllText((Join-Path $t $MARKER), $markerJson)
    Write-Output "installed $PLUGIN -> $t (sha256 $got)"
  }
  exit 0
}

# ---------- verify / uninstall ----------
$targets = Get-TargetDirs
if ($Command -eq 'uninstall' -and (Test-AeRunning)) {
  Stop-Refused 'an After Effects process is running  Equit AE before uninstalling'
}
$failed = $false
foreach ($t in $targets) {
  $dst = Join-Path $t $PLUGIN
  $cur = Get-InstalledSha $t
  if ($Command -eq 'verify') {
    if ([string]::IsNullOrEmpty($cur)) {
      Write-Output "verify: MISSING $dst"
      $failed = $true
      continue
    }
    $want = $null
    foreach ($f in @((Join-Path $t $MANIFEST), (Join-Path $t $MARKER))) {
      if (Test-Path -LiteralPath $f -PathType Leaf) {
        $want = Get-ManifestSha $f
        if (-not [string]::IsNullOrEmpty($want)) { break }
      }
    }
    if ([string]::IsNullOrEmpty($want)) {
      Write-Output "verify: deployed sha256 $cur  Eno manifest/marker to attest against"
      $failed = $true
      continue
    }
    $want = $want.ToLowerInvariant()
    if ($cur -ne $want) {
      Write-Output "verify: MISMATCH deployed $cur != manifest $want"
      $failed = $true
      continue
    }
    if (-not (Test-OursProof $t $cur $want)) {
      Write-Output "verify: FOREIGN binary (no marker, sha $cur)"
      $failed = $true
      continue
    }
    Write-Output "verify: OK $PLUGIN sha256 $cur ($t)"
    continue
  }

  # uninstall
  if ([string]::IsNullOrEmpty($cur)) {
    Write-Output "uninstall: nothing installed at $dst"
    continue
  }
  $want = $null
  foreach ($f in @((Join-Path $t $MANIFEST), (Join-Path $t $MARKER))) {
    if (Test-Path -LiteralPath $f -PathType Leaf) {
      $want = Get-ManifestSha $f
      if (-not [string]::IsNullOrEmpty($want)) { break }
    }
  }
  if ([string]::IsNullOrEmpty($want) -or -not (Test-OursProof $t $cur $want.ToLowerInvariant())) {
    Stop-Refused "deployed binary (sha256 $cur) at $t is not provably ours  Eleaving it untouched"
  }
  Remove-Item -LiteralPath $dst -Force
  Remove-Item -LiteralPath (Join-Path $t $MANIFEST) -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath (Join-Path $t $MARKER) -Force -ErrorAction SilentlyContinue
  Get-ChildItem -LiteralPath $t -Filter "$RETAINED_PREFIX*" -ErrorAction SilentlyContinue |
    Remove-Item -Force
  Write-Output "uninstalled $PLUGIN from $t"
}
if ($failed) { exit 4 }
exit 0
