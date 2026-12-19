# Abre o Chrome do insta-scrapper: um perfil próprio (--user-data-dir), separado do Chrome normal do usuário e do Chrome do
# Zap, só com o Instagram. Com --disable-backgrounding-occluded-windows, uma janela coberta por outras continua contando como
# visível (ig_status: visible true) e o Instagram segue com timers e desenho normais. Minimizada, ou com o Instagram numa aba
# que não é a ativa, ainda conta como escondida.
# Uso (no Windows, ou do WSL por "pnpm chrome", que antes confere se o Instagram já responde ao daemon):
#   powershell -NoProfile -ExecutionPolicy Bypass -File insta-chrome.ps1               # Instagram numa janela nova
#   powershell -NoProfile -ExecutionPolicy Bypass -File insta-chrome.ps1 -Shortcut     # cria o atalho "Insta Scrapper (Instagram)" na área de trabalho
#   ... -DryRun mostra o comando sem abrir nada.
param(
  [string]$ProfileDir = (Join-Path $env:LOCALAPPDATA 'Insta\Chrome'),
  [string]$ChromePath = '',
  [switch]$Shortcut,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

function Find-Chrome {
  $reg = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe' -ErrorAction SilentlyContinue
  $candidates = @()
  if ($reg) { $candidates += $reg.'(default)' }
  $candidates += @(
    (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe'),
    (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe')
  )
  foreach ($c in $candidates) { if ($c -and (Test-Path -LiteralPath $c)) { return $c } }
  throw 'Não achei o chrome.exe; passe -ChromePath.'
}

if (-not $ChromePath) { $ChromePath = Find-Chrome }
if (-not $DryRun) { New-Item -ItemType Directory -Force -Path $ProfileDir | Out-Null }

# As opções só valem quando o Chrome desse perfil sobe; se ele já estiver aberto, o pedido vai para ele (janela nova).
$flags = @(
  "--user-data-dir=`"$ProfileDir`"",
  '--disable-backgrounding-occluded-windows',
  '--no-first-run',
  '--no-default-browser-check'
)
# Endereços chrome:// não abrem pela linha de comando (o Chrome abre uma Nova guia): para instalar a extensão,
# digite chrome://extensions na barra de endereço dessa janela.
$url = 'https://www.instagram.com/'
$argList = ($flags + @('--new-window', $url)) -join ' '

if ($Shortcut) {
  $desktop = [Environment]::GetFolderPath('Desktop')
  $lnkPath = Join-Path $desktop 'Insta Scrapper (Instagram).lnk'
  if ($DryRun) { Write-Output "atalho: $lnkPath -> $ChromePath $(($flags + @('--new-window', 'https://www.instagram.com/')) -join ' ')"; exit 0 }
  $shell = New-Object -ComObject WScript.Shell
  $lnk = $shell.CreateShortcut($lnkPath)
  $lnk.TargetPath = $ChromePath
  $lnk.Arguments = ($flags + @('--new-window', 'https://www.instagram.com/')) -join ' '
  $lnk.WorkingDirectory = Split-Path -Parent $ChromePath
  $lnk.IconLocation = "$ChromePath,0"
  $lnk.Description = 'Instagram no Chrome do insta-scrapper (perfil próprio)'
  $lnk.Save()
  Write-Output 'Atalho "Insta Scrapper (Instagram)" criado na área de trabalho.'
  exit 0
}

if ($DryRun) { Write-Output "$ChromePath $argList"; exit 0 }
Start-Process -FilePath $ChromePath -ArgumentList $argList
Write-Output ('Chrome do insta-scrapper aberto em ' + $url + '.')
