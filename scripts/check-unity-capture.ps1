param(
  [string]$EditorPath
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$source = Join-Path $root 'unity-package\com.dsh.unity-capture\Editor\DshCapture.cs'
if (-not (Test-Path $source)) { throw "找不到 C# 源文件：$source" }

if (-not $EditorPath) {
  $hub = 'C:\Program Files\Unity\Hub\Editor'
  if (Test-Path $hub) {
    $EditorPath = Get-ChildItem $hub -Directory | Sort-Object Name -Descending | Select-Object -First 1 -ExpandProperty FullName
  }
}
if (-not $EditorPath) { throw '找不到 Unity 编辑器安装，请用 -EditorPath 指定（例如 C:\Program Files\Unity\Hub\Editor\2022.3.62f3c1）' }
$data = Join-Path $EditorPath 'Editor\Data'
$dotnet = Join-Path $data 'NetCoreRuntime\dotnet.exe'
$csc = Join-Path $data 'DotNetSdkRoslyn\csc.dll'
if (-not (Test-Path $dotnet) -or -not (Test-Path $csc)) { throw "该 Unity 版本没有 Roslyn/dotnet：$EditorPath" }

$refs = @()
$refs += Get-ChildItem (Join-Path $data 'Managed') -Filter 'UnityEngine.dll' -ErrorAction SilentlyContinue | ForEach-Object FullName
$refs += Get-ChildItem (Join-Path $data 'Managed') -Filter 'UnityEditor*.dll' -ErrorAction SilentlyContinue | ForEach-Object FullName
$refs += Get-ChildItem (Join-Path $data 'Managed\UnityEngine') -Filter '*.dll' -ErrorAction SilentlyContinue | ForEach-Object FullName
$refs += Get-ChildItem (Join-Path $data 'Managed') -Recurse -Filter 'UnityEditor*.dll' -ErrorAction SilentlyContinue | ForEach-Object FullName
$refs = $refs | Select-Object -Unique
$netstd = (Get-ChildItem (Join-Path $data 'NetStandard\ref') -Recurse -Filter 'netstandard.dll' -ErrorAction SilentlyContinue | Select-Object -First 1).FullName
if (-not $netstd) { throw '找不到 netstandard.dll' }

$out = Join-Path $env:TEMP 'DshCapture.check.dll'
if (Test-Path $out) { Remove-Item $out -Force }
$args = @()
foreach ($r in $refs) { $args += ('-r:' + $r) }
$args += ('-r:' + $netstd)
$args += '-target:library'
$args += ('-out:' + $out)
$args += $source
$compileOut = & $dotnet $csc /nologo @args 2>&1
$compileOut | Where-Object { $_ -match 'error|warning' } | ForEach-Object { Write-Host $_ }
if (Test-Path $out) {
  Write-Host ("编译通过：" + (Get-Item $out).FullName + "（" + (Get-Item $out).Length + " bytes）")
  exit 0
} else {
  Write-Host '编译失败'
  exit 1
}
