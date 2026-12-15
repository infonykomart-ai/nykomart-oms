# Builds, signs (optional) and packages NYKOMART Work Tracker.
# Run from a Windows machine with .NET 10 SDK + Inno Setup 6:
#   powershell -ExecutionPolicy Bypass -File scripts\publish.ps1
# Optional signing (recommended for release):
#   $env:CERT_THUMBPRINT = "<sha1 thumbprint>"
#   $env:ISCC_PATH = "C:\Program Files (x86)\Inno Setup 6\ISCC.exe"

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$app = Join-Path $root "NYKOMART.Tracker.App\NYKOMART.Tracker.App.csproj"
$publish = Join-Path $root "installer\publish"

Write-Host "Running tests..."
dotnet test (Join-Path $root "NYKOMART.Tracker.sln") -c Release

Write-Host "Publishing self-contained win-x64 app..."
if (Test-Path $publish) { Remove-Item -Recurse -Force $publish }
dotnet publish $app -c Release -r win-x64 --self-contained true `
  -p:PublishReadyToRun=true -p:DebugType=none -o $publish

$exe = Join-Path $publish "NYKOMART.Tracker.exe"
if (-not (Test-Path $exe)) { throw "Published exe not found: $exe" }

function Sign-Artifact([string]$path) {
  if (-not $env:CERT_THUMBPRINT) {
    Write-Warning "CERT_THUMBPRINT not set. $path is NOT signed - do not release unsigned builds."
    return
  }
  $signtool = Get-Command signtool.exe -ErrorAction SilentlyContinue
  if ($signtool) {
    Write-Host "Signing $path with signtool..."
    & $signtool.Source sign /sha1 $env:CERT_THUMBPRINT /fd SHA256 /tr http://timestamp.digicert.com /td SHA256 $path
    if ($LASTEXITCODE -ne 0) { throw "signtool failed for $path (exit $LASTEXITCODE)." }
    return
  }
  # signtool comes with the Windows SDK. If it is missing, sign with
  # PowerShell's Authenticode cmdlet using the same certificate from the
  # CurrentUser certificate store.
  $cert = Get-ChildItem "Cert:\CurrentUser\My\$($env:CERT_THUMBPRINT)" -ErrorAction SilentlyContinue
  if (-not $cert) { throw "Code-signing certificate $($env:CERT_THUMBPRINT) was not found in Cert:\CurrentUser\My." }
  Write-Host "Signing $path with Set-AuthenticodeSignature..."
  try {
    $sig = Set-AuthenticodeSignature -FilePath $path -Certificate $cert -HashAlgorithm SHA256 -TimestampServer "http://timestamp.digicert.com"
  } catch {
    Write-Warning "Timestamp server unavailable; signing without a timestamp."
    $sig = Set-AuthenticodeSignature -FilePath $path -Certificate $cert -HashAlgorithm SHA256
  }
  if ($sig.Status -eq "NotSigned" -or -not $sig.SignerCertificate) {
    throw "Signing failed for ${path}: $($sig.Status) $($sig.StatusMessage)"
  }
  if ($sig.Status -ne "Valid") {
    Write-Warning "Signature placed, but Windows does not trust the chain yet ($($sig.Status)): $($sig.StatusMessage). Use a trusted code-signing certificate (or install a test certificate in Trusted Root on test PCs) before release."
  }
  Write-Host "Signature status: $($sig.Status) ($($sig.SignerCertificate.Subject))"
}

Sign-Artifact $exe

$iscc = if ($env:ISCC_PATH) { $env:ISCC_PATH } else { (Get-Command ISCC.exe -ErrorAction SilentlyContinue).Source }
if ($iscc) {
  Write-Host "Building installer..."
  & $iscc (Join-Path $root "installer\installer.iss")
  if ($LASTEXITCODE -ne 0) { throw "Inno Setup failed (exit $LASTEXITCODE)." }
  $outputDir = Join-Path $root "installer\output"
  $installer = Get-ChildItem $outputDir -Filter "*.exe" | Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if (-not $installer) { throw "Installer output was not found in $outputDir." }
  Sign-Artifact $installer.FullName
  Write-Host "Installer output: $($installer.FullName)"
} else {
  Write-Warning "Inno Setup (ISCC.exe) not found. Publish folder is ready at $publish but no installer was built."
}
