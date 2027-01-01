# install-windows.ps1 — managed install / verify / uninstall / restore of
# the A8NReceiver plug-in on Windows (#729 Windows counterpart of
# install.sh, issue #761 transport).
#
# Placement: per-AE-version PluginInstallPath recorded in
# HKLM:\SOFTWARE\Adobe\After Effects\<ver> — e.g.
#   <AE install>\Support Files\Plug-ins\
# The shared MediaCore directory under Program Files is deliberately
# NOT a target: it needs elevation and separate owner approval (#729).
# Per-version dirs are user-writable on this host and scope the plug-in
# to exactly the installs listed.
#
# Contract (#729 audit):
# - Only A8NReceiver.* files are touched. The deployed trio —
#   A8NReceiver.aex + A8NReceiver.artifact.json + A8NReceiver.ae-a8n.json
#   — is verified and replaced as a unit; sidecars are published before
#   the binary so attestation data is already correct when the .aex
#   lands. The .aex itself moves by same-volume rename
#   (MOVEFILE_REPLACE_EXISTING), so AE never scans a partial file.
# - An existing binary is replaced or removed only when it provably is
#   one of ours: its sha256 equals the incoming manifest, or a deployed
#   sidecar attests that sha. Anything else — foreign bytes, links,
#   junctions, unparseable sidecars, inconsistent trio — is refused
#   with every pre-existing byte untouched.
# - Pre-update binaries are preserved as
#   A8NReceiver.retained-<utc>-<sha12>-<rand> (no .aex suffix, so AE
#   never scans them) together with their sidecars; `restore` promotes
#   the newest provably-consistent retained generation back.
# - Retained artifacts are deleted (uninstall) only when their name
#   proves their content sha256 — never by wildcard.
# - Any After Effects census failure, an ambiguous target, a reparse
#   point on the path, or an AE process running refuses the command
#   before a single byte changes. A8N_INSTALL_SKIP_AE_CHECK=1 and the
#   other A8N_INSTALL_* stubs are honoured ONLY together with
#   -TargetDir (the test/staging seam) and are ignored on the official
#   registry placement. -TargetDir may not point at or inside an
#   official PluginInstallPath.
# - Mutating commands on the official placement require -AeVersion so
#   the target set is explicit; `verify` may omit it and reports every
#   discovered version.
#
# Usage:
#   install-windows.ps1 install    <build-outdir> [-AeVersion <key>] [-TargetDir <dir>]
#   install-windows.ps1 verify     [-AeVersion <key>] [-TargetDir <dir>]
#   install-windows.ps1 uninstall  [-AeVersion <key>] [-TargetDir <dir>]
#   install-windows.ps1 restore    [-AeVersion <key>] [-TargetDir <dir>]
#
# <build-outdir> is the directory receiver/build-windows.ps1 wrote:
#   A8NReceiver.aex               the plug-in binary
#   A8NReceiver.artifact.json     the manifest (executableSha256 etc.)
#
# Exit codes: 0 ok, 2 usage, 3 refused, 4 verify failed.
[CmdletBinding()]
param(
  [Parameter(Position = 0, Mandatory = $true)]
  [ValidateSet('install', 'verify', 'uninstall', 'restore')]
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
$usingTargetDir = -not [string]::IsNullOrEmpty($TargetDir)
# The registry root the official-placement checks compare against. The
# override exists so tests can simulate official dirs; it is honoured
# only on the -TargetDir seam and never redirects real discovery.
$effectiveRegRoot = $AE_REG_ROOT
if ($usingTargetDir -and -not [string]::IsNullOrEmpty($env:A8N_INSTALL_REG_ROOT)) {
  $effectiveRegRoot = $env:A8N_INSTALL_REG_ROOT
}

$script:moveFileEx = $null
function Move-FileReplace([string]$Source, [string]$Destination) {
  # Atomic same-volume replace (MOVEFILE_REPLACE_EXISTING |
  # MOVEFILE_WRITE_THROUGH). Falls back is impossible — staging lives
  # beside the target so the volume is always the same.
  if ($null -eq $script:moveFileEx) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class A8NMoveFile {
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool MoveFileEx(string lpExistingFileName,
                                       string lpNewFileName, int dwFlags);
}
'@
    $script:moveFileEx = $true
  }
  # MOVEFILE_REPLACE_EXISTING (0x1) | MOVEFILE_WRITE_THROUGH (0x8)
  if (-not [A8NMoveFile]::MoveFileEx($Source, $Destination, 0x9)) {
    $code = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    throw "MoveFileEx failed ($code): $Source -> $Destination"
  }
}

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

