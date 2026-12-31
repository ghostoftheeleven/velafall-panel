# Проверка install.ps1 / update-panel.ps1 на windows-latest (CI job install-windows).
# Сценарии: статический разбор, чистая установка из копии исходников, повторный запуск (обновление),
# перенос панели из архива, обновление из «интерфейса» (update-panel.ps1) с откатом при сломанной сборке.
# Любая failed-проверка завершает работу кодом 1.
$ErrorActionPreference = 'Continue'
try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch {}

$script:Failed = $false
$script:StartedAt = Get-Date
$script:StageName = ''
$script:StageStartedAt = $script:StartedAt
function Format-Duration([TimeSpan]$span) {
  if ($span.TotalMinutes -ge 1) { return ('{0} мин {1} с' -f [math]::Floor($span.TotalMinutes), $span.Seconds) }
  return ('{0:0.0} с' -f $span.TotalSeconds)
}
function Write-StageTime($name, $started) {
  $elapsed = (Get-Date) - $started
  Write-Host ("⏱ {0}: {1}" -f $name, (Format-Duration $elapsed))
}
function Section($msg) {
  if ($script:StageName) { Write-StageTime $script:StageName $script:StageStartedAt }
  Write-Host "`n################ $msg"
  $script:StageName = $msg
  $script:StageStartedAt = Get-Date
}
function Fail($msg) { Write-Host "ТЕСТ ПРОВАЛЕН: $msg"; $script:Failed = $true }
function Ok($msg) { Write-Host "✓ $msg" -ForegroundColor Green }
function Assert-True($cond, $msg) { if ($cond) { Ok $msg } else { Fail $msg } }

$SrcDir = $PSScriptRoot
for ($i = 0; $i -lt 3; $i++) { $SrcDir = Split-Path $SrcDir -Parent } # server/test/install -> корень репозитория
$InstallDir = "$env:SystemDrive\Velafall Panel CI"
$env:VELAFALL_INSTALL_DIR = $InstallDir

function Print-ServiceLogs {
  foreach ($f in @("$InstallDir\service\logs\velafall.err.log", "$InstallDir\service\logs\velafall.out.log", "$InstallDir\service\logs\velafall.wrapper.log")) {
    if (Test-Path $f) {
      Write-Host "--- $f (последние 40 строк)"
      Get-Content $f -Encoding UTF8 -Tail 40 -ErrorAction SilentlyContinue | ForEach-Object { Write-Host $_ }
    }
  }
}

Add-Type -TypeDefinition @'
using System.Net;
public static class WindowsInstallTestTls {
    public static void TrustTestCertificate() {
        ServicePointManager.ServerCertificateValidationCallback = (sender, cert, chain, errors) => true;
    }
}
'@

function Invoke-PanelLogin($base, $user, $pass, [switch]$SkipCert) {
  if ($SkipCert) {
    [WindowsInstallTestTls]::TrustTestCertificate()
  }
  $body = @{ username = $user; password = $pass } | ConvertTo-Json
  try {
    $res = Invoke-RestMethod -Uri "$base/api/auth/login" -Method Post -Body $body -ContentType 'application/json' -TimeoutSec 10
    return $res.token
  } catch {
    return $null
  }
}

# ============ 0. Статические проверки ============
Section 'Статические проверки .ps1'
foreach ($f in @("$SrcDir\install.ps1", "$SrcDir\server\src\scripts\update-panel.ps1", "$SrcDir\server\test\install\windows.ps1")) {
  $bytes = [IO.File]::ReadAllBytes($f)
  $bom = ($bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)
  Assert-True $bom "BOM: $(Split-Path $f -Leaf)"
  $errs = $null; $toks = $null
  [System.Management.Automation.Language.Parser]::ParseFile($f, [ref]$toks, [ref]$errs) | Out-Null
  Assert-True ($errs.Count -eq 0) "разбор без ошибок: $(Split-Path $f -Leaf)"
  foreach ($e in $errs) { Write-Host "  $($e.Extent.StartLineNumber): $($e.Message)" }
}
$PSScriptAnalyzerVersion = '1.24.0'
function Ensure-PSScriptAnalyzer {
  $required = [version]$PSScriptAnalyzerVersion
  $cached = Get-Module -ListAvailable PSScriptAnalyzer | Where-Object { $_.Version -eq $required } | Select-Object -First 1
  if ($cached) {
    try {
      Import-Module PSScriptAnalyzer -RequiredVersion $PSScriptAnalyzerVersion -Force -ErrorAction Stop
      return
    } catch {
      Write-Host "Кэш PSScriptAnalyzer повреждён, выполняется переустановка: $($_.Exception.Message)"
    }
  }
  Install-Module PSScriptAnalyzer -Scope CurrentUser -Force -Repository PSGallery -RequiredVersion $PSScriptAnalyzerVersion -ErrorAction Stop
  Import-Module PSScriptAnalyzer -RequiredVersion $PSScriptAnalyzerVersion -Force -ErrorAction Stop
}
Ensure-PSScriptAnalyzer
$saErr = @(foreach ($file in @("$SrcDir\install.ps1", "$SrcDir\server\src\scripts\update-panel.ps1", $PSCommandPath)) {
  Invoke-ScriptAnalyzer -Path $file -Severity Error
})
Assert-True ($saErr.Count -eq 0) 'PSScriptAnalyzer: нет ошибок'
foreach ($e in $saErr) { Write-Host "  $($e.ScriptName):$($e.Line) $($e.Message)" }

