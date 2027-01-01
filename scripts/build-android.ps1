# Builds and tests the Android app: unit tests, lint, debug APK, and Roborazzi
# screenshot recording. Pointed at the local Android SDK via ANDROID_HOME.
$ErrorActionPreference = 'Stop'
$env:ANDROID_HOME = Join-Path $env:LOCALAPPDATA 'Android\Sdk'
Push-Location (Join-Path $PSScriptRoot '..\mobile-android')
try {
  & .\gradlew.bat testDebugUnitTest lintDebug assembleDebug recordRoborazziDebug --console=plain
  if ($LASTEXITCODE -ne 0) { throw "gradlew failed with exit code $LASTEXITCODE" }
} finally {
  Pop-Location
}