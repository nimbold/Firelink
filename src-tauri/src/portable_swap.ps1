param([Parameter(Mandatory = $true)][string]$PlanPath)

$ErrorActionPreference = 'Stop'
$plan = [IO.File]::ReadAllText($PlanPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
$backupDir = [IO.Path]::Combine($plan.stageDir, 'backup')
$ready = [IO.Path]::Combine($plan.stageDir, 'ready')
$failureLog = [IO.Path]::Combine($plan.stageDir, 'failure.txt')

function Remove-UpdateStage {
    for ($attempt = 0; $attempt -lt 10; $attempt++) {
        try {
            if ([IO.Directory]::Exists($plan.stageDir)) {
                foreach ($item in [IO.Directory]::EnumerateFileSystemEntries($plan.stageDir, '*', [IO.SearchOption]::AllDirectories)) {
                    try {
                        $attrs = [IO.File]::GetAttributes($item)
                        if ($attrs -band [IO.FileAttributes]::ReadOnly) {
                            [IO.File]::SetAttributes($item, ($attrs -band (-bnot [IO.FileAttributes]::ReadOnly)))
                        }
                    } catch {
                    }
                }
                [IO.Directory]::Delete($plan.stageDir, $true)
            }
            break
        } catch {
            Start-Sleep -Milliseconds 250
        }
    }
}

function Resolve-FilePath([string]$root, [string]$relative) {
    $path = $root
    $parts = $relative.Split('/')
    for ($i = 0; $i -lt $parts.Length; $i++) {
        $path = [IO.Path]::Combine($path, $parts[$i])
        try {
            $attributes = [IO.File]::GetAttributes($path)
        } catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] {
            continue
        }
        if ($attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "Portable update path is a link: $path"
        }
        $isDirectory = [bool]($attributes -band [IO.FileAttributes]::Directory)
        if ($isDirectory -ne ($i -lt $parts.Length - 1)) {
            throw "Portable update path has an unexpected type: $path"
        }
    }
    return $path
}

function Assert-FileHash([string]$path, [string]$expected) {
    $sha256 = [Security.Cryptography.SHA256]::Create()
    try {
        $stream = [IO.File]::OpenRead($path)
        try {
            $actual = [BitConverter]::ToString($sha256.ComputeHash($stream)).Replace('-', '')
        } finally {
            $stream.Dispose()
        }
    } finally {
        $sha256.Dispose()
    }
    if ($actual -ne $expected) {
        throw "Portable update file changed: $path"
    }
}

function Move-WithRetry([string]$source, [string]$destination) {
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($destination))
    for ($attempt = 0; $attempt -lt 20; $attempt++) {
        try {
            [IO.File]::Move($source, $destination)
            return
        } catch [IO.IOException], [UnauthorizedAccessException] {
            if ($attempt -eq 19) { throw }
            [Threading.Thread]::Sleep(250)
        }
    }
}

function Prune-EmptyParents([string]$path) {
    $parent = [IO.Path]::GetDirectoryName($path)
    while ($parent -and $parent -ne $plan.installDir) {
        try {
            [IO.Directory]::Delete($parent, $false)
        } catch [IO.IOException], [UnauthorizedAccessException] {
            return
        }
        $parent = [IO.Path]::GetDirectoryName($parent)
    }
}

function Start-Firelink([string]$executable) {
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $executable
    $info.WorkingDirectory = $plan.installDir
    $info.UseShellExecute = $false
    $process = [Diagnostics.Process]::Start($info)
    $process.Dispose()
}

# Open the handle while Firelink is still alive. Firelink waits for this
# acknowledgement before handing over the stage and exiting.
try {
    $parent = [Diagnostics.Process]::GetProcessById($plan.parentPid)
    try {
        $null = $parent.Handle
        [IO.File]::WriteAllText($ready, '')
        if (-not $parent.WaitForExit(60000)) {
            throw 'The previous Firelink process did not exit before the update timed out.'
        }
    } finally {
        $parent.Dispose()
    }
} catch {
    try {
        [IO.File]::WriteAllLines($failureLog, @($_.ToString()), [Text.Encoding]::UTF8)
    } catch {
    }
    exit 1
}

$backedUp = [Collections.Generic.List[object]]::new()
$installed = [Collections.Generic.List[object]]::new()
try {
    $replace = @{}
    foreach ($file in $plan.swap.replace) {
        $replace[$file.path] = $true
    }
    foreach ($file in $plan.swap.install) {
        Assert-FileHash (Resolve-FilePath $plan.payloadDir $file.path) $file.sha256
        $destination = Resolve-FilePath $plan.installDir $file.path
        if (-not $replace.ContainsKey($file.path) -and [IO.File]::Exists($destination)) {
            throw "An unrelated file appeared in the portable install: $destination"
        }
    }
    foreach ($file in $plan.swap.replace) {
        $source = Resolve-FilePath $plan.installDir $file.path
        $destination = Resolve-FilePath $backupDir $file.path
        Assert-FileHash $source $file.sha256
        Move-WithRetry $source $destination
        $backedUp.Add($file)
    }
    foreach ($file in $plan.swap.install) {
        $source = Resolve-FilePath $plan.payloadDir $file.path
        $destination = Resolve-FilePath $plan.installDir $file.path
        Move-WithRetry $source $destination
        $installed.Add($file)
    }
    $newExe = Resolve-FilePath $plan.installDir 'firelink.exe'
    Start-Firelink $newExe
} catch {
    $failures = [Collections.Generic.List[string]]::new()
    $failures.Add($_.ToString())
    $restored = $true
    for ($i = $installed.Count - 1; $i -ge 0; $i--) {
        $file = $installed[$i]
        try {
            $source = Resolve-FilePath $plan.installDir $file.path
            $destination = Resolve-FilePath $plan.payloadDir $file.path
            Assert-FileHash $source $file.sha256
            Move-WithRetry $source $destination
            Prune-EmptyParents $source
        } catch {
            $restored = $false
            $failures.Add($_.ToString())
        }
    }
    for ($i = $backedUp.Count - 1; $i -ge 0; $i--) {
        $file = $backedUp[$i]
        try {
            $source = Resolve-FilePath $backupDir $file.path
            $destination = Resolve-FilePath $plan.installDir $file.path
            Assert-FileHash $source $file.sha256
            Move-WithRetry $source $destination
        } catch {
            $restored = $false
            $failures.Add($_.ToString())
        }
    }
    if ($restored) {
        try {
            Start-Firelink $plan.originalExe
            Remove-UpdateStage
            exit 1
        } catch {
            $failures.Add($_.ToString())
        }
    }
    [IO.File]::WriteAllLines($failureLog, $failures, [Text.Encoding]::UTF8)
    exit 1
}

foreach ($file in $backedUp) {
    $oldPath = [IO.Path]::Combine($plan.installDir, $file.path)
    Prune-EmptyParents $oldPath
}
Remove-UpdateStage
