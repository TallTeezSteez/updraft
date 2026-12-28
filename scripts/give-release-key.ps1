# Gives GitHub the key that signs Updraft's updates, so the Release button works. Run it once, on the PC that has the key.
# Needs GitHub's own tool (gh), signed in. The key is never shown, and nothing on this computer changes.
param([string]$Repo = 'TallTeezSteez/updraft')
& {
  function Stop-Here($why) { Write-Host "`nSTOPPED: $why`n" -ForegroundColor Red }
  if (-not (Get-Command gh -ErrorAction SilentlyContinue)) { Stop-Here "GitHub's tool (gh) isn't on this computer."; return }
  gh auth status --hostname github.com | Out-Null
  if ($LASTEXITCODE -ne 0) { Stop-Here "this computer isn't signed in to GitHub. Type  gh auth login  and follow it, then run this again."; return }
  $key = Join-Path $HOME '.updraft/release-keys/daily.pem'
  if (-not (Test-Path $key)) { Stop-Here "Updraft's signing key isn't on this computer (looked for $key)."; return }
  $text = (Get-Content $key -Raw).Trim()
  if ($text -notmatch '-----BEGIN PRIVATE KEY-----') { Stop-Here "that file doesn't look like a signing key."; return }
  Write-Host 'Giving the key to GitHub...'
  $text | gh secret set UPDRAFT_RELEASE_KEY --repo $Repo
  if ($LASTEXITCODE -ne 0) { Stop-Here "GitHub didn't take it."; return }
  Write-Host "`nALL DONE. GitHub has Updraft's key." -ForegroundColor Green
}
