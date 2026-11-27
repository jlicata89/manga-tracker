<#
.SYNOPSIS
    Repository-owned validation for Manga Tracker, suitable for unattended Software Factory execution.

.DESCRIPTION
    Stages:
      Static       npm ci, npm run check (tsc, eslint, prettier), npm run build
      Unit         npm test
      Integration  Isolated Docker Compose stack, PostgreSQL/API/queue/worker-health integration suites,
                   synthetic seed, Playwright browser tests and the container restart persistence check
      All          Static, Unit, then Integration

    Isolation guarantees for the Integration stage (enforced by this script, not by the compose file):
      - A unique Compose project name (mtval-<timestamp>-<random>) passed with --project-name, which overrides
        the 'name: manga-tracker' of the live application.
      - Unique image tags, so the live application's manga-tracker-*:local images are never rebuilt or retagged.
      - A generated --env-file; the checkout's .env (which may hold live credentials) is never read, and
        compose-related variables inherited from the parent process are removed.
      - Random disposable database and admin passwords. Live publisher collection and Comic Vine are disabled.
      - A free loopback-only web port in 3200-3299 (never 3000, 3100, 5080, 5432 or 5433).
      - The rendered compose configuration is rejected before start-up if it contains bind mounts, external or
        foreign volumes, host networking, privileged containers, devices, secrets/configs, extra published ports,
        foreign image tags, or database/Redis URLs that do not point at the project's own services.
      - try/finally teardown removes only the resources of the project created by this execution, after
        re-checking the project name. Volumes of any other Compose project are never touched.

    Exit codes:
      0    all requested stages passed
      1    a validation command failed (code or test problem)
      127  operational problem: missing tool, Docker unavailable, or isolation could not be established.
           Software Factory classifies exit code 127 as an operational failure, so it does not spend an
           implementation repair attempt on it.

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts/factory-validate.ps1 -Stage All
#>
[CmdletBinding()]
param(
    [ValidateSet('Static', 'Unit', 'Integration', 'All')]
    [string]$Stage = 'All',
    [string]$RepoRoot = (Get-Location).Path,
    # Software Factory kills each validation command after 30 minutes. Steps share this budget and teardown
    # runs with its own short timeouts afterwards, so cleanup still happens inside the factory's limit.
    [ValidateRange(5, 28)]
    [int]$BudgetMinutes = 25
)

Set-StrictMode -Version 3
$ErrorActionPreference = 'Stop'

$script:OperationalExit = 127
$script:Deadline = (Get-Date).AddMinutes($BudgetMinutes)
$RepoRoot = (Resolve-Path -LiteralPath $RepoRoot).Path

class ValidationFailure : System.Exception {
    [int]$ExitCode
    ValidationFailure([string]$message, [int]$exitCode) : base($message) { $this.ExitCode = $exitCode }
}

function Fail-Operational([string]$Message) { throw [ValidationFailure]::new("OPERATIONAL: $Message", $script:OperationalExit) }
function Fail-Validation([string]$Message) { throw [ValidationFailure]::new("FAILED: $Message", 1) }
function Write-Section([string]$Text) { Write-Host ''; Write-Host "==== $Text ====" }

# Variables that could redirect the stack or tests at non-test resources. They are removed from every child
# process; the Integration stage supplies its own values through a generated env file.
$script:ScrubbedVariables = @(
    'DATABASE_URL', 'REDIS_URL', 'POSTGRES_PASSWORD', 'ADMIN_PASSWORD', 'APP_URL', 'WEB_PORT', 'API_BASE_URL',
    'PUBLISHER_SOURCES', 'COMICVINE_API_KEY', 'VIZ_ONIX_FILE', 'LIBRARY_PATH', 'HOLDING_PATH', 'JOB_INTERVAL_MS',
    'LOG_LEVEL', 'COMPOSE_FILE', 'COMPOSE_PROJECT_NAME', 'COMPOSE_PROFILES', 'COMPOSE_ENV_FILES',
    'COMPOSE_PATH_SEPARATOR', 'PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE'
)

function Resolve-Tool([string]$Name) {
    # Get-Command never searches the current directory, unlike Process.Start, so a file planted in the
    # worktree cannot shadow the real tool. Refuse anything that still resolves inside the checkout.
    $command = Get-Command -Name $Name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $command) { Fail-Operational "Required tool '$Name' is not installed or not on PATH." }
    $path = $command.Source
    if ($path.StartsWith($RepoRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
        Fail-Operational "Tool '$Name' resolved inside the repository ($path); refusing to run it."
    }
    return $path
}

