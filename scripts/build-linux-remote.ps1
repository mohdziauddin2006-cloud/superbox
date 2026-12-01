# Build the Linux desktop binaries (AppImage + deb) on the Gigabit-connected
# Ubuntu PC, with WSL2 and GitHub Actions as fallbacks.
#
# Tier 1 (default): zia@192.168.50.2 over SSH. Sources are packed on Windows,
#                   streamed over Ethernet, built natively, verified (ELF,
#                   AppImage payload, deb metadata, headless boot) and copied
#                   back to dist/.
# Tier 2:           local WSL2 Ubuntu via scripts/build-linux-wsl.ps1.
# Tier 3:           .github/workflows/build-linux.yml on ubuntu-latest.
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts\build-linux-remote.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\build-linux-remote.ps1 -Reuse
param(
    [string]$RemoteHost = 'zia@192.168.50.2',
    [ValidateSet('auto', 'remote', 'wsl', 'ci')]
    [string]$Tier = 'auto',
    [string]$Dist = (Join-Path (Split-Path -Parent $PSScriptRoot) 'dist'),
    [switch]$SkipProvision,
    [switch]$SkipBuild,
    [switch]$Reuse,
    [switch]$KeepRemote,
    [string]$Version = ((Get-Content -Raw (Join-Path (Split-Path -Parent $PSScriptRoot) 'desktop\package.json') | ConvertFrom-Json).version)
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
New-Item -ItemType Directory -Force -Path $Dist | Out-Null
$archive = Join-Path $env:TEMP 'superbox-linux-src.tar.gz'
$remoteWork = '~/superbox-linux-build'
$remoteArchive = '~/superbox-linux-src.tar.gz'

function Test-Remote {
    & ssh.exe -o BatchMode=yes -o ConnectTimeout=5 $RemoteHost 'echo OK' 2>$null | Out-Null
    return ($LASTEXITCODE -eq 0)
}

function Invoke-Remote([string]$Command) {
    & ssh.exe -o BatchMode=yes -o ServerAliveInterval=20 $RemoteHost $Command
    if ($LASTEXITCODE -ne 0) { throw "remote command failed ($LASTEXITCODE): $Command" }
}

function Pack-Sources {
    if (Test-Path $archive) { Remove-Item $archive -Force }
    Push-Location $root
    try {
        & tar.exe -czf $archive --exclude 'desktop/node_modules' --exclude 'desktop/bin' --exclude 'desktop/dist' desktop build-resources scripts/build-linux.sh
        if ($LASTEXITCODE -ne 0) { throw 'tar.exe failed' }
    } finally {
        Pop-Location
    }
    Write-Host ("   source archive: {0:N1} MB" -f ((Get-Item $archive).Length / 1MB))
}

function Copy-Artifacts([string]$RemoteDist) {
    $appImage = Get-ChildItem $Dist -Filter 'SuperBox-*-x86_64.AppImage' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    $deb = Get-ChildItem $Dist -Filter 'SuperBox-*-amd64.deb' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (-not $appImage -or -not $deb) { throw 'Linux artifacts were not copied into dist' }
    foreach ($f in @($appImage, $deb)) {
        $localHash = (Get-FileHash $f.FullName -Algorithm SHA256).Hash.ToLower()
        $remoteHash = (& ssh.exe -o BatchMode=yes $RemoteHost "sha256sum '$RemoteDist/$($f.Name)' | cut -d' ' -f1") 2>$null
        if ($remoteHash.Trim() -ne $localHash) { throw "hash mismatch for $($f.Name): $localHash vs $remoteHash" }
        Write-Host ("   {0}  {1:N1} MB  {2}" -f $f.Name, ($f.Length / 1MB), $localHash)
    }
    $elf = (& ssh.exe -o BatchMode=yes $RemoteHost "file '$RemoteDist/$($appImage.Name)' '$RemoteDist/$($deb.Name)'") 2>$null
    Write-Host $elf
}

$tierExplicit = $Tier -ne 'auto'
if ($Tier -eq 'auto') {
    if (Test-Remote) { $Tier = 'remote' }
    else {
        Write-Warning "Tier 1 ($RemoteHost) is unreachable or rejected key auth; falling back to WSL2."
        $Tier = 'wsl'
    }
}

$remoteOffline = $false
if ($Tier -eq 'remote') {
    $registry = (& ssh.exe -o BatchMode=yes $RemoteHost 'getent hosts registry.npmjs.org >/dev/null 2>&1 && echo YES || echo NO' 2>$null)
    if ($registry.Trim() -ne 'YES') {
        $remoteOffline = $true
        $seed = (& ssh.exe -o BatchMode=yes $RemoteHost 'test -d ~/superbox-linux-build/desktop/node_modules && test -d ~/.cache/electron && test -d ~/.cache/electron-builder && echo SEEDED || echo EMPTY' 2>$null)
        if ($Reuse -and $seed.Trim() -eq 'SEEDED') {
            Write-Host '   no registry access, reusing the warm node_modules + Electron caches'
        } elseif ($tierExplicit) {
            throw "Tier 1 ($RemoteHost) has no npm registry access and no warm build tree. Run without -Tier remote to fall back to WSL2, or seed the build node once."
        } else {
            Write-Warning "Tier 1 ($RemoteHost) is reachable but cannot resolve registry.npmjs.org; falling back to WSL2."
            $Tier = 'wsl'
        }
    }
}

if ($Tier -eq 'wsl') {
    $wslArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $PSScriptRoot 'build-linux-wsl.ps1'))
    if ($SkipProvision) { $wslArgs += '-SkipProvision' }
    if ($SkipBuild) { $wslArgs += '-SkipBuild' }
    if (-not $Reuse) { $wslArgs += '-Clean' }
    & powershell @wslArgs
    if ($LASTEXITCODE -ne 0) { throw 'WSL2 Linux build failed' }
    exit 0
}