# Копия исходников вне репозитория: install.ps1 копирует её в каталог панели
Section 'Подготовка копии исходников'
$Work = "$env:TEMP\velafall-win-test"
if (Test-Path $Work) { Remove-Item $Work -Recurse -Force }
New-Item -ItemType Directory $Work -Force | Out-Null
robocopy $SrcDir $Work /E /XD node_modules data service .git /NFL /NDL /NJH /NJS | Out-Null
if ($LASTEXITCODE -ge 8) { Write-Host 'robocopy исходников не удался'; exit 1 }

$env:VELAFALL_FORCE_BOOTSTRAP = '1'
$env:PANEL_NONINTERACTIVE = '1'
$env:PANEL_PORT = '3001'

function Run-Install($label) {
  Write-Host "--- install.ps1 ($label)"
  $installStarted = Get-Date
  $out = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$Work\install.ps1" 2>&1 | Out-String
  $rc = $LASTEXITCODE
  Write-StageTime "install.ps1 ($label)" $installStarted
  Write-Host ($out -replace '(?m)^([ \t]*(?:Логин|Пароль)(?: администратора)?:)[^\r\n]*', '$1 [скрыто]')
  if ($rc -ne 0) { Print-ServiceLogs; throw "install.ps1 ($label) завершился с кодом $rc" }
  return $out
}

# ============ 1. Чистая установка ============
Section 'Чистая установка (PANEL_CERT_MODE=ip)'
$env:PANEL_CERT_MODE = 'ip'
$env:PANEL_CERT_IP = '127.0.0.1'
Push-Location $Work
$out = Run-Install 'fresh'
Pop-Location
Remove-Item Env:VELAFALL_FORCE_BOOTSTRAP
$portableNodeDir = Join-Path $env:ProgramFiles 'Velafall Panel Runtime\nodejs'
$env:Path = "$portableNodeDir;$env:ProgramFiles\MinGit\cmd;$env:Path"

if ($out -match 'Логин администратора: (\S+)') { $adminUser = $Matches[1] } else { $adminUser = $null }
if ($out -match 'Пароль администратора: (\S+)') { $adminPass = $Matches[1] } else { $adminPass = $null }
Assert-True ($null -ne $adminUser) 'логин администратора показан в выводе'
Assert-True ($null -ne $adminPass) 'пароль администратора показан в выводе'
Assert-True ((Get-Service velafall -ErrorAction SilentlyContinue).Status -eq 'Running') 'служба velafall запущена'
$serviceConfig = [xml][IO.File]::ReadAllText("$InstallDir\service\velafall.xml")
Assert-True ($serviceConfig.service.executable -eq (Join-Path $portableNodeDir 'node.exe')) 'WinSW использует портативный Node.js'
Assert-True ($serviceConfig.service.arguments -eq '--env-file=server\.env server\dist\index.js') 'WinSW передаёт Node.js путь к панели и .env'

