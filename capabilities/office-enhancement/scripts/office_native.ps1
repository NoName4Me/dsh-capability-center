param(
  [Parameter(Mandatory = $true)]
  [string]$PayloadPath
)

$ErrorActionPreference = "Stop"
$payloadText = [Text.Encoding]::UTF8.GetString([IO.File]::ReadAllBytes($PayloadPath))
$payload = $payloadText | ConvertFrom-Json

function Set-SafeProperty {
  param($Object, [string]$Name, $Value)
  if ($null -eq $Object) { return }
  try {
    $Object.$Name = $Value
  } catch {
    # Some WPS builds expose the Office object model but not every optional property.
  }
}

function Close-NativeApplication {
  param($Application, [string]$Kind)
  if ($null -eq $Application) { return }
  try {
    if ($Kind -eq "word") {
      $Application.Quit(0) | Out-Null
    } else {
      $Application.Quit() | Out-Null
    }
  } catch {
    try { $Application.Quit() | Out-Null } catch {}
  }
  try {
    [Runtime.InteropServices.Marshal]::ReleaseComObject($Application) | Out-Null
  } catch {
  }
  [GC]::Collect()
  [GC]::WaitForPendingFinalizers()
}

function Release-NativeReference {
  param($Application)
  if ($null -eq $Application) { return }
  try {
    [Runtime.InteropServices.Marshal]::ReleaseComObject($Application) | Out-Null
  } catch {
  }
  [GC]::Collect()
  [GC]::WaitForPendingFinalizers()
}

function Get-OpenDocumentCount {
  param($Application, [string]$Capability)
  switch ($Capability) {
    "word" { return [int]$Application.Documents.Count }
    "excel" { return [int]$Application.Workbooks.Count }
    "presentation" { return [int]$Application.Presentations.Count }
    default { throw "Unsupported Office capability: $Capability" }
  }
}

function Assert-NoExistingNativeProcess {
  param([string]$Backend, [string]$Capability)
  $names = switch ("$Backend/$Capability") {
    "office/word" { @("WINWORD") }
    "office/excel" { @("EXCEL") }
    "office/presentation" { @("POWERPNT") }
    "wps/word" { @("wps") }
    "wps/excel" { @("et") }
    "wps/presentation" { @("wpp") }
    default { @() }
  }
  if ($names.Count -eq 0) { return }
  $running = @(Get-Process -Name $names -ErrorAction SilentlyContinue)
  if ($running.Count -gt 0) {
    throw "Native Office automation refuses to run while the matching application is already running."
  }
}

function New-NativeApplication {
  param([string]$ProgId, [string]$Backend)
  Assert-NoExistingNativeProcess $Backend ([string]$payload.capability)
  $application = New-Object -ComObject $ProgId
  try {
    $openCount = Get-OpenDocumentCount $application ([string]$payload.capability)
  } catch {
    Release-NativeReference $application
    throw
  }
  if ($openCount -gt 0) {
    Release-NativeReference $application
    throw "Native Office automation refuses to reuse a session with already open documents."
  }
  $script:ApplicationOwnership[$ProgId] = $application
  Set-SafeProperty $application "Visible" $false
  Set-SafeProperty $application "DisplayAlerts" $false
  Set-SafeProperty $application "AutomationSecurity" 3
  Set-SafeProperty $application "AskToUpdateLinks" $false
  Set-SafeProperty $application "EnableEvents" $false
  return $application
}

function Probe-Candidate {
  param($Candidate)
  $lastError = $null
  foreach ($progId in @($Candidate.progIds)) {
    $application = $null
    try {
      $application = New-NativeApplication -ProgId $progId -Backend ([string]$Candidate.backend)
      $version = $null
      try { $version = [string]$application.Version } catch {}
      return [ordered]@{
        backend = [string]$Candidate.backend
        capability = [string]$payload.capability
        progId = [string]$progId
        available = $true
        version = $version
        automationVerifiedOnThisHost = $false
        error = $null
      }
    } catch {
      $lastError = $_.Exception.Message
    } finally {
      if (
        $null -ne $application -and
        $script:ApplicationOwnership.ContainsKey($progId) -and
        $script:ApplicationOwnership[$progId] -eq $application
      ) {
        Close-NativeApplication $application ([string]$payload.capability)
        $script:ApplicationOwnership.Remove($progId)
      }
    }
  }
  return [ordered]@{
    backend = [string]$Candidate.backend
    capability = [string]$payload.capability
    progId = $null
    available = $false
    version = $null
    automationVerifiedOnThisHost = $false
    error = if ($lastError) { $lastError } else { "COM object could not be created" }
  }
}

function Invoke-UpdateFields {
  param($Application)
  $document = $null
  try {
    $document = $Application.Documents.Open($payload.input, $false, $false, $false)
    $document.Fields.Update() | Out-Null
    try {
      foreach ($table in @($document.TablesOfContents)) {
        $table.Update() | Out-Null
      }
    } catch {
    }
    try {
      $document.SaveAs2($payload.output, 16)
    } catch {
      $document.SaveAs($payload.output, 16)
    }
  } finally {
    if ($null -ne $document) {
      try { $document.Close(0) | Out-Null } catch {}
    }
  }
}

function Invoke-Recalculate {
  param($Application)
  $workbook = $null
  try {
    $workbook = $Application.Workbooks.Open($payload.input, 0, $false)
    $workbook.EnableAutoRecover = $false
    $workbook.CheckCompatibility = $false
    try {
      foreach ($connection in @($workbook.Connections)) {
        $connection.Delete()
      }
    } catch {}
    try {
      $Application.CalculateFullRebuild() | Out-Null
    } catch {
      $Application.CalculateFull() | Out-Null
    }
    $workbook.SaveCopyAs($payload.output)
  } finally {
    if ($null -ne $workbook) {
      try { $workbook.Close($false) | Out-Null } catch {}
    }
  }
}

