param([string]$ScriptPath = (Join-Path $PSScriptRoot '..\factory-validate.ps1'))
# Regression test for the Compose isolation guard. Run: powershell -NoProfile -File scripts/tests/factory-validate.guard.tests.ps1
# Loads the validation script's functions without running a stage, then feeds Assert-ComposeIsolation
# hand-built unsafe configurations. Each case must be rejected with an OPERATIONAL failure.
$ErrorActionPreference = 'Stop'
$source = Get-Content -LiteralPath $ScriptPath -Raw
$definitions = $source.Substring(0, $source.IndexOf('$exitCode = 0'))
$definitions = $definitions -replace '(?s)\[CmdletBinding\(\)\]\s*param\(.*?\n\)\r?\n', ''
$RepoRoot = $env:TEMP; $BudgetMinutes = 25
. ([scriptblock]::Create($definitions))

$project = 'mtval-20260101000000-abcdef'; $port = 3250
$svc = "$project-service:validation"; $web = "$project-web:validation"
function New-Safe {
    $json = @"
{"name":"$project","volumes":{"postgres_data":{"name":"${project}_postgres_data"},"redis_data":{"name":"${project}_redis_data"}},
 "services":{
  "postgres":{"image":"postgres:17-alpine","volumes":[{"type":"volume","source":"postgres_data","target":"/var/lib/postgresql/data"}]},
  "redis":{"image":"redis:7-alpine","volumes":[{"type":"volume","source":"redis_data","target":"/data"}]},
  "migrate":{"build":{"context":"."},"image":"$svc","environment":{"DATABASE_URL":"postgresql://manga:x@postgres:5432/manga"}},
  "api":{"build":{"context":"."},"image":"$svc","environment":{"DATABASE_URL":"postgresql://manga:x@postgres:5432/manga","REDIS_URL":"redis://redis:6379","PUBLISHER_SOURCES":"","COMICVINE_API_KEY":""}},
  "worker":{"build":{"context":"."},"image":"$svc","environment":{"DATABASE_URL":"postgresql://manga:x@postgres:5432/manga","REDIS_URL":"redis://redis:6379","PUBLISHER_SOURCES":""}},
  "web":{"build":{"context":"."},"image":"$web","ports":[{"host_ip":"127.0.0.1","published":"$port","target":3000}]}}}
"@
    return $json | ConvertFrom-Json
}

$cases = [ordered]@{
    'safe baseline (must pass)'      = { param($c) }
    'bind mount of library'          = { param($c) $c.services.worker | Add-Member volumes @([pscustomobject]@{type = 'bind'; source = 'D:\Manga'; target = '/library' }) }
    'external live volume'           = { param($c) $c.volumes.postgres_data | Add-Member external $true }
    'foreign volume name'            = { param($c) $c.volumes.postgres_data.name = 'manga-tracker_postgres_data' }
    'live image tag'                 = { param($c) $c.services.api.image = 'manga-tracker-service:local' }
    'published postgres port'        = { param($c) $c.services.postgres | Add-Member ports @([pscustomobject]@{host_ip = '0.0.0.0'; published = '5432'; target = 5432 }) }
    'web on all interfaces'          = { param($c) $c.services.web.ports[0].host_ip = '0.0.0.0' }
    'host networking'                = { param($c) $c.services.worker | Add-Member network_mode 'host' }
    'privileged container'           = { param($c) $c.services.api | Add-Member privileged $true }
    'docker socket via npipe'        = { param($c) $c.services.api | Add-Member volumes @([pscustomobject]@{type = 'npipe'; source = '\\.\pipe\docker_engine'; target = '\\.\pipe\docker_engine' }) }
    'database URL to host'           = { param($c) $c.services.api.environment.DATABASE_URL = 'postgresql://manga:x@host.docker.internal:5432/manga' }
    'live publisher sources'         = { param($c) $c.services.worker.environment.PUBLISHER_SOURCES = 'seven-seas,kodansha' }
    'wrong project name'             = { param($c) $c.name = 'manga-tracker' }
}
$failures = 0
foreach ($case in $cases.GetEnumerator()) {
    $config = New-Safe
    & $case.Value $config
    $rejected = $false; $message = ''
    try { Assert-ComposeIsolation $config $project $port $svc $web *> $null } catch { $rejected = $true; $message = $_.Exception.Message }
    $expectReject = $case.Key -ne 'safe baseline (must pass)'
    $ok = $rejected -eq $expectReject
    if (-not $ok) { $failures++ }
    "{0,-4} {1,-28} {2}" -f ($(if ($ok) { 'ok' } else { 'BAD' })), $case.Key, ($message -replace '^OPERATIONAL: Compose configuration is not isolated: ', 'rejected: ')
}
"guard cases: $($cases.Count), unexpected outcomes: $failures"
exit $failures
