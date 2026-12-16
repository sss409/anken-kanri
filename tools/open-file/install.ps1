# 案件管理アプリの「開く」の受け口を、この PC（今のユーザー）に登録する
#   powershell -ExecutionPolicy Bypass -File install.ps1          … 登録
#   powershell -ExecutionPolicy Bypass -File install.ps1 -Remove  … 外す
# 登録先は HKCU\Software\Classes\anken-open（管理者の権限は要らない）。黒い窓を出さないよう pythonw で起こす
param([switch]$Remove)
$ErrorActionPreference = 'Stop'
$key = 'HKCU:\Software\Classes\anken-open'
if ($Remove) {
  if (Test-Path $key) { Remove-Item -Path $key -Recurse -Force }
  Write-Output '外しました'
  return
}
$pyw = (Get-Command pythonw.exe -ErrorAction SilentlyContinue).Source
if (-not $pyw) { throw 'pythonw.exe が見つかりません（Python を入れてください）' }
$script = Join-Path $PSScriptRoot 'open_file.pyw'
New-Item -Path "$key\shell\open\command" -Force | Out-Null
Set-ItemProperty -Path $key -Name '(default)' -Value 'URL:案件管理 ファイルを開く'
Set-ItemProperty -Path $key -Name 'URL Protocol' -Value ''
Set-ItemProperty -Path "$key\shell\open\command" -Name '(default)' -Value "`"$pyw`" `"$script`" `"%1`""
Write-Output "登録しました: $pyw $script"
