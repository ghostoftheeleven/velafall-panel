# ==============================================================================
# Velafall Panel - установка на Windows (Windows PowerShell 5.1+)
#
# Интерактивно (PowerShell от администратора):
#   Invoke-WebRequest -UseBasicParsing https://raw.githubusercontent.com/ghostoftheeleven/velafall-panel/main/install.ps1 -OutFile "$env:TEMP\velafall-install.ps1"
#   powershell -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\velafall-install.ps1"
# Локально из клона репозитория:
#   .\install.ps1
# Запуск конвейером `irm ... | iex` НЕ поддерживается: PowerShell 5.1 читает файл без BOM как ANSI
# и ломает русские строки, а переданный в iex текст скрипта искажается — скачивайте файл и запускайте его.
#
# Без вопросов — переменные окружения (как в install.sh): PANEL_PORT, PANEL_USER, PANEL_PASSWORD,
# PANEL_RESET_CREDENTIALS, PANEL_UPDATE_REF, MIGRATE, MIGRATE_FROM, MIGRATE_FILE, MIGRATION_CODE,
# MIGRATE_REPLACE, PANEL_CERT_MODE (cf|http|ip|custom|none|keep), PANEL_DOMAIN, PANEL_EMAIL, CF_API_TOKEN,
# PANEL_CERT_FILE, PANEL_KEY_FILE, PANEL_CERT_IP, VELAFALL_INSTALL_DIR, PANEL_NONINTERACTIVE=1.
#
# Логин и пароль администратора при первой установке генерируются случайно и показываются в конце ОДИН РАЗ.
# Перенос панели — как в install.sh (docs/migration.md).
# Обновление из интерфейса панели запускает этот скрипт с PANEL_UPDATE_REF=vX.Y.Z — поддержку не удалять.
# ==============================================================================
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch {}

function Write-Info($msg) { Write-Host $msg -ForegroundColor Cyan }
function Write-Ok($msg) { Write-Host $msg -ForegroundColor Green }
function Write-Warn2($msg) { Write-Host $msg -ForegroundColor Yellow }
function Write-Err($msg) { Write-Host "[ERROR] $msg" -ForegroundColor Red }

# --- Требования: администратор и x64 ---
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) { Write-Err 'Этот скрипт должен быть запущен от имени администратора (PowerShell «Запуск от имени администратора»).'; exit 1 }
if (-not [Environment]::Is64BitOperatingSystem -or $env:PROCESSOR_ARCHITECTURE -eq 'ARM64') {
  Write-Err 'Поддерживается только 64-разрядная Windows (x64, не ARM).'; exit 1
}

$Interactive = [Environment]::UserInteractive -and -not [Console]::IsInputRedirected -and $env:PANEL_NONINTERACTIVE -ne '1'

function Ask($varName, $prompt, $default = '') { # env-переменная важнее; без терминала — умолчание
  $current = [Environment]::GetEnvironmentVariable($varName, 'Process')
  if ($current) { return $current }
  if ($Interactive) {
    $reply = Read-Host $prompt
    if ($reply) { return $reply }
  }
  return $default
}

function AskSecret($varName, $prompt) {
  $current = [Environment]::GetEnvironmentVariable($varName, 'Process')
  if ($current) { return $current }
  if ($Interactive) {
    $secure = Read-Host $prompt -AsSecureString
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
  }
  return ''
}

# --- Константы ---
# Сохраняем каталог работающей установки, в том числе при запуске из старого планировщика.
foreach ($suffix in @('INSTALL_DIR','UPDATE_MANAGED','FORCE_BOOTSTRAP','SKIP_NODE_UPDATE')) {
  foreach ($prefix in @('DEMENTIA','DEMENSION')) {
    if (-not (Test-Path "Env:VELAFALL_$suffix") -and (Test-Path "Env:${prefix}_$suffix")) {
      Set-Item "Env:VELAFALL_$suffix" (Get-Item "Env:${prefix}_$suffix").Value
    }
  }
}
$InstallDir = if ($env:VELAFALL_INSTALL_DIR) { $env:VELAFALL_INSTALL_DIR } elseif (Test-Path "$env:SystemDrive\dementia-panel\server\.env") { "$env:SystemDrive\dementia-panel" } else { "$env:SystemDrive\velafall-panel" }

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
$RepoUrl = 'https://github.com/ghostoftheeleven/velafall-panel.git'
$LegacyService = Get-Service dementia -ErrorAction SilentlyContinue
if ($LegacyService -and -not (Test-Path -LiteralPath "$InstallDir\service\dementia.xml")) {
  throw "Служба dementia установлена в другом каталоге. Укажите его через VELAFALL_INSTALL_DIR."
}
$ServiceId = if ($LegacyService) { 'dementia' } else { 'velafall' }
$script:SavedEnv = $null
$DeferredRename = $LegacyService -and $env:DEMENTIA_UPDATE_MANAGED -eq '1'
$ServiceDir = Join-Path $InstallDir 'service'
$LogDir = Join-Path $ServiceDir 'logs'
$RuntimeBackupDir = Join-Path $DataDir 'update-runtime'
$MinNode = '22.13.0'
$WinswSha256 = '05b82d46ad331cc16bdc00de5c6332c1ef818df8ceefcd49c726553209b3a0da'

Write-Info '======================================================================'
Write-Info '          VELAFALL PANEL - УСТАНОВОЧНЫЙ СКРИПТ ПАНЕЛИ (Windows)       '
Write-Info '======================================================================'

$script:CredsPending = $false
$script:PanelUp = $false
$script:ServiceStopped = $false
$script:GeneratedPasswordValue = ''
$script:DbBackupStamp = ''
$script:DbSnapshotId = ''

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
  try {
    $service = Get-Service $ServiceId -ErrorAction SilentlyContinue
    if ($service -and $service.Status -ne 'Stopped') { Stop-PanelService }
    if (-not (Copy-TreeVerified (Join-Path $RuntimeBackupDir 'server-dist') (Join-Path $InstallDir 'server\dist'))) { return $false }
    if (-not (Copy-TreeVerified (Join-Path $RuntimeBackupDir 'client-dist') (Join-Path $InstallDir 'client\dist'))) { return $false }
    if (-not (Copy-TreeVerified (Join-Path $RuntimeBackupDir 'server-node_modules') (Join-Path $InstallDir 'server\node_modules'))) { return $false }
    return $true
  } catch {
    return $false
  }
}

function Save-RuntimeBackup {
  if (-not $Update) { return }
  $serverDist = Join-Path $InstallDir 'server\dist'
  $clientDist = Join-Path $InstallDir 'client\dist'
  $serverModules = Join-Path $InstallDir 'server\node_modules'
  # Без любого из этих компонентов прежняя панель не была полностью работоспособной — снимок не считается годным.
  if (-not (Test-Path (Join-Path $serverDist 'index.js') -PathType Leaf)) { return }
  if (-not (Test-Path (Join-Path $clientDist 'index.html') -PathType Leaf)) { return }
  if (-not (Test-Path $serverModules -PathType Container)) { return }
  $staging = "$RuntimeBackupDir.new"
  $previous = "$RuntimeBackupDir.previous"
  Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $previous -Recurse -Force -ErrorAction SilentlyContinue
  New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
  New-Item -ItemType Directory -Path $staging -Force | Out-Null
  Copy-DirectoryTree $serverDist (Join-Path $staging 'server-dist')
  Copy-DirectoryTree $clientDist (Join-Path $staging 'client-dist')
  Copy-DirectoryTree $serverModules (Join-Path $staging 'server-node_modules')
  [IO.File]::WriteAllText((Join-Path $staging 'complete'), '', (New-Object Text.UTF8Encoding $false))
  if (Test-Path -LiteralPath $RuntimeBackupDir) { Move-Item -LiteralPath $RuntimeBackupDir -Destination $previous }
  Move-Item -LiteralPath $staging -Destination $RuntimeBackupDir
  Remove-Item -LiteralPath $previous -Recurse -Force -ErrorAction SilentlyContinue
}

function Write-DbMessage($message) { Write-Warn2 $message }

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

function Remove-OldDbSnapshots($dir, $current) {
  # Пять запусков, а не пять отдельных БД. Текущий сохраняется даже после перевода часов назад.
  $stamps = Get-ChildItem -LiteralPath $dir -File -Force | ForEach-Object {
    if ($_.Name -match '^((velafall|dementia|demension|sirena)\.db|databases)\.([0-9]{8}-[0-9]{6})(\.complete)?$' -and $Matches[3] -ne $current) {
      $Matches[3]
    }
  } | Sort-Object -Unique -Descending | Select-Object -Skip 4
  foreach ($stamp in $stamps) {
    Remove-Item -LiteralPath (Join-Path $dir "databases.$stamp.complete") -Force -ErrorAction SilentlyContinue
    foreach ($name in @('velafall.db', 'dementia.db', 'demension.db', 'sirena.db')) {
      Remove-Item -LiteralPath (Join-Path $dir "$name.$stamp.complete") -Force -ErrorAction SilentlyContinue
      Remove-Item -LiteralPath (Join-Path $dir "$name.$stamp.complete.held") -Force -ErrorAction SilentlyContinue
      foreach ($suffix in @('', '-wal', '-shm')) {
        Remove-Item -LiteralPath (Join-Path $dir "$name$suffix.$stamp") -Force -ErrorAction SilentlyContinue
      }
    }
  }
}

