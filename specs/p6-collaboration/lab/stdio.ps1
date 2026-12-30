#requires -Version 7.4
# Synthetic host only. No user-supplied program, path, credential or tool.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if (!$IsWindows) { throw 'Windows required' }
$expected = [Console]::In.ReadToEnd() | ConvertFrom-Json
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
if ((Get-FileHash -LiteralPath $node).Hash -ne $expected.binary) { throw 'Node identity mismatch' }

# FileStream does not open directories. Keep the parent directory handle without
# delete sharing across the final checks, the launch and the whole exchange.
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class LabDirectory {
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    private static extern SafeFileHandle CreateFileW(string file, uint access, uint share,
        IntPtr attributes, uint mode, uint flags, IntPtr template);
    public static SafeFileHandle Pin(string name) {
        var handle = CreateFileW(name, 1, 3, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
        if (handle.IsInvalid) throw new System.ComponentModel.Win32Exception();
        return handle;
    }
}
'@

function Assert-LabCondition([bool]$condition, [string]$failure) {
    if (!$condition) { throw $failure }
}
function Get-LabDigest([string]$text) {
    [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($text)))
}
function Read-LabText([IO.FileStream]$stream) {
    $stream.Position = 0
    $reader = [IO.StreamReader]::new($stream, [Text.UTF8Encoding]::new($false,$true), $false, 4096, $true)
    try { $reader.ReadToEnd() } finally { $reader.Dispose() }
}
function Invoke-LabRpc($child, [string]$method, $params, [int]$id) {
    $packet = [ordered]@{jsonrpc='2.0';method=$method;params=$params}
    if ($id) { $packet.id = $id }
    $child.StandardInput.WriteLine(($packet | ConvertTo-Json -Depth 12 -Compress))
    if (!$id) { return }
    $read = $child.StandardOutput.ReadLineAsync()
    Assert-LabCondition ($read.Wait(5000)) 'STDIO timeout'
    if ($null -eq $read.Result) { return }
    $reply = $read.Result | ConvertFrom-Json
    Assert-LabCondition ($reply.jsonrpc -ceq '2.0' -and $reply.id -eq $id) 'Wrong response'
    $reply.result
}
function Test-LabBarrier {
    foreach ($path in $files) {
        $replacement = Join-Path $root 'replacement'
        [IO.File]::WriteAllText($replacement,'invalid synthetic replacement')
        try {
            [IO.File]::Move($replacement,$path,$true)
            throw 'Replacement succeeded'
        } catch [IO.IOException] {
            Assert-LabCondition (($_.Exception.HResult -band 65535) -in 5,32) 'Unexpected replacement failure'
        } catch [UnauthorizedAccessException] {
            Assert-LabCondition (($_.Exception.HResult -band 65535) -eq 5) 'Unexpected denial'
        }
        Assert-LabCondition ([IO.File]::Exists($replacement)) 'Replacement not blocked'
        $stats.locked++
        try {
            $writer = [IO.File]::Open($path,'Open','Write','ReadWrite')
            $writer.Dispose()
            throw 'Write handle obtained during launch'
        } catch [IO.IOException] {
            Assert-LabCondition (($_.Exception.HResult -band 65535) -eq 32) 'Expected sharing violation'
        }
        $stats.writeDenied++
    }
    try {
        [IO.Directory]::Move($cwd,(Join-Path $root 'moved'))
        throw 'Directory rename succeeded'
    } catch [IO.IOException] {
        Assert-LabCondition (($_.Exception.HResult -band 65535) -in 5,32) 'Unexpected directory failure'
    } catch [UnauthorizedAccessException] {
        Assert-LabCondition (($_.Exception.HResult -band 65535) -eq 5) 'Unexpected directory denial'
    }
    $stats.locked++
}
function Invoke-LabSession([string]$scenario, $consent, $decision) {
    if (!$consent.allowed) { $stats.denied++; return }
    if ([IO.File]::Exists($pending)) { return }
    $held = [Collections.Generic.List[IDisposable]]::new()
    $child = $null
    try {
        foreach ($folder in @($root,$cwd)) {
            $held.Add([LabDirectory]::Pin($folder))
            Assert-LabCondition (([IO.File]::GetAttributes($folder) -band [IO.FileAttributes]::ReparsePoint) -eq 0) 'Unexpected link'
        }
        $streams = foreach ($file in $files) {
            $stream = [IO.File]::Open($file,'Open','Read','Read')
            $held.Add($stream)
            Assert-LabCondition (([IO.File]::GetAttributes($file) -band [IO.FileAttributes]::ReparsePoint) -eq 0) 'Unexpected link'
            $stream
        }
        $identity = foreach ($stream in $streams) {
            [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($stream))
        }
        if (($identity -join '/') -cne $consent.identity -or $consent.environment -cne $environmentVersion) {
            $consent.allowed = $false
            $stats.changed++
            return
        }
        $program = Read-LabText $streams[1]
        $manifest = Read-LabText $streams[2]
        $start = [Diagnostics.ProcessStartInfo]::new($files[0])
        $start.WorkingDirectory = $cwd
        $start.UseShellExecute = $false
        $start.CreateNoWindow = $true
        $start.Environment.Clear()
        $start.Environment['SystemRoot'] = $system
        $start.RedirectStandardInput = $true
        $start.RedirectStandardOutput = $true
        $start.RedirectStandardError = $true
        $start.StandardInputEncoding = [Text.UTF8Encoding]::new($false)
        $start.StandardOutputEncoding = [Text.UTF8Encoding]::new($false,$true)
        foreach ($word in ($flags + @($program,$manifest))) {
            $start.ArgumentList.Add($word)
        }
        if ($scenario -eq 'args') { $start.ArgumentList.Add('extra') }
        if ($scenario -eq 'cwd') { $start.WorkingDirectory = $root }
        if ($start.WorkingDirectory -cne $consent.directory -or $start.FileName -cne $consent.executable -or
            $start.ArgumentList.Count -ne $flags.Count+2 -or
            ($start.ArgumentList[0..($flags.Count-1)] -join '/') -cne $consent.flags -or
            (Get-LabDigest $start.ArgumentList[$flags.Count]) -cne $identity[1] -or
            (Get-LabDigest $start.ArgumentList[$flags.Count+1]) -cne $identity[2]) {
            $consent.allowed = $false
            $stats.changed++
            return
        }
        if ($scenario -eq 'barrier') { Test-LabBarrier }
        if ($scenario -eq 'revoke') { $consent.allowed = $false }
        if (!$consent.allowed) { $stats.revoked++; return }
        $child = [Diagnostics.Process]::Start($start)
        $stats.processes++
        $timer = [Diagnostics.Stopwatch]::StartNew()
        do {
            $child.Refresh()
            if ($child.HasExited) { throw "Early exit $($child.ExitCode)" }
            $module = $child.MainModule
            if ($module) { break }
            Start-Sleep -Milliseconds 10
        } while ($timer.ElapsedMilliseconds -lt 3000)
        Assert-LabCondition ($module -and $module.FileName -eq $files[0]) 'Wrong executable'
        $hello = Invoke-LabRpc $child 'initialize' @{
            protocolVersion='2025-06-18';capabilities=@{};clientInfo=@{name='everdot-lab';version='1'}
        } 1
        Assert-LabCondition ($hello.serverInfo.name -ceq 'everdot-stdio-lab' -and $hello.serverInfo.version -eq '1' -and $hello.protocolVersion -eq '2025-06-18') 'Wrong server'
        $proof = $hello._meta
        Assert-LabCondition ($child.Id -eq $proof.pid -and $expected.version -ceq $proof.node -and $proof.program -eq $identity[1]) 'Wrong runtime'
        Assert-LabCondition ($proof.cwd -eq (Get-LabDigest $cwd) -and ($proof.environment -join ',') -eq 'SystemRoot') 'Unexpected environment'
        Assert-LabCondition ($proof.system -eq $consent.environment) 'Wrong environment version'
        Assert-LabCondition (($proof.flags -join '/') -ceq $consent.flags) 'Wrong launch flags'
        Assert-LabCondition ($proof.manifest -eq $identity[2]) 'Wrong inventory argument'
        Invoke-LabRpc $child 'notifications/initialized' @{} 0
        $list = Invoke-LabRpc $child 'tools/list' @{} 2
        $stats.discoveries++
        $actual = $list.tools | ConvertTo-Json -Depth 12 -Compress
        if (!$decision) {
            Assert-LabCondition ($actual -ceq $expected.inventory) 'Unexpected inventory'
            $consent.discovered = $actual
            return
        }
        if ($actual -cne $decision.inventory -or $consent.discovered -cne $actual) {
            $consent.allowed = $false
            return
        }
        $call = [ordered]@{name=$decision.name;arguments=@{text=$decision.text}}
        $exact = $call | ConvertTo-Json -Depth 6 -Compress
        if ($decision.exact -cne $exact -or $decision.epoch -ne $consent.epoch -or $decision.used) {
            $stats.invalidCalls++
            return
        }
        $decision.used = $true
        # Refuse a second dispatch until the previous reply is known.
        $reservation = [IO.File]::Open($pending,'CreateNew','Write','None')
        try {
            $reservation.Write([Text.Encoding]::UTF8.GetBytes((Get-LabDigest $exact)))
            $reservation.Flush($true)
        } finally { $reservation.Dispose() }
        $stats.approvedCalls++
        $response = Invoke-LabRpc $child 'tools/call' $call 3
        if ($null -eq $response) {
            Assert-LabCondition ($scenario -eq 'drop' -and $child.WaitForExit(5000) -and $child.ExitCode -eq 0) 'Unexpected EOF'
            $stats.unknown++
            return
        }
        Assert-LabCondition ($response.content[0].text -ceq [string][Text.Encoding]::UTF8.GetByteCount($decision.text)) 'Bad result'
        [IO.File]::Move($pending,(Join-Path $root ("settled-" + $stats.approvedCalls)))
        $stats.confirmed++
    } finally {
        if ($child) {
            if (!$child.HasExited) {
                $child.StandardInput.Close()
                if (!$child.WaitForExit(2500)) { $child.Kill(); $child.WaitForExit() }
            }
            $child.Dispose()
        }
        for ($i=$held.Count-1; $i -ge 0; $i--) { $held[$i].Dispose() }
    }
}

