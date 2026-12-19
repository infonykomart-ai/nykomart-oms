param(
  [string]$Version = "1.0.4",
  [string]$MinRequiredVersion = "",
  [string]$ReleaseNotes = "",
  [switch]$MandatoryUpdate
)

$ErrorActionPreference = "Stop"

$thumbprint = "2CC165AB7014C692E2554BDCE7A785C3B38D8B6E"
$dotnet = "C:\Users\nykol\AppData\Local\Microsoft\dotnet\dotnet.exe"
$iscc = "C:\Users\nykol\AppData\Local\Programs\Inno Setup 6\ISCC.exe"
$root = Split-Path -Parent $PSScriptRoot
$appProject = Join-Path $root "NYKOMART.Tracker.App\NYKOMART.Tracker.App.csproj"
$solution = Join-Path $root "NYKOMART.Tracker.sln"
$publishDir = Join-Path $root "installer\publish"
$installerIss = Join-Path $root "installer\installer.iss"
$outputDir = Join-Path $root "installer\output"
$installerPath = Join-Path $outputDir "NYKOMART-Work-Tracker-Setup-$Version.exe"

if (-not (Test-Path $dotnet)) { throw "dotnet.exe not found: $dotnet" }
if (-not (Test-Path $iscc)) { throw "ISCC.exe not found: $iscc" }

$cert = Get-ChildItem "Cert:\CurrentUser\My\$thumbprint" -ErrorAction SilentlyContinue
if (-not $cert -or -not $cert.HasPrivateKey) {
  throw "Signing certificate with private key not found in CurrentUser\My: $thumbprint"
}
Write-Host "CERT OK: $($cert.Subject)"

function Invoke-Checked([string]$FilePath, [string[]]$Arguments, [string]$Step) {
  Write-Host "STEP: $Step"
  & $FilePath @Arguments
  if ($LASTEXITCODE -ne 0) { throw "$Step failed (exit $LASTEXITCODE)." }
}

Invoke-Checked $dotnet @("test", $solution, "-c", "Release", "-v", "q") "dotnet test"

if (Test-Path $publishDir) { Remove-Item -Recurse -Force $publishDir }
Invoke-Checked $dotnet @(
  "publish", $appProject, "-c", "Release", "-r", "win-x64",
  "--self-contained", "true",
  "-p:PublishReadyToRun=true",
  "-p:DebugType=none",
  "-p:SatelliteResourceLanguages=en",
  "-p:Version=$Version",
  "-p:FileVersion=$Version.0",
  "-p:AssemblyVersion=$Version.0",
  "-o", $publishDir
) "dotnet publish"

# The employee PCs use English. Extra language folders only add size.
Get-ChildItem $publishDir -Directory | Where-Object { $_.Name -ne "en" } | ForEach-Object {
  Remove-Item -Recurse -Force $_.FullName
}

# Supabase Storage rejects objects over 50 MB, so keep the installer lean:
# design-time WinForms assemblies, debugger-only files and XML docs are never
# needed at runtime. Never drop System.Windows.Forms.Primitives.dll: the tray
# icon (NotifyIcon) needs it and the app crashes on start without it.
$dropNames = @(
  "System.Windows.Forms.Design.dll",
  "System.Windows.Forms.Design.Editors.dll",
  "Microsoft.DiaSymReader.Native.amd64.dll",
  "System.Design.dll",
  "System.Drawing.Design.dll",
  "mscordbi.dll"
)
foreach ($name in $dropNames) {
  $p = Join-Path $publishDir $name
  if (Test-Path $p) { Remove-Item -Force $p }
}
Get-ChildItem $publishDir -Filter "mscordaccore*.dll" -File | ForEach-Object { Remove-Item -Force $_.FullName }
Get-ChildItem $publishDir -Filter "*.xml" -File | ForEach-Object { Remove-Item -Force $_.FullName }

$publishedExe = Join-Path $publishDir "NYKOMART.Tracker.exe"
if (-not (Test-Path $publishedExe)) { throw "Published exe not found: $publishedExe" }

function Sign-Artifact([string]$Path) {
  Write-Host "SIGN: $Path"
  $sig = $null
  try {
    $sig = Set-AuthenticodeSignature -FilePath $Path -Certificate $cert -HashAlgorithm SHA256 -TimestampServer "http://timestamp.digicert.com"
  } catch {
    Write-Warning "Timestamp server unavailable for $Path; signing without timestamp."
    $sig = Set-AuthenticodeSignature -FilePath $Path -Certificate $cert -HashAlgorithm SHA256
  }
  if ($sig.Status -eq "NotSigned" -or -not $sig.SignerCertificate) {
    throw "Signing failed for ${Path}: $($sig.Status) $($sig.StatusMessage)"
  }
  Write-Host "SIGNED: $Path Status=$($sig.Status) Signer=$($sig.SignerCertificate.Subject) Thumbprint=$($sig.SignerCertificate.Thumbprint)"
  if ($sig.Status -ne "Valid") {
    throw "Signature is not Valid for $Path`: $($sig.Status) $($sig.StatusMessage)"
  }
}

Sign-Artifact $publishedExe

Invoke-Checked $iscc @("/DMyAppVersion=$Version", $installerIss) "Inno Setup compile"

if (-not (Test-Path $installerPath)) { throw "Installer not found: $installerPath" }
Sign-Artifact $installerPath

$check = Get-AuthenticodeSignature -FilePath $installerPath
$item = Get-Item $installerPath
Write-Host "INSTALLER_READY Path=$installerPath SizeBytes=$($item.Length) Status=$($check.Status) Signer=$($check.SignerCertificate.Subject)"

# Upload step is separate (needs Supabase keys). Next commands:
#   node --env-file=.env.local desktop-app/windows-tracker/scripts/upload-to-supabase.mjs
#   node --env-file=.env.local desktop-app/windows-tracker/scripts/upload-update-manifest.mjs --version $Version
$hash = (Get-FileHash $installerPath -Algorithm SHA256).Hash.ToLowerInvariant()
Write-Host "SHA256 $hash"
Write-Host "NEXT_UPLOAD_VERSION $Version"
if ($MinRequiredVersion) { Write-Host "NEXT_MIN_REQUIRED $MinRequiredVersion" }
if ($MandatoryUpdate) { Write-Host "NEXT_MANDATORY true" }
