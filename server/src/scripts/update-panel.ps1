# Обновление панели из интерфейса на Windows (docs/releases.md, docs/windows.md). Запускается панелью через запланированную
# задачу VelafallPanelUpdate отдельно от службы: install.ps1 останавливает velafall, и процесс обновления не должен
# остановиться вместе с ней.
#
#   update-panel.ps1 КАТАЛОГ_ПАНЕЛИ КАТАЛОГ_СОСТОЯНИЯ ВЕРСИЯ ТЕКУЩАЯ_ВЕРСИЯ
#
# Контракт совпадает с update-panel.sh: тег релиза, install.ps1 из него, проверенная резервная копия БД,
# прежние dist/node_modules для offline-отката, состояние — КАТАЛОГ_СОСТОЯНИЯ\status.json, журнал — update.log там же
# (UTF-8 без BOM в обоих файлах).
$ErrorActionPreference = 'Continue'
try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch {}
$env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + $env:Path

$InstallDir = $args[0]
$StateDir = $args[1]
$Target = $args[2]

# Каталог данных панели: VELAFALL_DATA_DIR (или прежнее DEMENSION_DATA_DIR) из server\.env, как читает server/src/config.ts.
# Относительный путь считается от каталога панели; по умолчанию data рядом с server.
function Get-PanelDataDir {
  $dir = Join-Path $InstallDir 'data'
  $envFile = Join-Path $InstallDir 'server\.env'
  if (Test-Path -LiteralPath $envFile) {
    $best = 0
    foreach ($line in (Get-Content -LiteralPath $envFile -Encoding UTF8)) {
      if ($line -match '^\s*(export\s+)?(VELAFALL|DEMENTIA|DEMENSION)_DATA_DIR\s*=\s*(.*?)\s*$') {
        $rank = @{ VELAFALL=3; DEMENTIA=2; DEMENSION=1 }[$Matches[2]]
        if ($rank -lt $best) { continue }
        $best = $rank
        $dir = Join-Path $InstallDir 'data'
        $value = $Matches[3].Trim().Trim('"').Trim("'")
        if ($value) {
          if ($value -match '^([A-Za-z]:[\\/]|\\\\|/)') { $dir = $value } else { $dir = Join-Path $InstallDir $value }
        }
      }
    }
  }
  return $dir
}
$DataDir = Get-PanelDataDir
$From = $args[3]

$StatusFile = Join-Path $StateDir 'status.json'
$LogFile = Join-Path $StateDir 'update.log'
$StartedAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
$VersionRe = '^v\d{1,4}\.\d{1,4}\.\d{1,6}$'
$RuntimeBackupDir = Join-Path $DataDir 'update-runtime'

if ($Target -notmatch $VersionRe) { [Console]::Error.WriteLine("Некорректная версия: $Target"); exit 2 }
if ($From -notmatch $VersionRe) { $From = 'unknown' }

New-Item -ItemType Directory -Path $StateDir -Force | Out-Null
$Utf8NoBom = New-Object Text.UTF8Encoding $false

# PS 5.1 пишет UTF-16 через Out-File/>> — журнал и статус только через [IO.File] UTF-8 без BOM
function Write-Log($line) {
  [IO.File]::AppendAllText($LogFile, "$line`r`n", $Utf8NoBom)
}

