# Keep packaging and source verification identical, including in extracted source ZIPs without Git.
function Get-LabPackageFile([string]$ProjectRoot, [switch]$RuntimeOnly) {
  if ($RuntimeOnly) {
    $included = @('package.json','index.mjs','serve.mjs','lib','page','ui','vendor','docs/usage.md','docs/favorites-guide.md','docs/runtime-verification.md','tools/compose.yaml','tools/compose.bun.yaml','tools/docker-start.sh','README.md','CHANGELOG.md','LICENSE','THIRD_PARTY_NOTICES.md','.gitignore','.gitattributes')
  } else {
    $included = @('package.json','index.mjs','serve.mjs','lib','page','ui','vendor','docs/usage.md','docs/favorites-guide.md','docs/publishing.md','docs/runtime-verification.md','tools','tests','README.md','CHANGELOG.md','LICENSE','THIRD_PARTY_NOTICES.md','.gitignore','.gitattributes')
  }
  foreach ($item in $included) {
    foreach ($file in Get-ChildItem -LiteralPath (Join-Path $ProjectRoot $item) -File -Recurse -Force) {
      $relative = $file.FullName.Substring($ProjectRoot.Length + 1).Replace('\','/')
      if ($relative -match '(^|/)(node_modules|\.test-data|\.local-data|dist|screenshots)/' -or
          $relative -match '\.(log|tmp|tgz)(/|$)|(^|/)\.env(\.|/|$)') { continue }
      $file
    }
  }
}