function Read-JsonFile([string]$Path) {
  try {
    return (Get-Content -Raw -LiteralPath $Path | ConvertFrom-Json)
  } catch {
    return $null
  }
}

function Get-ManifestSha([string]$Path) {
  # executableSha256 out of a manifest-shaped JSON file, or $null.
  $m = Read-JsonFile $Path
  if ($null -ne $m -and $null -ne $m.executableSha256) {
    return [string]$m.executableSha256
  }
  return $null
}

function Test-ManifestShape($m) {
  # The artifact manifest must carry the fields the contract pins:
  # identity (v/name), platform (os/arch), version, protocol and the
  # binary digest. Anything missing or wrong is not ours to deploy.
  if ($null -eq $m) { return $false }
  if ([string]$m.name -ne $NAME) { return $false }
  if ([string]$m.os -ne 'windows') { return $false }
  if ([string]$m.arch -ne 'x86_64') { return $false }
  if ([string]::IsNullOrEmpty([string]$m.pluginVersion)) { return $false }
  if ([int]$m.protocol -ne 1) { return $false }
  if ([string]$m.executableSha256 -notmatch '^[0-9a-fA-F]{64}$') { return $false }
  return $true
}

function Test-AeRunning {
  # Test stubs are honoured ONLY on the -TargetDir seam; on the
  # official placement the census always runs for real.
  if ($usingTargetDir) {
    if ($env:A8N_INSTALL_CENSUS_FAIL -eq '1') {
      Stop-Refused 'AE census failed; cannot prove no After Effects is running (A8N_INSTALL_CENSUS_FAIL stub)'
    }
    if ($env:A8N_INSTALL_SKIP_AE_CHECK -eq '1') { return $false }
  }
  try {
    $procs = @(Get-CimInstance Win32_Process -Filter "Name='AfterFX.exe'" -ErrorAction Stop)
  } catch {
    Stop-Refused "AE census failed; cannot prove no After Effects is running: $($_.Exception.Message)"
  }
  return ($procs.Count -gt 0)
}

function Assert-NoStubFailure([string]$Point) {
  # Deterministic mid-install failure injection for rollback tests.
  # Honoured ONLY on the -TargetDir seam.
  if ($usingTargetDir -and $env:A8N_INSTALL_FAIL_AFTER -eq $Point) {
    throw "stubbed install failure at $Point (A8N_INSTALL_FAIL_AFTER)"
  }
}

function Test-PathReparse([string]$Path) {
  # True when $Path or any ancestor is a reparse point (junction /
  # symlink). The managed names must resolve to real directories —
  # a link could silently redirect the seam or the target.
  $p = [System.IO.Path]::GetFullPath($Path)
  $chain = @()
  while (-not [string]::IsNullOrEmpty($p)) {
    $chain = @($p) + $chain
    $parent = [System.IO.Path]::GetDirectoryName($p)
    if ($parent -eq $p) { break }
    $p = $parent
  }
  foreach ($c in $chain) {
    if (Test-Path -LiteralPath $c) {
      $item = Get-Item -LiteralPath $c -Force
      if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        return $true
      }
    }
  }
  return $false
}

function Test-ManagedLeaf([string]$Path, [string]$What) {
  # A managed name that exists must be a plain file — a directory or a
  # link where the plug-in/sidecar belongs is not ours to touch.
  if (-not (Test-Path -LiteralPath $Path)) { return }
  $item = Get-Item -LiteralPath $Path -Force
  if ($item.PSIsContainer) {
    Stop-Refused "$What at $Path is a directory, not a file"
  }
  if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
    Stop-Refused "$What at $Path is a reparse point"
  }
}

