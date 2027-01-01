# Dedicated Windows PowerShell 5.1 WPF fixture. Never read a desktop bitmap.
param([Parameter(Mandatory)][guid]$Instance)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework
Add-Type -AssemblyName PresentationCore
Add-Type -AssemblyName WindowsBase
$script:directory = Join-Path ([IO.Path]::GetTempPath()) ("everdot-v01-" + $Instance)
if (-not [IO.Directory]::Exists($script:directory)) { throw 'missing fixture' }
$script:window = New-Object Windows.Window
$script:window.Title = 'EverDot V01'
$script:window.Width = 380
$script:window.Height = 170
$panel = New-Object Windows.Controls.StackPanel
$script:field = New-Object Windows.Controls.TextBox
$script:field.Text = 'empty'
$script:field.Height = 48
[Windows.Automation.AutomationProperties]::SetAutomationId($script:field, "note-$Instance")
$panel.Children.Add($script:field) | Out-Null
$sentinel = New-Object Windows.Controls.TextBlock
$sentinel.Text = 'OUTSIDE-SYNTHETIC'
$sentinel.Background = [Windows.Media.Brushes]::Magenta
$panel.Children.Add($sentinel) | Out-Null
$script:window.Content = $panel
$script:field.Add_TextChanged({
    $script:field.IsReadOnly = $true
    $record = [ordered]@{
        operation = $Instance.ToString()
        process = $PID
        target = "note-$Instance"
        text = $script:field.Text
    }
    $bytes = [Text.Encoding]::UTF8.GetBytes(($record | ConvertTo-Json -Compress))
    $file = [IO.File]::Open((Join-Path $script:directory 'effect.json'), 'CreateNew', 'Write', 'None')
    try {
        $file.Write($bytes,0,$bytes.Length)
        $file.Flush($true)
    } finally { $file.Dispose() }
})
$script:window.Add_ContentRendered({
    $handle = [Windows.Interop.WindowInteropHelper]::new($script:window).Handle
    [IO.File]::WriteAllText((Join-Path $script:directory 'handle'), $handle.ToInt64().ToString())
})
$timer = New-Object Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromMilliseconds(100)
$script:end = [DateTime]::UtcNow.AddSeconds(45)
$timer.Add_Tick({
    if ([DateTime]::UtcNow -ge $script:end -or [IO.File]::Exists((Join-Path $script:directory 'close'))) {
        $script:window.Close()
    }
})
$timer.Start()
try { $script:window.ShowDialog() | Out-Null } finally { $timer.Stop() }