$health = $null
try { $health = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:3001/api/health' -TimeoutSec 5 } catch {}
Assert-True ($null -ne $health -and $health.StatusCode -eq 200) '/api/health отвечает 200'
if (-not $health) { Print-ServiceLogs }

$token = $null
if ($adminUser) {
  $token = Invoke-PanelLogin 'https://127.0.0.1:3001' $adminUser $adminPass -SkipCert
  Assert-True ($null -ne $token) 'вход по сгенерированным учётным данным (https, самоподписанный)'
}
$envContent = [IO.File]::ReadAllText("$InstallDir\server\.env")
Assert-True ($envContent -notmatch 'PANEL_PASSWORD') '.env не содержит PANEL_PASSWORD'
Assert-True ($envContent -match 'PORT=3001') '.env содержит PORT=3001'

# ACL каталога data: только SYSTEM и Administrators (S-1-5-32-545 Users, S-1-5-11, S-1-1-0 Everyone не должны встречаться)
$acl = Get-Acl "$InstallDir\data"
$badSids = @('S-1-5-32-545', 'S-1-5-11', 'S-1-1-0')
$bad = $false
foreach ($ace in $acl.Access) {
  $id = $ace.IdentityReference.Value
  $sidObj = $null
  try { $sidObj = (New-Object System.Security.Principal.NTAccount($id)).Translate([System.Security.Principal.SecurityIdentifier]).Value } catch { $sidObj = $id }
  if ($badSids -contains $sidObj) { $bad = $true }
}
Assert-True (-not $bad) 'ACL data без доступа Users/Everyone'
Assert-True (Test-Path "$env:ProgramFiles\MinGit\cmd\git.exe") 'MinGit установлен'
$nodeMajor = (& node.exe -v) -replace '^v(\d+)\..*', '$1'
Assert-True ($nodeMajor -eq '22') 'Node.js мажорной версии 22'

# Данные для проверки переноса: один подписчик через API
if ($token) {
  try {
    Invoke-RestMethod -Uri 'https://127.0.0.1:3001/api/plugins/amneziawg/install' -Method Post -Headers @{ Authorization = "Bearer $token" } -Body '{}' -ContentType 'application/json' -TimeoutSec 90 | Out-Null
    Invoke-RestMethod -Uri 'https://127.0.0.1:3001/api/subscribers' -Method Post -Headers @{ Authorization = "Bearer $token" } -Body '{"name":"win-ci-sub"}' -ContentType 'application/json' -TimeoutSec 10 | Out-Null
  } catch { Fail "не удалось создать подписчика: $_" }
  $subsBefore = (Invoke-RestMethod -Uri 'https://127.0.0.1:3001/api/subscribers' -Headers @{ Authorization = "Bearer $token" } -TimeoutSec 10).Count
  Assert-True ($subsBefore -eq 1) 'перед переносом сохранён один подписчик'
}

# ============ 2. Повторный запуск (обновление) ============
Section 'Повторный запуск install.ps1 (режим обновления)'
[IO.File]::AppendAllText("$InstallDir\server\.env", "MY_CUSTOM=1`n", (New-Object Text.UTF8Encoding $false))
$env:PANEL_CERT_MODE = 'none'
$out2 = Run-Install 'update'
$token2 = Invoke-PanelLogin 'https://127.0.0.1:3001' $adminUser $adminPass -SkipCert
Assert-True ($null -ne $token2) 'прежние учётные данные работают после обновления'
$envContent2 = [IO.File]::ReadAllText("$InstallDir\server\.env")
Assert-True ($envContent2 -match 'MY_CUSTOM=1') 'MY_CUSTOM=1 сохранилась в .env'
$backups = Get-ChildItem "$InstallDir\data\backups\velafall.db.????????-??????" -ErrorAction SilentlyContinue
Assert-True ($backups.Count -gt 0) 'создана резервная копия БД перед обновлением'
$backupManifests = Get-ChildItem "$InstallDir\data\backups\velafall.db.????????-??????.complete" -ErrorAction SilentlyContinue
Assert-True ($backupManifests.Count -gt 0) 'у резервной копии БД есть complete-манифест'
Assert-True (-not (Test-Path "$InstallDir\data\update-runtime")) 'снимок прежней сборки удалён после успешного ручного обновления'

# ============ 3. Перенос панели из архива ============
Section 'Перенос панели в новую установку'
# Подготовка переноса на «прежней» панели через API
$prepareBody = @{ password = $adminPass } | ConvertTo-Json
$prepare = Invoke-RestMethod -Uri 'https://127.0.0.1:3001/api/migration/prepare' -Method Post -Headers @{ Authorization = "Bearer $token2" } -Body $prepareBody -ContentType 'application/json' -TimeoutSec 15
$migCode = $prepare.code
Assert-True ($null -ne $migCode) 'код переноса получен'
$migFile = "$env:TEMP\velafall-migration.dpm"
Invoke-WebRequest -UseBasicParsing -Uri 'https://127.0.0.1:3001/api/migration/download' -Headers @{ Authorization = "Bearer $token2" } -OutFile $migFile -TimeoutSec 30
Assert-True ((Get-Item $migFile).Length -gt 1000) 'архив переноса скачан'

# Счётчики данных до переноса
if ($token2) {
  try { $serversBefore = (Invoke-RestMethod -Uri 'https://127.0.0.1:3001/api/servers' -Headers @{ Authorization = "Bearer $token2" } -TimeoutSec 10).Count } catch { $serversBefore = 0 }
}

# «Новый сервер»: служба и каталог убираются
& "$InstallDir\service\velafall.exe" stop 2>$null | Out-Null
& "$InstallDir\service\velafall.exe" uninstall 2>$null | Out-Null
Start-Sleep 2
$aside = "$env:TEMP\velafall-panel-aside"
if (Test-Path $aside) { Remove-Item $aside -Recurse -Force }
Move-Item $InstallDir $aside

$env:MIGRATE_FILE = $migFile
$env:MIGRATION_CODE = $migCode
$env:PANEL_CERT_MODE = 'none'
Push-Location $Work
$out3 = Run-Install 'migration'
Pop-Location
Remove-Item Env:MIGRATE_FILE -ErrorAction SilentlyContinue
Remove-Item Env:MIGRATION_CODE -ErrorAction SilentlyContinue
Assert-True ($out3 -match 'перенесена') 'вывод установки сообщает о переносе'
$token3 = Invoke-PanelLogin 'http://127.0.0.1:3001' $adminUser $adminPass
Assert-True ($null -ne $token3) 'прежние учётные данные работают после переноса'
if ($token3) {
  $serversAfter = (Invoke-RestMethod -Uri 'http://127.0.0.1:3001/api/servers' -Headers @{ Authorization = "Bearer $token3" } -TimeoutSec 10).Count
  $subsAfter = (Invoke-RestMethod -Uri 'http://127.0.0.1:3001/api/subscribers' -Headers @{ Authorization = "Bearer $token3" } -TimeoutSec 10).Count
  Assert-True ($serversAfter -eq $serversBefore) "количество нод совпадает ($serversBefore)"
  Assert-True ($subsAfter -eq $subsBefore) "количество подписчиков совпадает ($subsBefore)"
}
if (-not $token3) { Print-ServiceLogs }

# ============ 4. Обновление из «интерфейса» (update-panel.ps1) ============
Section 'update-panel.ps1: успешное обновление и откат'
# Голый репозиторий как «GitHub»: установленная копия — не клон, поэтому превращаем её в клон рабочей копии
$gitExe = (Get-Command git.exe).Source
$bare = "$env:TEMP\velafall-bare.git"
if (Test-Path $bare) { Remove-Item $bare -Recurse -Force }
& $gitExe init --bare $bare 2>&1 | Out-Null

# Рабочая копия с историей: клон из исходного репозитория теста
$scratch = "$env:TEMP\velafall-scratch"
if (Test-Path $scratch) { Remove-Item $scratch -Recurse -Force }
& $gitExe clone $SrcDir $scratch 2>&1 | Out-Null
Push-Location $scratch
& $gitExe config user.email ci@test.local
& $gitExe config user.name ci
$currentVersion = (& node.exe -p "require('$($scratch -replace '\\','/')/package.json').version")
# Версия 9.9.9 — «новый релиз»
$pkg = [IO.File]::ReadAllText("$scratch\package.json")
$pkg = $pkg -replace '"version": "[^"]+"', '"version": "9.9.9"'
[IO.File]::WriteAllText("$scratch\package.json", $pkg, (New-Object Text.UTF8Encoding $false))
& $gitExe add package.json
& $gitExe commit -m 'v9.9.9' 2>&1 | Out-Null
& $gitExe tag v9.9.9
& $gitExe push $bare 'HEAD:main' 2>&1 | Out-Null
& $gitExe push $bare 'v9.9.9' 2>&1 | Out-Null
Pop-Location

# Установленная копия становится клоном: пересоздаём .git из scratch и переключаем origin на bare
$installedGit = "$InstallDir\.git"
if (Test-Path $installedGit) { Remove-Item $installedGit -Recurse -Force }
robocopy "$scratch\.git" $installedGit /E /NFL /NDL /NJH /NJS | Out-Null
& $gitExe -c "safe.directory=$($InstallDir -replace '\\','/')" -C $InstallDir remote set-url origin $bare
& $gitExe -c "safe.directory=$($InstallDir -replace '\\','/')" -C $InstallDir reset --hard v9.9.9 2>&1 | Out-Null

$stateDir = "$InstallDir\data\update"
New-Item -ItemType Directory $stateDir -Force | Out-Null
Copy-Item "$SrcDir\server\src\scripts\update-panel.ps1" "$stateDir\update-panel.ps1"
Write-Host '--- update-panel.ps1 v9.9.9 (успех ожидается — версия уже 9.9.9, проверяем механику со сломанной 9.9.10)'

# Сначала сломанный релиз v9.9.10: синтаксическая ошибка в server/src/index.ts
Push-Location $scratch
$idx = "$scratch\server\src\index.ts"
$broken = "this is not valid typescript syntax at all (((`n" + [IO.File]::ReadAllText($idx)
[IO.File]::WriteAllText($idx, $broken, (New-Object Text.UTF8Encoding $false))
$pkg = [IO.File]::ReadAllText("$scratch\package.json") -replace '"version": "9.9.9"', '"version": "9.9.10"'
[IO.File]::WriteAllText("$scratch\package.json", $pkg, (New-Object Text.UTF8Encoding $false))
& $gitExe add -A
& $gitExe commit -m 'v9.9.10 broken' 2>&1 | Out-Null
& $gitExe tag v9.9.10
& $gitExe push $bare 'HEAD:main' 2>&1 | Out-Null
& $gitExe push $bare 'v9.9.10' 2>&1 | Out-Null
Pop-Location

$runner = "$stateDir\update-panel.ps1"
$updateStarted = Get-Date
$updOut = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $runner $InstallDir $stateDir 'v9.9.10' 'v9.9.9' 2>&1 | Out-String
Write-StageTime 'update-panel.ps1 v9.9.10' $updateStarted
Write-Host $updOut
$status = $null
if (Test-Path "$stateDir\status.json") { $status = [IO.File]::ReadAllText("$stateDir\status.json") | ConvertFrom-Json }
Assert-True ($null -ne $status) 'status.json создан'
if ($status) {
  Assert-True ($status.state -eq 'rolled_back') "состояние rolled_back после сломанного релиза (есть: $($status.state))"
  Assert-True ($status.from -eq 'v9.9.9') 'from=v9.9.9 в статусе'
}
$installedVersion = (& node.exe -p "require('$($InstallDir -replace '\\','/')/package.json').version")
Assert-True ($installedVersion -eq '9.9.9') "версия после отката 9.9.9 (есть: $installedVersion)"
$health2 = $null
try { $health2 = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:3001/api/health' -TimeoutSec 5 } catch {}
Assert-True ($null -ne $health2 -and $health2.StatusCode -eq 200) 'панель работает после отката'
if (-not $health2) { Print-ServiceLogs }
$logText = [IO.File]::ReadAllText("$stateDir\update.log", [Text.Encoding]::UTF8)
Assert-True ($logText -match 'Откат') 'update.log читается как UTF-8 и содержит кириллицу («Откат»)'
Assert-True ($logText -match 'production-зависимости восстановлены из снимка без обращения в сеть') 'откат использовал сохранённую прежнюю сборку без npm/сети'
Assert-True (-not (Test-Path "$InstallDir\data\update-runtime")) 'снимок прежней сборки удалён после успешного отката'
if ($status.state -ne 'rolled_back') { Write-Host ((Get-Content "$stateDir\update.log" -Encoding UTF8 -Tail 40) -join "`n") }

# Успешное обновление на чинящий v9.9.11
Push-Location $scratch
& $gitExe revert --no-edit HEAD 2>&1 | Out-Null
$pkg = [IO.File]::ReadAllText("$scratch\package.json") -replace '"version": "9.9.9"', '"version": "9.9.11"'
[IO.File]::WriteAllText("$scratch\package.json", $pkg, (New-Object Text.UTF8Encoding $false))
& $gitExe add -A
& $gitExe commit -m 'v9.9.11 fix' 2>&1 | Out-Null
& $gitExe tag v9.9.11
& $gitExe push $bare 'HEAD:main' 2>&1 | Out-Null
& $gitExe push $bare 'v9.9.11' 2>&1 | Out-Null
Pop-Location
$updateStarted2 = Get-Date
$updOut2 = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $runner $InstallDir $stateDir 'v9.9.11' 'v9.9.9' 2>&1 | Out-String
Write-StageTime 'update-panel.ps1 v9.9.11' $updateStarted2
Write-Host $updOut2
$status2 = $null
if (Test-Path "$stateDir\status.json") { $status2 = [IO.File]::ReadAllText("$stateDir\status.json") | ConvertFrom-Json }
Assert-True ($status2.state -eq 'success') "состояние success после исправленного релиза (есть: $($status2.state))"
if ($status2.state -ne 'success') { Write-Host ((Get-Content "$stateDir\update.log" -Encoding UTF8 -Tail 40) -join "`n") }
$installedVersion2 = (& node.exe -p "require('$($InstallDir -replace '\\','/')/package.json').version")
Assert-True ($installedVersion2 -eq '9.9.11') "версия после успешного обновления 9.9.11 (есть: $installedVersion2)"

# Проверяем реальную версию, в которой updater всё ещё ждёт Get-Service dementia.
Section 'Обновление WinSW через скрипт v0.3.38'
& "$InstallDir\service\velafall.exe" stop | Out-Null
& "$InstallDir\service\velafall.exe" uninstall | Out-Null
$InstallDir = "$env:SystemDrive\Legacy Panel CI"
$env:DEMENTIA_INSTALL_DIR = $InstallDir
Remove-Item Env:VELAFALL_INSTALL_DIR
$env:PANEL_CERT_MODE = 'none'
$env:PANEL_USER = 'legacy.admin'
$env:PANEL_PASSWORD = 'WindowsTestPass-123'
$Work = "$env:TEMP\legacy-source"
& $gitExe clone -q -b v0.3.38 $SrcDir $Work
if ($LASTEXITCODE -ne 0) { throw 'Нет тега v0.3.38' }
Push-Location $Work
$null = Run-Install 'v0.3.38'
Pop-Location
Remove-Item Env:PANEL_USER
Remove-Item Env:PANEL_PASSWORD
[IO.File]::AppendAllText("$InstallDir\server\.env", "DEMENTIA_UPDATE_CHECK=0`n", (New-Object Text.UTF8Encoding $false))
robocopy "$Work\.git" "$InstallDir\.git" /E /NFL /NDL /NJH /NJS | Out-Null
& $gitExe -c "safe.directory=$($InstallDir -replace '\\','/')" -C $InstallDir remote set-url origin $bare
$stateDir = "$InstallDir\data\update"
New-Item -ItemType Directory $stateDir -Force | Out-Null
Copy-Item "$Work\server\src\scripts\update-panel.ps1" "$stateDir\update-panel.ps1"
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$stateDir\update-panel.ps1" $InstallDir $stateDir 'v9.9.9' 'v0.3.38'
if ($LASTEXITCODE -ne 0) {
  Get-Content "$stateDir\update.log" -Encoding UTF8 -Tail 40
  throw 'Не удалось обновить v0.3.38'
}
for ($i = 0; $i -lt 90; $i++) {
  if (-not (Get-Service dementia -ErrorAction SilentlyContinue) -and (Get-Service velafall).Status -eq 'Running') { break }
  Start-Sleep 1
}
Assert-True ($i -lt 90) 'После подтверждения v0.3.38 осталась одна служба velafall'
Assert-True (Test-Path "$InstallDir\data\velafall.db") 'БД v0.3.38 переименована'
Assert-True ([IO.File]::ReadAllText("$InstallDir\server\.env") -match 'VELAFALL_UPDATE_CHECK=0') 'Переменные переименованы'
Assert-True ($null -ne (Invoke-PanelLogin 'http://127.0.0.1:3001' 'legacy.admin' 'WindowsTestPass-123')) 'Сохранён вход после переименования'

# ============ Итог ============
Remove-Item Env:VELAFALL_FORCE_BOOTSTRAP -ErrorAction SilentlyContinue
Remove-Item Env:PANEL_NONINTERACTIVE -ErrorAction SilentlyContinue
Remove-Item Env:PANEL_PORT -ErrorAction SilentlyContinue
Remove-Item Env:PANEL_CERT_MODE -ErrorAction SilentlyContinue
Remove-Item Env:PANEL_CERT_IP -ErrorAction SilentlyContinue

if ($script:StageName) { Write-StageTime $script:StageName $script:StageStartedAt }
$totalElapsed = (Get-Date) - $script:StartedAt
Write-Host ("⏱ Общее время: {0}" -f (Format-Duration $totalElapsed))

if ($script:Failed) {
  Write-Host "`nТЕСТЫ ПРОВАЛЕНЫ" -ForegroundColor Red
  Print-ServiceLogs
  exit 1
}
Write-Host "`nВсе проверки Windows-установки пройдены" -ForegroundColor Green
exit 0
