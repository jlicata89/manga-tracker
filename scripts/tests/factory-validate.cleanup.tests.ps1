<#
.SYNOPSIS
    Regression tests for the abandoned-project cleanup in scripts/factory-validate.ps1.

.DESCRIPTION
    Loads the validation script's functions without running it, then creates small, labelled Docker resources for
    throwaway validation project names and checks which ones cleanup removes:
      - an active run (lease held by another process), then the same run after that process is killed
      - an active run of a script that predates leases: old-looking local-time name, fully cached images and a
        fresh temp directory
      - a project with fresh Docker resources behind an old-looking name
      - abandoned projects, with and without a lease, including cached images
      - a lease that cannot be checked
      - the validation owner: the first account claims the daemon, a second account's run stops before cleanup
        (so the owner's projects survive), and an unlabelled marker or an unreachable daemon fails closed. Test
        marker volumes are used; the real 'mtval-validation-owner' marker is never created or changed.
      - temp directories that contain, or are, junctions to a directory outside them
      - unrelated resources: other Compose projects, non-validation names, a volume labelled for a validation project
        but named outside it, and every Docker resource that existed before the test

    Cleanup is limited to the test's own project names (-OnlyProjects), so validation projects that already exist on
    the host are never touched. Every resource the test creates is removed by exact name at the end.

    Requires a local Docker daemon with the nginx:latest and redis:7-alpine images already present; nothing is
    pulled. Exits 0 when every check passes, 1 when a check fails and 127 when the test cannot run.

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts/tests/factory-validate.cleanup.tests.ps1
#>
[CmdletBinding()]
param(
    # Internal: run as a lease holder for the given project until killed.
    [string]$HoldLease
)

Set-StrictMode -Version 3
$ErrorActionPreference = 'Stop'

$scriptPath = Join-Path $PSScriptRoot '..\factory-validate.ps1'
$BudgetMinutes = 22
$RepoRoot = (Get-Location).Path

# Load the validation script's class, functions and $script: settings without running its stages.
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path -LiteralPath $scriptPath).Path, [ref]$null, [ref]$parseErrors)
if ($parseErrors.Count -gt 0) { Write-Host "OPERATIONAL: factory-validate.ps1 has $($parseErrors.Count) parse error(s)."; exit 127 }
foreach ($statement in $ast.EndBlock.Statements) {
    $load = $statement -is [System.Management.Automation.Language.TypeDefinitionAst] -or
        $statement -is [System.Management.Automation.Language.FunctionDefinitionAst] -or
        ($statement -is [System.Management.Automation.Language.AssignmentStatementAst] -and $statement.Left.Extent.Text -like '$script:*')
    if ($load) { . ([scriptblock]::Create($statement.Extent.Text)) }
}

if ($HoldLease) {
    $null = Enter-ProjectLease $HoldLease
    Start-Sleep -Seconds 600
    exit 0
}

$docker = (Get-Command docker.exe -ErrorAction SilentlyContinue).Source
if (-not $docker) { Write-Host 'OPERATIONAL: docker.exe was not found.'; exit 127 }
& $docker info --format '{{.ServerVersion}}' *> $null
if ($LASTEXITCODE -ne 0) { Write-Host 'OPERATIONAL: Docker is not available.'; exit 127 }
foreach ($image in @('nginx:latest', 'redis:7-alpine')) {
    & $docker image inspect $image *> $null
    if ($LASTEXITCODE -ne 0) { Write-Host "OPERATIONAL: the $image image is not present locally; this test does not pull images."; exit 127 }
}

$script:Failures = 0
$script:Checks = 0
function Assert-That([string]$Label, [bool]$Condition, [string]$Detail = '') {
    $script:Checks++
    if ($Condition) { Write-Host "PASS $Label" } else { $script:Failures++; Write-Host "FAIL $Label $Detail" }
}

function Invoke-Docker([string[]]$Arguments) {
    $output = & $docker @Arguments 2>&1
    if ($LASTEXITCODE -ne 0) { throw "docker $($Arguments -join ' ') failed: $output" }
    return $output
}

