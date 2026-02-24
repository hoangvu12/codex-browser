param(
  [ValidateSet("brave", "chrome", "edge", "chromium")]
  [string]$Browser = "brave",
  [ValidateSet("browser", "code", "both")]
  [string]$HostMode = "both",
  [string]$NodePath = "",
  [string]$ScriptPath = "",
  [string]$ExtensionId = "",
  [switch]$Force
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$registerScript = Join-Path $PSScriptRoot "register-native-host.ps1"
if (-not (Test-Path -LiteralPath $registerScript)) {
  throw "register-native-host.ps1 not found at: $registerScript"
}

$manifestDir = Join-Path $env:LOCALAPPDATA "ClaudeExtMcpBridge"
New-Item -ItemType Directory -Force -Path $manifestDir | Out-Null

switch ($Browser) {
  "brave" { $registryBase = "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts" }
  "chrome" { $registryBase = "HKCU:\Software\Google\Chrome\NativeMessagingHosts" }
  "edge" { $registryBase = "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts" }
  "chromium" { $registryBase = "HKCU:\Software\Chromium\NativeMessagingHosts" }
}

function Get-HostManifest([string]$hostName) {
  $key = Join-Path $registryBase $hostName
  if (-not (Test-Path -LiteralPath $key)) {
    return $null
  }
  try {
    return (Get-ItemProperty -LiteralPath $key -Name "(default)" -ErrorAction Stop)."(default)"
  } catch {
    return $null
  }
}

function Backup-Upstream([string]$hostName) {
  $existing = Get-HostManifest $hostName
  if (-not $existing) {
    return $null
  }

  $target = Join-Path $manifestDir ($hostName + ".upstream.json")
  if ($existing -ieq $target) {
    return $target
  }

  if ($existing -like "$manifestDir\*") {
    return $null
  }

  if (Test-Path -LiteralPath $existing) {
    Copy-Item -LiteralPath $existing -Destination $target -Force
    return $target
  }

  return $null
}

$hosts = @()
if ($HostMode -eq "browser" -or $HostMode -eq "both") {
  $hosts += "com.anthropic.claude_browser_extension"
}
if ($HostMode -eq "code" -or $HostMode -eq "both") {
  $hosts += "com.anthropic.claude_code_browser_extension"
}

foreach ($hostName in $hosts) {
  $backup = Backup-Upstream $hostName
  $args = @{
    HostName = $hostName
    Browser = $Browser
  }
  if ($NodePath) { $args.NodePath = $NodePath }
  if ($ScriptPath) { $args.ScriptPath = $ScriptPath }
  if ($ExtensionId) { $args.ExtensionId = $ExtensionId }
  if ($backup) { $args.ProxyManifest = $backup }
  if ($Force) { $args.Force = $true }

  & $registerScript @args
}

Write-Host ""
Write-Host "Bridge install complete."