function Write-Status($state, $message) { # сообщения только из этого файла, без кавычек и переводов строк
  $finished = 'null'
  if ($state -ne 'running') { $finished = '"' + (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') + '"' }
  $msg = ($message -replace '\\', '\\' -replace '"', '\"')
  $json = '{"state":"' + $state + '","from":"' + $From + '","to":"' + $Target + '","started_at":"' + $StartedAt + '","finished_at":' + $finished + ',"message":"' + $msg + '"}'
  $tmp = "$StatusFile.tmp"
  [IO.File]::WriteAllText($tmp, $json + "`n", $Utf8NoBom)
  Move-Item -Force $tmp $StatusFile
}

[IO.File]::WriteAllText($LogFile, '', $Utf8NoBom)
Write-Status 'running' "Обновление до $Target"
Write-Log "=== Обновление панели $From → $Target ($StartedAt)"

$GitExe = (Get-Command git.exe -ErrorAction SilentlyContinue).Source
if (-not $GitExe) { $GitExe = 'git.exe' }
function Invoke-Git {
  param([string[]]$Arguments)
  $safeDir = ($InstallDir -replace '\\', '/')
  & $GitExe '-c' "safe.directory=$safeDir" '-C' $InstallDir @Arguments 2>&1 | ForEach-Object { Write-Log ([string]$_) }
  return $LASTEXITCODE
}

function Get-PanelPort { # порт из server\.env (по умолчанию 3001)
  $envFile = Join-Path $InstallDir 'server\.env'
  if (Test-Path $envFile) {
    foreach ($line in (Get-Content $envFile -ErrorAction SilentlyContinue)) {
      if ($line -match '^\s*(export\s+)?PORT\s*=\s*(\d{1,5})') { return $Matches[2] }
    }
  }
  return '3001'
}

function Test-PanelUp { # ждёт ответа /api/health до 60 секунд
  $port = Get-PanelPort
  for ($i = 0; $i -lt 60; $i++) {
    $service = Get-Service velafall -ErrorAction SilentlyContinue
    if (-not $service -or $service.Status -ne 'Running' -or -not $service.CanStop) {
      Start-Sleep 1
      continue
    }
    try {
      Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/api/health" -TimeoutSec 2 | Out-Null
      return $true
    } catch { Start-Sleep 1 }
  }
  return $false
}

function Ensure-Running { # панель не должна остаться остановленной
  if ((Get-Service velafall -ErrorAction SilentlyContinue).Status -ne 'Running') {
    try { Start-Service velafall -ErrorAction Stop } catch {}
  }
}

# Снимок прежней работающей сборки, который install.ps1 делает до npm ci/сборки. Благодаря ему откат не зависит
# от сети: npm ci в момент отката мог бы повторить ту же ошибку, из-за которой обновление уже не установилось.
function Test-RuntimeBackupComplete {
  if (-not (Test-Path (Join-Path $RuntimeBackupDir 'complete') -PathType Leaf)) { return $false }
  if (-not (Test-Path (Join-Path $RuntimeBackupDir 'server-dist\index.js') -PathType Leaf)) { return $false }
  if (-not (Test-Path (Join-Path $RuntimeBackupDir 'client-dist\index.html') -PathType Leaf)) { return $false }
  $modulesDir = Join-Path $RuntimeBackupDir 'server-node_modules'
  if (-not (Test-Path $modulesDir -PathType Container)) { return $false }
  return (@(Get-ChildItem -LiteralPath $modulesDir -Force -ErrorAction SilentlyContinue | Select-Object -First 1).Count -gt 0)
}

function Copy-DirectoryTree($source, $destination) { # robocopy содержимого каталога; коды 0-7 — успех/мелкие расхождения копирования
  if (-not (Test-Path -LiteralPath $source -PathType Container)) { throw "Нет каталога $source" }
  $rc = Start-Process robocopy.exe -ArgumentList "`"$source`"", "`"$destination`"", '/E', '/XJ', '/NFL', '/NDL', '/NJH', '/NJS' -Wait -PassThru
  if ($rc.ExitCode -ge 8) { throw "Копирование $source не удалось (robocopy, код $($rc.ExitCode))" }
}

function Copy-TreeVerified($source, $destination) { # сначала полная копия рядом, затем замена; прежнее дерево — в карантине до успеха
  $tmp = "$destination.restore-new"
  $old = "$destination.restore-old"
  Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $old -Recurse -Force -ErrorAction SilentlyContinue
  try {
    Copy-DirectoryTree $source $tmp
    if (Test-Path -LiteralPath $destination) { Move-Item -LiteralPath $destination -Destination $old -ErrorAction Stop }
    Move-Item -LiteralPath $tmp -Destination $destination -ErrorAction Stop
    Remove-Item -LiteralPath $old -Recurse -Force -ErrorAction SilentlyContinue
    return $true
  } catch {
    if ((-not (Test-Path -LiteralPath $destination)) -and (Test-Path -LiteralPath $old)) {
      try { Move-Item -LiteralPath $old -Destination $destination -ErrorAction Stop } catch {}
    }
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    return $false
  }
}

function Restore-RuntimeBackup {
  if (-not (Test-RuntimeBackupComplete)) { return $false }
  if (-not (Copy-TreeVerified (Join-Path $RuntimeBackupDir 'server-dist') (Join-Path $InstallDir 'server\dist'))) { return $false }
  if (-not (Copy-TreeVerified (Join-Path $RuntimeBackupDir 'client-dist') (Join-Path $InstallDir 'client\dist'))) { return $false }
  if (-not (Copy-TreeVerified (Join-Path $RuntimeBackupDir 'server-node_modules') (Join-Path $InstallDir 'server\node_modules'))) { return $false }
  return $true
}

function Set-RestrictedAcl {
  param([Parameter(Mandatory = $true)][System.IO.FileSystemInfo]$Item)
  $acl = $Item.GetAccessControl()
  # Отключаем наследование без копирования унаследованных ACE и удаляем все явные правила,
  # включая оставшиеся от прежних установок/пользователей. Затем остаются только два разрешённых SID.
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($existing in @($acl.Access)) { [void]$acl.RemoveAccessRuleAll($existing) }
  $inheritance = [System.Security.AccessControl.InheritanceFlags]::None
  if ($Item.PSIsContainer) {
    $inheritance = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
  }
  $propagation = [System.Security.AccessControl.PropagationFlags]::None
  foreach ($sidText in @('S-1-5-18', 'S-1-5-32-544')) {
    $sid = New-Object System.Security.Principal.SecurityIdentifier($sidText)
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
      $sid,
      [System.Security.AccessControl.FileSystemRights]::FullControl,
      $inheritance,
      $propagation,
      [System.Security.AccessControl.AccessControlType]::Allow
    )
    [void]$acl.AddAccessRule($rule)
  }
  $Item.SetAccessControl($acl)
}

function Write-DbMessage($message) { Write-Log $message }

# BEGIN DB SNAPSHOT — одинаковый код в install.ps1 и update-panel.ps1 (оба распространяются отдельными файлами).
function Test-DbFile($path) {
  if (-not (Test-Path -LiteralPath $path -ErrorAction Stop)) { return $false }
  $item = Get-Item -LiteralPath $path -Force -ErrorAction Stop
  if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw "Вместо обычного файла БД обнаружен каталог или ссылка: $path"
  }
  return $true
}

