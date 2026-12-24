# Restart Hatch's official watcher with AI reviews on. Uses ANTHROPIC_API_KEY from this shell, or
# asks for the key (typing is hidden), and reads the Stellar keys from the Stellar CLI. Nothing is written to a file, but
# the running container holds the keys, so anyone who can use Docker on this PC can read them.
#   Another Anthropic-compatible API:  -BaseUrl https://... -Model <its model id>
#   Turn reviews off again:            -Off
param([switch]$Off, [string]$BaseUrl = '', [string]$Model = '')
$names = 'HATCH_BOT_SECRET', 'HATCH_ORACLE_SECRET', 'HATCH_REVIEWER_SECRET', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'HATCH_REVIEW_MODEL'
$before = @{}
foreach ($n in $names) { $before[$n] = [Environment]::GetEnvironmentVariable($n, 'Process') }
function Get-StellarSecret($name) {
  $s = stellar keys show $name
  if ($LASTEXITCODE -ne 0 -or -not $s) { throw "Couldn't read the Stellar CLI key '$name'" }
  "$s".Trim()
}
try {
  $env:HATCH_BOT_SECRET = Get-StellarSecret 'hatch-watcher'
  $env:HATCH_ORACLE_SECRET = Get-StellarSecret 'hatch-deployer'
  $env:HATCH_REVIEWER_SECRET = ''
  $env:ANTHROPIC_API_KEY = ''
  $env:ANTHROPIC_BASE_URL = $BaseUrl
  $env:HATCH_REVIEW_MODEL = $Model
  if (-not $Off) {
    $env:HATCH_REVIEWER_SECRET = Get-StellarSecret 'hatch-reviewer'
    $key = $before['ANTHROPIC_API_KEY']
    if (-not $key) {
      $typed = Read-Host 'API key (hidden)' -AsSecureString
      $key = (New-Object System.Net.NetworkCredential('', $typed)).Password.Trim()
    }
    if (-not $key) { throw 'No key given. Nothing was changed.' }
    if (-not $BaseUrl -and -not $key.StartsWith('sk-ant-')) { throw 'That is not a Claude API key (it starts with sk-ant-). Nothing was changed.' }
    $env:ANTHROPIC_API_KEY = $key
  }
  docker compose -p hatch -f "$PSScriptRoot\compose.yml" up -d --build
  if ($LASTEXITCODE -ne 0) { throw 'Docker could not start the watcher.' }
} finally {
  foreach ($n in $names) { [Environment]::SetEnvironmentVariable($n, $before[$n], 'Process') }
}