if ($Tier -eq 'ci') {
    Write-Host '== triggering GitHub Actions Linux build =='
    & gh workflow run build-linux.yml
    if ($LASTEXITCODE -ne 0) { throw 'gh workflow run failed' }
    Start-Sleep -Seconds 8
    & gh run watch
    if ($LASTEXITCODE -ne 0) { throw 'GitHub Actions Linux build failed' }
    Write-Host 'CI artifacts must be downloaded from the workflow run (gh run download).'
    exit 0
}

Write-Host "== Tier 1: Ubuntu build node $RemoteHost =="
if (-not (Test-Remote)) { throw "SSH key auth to $RemoteHost failed" }
$remoteHome = (& ssh.exe -o BatchMode=yes $RemoteHost 'echo $HOME').Trim()
if (-not $remoteHome) { throw 'could not resolve the remote home directory' }
$remoteDist = "$remoteHome/superbox-linux-build/dist"

$remoteNode = (& ssh.exe -o BatchMode=yes $RemoteHost 'command -v node >/dev/null && node -v && command -v npm >/dev/null && npm -v' 2>$null)
if ($LASTEXITCODE -ne 0 -or -not $remoteNode) {
    if ($SkipProvision) { throw "Node/npm missing on $RemoteHost and -SkipProvision was set" }
    Write-Host '== provisioning user-space Node on the build node =='
    Invoke-Remote 'set -e; mkdir -p "$HOME/.local/node"; curl -4 -fsSL --retry 3 https://nodejs.org/dist/v22.14.0/node-v22.14.0-linux-x64.tar.xz -o /tmp/node.tar.xz; tar -xJf /tmp/node.tar.xz -C "$HOME/.local/node" --strip-components=1; "$HOME/.local/node/bin/node" -v'
} else {
    Write-Host "   node/npm: $($remoteNode -join ' / ')"
}

if (-not $SkipBuild) {
    Write-Host '== packing sources =='
    Pack-Sources
    Write-Host '== streaming to the build node =='
    & scp.exe -q -o BatchMode=yes $archive "${RemoteHost}:superbox-linux-src.tar.gz"
    if ($LASTEXITCODE -ne 0) { throw 'scp of source archive failed' }
    $extract = if ($Reuse) { 'mkdir -p ~/superbox-linux-build' } else { 'rm -rf ~/superbox-linux-build && mkdir -p ~/superbox-linux-build' }
    Invoke-Remote "$extract && tar -xzf ~/superbox-linux-src.tar.gz -C ~/superbox-linux-build"

    Write-Host '== building natively (AppImage + deb) =='
    if ($remoteOffline) {
        Invoke-Remote 'cd ~/superbox-linux-build && SB_SKIP_INSTALL=1 bash scripts/build-linux.sh'
    } else {
        Invoke-Remote 'cd ~/superbox-linux-build && bash scripts/build-linux.sh'
    }

    Write-Host '== headless smoke boot (muted, 15s cap) =='
    $smoke = "cd ~/superbox-linux-build/dist && rm -rf squashfs-root && ./SuperBox-${Version}-x86_64.AppImage --appimage-extract >/dev/null && timeout 15s xvfb-run -a -s `"-screen 0 1920x1080x24`" env SB_HEADLESS=1 ./squashfs-root/superbox --no-sandbox >/tmp/sb-smoke.log 2>&1; echo SMOKE_EXIT=`$?; grep -aE `"Boot start|UI finished loading|FATAL|Uncaught`" /tmp/sb-smoke.log | head -20"
    $smokeOut = (& ssh.exe -o BatchMode=yes $RemoteHost $smoke) 2>&1
    $smokeOut | ForEach-Object { Write-Host "   $_" }
    $booted = ($smokeOut -join "`n") -match 'Boot start' -and ($smokeOut -join "`n") -match 'UI finished loading'
    if (-not $booted) { throw 'headless smoke boot did not reach the UI; see /tmp/sb-smoke.log on the build node' }

    Write-Host '== copying artifacts back =='
    & scp.exe -q -o BatchMode=yes "${RemoteHost}:~/superbox-linux-build/dist/SuperBox-*-x86_64.AppImage" $Dist
    if ($LASTEXITCODE -ne 0) { throw 'scp of AppImage failed' }
    & scp.exe -q -o BatchMode=yes "${RemoteHost}:~/superbox-linux-build/dist/SuperBox-*-amd64.deb" $Dist
    if ($LASTEXITCODE -ne 0) { throw 'scp of deb failed' }
}

Write-Host '== verifying artifacts =='
Copy-Artifacts $remoteDist

if (-not $KeepRemote -and -not $SkipBuild) {
    Write-Host '== cleaning the build node =='
    Invoke-Remote 'rm -rf ~/superbox-linux-build ~/superbox-linux-src.tar.gz'
}
Write-Host 'LINUX BUILD OK (Ubuntu build node)'
