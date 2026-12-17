# intuneatlas installer — downloads the latest standalone Windows release
# and puts it on your PATH. No Node.js required.
#
# Usage:  irm https://intuneatlas.com/install.ps1 | iex

$ErrorActionPreference = "Stop"
# Invoke-WebRequest's default progress-bar rendering is dramatically slower
# for anything but tiny files — a well-known PowerShell issue, especially
# on Windows PowerShell 5.1. The release zip bundles a full Node binary
# (tens of MB), squarely in the range where this bites hard.
$ProgressPreference = "SilentlyContinue"

$repo = "jgeselle/intuneatlas"
$installDir = "$env:LOCALAPPDATA\Programs\intuneatlas"
$zipPath = "$env:TEMP\intuneatlas-windows.zip"

# GitHub's own "latest release" download link, not its API: the API
# allows only 60 unauthenticated requests an hour per IP address, which a
# whole office behind one address runs out of — and then the install
# fails before downloading anything. This link has no such limit.
#
# $env:INTUNEATLAS_CHANNEL = "nightly" before running this takes the nightly
# build instead: what is on main, ahead of the stable release and less tested.
if ($env:INTUNEATLAS_CHANNEL -eq "nightly") {
    Write-Host "Downloading the nightly build..."
    $source = "https://github.com/$repo/releases/download/nightly/intuneatlas-windows.zip"
} else {
    Write-Host "Downloading the latest release..."
    $source = "https://github.com/$repo/releases/latest/download/intuneatlas-windows.zip"
}
Invoke-WebRequest -Uri $source -OutFile $zipPath

if (Test-Path $installDir) {
    Write-Host "Removing previous install..."
    Remove-Item -Recurse -Force $installDir
}
New-Item -ItemType Directory -Force -Path (Split-Path $installDir) | Out-Null

Write-Host "Extracting to $installDir..."
Expand-Archive -Path $zipPath -DestinationPath (Split-Path $installDir) -Force
Remove-Item $zipPath

$exeDir = "$installDir"
$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
if ($userPath -notlike "*$exeDir*") {
    Write-Host "Adding $exeDir to your user PATH..."
    [Environment]::SetEnvironmentVariable("Path", "$userPath;$exeDir", "User")
    # So the check below works without opening a new shell.
    $env:Path = "$env:Path;$exeDir"
}

$version = (& "$exeDir\intuneatlas.exe" --version).Trim()

Write-Host ""
Write-Host "  IntuneAtlas" -ForegroundColor White -NoNewline
Write-Host "  v$version" -ForegroundColor DarkGray
Write-Host "  --------------------------------" -ForegroundColor DarkGray
Write-Host "  Installed to " -ForegroundColor Gray -NoNewline
Write-Host "$exeDir" -ForegroundColor White
Write-Host ""
Write-Host "  Next:" -ForegroundColor White
Write-Host "    intuneatlas ui --tenant <your-tenant>.onmicrosoft.com" -ForegroundColor Gray
Write-Host ""
Write-Host "  Shared instance that survives reboots (elevated terminal):" -ForegroundColor Gray
Write-Host "    intuneatlas ui --persist --host 0.0.0.0 --tenant <your-tenant>.onmicrosoft.com" -ForegroundColor Gray
Write-Host "    intuneatlas ui --stop" -ForegroundColor Gray -NoNewline
Write-Host "   (to remove it)" -ForegroundColor DarkGray
Write-Host ""
Write-Host "  Docs: " -ForegroundColor Gray -NoNewline
Write-Host "https://intuneatlas.com/docs" -ForegroundColor White
Write-Host ""
