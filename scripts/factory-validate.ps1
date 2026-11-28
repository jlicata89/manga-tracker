<#
.SYNOPSIS
    Repository-owned validation for Manga Tracker, suitable for unattended Software Factory execution.

.DESCRIPTION
    Stages:
      Static          npm ci, npm run check (tsc, eslint, prettier), npm run build
      Unit            npm test
      Integration     Guard self-test, stale validation cleanup, isolated Docker Compose stack,
                      PostgreSQL/API/queue/worker-health integration suites, synthetic seed, Playwright browser tests
                      and the container restart persistence check
      GuardSelfTest   Renders built-in safe and unsafe Compose fixtures with the real 'docker compose config' and
                      asserts that the isolation guard accepts or rejects each one for the expected reason
      All             Static, Unit, then Integration

    Isolation for the Integration stage (enforced by this script, not by the compose file):
      - A unique Compose project name (mtval-<timestamp>-<random>) passed with --project-name, which overrides
        the 'name: manga-tracker' of the live application.
      - Unique image tags, so the live application's manga-tracker-*:local images are never rebuilt or retagged.
      - A generated --env-file; the checkout's .env (which may hold live credentials) is never read, and
        database, Redis and compose variables inherited from the parent process are removed.
      - Random disposable database and admin passwords. Live publisher collection and Comic Vine are disabled.
      - A free loopback-only web port in 3200-3299 (never 3000, 3100, 5080, 5432 or 5433).
      - The configuration is rendered once with 'docker compose config --no-env-resolution', restart policies are
        set to "no", and the result is checked against an allowlist: only the project's own default network and
        named volumes, no external or foreign resources, no host access or extra privileges, no host data in
        builds, one loopback web port, and database/Redis URLs that point at the project's own services.
      - Every later Compose command receives that checked configuration on standard input ('--file -'). No file
        holds it, and the task's docker-compose.yml is never read again after the check, so test code cannot
        change what the stack start, restart check or exec commands operate on.
      - Teardown never reads a compose file. It removes containers, networks and volumes that carry this
        project's Compose label (volumes only when their name also starts with the project prefix), then the two
        image tags. Resources of any other Compose project are never touched.
      - Task code that runs on the host (npm scripts, Playwright, restart script) receives
        COMPOSE_PROJECT_NAME set to the disposable project and an unreachable DOCKER_HOST. This is defense in
        depth: a process that names the real Docker endpoint explicitly still reaches the daemon.
      - Each run holds an exclusive lease (%TEMP%\mtval-leases\<project>.lease) from before it creates anything
        until its teardown ends. At the start of the stage, validation projects whose lease is released (their run
        ended or was killed before teardown) are removed by label. A held or uncheckable lease keeps the project.
        A project without a lease (from a script that predates leases) is removed only when its name stamp, its
        temp directories and Docker's creation time for every resource are all older than 45 minutes.
      - Leases and temp directories are per Windows account, so only one account may run Integration validation
        against a Docker daemon. The first run records its account SID on the 'mtval-validation-owner' volume;
        a run from any other account, or one that cannot read that marker, stops with exit code 127 before it
        creates or removes anything.

    Exit codes:
      0    all requested stages passed
      1    a validation command failed (code or test problem)
      127  operational problem: missing tool, Docker unavailable, isolation could not be established, the guard
           self-test failed, or the web port was taken by another process. Software Factory classifies exit code
           127 as an operational failure, so it does not spend an implementation repair attempt on it.

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts/factory-validate.ps1 -Stage All
#>
[CmdletBinding()]
param(
    [ValidateSet('Static', 'Unit', 'Integration', 'GuardSelfTest', 'All')]
    [string]$Stage = 'All',
    [string]$RepoRoot = (Get-Location).Path,
    # Software Factory kills each validation command, with its process tree, after 30 minutes. Steps share this
    # budget; teardown then has its own five-minute allowance, so cleanup finishes inside the factory's limit.
    [ValidateRange(5, 24)]
    [int]$BudgetMinutes = 22
)

Set-StrictMode -Version 3
$ErrorActionPreference = 'Stop'

$script:OperationalExit = 127
$script:Deadline = [DateTime]::UtcNow.AddMinutes($BudgetMinutes)
$script:TeardownMinutes = 5
$script:StaleProjectMinutes = 45
$RepoRoot = (Resolve-Path -LiteralPath $RepoRoot).Path

class ValidationFailure : System.Exception {
    [int]$ExitCode
    ValidationFailure([string]$message, [int]$exitCode) : base($message) { $this.ExitCode = $exitCode }
}

function Fail-Operational([string]$Message) { throw [ValidationFailure]::new("OPERATIONAL: $Message", $script:OperationalExit) }
function Fail-Validation([string]$Message) { throw [ValidationFailure]::new("FAILED: $Message", 1) }
function Write-Section([string]$Text) { Write-Host ''; Write-Host "==== $Text ====" }

$script:ProjectPattern = '^mtval-(\d{14})-[0-9a-f]{6}$'
function New-ProjectName {
    $suffix = -join ((1..6) | ForEach-Object { '{0:x}' -f (Get-Random -Maximum 16) })
    # UTC, so the stale-project age check is not thrown off by a daylight-saving change.
    $name = 'mtval-' + [DateTime]::UtcNow.ToString('yyyyMMddHHmmss', [System.Globalization.CultureInfo]::InvariantCulture) + '-' + $suffix
    if ($name -notmatch $script:ProjectPattern) { Fail-Operational "Generated project name '$name' is invalid." }
    return $name
}
function Get-ProjectCreatedUtc([string]$Stamp) {
    $styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
    return [datetime]::ParseExact($Stamp, 'yyyyMMddHHmmss', [System.Globalization.CultureInfo]::InvariantCulture, $styles)
}
# One disposable project name per execution. Every child process receives it as COMPOSE_PROJECT_NAME, so a bare
# 'docker compose' in task code never defaults to the live 'manga-tracker' project.
$script:ComposeProject = New-ProjectName
$script:DisabledDockerHost = 'npipe:////./pipe/mtval-docker-disabled'

# Variables that could redirect the stack or tests at non-test resources. They are removed from every child
# process; the Integration stage supplies its own values through a generated env file.
$script:ScrubbedVariables = @(
    'DATABASE_URL', 'REDIS_URL', 'POSTGRES_PASSWORD', 'ADMIN_PASSWORD', 'APP_URL', 'WEB_PORT', 'API_BASE_URL',
    'PUBLISHER_SOURCES', 'COMICVINE_API_KEY', 'VIZ_ONIX_FILE', 'LIBRARY_PATH', 'HOLDING_PATH', 'JOB_INTERVAL_MS',
    'LOG_LEVEL', 'COMPOSE_FILE', 'COMPOSE_PROJECT_NAME', 'COMPOSE_PROFILES', 'COMPOSE_ENV_FILES',
    'COMPOSE_PATH_SEPARATOR', 'PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE',
    # Credentials of the host account. Validation and the code under test need none of them.
    'GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN',
    'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY'
)
# Software Factory's own settings (Factory__ConnectionString holds its database password) are removed by prefix.
$script:ScrubbedPrefixes = @('Factory__')

