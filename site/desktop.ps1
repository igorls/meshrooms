# Build the Meshrooms Windows x64 preview from the public repository.
# Run in a writable folder. The installer is built here and never launched.
& {
    $ErrorActionPreference = 'Stop'
    if ($env:OS -ne 'Windows_NT' -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64') {
        throw 'Open 64-bit PowerShell on Windows x64 to build Meshrooms.'
    }

    $folder = Join-Path (Get-Location) 'meshrooms-desktop'
    if (Test-Path -LiteralPath $folder) {
        throw "Already exists: $folder. Choose a new folder and try again."
    }
    $tools = @{}
    foreach ($tool in 'git', 'bun', 'node', 'cargo', 'rustc') {
        $program = Get-Command $tool -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $program) {
            throw "Missing $tool. Check the Windows build requirements at https://meshrooms.ai/#desktop"
        }
        $tools[$tool] = $program.Source
    }

    function Invoke-MeshroomsBuildStep([string]$Tool) {
        Write-Host "> $Tool $args"
        & $tools[$Tool] @args
        if ($LASTEXITCODE -ne 0) {
            throw "Meshrooms build stopped at '$Tool $args' (exit code $LASTEXITCODE)."
        }
    }

    Invoke-MeshroomsBuildStep git clone --depth 1 https://github.com/igorls/meshrooms.git meshrooms-desktop
    Push-Location -LiteralPath $folder
    try {
        Invoke-MeshroomsBuildStep bun install --frozen-lockfile
        Invoke-MeshroomsBuildStep bun run web:install
        Invoke-MeshroomsBuildStep bun run desktop:bridge
        Invoke-MeshroomsBuildStep bun run desktop:build

        $target = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { 'desktop\src-tauri\target' }
        $bundle = Join-Path $target 'release\bundle\nsis'
        $setup = @(Get-ChildItem -LiteralPath $bundle -File -Filter 'Meshrooms_*_x64-setup.exe')
        if ($setup.Count -ne 1) { throw "Expected one Meshrooms installer in $bundle." }
        Write-Host "Installer ready: $($setup[0].FullName)"
    } finally {
        Pop-Location
    }
}
