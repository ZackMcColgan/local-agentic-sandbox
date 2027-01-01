# Records fresh Roborazzi goldens (testDebugUnitTest runs the capture in record mode).
$ErrorActionPreference = 'Stop'
$env:ANDROID_HOME = Join-Path $env:LOCALAPPDATA 'Android\Sdk'
Push-Location (Join-Path $PSScriptRoot '..\mobile-android')
try {
  & .\gradlew.bat testDebugUnitTest --console=plain '-Proborazzi.test.record=true' '-Proborazzi.test.verify=false'
  if ($LASTEXITCODE -ne 0) { throw "record run failed with exit code $LASTEXITCODE" }
  & .\gradlew.bat testDebugUnitTest recordRoborazziDebug --console=plain '-Proborazzi.test.compare.enabled=true' '-Proborazzi.test.record=false'
  if ($LASTEXITCODE -ne 0) { throw "verify run failed with exit code $LASTEXITCODE" }
} finally {
  Pop-Location
}