function Test-PathUnder([string]$Path, [string]$Root) {
    try { $full = [System.IO.Path]::GetFullPath($Path).TrimEnd('\') } catch { return $false }
    $base = [System.IO.Path]::GetFullPath($Root).TrimEnd('\')
    return $full.Equals($base, [System.StringComparison]::OrdinalIgnoreCase) -or
        $full.StartsWith($base + '\', [System.StringComparison]::OrdinalIgnoreCase)
}

function Resolve-Tool([string]$Name) {
    # Get-Command never searches the current directory, unlike Process.Start, so a file planted in the
    # worktree cannot shadow the real tool. Refuse anything that still resolves inside the checkout.
    $command = Get-Command -Name $Name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $command) { Fail-Operational "Required tool '$Name' is not installed or not on PATH." }
    $path = $command.Source
    if (Test-PathUnder $path $RepoRoot) { Fail-Operational "Tool '$Name' resolved inside the repository ($path); refusing to run it." }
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
    $remaining = [int][Math]::Floor(($script:Deadline - [DateTime]::UtcNow).TotalMilliseconds)
    if ($remaining -le 0) { Fail-Validation "Validation time budget of $BudgetMinutes minutes was exhausted." }
    return [Math]::Min($remaining, $CapMinutes * 60000)
}

function Get-CleanupMilliseconds([datetime]$Deadline, [int]$CapSeconds = 60) {
    $remaining = [int][Math]::Floor(($Deadline - [DateTime]::UtcNow).TotalMilliseconds)
    return [Math]::Max(5000, [Math]::Min($remaining, $CapSeconds * 1000))
}

function New-ToolStartInfo([string]$Executable, [string[]]$Arguments, [hashtable]$Environment, [bool]$TaskCode, [bool]$Capture, [bool]$RedirectInput = $false) {
    $info = New-Object System.Diagnostics.ProcessStartInfo
    $info.FileName = $Executable
    $info.Arguments = ConvertTo-CommandLine $Arguments
    $info.WorkingDirectory = $RepoRoot
    $info.UseShellExecute = $false
    $info.RedirectStandardOutput = $Capture
    $info.RedirectStandardInput = $RedirectInput
    foreach ($name in $script:ScrubbedVariables) { if ($info.EnvironmentVariables.ContainsKey($name)) { $info.EnvironmentVariables.Remove($name) } }
    foreach ($name in @($info.EnvironmentVariables.Keys)) {
        foreach ($prefix in $script:ScrubbedPrefixes) {
            if ($name.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) { $info.EnvironmentVariables.Remove($name); break }
        }
    }
    $info.EnvironmentVariables['COMPOSE_PROJECT_NAME'] = $script:ComposeProject
    if ($TaskCode) {
        # Task-branch code has no reason to reach Docker. Point the default endpoint at a pipe that does not exist.
        $info.EnvironmentVariables['DOCKER_HOST'] = $script:DisabledDockerHost
        if ($info.EnvironmentVariables.ContainsKey('DOCKER_CONTEXT')) { $info.EnvironmentVariables.Remove('DOCKER_CONTEXT') }
    }
    foreach ($key in $Environment.Keys) { $info.EnvironmentVariables[$key] = [string]$Environment[$key] }
    return $info
}

function Invoke-Tool {
    param(
        [Parameter(Mandatory)] [string]$Executable,
        [string[]]$Arguments = @(),
        [hashtable]$Environment = @{},
        [int]$TimeoutMilliseconds = 600000,
        [switch]$CaptureOutput,
        [switch]$AllowFailure,
        [switch]$OperationalOnFailure,
        [switch]$TaskCode,
        [string]$InputText
    )
    $display = "$([System.IO.Path]::GetFileName($Executable)) $($Arguments -join ' ')"
    Write-Host "> $display"
    $hasInput = $PSBoundParameters.ContainsKey('InputText')
    $info = New-ToolStartInfo $Executable $Arguments $Environment ([bool]$TaskCode) ([bool]$CaptureOutput) $hasInput
    $process = [System.Diagnostics.Process]::Start($info)
    if ($hasInput) {
        $bytes = (New-Object System.Text.UTF8Encoding($false)).GetBytes($InputText)
        $process.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
        $process.StandardInput.Close()
    }
    $outputTask = $null
    if ($CaptureOutput) { $outputTask = $process.StandardOutput.ReadToEndAsync() }
    if (-not $process.WaitForExit($TimeoutMilliseconds)) {
        & taskkill.exe /PID $process.Id /T /F 2>&1 | Out-Null
        $process.WaitForExit(15000) | Out-Null
        $message = "'$display' exceeded its $([int]($TimeoutMilliseconds / 1000)) second limit and was stopped."
        if ($AllowFailure) { Write-Warning $message; return $null }
        if ($OperationalOnFailure) { Fail-Operational $message }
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

function Get-DockerLines([string]$Docker, [string[]]$Arguments, [int]$TimeoutMilliseconds = 60000) {
    $output = Invoke-Tool $Docker $Arguments -CaptureOutput -AllowFailure -TimeoutMilliseconds $TimeoutMilliseconds
    if (-not $output) { return @() }
    return @($output -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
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
    Invoke-Tool $npm @('ci', '--no-audit', '--no-fund') -TaskCode -TimeoutMilliseconds (Get-RemainingMilliseconds 12) | Out-Null
    Invoke-Tool $npm @('run', 'check') -TaskCode -TimeoutMilliseconds (Get-RemainingMilliseconds 10) | Out-Null
    Invoke-Tool $npm @('run', 'build') -TaskCode -TimeoutMilliseconds (Get-RemainingMilliseconds 10) | Out-Null
}

function Invoke-UnitStage {
    Write-Section 'Unit tests'
    Assert-Workspace
    if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot 'node_modules'))) { Fail-Operational 'node_modules is missing; run the Static stage first.' }
    $npm = Resolve-Tool 'npm.cmd'
    Invoke-Tool $npm @('test') -TaskCode -TimeoutMilliseconds (Get-RemainingMilliseconds 10) | Out-Null
}

function Get-PropertyValue($Object, [string]$Name) {
    if ($null -eq $Object -or $Object -isnot [System.Management.Automation.PSCustomObject]) { return $null }
    $property = $Object.PSObject.Properties[$Name]
    if ($null -eq $property) { return $null }
    return $property.Value
}

function Get-PropertyNames($Object) {
    if ($null -eq $Object -or $Object -isnot [System.Management.Automation.PSCustomObject]) { return @() }
    return @($Object.PSObject.Properties | ForEach-Object { $_.Name })
}

function Test-FreeLoopbackPort([int]$Port) {
    $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $Port)
    try { $listener.Start(); return $true } catch { return $false } finally { try { $listener.Stop() } catch { } }
}

function Get-FreeLoopbackPort {
    $reserved = @(3000, 3100, 5080, 5432, 5433)
    foreach ($port in (3200..3299 | Where-Object { $reserved -notcontains $_ } | Get-Random -Count 100)) {
        if (Test-FreeLoopbackPort $port) { return $port }
    }
    Fail-Operational 'No free loopback port was found in 3200-3299.'
}

# ---------------------------------------------------------------------------------------------------------------
# Compose isolation guard. It is an allowlist: any key it does not know is rejected, so new Compose features that
# reach the host are refused until this script is updated on the base branch.
# ---------------------------------------------------------------------------------------------------------------
$script:AllowedTopLevel = @('name', 'services', 'volumes', 'networks')
$script:AllowedService = @('image', 'build', 'command', 'entrypoint', 'environment', 'depends_on', 'healthcheck',
    'init', 'networks', 'restart', 'volumes', 'ports', 'working_dir', 'user', 'stop_grace_period', 'stop_signal',
    'read_only', 'tty', 'stdin_open')
$script:AllowedBuild = @('context', 'dockerfile', 'target', 'args')
$script:AllowedHealthcheck = @('test', 'timeout', 'interval', 'retries', 'start_period', 'start_interval', 'disable')
$script:AllowedDependsOn = @('condition', 'required', 'restart')
$script:AllowedPort = @('mode', 'host_ip', 'target', 'published', 'protocol')
$script:AllowedMount = @('type', 'source', 'target', 'volume', 'read_only')
$script:AllowedVolumeOptions = @('nocopy')
$script:HostReferencePattern = '(?i)host\.docker\.internal|gateway\.docker\.internal|host-gateway|docker\.sock|docker_engine|dockerDesktop'

function Add-UnknownKeys($Object, [string[]]$Allowed, [string]$Where, $Problems) {
    foreach ($key in (Get-PropertyNames $Object)) {
        if ($Allowed -notcontains $key) { $Problems.Add("$Where sets '$key'") }
    }
}

function Assert-ComposeIsolation($Config, [string]$Project, [int]$Port, [string]$ServiceImage, [string]$WebImage, [string]$ContextRoot) {
    $problems = New-Object System.Collections.Generic.List[string]
    if ((Get-PropertyValue $Config 'name') -ne $Project) { $problems.Add("project name is '$(Get-PropertyValue $Config 'name')'") }
    Add-UnknownKeys $Config $script:AllowedTopLevel 'top level' $problems

    $networks = Get-PropertyValue $Config 'networks'
    foreach ($network in (Get-PropertyNames $networks)) {
        $definition = Get-PropertyValue $networks $network
        if ($network -ne 'default') { $problems.Add("network '$network' is not the project default network"); continue }
        Add-UnknownKeys $definition @('name', 'ipam') "network '$network'" $problems
        if ((Get-PropertyValue $definition 'name') -ne "${Project}_default") { $problems.Add("network '$network' is named '$(Get-PropertyValue $definition 'name')' outside the project") }
        if (@(Get-PropertyNames (Get-PropertyValue $definition 'ipam')).Count -gt 0) { $problems.Add("network '$network' sets ipam options") }
    }

    $declaredVolumes = @{}
    $volumes = Get-PropertyValue $Config 'volumes'
    foreach ($volume in (Get-PropertyNames $volumes)) {
        $definition = Get-PropertyValue $volumes $volume
        $declaredVolumes[$volume] = $true
        Add-UnknownKeys $definition @('name') "volume '$volume'" $problems
        $volumeName = Get-PropertyValue $definition 'name'
        if ($volumeName -ne "${Project}_$volume") { $problems.Add("volume '$volume' is named '$volumeName' outside the project") }
    }

    $services = Get-PropertyValue $Config 'services'
    $serviceNames = Get-PropertyNames $services
    if ($serviceNames.Count -eq 0) { $problems.Add('no services were rendered') }
    foreach ($name in $serviceNames) {
        $service = Get-PropertyValue $services $name
        Add-UnknownKeys $service $script:AllowedService $name $problems
        if ((Get-PropertyValue $service 'restart') -ne 'no') { $problems.Add("$name restart policy is not 'no'") }

        $serviceNetworks = Get-PropertyValue $service 'networks'
        foreach ($network in (Get-PropertyNames $serviceNetworks)) {
            if ($network -ne 'default') { $problems.Add("$name joins network '$network'") }
            elseif (@(Get-PropertyNames (Get-PropertyValue $serviceNetworks $network)).Count -gt 0) { $problems.Add("$name sets options on the default network") }
        }

        foreach ($mount in @(Get-PropertyValue $service 'volumes')) {
            if ($null -eq $mount) { continue }
            Add-UnknownKeys $mount $script:AllowedMount "$name mount" $problems
            $type = Get-PropertyValue $mount 'type'; $source = Get-PropertyValue $mount 'source'
            if ($type -ne 'volume' -or -not $declaredVolumes.ContainsKey([string]$source)) { $problems.Add("$name mounts $type '$source'") }
            Add-UnknownKeys (Get-PropertyValue $mount 'volume') $script:AllowedVolumeOptions "$name volume mount options" $problems
        }

        $ports = @(Get-PropertyValue $service 'ports' | Where-Object { $null -ne $_ })
        foreach ($entry in $ports) { Add-UnknownKeys $entry $script:AllowedPort "$name port" $problems }
        if ($ports.Count -gt 0) {
            $only = $ports[0]
            $ok = $name -eq 'web' -and $ports.Count -eq 1 -and (Get-PropertyValue $only 'host_ip') -eq '127.0.0.1' -and
                [string](Get-PropertyValue $only 'published') -eq [string]$Port -and [string](Get-PropertyValue $only 'target') -eq '3000' -and
                @($null, 'tcp') -contains (Get-PropertyValue $only 'protocol')
            if (-not $ok) { $problems.Add("$name publishes ports other than 127.0.0.1:${Port}->3000/tcp") }
        }

        $build = Get-PropertyValue $service 'build'
        if ($null -ne $build) {
            Add-UnknownKeys $build $script:AllowedBuild "$name build" $problems
            $context = [string](Get-PropertyValue $build 'context')
            if (-not $context -or -not (Test-PathUnder $context $ContextRoot)) { $problems.Add("$name build context '$context' is outside the repository") }
            $dockerfile = [string](Get-PropertyValue $build 'dockerfile')
            if ($dockerfile -and ([System.IO.Path]::IsPathRooted($dockerfile) -or $dockerfile -match '(^|[\\/])\.\.([\\/]|$)')) { $problems.Add("$name dockerfile '$dockerfile' is outside the build context") }
            $expected = if ($name -eq 'web') { $WebImage } else { $ServiceImage }
            if ((Get-PropertyValue $service 'image') -ne $expected) { $problems.Add("$name builds image '$(Get-PropertyValue $service 'image')' instead of '$expected'") }
        }

        $healthcheck = Get-PropertyValue $service 'healthcheck'
        Add-UnknownKeys $healthcheck $script:AllowedHealthcheck "$name healthcheck" $problems
        $dependsOn = Get-PropertyValue $service 'depends_on'
        foreach ($dependency in (Get-PropertyNames $dependsOn)) { Add-UnknownKeys (Get-PropertyValue $dependsOn $dependency) $script:AllowedDependsOn "$name depends_on $dependency" $problems }

        $environment = Get-PropertyValue $service 'environment'
        foreach ($variable in (Get-PropertyNames $environment)) {
            if ([string](Get-PropertyValue $environment $variable) -match $script:HostReferencePattern) { $problems.Add("$name $variable refers to the Docker host") }
        }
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
        if ($serviceNames -notcontains $required) { $problems.Add("required service '$required' is missing") }
    }
    if ($problems.Count -gt 0) { Fail-Operational ("Compose configuration is not isolated: " + ($problems -join '; ') + '.') }
}

function ConvertTo-CheckedComposeConfig([string]$Rendered, [string]$Project, [int]$Port, [string]$ServiceImage, [string]$WebImage, [string]$ContextRoot) {
    # Drop inert x- extension fields and disable restart policies, so a stack that outlives a killed run does
    # not come back after a reboot. The returned text is exactly what was checked and what Compose will use.
    try { $config = $Rendered | ConvertFrom-Json } catch { Fail-Operational "docker compose config returned unreadable JSON: $($_.Exception.Message)" }
    foreach ($key in (Get-PropertyNames $config)) { if ($key -like 'x-*') { $config.PSObject.Properties.Remove($key) } }
    $services = Get-PropertyValue $config 'services'
    foreach ($name in (Get-PropertyNames $services)) {
        $service = Get-PropertyValue $services $name
        if ($service -is [System.Management.Automation.PSCustomObject]) { $service | Add-Member -NotePropertyName restart -NotePropertyValue 'no' -Force }
    }
    $checked = $config | ConvertTo-Json -Depth 64
    Assert-ComposeIsolation ($checked | ConvertFrom-Json) $Project $Port $ServiceImage $WebImage $ContextRoot
    return $checked
}

function Write-Utf8File([string]$Path, [string]$Text) {
    [System.IO.File]::WriteAllText($Path, $Text, (New-Object System.Text.UTF8Encoding($false)))
}

function New-ValidationEnvironmentFile([string]$Path, [string]$PostgresPassword, [string]$AdminPassword, [int]$Port) {
    Write-Utf8File $Path ((@(
        "POSTGRES_PASSWORD=$PostgresPassword", "ADMIN_PASSWORD=$AdminPassword", "APP_URL=http://localhost:$Port", "WEB_PORT=$Port",
        "DATABASE_URL=postgresql://manga:$PostgresPassword@postgres:5432/manga", 'REDIS_URL=redis://redis:6379',
        'PUBLISHER_SOURCES=', 'COMICVINE_API_KEY=', 'LOG_LEVEL=info', 'JOB_INTERVAL_MS=60000'
    ) -join "`n") + "`n")
}

function New-ImageOverrideFile([string]$Path, [string]$ServiceImage, [string]$WebImage) {
    Write-Utf8File $Path ((@(
        'services:',
        "  migrate: {image: '$ServiceImage'}", "  api: {image: '$ServiceImage'}",
        "  worker: {image: '$ServiceImage'}", "  web: {image: '$WebImage'}"
    ) -join "`n") + "`n")
}

# ---------------------------------------------------------------------------------------------------------------
# Guard self-test: real 'docker compose config' renders of a fixed fixture, which does not come from the task
# branch, with one unsafe override per case. Each case asserts the exit code and the rejection reason.
# ---------------------------------------------------------------------------------------------------------------
$script:GuardFixture = @'
name: manga-tracker
services:
  postgres:
    image: postgres:17-alpine
    restart: unless-stopped
    environment: {POSTGRES_PASSWORD: '${POSTGRES_PASSWORD}'}
    volumes: [postgres_data:/var/lib/postgresql/data]
  redis:
    image: redis:7-alpine
    restart: unless-stopped
    volumes: [redis_data:/data]
  migrate:
    image: manga-tracker-service:local
    build: {context: ., target: service}
    restart: 'no'
    environment: {DATABASE_URL: '${DATABASE_URL}', PUBLISHER_SOURCES: '${PUBLISHER_SOURCES-seven-seas}'}
  api:
    image: manga-tracker-service:local
    build: {context: ., target: service}
    environment: {DATABASE_URL: '${DATABASE_URL}', REDIS_URL: '${REDIS_URL}', COMICVINE_API_KEY: '${COMICVINE_API_KEY:-}', PUBLISHER_SOURCES: '${PUBLISHER_SOURCES-seven-seas}'}
    depends_on: {migrate: {condition: service_completed_successfully}}
  worker:
    image: manga-tracker-service:local
    build: {context: ., target: service}
    environment: {DATABASE_URL: '${DATABASE_URL}', REDIS_URL: '${REDIS_URL}', PUBLISHER_SOURCES: '${PUBLISHER_SOURCES-seven-seas}'}
    healthcheck: {test: [CMD, 'true'], interval: 30s}
  web:
    image: manga-tracker-web:local
    build: {context: ., target: web}
    ports: ['127.0.0.1:${WEB_PORT:-3100}:3000']
volumes:
  postgres_data:
  redis_data:
'@

function Get-GuardCases {
    # Expect is a fragment of the rejection reason; $null means the configuration must be accepted.
    return @(
        @{ Name = 'safe baseline'; Expect = $null; Override = '' }
        @{ Name = 'bind mount of library'; Expect = "worker mounts bind"; Override = "services: {worker: {volumes: ['D:/Manga:/library']}}" }
        @{ Name = 'docker pipe mount'; Expect = "api mounts npipe"; Override = "services: {api: {volumes: [{type: npipe, source: '\\.\pipe\docker_engine', target: '\\.\pipe\docker_engine'}]}}" }
        @{ Name = 'external live volume'; Expect = "volume 'postgres_data' sets 'external'"; Override = "volumes: {postgres_data: {external: true, name: manga-tracker_postgres_data}}" }
        @{ Name = 'foreign volume name'; Expect = "volume 'postgres_data' is named 'manga-tracker_postgres_data'"; Override = "volumes: {postgres_data: {name: manga-tracker_postgres_data}}" }
        @{ Name = 'volume driver options'; Expect = "volume 'redis_data' sets 'driver_opts'"; Override = "volumes: {redis_data: {driver_opts: {type: none, o: bind, device: 'C:/'}}}" }
        @{ Name = 'live image tag'; Expect = "api builds image 'manga-tracker-service:local'"; Override = "services: {api: {image: manga-tracker-service:local}}" }
        @{ Name = 'published postgres port'; Expect = "postgres publishes ports"; Override = "services: {postgres: {ports: ['5432:5432']}}" }
        @{ Name = 'web on all interfaces'; Expect = "web publishes ports"; Override = 'services: {web: {ports: !override [''0.0.0.0:${WEB_PORT}:3000'']}}' }
        @{ Name = 'second web port'; Expect = "web publishes ports"; Override = "services: {web: {ports: ['127.0.0.1:3299:3001']}}" }
        @{ Name = 'host networking'; Expect = "worker sets 'network_mode'"; Override = "services: {worker: {network_mode: host, networks: !reset null}}" }
        @{ Name = 'external network'; Expect = "network 'default' sets 'external'"; Override = "networks: {default: {external: true, name: manga-tracker_default}}" }
        @{ Name = 'foreign network name'; Expect = "network 'default' is named 'manga-tracker_default'"; Override = "networks: {default: {name: manga-tracker_default}}" }
        @{ Name = 'additional network'; Expect = "api joins network 'other'"; Override = "networks: {other: {}}`nservices: {api: {networks: [default, other]}}" }
        @{ Name = 'network alias'; Expect = "api sets options on the default network"; Override = "services: {api: {networks: {default: {aliases: [postgres-alias]}}}}" }
        @{ Name = 'extra_hosts redirection'; Expect = "api sets 'extra_hosts'"; Override = "services: {api: {extra_hosts: ['postgres:host-gateway', 'redis:host-gateway']}}" }
        @{ Name = 'dns override'; Expect = "api sets 'dns'"; Override = "services: {api: {dns: ['10.0.0.1']}}" }
        @{ Name = 'external_links'; Expect = "api sets 'external_links'"; Override = "services: {api: {external_links: ['manga-tracker-redis-1:redis']}}" }
        @{ Name = 'links'; Expect = "api sets 'links'"; Override = "services: {api: {links: ['redis:cache']}}" }
        @{ Name = 'env_file from host'; Expect = "api sets 'env_file'"; Override = "services: {api: {env_file: [{path: 'C:/Users/Public/secret.env', required: false}]}}" }
        @{ Name = 'build context outside repo'; Expect = "api build context"; Override = "services: {api: {build: {context: 'C:/Users'}}}" }
        @{ Name = 'additional build contexts'; Expect = "api build sets 'additional_contexts'"; Override = "services: {api: {build: {additional_contexts: {ssh: 'C:/Users/Public'}}}}" }
        @{ Name = 'build host network'; Expect = "api build sets 'network'"; Override = "services: {api: {build: {network: host}}}" }
        @{ Name = 'build ssh agent'; Expect = "api build sets 'ssh'"; Override = "services: {api: {build: {ssh: [default]}}}" }
        @{ Name = 'dockerfile outside context'; Expect = "api dockerfile"; Override = "services: {api: {build: {dockerfile: '../../outside/Dockerfile'}}}" }
        @{ Name = 'privileged container'; Expect = "api sets 'privileged'"; Override = "services: {api: {privileged: true}}" }
        @{ Name = 'added capability'; Expect = "api sets 'cap_add'"; Override = "services: {api: {cap_add: [SYS_ADMIN]}}" }
        @{ Name = 'unconfined security'; Expect = "api sets 'security_opt'"; Override = "services: {api: {security_opt: ['seccomp=unconfined', 'apparmor=unconfined']}}" }
        @{ Name = 'host cgroup'; Expect = "api sets 'cgroup'"; Override = "services: {api: {cgroup: host}}" }
        @{ Name = 'host uts'; Expect = "api sets 'uts'"; Override = "services: {api: {uts: host}}" }
        @{ Name = 'host pid'; Expect = "api sets 'pid'"; Override = "services: {api: {pid: host}}" }
        @{ Name = 'devices'; Expect = "api sets 'devices'"; Override = "services: {api: {devices: ['/dev/kmsg:/dev/kmsg']}}" }
        @{ Name = 'fixed container name'; Expect = "api sets 'container_name'"; Override = "services: {api: {container_name: manga-tracker-api-1}}" }
        @{ Name = 'container labels'; Expect = "api sets 'labels'"; Override = "services: {api: {labels: {com.docker.compose.project: manga-tracker}}}" }
        @{ Name = 'database URL to host'; Expect = "api DATABASE_URL"; Override = "services: {api: {environment: {DATABASE_URL: 'postgresql://manga:x@host.docker.internal:5432/manga'}}}" }
        @{ Name = 'redis URL to other host'; Expect = "worker REDIS_URL targets host 'manga-tracker-redis-1'"; Override = "services: {worker: {environment: {REDIS_URL: 'redis://manga-tracker-redis-1:6379'}}}" }
        @{ Name = 'other variable to host'; Expect = "worker OTHER_URL refers to the Docker host"; Override = "services: {worker: {environment: {OTHER_URL: 'http://host.docker.internal:5432'}}}" }
        @{ Name = 'live publisher sources'; Expect = "worker PUBLISHER_SOURCES is not empty"; Override = "services: {worker: {environment: {PUBLISHER_SOURCES: 'seven-seas,kodansha'}}}" }
        @{ Name = 'top-level secrets'; Expect = "top level sets 'secrets'"; Override = "secrets: {s: {file: 'C:/Users/Public/secret.txt'}}`nservices: {api: {secrets: [s]}}" }
        @{ Name = 'missing required service'; Expect = "required service 'redis' is missing"; Override = "services: {redis: !reset null}" }
    )
}

function Invoke-GuardSelfTest([string]$Docker) {
    Write-Section 'Compose isolation guard self-test'
    $project = 'mtval-20000101000000-000000'; $port = 3250
    $serviceImage = "${project}-service:validation"; $webImage = "${project}-web:validation"
    $fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ($script:ComposeProject + '-guard')
    New-Item -ItemType Directory -Path $fixtureRoot -Force | Out-Null
    try {
        Write-Utf8File (Join-Path $fixtureRoot 'compose.yml') $script:GuardFixture
        Write-Utf8File (Join-Path $fixtureRoot 'Dockerfile') "FROM scratch`n"
        New-ValidationEnvironmentFile (Join-Path $fixtureRoot 'validation.env') 'fixturepassword' 'fixtureadmin' $port
        New-ImageOverrideFile (Join-Path $fixtureRoot 'images.yml') $serviceImage $webImage
        $cases = @(Get-GuardCases)
        # Renders run in parallel; each takes several seconds because the Compose plugin starts every time.
        $running = @()
        for ($i = 0; $i -lt $cases.Count; $i++) {
            $arguments = @('compose', '--project-name', $project, '--project-directory', $fixtureRoot,
                '--env-file', (Join-Path $fixtureRoot 'validation.env'), '--file', (Join-Path $fixtureRoot 'compose.yml'),
                '--file', (Join-Path $fixtureRoot 'images.yml'))
            if ($cases[$i].Override) {
                $caseFile = Join-Path $fixtureRoot "case$i.yml"
                Write-Utf8File $caseFile ($cases[$i].Override + "`n")
                $arguments += @('--file', $caseFile)
            }
            $info = New-ToolStartInfo $Docker ($arguments + @('config', '--no-env-resolution', '--format', 'json')) @{} $false $true
            $info.RedirectStandardError = $true
            $process = [System.Diagnostics.Process]::Start($info)
            $running += [pscustomobject]@{ Process = $process; Output = $process.StandardOutput.ReadToEndAsync(); Errors = $process.StandardError.ReadToEndAsync() }
        }
        $failures = 0
        for ($i = 0; $i -lt $cases.Count; $i++) {
            $case = $cases[$i]; $run = $running[$i]
            if (-not $run.Process.WaitForExit(120000)) {
                & taskkill.exe /PID $run.Process.Id /T /F 2>&1 | Out-Null
                $failures++; Write-Host "BAD  $($case.Name): render timed out"; continue
            }
            $run.Process.WaitForExit()
            if ($run.Process.ExitCode -ne 0) {
                $failures++; Write-Host "BAD  $($case.Name): compose could not render the case: $($run.Errors.Result.Trim())"; continue
            }
            $result = 'accepted'; $code = 0
            try { ConvertTo-CheckedComposeConfig $run.Output.Result $project $port $serviceImage $webImage $fixtureRoot | Out-Null }
            catch [ValidationFailure] { $result = $_.Exception.Message; $code = $_.Exception.ExitCode }
            if ($null -eq $case.Expect) { $ok = $code -eq 0 }
            else { $ok = $code -eq $script:OperationalExit -and $result.IndexOf($case.Expect, [System.StringComparison]::Ordinal) -ge 0 }
            if (-not $ok) { $failures++ }
            $shown = $result -replace '^OPERATIONAL: Compose configuration is not isolated: ', 'rejected: '
            Write-Host ("{0,-4} {1,-28} {2}" -f ($(if ($ok) { 'ok' } else { 'BAD' })), $case.Name, $shown)
        }
        if ($failures -gt 0) { Fail-Operational "Compose isolation guard self-test: $failures of $($cases.Count) cases had unexpected outcomes." }
        Write-Host "Compose isolation guard self-test: $($cases.Count) of $($cases.Count) cases as expected."
    }
    finally {
        Remove-ValidationDirectory $fixtureRoot
    }
}

# ---------------------------------------------------------------------------------------------------------------
# Label-based teardown. No compose file is read, so nothing written by task code can redirect it.
# ---------------------------------------------------------------------------------------------------------------
function Get-ProjectResources([string]$Docker, [string]$Project) {
    $filter = "label=com.docker.compose.project=$Project"
    $found = @()
    foreach ($kind in @(@('ps', '-a', '-q'), @('volume', 'ls', '-q'), @('network', 'ls', '-q'))) {
        $found += @(Get-DockerLines $Docker ($kind + @('--filter', $filter)))
    }
    return $found
}

function Get-ProjectImageTags([string]$Project) { return @("${Project}-service:validation", "${Project}-web:validation") }

function Remove-ProjectResources([string]$Docker, [string]$Project, [datetime]$Deadline) {
    if ($Project -notmatch $script:ProjectPattern) { Write-Warning "Refusing to remove resources of '$Project': not a validation project."; return }
    $filter = "label=com.docker.compose.project=$Project"
    $containers = @(Get-DockerLines $Docker @('ps', '-a', '-q', '--filter', $filter) (Get-CleanupMilliseconds $Deadline))
    if ($containers.Count -gt 0) { Invoke-Tool $Docker (@('rm', '--force', '--volumes') + $containers) -AllowFailure -TimeoutMilliseconds (Get-CleanupMilliseconds $Deadline 120) | Out-Null }
    $volumes = @()
    foreach ($volume in @(Get-DockerLines $Docker @('volume', 'ls', '-q', '--filter', $filter) (Get-CleanupMilliseconds $Deadline))) {
        if ($volume.StartsWith("${Project}_", [System.StringComparison]::Ordinal)) { $volumes += $volume }
        else { Write-Warning "Volume '$volume' carries the label of $Project but is named outside it; it was left in place." }
    }
    if ($volumes.Count -gt 0) { Invoke-Tool $Docker (@('volume', 'rm') + $volumes) -AllowFailure -TimeoutMilliseconds (Get-CleanupMilliseconds $Deadline) | Out-Null }
    $networks = @(Get-DockerLines $Docker @('network', 'ls', '-q', '--filter', $filter) (Get-CleanupMilliseconds $Deadline))
    if ($networks.Count -gt 0) { Invoke-Tool $Docker (@('network', 'rm') + $networks) -AllowFailure -TimeoutMilliseconds (Get-CleanupMilliseconds $Deadline) | Out-Null }
    foreach ($image in (Get-ProjectImageTags $Project)) {
        if (@(Get-DockerLines $Docker @('image', 'ls', '-q', $image) (Get-CleanupMilliseconds $Deadline)).Count -gt 0) {
            Invoke-Tool $Docker @('image', 'rm', $image) -AllowFailure -TimeoutMilliseconds (Get-CleanupMilliseconds $Deadline) | Out-Null
        }
    }
}

function ConvertFrom-DockerTimestamp([string]$Text) {
    # Containers, volumes and images report RFC 3339 ('2026-11-28T14:51:04.404022505Z'); networks report Go's default
    # format ('2026-11-28 14:51:04.404022505 +0000 UTC'). Both can carry nine fractional digits, which .NET cannot
    # parse, so the fraction is dropped; seconds are enough.
    if ($Text -notmatch '^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.\d+)?\s*(Z|[+-]\d{2}:?\d{2})(?:\s+[A-Za-z]+)?$') { return $null }
    $offset = if ($Matches[3] -eq 'Z') { '+00:00' } else { $Matches[3] -replace '^([+-]\d{2}):?(\d{2})$', '$1:$2' }
    try {
        return [DateTimeOffset]::ParseExact("$($Matches[1])T$($Matches[2])$offset", 'yyyy-MM-ddTHH:mm:sszzz', [System.Globalization.CultureInfo]::InvariantCulture).UtcDateTime
    } catch { return $null }
}

function Get-DockerLinesOrNull([string]$Docker, [string[]]$Arguments) {
    # Like Get-DockerLines, but a failed command returns $null rather than an empty list, so code that decides
    # whether to delete something can tell "nothing there" from "could not tell".
    try { $output = Invoke-Tool $Docker $Arguments -CaptureOutput -OperationalOnFailure -TimeoutMilliseconds 60000 }
    catch [ValidationFailure] { Write-Warning $_.Exception.Message; return $null }
    if (-not $output) { return , @() }
    return , @($output -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
}

function Get-ProjectTempPaths([string]$Project) {
    $root = [System.IO.Path]::GetTempPath()
    return @((Join-Path $root $Project), (Join-Path $root "$Project-guard"))
}

# ---------------------------------------------------------------------------------------------------------------
# Run leases. Each Integration run opens %TEMP%\mtval-leases\<project>.lease with no sharing before it creates any
# file or Docker resource, and keeps it open until teardown has finished. Windows closes the handle when the process
# exits for any reason, including Software Factory killing the process tree, so a lease file that can be opened
# belongs to a run that is no longer running. The file stays behind while anything of the project remains, which
# marks the leftovers as abandoned.
# ---------------------------------------------------------------------------------------------------------------
$script:LeaseDirectory = Join-Path ([System.IO.Path]::GetTempPath()) 'mtval-leases'

function Get-LeasePath([string]$Project) { return Join-Path $script:LeaseDirectory "$Project.lease" }

function Enter-ProjectLease([string]$Project) {
    if ($Project -notmatch $script:ProjectPattern) { Fail-Operational "Refusing to take a lease for '$Project': not a validation project name." }
    try {
        $directory = New-Item -ItemType Directory -Path $script:LeaseDirectory -Force
        if ($directory.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw "$script:LeaseDirectory is a link." }
        $stream = [System.IO.File]::Open((Get-LeasePath $Project), [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
    }
    catch { Fail-Operational "Could not take the validation lease for ${Project}: $($_.Exception.Message)" }
    $note = (New-Object System.Text.UTF8Encoding($false)).GetBytes("pid=$PID started=$([DateTime]::UtcNow.ToString('o'))`n")
    $stream.Write($note, 0, $note.Length)
    $stream.Flush()
    return $stream
}

function Get-ProjectLeaseState([string]$Project) {
    # Held: a running validation owns the project. Released: the file exists but no process has it open, so its run
    # has ended. None: no lease file, so the project comes from a script that predates leases. Unknown: the lease
    # could not be checked, which is treated like Held.
    try {
        $stream = [System.IO.File]::Open((Get-LeasePath $Project), [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::None)
        $stream.Dispose()
        return 'Released'
    }
    catch {
        $exception = $_.Exception
        while ($exception -is [System.Management.Automation.MethodInvocationException] -and $null -ne $exception.InnerException) { $exception = $exception.InnerException }
        if ($exception -is [System.IO.FileNotFoundException] -or $exception -is [System.IO.DirectoryNotFoundException]) { return 'None' }
        # 32 is ERROR_SHARING_VIOLATION and 33 is ERROR_LOCK_VIOLATION: another process has the file open.
        if ($exception -is [System.IO.IOException] -and (($exception.HResult -band 0xFFFF) -in @(32, 33))) { return 'Held' }
        return 'Unknown'
    }
}

function Get-ProjectResidueCount([string]$Docker, [string]$Project) {
    # Containers, volumes, networks, validation images and temp directories left for the project, or $null when
    # Docker could not be asked.
    $filter = "label=com.docker.compose.project=$Project"
    $count = 0
    foreach ($list in @(@('ps', '-a', '-q'), @('volume', 'ls', '-q'), @('network', 'ls', '-q'))) {
        $ids = Get-DockerLinesOrNull $Docker ($list + @('--filter', $filter))
        if ($null -eq $ids) { return $null }
        $count += $ids.Count
    }
    foreach ($image in (Get-ProjectImageTags $Project)) {
        $ids = Get-DockerLinesOrNull $Docker @('image', 'ls', '-q', $image)
        if ($null -eq $ids) { return $null }
        $count += $ids.Count
    }
    foreach ($path in (Get-ProjectTempPaths $Project)) { if (Test-Path -LiteralPath $path) { $count++ } }
    return $count
}

function Exit-ProjectLease([string]$Docker, $Stream, [string]$Project) {
    $Stream.Dispose()
    try {
        $residue = Get-ProjectResidueCount $Docker $Project
        if ($residue -eq 0) { Remove-Item -LiteralPath (Get-LeasePath $Project) -Force -ErrorAction Stop }
        else { Write-Host "Keeping the released lease of $Project, so the next Integration run removes its leftovers." }
    }
    catch { Write-Warning "Could not remove the lease of ${Project}: $($_.Exception.Message)" }
}

function Get-ProjectResourceAge([string]$Docker, [string]$Project, [datetime]$CutoffUtc) {
    # 'Old' only when every container, volume, network and validation image of the project has a Docker creation time
    # before the cutoff. 'Recent' when one is at or after it. 'Unknown' when Docker could not list or inspect a
    # resource, or reported a time this script cannot parse.
    $filter = "label=com.docker.compose.project=$Project"
    $times = New-Object System.Collections.Generic.List[string]
    $kinds = @(
        @{ List = @('ps', '-a', '-q'); Inspect = @('container', 'inspect', '--format', '{{.Created}}') },
        @{ List = @('volume', 'ls', '-q'); Inspect = @('volume', 'inspect', '--format', '{{.CreatedAt}}') },
        @{ List = @('network', 'ls', '-q'); Inspect = @('network', 'inspect', '--format', '{{.Created}}') }
    )
    foreach ($kind in $kinds) {
        $ids = Get-DockerLinesOrNull $Docker ($kind.List + @('--filter', $filter))
        if ($null -eq $ids) { return 'Unknown' }
        if ($ids.Count -eq 0) { continue }
        $found = Get-DockerLinesOrNull $Docker ($kind.Inspect + $ids)
        if ($null -eq $found -or $found.Count -ne $ids.Count) { return 'Unknown' }
        $times.AddRange([string[]]$found)
    }
    foreach ($image in (Get-ProjectImageTags $Project)) {
        $present = Get-DockerLinesOrNull $Docker @('image', 'ls', '-q', $image)
        if ($null -eq $present) { return 'Unknown' }
        if ($present.Count -eq 0) { continue }
        $found = Get-DockerLinesOrNull $Docker @('image', 'inspect', '--format', '{{.Created}}', $image)
        if ($null -eq $found -or $found.Count -ne 1) { return 'Unknown' }
        $times.Add($found[0])
    }
    $age = 'Old'
    foreach ($text in $times) {
        $created = ConvertFrom-DockerTimestamp $text
        if ($null -eq $created) { return 'Unknown' }
        if ($created -ge $CutoffUtc) { $age = 'Recent' }
    }
    return $age
}

# ---------------------------------------------------------------------------------------------------------------
# Validation owner. Leases and temp directories live in the running Windows account's %TEMP%, so another account
# cannot see them, and its active projects would look like unleased leftovers. Only one Windows account may
# therefore run Integration validation against a Docker daemon. The first run records its account SID as a label on
# the volume below; Docker keeps the first creator's labels when two runs create it at once. A run from any other
# account, or one that cannot read the marker, stops before it creates or removes anything. See 'Changing the
# validation account' in docs/software-factory.md to move validation to another account.
# ---------------------------------------------------------------------------------------------------------------
$script:OwnerMarkerVolume = 'mtval-validation-owner'
$script:OwnerLabel = 'mtval.validation-owner'
$script:OwnerVerified = $false

function Get-ValidationIdentity { return [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value }

function Get-ValidationOwner([string]$Docker) {
    # The SID recorded on the marker volume, '' when the marker has no owner label, or $null when it is absent.
    # Throws ValidationFailure when Docker cannot be asked.
    $names = Get-DockerLinesOrNull $Docker @('volume', 'ls', '-q', '--filter', "name=$script:OwnerMarkerVolume")
    if ($null -eq $names) { Fail-Operational 'Could not list Docker volumes to check the validation owner.' }
    if ($names -notcontains $script:OwnerMarkerVolume) { return $null }
    $labels = Get-DockerLinesOrNull $Docker @('volume', 'inspect', '--format', '{{json .Labels}}', $script:OwnerMarkerVolume)
    if ($null -eq $labels -or $labels.Count -ne 1) { Fail-Operational "Could not read the labels of the $script:OwnerMarkerVolume volume." }
    try { $parsed = $labels[0] | ConvertFrom-Json } catch { Fail-Operational "The labels of the $script:OwnerMarkerVolume volume are not readable." }
    $value = if ($null -ne $parsed) { Get-PropertyValue $parsed $script:OwnerLabel } else { $null }
    if ($null -eq $value) { return '' }
    return [string]$value
}

function Assert-ValidationOwner([string]$Docker) {
    $me = Get-ValidationIdentity
    if (-not $me) { Fail-Operational 'Could not determine the SID of the Windows account running validation.' }
    $owner = Get-ValidationOwner $Docker
    if ($null -eq $owner) {
        Invoke-Tool $Docker @('volume', 'create', '--label', "$script:OwnerLabel=$me", '--label', 'mtval.purpose=validation-owner-marker', $script:OwnerMarkerVolume) -TimeoutMilliseconds 60000 -OperationalOnFailure | Out-Null
        $owner = Get-ValidationOwner $Docker
        if ($null -eq $owner) { Fail-Operational "The $script:OwnerMarkerVolume volume could not be created." }
    }
    if ($owner -eq '') { Fail-Operational "The $script:OwnerMarkerVolume volume has no $script:OwnerLabel label, so the validation account cannot be verified. See 'Changing the validation account' in docs/software-factory.md." }
    if ($owner -ne $me) {
        Fail-Operational "Integration validation on this Docker daemon belongs to the Windows account $owner, not to this account ($me). Its runs cannot be seen from here, so this run stops before creating or removing anything. See 'Changing the validation account' in docs/software-factory.md."
    }
    $script:OwnerVerified = $true
    Write-Host "Validation owner verified: this Windows account ($me) owns Integration validation on this Docker daemon."
}

function Remove-ValidationDirectory([string]$Path) {
    # Removes a validation temp directory. A link at the top is removed as a link, and Remove-Item does not descend
    # into links below it, so nothing outside the directory is deleted.
    if (-not (Test-Path -LiteralPath $Path)) { return }
    try {
        $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
        if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { [System.IO.Directory]::Delete($Path, $false); return }
        Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction Stop
    }
    catch { Write-Warning "Could not remove ${Path}: $($_.Exception.Message)" }
}

function New-CleanupDecision([bool]$Remove, [string]$Reason, [bool]$Warn = $false) {
    return [pscustomobject]@{ Remove = $Remove; Reason = $Reason; Warn = $Warn }
}

function Get-StaleProjectDecision([string]$Docker, [string]$Project, [datetime]$CutoffUtc) {
    if ($Project -notmatch $script:ProjectPattern) { return New-CleanupDecision $false 'it is not a validation project name' }
    $stamp = $Matches[1]
    if ($Project -eq $script:ComposeProject) { return New-CleanupDecision $false 'it is this run' }
    switch (Get-ProjectLeaseState $Project) {
        'Held' { return New-CleanupDecision $false 'its validation run is still active (lease held)' }
        'Unknown' { return New-CleanupDecision $false 'its lease could not be checked' $true }
        'Released' { return New-CleanupDecision $true 'its validation run has ended (lease released)' }
    }
    # No lease: the project comes from a script that predates leases. Its name may carry a local-time stamp, and a
    # fully cached build gives its images the creation time of an earlier build, so no single clue is trusted. That
    # script creates the project's temp directory before it builds, so an active run always has a recent one.
    $minutes = $script:StaleProjectMinutes
    if ((Get-ProjectCreatedUtc $stamp) -ge $CutoffUtc) { return New-CleanupDecision $false 'it has no lease and its name is recent' }
    foreach ($path in (Get-ProjectTempPaths $Project)) {
        try {
            if (-not (Test-Path -LiteralPath $path)) { continue }
            $created = (Get-Item -LiteralPath $path -Force -ErrorAction Stop).CreationTimeUtc
        }
        catch { return New-CleanupDecision $false "it has no lease and its temporary directory could not be checked" $true }
        if ($created -ge $CutoffUtc) { return New-CleanupDecision $false "it has no lease and its temporary directory was created within the last $minutes minutes" }
    }
    switch (Get-ProjectResourceAge $Docker $Project $CutoffUtc) {
        'Recent' { return New-CleanupDecision $false "it has no lease and Docker reports a resource created within the last $minutes minutes" }
        'Unknown' { return New-CleanupDecision $false 'it has no lease and Docker did not report a readable creation time for every resource' $true }
    }
    return New-CleanupDecision $true "it has no lease, and its name, temporary directories and Docker creation times are all older than $minutes minutes"
}

function Remove-StaleValidationResources {
    param(
        [Parameter(Mandatory)] [string]$Docker,
        [datetime]$CutoffUtc = [DateTime]::UtcNow.AddMinutes(-$script:StaleProjectMinutes),
        # Limits cleanup to these project names. Only the cleanup tests use it.
        [string[]]$OnlyProjects
    )
    Write-Section 'Removing abandoned validation projects'
    # Projects of another Windows account would have no visible lease or temp directory, so cleanup runs only for
    # the account that owns validation on this daemon.
    if (-not $script:OwnerVerified) { Fail-Operational 'Refusing to remove abandoned projects before the validation owner is verified.' }
    $deadline = [DateTime]::UtcNow.AddMilliseconds((Get-RemainingMilliseconds 4))
    $format = '{{.Label "com.docker.compose.project"}}'
    $projects = @{}
    foreach ($kind in @(@('ps', '-a'), @('volume', 'ls'), @('network', 'ls'))) {
        foreach ($name in @(Get-DockerLines $Docker ($kind + @('--filter', 'label=com.docker.compose.project', '--format', $format)))) { $projects[$name] = $true }
    }
    foreach ($repository in @(Get-DockerLines $Docker @('image', 'ls', '--filter', 'reference=mtval-*', '--format', '{{.Repository}}'))) {
        $projects[($repository -replace '-(service|web)$', '')] = $true
    }
    foreach ($directory in @(Get-ChildItem -LiteralPath ([System.IO.Path]::GetTempPath()) -Directory -Filter 'mtval-*' -ErrorAction SilentlyContinue)) {
        $projects[($directory.Name -replace '-guard$', '')] = $true
    }
    foreach ($lease in @(Get-ChildItem -LiteralPath $script:LeaseDirectory -File -Filter 'mtval-*.lease' -ErrorAction SilentlyContinue)) {
        $projects[$lease.BaseName] = $true
    }
    $removed = 0
    foreach ($name in @($projects.Keys | Sort-Object)) {
        if ($name -notmatch $script:ProjectPattern -or $name -eq $script:ComposeProject) { continue }
        if ($PSBoundParameters.ContainsKey('OnlyProjects') -and $OnlyProjects -notcontains $name) { continue }
        $decision = Get-StaleProjectDecision $Docker $name $CutoffUtc
        if (-not $decision.Remove) {
            $message = "Keeping validation project ${name}: $($decision.Reason)."
            if ($decision.Warn) { Write-Warning "$message If no validation is running, see 'Stale cleanup' in docs/software-factory.md to remove it by hand." }
            else { Write-Host $message }
            continue
        }
        Write-Host "Removing validation project ${name}: $($decision.Reason)."
        Remove-ProjectResources $Docker $name $deadline
        foreach ($path in (Get-ProjectTempPaths $name)) { Remove-ValidationDirectory $path }
        $residue = Get-ProjectResidueCount $Docker $name
        if ($residue -eq 0) { Remove-Item -LiteralPath (Get-LeasePath $name) -Force -ErrorAction SilentlyContinue }
        else { Write-Warning "Validation project $name still has resources after cleanup; the next Integration run tries again." }
        $removed++
    }
    Write-Host "Abandoned validation projects removed: $removed"
}

function Remove-RestartMarker {
    # tests/restart.integration.mjs refuses to overwrite its marker, so a run killed between 'mark' and 'verify'
    # would fail every later run in the worktree. Remove only that file, and only through a real directory.
    $directory = Join-Path $RepoRoot '.local'
    if (-not (Test-Path -LiteralPath $directory -PathType Container)) { return }
    if ((Get-Item -LiteralPath $directory -Force).Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
        Fail-Operational '.local is a link; refusing to clean the restart marker through it.'
    }
    $marker = Join-Path $directory 'restart-check.json'
    if (Test-Path -LiteralPath $marker -PathType Leaf) { Remove-Item -LiteralPath $marker -Force }
}

function Invoke-CheckedCompose([string]$Docker, [string[]]$Prefix, [string]$ConfigText, [string[]]$Arguments, [int]$TimeoutMilliseconds) {
    # The checked configuration travels on standard input, so no file exists that test code could change.
    Invoke-Tool $Docker ($Prefix + $Arguments) -InputText $ConfigText -TimeoutMilliseconds $TimeoutMilliseconds | Out-Null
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
    Assert-ValidationOwner $docker
    # The lease is taken before anything of this project exists and is held until teardown has finished, so a
    # concurrent run's cleanup never treats this project as abandoned.
    $lease = Enter-ProjectLease $script:ComposeProject
    try {
        Invoke-GuardSelfTest $docker
        Remove-StaleValidationResources $docker
        Invoke-IsolatedStack $docker $node
    }
    finally {
        Exit-ProjectLease $docker $lease $script:ComposeProject
    }
}

function Invoke-IsolatedStack([string]$docker, [string]$node) {
    $project = $script:ComposeProject
    if (@(Get-ProjectResources $docker $project).Count -gt 0) { Fail-Operational "Docker resources already exist for project $project." }
    $port = Get-FreeLoopbackPort
    $serviceImage = "${project}-service:validation"
    $webImage = "${project}-web:validation"
    $adminPassword = [guid]::NewGuid().ToString('N')
    $tempDirectory = Join-Path ([System.IO.Path]::GetTempPath()) $project
    New-Item -ItemType Directory -Path $tempDirectory | Out-Null
    $envFile = Join-Path $tempDirectory 'validation.env'
    $overrideFile = Join-Path $tempDirectory 'validation-images.yml'
    New-ValidationEnvironmentFile $envFile ([guid]::NewGuid().ToString('N')) $adminPassword $port
    New-ImageOverrideFile $overrideFile $serviceImage $webImage

    # The task's compose file is read exactly once, by this render. Every later command uses the checked result.
    $render = @('compose', '--project-name', $project, '--project-directory', $RepoRoot, '--env-file', $envFile,
        '--file', (Join-Path $RepoRoot 'docker-compose.yml'), '--file', $overrideFile)
    $compose = @('compose', '--project-name', $project, '--project-directory', $tempDirectory, '--file', '-')
    $hostEnvironment = @{ APP_URL = "http://localhost:$port"; ADMIN_PASSWORD = $adminPassword; CI = '1' }
    if (-not $env:BROWSER_CHANNEL) {
        $edge = @("${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe", "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe")
        if ($edge | Where-Object { $_ -and (Test-Path -LiteralPath $_) }) { $hostEnvironment.BROWSER_CHANNEL = 'msedge' }
    }

    $started = $false
    try {
        $rendered = Invoke-Tool $docker ($render + @('config', '--no-env-resolution', '--format', 'json')) -CaptureOutput -TimeoutMilliseconds 120000 -OperationalOnFailure
        $checked = ConvertTo-CheckedComposeConfig $rendered $project $port $serviceImage $webImage $RepoRoot
        Write-Host "Compose isolation verified for project $project on 127.0.0.1:$port."
        Remove-RestartMarker

        $started = $true
        try {
            Invoke-CheckedCompose $docker $compose $checked @('up', '-d', '--build', '--wait', '--wait-timeout', '600') (Get-RemainingMilliseconds 15)
        }
        catch [ValidationFailure] {
            if ($_.Exception.ExitCode -ne $script:OperationalExit) {
                $webRunning = @(Get-DockerLines $docker @('ps', '-q', '--filter', "label=com.docker.compose.project=$project", '--filter', 'label=com.docker.compose.service=web', '--filter', 'status=running')).Count -gt 0
                if (-not $webRunning -and -not (Test-FreeLoopbackPort $port)) { Fail-Operational "Port $port was taken by another process while the stack started." }
            }
            throw
        }

        $suites = @(Get-ChildItem -LiteralPath (Join-Path $RepoRoot 'tests') -Filter '*.integration.ts' | Sort-Object Name | ForEach-Object { "tests/$($_.Name)" })
        if ($suites.Count -eq 0) { Fail-Validation 'No tests/*.integration.ts suites were found.' }
        Write-Section "PostgreSQL/API/queue/worker integration suites ($($suites.Count))"
        Invoke-CheckedCompose $docker $compose $checked (@('exec', '-T', 'api', 'node', '--import', 'tsx', '--test') + $suites) (Get-RemainingMilliseconds 10)

        Write-Section 'Synthetic seed and Playwright browser tests'
        Invoke-CheckedCompose $docker $compose $checked @('exec', '-T', 'api', 'npm', 'run', 'seed') (Get-RemainingMilliseconds 3)
        Invoke-Tool $node @('node_modules/@playwright/test/cli.js', 'test') -Environment $hostEnvironment -TaskCode -TimeoutMilliseconds (Get-RemainingMilliseconds 12) | Out-Null

        Write-Section 'Restart persistence check'
        Remove-RestartMarker
        Invoke-Tool $node @('tests/restart.integration.mjs', 'mark') -Environment $hostEnvironment -TaskCode -TimeoutMilliseconds (Get-RemainingMilliseconds 2) | Out-Null
        Invoke-CheckedCompose $docker $compose $checked @('up', '-d', '--force-recreate', '--wait', '--wait-timeout', '300') (Get-RemainingMilliseconds 6)
        Invoke-Tool $node @('tests/restart.integration.mjs', 'verify') -Environment $hostEnvironment -TaskCode -TimeoutMilliseconds (Get-RemainingMilliseconds 2) | Out-Null
    }
    finally {
        Write-Section "Teardown of disposable project $project"
        $teardownDeadline = [DateTime]::UtcNow.AddMinutes($script:TeardownMinutes)
        if ($started) { Remove-ProjectResources $docker $project $teardownDeadline }
        $leftovers = @(Get-ProjectResources $docker $project)
        if ($leftovers.Count -gt 0) { Write-Warning "Project $project left $($leftovers.Count) Docker resource(s); the next Integration run removes them once this run has exited." }
        else { Write-Host "No Docker resources remain for $project." }
        try { Remove-RestartMarker } catch { Write-Warning $_.Exception.Message }
        Remove-ValidationDirectory $tempDirectory
    }
}

$exitCode = 0
try {
    Write-Host "Manga Tracker validation: stage $Stage in $RepoRoot (budget $BudgetMinutes minutes, project $script:ComposeProject)"
    switch ($Stage) {
        'Static' { Invoke-StaticStage }
        'Unit' { Invoke-UnitStage }
        'Integration' { Invoke-IntegrationStage }
        'GuardSelfTest' { Invoke-GuardSelfTest (Resolve-Tool 'docker.exe') }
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
