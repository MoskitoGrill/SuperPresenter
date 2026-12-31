$node = (Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue).Source
if (-not $node -and $env:ProgramFiles) {
    $installedNode = Join-Path $env:ProgramFiles 'nodejs\node.exe'
    if (Test-Path -LiteralPath $installedNode -PathType Leaf) {
        $node = $installedNode
    }
}

if (-not $node) {
    $packages = Get-AppxPackage -Name 'OpenAI.CodexPrimaryRuntime*' -ErrorAction SilentlyContinue |
        Sort-Object Version -Descending
    foreach ($package in $packages) {
        $bundledNode = Join-Path $package.InstallLocation 'dependencies\node\bin\node.exe'
        if (Test-Path -LiteralPath $bundledNode -PathType Leaf) {
            $node = $bundledNode
            break
        }
    }
}

if (-not $node) {
    Write-Error 'Node.js was not found. Install Node.js 24 and restart VS Code.'
    exit 1
}

& $node @args
exit $LASTEXITCODE
