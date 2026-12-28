# Live end-to-end test of the real app on this PC (Windows). Runs a separate test copy with its own
# settings and meetings folder, so a running Updraft and its settings are left alone.
#   1. dictation (hotkey injected, canned audio) while idle
#   2. meeting recording via the meeting hotkey, with speech played through the speakers
#   3. dictation again while the meeting records
#   4. stop, transcribe, and check transcript.md (notes fail without an API key, by design here)
# Usage: powershell -ExecutionPolicy Bypass -File scripts\live-test.ps1
# Note: it plays speech out loud and sends key presses (Right Ctrl+F13, Ctrl+Alt+M) to the focused app.
param([int]$SpeakSeconds = 20)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$work = Join-Path $env:TEMP "updraft-live-$(Get-Random)"
$userData = Join-Path $work 'userData'
$meetings = Join-Path $work 'meetings'
New-Item -ItemType Directory -Force $userData, $meetings | Out-Null
'{ "hotkey": "RCtrl+F13", "meetingHotkey": "Ctrl+Alt+M", "keepMicWarm": false }' | Set-Content -Encoding ascii (Join-Path $userData 'settings.json')

Add-Type -AssemblyName System.Speech
Add-Type @'
using System; using System.Runtime.InteropServices;
public static class Keys {
  [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  public static void Down(byte vk) { keybd_event(vk, 0, 0, UIntPtr.Zero); }
  public static void Up(byte vk) { keybd_event(vk, 0, 2, UIntPtr.Zero); }
}
'@

# Canned dictation audio (used instead of the mic for dictations via UPDRAFT_TEST_AUDIO).
$dictWav = Join-Path $work 'dictation.wav'
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$s.SetOutputToWaveFile($dictWav, $fmt)
$s.Speak('Please send the quote to the customer by Friday.')
$s.SetOutputToDefaultAudioDevice()

$log = Join-Path $userData 'logs\main.log'
function Wait-Log([string]$pattern, [int]$timeoutSec = 60) {
  $deadline = (Get-Date).AddSeconds($timeoutSec)
  while ((Get-Date) -lt $deadline) {
    if ((Test-Path $log) -and (Select-String -Path $log -Pattern $pattern -Quiet)) { return $true }
    Start-Sleep -Milliseconds 250
  }
  throw "Timed out waiting for log: $pattern"
}
function Count-Log([string]$pattern) { @(Select-String -Path $log -Pattern $pattern).Count }
function Dictate() {
  [Keys]::Down(0xA3); [Keys]::Down(0x7C); Start-Sleep -Milliseconds 1500; [Keys]::Up(0x7C); [Keys]::Up(0xA3)
}
function MeetingHotkey() {
  [Keys]::Down(0xA2); [Keys]::Down(0xA4); [Keys]::Down(0x4D); Start-Sleep -Milliseconds 80
  [Keys]::Up(0x4D); [Keys]::Up(0xA4); [Keys]::Up(0xA2)
}

$env:UPDRAFT_USER_DATA_DIR = $userData
$env:UPDRAFT_MEETINGS_DIR = $meetings
$env:UPDRAFT_ACCEPT_INJECTED = '1'
$env:UPDRAFT_LOG_KEYS = '1'
$env:UPDRAFT_PASTE = '0'
$env:UPDRAFT_TEST_AUDIO = $dictWav
Remove-Item Env:ANTHROPIC_API_KEY -ErrorAction SilentlyContinue
$electron = Join-Path $root 'node_modules\electron\dist\electron.exe'
$proc = Start-Process -FilePath $electron -ArgumentList "`"$root`"" -PassThru
$result = 'FAIL'
try {
  Wait-Log 'helper ready' 60 | Out-Null
  Wait-Log 'speech engine ready' 90 | Out-Null
  Write-Host 'app started'

  Dictate
  Wait-Log '\[dictation\] transcript' 60 | Out-Null
  Write-Host "dictation (idle): $((Select-String -Path $log -Pattern '\[dictation\] transcript').Line | Select-Object -Last 1)"

  MeetingHotkey
  Wait-Log '\[meetings\] recording to' 20 | Out-Null
  Write-Host ((Select-String -Path $log -Pattern '\[meetings\] recording to').Line | Select-Object -Last 1)

  $s.Speak('Thanks for joining. The supplier confirmed delivery of the units on Thursday morning.')
  Dictate
  Start-Sleep -Seconds 2
  $s.Speak('We agreed to schedule the install for Friday afternoon.')
  $deadline = (Get-Date).AddSeconds($SpeakSeconds)
  while ((Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
  if ((Count-Log '\[dictation\] transcript') -lt 2) { Wait-Log '(?s)transcript.*transcript' 30 | Out-Null }
  Write-Host "dictation (during meeting): $((Select-String -Path $log -Pattern '\[dictation\] transcript').Line | Select-Object -Last 1)"

  MeetingHotkey
  Wait-Log '\[meetings\] stopped' 20 | Out-Null
  Wait-Log '\[meetings\] (transcribed|transcription failed)' 300 | Out-Null
  Wait-Log '\[meetings\] notes (failed|saved)' 60 | Out-Null
  # Nothing may start a recording on its own: watch for a while.
  Start-Sleep -Seconds 20
  if ((Count-Log '\[meetings\] recording to') -ne 1) { throw 'a recording started without being asked' }

  $folder = Get-ChildItem $meetings -Directory | Select-Object -First 1
  Write-Host "`n--- meeting folder: $($folder.Name)"
  Get-ChildItem $folder.FullName -Recurse | ForEach-Object { '  {0,10:N0}  {1}' -f $_.Length, $_.FullName.Substring($folder.FullName.Length + 1) }
  Write-Host "`n--- meeting.json"; Get-Content (Join-Path $folder.FullName 'meeting.json')
  $transcript = Get-Content -Raw -Encoding utf8 (Join-Path $folder.FullName 'transcript.md')
  Write-Host "`n--- transcript.md"; Write-Host $transcript
  if ($transcript -notmatch '\*\*Them\*\*[^\n]*(Thursday|Friday)') { throw 'the computer audio (Them) was not transcribed' }
  if ((Count-Log '\[dictation\] transcript') -lt 2) { throw 'dictation did not work during the meeting' }

  # Privacy: the log records timings and word counts, never the dictated words.
  if ((Count-Log '\[dictation\] transcript \(\d+ ms, \d+ words\)') -lt 1) { throw 'FAIL: no "[dictation] transcript (… ms, … words)" line in the log' }
  Write-Host 'PASS: the log has the new transcript line (timings and word count only)'
  if (Select-String -Path $log -Pattern 'customer' -Quiet) { throw 'FAIL: dictated words ("customer") were written to the log' }
  Write-Host 'PASS: dictated words are not in the log'
  # History: dictations are saved (encrypted) in one file per day.
  $historyDir = Join-Path $userData 'history'
  if (-not (Get-ChildItem $historyDir -Filter '*.json' -ErrorAction SilentlyContinue)) { throw 'FAIL: no history day file was saved' }
  Write-Host 'PASS: a history day file was saved'
  $result = 'PASS'
} finally {
  Write-Host "`n--- log (meetings, dictation, errors)"
  if (Test-Path $log) { Select-String -Path $log -Pattern '\[meetings\]|\[dictation\]|\[meeting-recorder\]|ERROR|WARN' | ForEach-Object { $_.Line } }
  & taskkill.exe /PID $proc.Id /T /F | Out-Null
  Start-Sleep -Seconds 1
  Write-Host "`nResult: $result. Test files: $work"
}
