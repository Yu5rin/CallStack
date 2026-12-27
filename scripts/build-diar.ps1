# 話者識別のエンジン nemo-speech（NVIDIA NeMo-Speech.cpp）を Windows (x64) 向けにビルドし、
# resources/diar/nemo-speech.exe に置く。CI（windows-latest）と手元の pwsh 7 で使う。
# 使うのは diarize だけなので、認識・読み上げ・翻訳・HTTP は外し、exe 1つにまとめる。
# 必要なもの: git, CMake, Visual Studio（C++）, Windows SDK
# （sentencepiece は vcpkg で取得してビルドする。初回は時間がかかる）

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$RepoUrl = 'https://github.com/NVIDIA/NeMo-Speech.cpp.git'
$Commit = '0ebf18b708e45a699177cb90814f81217eb0e598'
$VcpkgUrl = 'https://github.com/microsoft/vcpkg.git'
# 上のコミットの vcpkg.json にある builtin-baseline と同じにする
$VcpkgCommit = '9e593bb18ea69cc5095e012465dcd675a822ed0d'
# 実行時だけでなく vcpkg のライブラリも静的 CRT にする
$Triplet = 'x64-windows-static'

# 外部コマンドが失敗したら、そこで止める
function Invoke-Native {
  param([Parameter(Mandatory)][string]$Command, [string[]]$Arguments = @())
  & $Command @Arguments
  if ($LASTEXITCODE -ne 0) {
    throw "$Command failed with exit code $LASTEXITCODE"
  }
}

# 指定したコミットだけを取得する
function Get-PinnedSource {
  param([string]$Url, [string]$Revision, [string]$Directory)
  Invoke-Native git @('init', '--quiet', $Directory)
  Invoke-Native git @('-C', $Directory, 'remote', 'add', 'origin', $Url)
  Invoke-Native git @('-C', $Directory, 'fetch', '--quiet', '--depth', '1', 'origin', $Revision)
  Invoke-Native git @('-C', $Directory, 'checkout', '--quiet', '--detach', 'FETCH_HEAD')
  $head = (Invoke-Native git @('-C', $Directory, 'rev-parse', 'HEAD')).Trim()
  if ($head -ne $Revision) {
    throw "Unexpected commit: $head (expected $Revision)"
  }
}

$root = Split-Path -Parent $PSScriptRoot
$outDir = Join-Path $root 'resources/diar'
$tempBase = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [System.IO.Path]::GetTempPath() }
# パスが長くなりすぎないよう短い名前にする
$work = Join-Path $tempBase ('diar-' + [System.Guid]::NewGuid().ToString('N').Substring(0, 8))
$src = Join-Path $work 'src'
$build = Join-Path $work 'build'
$vcpkgRoot = Join-Path $work 'vcpkg'
$triplets = Join-Path $work 'triplets'
New-Item -ItemType Directory -Force -Path $src, $vcpkgRoot, $triplets, $outDir | Out-Null

# llama.cpp へのパッチは CMake が git archive と git apply で当てる。Windows の CMake は
# パッチを CRLF で書き出すので、展開するソースも CRLF にそろえる（切ると1つも当たらない）
$env:GIT_CONFIG_COUNT = '2'
$env:GIT_CONFIG_KEY_0 = 'core.autocrlf'
$env:GIT_CONFIG_VALUE_0 = 'true'
$env:GIT_CONFIG_KEY_1 = 'core.longpaths'
$env:GIT_CONFIG_VALUE_1 = 'true'

Get-PinnedSource $RepoUrl $Commit $src
# ggml は llama.cpp のサブモジュールに含まれる。ほかのサブモジュールは使わない
Invoke-Native git @('-C', $src, 'submodule', 'update', '--init', '--depth', '1', 'llama.cpp')

# 上流は認識・話者識別のライブラリを DLL にする。静的 CRT の DLL と exe に分けると
# ggml が二重になりメモリの受け渡しも壊れるので、静的ライブラリにして exe 1つにする
$asrList = Join-Path $src 'src/asr/CMakeLists.txt'
$text = [System.IO.File]::ReadAllText($asrList)
$patched = $text.Replace('add_library(nemo_speech_asr SHARED ', 'add_library(nemo_speech_asr STATIC ')
if ($patched -ceq $text) {
  throw "add_library(nemo_speech_asr SHARED ...) not found in $asrList"
}
[System.IO.File]::WriteAllText($asrList, $patched)

