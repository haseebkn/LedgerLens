param([string]$PublicDir = 'public', [int]$Rate = 1)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$projectPath = Split-Path $PSScriptRoot -Parent
$storyPath = Join-Path (Join-Path $projectPath $PublicDir) 'story.json'
$story = Get-Content -LiteralPath $storyPath -Raw -Encoding UTF8 | ConvertFrom-Json
$audioPath = Join-Path (Join-Path $projectPath $PublicDir) 'audio'
New-Item -ItemType Directory -Path $audioPath -Force | Out-Null
$speaker = New-Object System.Speech.Synthesis.SpeechSynthesizer
$speaker.SelectVoice('Microsoft Zira Desktop')
$speaker.Rate = $Rate
foreach ($scene in $story.scenes) {
    $wavePath = Join-Path $audioPath ($scene.id + '.wav')
    $speaker.SetOutputToWaveFile($wavePath)
    $spoken = if ($scene.spokenNarration) { $scene.spokenNarration } else { $scene.narration }
    $speaker.Speak($spoken)
    $speaker.SetOutputToNull()
    Write-Output ('Narrated ' + $scene.id)
}
$speaker.Dispose()
