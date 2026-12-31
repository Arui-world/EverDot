# Only run on a designated disposable Windows 11 test desktop with synthetic data.
# This is a UIA capability probe, not the device adapter.
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSEdition -ne 'Desktop' -or -not [Environment]::Is64BitProcess -or
    [int](Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').CurrentBuild -lt 22000) {
    throw 'Requires 64-bit Windows PowerShell 5.1 on Windows 11'
}
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$script:fixtures = @()
function New-V01Window {
    $id = [guid]::NewGuid()
    $dir = Join-Path ([IO.Path]::GetTempPath()) ("everdot-v01-" + $id)
    New-Item -ItemType Directory -Path $dir | Out-Null
    $program = Join-Path $PSScriptRoot 'ui-application.ps1'
    $child = Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList @(
        '-NoProfile', '-NonInteractive', '-STA', '-File', ('"' + $program + '"'), '-Instance', $id.ToString()
    ) -PassThru
    $record = [pscustomobject]@{Id=$id; Dir=$dir; Child=$child; Handle=[IntPtr]::Zero; Stopped=$false}
    $script:fixtures += $record
    $start = [Diagnostics.Stopwatch]::StartNew()
    $ready = Join-Path $dir 'handle'
    while (-not [IO.File]::Exists($ready)) {
        if ($child.HasExited -or $start.ElapsedMilliseconds -gt 15000) { throw 'fixture startup failed' }
        Start-Sleep -Milliseconds 50
    }
    $record.Handle = [IntPtr]::new([long][IO.File]::ReadAllText($ready))
    if ($record.Handle -eq [IntPtr]::Zero) { throw 'invalid fixture window' }
    return $record
}
function Get-V01Field($record, $expected) {
    if ($record.Stopped -or $record.Child.HasExited -or $record.Id -ne $expected) { return $null }
    $root = [Windows.Automation.AutomationElement]::FromHandle($record.Handle)
    if ($root.Current.ProcessId -ne $record.Child.Id -or $root.Current.Name -ne 'EverDot V01') { throw 'wrong instance' }
    $condition = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::AutomationIdProperty, "note-$expected")
    $fields = $root.FindAll([Windows.Automation.TreeScope]::Descendants, $condition)
    if ($fields.Count -ne 1 -or $fields[0].Current.ProcessId -ne $record.Child.Id) { throw 'ambiguous field' }
    return $fields[0].GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
}
function Close-V01Window($record) {
    if (-not $record.Child.HasExited) {
        [IO.File]::WriteAllText((Join-Path $record.Dir 'close'),'close')
        if (-not $record.Child.WaitForExit(5000)) { throw 'fixture still active' }
    }
}
try {
    $first = New-V01Window
    $second = New-V01Window
    if ($null -ne (Get-V01Field $second $first.Id)) { throw 'accepted wrong binding' }
    $field = Get-V01Field $first $first.Id
    if ($field.Current.Value -ne 'empty' -or $field.Current.IsReadOnly) { throw 'unexpected initial state' }
    $field.SetValue('sample')
    if ((Get-V01Field $second $second.Id).Current.Value -ne 'empty') { throw 'neighbor changed' }
    $second.Stopped = $true
    if ($null -ne (Get-V01Field $second $second.Id)) { throw 'takeover ignored' }
    Close-V01Window $first
    $third = New-V01Window
    if ($null -ne (Get-V01Field $third $first.Id)) { throw 'accepted restarted instance' }
    $effect = [IO.File]::ReadAllText((Join-Path $first.Dir 'effect.json')) | ConvertFrom-Json
    if ($effect.operation -ne $first.Id.ToString() -or $effect.process -ne $first.Child.Id -or
        $effect.target -ne ("note-" + $first.Id) -or $effect.text -cne 'sample') { throw 'receipt conflict' }
    foreach ($other in @($second,$third)) {
        if ([IO.File]::Exists((Join-Path $other.Dir 'effect.json'))) { throw 'unexpected effect' }
    }
    Write-Output 'UIA field and application journal probe passed. No screen capture or Windows-MCP tested.'
} finally {
    foreach ($entry in $script:fixtures) {
        Close-V01Window $entry
        $entry.Child.Dispose()
        foreach ($name in @('handle','close','effect.json')) {
            [IO.File]::Delete((Join-Path $entry.Dir $name))
        }
        [IO.Directory]::Delete($entry.Dir)
    }
}