function ConvertTo-CommandLine([string[]]$Arguments) {
    $quoted = foreach ($argument in $Arguments) {
        if ($argument -eq '') { '""' }
        elseif ($argument -notmatch '[\s"]') { $argument }
        else {
            # Windows CommandLineToArgvW quoting: double backslashes that precede a quote, escape the quote.
            $escaped = [regex]::Replace($argument, '(\\*)"', '$1$1\"')
            $escaped = [regex]::Replace($escaped, '(\\+)$', '$1$1')
            '"' + $escaped + '"'
        }
    }
    return ($quoted -join ' ')
}

function Get-RemainingMilliseconds([int]$CapMinutes) {
    $remaining = [int][Math]::Floor(($script:Deadline - (Get-Date)).TotalMilliseconds)
    if ($remaining -le 0) { Fail-Validation "Validation time budget of $BudgetMinutes minutes was exhausted." }
    return [Math]::Min($remaining, $CapMinutes * 60000)
}

function Invoke-Tool {
    param(
        [Parameter(Mandatory)] [string]$Executable,
        [string[]]$Arguments = @(),
        [hashtable]$Environment = @{},
        [int]$TimeoutMilliseconds = 600000,
        [switch]$CaptureOutput,
        [switch]$AllowFailure,
        [switch]$OperationalOnFailure
    )
    $display = "$([System.IO.Path]::GetFileName($Executable)) $($Arguments -join ' ')"
    Write-Host "> $display"
    $info = New-Object System.Diagnostics.ProcessStartInfo
    $info.FileName = $Executable
    $info.Arguments = ConvertTo-CommandLine $Arguments
    $info.WorkingDirectory = $RepoRoot
    $info.UseShellExecute = $false
    $info.RedirectStandardOutput = [bool]$CaptureOutput
    foreach ($name in $script:ScrubbedVariables) { if ($info.EnvironmentVariables.ContainsKey($name)) { $info.EnvironmentVariables.Remove($name) } }
    foreach ($key in $Environment.Keys) { $info.EnvironmentVariables[$key] = [string]$Environment[$key] }

    $process = [System.Diagnostics.Process]::Start($info)
    $outputTask = $null
    if ($CaptureOutput) { $outputTask = $process.StandardOutput.ReadToEndAsync() }
    if (-not $process.WaitForExit($TimeoutMilliseconds)) {
        & taskkill.exe /PID $process.Id /T /F 2>&1 | Out-Null
        $process.WaitForExit(15000) | Out-Null
        $message = "'$display' exceeded its $([int]($TimeoutMilliseconds / 1000)) second limit and was stopped."
        if ($AllowFailure) { Write-Warning $message; return $null }
        Fail-Validation $message
    }
    $process.WaitForExit()
    $output = if ($null -ne $outputTask) { $outputTask.Result } else { $null }
    if ($process.ExitCode -ne 0) {
        $message = "'$display' exited with code $($process.ExitCode)."
        if ($AllowFailure) { Write-Warning $message }
        elseif ($OperationalOnFailure) { Fail-Operational $message }
        else { Fail-Validation $message }
    }
    if ($CaptureOutput) { return $output }
    return $process.ExitCode
}

function Assert-Workspace {
    foreach ($required in @('package.json', 'package-lock.json')) {
        if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot $required))) {
            Fail-Operational "$required is missing from $RepoRoot; the application has not been merged into this branch."
        }
    }
}

function Invoke-StaticStage {
    Write-Section 'Static: dependency install, type check, lint, format, build'
    Assert-Workspace
    $npm = Resolve-Tool 'npm.cmd'
    Invoke-Tool $npm @('ci', '--no-audit', '--no-fund') -TimeoutMilliseconds (Get-RemainingMilliseconds 12) | Out-Null
    Invoke-Tool $npm @('run', 'check') -TimeoutMilliseconds (Get-RemainingMilliseconds 10) | Out-Null
    Invoke-Tool $npm @('run', 'build') -TimeoutMilliseconds (Get-RemainingMilliseconds 10) | Out-Null
}

function Invoke-UnitStage {
    Write-Section 'Unit tests'
    Assert-Workspace
    if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot 'node_modules'))) { Fail-Operational 'node_modules is missing; run the Static stage first.' }
    $npm = Resolve-Tool 'npm.cmd'
    Invoke-Tool $npm @('test') -TimeoutMilliseconds (Get-RemainingMilliseconds 10) | Out-Null
}

