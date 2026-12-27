[CmdletBinding(DefaultParameterSetName = 'Sign')]
param(
  [Parameter(Mandatory, ParameterSetName = 'Sign')]
  [ValidatePattern('^[0-9a-fA-F]{40}$')]
  [string]$CertificateThumbprint,
  [Parameter(Mandatory, ParameterSetName = 'Sign')]
  [string]$OutputDirectory,
  [Parameter(ParameterSetName = 'Sign')]
  [ValidateSet('CurrentUser', 'LocalMachine')]
  [string]$CertificateStore = 'CurrentUser',
  [Parameter(ParameterSetName = 'Sign')]
  [uri]$TimestampUrl = 'http://timestamp.digicert.com',
  [Parameter(Mandatory, ParameterSetName = 'Verify')]
  [switch]$VerifyOnly
)

$ErrorActionPreference = 'Stop'
$helpers = @('json-save/SaveFile.ps1', 'gifenc/CopyGif.ps1')

function Assert-WindowsHelperSignatures([string]$VendorDirectory, [string]$ExpectedThumbprint) {
  foreach ($helper in $helpers) {
    $signature = Get-AuthenticodeSignature -LiteralPath (Join-Path $VendorDirectory $helper)
    if ($signature.Status -ne 'Valid' -or $signature.SignatureType -ne 'Authenticode' -or -not $signature.SignerCertificate) {
      throw "Windows helper Authenticode signature is not valid: $helper ($($signature.Status))"
    }
    if (-not $signature.TimeStamperCertificate) { throw "Windows helper signature has no trusted timestamp: $helper" }
    if ($ExpectedThumbprint -and $signature.SignerCertificate.Thumbprint -ne $ExpectedThumbprint) {
      throw "Windows helper signature has an unexpected signer: $helper"
    }
    $ExpectedThumbprint = $signature.SignerCertificate.Thumbprint
  }
}

if ($VerifyOnly) {
  Assert-WindowsHelperSignatures (Join-Path $PSScriptRoot '../vendor')
  return
}

if (-not $TimestampUrl.IsAbsoluteUri -or $TimestampUrl.Scheme -notin @('http', 'https')) {
  throw 'An absolute HTTP or HTTPS RFC 3161 timestamp URL is required.'
}
$now = Get-Date
$certificate = Get-ChildItem -LiteralPath "Cert:\$CertificateStore\My" -CodeSigningCert | Where-Object {
  $_.Thumbprint -eq $CertificateThumbprint -and $_.HasPrivateKey -and $_.NotBefore -le $now -and $_.NotAfter -gt $now
} | Select-Object -First 1
if (-not $certificate) {
  throw "No valid code-signing certificate with a private key matches $CertificateThumbprint in $CertificateStore\My."
}

$certificatePath = "Cert:\$CertificateStore\My\$CertificateThumbprint"
$certificate = Get-Item -LiteralPath $certificatePath -ErrorAction Stop
if (-not $certificate.HasPrivateKey) { throw 'The selected code-signing certificate has no private key.' }

$outputPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory).TrimEnd('\', '/')
if (Test-Path -LiteralPath $outputPath) { throw "Output directory already exists: $outputPath" }
$outputParent = [IO.Path]::GetDirectoryName($outputPath)
[IO.Directory]::CreateDirectory($outputParent) | Out-Null
$outputParent = (Resolve-Path -LiteralPath $outputParent).ProviderPath
$stage = Join-Path $outputParent ('.magpie-signing-stage-' + [Guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($stage) | Out-Null

try {
  # Work from the same release allowlist as the existing packer.
  $package = Join-Path $PSScriptRoot 'package.ps1'
  $unsigned = @(& $package -OutputDirectory (Join-Path $stage 'input'))
  $source = Join-Path $stage 'source'
  [IO.Compression.ZipFile]::ExtractToDirectory($unsigned[0], $source)
  $vendor = Join-Path $source 'vendor'
  $hashes = [ordered]@{}
  foreach ($helper in $helpers) {
    $helperPath = Join-Path $vendor $helper
    $signature = Set-AuthenticodeSignature -LiteralPath $helperPath -Certificate $certificate -HashAlgorithm SHA256 -TimestampServer $TimestampUrl.AbsoluteUri
    if ($signature.Status -ne 'Valid') { throw "PowerShell Authenticode signing failed for $helper ($($signature.Status))" }
    if ((Get-Item -LiteralPath $helperPath).Length -gt 64KB) {
      throw "Signed Windows helper exceeds the runtime size limit: $helper"
    }
    $hashes[$helper] = (Get-FileHash -LiteralPath $helperPath -Algorithm SHA256).Hash.ToLowerInvariant()
  }
  Assert-WindowsHelperSignatures $vendor $CertificateThumbprint
  $manifest = Join-Path $vendor 'windows-helpers.json'
  [IO.File]::WriteAllText($manifest, (($hashes | ConvertTo-Json) + [Environment]::NewLine), [Text.UTF8Encoding]::new($false))

  $stagedOutput = Join-Path $stage 'output'
  $signed = @(& (Join-Path $source 'tools/package.ps1') -OutputDirectory $stagedOutput -RequireWindowsSignatures)
  $archive = [IO.Path]::GetFileName($signed[0])
  $sha256 = $signed[1].ToLowerInvariant()
  [IO.File]::WriteAllText($signed[0] + '.sha256', "$sha256  $archive" + [Environment]::NewLine, [Text.UTF8Encoding]::new($false))
  [IO.Directory]::Move($stagedOutput, $outputPath)
  Write-Output (Join-Path $outputPath $archive)
  Write-Output $sha256
} finally {
  $cleanup = Get-Item -LiteralPath $stage
  if ([IO.Path]::GetDirectoryName($cleanup.FullName) -ne $outputParent -or ($cleanup.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Unsafe signing stage cleanup target.'
  }
  Remove-Item -LiteralPath $cleanup.FullName -Recurse -Force
}
