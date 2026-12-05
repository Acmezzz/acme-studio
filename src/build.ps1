$ErrorActionPreference = 'Stop'
$studio = Split-Path -Parent $PSScriptRoot
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'

Push-Location -LiteralPath $studio
try {
    npm.cmd ci --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw 'Frontend dependency installation failed.' }
    npm.cmd run build
    if ($LASTEXITCODE -ne 0) { throw 'Frontend build failed.' }
    cargo build --locked --release --manifest-path src-tauri/Cargo.toml
    if ($LASTEXITCODE -ne 0) { throw 'Desktop build failed.' }

    & $compiler /nologo /codepage:65001 /optimize+ /target:exe "/out:$studio\BIRD Audio CLI.exe" /reference:System.dll /reference:System.Core.dll "$PSScriptRoot\Cli.cs" "$PSScriptRoot\Runtime.cs"
    if ($LASTEXITCODE -ne 0) { throw 'CLI compilation failed.' }
    Copy-Item -LiteralPath 'src-tauri/target/release/bird-audio.exe' -Destination 'Game Assets Studio.exe' -Force
} finally {
    Pop-Location
}
