param(
  [string]$HostName = "com.anthropic.claude_browser_extension",
  [ValidateSet("brave", "chrome", "edge", "chromium")]
  [string]$Browser = "brave",
  [switch]$RemoveManifestFiles,
  [switch]$RestoreUpstream
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

switch ($Browser) {
  "brave" { $registryBase = "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts" }
  "chrome" { $registryBase = "HKCU:\Software\Google\Chrome\NativeMessagingHosts" }
  "edge" { $registryBase = "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts" }
  "chromium" { $registryBase = "HKCU:\Software\Chromium\NativeMessagingHosts" }
}

$registryPath = Join-Path $registryBase $HostName
$manifestPath = $null

if (Test-Path -LiteralPath $registryPath) {
  try {
    $manifestPath = (Get-ItemProperty -LiteralPath $registryPath -Name "(default)" -ErrorAction Stop)."(default)"
  } catch {}
  Remove-Item -LiteralPath $registryPath -Recurse -Force
  Write-Host "Removed registry key: $registryPath"
} else {
  Write-Host "Registry key not found: $registryPath"
}

if ($RestoreUpstream) {
  $backup = Join-Path (Join-Path $env:LOCALAPPDATA "ClaudeExtMcpBridge") ($HostName + ".upstream.json")
  if (Test-Path -LiteralPath $backup) {
    New-Item -Path $registryPath -Force | Out-Null
    Set-ItemProperty -LiteralPath $registryPath -Name "(default)" -Value $backup
    Write-Host "Restored upstream manifest: $backup"
  } else {
    Write-Host "No upstream backup found at: $backup"
  }
}

if ($RemoveManifestFiles -and $manifestPath -and (Test-Path -LiteralPath $manifestPath)) {
  try {
    $raw = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
    if ($raw.path -and (Test-Path -LiteralPath $raw.path)) {
      Remove-Item -LiteralPath $raw.path -Force
      Write-Host "Removed launcher: $($raw.path)"
    }
  } catch {}

  Remove-Item -LiteralPath $manifestPath -Force
  Write-Host "Removed manifest: $manifestPath"
}
