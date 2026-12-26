# Запуск из update-panel-script.test.ts. Проверяются только функции, служб и изменения ACL нет.
param([Parameter(Mandatory = $true)][string]$Work)
$ErrorActionPreference = 'Stop'
. (Join-Path $Work 'functions.ps1')
Remove-Item Env:VELAFALL_DB_SNAPSHOT_ID, Env:VELAFALL_UPDATE_MANAGED -ErrorAction SilentlyContinue
$script:PanelUp = $false
$script:SavedEnv = $null
$ServiceId = 'stub'
$LegacyService = $null
function Stop-PanelService {}
function Start-Service { $script:Started = $true }
function Test-RuntimeBackupComplete { return $false }
function Write-Ok($message) { Write-Host $message }
function Write-Warn2($message) { Write-Host $message }
function Write-DbMessage($message) { Write-Host $message }
function Set-RestrictedAcl($Item) { if (-not $Item.PSIsContainer) { throw 'Не задан каталог данных' } }
function Assert-True($ok, $message) { if (-not $ok) { throw $message } }

function New-TestData($name) {
  $script:DataDir = Join-Path $Work $name
  $script:Started = $false
  $script:ServiceStopped = $true
  [void][IO.Directory]::CreateDirectory($DataDir)
  foreach ($file in @('velafall.db', 'velafall.db-wal', 'dementia.db', 'demension.db')) {
    [IO.File]::WriteAllText((Join-Path $DataDir $file), "original-$file")
  }
}
function Write-Sirena($value) {
  foreach ($suffix in @('', '-wal', '-shm')) {
    [IO.File]::WriteAllText((Join-Path $DataDir "sirena.db$suffix"), "$value$suffix")
  }
}
function Assert-Sirena($dir, $value) {
  foreach ($suffix in @('', '-wal', '-shm')) {
    $path = Join-Path $dir "sirena.db$suffix"
    Assert-True ([IO.File]::ReadAllText($path) -eq "$value$suffix") "Не совпадает $path"
  }
}