function Get-OfficialDirs {
  # Registry-declared PluginInstallPath for every AE version key,
  # narrowed by -AeVersion. Used both for official targets and for the
  # -TargetDir seam guard.
  if (-not (Test-Path $effectiveRegRoot)) { return @() }
  $keys = Get-ChildItem $effectiveRegRoot | Select-Object -ExpandProperty PSChildName
  if (-not [string]::IsNullOrEmpty($AeVersion)) {
    if ($keys -notcontains $AeVersion) { return @() }
    $keys = @($AeVersion)
  }
  $dirs = @()
  foreach ($k in $keys) {
    $pp = (Get-ItemProperty "$effectiveRegRoot\$k" -ErrorAction SilentlyContinue).PluginInstallPath
    if ([string]::IsNullOrEmpty($pp)) { continue }
    if (Test-Path -LiteralPath $pp -PathType Container) { $dirs += (Resolve-FullPath $pp) }
  }
  return $dirs
}

function Resolve-FullPath([string]$Path) {
  return [System.IO.Path]::GetFullPath($Path).TrimEnd('\')
}

function Test-UnderAny([string]$Child, [string[]]$Parents) {
  $c = (Resolve-FullPath $Child) + '\'
  foreach ($p in $Parents) {
    $rp = (Resolve-FullPath $p) + '\'
    if ($c.StartsWith($rp, [System.StringComparison]::OrdinalIgnoreCase) -or
        $c.TrimEnd('\') -ieq $rp.TrimEnd('\')) {
      return $true
    }
  }
  return $false
}

function Get-TargetDirs {
  # The directories this command acts on. -TargetDir is the test seam:
  # it must not point at or inside an official PluginInstallPath, and
  # its path must be free of reparse points. Official placement comes
  # only from the registry; mutating commands require -AeVersion so the
  # target set is explicit.
  if ($usingTargetDir) {
    $resolved = Resolve-FullPath $TargetDir
    if (-not (Test-Path -LiteralPath $resolved -PathType Container)) {
      Stop-Refused "target dir does not exist: $TargetDir"
    }
    if (Test-PathReparse $resolved) {
      Stop-Refused "target dir path contains a reparse point: $resolved"
    }
    $official = Get-OfficialDirs
    if (Test-UnderAny $resolved $official) {
      Stop-Refused "-TargetDir may not point at or inside an official PluginInstallPath: $resolved"
    }
    return @($resolved)
  }
  if ($Command -ne 'verify' -and [string]::IsNullOrEmpty($AeVersion)) {
    Stop-Refused "$Command on the official placement requires -AeVersion so the target set is explicit"
  }
  if (-not (Test-Path $AE_REG_ROOT)) {
    Stop-Refused "no After Effects registry root at $AE_REG_ROOT"
  }
  $dirs = @(Get-OfficialDirs)
  if ($dirs.Count -eq 0) {
    if (-not [string]::IsNullOrEmpty($AeVersion)) {
      Stop-Refused "no usable PluginInstallPath for AE version '$AeVersion' under $AE_REG_ROOT"
    }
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

function Backup-Trio([string]$Dir, [string]$RollDir) {
  # Snapshot the live trio into $RollDir so a mid-command failure can
  # restore the exact prior bytes.
  foreach ($pair in @(@($PLUGIN, $PLUGIN), @($MANIFEST, $MANIFEST), @($MARKER, $MARKER))) {
    $src = Join-Path $Dir $pair[0]
    if (Test-Path -LiteralPath $src -PathType Leaf) {
      Copy-Item -LiteralPath $src -Destination (Join-Path $RollDir $pair[1])
    }
  }
}

function Restore-TrioBackup([string]$Dir, [string]$RollDir) {
  # Put the snapshot bytes back over whatever is live now.
  if (-not (Test-Path -LiteralPath $RollDir -PathType Container)) { return }
  foreach ($f in Get-ChildItem -LiteralPath $RollDir -File) {
    $live = Join-Path $Dir $f.Name
    if (Test-Path -LiteralPath $live) { Remove-Item -LiteralPath $live -Force -ErrorAction SilentlyContinue }
    Move-Item -LiteralPath $f.FullName -Destination $live -ErrorAction SilentlyContinue
  }
  Remove-Item -LiteralPath $RollDir -Recurse -Force -ErrorAction SilentlyContinue
}

function Move-RetainedBack([string]$Dir, [string]$RetainedBase, [string]$Dst) {
  # Undo Save-LiveTrioAsRetained: binary first, then its sidecars. When
  # the rollback snapshot already restored an identical live binary the
  # retained trio is a redundant copy of it — drop it instead.
  if ([string]::IsNullOrEmpty($RetainedBase)) { return }
  $rb = Join-Path $Dir $RetainedBase
  if ((Test-Path -LiteralPath $rb -PathType Leaf) -and
      (Test-Path -LiteralPath $Dst -PathType Leaf) -and
      ((Get-Sha256 $rb) -eq (Get-Sha256 $Dst))) {
    Remove-Item -LiteralPath $rb -Force -ErrorAction SilentlyContinue
    foreach ($pair in @(@("$RetainedBase.artifact.json"), @("$RetainedBase.ae-a8n.json"))) {
      $sp = Join-Path $Dir $pair[0]
      if (Test-Path -LiteralPath $sp -PathType Leaf) {
        Remove-Item -LiteralPath $sp -Force -ErrorAction SilentlyContinue
      }
    }
    return
  }
  if (Test-Path -LiteralPath $rb -PathType Leaf) {
    if (-not (Test-Path -LiteralPath $Dst)) {
      Move-Item -LiteralPath $rb -Destination $Dst -ErrorAction SilentlyContinue
    }
  }
  foreach ($pair in @(@("$RetainedBase.artifact.json", $MANIFEST), @("$RetainedBase.ae-a8n.json", $MARKER))) {
    $rp = Join-Path $Dir $pair[0]
    if (Test-Path -LiteralPath $rp -PathType Leaf) {
      $live = Join-Path $Dir $pair[1]
      if (-not (Test-Path -LiteralPath $live)) {
        Move-Item -LiteralPath $rp -Destination $live -ErrorAction SilentlyContinue
      }
    }
  }
}

function Save-LiveTrioAsRetained([string]$Dir) {
  # Move the live trio aside under one retained generation name —
  # binary plus both sidecars, no .aex suffix so AE never scans it.
  # Returns the retained base name, or $null when no binary exists.
  $aex = Join-Path $Dir $PLUGIN
  if (-not (Test-Path -LiteralPath $aex -PathType Leaf)) { return $null }
  $sha = Get-Sha256 $aex
  $stamp = [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssZ')
  $base = "$RETAINED_PREFIX$stamp-$($sha.Substring(0,12))-$([guid]::NewGuid().ToString('N').Substring(0,6))"
  if (Test-Path -LiteralPath (Join-Path $Dir $base)) {
    throw "retained name collision at ${Dir}: $base"
  }
  Move-Item -LiteralPath $aex -Destination (Join-Path $Dir $base)
  foreach ($pair in @(@($MANIFEST, "$base.artifact.json"), @($MARKER, "$base.ae-a8n.json"))) {
    $src = Join-Path $Dir $pair[0]
    if (Test-Path -LiteralPath $src -PathType Leaf) {
      Move-Item -LiteralPath $src -Destination (Join-Path $Dir $pair[1])
    }
  }
  return $base
}

function Get-InstalledSha([string]$Dir) {
  $p = Join-Path $Dir $PLUGIN
  if (Test-Path -LiteralPath $p -PathType Leaf) { return Get-Sha256 $p }
  return $null
}

function Get-SidecarSha([string]$Path) {
  # executableSha256 inside a deployed sidecar, lowercased, or $null.
  $s = Get-ManifestSha $Path
  if ($null -eq $s) { return $null }
  return $s.ToLowerInvariant()
}

function Get-TrioState([string]$Dir, [string]$Label) {
  # Inspect the managed trio as a unit. Returns a state object; refuses
  # on anything that is not a plain file or cannot be interpreted.
  $state = [ordered]@{
    Dir        = $Dir
    Aex        = $null   # sha256 of deployed binary, or $null when absent
    SidecarSha = @{}     # name -> executableSha256 it attests
    Ours       = $false  # deployed binary provably ours
  }
  $aexPath = Join-Path $Dir $PLUGIN
  $maniPath = Join-Path $Dir $MANIFEST
  $markPath = Join-Path $Dir $MARKER
  foreach ($pair in @(@($aexPath, 'binary'), @($maniPath, 'manifest'), @($markPath, 'marker'))) {
    Test-ManagedLeaf $pair[0] $pair[1]
  }
  if (Test-Path -LiteralPath $aexPath -PathType Leaf) {
    $state.Aex = Get-Sha256 $aexPath
  }
  foreach ($pair in @(@($maniPath, $MANIFEST), @($markPath, $MARKER))) {
    if (-not (Test-Path -LiteralPath $pair[0] -PathType Leaf)) { continue }
    $s = Get-SidecarSha $pair[0]
    if ($null -eq $s) {
      Stop-Refused "$Label has an unparseable or sha-less sidecar at $($pair[0]) — refusing to touch it"
    }
    $state.SidecarSha[$pair[1]] = $s
  }
  # Trio consistency: every present sidecar must attest the deployed
  # binary's sha. A sidecar attesting a different sha means the set is
  # inconsistent (partial update, foreign residue) — fail closed.
  foreach ($kv in $state.SidecarSha.GetEnumerator()) {
    if ($null -ne $state.Aex -and $kv.Value -ne $state.Aex) {
      Stop-Refused "$Label trio is inconsistent: $($kv.Key) attests $($kv.Value) but $PLUGIN is $($state.Aex)"
    }
    if ($null -eq $state.Aex) {
      Stop-Refused "$Label has sidecar $($kv.Key) but no $PLUGIN — ambiguous residue, refusing"
    }
  }
  if ($null -ne $state.Aex) {
    foreach ($kv in $state.SidecarSha.GetEnumerator()) {
      if ($kv.Value -eq $state.Aex) { $state.Ours = $true }
    }
  }
  return $state
}

function Test-OursProof([string]$Dir, [string]$Sha, [string]$Want, $State) {
  # Deployed sha is provably ours when it equals the manifest being
  # installed/verified, or a deployed sidecar attests that sha.
  if ([string]::IsNullOrEmpty($Sha)) { return $false }
  if ($Sha -eq $Want) { return $true }
  if ($null -ne $State -and $State.Ours) { return $true }
  return $false
}

# ---------- argument checks ----------
if ($Command -eq 'install') {
  if ([string]::IsNullOrEmpty($BuildDir)) {
    # Write-Error would throw under $ErrorActionPreference='Stop' before
    # the exit code is reached; write stderr directly instead.
    [Console]::Error.WriteLine('install-windows.ps1: usage: install <build-outdir> [-AeVersion <key>] [-TargetDir <dir>]')
    exit 2
  }
  if ($usingTargetDir -and -not (Test-Path -LiteralPath $BuildDir -PathType Container)) {
    Stop-Refused "build dir does not exist: $BuildDir"
  }
}

# ---------- install ----------
if ($Command -eq 'install') {
  $manifestPath = Join-Path $BuildDir $MANIFEST
  $pluginPath = Join-Path $BuildDir $PLUGIN
  if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
    Stop-Refused "no artifact manifest at $manifestPath — build with receiver/build-windows.ps1 first"
  }
  if (-not (Test-Path -LiteralPath $pluginPath -PathType Leaf)) {
    Stop-Refused "no plug-in binary at $pluginPath"
  }
  Test-ManagedLeaf $manifestPath 'build manifest'
  Test-ManagedLeaf $pluginPath 'build binary'
  $m = Read-JsonFile $manifestPath
  if (-not (Test-ManifestShape $m)) {
    Stop-Refused "artifact manifest at $manifestPath is missing or has invalid fields (name/os/arch/pluginVersion/protocol/executableSha256)"
  }
  $want = ([string]$m.executableSha256).ToLowerInvariant()
  $have = Get-Sha256 $pluginPath
  if ($have -ne $want) { Stop-Refused "build output hash mismatch: manifest $want, binary $have" }

  $targets = Get-TargetDirs
  if (Test-AeRunning) { Stop-Refused 'an After Effects process is running — quit AE before installing (#729: no update while loading)' }
  # Preflight EVERY target before touching any: a refusal discovered
  # mid-write would leave the versions half-installed. The trio state
  # is read here so per-target mutation only ever sees validated dirs.
  $states = @{}
  foreach ($t in $targets) {
    if (-not (Test-DirWritable $t)) { Stop-Refused "target dir is not writable by this user: $t" }
    if (Test-PathReparse $t) { Stop-Refused "target dir path contains a reparse point: $t" }
    $states[$t] = Get-TrioState $t 'target'
    $cur = $states[$t].Aex
    if (-not [string]::IsNullOrEmpty($cur) -and -not (Test-OursProof $t $cur $want $states[$t])) {
      Stop-Refused "existing $PLUGIN at $t is not provably ours (sha256 $cur) — leaving it untouched"
    }
  }

  # The marker is the manifest plus install provenance; it lives next
  # to the binary so the deployed .aex stays byte-identical.
  $markerObj = $m | Add-Member -NotePropertyName installedAt -NotePropertyValue ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) -PassThru
  $markerJson = $markerObj | ConvertTo-Json -Depth 8 -Compress

  foreach ($t in $targets) {
    # Re-check the census immediately before mutating this target: an
    # AE that started during preflight must not meet a half-written
    # trio. Residual race (AE starting inside the rename window) is
    # covered by same-volume atomic .aex publish.
    if (Test-AeRunning) { Stop-Refused "an After Effects process started during install — refusing to touch $t" }
    $state = $states[$t]
    $dst = Join-Path $t $PLUGIN
    $maniDst = Join-Path $t $MANIFEST
    $markDst = Join-Path $t $MARKER
    $cur = $state.Aex
    $rollbackDir = Join-Path $t (".a8n-rollback-" + [guid]::NewGuid().ToString('N'))
    $published = @()
    $staged = @()
    $retainedBase = $null
    try {
      New-Item -ItemType Directory -Path $rollbackDir | Out-Null
      # Snapshot the existing trio so any mid-install failure restores
      # the exact prior bytes.
      Backup-Trio $t $rollbackDir
      if (-not [string]::IsNullOrEmpty($cur) -and $cur -ne $want) {
        # Preserve the pre-update generation for restore (#729
        # condition): binary + both sidecars under one retained name,
        # no .aex suffix so AE never scans it.
        $retainedBase = Save-LiveTrioAsRetained $t
      }
      # Stage all three beside the target (same volume), then publish
      # sidecars first and the binary last.
      $stageAex = Join-Path $t (".$PLUGIN.stage-" + [guid]::NewGuid().ToString('N'))
      $stageMan = Join-Path $t (".$MANIFEST.stage-" + [guid]::NewGuid().ToString('N'))
      $stageMrk = Join-Path $t (".$MARKER.stage-" + [guid]::NewGuid().ToString('N'))
      Copy-Item -LiteralPath $pluginPath -Destination $stageAex
      Copy-Item -LiteralPath $manifestPath -Destination $stageMan
      [System.IO.File]::WriteAllText($stageMrk, $markerJson)
      $staged = @($stageAex, $stageMan, $stageMrk)
      Move-FileReplace $stageMan $maniDst
      $published += $maniDst
      Assert-NoStubFailure 'after-manifest'
      Move-FileReplace $stageMrk $markDst
      $published += $markDst
      Assert-NoStubFailure 'after-marker'
      Move-FileReplace $stageAex $dst
      $published += $dst
      Assert-NoStubFailure 'post-aex'
      $staged = @()
      $got = Get-Sha256 $dst
      if ($got -ne $want) { throw "post-install hash mismatch (manifest $want, deployed $got)" }
      # Rollback snapshot no longer needed.
      Remove-Item -LiteralPath $rollbackDir -Recurse -Force
      Write-Output "installed $PLUGIN -> $t (sha256 $got)"
    } catch {
      $err = $_.Exception.Message
      # Best-effort rollback: remove what we published and staged,
      # restore the snapshot, then move the retained trio back only
      # where the snapshot did not already restore a live file.
      foreach ($p in $published) {
        if (Test-Path -LiteralPath $p -PathType Leaf) { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }
      }
      foreach ($s in $staged) {
        if (Test-Path -LiteralPath $s -PathType Leaf) { Remove-Item -LiteralPath $s -Force -ErrorAction SilentlyContinue }
      }
      Restore-TrioBackup $t $rollbackDir
      Move-RetainedBack $t $retainedBase $dst
      Stop-Refused "install failed at $t and was rolled back: $err"
    }
  }
  exit 0
}

# ---------- verify / uninstall / restore ----------
$targets = Get-TargetDirs
if ($Command -ne 'verify' -and (Test-AeRunning)) {
  Stop-Refused "an After Effects process is running — quit AE before $Command"
}
$failed = $false
foreach ($t in $targets) {
  if ($Command -ne 'verify' -and (Test-PathReparse $t)) {
    Stop-Refused "target dir path contains a reparse point: $t"
  }
  # Re-check the census per target: an AE that started after the
  # global check must not meet a mutating command mid-target.
  if ($Command -ne 'verify' -and (Test-AeRunning)) {
    Stop-Refused "an After Effects process is running — refusing to touch $t"
  }
  $dst = Join-Path $t $PLUGIN
  $state = Get-TrioState $t 'target'
  $cur = $state.Aex
  $maniPath = Join-Path $t $MANIFEST
  $markPath = Join-Path $t $MARKER

  if ($Command -eq 'verify') {
    if ([string]::IsNullOrEmpty($cur)) {
      Write-Output "verify: MISSING $dst"
      $failed = $true
      continue
    }
    # The trio is verified as a unit: binary plus BOTH sidecars must be
    # present and attest the deployed sha.
    $complete = $state.SidecarSha.Contains($MANIFEST) -and
      $state.SidecarSha.Contains($MARKER)
    if (-not $state.Ours -or -not $complete) {
      Write-Output "verify: INCOMPLETE/FOREIGN trio at $t (binary sha256 $cur; sidecars: $($state.SidecarSha.Keys -join ','))"
      $failed = $true
      continue
    }
    Write-Output "verify: OK $PLUGIN sha256 $cur ($t)"
    continue
  }

  if ($Command -eq 'restore') {
    # Retained generations are named
    # <prefix><utc>-<sha12>-<rand6>; the binary carries no extension
    # (AE never scans it) and its sidecars share the base name. Newest
    # stamp sorts first. A generation is a restore candidate only when
    # its trio is internally consistent: binary sha256 == both
    # sidecars' executableSha256 == the sha12 in the name.
    $bases = @(
      Get-ChildItem -LiteralPath $t -File -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match "^$([regex]::Escape($RETAINED_PREFIX))\d{8}T\d{6}Z-[0-9a-f]{12}-[0-9a-f]{6}$" } |
        ForEach-Object { $_.Name } | Sort-Object -Descending
    )
    $chosen = $null
    foreach ($base in $bases) {
      $ra = Join-Path $t $base
      $rm = Join-Path $t "$base.artifact.json"
      $rk = Join-Path $t "$base.ae-a8n.json"
      if (-not (Test-Path -LiteralPath $rm -PathType Leaf) -or
          -not (Test-Path -LiteralPath $rk -PathType Leaf)) { continue }
      Test-ManagedLeaf $ra 'retained binary'
      Test-ManagedLeaf $rm 'retained manifest'
      Test-ManagedLeaf $rk 'retained marker'
      $nameSha = ($base -split '-')[-2]
      $rSha = Get-Sha256 $ra
      $rWant = Get-SidecarSha $rm
      if ($null -eq $rWant -or $rSha.Substring(0, 12) -ne $nameSha -or
          $rSha -ne $rWant -or (Get-SidecarSha $rk) -ne $rWant) { continue }
      $chosen = @{ Base = $base; Sha = $rSha }
      break
    }
    if ($null -eq $chosen) {
      Write-Output "restore: no provably-consistent retained generation at $t"
      $failed = $true
      continue
    }
    if (-not [string]::IsNullOrEmpty($cur) -and -not $state.Ours) {
      Stop-Refused "live $PLUGIN at $t is not provably ours — refusing to overwrite it for restore"
    }
    $rollbackDir = Join-Path $t (".a8n-rollback-" + [guid]::NewGuid().ToString('N'))
    $published = @()
    $staged = @()
    $retainedBase = $null
    try {
      New-Item -ItemType Directory -Path $rollbackDir | Out-Null
      Backup-Trio $t $rollbackDir
      # The live trio — when provably ours — is itself retained under a
      # new generation name so restore stays reversible.
      if (-not [string]::IsNullOrEmpty($cur)) {
        $retainedBase = Save-LiveTrioAsRetained $t
      }
      # Stage the retained trio beside the target, then publish in the
      # same sidecars-first order as install.
      $rb = Join-Path $t $chosen.Base
      $rm = Join-Path $t "$($chosen.Base).artifact.json"
      $rk = Join-Path $t "$($chosen.Base).ae-a8n.json"
      $stageAex = Join-Path $t (".$PLUGIN.stage-" + [guid]::NewGuid().ToString('N'))
      $stageMan = Join-Path $t (".$MANIFEST.stage-" + [guid]::NewGuid().ToString('N'))
      $stageMrk = Join-Path $t (".$MARKER.stage-" + [guid]::NewGuid().ToString('N'))
      Copy-Item -LiteralPath $rb -Destination $stageAex
      Copy-Item -LiteralPath $rm -Destination $stageMan
      Copy-Item -LiteralPath $rk -Destination $stageMrk
      $staged = @($stageAex, $stageMan, $stageMrk)
      Move-FileReplace $stageMan $maniPath
      $published += $maniPath
      Move-FileReplace $stageMrk $markPath
      $published += $markPath
      Move-FileReplace $stageAex $dst
      $published += $dst
      $staged = @()
      $got = Get-Sha256 $dst
      if ($got -ne $chosen.Sha) {
        throw "restore hash mismatch at $t (expected $($chosen.Sha), got $got)"
      }
      Remove-Item -LiteralPath $rollbackDir -Recurse -Force
      Write-Output "restored $PLUGIN -> $t (sha256 $got, from $($chosen.Base))"
    } catch {
      $err = $_.Exception.Message
      foreach ($p in $published) {
        if (Test-Path -LiteralPath $p -PathType Leaf) { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }
      }
      foreach ($s in $staged) {
        if (Test-Path -LiteralPath $s -PathType Leaf) { Remove-Item -LiteralPath $s -Force -ErrorAction SilentlyContinue }
      }
      Restore-TrioBackup $t $rollbackDir
      Move-RetainedBack $t $retainedBase $dst
      Stop-Refused "restore failed at $t and was rolled back: $err"
    }
    continue
  }

  # uninstall
  if ([string]::IsNullOrEmpty($cur)) {
    # No binary: sidecars or retained residue without a binary is
    # ambiguous — report and refuse rather than deleting unproven files.
    $residue = @()
    foreach ($n in @($MANIFEST, $MARKER)) {
      if (Test-Path -LiteralPath (Join-Path $t $n) -PathType Leaf) { $residue += $n }
    }
    $retained = @(Get-ChildItem -LiteralPath $t -File -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -like "$RETAINED_PREFIX*" })
    if ($residue.Count -gt 0 -or $retained.Count -gt 0) {
      Write-Output "uninstall: no $PLUGIN at $t but unproven residue exists ($($residue + $retained.Name -join ', ')) — leaving untouched"
      $failed = $true
      continue
    }
    Write-Output "uninstall: nothing installed at $dst"
    continue
  }
  if (-not $state.Ours) {
    Stop-Refused "deployed binary (sha256 $cur) at $t is not provably ours — leaving it and its sidecars untouched"
  }
  # Remove the live trio, then retained generations only when provable:
  # the file name must carry the sha256 prefix its content actually
  # has, and a retained sidecar is removed only when it attests that
  # same sha. Anything else stays — unproven files are never deleted.
  Remove-Item -LiteralPath $dst -Force
  Remove-Item -LiteralPath $maniPath -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $markPath -Force -ErrorAction SilentlyContinue
  Get-ChildItem -LiteralPath $t -File -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -like "$RETAINED_PREFIX*" } |
    ForEach-Object {
      $n = $_.Name
      $claimed = $null
      if ($n -match "^$([regex]::Escape($RETAINED_PREFIX))\d{8}T\d{6}Z-[0-9a-f]{12}-[0-9a-f]{6}$") {
        $claimed = ($n -split '-')[-2]
      } elseif ($n -match "^$([regex]::Escape($RETAINED_PREFIX))([0-9a-f]{12})$") {
        # Legacy retained-<sha12> name from earlier script versions.
        $claimed = $Matches[1]
      }
      if ($null -eq $claimed) { return }  # sidecars & unknown names
      $contentSha = Get-Sha256 $_.FullName
      if ($contentSha.Substring(0, 12) -ne $claimed) { return }
      $sidecars = @()
      foreach ($suf in @('.artifact.json', '.ae-a8n.json')) {
        $sp = Join-Path $t "$n$suf"
        if ((Test-Path -LiteralPath $sp -PathType Leaf) -and
            ((Get-SidecarSha $sp) -eq $contentSha)) {
          $sidecars += $sp
        }
      }
      foreach ($sp in $sidecars) { Remove-Item -LiteralPath $sp -Force }
      Remove-Item -LiteralPath $_.FullName -Force
    }
  Write-Output "uninstalled $PLUGIN from $t"
}
if ($failed) { exit 4 }
exit 0
