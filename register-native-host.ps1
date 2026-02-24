param(
  [string]$HostName = "com.anthropic.claude_browser_extension",
  [string]$ExtensionId = "",
  [ValidateSet("brave", "chrome", "edge", "chromium")]
  [string]$Browser = "brave",
  [string]$NodePath = "",
  [string]$ScriptPath = "",
  [string]$ProxyManifest = "",
  [string]$ManifestDir = "",
  [switch]$Force
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

if (-not $ExtensionId) {
  if ($env:CLAUDE_EXTENSION_ID) {
    $ExtensionId = $env:CLAUDE_EXTENSION_ID
  } else {
    $ExtensionId = "fcoeoabgfenejglbffodgkkbkcdhcgfn"
  }
}

if (-not $NodePath) {
  $node = Get-Command node -ErrorAction Stop
  $NodePath = $node.Path
}

if (-not $ScriptPath) {
  $ScriptPath = Join-Path $PSScriptRoot "native-host-daemon.js"
}

if (-not $ManifestDir) {
  $ManifestDir = Join-Path $env:LOCALAPPDATA "ClaudeExtMcpBridge"
}

if (-not (Test-Path -LiteralPath $NodePath)) {
  throw "Node executable not found at: $NodePath"
}

if (-not (Test-Path -LiteralPath $ScriptPath)) {
  throw "native-host-daemon.js not found at: $ScriptPath"
}

New-Item -ItemType Directory -Force -Path $ManifestDir | Out-Null
$manifestPath = Join-Path $ManifestDir "$HostName.json"
$launcherPath = Join-Path $ManifestDir "$HostName.cmd"

$allowedOrigin = "chrome-extension://$ExtensionId/"

switch ($Browser) {
  "brave" { $registryBase = "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts" }
  "chrome" { $registryBase = "HKCU:\Software\Google\Chrome\NativeMessagingHosts" }
  "edge" { $registryBase = "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts" }
  "chromium" { $registryBase = "HKCU:\Software\Chromium\NativeMessagingHosts" }
}

$registryPath = Join-Path $registryBase $HostName
$claudeCodeRegistryPath = Join-Path $registryBase "com.anthropic.claude_code_browser_extension"

function Get-DefaultValue([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) {
    return $null
  }
  try {
    return (Get-ItemProperty -LiteralPath $Path -Name "(default)" -ErrorAction Stop)."(default)"
  } catch {
    return $null
  }
}

$existingHostManifest = Get-DefaultValue $registryPath
$claudeCodeManifest = Get-DefaultValue $claudeCodeRegistryPath

$proxyTargetManifest = $null
if ($ProxyManifest) {
  $proxyTargetManifest = $ProxyManifest
} elseif (
  $existingHostManifest -and
  (Test-Path -LiteralPath $existingHostManifest) -and
  ($existingHostManifest -ne $manifestPath)
) {
  $proxyTargetManifest = $existingHostManifest
} elseif (
  $claudeCodeManifest -and
  (Test-Path -LiteralPath $claudeCodeManifest) -and
  ($claudeCodeManifest -ne $manifestPath)
) {
  $proxyTargetManifest = $claudeCodeManifest
}

if ($proxyTargetManifest) {
  $launchLine = "`"$NodePath`" `"$ScriptPath`" --proxy-manifest `"$proxyTargetManifest`" %*"
} else {
  $launchLine = "`"$NodePath`" `"$ScriptPath`" %*"
}

$launcherText = "@echo off`r`n$launchLine`r`n"
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($launcherPath, $launcherText, $utf8NoBom)

$manifest = @{
  name = $HostName
  description = "Codex MCP bridge native host for Claude browser extension"
  path = $launcherPath
  type = "stdio"
  allowed_origins = @($allowedOrigin)
}

$json = $manifest | ConvertTo-Json -Depth 6
[System.IO.File]::WriteAllText($manifestPath, $json, $utf8NoBom)

if ((Test-Path -LiteralPath $registryPath) -and -not $Force) {
  $current = Get-DefaultValue $registryPath
  if ($current -and ($current -ne $manifestPath)) {
    throw "Registry key already exists with a different manifest path: $current. Use -Force to overwrite."
  }
}

New-Item -Path $registryPath -Force | Out-Null
Set-ItemProperty -LiteralPath $registryPath -Name "(default)" -Value $manifestPath

Write-Host "Registered native host: $HostName"
Write-Host "Browser: $Browser"
Write-Host "Manifest: $manifestPath"
Write-Host "Launcher: $launcherPath"
Write-Host "Allowed origin: $allowedOrigin"
if ($proxyTargetManifest) {
  Write-Host "Proxy target: $proxyTargetManifest"
} else {
  Write-Host "Proxy target: (none found)"
}
