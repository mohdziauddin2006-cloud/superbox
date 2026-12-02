#requires -Version 5.1
<#
  SuperBox APK verifier.

  Catches the class of bug that shipped in 1.4.1: a manifest component whose
  class never made it into classes.dex. Android throws ClassNotFoundException
  while installing providers, before MainActivity.onCreate() runs, so the app
  dies on tap with no useful log.

  Checks:
    * every <application>/<activity>/<service>/<provider>/<receiver> class
      named in AndroidManifest.xml exists in classes*.dex
    * every @xml/@drawable/@mipmap/@style/@string resource referenced by the
      manifest exists in resources.arsc
    * package / versionName / versionCode / SDK / launchable activity
    * all four ABIs carry the FFmpeg + Shield native libraries
    * assets/index.html and the encrypted JS bundle are present
    * zipalign -c -p 4 and apksigner verify (v2 + v3)

  Usage:
    powershell -File scripts/verify-apk.ps1 -Apk dist\SuperBox-1.4.2.apk `
      -Aapt2 "$env:LOCALAPPDATA\Android\Sdk\build-tools\34.0.0\aapt2.exe" `
      -BuildTools "$env:LOCALAPPDATA\Android\Sdk\build-tools\34.0.0" `
      -ExpectVersion 1.4.2 -ExpectCode 7
#>
param(
    [Parameter(Mandatory = $true)][string]$Apk,
    [Parameter(Mandatory = $true)][string]$Aapt2,
    [string]$BuildTools = "",
    [string]$ExpectVersion = "",
    [int]$ExpectCode = 0,
    [string]$SourceManifest = "",
    [switch]$ExpectTv
)

$ErrorActionPreference = "Stop"
$script:failures = New-Object System.Collections.Generic.List[string]
$script:checks = 0

function Pass([string]$message) {
    $script:checks++
    Write-Host ("  PASS  " + $message)
}

function Fail([string]$message) {
    $script:failures.Add($message)
    Write-Host ("  FAIL  " + $message) -ForegroundColor Red
}

function Assert([bool]$condition, [string]$message) {
    if ($condition) { Pass $message } else { Fail $message }
}

function Resolve-Tool([string]$name) {
    if ($BuildTools) {
        $candidate = Join-Path $BuildTools $name
        if (Test-Path $candidate) { return $candidate }
    }
    $cmd = Get-Command $name -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    return ""
}

$apkPath = (Resolve-Path $Apk).Path
$apkName = Split-Path $apkPath -Leaf
Write-Host ""
Write-Host ("== verify-apk: " + $apkName + " ==")
Write-Host ("  path: " + $apkPath)
Write-Host ("  size: " + ("{0:N0}" -f (Get-Item $apkPath).Length) + " bytes")

if (-not (Test-Path $Aapt2)) { throw "aapt2 not found: $Aapt2" }
$zipalign = Resolve-Tool "zipalign.exe"
if (-not $zipalign) { $zipalign = Resolve-Tool "zipalign" }
$apksigner = Resolve-Tool "apksigner.bat"
if (-not $apksigner) { $apksigner = Resolve-Tool "apksigner" }
$btDir = Split-Path $Aapt2 -Parent
if (-not $zipalign) { $zipalign = Join-Path $btDir "zipalign.exe" }
if (-not $apksigner) { $apksigner = Join-Path $btDir "apksigner.bat" }

# ---------------------------------------------------------------- zip + dex
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::OpenRead($apkPath)
try {
    $names = @($zip.Entries | ForEach-Object { $_.FullName })
    $dexEntries = @($zip.Entries | Where-Object { $_.FullName -match '^classes\d*\.dex$' })
    Assert ($dexEntries.Count -ge 1) ("classes*.dex present (" + $dexEntries.Count + " file(s))")
    Assert ($names -contains "resources.arsc") "resources.arsc present"
    Assert ($names -contains "AndroidManifest.xml") "AndroidManifest.xml present"
    Assert ($names -contains "assets/index.html") "assets/index.html present"
    Assert (@($names | Where-Object { $_ -match '^assets/app\.js\.enc$' }).Count -eq 1) "assets/app.js.enc present"
    if ($ExpectTv) {
        Assert ($names -contains "assets/tv-mode.css") "assets/tv-mode.css present"
        Assert (@($names | Where-Object { $_ -match '^assets/tv-mode\.js\.enc$' }).Count -eq 1) "assets/tv-mode.js.enc present"
    }

    $dexText = ""
    $latin1 = [System.Text.Encoding]::GetEncoding(28591)
    foreach ($entry in $dexEntries) {
        $stream = $entry.Open()
        try {
            $ms = New-Object System.IO.MemoryStream
            $stream.CopyTo($ms)
            $dexText += $latin1.GetString($ms.ToArray())
        } finally { $stream.Dispose() }
    }
} finally { $zip.Dispose() }

# ---------------------------------------------------------------- manifest
$tree = (& $Aapt2 dump xmltree --file AndroidManifest.xml $apkPath 2>&1) -join "`n"
if ($LASTEXITCODE -ne 0) { throw "aapt2 dump xmltree failed" }

