# Haas-ja の文字起こしエンジン haas-gguf を Windows (x64) 向けにビルドし、
# resources/haas/haas-gguf.exe に置く。CI（windows-latest）と手元の pwsh 7 で使う。
# 必要なもの: git, CMake, Visual Studio（C++）, Windows SDK

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$RepoUrl = 'https://github.com/third-intelligence/Haas-ASR.git'
$Commit = 'e8764a8b01a3db66b1260eb43b424c3a3536828a'

# 外部コマンドが失敗したら、そこで止める
function Invoke-Native {
  param([Parameter(Mandatory)][string]$Command, [string[]]$Arguments = @())
  & $Command @Arguments
  if ($LASTEXITCODE -ne 0) {
    throw "$Command failed with exit code $LASTEXITCODE"
  }
}

$root = Split-Path -Parent $PSScriptRoot
$outDir = Join-Path $root 'resources/haas'
$tempBase = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [System.IO.Path]::GetTempPath() }
# パスが長くなりすぎないよう短い名前にする
$work = Join-Path $tempBase ('haas-' + [System.Guid]::NewGuid().ToString('N').Substring(0, 8))
$src = Join-Path $work 'src'
$build = Join-Path $work 'build'
New-Item -ItemType Directory -Force -Path $src, $outDir | Out-Null

# 固定したコミットだけを取得する
Invoke-Native git @('init', '--quiet', $src)
Invoke-Native git @('-C', $src, 'remote', 'add', 'origin', $RepoUrl)
Invoke-Native git @('-C', $src, 'fetch', '--quiet', '--depth', '1', 'origin', $Commit)
Invoke-Native git @('-C', $src, 'checkout', '--quiet', '--detach', 'FETCH_HEAD')
$head = (Invoke-Native git @('-C', $src, 'rev-parse', 'HEAD')).Trim()
if ($head -ne $Commit) {
  throw "Unexpected commit: $head (expected $Commit)"
}

# 配布先の PC で動くよう GGML_NATIVE は切り、AVX2 までを明示する
# （MSVC では /arch:AVX2 により FMA と F16C も有効になる）。
# -G を指定しないので、入っている中で最新の Visual Studio が使われる。
Invoke-Native cmake @(
  '-S', (Join-Path $src 'ondevice/gguf'),
  '-B', $build,
  '-A', 'x64',
  '-DGGML_NATIVE=OFF',
  '-DGGML_OPENMP=OFF',
  '-DGGML_CCACHE=OFF',
  '-DGGML_SSE42=ON',
  '-DGGML_AVX=ON',
  '-DGGML_AVX2=ON',
  '-DGGML_BMI2=ON',
  '-DGGML_AVX512=OFF',
  '-DCMAKE_POLICY_DEFAULT_CMP0091=NEW',
  '-DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded'
)
Invoke-Native cmake @('--build', $build, '--config', 'Release', '--target', 'haas-gguf', '--parallel')

$exe = Join-Path $build 'Release/haas-gguf.exe'
if (-not (Test-Path -LiteralPath $exe)) {
  throw "Build output not found: $exe"
}

# 日本語を含むパスや引数を扱えるよう、プロセスの ANSI コードページを UTF-8 にする
# （プログラムは char の argv と std::ifstream を使っている。Windows 10 1903 以降で有効）
$kitsBin = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
$mt = Get-ChildItem -Path (Join-Path $kitsBin '10.*\x64\mt.exe') -ErrorAction SilentlyContinue |
  Sort-Object { [version]$_.Directory.Parent.Name } |
  Select-Object -Last 1
if (-not $mt) {
  throw "mt.exe not found under $kitsBin"
}

$utf8Manifest = Join-Path $work 'utf8.manifest'
@'
<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <application xmlns="urn:schemas-microsoft-com:asm.v3">
    <windowsSettings>
      <activeCodePage xmlns="http://schemas.microsoft.com/SMI/2019/WindowsSettings">UTF-8</activeCodePage>
    </windowsSettings>
  </application>
</assembly>
'@ | Set-Content -LiteralPath $utf8Manifest -Encoding utf8NoBOM

# リンカが埋め込んだ既定のマニフェストを取り出し、合成して埋め戻す
$original = Join-Path $work 'original.manifest'
Invoke-Native $mt.FullName @('-nologo', "-inputresource:$exe;#1", "-out:$original")
Invoke-Native $mt.FullName @('-nologo', '-manifest', $original, $utf8Manifest, "-outputresource:$exe;#1")

$check = Join-Path $work 'check.manifest'
Invoke-Native $mt.FullName @('-nologo', "-inputresource:$exe;#1", "-out:$check")
if (-not (Select-String -LiteralPath $check -Pattern 'activeCodePage' -Quiet)) {
  throw 'The UTF-8 manifest was not embedded.'
}

# Visual C++ 再頒布可能パッケージが無い PC でも動くことを確かめる
$dumpbin = $null
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
if (Test-Path -LiteralPath $vswhere) {
  $dumpbin = Invoke-Native $vswhere @('-latest', '-products', '*', '-find', 'VC\Tools\MSVC\**\bin\Hostx64\x64\dumpbin.exe') |
    Select-Object -First 1
}
if ($dumpbin) {
  $deps = Invoke-Native $dumpbin @('/nologo', '/dependents', $exe)
  $deps | Write-Host
  $bad = @($deps | Select-String -Pattern 'vcomp140|msvcp140|vcruntime140')
  if ($bad.Count -gt 0) {
    throw 'haas-gguf.exe depends on the Visual C++ runtime DLLs.'
  }
} else {
  Write-Warning 'dumpbin not found; skipped the dependency check.'
}

Copy-Item -LiteralPath $exe -Destination (Join-Path $outDir 'haas-gguf.exe') -Force
Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
Write-Host "Built: $(Join-Path $outDir 'haas-gguf.exe')"