function Save-DbBackups {
  $ErrorActionPreference = 'Stop'
  $dir = Join-Path $DataDir 'backups'
  [void][IO.Directory]::CreateDirectory($dir)
  $folder = Get-Item -LiteralPath $dir -Force
  if ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Ссылка вместо каталога $dir" }
  Set-RestrictedAcl -Item $folder
  $snapshotId = if ($env:VELAFALL_DB_SNAPSHOT_ID) { $env:VELAFALL_DB_SNAPSHOT_ID } else { [guid]::NewGuid().ToString('N') }
  if ($snapshotId -cnotmatch '^[0-9a-f]{32}$') { throw 'Недопустимый идентификатор снимка БД' }
  while ($true) {
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $stage = Join-Path $dir ".snapshot-$stamp"
    if (Test-Path -LiteralPath $stage) { Start-Sleep 1; continue }
    New-Item -ItemType Directory -Path $stage | Out-Null
    if (-not (Get-ChildItem -LiteralPath $dir -Force -Filter "*.$stamp") -and
        -not (Get-ChildItem -LiteralPath $dir -Force -Filter "*.$stamp.complete")) { break }
    [IO.Directory]::Delete($stage)
    Start-Sleep 1
  }
  try {
    $files = @()
    $manifests = @()
    $encoding = New-Object Text.UTF8Encoding $false
    foreach ($name in @('velafall.db', 'dementia.db', 'demension.db', 'sirena.db')) {
      foreach ($suffix in @('', '-wal', '-shm')) {
        $source = Join-Path $DataDir "$name$suffix"
        if (-not (Test-DbFile $source)) { continue }
        if (-not (Test-DbFile (Join-Path $DataDir $name))) { throw "Часть $name$suffix без основной БД" }
        $file = "$name$suffix.$stamp"
        $target = Join-Path $stage $file
        [IO.File]::Copy($source, $target)
        if ((Get-DbFileHash $source) -cne (Get-DbFileHash $target)) { throw "Ошибка копирования $file" }
        $files += $file
      }
      if (Test-DbFile (Join-Path $stage "$name.$stamp")) {
        $manifest = "$name.$stamp.complete"
        [IO.File]::WriteAllText((Join-Path $stage $manifest), (Get-DbBackupManifest $stage $name $stamp), $encoding)
        $manifests += $manifest
      }
    }
    # Маркеры v1 видны старому updater только после подготовки обеих баз. Общий публикуется последним.
    $marker = "databases.$stamp.complete"
    [IO.File]::WriteAllText((Join-Path $stage $marker), (Get-DbSetManifest $stage $stamp $snapshotId), $encoding)
    foreach ($file in ($files + $manifests + $marker)) {
      [IO.File]::Move((Join-Path $stage $file), (Join-Path $dir $file))
    }
    $script:DbBackupStamp = $stamp
    $script:DbSnapshotId = $snapshotId
  } finally {
    Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
  }
  Remove-OldDbSnapshots $dir $stamp
  Write-Ok "✓ Резервная копия БД: $dir\$marker"
}

function Print-PendingCredentials {
  if ($script:CredsPending) {
    Write-Warn2 "`nУстановка прервана. Учётные данные, переданные для настройки администратора:"
    Write-Host "  Логин:  $script:PanelUser"
    if ($script:GeneratedPasswordValue) { Write-Host "  Пароль: $script:GeneratedPasswordValue" }
    Write-Host "  Новый пароль при необходимости: $resetPasswordCommand"
  }
}

function Restore-StoppedService {
  # Панель не должна остаться остановленной при обрыве установки до успешной проверки здоровья.
  # Сначала возвращаются прежние dist/node_modules: один только запуск службы поднимал бы уже разрушенную сборку.
  # Если снимок БД этого запуска уже создан, новая версия могла успеть выполнить миграции схемы даже за один
  # короткий запуск. Поэтому перед возвратом прежней службы БД восстанавливается из проверенного снимка.
  if ($script:ServiceStopped -and -not $script:PanelUp) {
    $script:ServiceStopped = $false
    if ($null -ne $script:SavedEnv) { [IO.File]::WriteAllBytes($envFile, $script:SavedEnv) }
    if ($LegacyService -and $ServiceId -eq 'velafall') {
      if (Get-Service velafall -ErrorAction SilentlyContinue) {
        Stop-Service velafall -ErrorAction Stop
        & sc.exe delete velafall | Out-Null
      }
      $script:ServiceId = 'dementia'
    }
    # Новая служба могла запуститься и держать обе БД даже после неудачного health.
    Stop-PanelService
    $dbRestoreOk = $true
    Write-Warn2 'Установка прервана — восстанавливаю прежнюю сборку панели...'
    if (Test-RuntimeBackupComplete) {
      if (-not (Restore-RuntimeBackup)) { Write-Warn2 'Не удалось полностью восстановить прежнюю сборку из снимка.' }
    }
    # Управляемое обновление откатывает update-panel.ps1 сам. Updater прежнего релиза
    # не передаёт id снимка и не знает о Sirena. Возвращаем ему согласованный набор,
    # не запуская службу, а манифест v1 оставляем для его повторной проверки основной БД.
    if ($script:DbBackupStamp -and ($env:VELAFALL_UPDATE_MANAGED -ne '1' -or -not $env:VELAFALL_DB_SNAPSHOT_ID)) {
      $dbRestoreOk = $false
      if (Restore-DbBackups $script:DbBackupStamp $script:DbSnapshotId) {
        $dbRestoreOk = $true
        Write-Ok '✓ БД восстановлена из проверенного снимка этого обновления.'
      } else {
        Write-Warn2 "Не удалось проверить или восстановить снимок БД этого обновления в $DataDir\backups."
        # Старый updater не проверяет общий маркер. Исключаем частичный откат только основной БД.
        if ($env:VELAFALL_UPDATE_MANAGED -eq '1' -and -not $env:VELAFALL_DB_SNAPSHOT_ID) {
          foreach ($name in @('velafall.db', 'dementia.db', 'demension.db')) {
            $manifest = Join-Path $DataDir "backups\$name.$script:DbBackupStamp.complete"
            if ([IO.File]::Exists($manifest)) {
              try { [IO.File]::Move($manifest, "$manifest.held") } catch { Write-Warn2 "Не удалось отозвать $manifest" }
            }
          }
        }
      }
    }
    if ($env:VELAFALL_UPDATE_MANAGED -ne '1') {
      if ($dbRestoreOk) {
        Write-Warn2 'Поднимаю остановленную службу панели обратно...'
        try { Start-Service $ServiceId -ErrorAction Stop } catch {}
      } else {
        Write-Warn2 'Прежняя служба не запущена автоматически: новая версия могла изменить схему БД, а целый проверенный снимок недоступен.'
        Write-Warn2 "Восстановите файлы вручную из $DataDir\backups и запустите службу: Start-Service $ServiceId"
      }
    }
  }
}

function Stop-PanelService {
  $service = Get-Service $ServiceId -ErrorAction SilentlyContinue
  if (-not $service) { return }
  $deadline = [Diagnostics.Stopwatch]::StartNew()
  $stopError = ''
  do {
    $service.Refresh()
    if ($service.Status -eq 'Stopped') { return }
    if ($service.CanStop -and $service.Status -ne 'StopPending') {
      try { $service.Stop() } catch { $stopError = $_.Exception.GetBaseException().Message }
    }
    Start-Sleep -Milliseconds 500
  } while ($deadline.Elapsed.TotalSeconds -lt 45)
  throw "Служба velafall не остановилась за 45 секунд (состояние: $($service.Status)). $stopError"
}

function Invoke-Native { # Invoke-Native файл аргументы — бросает исключение при ненулевом коде
  param([string]$File, [string[]]$Arguments, [string]$What = $File)
  & $File @Arguments
  if ($LASTEXITCODE -ne 0) { throw "Команда завершилась с кодом ${LASTEXITCODE}: $What" }
}

function Get-RandomChars($length, $alphabet) { # криптостойкая строка: RNGCryptoServiceProvider + rejection sampling
  $rng = New-Object System.Security.Cryptography.RNGCryptoServiceProvider
  try {
    $chars = $alphabet.ToCharArray()
    $limit = [math]::Floor(256 / $chars.Length) * $chars.Length
    $sb = New-Object Text.StringBuilder
    $buf = New-Object byte[] 64
    while ($sb.Length -lt $length) {
      $rng.GetBytes($buf)
      foreach ($b in $buf) {
        if ($b -lt $limit -and $sb.Length -lt $length) { [void]$sb.Append($chars[$b % $chars.Length]) }
      }
    }
    return $sb.ToString()
  } finally { $rng.Dispose() }
}