New-TestData 'manual rollback'
Write-Sirena original
Save-DbBackups
$stamp = Find-DbSnapshot $script:DbSnapshotId
Assert-True ($stamp -eq $script:DbBackupStamp) 'Снимок не найден'
Assert-True (-not (Find-DbSnapshot 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')) 'Выбран посторонний запуск'
[IO.File]::WriteAllText((Join-Path $DataDir 'velafall.db'), 'new')
[IO.File]::WriteAllText((Join-Path $DataDir 'velafall.db-shm'), 'new-shm')
[IO.File]::Delete((Join-Path $DataDir 'demension.db'))
Write-Sirena new
Restore-StoppedService
Assert-True $script:Started 'После ручного отката не запущена служба'
foreach ($file in @('velafall.db', 'velafall.db-wal', 'dementia.db', 'demension.db')) {
  Assert-True ([IO.File]::ReadAllText((Join-Path $DataDir $file)) -eq "original-$file") "Не восстановлен $file"
}
Assert-True (-not (Test-Path (Join-Path $DataDir 'velafall.db-shm'))) 'Остался новый SHM'
Assert-Sirena $DataDir original

# Не прошла финальная проверка уже поставленной копии второй БД.
[IO.File]::WriteAllText((Join-Path $DataDir 'velafall.db'), 'live')
Write-Sirena live
function Get-FileHash($LiteralPath, $Algorithm, $ErrorAction) {
  if ($LiteralPath -eq (Join-Path $DataDir 'sirena.db-wal')) { throw 'synthetic read error' }
  return Microsoft.PowerShell.Utility\Get-FileHash -LiteralPath $LiteralPath -Algorithm $Algorithm -ErrorAction Stop
}
Assert-True (-not (Restore-DbBackups $stamp $script:DbSnapshotId)) 'Принята непроверенная копия'
Remove-Item Function:\Get-FileHash
Assert-Sirena $DataDir live
Assert-True ([IO.File]::ReadAllText((Join-Path $DataDir 'velafall.db')) -eq 'live') 'Не вернули живую БД'
Assert-True (-not (Test-Path (Join-Path $DataDir '.db-restore-pending'))) 'Возврат исходных файлов не завершён'

$script:ServiceStopped = $true
$script:Started = $false
[IO.File]::AppendAllText((Join-Path $DataDir "backups/sirena.db-wal.$stamp"), 'damaged')
Restore-StoppedService
Assert-True (-not $script:Started) 'Служба запущена при повреждённом снимке'
Assert-Sirena $DataDir live
Assert-True ([IO.File]::ReadAllText((Join-Path $DataDir 'velafall.db')) -eq 'live') 'Заменена БД при повреждённом WAL Sirena'

New-TestData 'interrupted snapshot'
[IO.File]::WriteAllText((Join-Path $DataDir 'sirena.db-wal'), 'orphan')
$failed = $false
try { Save-DbBackups } catch { $failed = $true }
Assert-True $failed 'WAL без базы принят за комплект'
Assert-True (@(Get-ChildItem -LiteralPath (Join-Path $DataDir 'backups') -Force).Count -eq 0) 'Опубликован оборванный снимок'

New-TestData 'previous updater'
$env:VELAFALL_UPDATE_MANAGED = '1'
Save-DbBackups
Write-Sirena created
Restore-StoppedService
Assert-True (-not $script:Started) 'Службой управляет updater'
foreach ($suffix in @('', '-wal', '-shm')) {
  Assert-True (-not (Test-Path (Join-Path $DataDir "sirena.db$suffix"))) "Остался sirena.db$suffix"
}
Assert-Sirena (Join-Path $DataDir "db-quarantine-$script:DbBackupStamp-$script:DbSnapshotId/live") created

New-TestData 'legacy invalid set'
Write-Sirena original
Save-DbBackups
Write-Sirena live
[IO.File]::Delete((Join-Path $DataDir "backups/sirena.db-wal.$script:DbBackupStamp"))
Restore-StoppedService
Assert-Sirena $DataDir live
foreach ($name in @('velafall.db', 'dementia.db', 'demension.db')) {
  $manifest = Join-Path $DataDir "backups/$name.$script:DbBackupStamp.complete"
  Assert-True (-not (Test-Path $manifest)) 'Прежний updater может откатить только одну БД'
  Assert-True (Test-Path "$manifest.held") 'Не сохранён исходный манифест'
}

New-TestData 'new updater'
$env:VELAFALL_DB_SNAPSHOT_ID = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
Save-DbBackups
Write-Sirena managed
Restore-StoppedService
Assert-Sirena $DataDir managed
Assert-True (-not $script:Started) 'Службу не должен запускать установщик'
Assert-True (Restore-DbBackups (Find-DbSnapshot $env:VELAFALL_DB_SNAPSHOT_ID) $env:VELAFALL_DB_SNAPSHOT_ID) 'Ошибка управляемого отката'
Assert-True (-not (Test-Path (Join-Path $DataDir 'sirena.db'))) 'Не убрана новая БД'

$dir = Join-Path $DataDir 'backups'
[void][IO.Directory]::CreateDirectory((Join-Path $dir 'pre-migration-keep'))
foreach ($j in 1..6) {
  foreach ($name in @('velafall.db', 'sirena.db')) {
    foreach ($suffix in @('', '-wal', '-shm')) {
      [IO.File]::WriteAllText((Join-Path $dir "$name$suffix.20000101-00000$j"), 'old')
    }
    [IO.File]::WriteAllText((Join-Path $dir "$name.20000101-00000$j.complete"), 'old')
  }
  [IO.File]::WriteAllText((Join-Path $dir "databases.20000101-00000$j.complete"), 'old')
}
Remove-OldDbSnapshots $dir $script:DbBackupStamp
Assert-True (@(Get-ChildItem -LiteralPath $dir -Filter 'databases.*.complete').Count -eq 5) 'Нарушено число снимков'
Assert-True (@(Get-ChildItem -LiteralPath $dir -Filter '*20000101-000002*').Count -eq 0) 'Оставлены части старого снимка'
Assert-True (@(Get-ChildItem -LiteralPath $dir -Filter '*20000101-000003*').Count -eq 9) 'Нарушена комплектность сохранённого снимка'
Assert-True (Test-Path (Join-Path $dir 'pre-migration-keep')) 'Потеряна копия миграции'
Write-Host 'DB SNAPSHOT OK'
