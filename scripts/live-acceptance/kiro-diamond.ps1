param(
  [string]$BaseUrl = 'http://127.0.0.1:4317',
  [string]$OutputFileName = 'diamond.txt',
  [int]$RunTimeoutSeconds = 240
)

$ErrorActionPreference = 'Stop'
$BaseUrl = $BaseUrl.TrimEnd('/')
if ([IO.Path]::GetFileName($OutputFileName) -ne $OutputFileName -or [IO.Path]::GetExtension($OutputFileName) -ne '.txt') {
  throw 'OutputFileName must be a .txt file name without a folder path.'
}
$desktopPath = Join-Path ([Environment]::GetFolderPath('Desktop')) $OutputFileName

if (Test-Path -LiteralPath $desktopPath) {
  throw "Refusing to overwrite $desktopPath. Move or rename the existing file, then rerun."
}

function Invoke-SightlineApi {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [string]$Method = 'GET',
    [object]$Body
  )

  $uri = "$BaseUrl$Path"
  try {
    if ($PSBoundParameters.ContainsKey('Body')) {
      return Invoke-RestMethod -Uri $uri -Method $Method -ContentType 'application/json' -Body ($Body | ConvertTo-Json -Depth 12 -Compress) -TimeoutSec 30
    }
    return Invoke-RestMethod -Uri $uri -Method $Method -TimeoutSec 30
  } catch {
    $detail = $_.Exception.Message
    if ($_.Exception.Response) {
      try {
        $reader = [System.IO.StreamReader]::new($_.Exception.Response.GetResponseStream())
        $detail = $reader.ReadToEnd()
        $reader.Dispose()
      } catch { }
    }
    throw "Sightline API $Method $uri failed: $detail"
  }
}

try {
  $null = Invoke-SightlineApi -Path '/api/state'
} catch {
  throw "Sightline is not reachable at $BaseUrl. Open the main Sightline app or pass its local URL with -BaseUrl. $($_.Exception.Message)"
}

$workflow = Invoke-SightlineApi -Method 'POST' -Path '/api/workflows' -Body @{
  name = 'Live acceptance: Kiro diamond to Notepad'
  description = "Ask Kiro what a diamond is, copy its answer, save Desktop\$OutputFileName, and open that file in Notepad."
}
if (-not $workflow.ok -or -not $workflow.workflow.id) { throw 'Sightline did not create the acceptance workflow.' }
$workflowId = [string]$workflow.workflow.id

$steps = @(
  @{ id = 'accept_clear_clipboard'; type = 'clipboard'; name = 'Clear clipboard to prove a fresh Kiro answer'; params = @{ action = 'clear'; outputVar = 'diamondAnswer' }; timeoutMs = 12000 },
  @{ id = 'accept_launch_kiro'; type = 'launchApp'; name = 'Open Kiro'; params = @{ target = 'Kiro'; app = 'Kiro'; stopRunOnFailure = $true }; timeoutMs = 30000 },
  @{ id = 'accept_focus_kiro'; type = 'focusWindow'; name = 'Focus Kiro'; params = @{ title = 'Kiro'; process = 'Kiro' }; timeoutMs = 15000 },
  @{ id = 'accept_focus_chat'; type = 'key'; name = 'Focus Kiro chat'; params = @{ keys = 'ctrl+l'; foreground = 'Kiro'; stopRunOnFailure = $true }; timeoutMs = 10000 },
  @{ id = 'accept_type_question'; type = 'type'; name = 'Ask what a diamond is'; params = @{ text = 'What is a diamond?'; foreground = 'Kiro'; stopRunOnFailure = $true }; timeoutMs = 15000 },
  @{ id = 'accept_submit_question'; type = 'key'; name = 'Submit the question'; params = @{ keys = 'enter'; foreground = 'Kiro'; screenSettleMs = 12000; stopRunOnFailure = $true }; timeoutMs = 15000 },
  @{ id = 'accept_wait_answer'; type = 'wait'; name = 'Wait for Kiro to answer'; params = @{ ms = 20000 }; timeoutMs = 25000 },
  @{ id = 'accept_copy_answer'; type = 'clickElement'; name = 'Copy Kiro response'; params = @{ name = 'Copy'; window = 'Kiro'; controlType = 'Button'; foreground = 'Kiro'; stopRunOnFailure = $true }; timeoutMs = 15000 },
  @{ id = 'accept_read_answer'; type = 'clipboard'; name = 'Read and validate the fresh response'; params = @{ action = 'read'; outputVar = 'diamondAnswer'; minChars = 20; expectText = 'diamond'; attempts = 12; retryMs = 500; stopRunOnFailure = $true; foreground = 'Kiro' }; timeoutMs = 12000 },
  @{ id = 'accept_save_answer'; type = 'writeTextFile'; name = "Save answer to Desktop $OutputFileName"; params = @{ location = 'desktop'; path = $OutputFileName; textVar = 'diamondAnswer'; overwrite = $false; stopRunOnFailure = $true }; timeoutMs = 12000 },
  @{ id = 'accept_open_notepad'; type = 'launchApp'; name = 'Open the saved file in Notepad'; params = @{ target = 'notepad.exe'; args = @($desktopPath); stopRunOnFailure = $true }; timeoutMs = 20000 },
  @{ id = 'accept_verify_notepad'; type = 'waitFor'; name = "Verify $OutputFileName is open"; params = @{ kind = 'window'; value = $OutputFileName; mode = 'present'; timeoutMs = 15000 }; timeoutMs = 18000 }
)

