# Build career-ops-clean.zip: the code to hand to another person, with none of this machine's personal data.
# It takes the files git would track (tracked + untracked, minus everything .gitignore excludes: cv.md, config/profile.yml,
# portals.yml, .env, data/, output/, reports/, links.csv, browser profiles ...) and also drops the folders below.
#   powershell -ExecutionPolicy Bypass -File scripts/export-clean.ps1 [-Out <path.zip>]
param([string]$Out = (Join-Path ([Environment]::GetFolderPath('Desktop')) 'career-ops-clean.zip'))
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Set-Location $root

$excludeDirs = @('Q&A/', 'interview-prep/', 'graphify-out/', 'reports/', 'output/', 'data/', 'batch/', 'jds/', 'resume/', '.claude/memory/')
$excludeFiles = @('docs/HANDOFF-local-resume-engine.md', 'HANDOFF.md', 'prompt.md')

$files = git ls-files -co --exclude-standard | Where-Object {
  $f = $_
  (Test-Path -LiteralPath $f -PathType Leaf) -and
  -not ($excludeDirs | Where-Object { $f.StartsWith($_) }) -and
  -not ($excludeFiles -contains $f)
}

$stage = Join-Path ([IO.Path]::GetTempPath()) ("career-ops-export-" + [guid]::NewGuid())
foreach ($f in $files) {
  $dest = Join-Path $stage $f
  New-Item -ItemType Directory -Force -Path (Split-Path $dest) | Out-Null
  Copy-Item -LiteralPath $f -Destination $dest
}
# The answers file is personal (gitignored), but the new person needs its shape: ship the keys with every value blanked
# and the comments (which can quote personal values) removed.
$answers = Join-Path $root 'config/application-answers.yml'
if (Test-Path $answers) {
  $masked = Get-Content $answers | Where-Object { $_ -notmatch '^\s*#' } | ForEach-Object {
    if ($_ -match '^(\s*[A-Za-z0-9_]+:)\s+\S') { "$($Matches[1]) """"" } else { $_ }
  }
  New-Item -ItemType Directory -Force -Path (Join-Path $stage 'config') | Out-Null
  $header = "# Default answers for application forms. Fill every value for the new person (keys are read by packages/apply)."
  Set-Content -Path (Join-Path $stage 'config/application-answers.example.yml') -Value (@($header) + $masked) -Encoding utf8
}
# Empty folders the app expects.
foreach ($d in 'data', 'output', 'reports') {
  New-Item -ItemType Directory -Force -Path (Join-Path $stage $d) | Out-Null
  New-Item -ItemType File -Force -Path (Join-Path $stage "$d/.gitkeep") | Out-Null
}

# Warn about anything personal still inside (names, home path). Fix those before sending.
$hits = Get-ChildItem $stage -Recurse -File | Select-String -Pattern 'Kasbarian|varta|mathew\.kasbarian' -List -ErrorAction SilentlyContinue
if (Test-Path $Out) { Remove-Item $Out -Force }
Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $Out
Remove-Item $stage -Recurse -Force

Write-Host "Wrote $Out ($($files.Count) files)."
if ($hits) {
  Write-Host "Still mentions the original owner (the new agent scrubs these in step 3 of docs/REBUILD-HANDOFF.md):"
  $hits | ForEach-Object { Write-Host ("  " + $_.Path.Substring($stage.Length + 1) + ":" + $_.LineNumber) }
}
