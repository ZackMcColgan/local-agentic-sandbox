# Starts the sandbox Strata engine serve (Qwen4 on :11434), detached via WMI.
# The serve launch itself is defined once, in serve-strata-11434.bat - the
# same bat the production cutover and AI-ON Layer 2 use.
$serveBat = Join-Path $env:USERPROFILE "serve-strata-11434.bat"
$res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine = "cmd.exe /c `"$serveBat`""
}
$res.ProcessId