function Get-PropertyValue($Object, [string]$Name) {
    if ($null -eq $Object) { return $null }
    $property = $Object.PSObject.Properties[$Name]
    if ($null -eq $property) { return $null }
    return $property.Value
}

function Get-FreeLoopbackPort {
    $reserved = @(3000, 3100, 5080, 5432, 5433)
    $candidates = 3200..3299 | Where-Object { $reserved -notcontains $_ } | Get-Random -Count 100
    foreach ($port in $candidates) {
        $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $port)
        try { $listener.Start(); return $port } catch { continue } finally { try { $listener.Stop() } catch { } }
    }
    Fail-Operational 'No free loopback port was found in 3200-3299.'
}

function Assert-ComposeIsolation($Config, [string]$Project, [int]$Port, [string]$ServiceImage, [string]$WebImage) {
    $problems = New-Object System.Collections.Generic.List[string]
    if ((Get-PropertyValue $Config 'name') -ne $Project) { $problems.Add("project name is '$(Get-PropertyValue $Config 'name')'") }
    foreach ($section in @('secrets', 'configs')) { if ($null -ne (Get-PropertyValue $Config $section)) { $problems.Add("top-level '$section' are not permitted") } }

    $declaredVolumes = @{}
    $volumes = Get-PropertyValue $Config 'volumes'
    if ($null -ne $volumes) {
        foreach ($volume in $volumes.PSObject.Properties) {
            $declaredVolumes[$volume.Name] = $true
            if ((Get-PropertyValue $volume.Value 'external') -eq $true) { $problems.Add("volume '$($volume.Name)' is external") }
            $volumeName = Get-PropertyValue $volume.Value 'name'
            if ($null -ne $volumeName -and -not ([string]$volumeName).StartsWith("${Project}_")) { $problems.Add("volume '$($volume.Name)' is named '$volumeName' outside the project") }
            if ($null -ne (Get-PropertyValue $volume.Value 'driver_opts')) { $problems.Add("volume '$($volume.Name)' sets driver_opts") }
        }
    }

    $services = Get-PropertyValue $Config 'services'
    if ($null -eq $services) { $problems.Add('no services were rendered') }
    else {
        foreach ($entry in $services.PSObject.Properties) {
            $name = $entry.Name; $service = $entry.Value
            if ((Get-PropertyValue $service 'privileged') -eq $true) { $problems.Add("$name is privileged") }
            foreach ($key in @('network_mode', 'pid', 'ipc', 'userns_mode', 'cap_add', 'devices', 'volumes_from', 'secrets', 'configs')) {
                if ($null -ne (Get-PropertyValue $service $key)) { $problems.Add("$name sets '$key'") }
            }
            foreach ($mount in @(Get-PropertyValue $service 'volumes')) {
                if ($null -eq $mount) { continue }
                $type = Get-PropertyValue $mount 'type'
                if ($type -eq 'tmpfs') { continue }
                $source = Get-PropertyValue $mount 'source'
                if ($type -ne 'volume' -or -not $declaredVolumes.ContainsKey([string]$source)) { $problems.Add("$name mounts $type '$source'") }
            }
            $ports = @(Get-PropertyValue $service 'ports' | Where-Object { $null -ne $_ })
            if ($ports.Count -gt 0) {
                $only = $ports[0]
                $ok = $name -eq 'web' -and $ports.Count -eq 1 -and (Get-PropertyValue $only 'host_ip') -eq '127.0.0.1' -and
                    [string](Get-PropertyValue $only 'published') -eq [string]$Port -and [string](Get-PropertyValue $only 'target') -eq '3000'
                if (-not $ok) { $problems.Add("$name publishes ports other than 127.0.0.1:${Port}->3000") }
            }
            if ($null -ne (Get-PropertyValue $service 'build')) {
                $expected = if ($name -eq 'web') { $WebImage } else { $ServiceImage }
                if ((Get-PropertyValue $service 'image') -ne $expected) { $problems.Add("$name builds image '$(Get-PropertyValue $service 'image')' instead of '$expected'") }
            }
            $environment = Get-PropertyValue $service 'environment'
            foreach ($pair in @(@('DATABASE_URL', 'postgres'), @('REDIS_URL', 'redis'))) {
                $value = Get-PropertyValue $environment $pair[0]
                if ($null -ne $value) {
                    try { $hostName = ([System.Uri][string]$value).Host } catch { $hostName = '<unparseable>' }
                    if ($hostName -ne $pair[1]) { $problems.Add("$name $($pair[0]) targets host '$hostName'") }
                }
            }
            foreach ($disabled in @('PUBLISHER_SOURCES', 'COMICVINE_API_KEY')) {
                $value = Get-PropertyValue $environment $disabled
                if ($null -ne $value -and [string]$value -ne '') { $problems.Add("$name $disabled is not empty") }
            }
        }
        foreach ($required in @('postgres', 'redis', 'api', 'worker', 'web')) {
            if ($null -eq $services.PSObject.Properties[$required]) { $problems.Add("required service '$required' is missing") }
        }
    }
    if ($problems.Count -gt 0) { Fail-Operational ("Compose configuration is not isolated: " + ($problems -join '; ') + '.') }
    Write-Host "Compose isolation verified for project $Project on 127.0.0.1:$Port."
}