function Invoke-ExportPdf {
  param($Application)
  switch ([string]$payload.capability) {
    "word" {
      $document = $null
      try {
        $document = $Application.Documents.Open($payload.input, $false, $true, $false)
        $document.ExportAsFixedFormat($payload.output, 17)
      } finally {
        if ($null -ne $document) {
          try { $document.Close(0) | Out-Null } catch {}
        }
      }
      break
    }
    "excel" {
      $workbook = $null
      try {
        $workbook = $Application.Workbooks.Open($payload.input, 0, $true)
        $workbook.ExportAsFixedFormat(0, $payload.output)
      } finally {
        if ($null -ne $workbook) {
          try { $workbook.Close($false) | Out-Null } catch {}
        }
      }
      break
    }
    "presentation" {
      $presentation = $null
      try {
        $presentation = $Application.Presentations.Open($payload.input, $true, $false, $false)
        $presentation.SaveAs($payload.output, 32)
      } finally {
        if ($null -ne $presentation) {
          try { $presentation.Close() | Out-Null } catch {}
        }
      }
      break
    }
    default {
      throw "Unsupported Office capability: $($payload.capability)"
    }
  }
}

function Invoke-CompareDocuments {
  param($Application)
  $original = $null
  $revised = $null
  $result = $null
  try {
    $original = $Application.Documents.Open($payload.input, $false, $true, $false)
    $revised = $Application.Documents.Open($payload.revised, $false, $true, $false)
    # Word.Application.CompareDocuments: destination 2 = new document, granularity 1 = word level.
    # Compare formatting, tables, headers/footers, footnotes, text boxes, fields, comments and moves.
    $result = $Application.CompareDocuments(
      $original, $revised, 2, 1,
      $true, $true, $false, $true, $true, $true, $true, $true, $true, $true,
      [string]$payload.author, $true
    )
    if ($null -eq $result) { throw "CompareDocuments returned no result document." }
    try {
      $result.SaveAs2($payload.output, 16)
    } catch {
      $result.SaveAs($payload.output, 16)
    }
  } finally {
    foreach ($document in @($result, $revised, $original)) {
      if ($null -ne $document) {
        try { $document.Close(0) | Out-Null } catch {}
      }
    }
  }
}

function Invoke-ConvertOoxml {
  param($Application)
  switch ([string]$payload.capability) {
    "word" {
      $document = $null
      try {
        $document = $Application.Documents.Open($payload.input, $false, $true, $false)
        try {
          $document.SaveAs2($payload.output, 16)
        } catch {
          $document.SaveAs($payload.output, 16)
        }
      } finally {
        if ($null -ne $document) {
          try { $document.Close(0) | Out-Null } catch {}
        }
      }
      break
    }
    "excel" {
      $workbook = $null
      try {
        $workbook = $Application.Workbooks.Open($payload.input, 0, $true)
        $workbook.CheckCompatibility = $false
        $workbook.SaveAs($payload.output, 51)
      } finally {
        if ($null -ne $workbook) {
          try { $workbook.Close($false) | Out-Null } catch {}
        }
      }
      break
    }
    "presentation" {
      $presentation = $null
      try {
        $presentation = $Application.Presentations.Open($payload.input, $true, $false, $false)
        $presentation.SaveAs($payload.output, 24)
      } finally {
        if ($null -ne $presentation) {
          try { $presentation.Close() | Out-Null } catch {}
        }
      }
      break
    }
    default {
      throw "Unsupported Office capability: $($payload.capability)"
    }
  }
}

try {
  $script:ApplicationOwnership = @{}
  if ($payload.action -eq "probe") {
    $results = @()
    foreach ($candidate in @($payload.candidates)) {
      $results += Probe-Candidate $candidate
    }
    [ordered]@{
      action = "probe"
      results = $results
    } | ConvertTo-Json -Depth 8 -Compress
    exit 0
  }

  $application = $null
  $result = $null
  try {
    $application = New-NativeApplication -ProgId ([string]$payload.progId) -Backend ([string]$payload.backend)
    switch ([string]$payload.action) {
      "docx-update-fields" { Invoke-UpdateFields $application; break }
      "xlsx-recalculate" { Invoke-Recalculate $application; break }
      "export-pdf" { Invoke-ExportPdf $application; break }
      "convert-ooxml" { Invoke-ConvertOoxml $application; break }
      "docx-compare" { Invoke-CompareDocuments $application; break }
      default { throw "Unsupported native Office action: $($payload.action)" }
    }
    $result = [ordered]@{
      action = [string]$payload.action
      backend = [string]$payload.backend
      capability = [string]$payload.capability
      automationVerifiedOnThisHost = $false
    }
  } finally {
    $selectedProgId = [string]$payload.progId
    if (
      $null -ne $application -and
      $script:ApplicationOwnership.ContainsKey($selectedProgId) -and
      $script:ApplicationOwnership[$selectedProgId] -eq $application
    ) {
      Close-NativeApplication $application ([string]$payload.capability)
      $script:ApplicationOwnership.Remove($selectedProgId)
    }
  }
  [ordered]@{
    action = [string]$payload.action
    native = $result
  } | ConvertTo-Json -Depth 8 -Compress
  exit 0
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 4
}
