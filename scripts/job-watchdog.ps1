# The only accepted input is a correlation ID, never a program, PID or file.
$ErrorActionPreference = 'Stop'
if ($args.Count -ne 2 -or $args[0] -cne '--win32-synthetic' -or
    $args[1] -cnotmatch '\A[0-9a-f]{32}\z') {
    [Console]::Error.WriteLine('BLOCKED: expected --win32-synthetic and a run ID')
    exit 2
}
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT -or
    -not [Environment]::Is64BitProcess) {
    [Console]::Error.WriteLine('BLOCKED: requires 64-bit Windows')
    exit 2
}

Add-Type -TypeDefinition ([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'job-boundary.cs')))
# No output or controller I/O until the owner closes all handles.
$result = [SyntheticJob]::Run()
$result | Add-Member -NotePropertyName runId -NotePropertyValue $args[1]
$result | ConvertTo-Json -Compress