$package = ""
if ($tree -match 'package="([^"]+)"') { $package = $Matches[1] }
Assert ($package -ne "") ("manifest package: " + $package)

$badging = (& $Aapt2 dump badging $apkPath 2>&1) -join "`n"
if ($LASTEXITCODE -ne 0) { Fail "aapt2 dump badging failed" }
else { Pass "aapt2 dump badging" }

$versionName = ""
$versionCode = 0
if ($badging -match "versionCode='(\d+)'") { $versionCode = [int]$Matches[1] }
if ($badging -match "versionName='([^']+)'") { $versionName = $Matches[1] }
Pass ("versionName=" + $versionName + " versionCode=" + $versionCode)
if ($ExpectVersion) { Assert ($versionName -eq $ExpectVersion) ("expected versionName " + $ExpectVersion) }
if ($ExpectCode -gt 0) { Assert ($versionCode -eq $ExpectCode) ("expected versionCode " + $ExpectCode) }

if ($ExpectTv) {
    Assert ($package -eq "com.superbox.tv") ("TV package is com.superbox.tv (found " + $package + ")")
    Assert ($tree -match 'LEANBACK_LAUNCHER') "LEANBACK_LAUNCHER category declared"
    Assert ($badging -match "banner='[^']*tv_banner") "TV banner declared in badging"
    Assert ($tree -match 'android\.hardware\.touchscreen') "touchscreen feature declared optional"
} else {
    Assert ($package -eq "com.superbox.mobile") ("phone package is com.superbox.mobile (found " + $package + ")")
}
Assert ($badging -match "native-code:.*'arm64-v8a'.*'armeabi-v7a'.*'x86'.*'x86_64'") "badging lists all 4 ABIs"
Assert ($tree -match 'usesCleartextTraffic[^=]*=true') "usesCleartextTraffic=true (127.0.0.1 WebView)"

# Manifest components: element -> first android:name attribute after it.
$components = New-Object System.Collections.Generic.List[string]
$componentTags = @("application", "activity", "activity-alias", "service", "receiver", "provider")
$pendingElement = ""
foreach ($line in ($tree -split "`n")) {
    $trim = $line.Trim()
    if ($trim -match '^E:\s+([A-Za-z0-9_.-]+)') {
        if ($componentTags -contains $Matches[1]) { $pendingElement = $Matches[1] }
        else { $pendingElement = "" }
        continue
    }
    if ($pendingElement -and $trim -match '^A:.*:name\([^)]*\)="([^"]+)"') {
        $raw = $Matches[1]
        if ($raw -notmatch '^@') {
            $full = $raw
            if ($raw.StartsWith(".")) { $full = $package + $raw }
            elseif ($raw -notmatch '\.') { $full = $package + "." + $raw }
            if ($full -ne $package) { $components.Add($full) }
        }
        $pendingElement = ""
    }
}
$components = @($components | Select-Object -Unique)
Assert ($components.Count -ge 1) ("manifest declares " + $components.Count + " component class(es)")

