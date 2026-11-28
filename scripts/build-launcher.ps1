[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $compiler)) {
    $compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe'
}
if (-not (Test-Path -LiteralPath $compiler)) {
    throw 'The .NET Framework C# compiler is required to build the launcher.'
}

$icon = Join-Path ([System.IO.Path]::GetTempPath()) ('RemoteLLM-' + [guid]::NewGuid().ToString('N') + '.ico')
$png = [System.IO.File]::ReadAllBytes((Join-Path $repo 'public\icon-192.png'))
try {
    $stream = [System.IO.File]::Open($icon, [System.IO.FileMode]::CreateNew)
    $writer = New-Object System.IO.BinaryWriter($stream)
    try {
        $writer.Write([uint16]0)
        $writer.Write([uint16]1)
        $writer.Write([uint16]1)
        $writer.Write([byte]192)
        $writer.Write([byte]192)
        $writer.Write([uint16]0)
        $writer.Write([uint16]1)
        $writer.Write([uint16]32)
        $writer.Write([uint32]$png.Length)
        $writer.Write([uint32]22)
        $writer.Write($png)
    } finally {
        $writer.Dispose()
    }

    $output = Join-Path $repo 'RemoteLLM.exe'
    & $compiler /nologo /target:winexe /optimize+ /codepage:65001 /reference:System.Windows.Forms.dll `
        "/win32icon:$icon" "/out:$output" (Join-Path $repo 'launcher\RemoteLLM.cs')
    if ($LASTEXITCODE -ne 0) { throw "The C# launcher build failed ($LASTEXITCODE)." }
    Write-Output $output
} finally {
    if (Test-Path -LiteralPath $icon) { Remove-Item -LiteralPath $icon }
}