$created = @{ Containers = @(); Volumes = @(); Networks = @(); Tags = @(); Paths = @() }
$utcNow = [DateTime]::UtcNow
function New-TestProject([double]$StampAgeMinutes) {
    $stamp = $utcNow.AddMinutes(-$StampAgeMinutes).ToString('yyyyMMddHHmmss', [System.Globalization.CultureInfo]::InvariantCulture)
    $name = "mtval-$stamp-" + (-join ((1..6) | ForEach-Object { '{0:x}' -f (Get-Random -Maximum 16) }))
    if ($name -notmatch $script:ProjectPattern) { throw "Test project name $name does not match the validation pattern." }
    return $name
}
function Add-CachedImages([string]$Project) {
    # A fully cached build: the tags point at an image whose creation time is days old.
    foreach ($tag in (Get-ProjectImageTags $Project)) { Invoke-Docker @('tag', 'redis:7-alpine', $tag) | Out-Null; $script:created.Tags += $tag }
}
function Add-FreshResources([string]$Project) {
    $label = "com.docker.compose.project=$Project"
    Invoke-Docker @('volume', 'create', '--label', $label, "${Project}_data") | Out-Null; $script:created.Volumes += "${Project}_data"
    Invoke-Docker @('network', 'create', '--label', $label, "${Project}_default") | Out-Null; $script:created.Networks += "${Project}_default"
    Invoke-Docker @('create', '--label', $label, '--name', "${Project}-web-1", 'nginx:latest') | Out-Null; $script:created.Containers += "${Project}-web-1"
}
function Add-TempDirectory([string]$Project) {
    $path = (Get-ProjectTempPaths $Project)[0]
    New-Item -ItemType Directory -Path $path | Out-Null
    $script:created.Paths += $path
}
function Get-Residue([string]$Project) { return Get-ProjectResidueCount $docker $Project }
function Get-UnrelatedSnapshot([string[]]$Exclude) {
    $lines = @()
    $lines += @(& $docker ps -a --format 'container {{.ID}} {{.Names}} {{.State}}')
    $lines += @(& $docker volume ls --format 'volume {{.Name}}')
    $lines += @(& $docker network ls --format 'network {{.ID}} {{.Name}}')
    $lines += @(& $docker image ls --format 'image {{.ID}} {{.Repository}}:{{.Tag}}')
    $lines += @(Get-ChildItem -LiteralPath ([System.IO.Path]::GetTempPath()) -Filter 'mtval-*' -ErrorAction SilentlyContinue | ForEach-Object { "temp $($_.Name)" })
    $lines += @(Get-ChildItem -LiteralPath $script:LeaseDirectory -ErrorAction SilentlyContinue | ForEach-Object { "lease $($_.Name)" })
    return @($lines | Where-Object { $line = $_; -not ($Exclude | Where-Object { $line.Contains($_) }) } | Sort-Object)
}

