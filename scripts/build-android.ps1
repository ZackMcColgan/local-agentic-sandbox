# Builds, tests, and publishes the Android app: unit tests, lint, debug APK,
# Roborazzi screenshot recording, and release publishing into workspace/releases.
param(
  [string]$ReleasesDir = (Join-Path $PSScriptRoot '..\workspace\releases'),
  [switch]$SkipPublish
)

$ErrorActionPreference = 'Stop'
$env:ANDROID_HOME = Join-Path $env:LOCALAPPDATA 'Android\Sdk'
$androidDir = Join-Path $PSScriptRoot '..\mobile-android'
Push-Location $androidDir
try {
  & .\gradlew.bat testDebugUnitTest lintDebug assembleDebug recordRoborazziDebug --console=plain
  if ($LASTEXITCODE -ne 0) { throw "gradlew failed with exit code $LASTEXITCODE" }
} finally {
  Pop-Location
}

if (-not $SkipPublish) {
  $apkSource = Join-Path $androidDir 'app\build\outputs\apk\debug\app-debug.apk'
  if (-not (Test-Path $apkSource)) {
    throw "Built APK not found at $apkSource"
  }
  New-Item -ItemType Directory -Force -Path $ReleasesDir | Out-Null
  $apkDest = Join-Path $ReleasesDir 'operator-android.apk'
  Copy-Item -Path $apkSource -Destination $apkDest -Force

  $gradleFile = Join-Path $androidDir 'app\build.gradle.kts'
  $gradleText = Get-Content -Raw -Path $gradleFile
  $versionCode = 1
  if ($gradleText -match 'versionCode\s*=\s*(\d+)') {
    $versionCode = [int]$Matches[1]
  }
  $sha256 = (Get-FileHash -Path $apkDest -Algorithm SHA256).Hash.ToLowerInvariant()
  $manifest = [ordered]@{
    versionCode = $versionCode
    apkFile = 'operator-android.apk'
    sha256 = $sha256
  } | ConvertTo-Json
  $utf8NoBom = [System.Text.UTF8Encoding]::new($false)
  [System.IO.File]::WriteAllText((Join-Path $ReleasesDir 'version.json'), $manifest, $utf8NoBom)
  Write-Output "Published $apkDest (versionCode=$versionCode, sha256=$sha256)"
}