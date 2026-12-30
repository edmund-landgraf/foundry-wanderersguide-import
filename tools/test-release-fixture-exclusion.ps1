$ErrorActionPreference = 'Stop'
$root = Join-Path ([IO.Path]::GetTempPath()) ("foundry-fixture-check-" + [Guid]::NewGuid())
$src = Join-Path $root 'source'
$out = Join-Path $root 'output'
try {
  New-Item -ItemType Directory -Path $src | Out-Null
  $manifest = @{
    id = 'amba-bridge'; title = 'Test module'; version = '0.0.1'
    manifest = 'https://raw.githubusercontent.com/edmund-landgraf/foundry-wanderersguide-import/main/manifests/amba-bridge.json'
    download = 'https://github.com/edmund-landgraf/foundry-wanderersguide-import/releases/download/amba-bridge-v0.0.1/module.zip'
    esmodules = @('scripts/runtime.mjs')
    styles = @('styles/runtime.css')
  }
  $utf8 = New-Object System.Text.UTF8Encoding $false
  [IO.File]::WriteAllText((Join-Path $src 'module.json'), ($manifest | ConvertTo-Json -Depth 10), $utf8)
  $files = @(
    'scripts/runtime.mjs', 'styles/runtime.css', 'assets/example.json',
    'scripts/fixtures/secret.json', 'scripts/fixture/secret.json', 'assets/__fixtures__/secret.json',
    'scripts/__mocks__/secret.mjs', 'scripts/TESTS/secret.mjs', 'scripts/test/secret.mjs',
    'scripts/__tests__/secret.mjs', 'assets/test-data/secret.json', 'assets/testdata/secret.json',
    'scripts/runtime.test.mjs', 'scripts/runtime.spec.js', 'assets/secret.fixture.html',
    'scripts/.scratch/private.mjs', 'tests/regression.test.mjs'
  )
  foreach ($rel in $files) {
    $file = Join-Path $src $rel
    New-Item -ItemType Directory -Force (Split-Path -Parent $file) | Out-Null
    Set-Content $file 'fixture guard test'
  }
  & git -C $src init -q
  if ($LASTEXITCODE -ne 0) { throw 'git init failed' }
  & git -C $src add .
  if ($LASTEXITCODE -ne 0) { throw 'git add failed' }
  & git -C $src -c user.name=Test -c user.email=test@example.invalid commit -qm 'fixture verification'
  if ($LASTEXITCODE -ne 0) { throw 'git commit failed' }
  & (Join-Path $PSScriptRoot 'release-module.ps1') -SourceDir $src -ModuleId amba-bridge -OutDir $out -Include @('module.json','scripts/','styles/','assets/','tests/')
  $zip = [IO.Compression.ZipFile]::OpenRead((Join-Path $out 'amba-bridge-v0.0.1/module.zip'))
  try {
    $actual = @($zip.Entries | ForEach-Object FullName | Sort-Object)
    $expected = @('assets/example.json','module.json','scripts/runtime.mjs','styles/runtime.css') | Sort-Object
    if (Compare-Object $expected $actual) { throw "Unexpected archive entries: $($actual -join ', ')" }
    Write-Host "Actual release packager excluded every regression fixture and test."
  } finally { $zip.Dispose() }
} finally {
  Remove-Item -Recurse -Force $root
}