function Compare-VersionGE($current, $minimum) {
  try { return ([version]$current) -ge ([version]$minimum) } catch { return $false }
}

function Detect-ServerIp {
  foreach ($url in 'https://api.ipify.org', 'https://ifconfig.me', 'https://icanhazip.com') {
    try {
      $candidate = (Invoke-WebRequest -UseBasicParsing -Uri $url -TimeoutSec 5).Content.Trim()
      if ($candidate -match '^([0-9]{1,3}\.){3}[0-9]{1,3}$') { return $candidate }
    } catch {}
  }
  try {
    $local = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop | Where-Object { $_.IPAddress -notlike '127.*' -and $_.PrefixOrigin -ne 'WellKnown' } | Select-Object -First 1).IPAddress
    if ($local) { return $local }
  } catch {}
  return 'IP_СЕРВЕРА'
}

function Open-FirewallPort($port) { # правило брандмауэра: без дублей — старое правило с тем же именем удаляется
  $name = "VelafallPanel-TCP-$port"
  Get-NetFirewallRule -Name $name -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue
  New-NetFirewallRule -Name $name -DisplayName "Velafall Panel TCP $port" -Direction Inbound -Protocol TCP -LocalPort $port -Action Allow -Profile Any -ErrorAction Stop | Out-Null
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

function Lock-InstallAcl { # данные, .env и журналы — только SYSTEM и администраторам (SID, а не локализованные имена)
  if (Test-Path $InstallDir) {
    try {
      Set-RestrictedAcl -Item (Get-Item -LiteralPath $InstallDir -Force)
      # У уже существующих дочерних файлов могли быть свои явные ACE; наследование само их не очищает.
      Get-ChildItem -LiteralPath $InstallDir -Force -Recurse | ForEach-Object { Set-RestrictedAcl -Item $_ }
    } catch {
      throw "Не удалось ограничить доступ к $InstallDir. $($_.Exception.Message)"
    }
  }
}

# --- Перенос панели: вызовы CLI server\dist\cli\migration.js ---
$script:MigOut = @{}
function Invoke-MigrationCli { # печатает вывод; строки @@ключ=значение сохраняются (Get-MigValue ключ)
  param([string[]]$Arguments)
  $script:MigOut = @{}
  Push-Location $InstallDir
  try {
    $ErrorActionPreference = 'Continue'
    $output = & $NodeExe '--env-file=server\.env' 'server\dist\cli\migration.js' @Arguments 2>&1
    $code = $LASTEXITCODE
  } finally { Pop-Location }
  foreach ($line in $output) {
    $text = [string]$line
    if ($text.StartsWith('@@')) {
      $eq = $text.IndexOf('=')
      if ($eq -gt 2) { $script:MigOut[$text.Substring(2, $eq - 2)] = $text.Substring($eq + 1) }
    } elseif ($text) {
      Write-Host $text
    }
  }
  return $code
}
function Get-MigValue($key) { if ($script:MigOut.ContainsKey($key)) { return $script:MigOut[$key] } return '' }

# ============================ [1/7] Инструменты ============================
Write-Info "`n[1/7] Проверка Node.js и Git..."

$runtimeDir = Join-Path $env:ProgramFiles 'Velafall Panel Runtime'
$portableNodeDir = Join-Path $runtimeDir 'nodejs'
$nodeDir = $portableNodeDir
if (-not (Test-Path (Join-Path $portableNodeDir 'node.exe')) -and -not $env:VELAFALL_FORCE_BOOTSTRAP) {
  $nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($nodeCmd) { $nodeDir = Split-Path $nodeCmd.Source -Parent }
}
$NodeExe = Join-Path $nodeDir 'node.exe'
$npmCmd = Join-Path $nodeDir 'npm.cmd'
if (-not (Test-Path $NodeExe) -or -not (Test-Path $npmCmd) -or -not (Compare-VersionGE ((& $NodeExe -v) -replace '^v', '') $MinNode)) {
  Write-Warn2 "Установка Node.js 22 LTS (требуется ≥ $MinNode)..."
  $index = (Invoke-WebRequest -UseBasicParsing -Uri 'https://nodejs.org/dist/index.json' -TimeoutSec 30).Content | ConvertFrom-Json
  $lts = $index | Where-Object { $_.version -like 'v22.*' -and $_.lts } | Select-Object -First 1
  if (-not $lts) { Write-Err 'Не удалось найти выпуск Node.js 22 LTS на nodejs.org.'; exit 1 }
  $ver = $lts.version
  $archiveRoot = "node-$ver-win-x64"
  $archiveName = "$archiveRoot.zip"
  $sums = (Invoke-WebRequest -UseBasicParsing -Uri "https://nodejs.org/dist/$ver/SHASUMS256.txt" -TimeoutSec 30).Content
  $checksum = [regex]::Match($sums, "(?m)^([0-9a-f]{64})[ \t]+$([regex]::Escape($archiveName))\r?$")
  if (-not $checksum.Success) { throw "В SHASUMS256.txt нет строки для $archiveName." }
  $stagingDir = Join-Path $runtimeDir ([guid]::NewGuid().ToString())
  $previousNodeDir = Join-Path $stagingDir 'previous'
  $keepStaging = $false
  New-Item -ItemType Directory -Path $stagingDir -Force | Out-Null
  try {
    $archive = Join-Path $stagingDir $archiveName
    Invoke-WebRequest -UseBasicParsing -Uri "https://nodejs.org/dist/$ver/$archiveName" -OutFile $archive -TimeoutSec 600
    if ((Get-FileHash $archive -Algorithm SHA256).Hash -ne $checksum.Groups[1].Value) {
      throw "SHA-256 архива Node.js не совпал — установка прервана."
    }
    Expand-Archive -LiteralPath $archive -DestinationPath $stagingDir
    $extracted = Join-Path $stagingDir $archiveRoot
    if (-not (Test-Path (Join-Path $extracted 'node.exe')) -or -not (Test-Path (Join-Path $extracted 'npm.cmd'))) {
      throw "В архиве Node.js отсутствует node.exe или npm.cmd."
    }
    if (Test-Path $portableNodeDir) {
      # Сохраняем прежний runtime до успешной замены.
      Move-Item -LiteralPath $portableNodeDir -Destination $previousNodeDir
      try { Move-Item -LiteralPath $extracted -Destination $portableNodeDir } catch {
        $keepStaging = $true
        Move-Item -LiteralPath $previousNodeDir -Destination $portableNodeDir
        $keepStaging = $false
        throw
      }
    } else {
      Move-Item -LiteralPath $extracted -Destination $portableNodeDir
    }
  } finally {
    if (-not $keepStaging) { Remove-Item -LiteralPath $stagingDir -Recurse -Force -ErrorAction SilentlyContinue }
  }
  $nodeDir = $portableNodeDir
  $NodeExe = Join-Path $nodeDir 'node.exe'
  $npmCmd = Join-Path $nodeDir 'npm.cmd'
}
$env:Path = "$nodeDir;$env:Path"
$nodeVer = (& $NodeExe -v) -replace '^v', ''
if (-not (Compare-VersionGE $nodeVer $MinNode)) { Write-Err "Установлен Node.js $nodeVer, требуется ≥ $MinNode."; exit 1 }
Write-Ok "✓ Node.js v$nodeVer и npm готовы к работе."
$resetPasswordCommand = "Set-Location -LiteralPath '$($InstallDir.Replace("'", "''"))'; & '$($NodeExe.Replace("'", "''"))' --env-file=server\.env server\dist\cli\reset-admin.js"

$needGit = $true
$gitCmd = Get-Command git.exe -ErrorAction SilentlyContinue
if ($gitCmd -and -not $env:VELAFALL_FORCE_BOOTSTRAP) { $needGit = $false }
$MinGitDir = Join-Path $env:ProgramFiles 'MinGit'
if ($needGit) {
  Write-Warn2 'Установка Git (MinGit, портативная сборка git-for-windows)...'
  $release = (Invoke-WebRequest -UseBasicParsing -Uri 'https://api.github.com/repos/git-for-windows/git/releases/latest' -TimeoutSec 30).Content | ConvertFrom-Json
  $asset = $release.assets | Where-Object { $_.name -match '^MinGit-[\d.]+-64-bit\.zip$' } | Select-Object -First 1
  if (-not $asset) { Write-Err 'В последнем релизе git-for-windows не найден архив MinGit-*-64-bit.zip.'; exit 1 }
  if (-not $asset.digest -or $asset.digest -notmatch '^sha256:([0-9a-f]{64})$') {
    Write-Err 'GitHub не вернул контрольную сумму (digest) архива MinGit — непроверенный файл не устанавливается.'; exit 1
  }
  $expectedGit = $Matches[1]
  $zip = Join-Path $env:TEMP $asset.name
  Invoke-WebRequest -UseBasicParsing -Uri $asset.browser_download_url -OutFile $zip -TimeoutSec 600
  $actualGit = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
  if ($actualGit -ne $expectedGit) { Write-Err "SHA-256 архива MinGit не совпал ($actualGit ≠ $expectedGit) — установка прервана."; exit 1 }
  Expand-Archive $zip -DestinationPath $MinGitDir -Force
  Remove-Item $zip -Force -ErrorAction SilentlyContinue
  $gitBin = Join-Path $MinGitDir 'cmd'
  $machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  if (($machinePath -split ';') -notcontains $gitBin) {
    [Environment]::SetEnvironmentVariable('Path', "$machinePath;$gitBin", 'Machine')
  }
  $env:Path = "$gitBin;$env:Path"
}
$gitCmd = Get-Command git.exe -ErrorAction SilentlyContinue
if (-not $gitCmd) { Write-Err 'git.exe не найден после установки.'; exit 1 }
$GitExe = $gitCmd.Source
Write-Ok "✓ Git готов к работе."

function Invoke-Git { # git с safe.directory (каталог мог копироваться из клона обычного пользователя)
  param([string[]]$Arguments)
  $safeDir = ($InstallDir -replace '\\', '/')
  & $GitExe '-c' "safe.directory=$safeDir" '-C' $InstallDir @Arguments | Out-Host
  return $LASTEXITCODE
}

# ====================== [2/7] Параметры доступа ======================
$Update = Test-Path (Join-Path $InstallDir 'server\package.json')
Write-Info "`n[2/7] Настройка параметров доступа к панели:"

$MigrateMode = $false
$MigrateDefaultPort = ''
$MigrateFrom = if ($env:MIGRATE_FROM) { $env:MIGRATE_FROM } else { '' }
$MigrateFile = if ($env:MIGRATE_FILE) { $env:MIGRATE_FILE } else { '' }
if ($MigrateFrom -or $MigrateFile -or $env:MIGRATE -eq '1') {
  $MigrateMode = $true
} elseif (-not $Update -and $Interactive) {
  Write-Host 'Что нужно сделать?'
  Write-Host '  1) Новая установка панели'
  Write-Host '  2) Перенос панели с другого сервера (администратор, ноды, клиенты, подписки — всё переедет без изменений)'
  $mode = Ask 'INSTALL_MODE' 'Выбор [1]: ' '1'
  if ($mode -eq '2') { $MigrateMode = $true }
}

$MigrationCode = ''
if ($MigrateMode) {
  Write-Info 'Перенос панели.'
  Write-Host 'На прежней панели откройте «Безопасность → Перенос панели» и нажмите «Подготовить перенос»: она покажет код переноса.'
  Write-Host 'Данные передаются в зашифрованном виде; прежняя панель после переноса отключается.'
  if (-not $MigrateFile) {
    if (-not $MigrateFrom) { $MigrateFrom = Ask 'MIGRATE_FROM' 'Адрес прежней панели (https://panel.example.com:3001) или путь к скачанному файлу архива: ' '' }
    if ($MigrateFrom -and (Test-Path $MigrateFrom)) { $MigrateFile = $MigrateFrom; $MigrateFrom = '' }
  }
  if (-not $MigrateFrom -and -not $MigrateFile) { Write-Err 'Не указан источник переноса: MIGRATE_FROM=<адрес прежней панели> или MIGRATE_FILE=<файл архива>.'; exit 1 }
  if ($MigrateFile -and -not (Test-Path $MigrateFile)) { Write-Err "Файл архива переноса не найден: $MigrateFile"; exit 1 }
  if ($MigrateFile) { $MigrateFile = (Resolve-Path -LiteralPath $MigrateFile).Path }
  $MigrationCode = AskSecret 'MIGRATION_CODE' 'Код переноса (XXXXX-XXXXX-XXXXX-XXXXX-XXXXX, ввод не отображается): '
  if (-not $MigrationCode) { Write-Err 'Не указан код переноса (MIGRATION_CODE).'; exit 1 }
  if ($MigrateFrom) {
    $m = [regex]::Match($MigrateFrom, '^https?://(\[[^\]]*\]|[^/:]+):([0-9]+)')
    if ($m.Success) { $MigrateDefaultPort = $m.Groups[2].Value }
    elseif ($MigrateFrom -like 'https://*') { $MigrateDefaultPort = '443' }
    elseif ($MigrateFrom -like 'http://*') { $MigrateDefaultPort = '80' }
  }
}

$CurrentPort = ''
$envFile = Join-Path $InstallDir 'server\.env'
if (Test-Path $envFile) {
  foreach ($line in (Get-Content $envFile -ErrorAction SilentlyContinue)) {
    if ($line -match '^\s*(export\s+)?PORT\s*=\s*(\d+)') { $CurrentPort = $Matches[2]; break }
  }
}
$defaultPort = '3001'
if ($CurrentPort) { $defaultPort = $CurrentPort }
if ($MigrateDefaultPort) { $defaultPort = $MigrateDefaultPort }
$PanelPort = Ask 'PANEL_PORT' "Порт панели [$defaultPort]: " $defaultPort
if ($PanelPort -notmatch '^\d+$' -or [int]$PanelPort -lt 1 -or [int]$PanelPort -gt 65535) { Write-Err "Некорректный порт: $PanelPort"; exit 1 }

# Учётные данные: при первой установке — случайные; при обновлении и переносе остаются прежними
$SetCredentials = $true
$script:PanelUser = if ($env:PANEL_USER) { $env:PANEL_USER } else { '' }
$PanelPassword = if ($env:PANEL_PASSWORD) { $env:PANEL_PASSWORD } else { '' }
if (($MigrateMode -or $Update) -and -not $PanelPassword -and -not $script:PanelUser -and $env:PANEL_RESET_CREDENTIALS -ne '1') {
  if ($MigrateMode) {
    $SetCredentials = $false # логин и пароль приедут вместе с данными прежней панели
  } else {
    $change = Ask 'CHANGE_CREDS' 'Обнаружена установленная панель. Выдать новые случайные логин и пароль администратора? [y/N]: ' 'n'
    if ($change -notin @('y', 'Y', 'yes', 'д', 'Д')) { $SetCredentials = $false }
  }
}

$GeneratedPassword = $false
if ($SetCredentials) {
  if (-not $script:PanelUser) {
    $script:PanelUser = (Get-RandomChars 1 'abcdefghijklmnopqrstuvwxyz') + (Get-RandomChars 9 'abcdefghijklmnopqrstuvwxyz0123456789')
  } elseif ($script:PanelUser -notmatch '^[A-Za-z0-9._@-]{1,64}$') {
    Write-Err 'Логин администратора: до 64 символов из A-Z a-z 0-9 . _ @ -'; exit 1
  }
  if (-not $PanelPassword) {
    $PanelPassword = Get-RandomChars 20 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
    $GeneratedPassword = $true
  } elseif ($PanelPassword.Length -lt 8) {
    Write-Err 'Пароль должен содержать не менее 8 символов.'; exit 1
  }
}

# Порт должен быть свободен (кроме порта самой обновляемой панели)
$listeners = Get-NetTCPConnection -LocalPort ([int]$PanelPort) -State Listen -ErrorAction SilentlyContinue
if ($listeners) {
  $ownPanel = $Update -and ($PanelPort -eq $(if ($CurrentPort) { $CurrentPort } else { '3001' })) -and ((Get-Service $ServiceId -ErrorAction SilentlyContinue).Status -eq 'Running')
  if (-not $ownPanel) {
    Write-Err "TCP-порт $PanelPort уже занят:"
    foreach ($conn in ($listeners | Select-Object -Unique OwningProcess)) {
      $procName = (Get-Process -Id $conn.OwningProcess -ErrorAction SilentlyContinue).ProcessName
      Write-Host "  PID $($conn.OwningProcess) $procName"
    }
    Write-Host 'Выберите другой порт: PANEL_PORT=<порт> (или освободите этот).'
    exit 1
  }
}

if (Test-Path -LiteralPath (Join-Path $DataDir '.db-restore-pending')) {
  throw "Предыдущий откат БД прерван. Проверьте исходные файлы в $DataDir и $DataDir\.db-restore-pending\live."
}

# ====================== [3/7] Код панели ======================
Write-Info "`n[3/7] Развертывание кодовой базы в $InstallDir..."
if (-not (Test-Path $InstallDir)) { New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null }
Lock-InstallAcl # до клонирования/копирования: всё новое наследует ограниченный доступ

if (Test-Path (Join-Path $InstallDir '.git')) {
  Write-Host 'Обновление существующей установки...'
  $remote = & $GitExe '-c' "safe.directory=$($InstallDir -replace '\\','/')" '-C' $InstallDir remote get-url origin 2>$null
  if ($remote -match 'team-ph4r0s/dementia[-]panel|ghostoftheeleven/(dementia|demension)-panel') {
    Invoke-Git @('remote', 'set-url', 'origin', $RepoUrl) | Out-Null
  }
  if ($env:PANEL_UPDATE_REF) {
    if ($env:PANEL_UPDATE_REF -notmatch '^v\d{1,4}\.\d{1,4}\.\d{1,6}$') { Write-Err 'PANEL_UPDATE_REF: ожидается версия вида v1.2.3.'; exit 1 }
    $ref = $env:PANEL_UPDATE_REF
    if ((Invoke-Git @('fetch', '--no-tags', 'origin', "+refs/tags/${ref}:refs/tags/${ref}")) -ne 0 -or (Invoke-Git @('merge', '--ff-only', "refs/tags/$ref")) -ne 0) {
      Write-Err "Не удалось получить релиз $ref. Панель продолжает работать на прежней версии."
      Write-Host 'Проверьте доступ к GitHub и локальные изменения.'
      exit 1
    }
  } elseif ((Invoke-Git @('pull', '--ff-only', 'origin', 'main')) -ne 0) {
    Write-Err 'Не удалось получить обновление (git pull). Панель продолжает работать на прежней версии.'
    Write-Host 'Проверьте доступ к GitHub и локальные изменения.'
    exit 1
  }
}

if ($Update) {
  try {
    Stop-PanelService
    $script:ServiceStopped = $true
    Save-DbBackups
  } catch {
    Restore-StoppedService
    Print-PendingCredentials
    throw
  }
}

# Вся оставшаяся установка — в едином try/finally: при ошибке миграции, отмене замены данных,
# terminating error при настройке сертификата или сборке остановленная служба гарантированно поднимается обратно
# (если панель не дошла до успешного /api/health и обновлением не управляет update-panel.ps1) — паритет с trap в install.sh.
try {

# Прежняя работающая сборка и production-зависимости сервера сохраняются до npm ci/сборки.
# Снимок нужен и ловушке этого установщика, и offline-откату update-panel.ps1.
Save-RuntimeBackup

if (-not (Test-Path (Join-Path $InstallDir '.git'))) {
  $scriptDir = $PSScriptRoot
  if ((Test-Path (Join-Path $scriptDir 'package.json')) -and (Test-Path (Join-Path $scriptDir 'server')) -and ((Resolve-Path $scriptDir).Path -ne (Resolve-Path $InstallDir).Path)) {
    Write-Host "Копирование текущей директории в $InstallDir..."
    $rc = Start-Process robocopy.exe -ArgumentList "`"$scriptDir`"", "`"$InstallDir`"", '/E', '/XJ', '/XD', 'node_modules', 'data', 'service', '.git', '/XF', '.env', '.env.local', '/NFL', '/NDL', '/NJH', '/NJS' -Wait -PassThru
    if ($rc.ExitCode -ge 8) { Write-Err "Копирование файлов не удалось (robocopy, код $($rc.ExitCode))."; Restore-StoppedService; Print-PendingCredentials; exit 1 }
  } elseif (-not (Test-Path (Join-Path $InstallDir 'server\package.json'))) {
    Write-Host 'Клонирование репозитория...'
    & $GitExe clone $RepoUrl $InstallDir
    if ($LASTEXITCODE -ne 0) { Write-Err 'Не удалось клонировать репозиторий. Проверьте доступ к GitHub.'; exit 1 }
  }
}
Lock-InstallAcl

# Обновление portable Node.js 22 LTS при обновлении панели (после остановки службы, когда node.exe уже не занят)
if ($Update -and (Test-Path (Join-Path $portableNodeDir 'node.exe')) -and ($nodeDir -eq $portableNodeDir) -and -not $env:VELAFALL_SKIP_NODE_UPDATE) {
  try {
    $currentNodeVer = ((& $NodeExe -v) -replace '^v', '').Trim()
    $nodeIdx = (Invoke-WebRequest -UseBasicParsing -Uri 'https://nodejs.org/dist/index.json' -TimeoutSec 20).Content | ConvertFrom-Json
    $latestLts = $nodeIdx | Where-Object { $_.version -like 'v22.*' -and $_.lts } | Select-Object -First 1
    if ($latestLts) {
      $latestVer = ($latestLts.version -replace '^v', '').Trim()
      if (($latestVer -ne $currentNodeVer) -and (Compare-VersionGE $latestVer $currentNodeVer)) {
        Write-Warn2 "Доступно обновление portable Node.js 22 LTS: v$currentNodeVer -> v$latestVer..."
        $upRoot = "node-$($latestLts.version)-win-x64"
        $upZip = "$upRoot.zip"
        $upSums = (Invoke-WebRequest -UseBasicParsing -Uri "https://nodejs.org/dist/$($latestLts.version)/SHASUMS256.txt" -TimeoutSec 20).Content
        $upMatch = [regex]::Match($upSums, "(?m)^([0-9a-f]{64})[ \t]+$([regex]::Escape($upZip))\r?$")
        if ($upMatch.Success) {
          $upStage = Join-Path $runtimeDir ([guid]::NewGuid().ToString())
          $upPrev = Join-Path $upStage 'previous'
          $upKeep = $false
          New-Item -ItemType Directory -Path $upStage -Force | Out-Null
          try {
            $upArchive = Join-Path $upStage $upZip
            Invoke-WebRequest -UseBasicParsing -Uri "https://nodejs.org/dist/$($latestLts.version)/$upZip" -OutFile $upArchive -TimeoutSec 600
            if ((Get-FileHash $upArchive -Algorithm SHA256).Hash -eq $upMatch.Groups[1].Value) {
              Expand-Archive -LiteralPath $upArchive -DestinationPath $upStage
              $upExtracted = Join-Path $upStage $upRoot
              if ((Test-Path (Join-Path $upExtracted 'node.exe')) -and (Test-Path (Join-Path $upExtracted 'npm.cmd'))) {
                Move-Item -LiteralPath $portableNodeDir -Destination $upPrev
                try { Move-Item -LiteralPath $upExtracted -Destination $portableNodeDir } catch {
                  $upKeep = $true
                  Move-Item -LiteralPath $upPrev -Destination $portableNodeDir
                  $upKeep = $false
                  throw
                }
                Write-Ok "✓ Portable Node.js обновлён до v$latestVer."
              }
            }
          } finally {
            if (-not $upKeep) { Remove-Item -LiteralPath $upStage -Recurse -Force -ErrorAction SilentlyContinue }
          }
        }
      }
    }
  } catch {
    Write-Warn2 "Не удалось проверить/обновить portable Node.js (продолжаем с текущей версией): $($_.Exception.Message)"
  }
}

# ====================== [4/7] Зависимости и сборка ======================
Write-Info "`n[4/7] Установка зависимостей и компиляция проектов..."
try {
  Push-Location $InstallDir
  Invoke-Native $npmCmd @('ci', '--prefix', 'server') 'npm ci --prefix server'
  Invoke-Native $npmCmd @('ci', '--prefix', 'client') 'npm ci --prefix client'
  Invoke-Native $npmCmd @('run', 'build') 'npm run build'
} catch {
  Write-Err "Сборка не удалась: $($_.Exception.Message)"
  Restore-StoppedService; Print-PendingCredentials
  exit 1
} finally {
  Pop-Location -ErrorAction SilentlyContinue
}
New-Item -ItemType Directory -Path $DataDir -Force | Out-Null

# .env: пароль не хранится; вручную добавленные переменные сохраняются (кроме ключей шифрования при переносе).
# Строки вида "export KEY=..." приводятся к "KEY=..." — Node --env-file слова export не понимает.
$kept = @()
$rankByKey = @{}
$panelVars = @{}
if (Test-Path $envFile) {
  $script:SavedEnv = [IO.File]::ReadAllBytes($envFile)
  foreach ($line in (Get-Content $envFile -Encoding UTF8)) {
    $stripped = $line -replace '^\s*export\s+', ''
    if ($stripped -match '^\s*(VELAFALL|DEMENTIA|DEMENSION)_([a-zA-Z0-9_]+)\s*=') {
      $key = $Matches[2]
      if ($MigrateMode -and $key -eq 'SECRET_KEY') { continue }
      $rank = @{ VELAFALL=3; DEMENTIA=2; DEMENSION=1 }[$Matches[1]]
      if ($rank -ge $rankByKey[$key]) {
        $rankByKey[$key] = $rank
        $panelVars[$key] = $stripped -replace '^\s*[A-Z]+_', 'VELAFALL_'
      }
      continue
    }
    if ($stripped -match '^\s*(PORT|NODE_ENV|PANEL_USER|PANEL_PASSWORD)\s*=') { continue }
    if ($line.Trim() -eq '') { continue }
    $kept += $stripped
  }
}
$envLines = @("PORT=$PanelPort", 'NODE_ENV=production') + $kept + @($panelVars.Values)
# Node --env-file читает UTF-8 без BOM; BOM в начале файла попал бы в имя первой переменной
[IO.File]::WriteAllText($envFile, ($envLines -join "`n") + "`n", (New-Object Text.UTF8Encoding $false))

# ====================== Перенос данных и сертификат ======================
$OldAdmin = ''
$CertEnabled = '0'
$CertHost = ''
$NewUrl = ''
$OldSslDomain = ''
$OldSslEmail = ''
$OldSslExpires = ''
$OldCertOk = '0'
$CfTokenSaved = '0'

function Test-ValidDomain($d) { return $d -match '^([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$' }

function Cert-Attempt($choice) {
  $domain = if ($env:PANEL_DOMAIN) { $env:PANEL_DOMAIN } else { '' }
  $email = if ($env:PANEL_EMAIL) { $env:PANEL_EMAIL } else { '' }
  $token = if ($env:CF_API_TOKEN) { $env:CF_API_TOKEN } else { '' }
  switch ($choice) {
    '1' {
      if (-not $domain) { $domain = Ask 'PANEL_DOMAIN' "Домен панели (новый или прежний)$(if ($OldSslDomain) { " [$OldSslDomain]" }): " $OldSslDomain }
      if (-not (Test-ValidDomain $domain)) { Write-Err "Некорректное доменное имя: $domain"; return $false }
      if (-not $email) { $email = Ask 'PANEL_EMAIL' "Email для уведомлений Let's Encrypt$(if ($OldSslEmail) { " [$OldSslEmail]" }): " $OldSslEmail }
      if (-not $email) { Write-Err 'Нужен email для Let''s Encrypt.'; return $false }
      if (-not $token -and $CfTokenSaved -ne '1') {
        $token = AskSecret 'CF_API_TOKEN' 'Cloudflare API-токен (права Zone:DNS:Edit, ввод не отображается): '
        if (-not $token) { Write-Err 'Нужен Cloudflare API-токен.'; return $false }
      } elseif (-not $token) {
        Write-Host 'Используется токен Cloudflare, сохранённый в прежней панели.'
      }
      $aDefault = 'y'
      $aRecord = Ask 'PANEL_A_RECORD' "Создать или обновить A-запись $domain на IP этого сервера в Cloudflare? [Y/n]: " $aDefault
      $aRecord = if ($aRecord -in @('n', 'N', 'no', 'н', 'Н')) { 'no' } else { 'yes' }
      # Токен нужен только процессу migration.js — из окружения скрипта удаляется сразу после вызова
      $hadCfToken = [bool]$env:CF_API_TOKEN
      $env:CF_API_TOKEN = $token
      try {
        if ((Invoke-MigrationCli @('ssl', '--mode', 'cf', '--domain', $domain, '--email', $email, '--a-record', $aRecord)) -ne 0) {
          if (-not $token) { $script:CfTokenSaved = '0' }
          return $false
        }
      } finally { if (-not $hadCfToken) { Remove-Item Env:CF_API_TOKEN -ErrorAction SilentlyContinue } }
    }
    '2' {
      if (-not $domain) { $domain = Ask 'PANEL_DOMAIN' "Домен панели (должен указывать на этот сервер)$(if ($OldSslDomain) { " [$OldSslDomain]" }): " $OldSslDomain }
      if (-not (Test-ValidDomain $domain)) { Write-Err "Некорректное доменное имя: $domain"; return $false }
      if (-not $email) { $email = Ask 'PANEL_EMAIL' "Email для уведомлений Let's Encrypt$(if ($OldSslEmail) { " [$OldSslEmail]" }): " $OldSslEmail }
      if (-not $email) { Write-Err 'Нужен email для Let''s Encrypt.'; return $false }
      Invoke-MigrationCli @('dns-check', '--domain', $domain) | Out-Null
      if ((Get-MigValue 'dns_ok') -ne '1') {
        Write-Warn2 "Домен $domain указывает на «$(Get-MigValue 'dns_resolved')», а IP этого сервера — $(Get-MigValue 'public_ip')."
        Write-Warn2 'Let''s Encrypt проверит домен по HTTP и не найдёт здесь панель, пока запись A не указывает на этот сервер.'
        if (-not $env:PANEL_CERT_MODE) {
          $go = Ask 'CERT_ANYWAY' 'Всё равно попробовать выпустить сертификат? [y/N]: ' 'n'
          if ($go -notin @('y', 'Y', 'yes', 'д', 'Д')) { return $false }
        }
      }
      try { Open-FirewallPort 80 } catch { Write-Warn2 'Не удалось открыть порт 80 в брандмауэре — проверьте правила вручную.' }
      if ((Invoke-MigrationCli @('ssl', '--mode', 'http', '--domain', $domain, '--email', $email)) -ne 0) { return $false }
    }
    '3' {
      Write-Warn2 'Сертификат на IP-адрес самоподписанный: браузер покажет предупреждение, а ПОДПИСКИ ПО https:// РАБОТАТЬ НЕ БУДУТ —'
      Write-Warn2 'приложения (Incy, Clash и др.) не принимают такой сертификат. Ссылки http:// работают, но ключи в них идут открытым текстом.'
      Write-Warn2 'Для подписок нужен домен и сертификат Let''s Encrypt (варианты 1 и 2).'
      if (-not $env:PANEL_CERT_MODE) {
        $go = Ask 'CERT_IP_ANYWAY' 'Использовать сертификат на IP-адрес? [y/N]: ' 'n'
        if ($go -notin @('y', 'Y', 'yes', 'д', 'Д')) { return $false }
      }
      $detected = if ($env:PANEL_CERT_IP) { $env:PANEL_CERT_IP } else { Detect-ServerIp }
      $ip = Ask 'PANEL_CERT_IP' "IP-адрес сервера для сертификата [$detected]: " $detected
      if ((Invoke-MigrationCli @('ssl', '--mode', 'ip', '--ip', $ip)) -ne 0) { return $false }
    }
    '4' {
      $certFile = if ($env:PANEL_CERT_FILE) { $env:PANEL_CERT_FILE } else { Ask 'PANEL_CERT_FILE' 'Путь к файлу сертификата (fullchain.pem) на этом сервере: ' '' }
      $keyFile = if ($env:PANEL_KEY_FILE) { $env:PANEL_KEY_FILE } else { Ask 'PANEL_KEY_FILE' 'Путь к файлу приватного ключа (privkey.pem): ' '' }
      if (-not $certFile -or -not $keyFile -or -not (Test-Path -LiteralPath $certFile -PathType Leaf) -or -not (Test-Path -LiteralPath $keyFile -PathType Leaf)) { Write-Err 'Файлы сертификата или ключа не найдены/не читаются.'; return $false }
      $certFile = (Resolve-Path -LiteralPath $certFile).Path
      $keyFile = (Resolve-Path -LiteralPath $keyFile).Path
      if ((Invoke-MigrationCli @('ssl', '--mode', 'custom', '--cert', $certFile, '--key', $keyFile)) -ne 0) { return $false }
    }
    '5' {
      if ($OldCertOk -ne '1') { Write-Err 'В прежней панели нет действующего сертификата.'; return $false }
      if ((Invoke-MigrationCli @('ssl', '--mode', 'keep')) -ne 0) { return $false }
    }
    '6' {
      if ((Invoke-MigrationCli @('ssl', '--mode', 'none')) -ne 0) { return $false }
    }
    default { Write-Err "Нет такого варианта: $choice"; return $false }
  }
  $script:CertEnabled = Get-MigValue 'ssl_enabled'
  $script:CertHost = Get-MigValue 'ssl_domain'
  return $true
}

function Setup-Certificate($offerKeep) {
  # Перенос: умолчание — сертификат прежней панели; свежая установка — без HTTPS. Без терминала берётся PANEL_CERT_MODE.
  $defaultChoice = if ($offerKeep -and $OldCertOk -eq '1') { '5' } elseif ($MigrateMode) { '6' } else { '6' }
  Write-Info "`nСертификат HTTPS для панели"
  while ($true) {
    $choice = ''
    if ($env:PANEL_CERT_MODE) {
      switch ($env:PANEL_CERT_MODE) {
        'cf' { $choice = '1' } 'http' { $choice = '2' } 'ip' { $choice = '3' }
        'custom' { $choice = '4' } 'keep' { $choice = '5' } 'none' { $choice = '6' }
        default { Write-Err 'PANEL_CERT_MODE: cf, http, ip, custom, keep или none.'; exit 1 }
      }
    } elseif ($Interactive) {
      Write-Host 'Как получить сертификат для панели?'
      Write-Host '  1) Let''s Encrypt через Cloudflare API (DNS-проверка; домен можно указать новый)'
      if ($CfTokenSaved -eq '1') { Write-Host '       токен Cloudflare найден в прежней панели — будет использован' }
      Write-Host '  2) Let''s Encrypt по HTTP-проверке (домен должен указывать на этот сервер, порт 80 свободен)'
      Write-Host '  3) Сертификат на IP-адрес сервера (самоподписанный; подписки по https:// работать не будут)'
      Write-Host '  4) Свой сертификат: указать путь к файлам сертификата и ключа на этом сервере'
      if ($offerKeep -and $OldCertOk -eq '1') { Write-Host "  5) Оставить сертификат прежней панели ($OldSslDomain, до $OldSslExpires; домен должен указывать на этот сервер)" }
      Write-Host '  6) Без HTTPS (включить позже в разделе «Безопасность»)'
      $choice = Ask 'CERT_CHOICE' "Выбор [$defaultChoice]: " $defaultChoice
    } else {
      # Без терминала — умолчание, как в docs/migration.md и install.sh: при переносе с годным сертификатом
      # остаётся прежний (иначе выданные https:// ссылки подписок перестанут работать)
      $choice = $defaultChoice
    }
    if (Cert-Attempt $choice) { return }
    if ($Interactive -and -not $env:PANEL_CERT_MODE) { Write-Warn2 'Сертификат не получен. Выберите другой способ.'; continue }
    if ($MigrateMode) {
      # Данные уже перенесены: неудача с сертификатом не должна оставлять установку на полпути (паритет с install.sh)
      Write-Warn2 'Не удалось настроить сертификат — продолжаю запуск панели без HTTPS (настроить можно позже в разделе «Безопасность»).'
      try { Invoke-MigrationCli @('ssl', '--mode', 'none') | Out-Null } catch { }
      $script:CertEnabled = '0'
      $script:CertHost = ''
      return
    }
    throw 'Не удалось настроить сертификат. Проверьте параметры и повторите установку.'
  }
}

if ($MigrateMode) {
  Write-Info "`nПеренос данных прежней панели..."
  $env:MIGRATION_CODE = $MigrationCode
  try {
    $migArgs = @()
    if ($MigrateFile) { $migArgs = @('file', '--path', $MigrateFile) } else { $migArgs = @('pull', '--from', $MigrateFrom) }
    $migStatus = Invoke-MigrationCli $migArgs
    if ($migStatus -eq 3) {
      # Код 3: на этом сервере уже есть панель с данными — замена только с подтверждения
      $replace = Ask 'MIGRATE_REPLACE' "На этом сервере уже установлена панель с данными. Перенос заменит их (резервная копия — в $DataDir\backups). Продолжить? [y/N]: " 'n'
      if ($replace -in @('1', 'y', 'Y', 'yes', 'д', 'Д')) {
        $migStatus = Invoke-MigrationCli ($migArgs + '--replace')
      } else {
        Write-Err 'Перенос отменён: данные установленной панели не менялись.'
        if ($Update) { Write-Host 'Панель на этом сервере остановлена на время установки: Start-Service velafall' }
        exit 1
      }
    }
    if ($migStatus -ne 0) {
      Write-Err 'Перенос данных не выполнен. На прежней панели ничего не изменилось: при необходимости отмените перенос в разделе «Безопасность».'
      if ($Update) { Write-Host 'Установленная на этом сервере панель остановлена и не менялась: Start-Service velafall' }
      exit 1
    }
  } finally {
    Remove-Item Env:MIGRATION_CODE -ErrorAction SilentlyContinue
  }
  $OldAdmin = Get-MigValue 'old_admin'
  $OldSslDomain = Get-MigValue 'ssl_domain'
  $OldSslEmail = Get-MigValue 'ssl_email'
  $OldSslExpires = Get-MigValue 'ssl_expires'
  $OldCertOk = Get-MigValue 'ssl_cert_ok'
  $CfTokenSaved = Get-MigValue 'cf_token_saved'
  Write-Ok "✓ Данные перенесены: логин администратора «$OldAdmin» и пароль остались прежними."

  Setup-Certificate $true

  $newHost = ''
  if ($CertEnabled -eq '1' -and $CertHost) { $newHost = $CertHost } else { $newHost = Detect-ServerIp }
  if ($newHost -ne 'IP_СЕРВЕРА') {
    Invoke-MigrationCli @('url', '--host', $newHost, '--port', $PanelPort) | Out-Null
    $NewUrl = Get-MigValue 'new_url'
  }
} elseif (-not $Update) {
  # Отличие от install.sh: HTTPS предлагается и при свежей установке (умолчание — без HTTPS)
  Setup-Certificate $false
}

# ====================== Учётные данные администратора ======================
if ($GeneratedPassword) { $script:GeneratedPasswordValue = $PanelPassword }
if ($SetCredentials) {
  $script:CredsPending = $true
  $env:PANEL_USER = $script:PanelUser
  $env:PANEL_PASSWORD = $PanelPassword
  Push-Location $InstallDir
  try {
    & $NodeExe '--env-file=server\.env' 'server\dist\cli\reset-admin.js'
    if ($LASTEXITCODE -ne 0) { Write-Err 'Не удалось записать учётные данные администратора.'; Restore-StoppedService; Print-PendingCredentials; exit 1 }
  } finally {
    Pop-Location
    Remove-Item Env:PANEL_PASSWORD -ErrorAction SilentlyContinue
    Remove-Item Env:PANEL_USER -ErrorAction SilentlyContinue
  }
}

# ====================== [5/7] Служба Windows (WinSW) ======================
Write-Info "`n[5/7] Создание и запуск службы Windows..."
New-Item -ItemType Directory -Path $ServiceDir -Force | Out-Null
New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
$ServiceId = 'velafall'
$winswExe = Join-Path $ServiceDir 'velafall.exe'
$needWinsw = $true
if (Test-Path $winswExe) {
  if ((Get-FileHash $winswExe -Algorithm SHA256).Hash.ToLower() -eq $WinswSha256) { $needWinsw = $false }
}
if ($needWinsw) {
  Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com/winsw/winsw/releases/download/v2.12.0/WinSW-x64.exe' -OutFile $winswExe -TimeoutSec 300
  if ((Get-FileHash $winswExe -Algorithm SHA256).Hash.ToLower() -ne $WinswSha256) {
    Remove-Item $winswExe -Force -ErrorAction SilentlyContinue
    Write-Err 'SHA-256 WinSW не совпал с закреплённым — установка прервана (возможна подмена файла).'
    Restore-StoppedService; Print-PendingCredentials
    exit 1
  }
}

function Xml-Escape($s) { return [System.Security.SecurityElement]::Escape($s) }
$xmlLines = @(
  '<service>',
  "  <id>$ServiceId</id>",
  '  <name>Velafall Panel</name>',
  '  <description>Velafall Panel — управление серверами AmneziaWG и VLESS</description>',
  "  <executable>$(Xml-Escape $NodeExe)</executable>",
  '  <arguments>--env-file=server\.env server\dist\index.js</arguments>',
  "  <workingdirectory>$(Xml-Escape $InstallDir)</workingdirectory>",
  '  <env name="VELAFALL_SERVICE" value="winsw"/>',
  '  <startmode>Automatic</startmode>',
  '  <onfailure action="restart" delay="5 sec"/>',
  '  <onfailure action="restart" delay="5 sec"/>',
  '  <resetfailure>1 hour</resetfailure>',
  '  <stoptimeout>15 sec</stoptimeout>',
  "  <logpath>$(Xml-Escape $LogDir)</logpath>",
  '  <log mode="roll-by-size"><sizeThreshold>10240</sizeThreshold><keepFiles>5</keepFiles></log>',
  '</service>'
)
[IO.File]::WriteAllText((Join-Path $ServiceDir 'velafall.xml'), ($xmlLines -join "`r`n") + "`r`n", (New-Object Text.UTF8Encoding $false))

$svc = Get-Service $ServiceId -ErrorAction SilentlyContinue
if (-not $svc) {
  & $winswExe install
  if ($LASTEXITCODE -ne 0) { Write-Err 'Не удалось установить службу velafall (WinSW).'; Restore-StoppedService; Print-PendingCredentials; exit 1 }
}
try {
  if ($DeferredRename) {
    # Старый updater проверяет Running именно у dementia. Одновременно работает одна служба.
    Set-Service velafall -StartupType Manual
    Start-Service dementia -ErrorAction Stop
  } else {
    Start-Service $ServiceId -ErrorAction Stop
  }
} catch {
  Write-Err "Не удалось запустить службу velafall: $($_.Exception.GetBaseException().Message)"
  Print-PendingCredentials
  exit 1
}

# ====================== [6/7] Брандмауэр ======================
Write-Info "`n[6/7] Настройка сетевого экрана (Firewall)..."
try {
  Open-FirewallPort ([int]$PanelPort)
  if ($LegacyService) { Remove-NetFirewallRule -Name "DementiaPanel-TCP-$PanelPort" -ErrorAction SilentlyContinue }
  Write-Ok "✓ Порт $PanelPort/tcp открыт в брандмауэре Windows."
} catch {
  Write-Warn2 "Не удалось открыть порт $PanelPort/tcp в брандмауэре — проверьте правила вручную."
}
Write-Warn2 'Для выпуска сертификата Let''s Encrypt методом HTTP-01 должен быть доступен порт 80/tcp.'
Write-Warn2 'Порт 80 может быть занят службой IIS или драйвером http.sys — тогда HTTP-01 недоступен (netsh http show servicestate).'

# ====================== [7/7] Fail2ban ======================
Write-Info "`n[7/7] Защита от перебора паролей..."
Write-Host 'Fail2ban на Windows недоступен: защита SSH от перебора не применяется. Защиту панели смотрите в разделе «Безопасность».'

# ====================== Проверка запуска ======================
Write-Info "`nПроверка запуска панели..."
$script:PanelUp = $false
for ($i = 0; $i -lt 30; $i++) {
  try {
    Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$PanelPort/api/health" -TimeoutSec 2 | Out-Null
    $script:PanelUp = $true
    break
  } catch { Start-Sleep 1 }
}
if (-not $script:PanelUp) {
  Write-Err "Панель не отвечает на порту $PanelPort. Последние строки журналов:"
  foreach ($f in @((Join-Path $LogDir 'velafall.err.log'), (Join-Path $LogDir 'velafall.out.log'))) {
    if (Test-Path $f) {
      Write-Host "--- $f"
      Get-Content $f -Tail 40 | ForEach-Object { Write-Host $_ }
    }
  }
  Restore-StoppedService
  Write-Host "Повторить запуск: Restart-Service velafall; журналы: $LogDir"
  Print-PendingCredentials
  exit 1
}
if ($DeferredRename) {
  # Планировщик живёт независимо от WinSW и процесса старого установщика.
  # Путь передаётся как данные, чтобы пробелы и кавычки не меняли команду.
  $statusPath = Join-Path $DataDir 'update\status.json'
  $status64 = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($statusPath))
  $switchScript = @'
$ErrorActionPreference = 'Stop'
$file = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('STATUS_PATH'))
try {
  for ($i = 0; $i -lt 240; $i++) {
    Start-Sleep 1
    try { $status = [IO.File]::ReadAllText($file) | ConvertFrom-Json } catch { continue }
    if ($status.state -eq 'running') { continue }
    if ($status.state -ne 'success') {
      & sc.exe delete velafall | Out-Null
      return
    }
    Stop-Service dementia
    try {
      Start-Service velafall
      $healthy = $false
      for ($j = 0; $j -lt 45; $j++) {
        try {
          Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:PANEL_PORT_VALUE/api/health' -TimeoutSec 2 | Out-Null
          $healthy = $true
          break
        } catch { Start-Sleep 1 }
      }
      if (-not $healthy) { throw 'Velafall не отвечает' }
      Set-Service dementia -StartupType Disabled
      Set-Service velafall -StartupType Automatic
    } catch {
      Stop-Service velafall
      Set-Service dementia -StartupType Automatic
      Start-Service dementia
      throw
    }
    & sc.exe delete dementia | Out-Null
    Unregister-ScheduledTask -TaskName DementiaPanelUpdate -Confirm:$false -ErrorAction SilentlyContinue
    return
  }
} finally {
  Unregister-ScheduledTask -TaskName VelafallServiceMigration -Confirm:$false -ErrorAction SilentlyContinue
}
'@
  $switchScript = $switchScript.Replace('STATUS_PATH', $status64).Replace('PANEL_PORT_VALUE', [string][int]$PanelPort)
  $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($switchScript))
  $action = New-ScheduledTaskAction -Execute "$PSHOME\powershell.exe" -Argument "-NoProfile -NonInteractive -EncodedCommand $encoded"
  $principal = New-ScheduledTaskPrincipal -UserId 'S-1-5-18' -LogonType ServiceAccount -RunLevel Highest
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  try {
    Register-ScheduledTask -TaskName VelafallServiceMigration -Action $action -Principal $principal -Settings $settings -Force | Out-Null
    Start-ScheduledTask -TaskName VelafallServiceMigration
  } catch {
    $script:PanelUp = $false
    throw
  }
} elseif ($LegacyService) {
  Set-Service dementia -StartupType Disabled
  & sc.exe delete dementia | Out-Null
  $LegacyService.Dispose()
  Unregister-ScheduledTask -TaskName DementiaPanelUpdate -Confirm:$false -ErrorAction SilentlyContinue
}
Write-Ok '✓ Панель запущена.'
# При ручном обновлении снимок прежней сборки больше не нужен. При управляемом обновлении его удаляет
# update-panel.ps1 только после собственной проверки /api/health — иначе откату пришлось бы идти в сеть.
if ($Update -and $env:VELAFALL_UPDATE_MANAGED -ne '1') {
  Remove-Item -LiteralPath $RuntimeBackupDir -Recurse -Force -ErrorAction SilentlyContinue
}

