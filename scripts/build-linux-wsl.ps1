# Build the Linux desktop binaries (AppImage + deb) in WSL2 Ubuntu.
#
# The Windows checkout is never built in place: the sources are packed into a
# tarball, unpacked under ~/superbox-linux-build, built with the native Linux
# Node/Electron toolchain, then the verified artifacts are copied back to dist.
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File scripts\build-linux-wsl.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\build-linux-wsl.ps1 -SkipProvision
param(
    [string]$Distro = 'Ubuntu',
    [string]$WorkDir = '/root/superbox-linux-build',
    [string]$NodeVersion = 'v22.14.0',
    [switch]$SkipProvision,
    [switch]$SkipBuild,
    [switch]$Clean
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$dist = Join-Path $root 'dist'
New-Item -ItemType Directory -Force -Path $dist | Out-Null
$archive = Join-Path $env:TEMP 'superbox-linux-src.tar.gz'

function Invoke-Wsl([string]$Command) {
    & wsl.exe -d $Distro -- bash -c $Command
    if ($LASTEXITCODE -ne 0) { throw "WSL command failed ($LASTEXITCODE): $Command" }
}

function ConvertTo-WslPath([string]$Path) {
    $full = [System.IO.Path]::GetFullPath($Path)
    $drive = $full.Substring(0, 1).ToLowerInvariant()
    $rest = $full.Substring(2).Replace('\', '/')
    return "/mnt/$drive$rest"
}

Write-Host '== provisioning Linux Node =='
$nodeOk = (& wsl.exe -d $Distro -- bash -c 'test -x "$HOME/.local/node/bin/node" && "$HOME/.local/node/bin/node" -v || true') 2>$null
if ($SkipProvision) {
    Write-Host "   skipped (found: $nodeOk)"
} elseif ($nodeOk -match '^v\d') {
    Write-Host "   already installed: $nodeOk"
} else {
    Invoke-Wsl "set -e; mkdir -p `"`$HOME/.local/node`"; curl -4 -fsSL --retry 3 https://nodejs.org/dist/$NodeVersion/node-$NodeVersion-linux-x64.tar.xz -o /tmp/node.tar.xz; tar -xJf /tmp/node.tar.xz -C `"`$HOME/.local/node`" --strip-components=1; `"`$HOME/.local/node/bin/node`" -v"
}

Write-Host '== packing sources =='
if (Test-Path $archive) { Remove-Item $archive -Force }
Push-Location $root
try {
    & tar.exe -czf $archive --exclude 'desktop/node_modules' --exclude 'desktop/bin' --exclude 'desktop/dist' desktop build-resources scripts/build-linux.sh
    if ($LASTEXITCODE -ne 0) { throw 'tar.exe failed' }
} finally {
    Pop-Location
}
Write-Host ("   {0:N1} MB" -f ((Get-Item $archive).Length / 1MB))

Write-Host '== syncing into WSL =='
$wslArchive = ConvertTo-WslPath $archive
$escapedArchive = $wslArchive -replace "'", "'\''"
if ($Clean) { Invoke-Wsl "rm -rf '$WorkDir'" }
Invoke-Wsl "mkdir -p '$WorkDir' && tar -xzf '$escapedArchive' -C '$WorkDir'"

if ($SkipBuild) {
    Write-Host '== build skipped =='
    exit 0
}

Write-Host '== building (native Linux) =='
Invoke-Wsl "cd '$WorkDir' && bash scripts/build-linux.sh"

Write-Host '== copying artifacts back =='
$wslDist = ($WorkDir.TrimEnd('/') + '/dist')
$escapedDist = ConvertTo-WslPath $dist
Invoke-Wsl "cp '$wslDist'/SuperBox-*-x86_64.AppImage '$escapedDist'/ && cp '$wslDist'/SuperBox-*-amd64.deb '$escapedDist'/"

$appimage = Get-ChildItem $dist -Filter 'SuperBox-*-x86_64.AppImage' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
$deb = Get-ChildItem $dist -Filter 'SuperBox-*-amd64.deb' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not $appimage -or -not $deb) { throw 'Linux artifacts were not copied into dist' }

Write-Host '== verifying =='
foreach ($f in @($appimage, $deb)) {
    $localHash = (Get-FileHash $f.FullName -Algorithm SHA256).Hash.ToLower()
    $name = $f.Name -replace "'", "'\''"
    $remote = (& wsl.exe -d $Distro -- bash -c "sha256sum '$wslDist/$name' | cut -d' ' -f1") 2>$null
    if ($remote.Trim() -ne $localHash) { throw "hash mismatch for $($f.Name): $localHash vs $remote" }
    Write-Host ("   {0}  {1:N1} MB  {2}" -f $f.Name, ($f.Length / 1MB), $localHash)
}
$elf = (& wsl.exe -d $Distro -- bash -c "file '$wslDist/$($appimage.Name)' '$wslDist/$($deb.Name)'") 2>$null
Write-Host $elf

Write-Host '== AppImage payload =='
$aiName = $appimage.Name -replace "'", "'\''"
$payload = (& wsl.exe -d $Distro -- bash -c "cd '$wslDist' && rm -rf squashfs-root && './$aiName' --appimage-extract >/dev/null 2>&1 && test -x squashfs-root/superbox && test -f squashfs-root/resources/app.asar && test -s squashfs-root/resources/models/Xenova/all-MiniLM-L6-v2/onnx/model_quantized.onnx && echo PAYLOAD_OK") 2>$null
if ($payload.Trim() -ne 'PAYLOAD_OK') { throw 'AppImage payload is incomplete (superbox, app.asar or ONNX weights missing)' }
Write-Host '   superbox + app.asar + ONNX weights present'

Write-Host '== deb payload =='
$debName = $deb.Name -replace "'", "'\''"
$debOut = (& wsl.exe -d $Distro -- bash -c "dpkg-deb --info '$wslDist/$debName' | sed -n '1,12p'; dpkg-deb --contents '$wslDist/$debName' | grep -E 'opt/SuperBox/superbox$|model_quantized.onnx$|applications/superbox.desktop$'") 2>&1
$debOut | ForEach-Object { Write-Host "   $_" }
$debText = $debOut -join "`n"
if ($debText -notmatch 'model_quantized\.onnx' -or $debText -notmatch 'opt/SuperBox/superbox') { throw 'deb payload is missing the app or ONNX weights' }

Write-Host 'LINUX BUILD OK'