$holder = $null
$names = @()
try {
    Write-Host '==== Timestamp parsing ===='
    Assert-That 'RFC 3339 with nine fractional digits' ((ConvertFrom-DockerTimestamp '2026-11-28T15:05:00.123456789Z') -eq [datetime]'2026-11-28T15:05:00')
    Assert-That 'RFC 3339 with an offset' ((ConvertFrom-DockerTimestamp '2026-11-28T10:05:00-05:00') -eq [datetime]'2026-11-28T15:05:00')
    Assert-That 'Go default format (networks)' ((ConvertFrom-DockerTimestamp '2026-11-28 14:51:04.404022505 +0000 UTC') -eq [datetime]'2026-11-28T14:51:04')
    Assert-That 'Go default format with an offset' ((ConvertFrom-DockerTimestamp '2026-11-28 09:51:04 -0500 EST') -eq [datetime]'2026-11-28T14:51:04')
    Assert-That 'unparseable text' ($null -eq (ConvertFrom-DockerTimestamp 'yesterday'))

    Write-Host '==== Credential scrubbing ===='
    $probe = @{ GH_TOKEN = 'probe'; Factory__ConnectionString = 'probe'; FACTORY__OTHER = 'probe'; MTVALTEST_KEEP = 'probe' }
    foreach ($key in $probe.Keys) { Set-Item -Path "Env:$key" -Value $probe[$key] }
    try { $info = New-ToolStartInfo 'C:\Windows\System32\cmd.exe' @('/c', 'exit') @{} $true $false }
    finally { foreach ($key in $probe.Keys) { Remove-Item -Path "Env:$key" -ErrorAction SilentlyContinue } }
    Assert-That 'GitHub tokens are not passed to child processes' (-not $info.EnvironmentVariables.ContainsKey('GH_TOKEN'))
    Assert-That 'Software Factory settings are not passed to child processes, whatever their case' (-not $info.EnvironmentVariables.ContainsKey('Factory__ConnectionString') -and -not $info.EnvironmentVariables.ContainsKey('FACTORY__OTHER'))
    Assert-That 'other variables are passed through' ($info.EnvironmentVariables['MTVALTEST_KEEP'] -eq 'probe')

    Write-Host '==== Integration stage order ===='
    $stage = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Invoke-IntegrationStage' }, $false).Body.Extent.Text
    $leaseAt = $stage.IndexOf('Enter-ProjectLease'); $guardAt = $stage.IndexOf('Invoke-GuardSelfTest'); $stackAt = $stage.IndexOf('Invoke-IsolatedStack')
    Assert-That 'the lease is taken before the guard self-test and the stack create anything' ($leaseAt -ge 0 -and $leaseAt -lt $guardAt -and $guardAt -lt $stackAt)
    Assert-That 'the lease is released in a finally block' ($stage -match '(?s)finally\s*\{\s*Exit-ProjectLease')
    $ownerAt = $stage.IndexOf('Assert-ValidationOwner')
    Assert-That 'the validation owner is verified before the lease is taken' ($ownerAt -ge 0 -and $ownerAt -lt $leaseAt)

    # Old-looking names: 300 minutes is what a local-time stamp from US Eastern looks like after the UTC change.
    $active = New-TestProject 180          # active run holding its lease, cached images only
    $legacyActive = New-TestProject 300    # pre-lease script, local-time name, cached images, fresh temp dir
    $legacyFresh = New-TestProject 300     # pre-lease script, fresh containers, volume and network
    $legacyAbandoned = New-TestProject 300 # pre-lease script, cached images only, no temp dir
    $released = New-TestProject 5          # lease released, fresh resources, recent name
    $legacyRecent = New-TestProject 5      # pre-lease script, recent name
    $unknown = New-TestProject 180         # lease path that cannot be opened as a file
    $foreignVolume = New-TestProject 5     # lease released; its only volume is named outside the project
    $otherAccount = New-TestProject 300    # another account's active run: no lease or temp dir visible from here
    $junctioned = New-TestProject 300      # released lease; temp directories hold links to a directory outside
    $names = @($active, $legacyActive, $legacyFresh, $legacyAbandoned, $released, $legacyRecent, $unknown, $foreignVolume, $otherAccount, $junctioned)
    $decoyVolume = "mtvaltest-decoy-" + (Get-Random -Maximum 999999)
    $decoyNetwork = "mtvaltest-decoy-net-" + (Get-Random -Maximum 999999)
    $decoyTag = "mtval-notaproject-service:validation"
    $suffix = Get-Random -Maximum 999999
    $ownMarker = "mtvaltest-owner-own-$suffix"; $foreignMarker = "mtvaltest-owner-foreign-$suffix"; $unlabelledMarker = "mtvaltest-owner-unlabelled-$suffix"
    $outside = Join-Path ([System.IO.Path]::GetTempPath()) "mtvaltest-outside-$suffix"
    $exclude = $names + @($decoyVolume, $decoyNetwork, 'mtval-notaproject', "mtvaltest-owner-", "mtvaltest-outside-")
    New-Item -ItemType Directory -Path $script:LeaseDirectory -Force | Out-Null
    $before = Get-UnrelatedSnapshot $exclude

    Write-Host '==== Validation owner (one Windows account per Docker daemon) ===='
    function Get-Failure([scriptblock]$Block) { try { & $Block | Out-Null; return $null } catch [ValidationFailure] { return $_.Exception } }
    $me = Get-ValidationIdentity
    $otherSid = 'S-1-5-21-1000000000-1000000000-1000000000-1999'
    $created.Volumes += @($ownMarker, $foreignMarker, $unlabelledMarker)
    Add-CachedImages $otherAccount
    $script:OwnerVerified = $false
    $failure = Get-Failure { Remove-StaleValidationResources -Docker $docker -OnlyProjects @($otherAccount) }
    Assert-That 'cleanup refuses to run before the owner is verified' ($null -ne $failure -and $failure.ExitCode -eq 127)

    $script:OwnerMarkerVolume = $ownMarker
    $failure = Get-Failure { Assert-ValidationOwner $docker }
    Assert-That 'the first run claims the daemon for its account' ($null -eq $failure -and $script:OwnerVerified -and (Get-ValidationOwner $docker) -eq $me)
    $script:OwnerVerified = $false
    $failure = Get-Failure { Assert-ValidationOwner $docker }
    Assert-That 'a later run of the same account is accepted' ($null -eq $failure -and $script:OwnerVerified)

    Invoke-Docker @('volume', 'create', '--label', "$script:OwnerLabel=$otherSid", $foreignMarker) | Out-Null
    $script:OwnerMarkerVolume = $foreignMarker; $script:OwnerVerified = $false
    $failure = Get-Failure { Assert-ValidationOwner $docker; Remove-StaleValidationResources -Docker $docker -OnlyProjects @($otherAccount) }
    Assert-That 'a run from a second account stops with an operational failure' ($null -ne $failure -and $failure.ExitCode -eq 127 -and $failure.Message -match 'belongs to the Windows account')
    Assert-That 'that run removes nothing, so the owning account''s unleased-looking project survives' ((Get-Residue $otherAccount) -eq 2 -and -not $script:OwnerVerified)
    Assert-That 'the owning account''s claim is not replaced' ((Get-ValidationOwner $docker) -eq $otherSid)

    Invoke-Docker @('volume', 'create', $unlabelledMarker) | Out-Null
    $script:OwnerMarkerVolume = $unlabelledMarker
    $failure = Get-Failure { Assert-ValidationOwner $docker }
    Assert-That 'a marker without an owner label fails closed' ($null -ne $failure -and $failure.ExitCode -eq 127 -and -not $script:OwnerVerified)

    $savedHost = $env:DOCKER_HOST
    $env:DOCKER_HOST = "npipe:////./pipe/mtvaltest-no-daemon-$suffix"
    try {
        $script:OwnerMarkerVolume = $ownMarker
        $failure = Get-Failure { Assert-ValidationOwner $docker }
    }
    finally { if ($null -eq $savedHost) { Remove-Item Env:DOCKER_HOST -ErrorAction SilentlyContinue } else { $env:DOCKER_HOST = $savedHost } }
    Assert-That 'an unreachable Docker daemon fails closed' ($null -ne $failure -and $failure.ExitCode -eq 127 -and -not $script:OwnerVerified)

    $script:OwnerMarkerVolume = $ownMarker
    Assert-ValidationOwner $docker

    Write-Host '==== Lease states ===='
    Assert-That 'no lease file reads as None' ((Get-ProjectLeaseState $active) -eq 'None')
    $holder = Start-Process -FilePath (Get-Command powershell.exe).Source -PassThru -WindowStyle Hidden -ArgumentList @(
        '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"", '-HoldLease', $active)
    $script:created.Paths += (Get-LeasePath $active)
    $waited = [Diagnostics.Stopwatch]::StartNew()
    while ((Get-ProjectLeaseState $active) -ne 'Held' -and $waited.Elapsed.TotalSeconds -lt 60) { Start-Sleep -Milliseconds 250 }
    Assert-That 'a lease held by a running process reads as Held' ((Get-ProjectLeaseState $active) -eq 'Held')

    $releasedLease = Enter-ProjectLease $released
    $script:created.Paths += (Get-LeasePath $released)
    $releasedLease.Dispose()
    (Enter-ProjectLease $foreignVolume).Dispose()
    $script:created.Paths += (Get-LeasePath $foreignVolume)
    Assert-That 'a closed lease reads as Released' ((Get-ProjectLeaseState $released) -eq 'Released')
    New-Item -ItemType Directory -Path (Get-LeasePath $unknown) | Out-Null
    $script:created.Paths += (Get-LeasePath $unknown)
    Assert-That 'a lease path that cannot be opened reads as Unknown' ((Get-ProjectLeaseState $unknown) -eq 'Unknown')

    Write-Host '==== Building test projects ===='
    Add-CachedImages $active
    Add-CachedImages $legacyActive; Add-TempDirectory $legacyActive
    Add-FreshResources $legacyFresh
    Add-CachedImages $legacyAbandoned
    Add-FreshResources $released; Add-CachedImages $released; Add-TempDirectory $released
    Add-FreshResources $legacyRecent
    Add-CachedImages $unknown
    # Temp directories that hold a junction to a directory outside them, and one that is itself a junction.
    (Enter-ProjectLease $junctioned).Dispose()
    $script:created.Paths += (Get-LeasePath $junctioned)
    New-Item -ItemType Directory -Path $outside | Out-Null; $script:created.Paths += $outside
    Set-Content -LiteralPath (Join-Path $outside 'keep.txt') -Value 'must survive'
    $junctionedPaths = Get-ProjectTempPaths $junctioned
    New-Item -ItemType Directory -Path $junctionedPaths[0] | Out-Null; $script:created.Paths += $junctionedPaths[0]
    New-Item -ItemType Junction -Path (Join-Path $junctionedPaths[0] 'link') -Target $outside | Out-Null
    New-Item -ItemType Junction -Path $junctionedPaths[1] -Target $outside | Out-Null; $script:created.Paths += $junctionedPaths[1]
    # A volume labelled for a validation project but named outside it, and resources of non-validation projects.
    Invoke-Docker @('volume', 'create', '--label', "com.docker.compose.project=$foreignVolume", $decoyVolume) | Out-Null; $created.Volumes += $decoyVolume
    Invoke-Docker @('network', 'create', '--label', 'com.docker.compose.project=mtval-notaproject', $decoyNetwork) | Out-Null; $created.Networks += $decoyNetwork
    Invoke-Docker @('tag', 'redis:7-alpine', $decoyTag) | Out-Null; $created.Tags += $decoyTag

    Write-Host '==== Cleanup while the active run holds its lease ===='
    Remove-StaleValidationResources -Docker $docker -OnlyProjects ($names + @('mtval-notaproject'))
    Assert-That 'active run with cached images is kept (lease held)' ((Get-Residue $active) -eq 2)
    Assert-That 'pre-lease active run with cached images and an old-looking name is kept (fresh temp dir)' ((Get-Residue $legacyActive) -eq 3)
    Assert-That 'pre-lease project with fresh Docker resources behind an old-looking name is kept' ((Get-Residue $legacyFresh) -eq 3)
    Assert-That 'pre-lease project with a recent name is kept' ((Get-Residue $legacyRecent) -eq 3)
    Assert-That 'project whose lease cannot be checked is kept' ((Get-Residue $unknown) -eq 2)
    Assert-That 'abandoned pre-lease project with cached images is removed' ((Get-Residue $legacyAbandoned) -eq 0)
    Assert-That 'project with a released lease is removed, although its resources are fresh' ((Get-Residue $released) -eq 0)
    Assert-That 'the released lease file is deleted once nothing of its project remains' (-not (Test-Path -LiteralPath (Get-LeasePath $released)))
    Assert-That 'a volume labelled for the project but named outside it is left in place' (@(& $docker volume ls -q --filter "name=^${decoyVolume}$").Count -eq 1)
    Assert-That 'the lease is kept while that volume remains' (Test-Path -LiteralPath (Get-LeasePath $foreignVolume))
    Assert-That 'a non-validation Compose project is left in place' (@(& $docker network ls -q --filter "name=^${decoyNetwork}$").Count -eq 1)
    Assert-That 'an mtval- image outside the project pattern is left in place' (@(& $docker image ls -q $decoyTag).Count -eq 1)
    Assert-That 'the image behind the removed cached tags still exists' (@(& $docker image ls -q 'redis:7-alpine').Count -eq 1)
    Assert-That 'temp directories holding or being junctions are removed' ((Get-Residue $junctioned) -eq 0)
    Assert-That 'the directory those junctions point to and its file are untouched' (Test-Path -LiteralPath (Join-Path $outside 'keep.txt'))

    Write-Host '==== Cleanup after the active run is killed ===='
    & taskkill.exe /PID $holder.Id /T /F 2>&1 | Out-Null
    $holder.WaitForExit(15000) | Out-Null
    Assert-That 'a killed run''s lease reads as Released' ((Get-ProjectLeaseState $active) -eq 'Released')
    Remove-StaleValidationResources -Docker $docker -OnlyProjects $names
    Assert-That 'the killed run''s project is removed' ((Get-Residue $active) -eq 0)
    Assert-That 'the killed run''s lease file is deleted' (-not (Test-Path -LiteralPath (Get-LeasePath $active)))
    Assert-That 'the pre-lease active run is still kept' ((Get-Residue $legacyActive) -eq 3)

    Write-Host '==== Cleanup once the pre-lease projects have aged (cutoff moved past their creation) ===='
    Remove-StaleValidationResources -Docker $docker -OnlyProjects $names -CutoffUtc ([DateTime]::UtcNow.AddMinutes(1))
    Assert-That 'pre-lease project with fresh Docker resources is removed once they are past the cutoff' ((Get-Residue $legacyFresh) -eq 0)
    Assert-That 'pre-lease project is removed once its temp directory is past the cutoff' ((Get-Residue $legacyActive) -eq 0)
    Assert-That 'pre-lease project with a recent name is removed once the name is past the cutoff' ((Get-Residue $legacyRecent) -eq 0)
    Assert-That 'project whose lease cannot be checked is still kept' ((Get-Residue $unknown) -eq 2)

    $after = Get-UnrelatedSnapshot $exclude
    $diff = @(Compare-Object $before $after)
    Assert-That 'every Docker resource, temp directory and lease that existed before the test is unchanged' ($diff.Count -eq 0) (($diff | ForEach-Object { "$($_.SideIndicator) $($_.InputObject)" }) -join '; ')
}
catch {
    $script:Failures++
    Write-Host "FAIL unexpected error: $($_.Exception.Message)"
    Write-Host $_.ScriptStackTrace
}
finally {
    # Resources that cleanup already removed make these commands fail; that is expected, so errors do not stop here.
    $ErrorActionPreference = 'Continue'
    if ($null -ne $holder -and -not $holder.HasExited) { & taskkill.exe /PID $holder.Id /T /F 2>&1 | Out-Null }
    foreach ($name in $created.Containers) { & $docker rm --force $name *> $null }
    foreach ($name in $created.Volumes) { & $docker volume rm $name *> $null }
    foreach ($name in $created.Networks) { & $docker network rm $name *> $null }
    foreach ($tag in $created.Tags) { & $docker image rm $tag *> $null }
    foreach ($path in $created.Paths) { Remove-ValidationDirectory $path }
}

Write-Host ''
Write-Host "Cleanup tests: $($script:Checks - $script:Failures) of $($script:Checks) checks passed."
if ($script:Failures -gt 0) { exit 1 }
exit 0
