# Stops the Strata engine serves completely: the sandbox serve on :11434
# (serve\server.py plus its strata.exe engine child) and any legacy app
# serve on :8080. Killing only the python leaves strata.exe holding
# ~13 GiB of VRAM; killing only strata.exe lets server.py respawn it -
# both must go, so the port-owner sweep below mops up any survivor.
Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
    $_.ProcessName -in @("strata.exe", "strata-vision.exe") -or
    $_.CommandLine -like "*serve.server*--engine*strata*" -or
    $_.CommandLine -like "*server.py*--engine*strata*"
} | ForEach-Object {
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
}

foreach ($p in @(11434, 8080)) {
    Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue | ForEach-Object {
        if ($_.OwningProcess -gt 0) {
            Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue
        }
    }
}