$null = Invoke-SightlineApi -Method 'POST' -Path "/api/workflows/$workflowId/steps/bulk" -Body @{ steps = $steps; mode = 'replace'; goal = "Ask Kiro what a diamond is, copy its response, save Desktop\$OutputFileName, and open the file in Notepad." }
$null = Invoke-SightlineApi -Method 'PATCH' -Path "/api/workflows/$workflowId" -Body @{ status = 'ready'; failurePolicy = @{ onFailure = 'stop'; maxRetries = 0; captureScreenshot = $true; notifyAgent = $true } }
$started = Invoke-SightlineApi -Method 'POST' -Path "/api/workflows/$workflowId/runs" -Body @{ mode = 'live'; trigger = 'live-acceptance' }
if (-not $started.ok -or -not $started.run.id) { throw "Sightline did not start a live run: $($started | ConvertTo-Json -Depth 6 -Compress)" }
$runId = [string]$started.run.id
Write-Host "Live run $runId started in workflow $workflowId. Watching Sightline..."

$effectiveTimeoutSeconds = [Math]::Max(30, $RunTimeoutSeconds)
$deadline = [DateTimeOffset]::UtcNow.AddSeconds($effectiveTimeoutSeconds)
do {
  Start-Sleep -Seconds 2
  $runEnvelope = Invoke-SightlineApi -Path "/api/runs/$runId"
  $run = $runEnvelope.run
  if ($run.status -notin @('queued', 'running')) { break }
} while ([DateTimeOffset]::UtcNow -lt $deadline)

if ($run.status -in @('queued', 'running')) { throw "Run $runId did not finish within $effectiveTimeoutSeconds seconds. Inspect it in Sightline before retrying." }
if ($run.status -ne 'passed') {
  $summary = ($run.steps | ForEach-Object { "$($_.name): $($_.status) $($_.error)" }) -join [Environment]::NewLine
  throw "Run $runId finished as '$($run.status)'. Review workflow $workflowId in Sightline.`n$summary"
}
if (-not (Test-Path -LiteralPath $desktopPath)) { throw "Run passed, but $desktopPath was not created." }
$saved = Get-Content -LiteralPath $desktopPath -Raw
if ([string]::IsNullOrWhiteSpace($saved) -or $saved.Length -lt 20) { throw "$desktopPath exists but has no usable answer." }

Write-Host "PASS: Kiro answer saved to $desktopPath ($($saved.Length) characters) and opened in Notepad."
Write-Host "Workflow: $workflowId"
Write-Host "Run: $runId"