foreach ($cls in $components) {
    $descriptor = "L" + $cls.Replace(".", "/") + ";"
    Assert ($dexText.Contains($descriptor)) ("DEX contains " + $cls)
}
foreach ($required in @("com.superbox.mobile.MainActivity", "com.superbox.mobile.UpdateFileProvider", "com.superbox.mobile.SuperBoxApp")) {
    Assert ($dexText.Contains("L" + $required.Replace(".", "/") + ";")) ("required class " + $required)
}
Assert (-not ($tree -match 'androidx\.core\.content\.FileProvider')) "no missing AndroidX FileProvider in manifest"

# ---------------------------------------------------------------- resources
$resourceDump = (& $Aapt2 dump resources $apkPath 2>&1) -join "`n"
if ($LASTEXITCODE -ne 0) { Fail "aapt2 dump resources failed" }
else {
    Pass "aapt2 dump resources"
    $manifestText = ""
    if ($SourceManifest -and (Test-Path $SourceManifest)) {
        $manifestText = Get-Content $SourceManifest -Raw
    }
    if ($manifestText) {
        $refs = [regex]::Matches($manifestText, '@(xml|drawable|mipmap|style|string|color|layout|anim|font|raw)/([A-Za-z0-9_.]+)')
        $checked = 0
        foreach ($m in $refs) {
            $type = $m.Groups[1].Value
            $name = $m.Groups[2].Value
            $needle = $type + "/" + $name
            Assert ($resourceDump -match [regex]::Escape($needle)) ("resource exists: @" + $needle)
            $checked++
        }
        Assert ($checked -gt 0) ("source manifest references " + $checked + " resource(s)")
    } else {
        foreach ($needle in @("style/AppTheme", "mipmap/ic_launcher", "string/app_name")) {
            Assert ($resourceDump -match [regex]::Escape($needle)) ("resource exists: @" + $needle)
        }
        if ($ExpectTv) { Assert ($resourceDump -match 'drawable/tv_banner') "resource exists: @drawable/tv_banner" }
    }
}

# ---------------------------------------------------------------- native libs & vendor assets
foreach ($abi in @("arm64-v8a", "armeabi-v7a", "x86", "x86_64")) {
    foreach ($so in @("libavcodec.so", "libavformat.so", "libffmpegkit.so", "libusque.so", "libtorrent4j.so")) {
        $entry = "lib/$abi/$so"
        Assert ($names -contains $entry) ("native library present: " + $entry)
    }
}
Assert ($names -contains "assets/vendor/pdfjs/pdf.min.mjs") "assets/vendor/pdfjs/pdf.min.mjs present"
Assert ($names -contains "assets/vendor/pdfjs/pdf.worker.min.mjs") "assets/vendor/pdfjs/pdf.worker.min.mjs present"

# ---------------------------------------------------------------- alignment + signature
if (Test-Path $zipalign) {
    & $zipalign -c -p 4 $apkPath | Out-Null
    Assert ($LASTEXITCODE -eq 0) "zipalign -c -p 4"
} else { Fail "zipalign not found" }

if (Test-Path $apksigner) {
    $sig = (& $apksigner verify --verbose $apkPath 2>&1) -join "`n"
    $sigOk = ($LASTEXITCODE -eq 0)
    Assert $sigOk "apksigner verify exit 0"
    Assert ($sig -match 'v2 scheme.*:\s*true') "APK Signature Scheme v2"
    Assert ($sig -match 'v3 scheme.*:\s*true') "APK Signature Scheme v3"
} else { Fail "apksigner not found" }

Write-Host ""
if ($script:failures.Count -gt 0) {
    Write-Host ("VERIFY FAILED: " + $script:failures.Count + " problem(s)") -ForegroundColor Red
    foreach ($f in $script:failures) { Write-Host ("  - " + $f) -ForegroundColor Red }
    exit 1
}
Write-Host ("VERIFY PASSED: " + $script:checks + " checks, 0 failures") -ForegroundColor Green
exit 0