function Get-DbFileHash($path) {
  return (Get-FileHash -LiteralPath $path -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()
}

# Канонический v1 читается и уже установленным updater. При проверке строим его заново
# по самим файлам, пути из манифеста не используются как аргументы команд.
function Get-DbBackupManifest($dir, $name, $stamp) {
  $lines = @('dementia-db-backup-v1')
  foreach ($suffix in @('', '-wal', '-shm')) {
    $file = "$name$suffix.$stamp"
    $path = Join-Path $dir $file
    if (-not (Test-DbFile $path)) {
      if ($suffix) { continue }
      throw "Нет основного файла $file"
    }
    $size = (Get-Item -LiteralPath $path -Force -ErrorAction Stop).Length
    if (-not $suffix -and $size -le 0) { throw "Пустой основной файл $file" }
    $lines += "$file $size $(Get-DbFileHash $path)"
  }
  return ($lines -join "`n") + "`n"
}

# В общем маркере закреплены наличие каждой БД и SHA-256 её манифеста, включая WAL/SHM.
function Get-DbSetManifest($dir, $stamp, $snapshotId) {
  $lines = @("velafall-db-set-v1 $snapshotId")
  foreach ($name in @('velafall.db', 'dementia.db', 'demension.db', 'sirena.db')) {
    $manifest = Join-Path $dir "$name.$stamp.complete"
    if (Test-DbFile $manifest) {
      $hash = Get-DbFileHash $manifest
    } else {
      foreach ($suffix in @('', '-wal', '-shm')) {
        if (Test-DbFile (Join-Path $dir "$name$suffix.$stamp")) { throw "Нет манифеста для $name" }
      }
      $hash = 'absent'
    }
    $lines += "$name $hash"
  }
  return ($lines -join "`n") + "`n"
}

function Restore-DbBackups($stamp, $snapshotId) {
  $ErrorActionPreference = 'Stop'
  if ($stamp -cnotmatch '^[0-9]{8}-[0-9]{6}$' -or $snapshotId -cnotmatch '^[0-9a-f]{32}$') { return $false }
  $dir = Join-Path $DataDir 'backups'
  $marker = Join-Path $dir "databases.$stamp.complete"
  $pending = Join-Path $DataDir '.db-restore-pending'
  $stage = Join-Path $pending 'new'
  $live = Join-Path $pending 'live'
  $quarantine = Join-Path $DataDir "db-quarantine-$stamp-$snapshotId"
  $phase = 'preparing'
  $created = $false
  $keep = $false
  $files = @()
  try {
    if ((Get-Item -LiteralPath $dir -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { return $false }
    if (-not (Test-DbFile $marker) -or [IO.File]::ReadAllText($marker) -cne (Get-DbSetManifest $dir $stamp $snapshotId)) { return $false }
    if (Test-Path -LiteralPath $quarantine) { return $false }
    # Без -Force: каталог прерванного восстановления может хранить единственные оригиналы.
    $folder = New-Item -ItemType Directory -Path $pending
    $created = $true
    Set-RestrictedAcl -Item $folder
    [void][IO.Directory]::CreateDirectory($stage)
    [void][IO.Directory]::CreateDirectory($live)
    foreach ($name in @('velafall.db', 'dementia.db', 'demension.db', 'sirena.db')) {
      $manifest = "$name.$stamp.complete"
      if (-not (Test-DbFile (Join-Path $dir $manifest))) { continue }
      foreach ($suffix in @('', '-wal', '-shm')) {
        $file = "$name$suffix"
        $source = Join-Path $dir "$file.$stamp"
        if (-not (Test-DbFile $source)) { continue }
        [IO.File]::Copy($source, (Join-Path $stage "$file.$stamp"))
        $files += $file
      }
      # Размеры и SHA-256 проверяются на подготовленных копиях до перемещения хоть одного оригинала.
      $body = Get-DbBackupManifest $stage $name $stamp
      if ($body -cne [IO.File]::ReadAllText((Join-Path $dir $manifest))) { throw "Не совпадает манифест $manifest" }
      [IO.File]::WriteAllText((Join-Path $stage $manifest), $body, (New-Object Text.UTF8Encoding $false))
    }
    if ([IO.File]::ReadAllText($marker) -cne (Get-DbSetManifest $stage $stamp $snapshotId)) { throw 'Неполный набор БД' }

    $phase = 'moving'
    foreach ($name in @('velafall.db', 'dementia.db', 'demension.db', 'sirena.db')) {
      foreach ($suffix in @('', '-wal', '-shm')) {
        $file = "$name$suffix"
        $source = Join-Path $DataDir $file
        if (-not (Test-DbFile $source)) { continue }
        [IO.File]::Move($source, (Join-Path $live $file))
        if ($name -eq 'sirena.db' -and $files -notcontains 'sirena.db') { $keep = $true }
      }
    }

    $phase = 'installing'
    foreach ($file in $files) {
      $target = Join-Path $DataDir $file
      [IO.File]::Move((Join-Path $stage "$file.$stamp"), $target)
      if ((Get-DbFileHash $target) -cne (Get-DbFileHash (Join-Path $dir "$file.$stamp"))) {
        throw "Проверка установленной копии $file не прошла"
      }
    }
    # Переименование в том же каталоге фиксирует замену. При первой миграции сохраняем
    # всю отложенную версию вместе с Sirena на случай ручного извлечения новых событий.
    [IO.Directory]::Move($pending, $quarantine)
    if ($keep) {
      Remove-Item -LiteralPath (Join-Path $quarantine 'new') -Recurse -Force -ErrorAction SilentlyContinue
      Write-DbMessage "Базы неудачного обновления, включая новую sirena.db, отложены в $quarantine\live"
    } else {
      Remove-Item -LiteralPath $quarantine -Recurse -Force -ErrorAction SilentlyContinue
    }
    return $true
  } catch {
    Write-DbMessage $_.Exception.GetBaseException().Message
    return $false
  } finally {
    if ($created -and [IO.Directory]::Exists($pending)) {
      $ok = $true
      if ($phase -eq 'installing') {
        foreach ($file in $files) {
          try { [IO.File]::Delete((Join-Path $DataDir $file)) } catch { $ok = $false }
        }
      }
      if ($phase -ne 'preparing') {
        foreach ($source in [IO.Directory]::GetFiles($live)) {
          try { [IO.File]::Move($source, (Join-Path $DataDir ([IO.Path]::GetFileName($source)))) } catch { $ok = $false }
        }
      }
      if ($ok) {
        # Для live только удаление пустого каталога, чтобы не потерять оставшиеся оригиналы.
        Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
        try {
          if ([IO.Directory]::Exists($live)) { [IO.Directory]::Delete($live) }
          [IO.Directory]::Delete($pending)
        } catch { $ok = $false }
      }
      if (-not $ok) { Write-DbMessage "Нужна ручная проверка БД. Исходные файлы сохранены в $DataDir и $live." }
    }
  }
}
# END DB SNAPSHOT

# Время начала не гарантирует принадлежность снимка запуску. Ищем одноразовый id.
function Find-DbSnapshot($snapshotId) {
  $dir = Join-Path $DataDir 'backups'
  $found = ''
  foreach ($item in (Get-ChildItem -LiteralPath $dir -File -Filter 'databases.*.complete' -ErrorAction SilentlyContinue)) {
    if ($item.Name -cnotmatch '^databases\.([0-9]{8}-[0-9]{6})\.complete$') { continue }
    $stamp = $Matches[1]
    try {
      if (-not (Test-DbFile $item.FullName)) { continue }
      $header = Get-Content -LiteralPath $item.FullName -TotalCount 1 -Encoding UTF8 -ErrorAction Stop
      if ($header -cne "velafall-db-set-v1 $snapshotId") { continue }
      if ($found) { return '' }
      $found = $stamp
    } catch { continue }
  }
  return $found
}

$oldRev = ''
$oldRevOut = & $GitExe '-c' "safe.directory=$($InstallDir -replace '\\','/')" '-C' $InstallDir rev-parse HEAD 2>$null
if ($LASTEXITCODE -eq 0) { $oldRev = ($oldRevOut | Select-Object -First 1) }
if (-not $oldRev) {
  Write-Status 'failed' 'Каталог панели не является клоном git: обновите панель командой установки из PowerShell'
  exit 1
}

if (Test-Path -LiteralPath (Join-Path $DataDir '.db-restore-pending')) {
  Write-Status 'failed' 'Предыдущий откат БД прерван. Проверьте исходные файлы в каталоге данных и .db-restore-pending\live'
  exit 1
}

Write-Log "--- Получение релиза $Target"
$installPs1 = Join-Path $StateDir 'install.ps1'
if ((Invoke-Git @('fetch', '--no-tags', 'origin', "+refs/tags/${Target}:refs/tags/${Target}")) -ne 0) {
  Ensure-Running
  Write-Status 'failed' "Не удалось скачать релиз $Target с GitHub. Панель работает на прежней версии"
  exit 1
}
# install.ps1 из тега — байт в байт (перенаправление PowerShell портило бы кодировку, поэтому вывод пишет сам git)
$catArgs = '-c', "`"safe.directory=$($InstallDir -replace '\\','/')`"", '-C', "`"$InstallDir`"", 'cat-file', 'blob', "refs/tags/${Target}:install.ps1"
$catProc = Start-Process $GitExe -ArgumentList $catArgs -RedirectStandardOutput $installPs1 -NoNewWindow -Wait -PassThru
if ($catProc.ExitCode -ne 0 -or -not (Test-Path $installPs1)) {
  Ensure-Running
  Write-Status 'failed' "Не удалось извлечь install.ps1 релиза $Target. Панель работает на прежней версии"
  exit 1
}

$dbSnapshotId = [guid]::NewGuid().ToString('N')

Write-Log "--- Установка $Target (install.ps1)"
$env:PANEL_UPDATE_REF = $Target
$env:PANEL_NONINTERACTIVE = '1'
$env:VELAFALL_UPDATE_MANAGED = '1'
$env:VELAFALL_DB_SNAPSHOT_ID = $dbSnapshotId
$previousInstallDir = $env:VELAFALL_INSTALL_DIR
$env:VELAFALL_INSTALL_DIR = $InstallDir
try {
  Push-Location $InstallDir
  $psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  & $psExe -NoProfile -ExecutionPolicy Bypass -File $installPs1 2>&1 | ForEach-Object { Write-Log ([string]$_) }
  $rc = $LASTEXITCODE
} finally {
  Pop-Location -ErrorAction SilentlyContinue
  Remove-Item Env:PANEL_UPDATE_REF -ErrorAction SilentlyContinue
  Remove-Item Env:PANEL_NONINTERACTIVE -ErrorAction SilentlyContinue
  Remove-Item Env:VELAFALL_UPDATE_MANAGED -ErrorAction SilentlyContinue
  Remove-Item Env:VELAFALL_DB_SNAPSHOT_ID -ErrorAction SilentlyContinue
  $env:VELAFALL_INSTALL_DIR = $previousInstallDir
}
Remove-Item $installPs1 -Force -ErrorAction SilentlyContinue

if ($rc -eq 0 -and (Test-PanelUp)) {
  Remove-Item -LiteralPath $RuntimeBackupDir -Recurse -Force -ErrorAction SilentlyContinue
  Write-Log "=== Панель обновлена до $Target"
  Write-Status 'success' "Панель обновлена до $Target"
  exit 0
}
Write-Log "=== install.ps1 завершился с кодом $rc"

$newRevOut = & $GitExe '-c' "safe.directory=$($InstallDir -replace '\\','/')" '-C' $InstallDir rev-parse HEAD 2>$null
$newRev = if ($LASTEXITCODE -eq 0) { ($newRevOut | Select-Object -First 1) } else { '' }
$backupStamp = Find-DbSnapshot $dbSnapshotId
if ($newRev -eq $oldRev -and -not $backupStamp) {
  # Код не менялся: прежняя версия цела, достаточно убедиться, что она запущена
  Ensure-Running
  Write-Status 'failed' 'Обновление не выполнено, код панели не менялся. Подробности в журнале'
  exit 1
}

Write-Log "--- Откат на прежнюю версию ($oldRev)"
Write-Status 'running' "Обновление не удалось, откат на $From"
try {
  $service = Get-Service velafall -ErrorAction SilentlyContinue
  if ($service -and $service.Status -ne 'Stopped') {
    $deadline = [Diagnostics.Stopwatch]::StartNew()
    $stopError = ''
    do {
      $service.Refresh()
      if ($service.Status -eq 'Stopped') { break }
      if ($service.CanStop -and $service.Status -ne 'StopPending') {
        try { $service.Stop() } catch { $stopError = $_.Exception.GetBaseException().Message }
      }
      Start-Sleep -Milliseconds 500
    } while ($deadline.Elapsed.TotalSeconds -lt 45)
    if ($service.Status -ne 'Stopped') { throw "Служба velafall не остановилась (состояние: $($service.Status)). $stopError" }
  }
} catch {
  Write-Log ([string]$_)
  Write-Status 'failed' 'Не удалось остановить службу для отката'
  exit 1
}
# reset --hard без проверки нельзя: при сбое восстановилась бы старая БД поверх НОВОГО кода
if ((Invoke-Git @('reset', '--hard', $oldRev)) -ne 0) {
  Ensure-Running
  Write-Status 'failed' 'Откат кода не удался (git reset). Обновите панель командой установки из PowerShell'
  exit 1
}

# Откат всех БД одной попытки, включая их прежние имена и состояние до появления Sirena.
if ($backupStamp -and (Restore-DbBackups $backupStamp $dbSnapshotId)) {
  Write-Log "БД восстановлена из проверенной резервной копии databases.$backupStamp.complete"
} else {
  Write-Log "Полная проверенная резервная копия БД этого обновления недоступна. Проверьте $DataDir\backups и $DataDir\.db-restore-pending."
  Write-Status 'failed' 'Откат БД не выполнен. Служба оставлена остановленной до ручной проверки данных'
  exit 1
}

$rollbackBuildOk = $false
if (Restore-RuntimeBackup) {
  Write-Log 'Прежние dist и production-зависимости восстановлены из снимка без обращения в сеть'
  $rollbackBuildOk = $true
} else {
  Write-Log 'Снимок прежней сборки недоступен — пересобираю прежнюю версию'
  $portableNodeDir = Join-Path $env:ProgramFiles 'Velafall Panel Runtime\nodejs'
  if (Test-Path (Join-Path $portableNodeDir 'npm.cmd')) { $env:Path = "$portableNodeDir;$env:Path" }
  $npmCmd = (Get-Command npm.cmd -ErrorAction SilentlyContinue).Source
  if (-not $npmCmd) { $npmCmd = 'npm.cmd' }
  Push-Location $InstallDir
  try {
    & $npmCmd ci --prefix server 2>&1 | ForEach-Object { Write-Log ([string]$_) }
    $ok = ($LASTEXITCODE -eq 0)
    if ($ok) { & $npmCmd ci --prefix client 2>&1 | ForEach-Object { Write-Log ([string]$_) }; $ok = ($LASTEXITCODE -eq 0) }
    if ($ok) { & $npmCmd run build 2>&1 | ForEach-Object { Write-Log ([string]$_) }; $ok = ($LASTEXITCODE -eq 0) }
    if ($ok) { $rollbackBuildOk = $true }
  } finally {
    Pop-Location -ErrorAction SilentlyContinue
  }
}

$rollbackOk = $false
if ($rollbackBuildOk) {
  try { Start-Service velafall -ErrorAction Stop } catch { Write-Log $_.Exception.GetBaseException().Message }
  if (Test-PanelUp) { $rollbackOk = $true }
}

if ($rollbackOk) {
  Remove-Item -LiteralPath $RuntimeBackupDir -Recurse -Force -ErrorAction SilentlyContinue
  Write-Log "=== Откат выполнен: панель работает на $From"
  Write-Status 'rolled_back' "Обновление до $Target не удалось, панель возвращена на $From. Подробности в журнале"
  exit 1
}
Ensure-Running
Write-Log '=== Откат не удался'
Write-Status 'failed' 'Обновление и откат не удались. Обновите панель командой установки из PowerShell'
exit 1