Get-PinnedSource $VcpkgUrl $VcpkgCommit $vcpkgRoot
Invoke-Native (Join-Path $vcpkgRoot 'bootstrap-vcpkg.bat') @('-disableMetrics')
$env:VCPKG_ROOT = $vcpkgRoot
$env:VCPKG_DISABLE_METRICS = '1'
# デバッグ版のライブラリは使わないので、リリース版だけをビルドする
@'
set(VCPKG_TARGET_ARCHITECTURE x64)
set(VCPKG_CRT_LINKAGE static)
set(VCPKG_LIBRARY_LINKAGE static)
set(VCPKG_BUILD_TYPE release)
'@ | Set-Content -LiteralPath (Join-Path $triplets "$Triplet.cmake") -Encoding ascii

# 配布先の PC で動くよう GGML_NATIVE は切り、AVX2 までを明示する
# （MSVC では /arch:AVX2 により FMA と F16C も有効になる）。
# -G を指定しないので、入っている中で最新の Visual Studio が使われる。
Invoke-Native cmake @(
  '-S', $src,
  '-B', $build,
  '-A', 'x64',
  "-DCMAKE_TOOLCHAIN_FILE=$(Join-Path $vcpkgRoot 'scripts/buildsystems/vcpkg.cmake')",
  "-DVCPKG_TARGET_TRIPLET=$Triplet",
  "-DVCPKG_HOST_TRIPLET=$Triplet",
  "-DVCPKG_OVERLAY_TRIPLETS=$triplets",
  "-DVCPKG_INSTALLED_DIR=$(Join-Path $work 'vcpkg_installed')",
  # sentencepiece だけを入れる
  '-DVCPKG_MANIFEST_FEATURES=asr',
  '-DBUILD_SHARED_LIBS=OFF',
  '-DNEMO_SPEECH_BUILD_ASR=OFF',
  '-DNEMO_SPEECH_BUILD_DIAR=ON',
  '-DNEMO_SPEECH_BUILD_TTS=OFF',
  '-DNEMO_SPEECH_BUILD_NMT=OFF',
  '-DNEMO_SPEECH_BUILD_S2S=OFF',
  '-DNEMO_SPEECH_BUILD_SPEECHLM=OFF',
  '-DNEMO_SPEECH_BUILD_HTTP=OFF',
  '-DNEMO_SPEECH_BUILD_GRPC=OFF',
  '-DNEMO_SPEECH_BUILD_CLI=ON',
  '-DNEMO_SPEECH_BUILD_MIC_CAPTURE=OFF',
  '-DNEMO_SPEECH_WITH_NORM=OFF',
  '-DNEMO_SPEECH_BUILD_TESTS=OFF',
  '-DBUILD_TESTING=OFF',
  '-DNEMO_SPEECH_BUILD_EXAMPLES=OFF',
  '-DNEMO_SPEECH_BUILD_TOOLS=OFF',
  '-DGGML_NATIVE=OFF',
  '-DGGML_OPENMP=OFF',
  '-DGGML_CCACHE=OFF',
  '-DGGML_SSE42=ON',
  '-DGGML_AVX=ON',
  '-DGGML_AVX2=ON',
  '-DGGML_BMI2=ON',
  '-DGGML_AVX_VNNI=OFF',
  '-DGGML_AVX512=OFF',
  '-DGGML_CUDA=OFF',
  '-DGGML_VULKAN=OFF',
  '-DCMAKE_POLICY_DEFAULT_CMP0091=NEW',
  '-DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreaded'
)
Invoke-Native cmake @('--build', $build, '--config', 'Release', '--target', 'nemo_speech_cli', '--parallel')
# 手元で実行したときに git の設定の上書きが残らないようにする
Remove-Item Env:GIT_CONFIG_*

$exe = Join-Path $build 'bin/Release/nemo-speech.exe'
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

# Visual C++ 再頒布可能パッケージや、ほかの DLL が無くても動くことを確かめる
$dumpbin = $null
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
if (Test-Path -LiteralPath $vswhere) {
  $dumpbin = Invoke-Native $vswhere @('-latest', '-products', '*', '-find', 'VC\Tools\MSVC\**\bin\Hostx64\x64\dumpbin.exe') |
    Select-Object -First 1
}
if ($dumpbin) {
  $deps = Invoke-Native $dumpbin @('/nologo', '/dependents', $exe)
  $deps | Write-Host
  $bad = @($deps | Select-String -Pattern '^\s+(vcomp|msvcp|vcruntime|ggml|nemo_speech|sentencepiece|libprotobuf|abseil)\S*\.dll\s*$')
  if ($bad.Count -gt 0) {
    throw "nemo-speech.exe depends on DLLs that are not shipped: $($bad -join ', ')"
  }
} else {
  Write-Warning 'dumpbin not found; skipped the dependency check.'
}

Copy-Item -LiteralPath $exe -Destination (Join-Path $outDir 'nemo-speech.exe') -Force
# vcpkg のファイルには読み取り専用のものがあるため、消し残っても失敗にしない
Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
Write-Host "Built: $(Join-Path $outDir 'nemo-speech.exe')"
