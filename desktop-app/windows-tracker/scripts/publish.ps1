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

$signtool = Get-Command signtool.exe -ErrorAction SilentlyContinue
if ($env:CERT_THUMBPRINT -and $signtool) {
  Write-Host "Signing executable..."
  & $signtool.Source sign /sha1 $env:CERT_THUMBPRINT /fd SHA256 /tr http://timestamp.digicert.com /td SHA256 $exe
} elseif ($env:CERT_THUMBPRINT) {
  Write-Warning "CERT_THUMBPRINT set but signtool.exe was not found. EXE is NOT signed."
} else {
  Write-Warning "CERT_THUMBPRINT not set. EXE is NOT signed - do not release unsigned builds."
}

$iscc = if ($env:ISCC_PATH) { $env:ISCC_PATH } else { (Get-Command ISCC.exe -ErrorAction SilentlyContinue).Source }
if ($iscc) {
  Write-Host "Building installer..."
  & $iscc (Join-Path $root "installer\installer.iss")
  Write-Host "Installer output: $(Join-Path $root 'installer\output')"
} else {
  Write-Warning "Inno Setup (ISCC.exe) not found. Publish folder is ready at $publish but no installer was built."
}