function Get-ProjectResources([string]$Docker, [string]$Project) {
    $filter = "label=com.docker.compose.project=$Project"
    $found = @()
    foreach ($kind in @(@('ps', '-a', '-q'), @('volume', 'ls', '-q'), @('network', 'ls', '-q'))) {
        $output = Invoke-Tool $Docker ($kind + @('--filter', $filter)) -CaptureOutput -AllowFailure -TimeoutMilliseconds 60000
        if ($output) { $found += @($output -split "`r?`n" | Where-Object { $_ }) }
    }
    return $found
}

function Invoke-IntegrationStage {
    Write-Section 'Integration: isolated Docker Compose stack'
    Assert-Workspace
    foreach ($required in @('docker-compose.yml', 'tests\restart.integration.mjs', 'node_modules\@playwright\test\cli.js')) {
        if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot $required))) { Fail-Operational "$required is missing; run the Static stage first." }
    }
    $docker = Resolve-Tool 'docker.exe'
    $node = Resolve-Tool 'node.exe'
    Invoke-Tool $docker @('info', '--format', '{{.ServerVersion}}') -TimeoutMilliseconds 60000 -OperationalOnFailure | Out-Null
    Invoke-Tool $docker @('compose', 'version') -TimeoutMilliseconds 60000 -OperationalOnFailure | Out-Null

    $suffix = -join ((1..6) | ForEach-Object { '{0:x}' -f (Get-Random -Maximum 16) })
    $project = 'mtval-' + (Get-Date -Format 'yyyyMMddHHmmss') + '-' + $suffix
    $projectPattern = '^mtval-\d{14}-[0-9a-f]{6}$'
    if ($project -notmatch $projectPattern) { Fail-Operational "Generated project name '$project' is invalid." }
    if (@(Get-ProjectResources $docker $project).Count -gt 0) { Fail-Operational "Docker resources already exist for project $project." }

    $port = Get-FreeLoopbackPort
    $serviceImage = "${project}-service:validation"
    $webImage = "${project}-web:validation"
    $postgresPassword = [guid]::NewGuid().ToString('N')
    $adminPassword = [guid]::NewGuid().ToString('N')
    $appUrl = "http://localhost:$port"
    $tempDirectory = Join-Path ([System.IO.Path]::GetTempPath()) $project
    New-Item -ItemType Directory -Path $tempDirectory | Out-Null
    $envFile = Join-Path $tempDirectory 'validation.env'
    $overrideFile = Join-Path $tempDirectory 'validation-images.yml'
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($envFile, (@(
        "POSTGRES_PASSWORD=$postgresPassword", "ADMIN_PASSWORD=$adminPassword", "APP_URL=$appUrl", "WEB_PORT=$port",
        "DATABASE_URL=postgresql://manga:$postgresPassword@postgres:5432/manga", 'REDIS_URL=redis://redis:6379',
        'PUBLISHER_SOURCES=', 'COMICVINE_API_KEY=', 'LOG_LEVEL=info', 'JOB_INTERVAL_MS=60000'
    ) -join "`n") + "`n", $utf8)
    [System.IO.File]::WriteAllText($overrideFile, (@(
        'services:',
        "  migrate: {image: '$serviceImage'}", "  api: {image: '$serviceImage'}",
        "  worker: {image: '$serviceImage'}", "  web: {image: '$webImage'}"
    ) -join "`n") + "`n", $utf8)

    $compose = @('compose', '--project-name', $project, '--project-directory', $RepoRoot, '--env-file', $envFile,
        '--file', (Join-Path $RepoRoot 'docker-compose.yml'), '--file', $overrideFile)
    $hostEnvironment = @{ APP_URL = $appUrl; ADMIN_PASSWORD = $adminPassword; CI = '1' }
    if (-not $env:BROWSER_CHANNEL) {
        $edge = @("${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe", "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe")
        if ($edge | Where-Object { $_ -and (Test-Path -LiteralPath $_) }) { $hostEnvironment.BROWSER_CHANNEL = 'msedge' }
    }

    $started = $false
    try {
        $rendered = Invoke-Tool $docker ($compose + @('config', '--format', 'json')) -CaptureOutput -TimeoutMilliseconds 120000 -OperationalOnFailure
        Assert-ComposeIsolation ($rendered | ConvertFrom-Json) $project $port $serviceImage $webImage

        $started = $true
        Invoke-Tool $docker ($compose + @('up', '-d', '--build', '--wait', '--wait-timeout', '600')) -TimeoutMilliseconds (Get-RemainingMilliseconds 15) | Out-Null

        $suites = @(Get-ChildItem -LiteralPath (Join-Path $RepoRoot 'tests') -Filter '*.integration.ts' | Sort-Object Name | ForEach-Object { "tests/$($_.Name)" })
        if ($suites.Count -eq 0) { Fail-Validation 'No tests/*.integration.ts suites were found.' }
        Write-Section "PostgreSQL/API/queue/worker integration suites ($($suites.Count))"
        Invoke-Tool $docker ($compose + @('exec', '-T', 'api', 'node', '--import', 'tsx', '--test') + $suites) -TimeoutMilliseconds (Get-RemainingMilliseconds 10) | Out-Null

        Write-Section 'Synthetic seed and Playwright browser tests'
        Invoke-Tool $docker ($compose + @('exec', '-T', 'api', 'npm', 'run', 'seed')) -TimeoutMilliseconds (Get-RemainingMilliseconds 3) | Out-Null
        Invoke-Tool $node @('node_modules/@playwright/test/cli.js', 'test') -Environment $hostEnvironment -TimeoutMilliseconds (Get-RemainingMilliseconds 12) | Out-Null

        Write-Section 'Restart persistence check'
        Invoke-Tool $node @('tests/restart.integration.mjs', 'mark') -Environment $hostEnvironment -TimeoutMilliseconds (Get-RemainingMilliseconds 2) | Out-Null
        Invoke-Tool $docker ($compose + @('up', '-d', '--force-recreate', '--wait', '--wait-timeout', '300')) -TimeoutMilliseconds (Get-RemainingMilliseconds 6) | Out-Null
        Invoke-Tool $node @('tests/restart.integration.mjs', 'verify') -Environment $hostEnvironment -TimeoutMilliseconds (Get-RemainingMilliseconds 2) | Out-Null
    }
    finally {
        Write-Section "Teardown of disposable project $project"
        if ($project -match $projectPattern) {
            if ($started) {
                Invoke-Tool $docker ($compose + @('down', '--volumes', '--remove-orphans', '--timeout', '20')) -AllowFailure -TimeoutMilliseconds 180000 | Out-Null
            }
            foreach ($image in @($serviceImage, $webImage)) {
                $existing = Invoke-Tool $docker @('image', 'ls', '-q', $image) -CaptureOutput -AllowFailure -TimeoutMilliseconds 60000
                if ($existing) { Invoke-Tool $docker @('image', 'rm', $image) -AllowFailure -TimeoutMilliseconds 60000 | Out-Null }
            }
            $leftovers = @(Get-ProjectResources $docker $project)
            if ($leftovers.Count -gt 0) { Write-Warning "Project $project left $($leftovers.Count) Docker resource(s); remove them with docker compose --project-name $project down --volumes." }
            else { Write-Host "No Docker resources remain for $project." }
        }
        Remove-Item -LiteralPath $tempDirectory -Recurse -Force -ErrorAction SilentlyContinue
    }
}

$exitCode = 0
try {
    Write-Host "Manga Tracker validation: stage $Stage in $RepoRoot (budget $BudgetMinutes minutes)"
    switch ($Stage) {
        'Static' { Invoke-StaticStage }
        'Unit' { Invoke-UnitStage }
        'Integration' { Invoke-IntegrationStage }
        'All' { Invoke-StaticStage; Invoke-UnitStage; Invoke-IntegrationStage }
    }
    Write-Section "Stage $Stage passed"
}
catch [ValidationFailure] {
    Write-Host $_.Exception.Message
    $exitCode = $_.Exception.ExitCode
}
catch {
    Write-Host "FAILED: unexpected error: $($_.Exception.Message)"
    Write-Host $_.ScriptStackTrace
    $exitCode = 1
}
exit $exitCode