# Завершение переноса на прежней панели
$OldPanelFrozen = $false
if ($MigrateMode) {
  if (-not $MigrateFrom -and $Interactive) {
    $MigrateFrom = Ask 'MIGRATE_FROM_FINISH' 'Адрес прежней панели, чтобы завершить перенос на ней и перенаправить её ссылки подписок (Enter — пропустить): ' ''
  }
  if ($MigrateFrom) {
    Write-Info "`nЗавершение переноса на прежней панели..."
    $finArgs = @('finish', '--from', $MigrateFrom)
    if ($NewUrl) { $finArgs += @('--new-url', $NewUrl) }
    $env:MIGRATION_CODE = $MigrationCode
    try {
      if ((Invoke-MigrationCli $finArgs) -eq 0) {
        $OldPanelFrozen = $true
      } else {
        Write-Warn2 'Не удалось уведомить прежнюю панель. Остановите её вручную или отмените перенос в её разделе «Безопасность».'
      }
    } finally {
      Remove-Item Env:MIGRATION_CODE -ErrorAction SilentlyContinue
    }
  }
}

# ====================== Итог ======================
$serverIp = Detect-ServerIp
$panelAddress = "http://${serverIp}:$PanelPort"
if ($NewUrl) { $panelAddress = $NewUrl }
elseif ($CertEnabled -eq '1' -and $CertHost) { $panelAddress = "https://${CertHost}:$PanelPort" }
$panelVersion = '?'
try { $panelVersion = (Get-Content (Join-Path $InstallDir 'package.json') -Raw | ConvertFrom-Json).version } catch {}

