param(
  [Parameter(Mandatory = $true)][string]$ProjectPath
)
$ErrorActionPreference = 'Stop'
$src = Join-Path $PSScriptRoot '..\unity-package\com.dsh.unity-capture' | Resolve-Path
if (-not (Test-Path $src)) { throw "找不到采集包目录：$src" }
if (-not (Test-Path $ProjectPath)) { throw "工程路径不存在：$ProjectPath" }
$dst = Join-Path $ProjectPath 'Packages\com.dsh.unity-capture'
if (Test-Path $dst) { Remove-Item $dst -Recurse -Force }
Copy-Item $src $dst -Recurse -Force
Write-Host "已安装到 $dst"
Write-Host "回到 Unity 等待编译（或 Packages 面板刷新），然后打开 Tools/DSH Capture/设置… 确认端点与工作区。"