$stats = [ordered]@{denied=0;changed=0;locked=0;writeDenied=0;revoked=0;processes=0;discoveries=0;invalidCalls=0;approvedCalls=0;confirmed=0;unknown=0;retries=0}
$flags = @('--no-addons','--no-global-search-paths','--input-type=commonjs','--eval')
$system = [Environment]::GetFolderPath('Windows')
$environmentVersion = Get-LabDigest $system
$root = [IO.Directory]::CreateTempSubdirectory('everdot-stdio-').FullName
$cwd = Join-Path $root 'fixture'
$pending = Join-Path $root 'pending'
$files = @('node.exe','peer.cjs','tools.json') | ForEach-Object { Join-Path $cwd $_ }
function New-LabConsent {
    @{allowed=$true;identity=$baseline;environment=$environmentVersion;epoch=[Guid]::NewGuid()
      executable=$files[0];directory=$cwd;flags=($flags -join '/');discovered=$null}
}
function New-LabDecision($consent,[string]$name,[string]$text) {
    @{inventory=$expected.inventory;epoch=$consent.epoch;name=$name;text=$text;used=$false
      exact=([ordered]@{name=$name;arguments=@{text=$text}} | ConvertTo-Json -Depth 6 -Compress)}
}
try {
    Assert-LabCondition ([IO.DriveInfo]::new([IO.Path]::GetPathRoot($root)).DriveFormat -eq 'NTFS') 'Local NTFS required'
    [void][IO.Directory]::CreateDirectory($cwd)
    [IO.File]::Copy($node,$files[0])
    [IO.File]::Copy((Join-Path $PSScriptRoot 'stdio-peer.cjs'),$files[1])
    [IO.File]::WriteAllText($files[2],$expected.inventory)
    $baseline = (@($expected.binary,$expected.program,(Get-LabDigest $expected.inventory)) -join '/').ToUpperInvariant()
    Assert-LabCondition ((($files | ForEach-Object { (Get-FileHash -LiteralPath $_).Hash }) -join '/') -ceq $baseline) 'Copy mismatch'

    Invoke-LabSession 'deny' @{allowed=$false} $null
    foreach ($file in $files) {
        $consent = New-LabConsent
        $saved = Join-Path $root 'saved'
        [IO.File]::Move($file,$saved)
        [IO.File]::WriteAllText($file,'unapproved replacement')
        Invoke-LabSession 'drift' $consent $null
        [IO.File]::Move($saved,$file,$true)
        Assert-LabCondition (!$consent.allowed) 'Invalid consent still active'
    }
    $consent = New-LabConsent
    $consent.environment = 'superseded'
    Invoke-LabSession 'env' $consent $null
    Invoke-LabSession 'args' (New-LabConsent) $null
    Invoke-LabSession 'cwd' (New-LabConsent) $null
    Invoke-LabSession 'revoke' (New-LabConsent) $null
    Assert-LabCondition ($stats.processes -eq 0) 'Unexpected start'

    $consent = New-LabConsent
    Invoke-LabSession 'barrier' $consent $null
    $mismatch = New-LabDecision $consent 'record' 'sample'
    $mismatch.inventory = '[]'
    Invoke-LabSession 'drift-list' $consent $mismatch
    Assert-LabCondition (!$consent.allowed -and $stats.approvedCalls -eq 0) 'Unexpected invocation'
    $consent = New-LabConsent
    Invoke-LabSession 'rediscover' $consent $null
    $modified = New-LabDecision $consent 'record' 'sample'
    $modified.text = 'changed'
    Invoke-LabSession 'modified' $consent $modified
    $read = New-LabDecision $consent 'inspect' 'sample'
    Invoke-LabSession 'read' $consent $read
    Invoke-LabSession 'replay' $consent $read
    Invoke-LabSession 'write' $consent (New-LabDecision $consent 'record' 'synthetic')
    $receipt = Join-Path $cwd 'effect.txt'
    Assert-LabCondition ([IO.File]::ReadAllText($receipt) -eq (Get-LabDigest 'synthetic')) 'Receipt mismatch'
    [IO.File]::Move($receipt,(Join-Path $root 'confirmed.txt'))
    $lost = New-LabDecision $consent 'record' 'drop-response'
    Invoke-LabSession 'drop' $consent $lost
    Assert-LabCondition ([IO.File]::ReadAllText($pending) -ceq (Get-LabDigest $lost.exact)) 'Lost receipt was not frozen'
    $before = $stats.processes
    Invoke-LabSession 'retry' $consent $lost
    $stats.retries = $stats.processes - $before
    Assert-LabCondition ([IO.File]::ReadAllText($receipt) -eq (Get-LabDigest 'drop-response')) 'Missing effect'
    $stats | ConvertTo-Json -Compress
} finally {
    $resolved = (Resolve-Path -LiteralPath $root).Path
    if ($resolved -eq $root -and [IO.Path]::GetDirectoryName($resolved) -eq [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetTempPath()) -and [IO.Path]::GetFileName($resolved).StartsWith('everdot-stdio-')) {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