Write-Host ''
Write-Ok '======================================================================'
if ($MigrateMode) {
  Write-Ok '🎉 УСПЕХ: панель перенесена на этот сервер и запущена!'
} else {
  Write-Ok '🎉 УСПЕХ: Velafall Panel установлена и запущена!'
}
Write-Ok '======================================================================'
Write-Host "Адрес панели:         $panelAddress"
Write-Host "Версия панели:        v$panelVersion"
if ($MigrateMode -and -not $SetCredentials) {
  Write-Host "Логин администратора: $OldAdmin (прежний)"
  Write-Host 'Пароль администратора: прежний (перенесён без изменений)'
} elseif ($SetCredentials) {
  Write-Host "Логин администратора: $($script:PanelUser)"
  if ($GeneratedPassword) {
    Write-Host "Пароль администратора: $($script:GeneratedPasswordValue)"
    Write-Warn2 'Сохраните логин и пароль сейчас: пароль нигде не хранится и больше показан не будет.'
  } else {
    Write-Host 'Пароль администратора: заданный вами (PANEL_PASSWORD)'
  }
} else {
  Write-Host 'Логин и пароль:       не менялись (прежние)'
}
Write-Host "Служба Windows:       Get-Service velafall  (перезапуск: Restart-Service velafall)"
Write-Host "Журналы:              $LogDir"
Write-Host "Новый пароль:         $resetPasswordCommand"
Write-Host "Директория:           $InstallDir (данные и ключ шифрования — $DataDir, делайте его резервную копию)"
Write-Host '======================================================================'
$script:CredsPending = $false
if ($MigrateMode) {
  Write-Warn2 'После переноса:'
  Write-Host '  • Проверьте ноды в разделе «Серверы»: статусы появятся после первого опроса (до минуты).'
  if ($OldPanelFrozen) {
    Write-Host '  • Прежняя панель заморожена; её ссылки подписок перенаправляются на новый адрес, пока она включена.'
    Write-Host '    Не выключайте её, если домен или порт панели изменились, пока пользователи не получат новые ссылки.'
  } else {
    Write-Host '  • Прежняя панель ещё не отключена: остановите её — две панели не должны управлять одними нодами.'
  }
  Write-Host "  • Если домен панели остался прежним, переключите его запись A на IP этого сервера ($serverIp): ссылки подписок продолжат работать."
  if ($CertEnabled -ne '1') {
    Write-Warn2 'HTTPS не включён: пароль передаётся открытым текстом — включите его в разделе «Безопасность».'
  }
} else {
  Write-Warn2 'Первый вход по http:// передаёт пароль открытым текстом: сразу включите HTTPS в разделе «Безопасность»'
  Write-Warn2 "или откройте панель через SSH-туннель: ssh -L ${PanelPort}:127.0.0.1:${PanelPort} <пользователь>@$serverIp  →  http://127.0.0.1:$PanelPort"
}

} finally {
  Restore-StoppedService
}
