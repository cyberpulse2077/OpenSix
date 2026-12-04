#Requires -Version 7.3
param([switch] $Portable)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$root = Split-Path -Parent $PSScriptRoot
$decoder = Join-Path $root '.deps/sixng'
$assimp = Join-Path $root '.deps/assimp'
$explorer = Join-Path $root '.deps/rpf9-explorer'
$victory = Join-Path $root '.deps/victory'
$bink = Join-Path $root '.deps/bink2'
$gta5Converter = Join-Path $root '.deps/6to5m'
$poolBuild = Join-Path $root '.deps/pool-build'
$fbxBuild = Join-Path $root '.deps/fbx-build'
$app = Join-Path $root 'app'
$target = 'x86_64-pc-windows-msvc'

function Initialize-Dependency($Path, $Repository, $Revision) {
    if (!(Test-Path -LiteralPath (Join-Path $Path '.git'))) {
        New-Item -ItemType Directory -Force -Path $Path | Out-Null
        git -C $Path init --quiet
        git -C $Path remote add origin $Repository
        git -C $Path fetch --depth 1 origin $Revision
        git -C $Path checkout --quiet --detach FETCH_HEAD
    }
    if ((git -C $Path rev-parse HEAD) -ne $Revision) {
        throw "The dependency checkout at $Path is at a different revision."
    }
}

Initialize-Dependency $decoder 'https://github.com/holdmysocks/SixNG.git' 'd7aec65c97ab545d3a50373fc4739280a6d38e9b'
Initialize-Dependency $assimp 'https://github.com/assimp/assimp.git' 'a79ff6bbce54d3e01186a918dc6374ed55317426'
Initialize-Dependency $explorer 'https://github.com/breadbbbb/rpf9-explorer.git' 'af549336624fdabf7d1bb6f00b8783e7e1ef692e'
Initialize-Dependency $victory 'https://github.com/Marvisak/VIctory.git' '63bcca43c6a00a758510398fa43096ce7e4f7df0'
Initialize-Dependency $bink 'https://github.com/codingkoala/bink2-decoder.git' '2e709c23023d0af75eead5e93cdeb4e5c19f4128'
Initialize-Dependency $gta5Converter 'https://github.com/DesignWithTommy/6to5m.git' '5d62e745bb4413d7f21923b23c713b6651728868'

function Apply-DependencyPatch($Path, $Patch) {
    $PSNativeCommandUseErrorActionPreference = $false
    git -C $Path apply --reverse --check $Patch 2>$null
    $applied = $LASTEXITCODE -eq 0
    $PSNativeCommandUseErrorActionPreference = $true
    if (!$applied) {
        git -C $Path apply $Patch
    }
}

Apply-DependencyPatch $decoder (Join-Path $root 'third_party/sixng/preview-api.patch')
Apply-DependencyPatch $decoder (Join-Path $root 'third_party/sixng/ped-skeleton-install.patch')
Apply-DependencyPatch $decoder (Join-Path $root 'third_party/sixng/no-opus.patch')
Apply-DependencyPatch $decoder (Join-Path $root 'third_party/sixng/neutral-strings.patch')
Apply-DependencyPatch $decoder (Join-Path $root 'third_party/sixng/stitch-atlas-wrap.patch')
Apply-DependencyPatch $gta5Converter (Join-Path $root 'third_party/6to5m/neutral-strings.patch')
Apply-DependencyPatch $assimp (Join-Path $root 'third_party/assimp/fbx-uv-layers.patch')
Apply-DependencyPatch $assimp (Join-Path $root 'third_party/assimp/fbx-specular-factor.patch')
Apply-DependencyPatch $assimp (Join-Path $root 'third_party/assimp/fbx-animation-time.patch')
Apply-DependencyPatch $explorer (Join-Path $root 'third_party/rpf9-explorer/ttpf-preview.patch')
Apply-DependencyPatch $victory (Join-Path $root 'third_party/victory/external-tables.patch')
Apply-DependencyPatch $victory (Join-Path $root 'third_party/victory/bc7-rotation.patch')
Apply-DependencyPatch $victory (Join-Path $root 'third_party/victory/xma-module-path.patch')

$previousRustFlags = $env:RUSTFLAGS
try {
    # The paths of the build machine and of the pinned decoder stay out of the binary (panic messages carry the source path).
    $remapRoot = (Resolve-Path $root).Path
    $remapDecoder = Join-Path (Resolve-Path $decoder).Path 'crates\sixng-core'
    # The converter carries its copy of the decoder inside its own folder, which cargo hands to rustc as a relative path.
    # The crates from the registry carry the user's cargo folder in their panic messages too.
    $remapCargo = if ($env:CARGO_HOME) { $env:CARGO_HOME } else { Join-Path $env:USERPROFILE '.cargo' }
    $env:RUSTFLAGS = ('{0} -C target-feature=+crt-static --remap-path-prefix={1}=. --remap-path-prefix={2}=decoder --remap-path-prefix={3}=cargo --remap-path-prefix=vendor\sixng-core=vendor\decoder' -f $previousRustFlags, $remapRoot, $remapDecoder, $remapCargo).Trim()
    cargo build --locked --release --target $target --manifest-path (Join-Path $root 'native/preview/Cargo.toml')
    cargo build --locked --release --target $target --manifest-path (Join-Path $root 'native/bcpack/Cargo.toml')
    cargo build --locked --release --target $target --manifest-path (Join-Path $gta5Converter 'Cargo.toml')
} finally {
    $env:RUSTFLAGS = $previousRustFlags
}
$worker = Join-Path $app 'worker'
$targetDir = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path $root 'native/preview/target' }
New-Item -ItemType Directory -Force -Path $worker | Out-Null
Copy-Item -LiteralPath (Join-Path $targetDir "$target/release/opensix-preview.exe") -Destination $worker -Force
$bcpackTargetDir = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path $root 'native/bcpack/target' }
Copy-Item -LiteralPath (Join-Path $bcpackTargetDir "$target/release/opensix_bcpack.dll") -Destination $worker -Force
Copy-Item -LiteralPath (Join-Path $victory 'LICENSE') -Destination (Join-Path $worker 'VIctory.LICENSE.txt') -Force
Copy-Item -LiteralPath (Join-Path $bink 'LICENSE') -Destination (Join-Path $worker 'Bink2.LICENSE.txt') -Force
$converterTargetDir = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path $gta5Converter 'target' }
Copy-Item -LiteralPath (Join-Path $converterTargetDir "$target/release/6ixpack.exe") -Destination $worker -Force
Copy-Item -LiteralPath (Join-Path $gta5Converter 'LICENSE') -Destination (Join-Path $worker '6to5m.LICENSE.txt') -Force
dotnet publish (Join-Path $root 'native/texture-pools/OpenSix.Pools.csproj') -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -p:EnableCompressionInSingleFile=true -p:DebugType=None -o $poolBuild --nologo
Copy-Item -LiteralPath (Join-Path $poolBuild 'opensix-pool.exe') -Destination $worker -Force
$poolAssets = Get-Content -LiteralPath (Join-Path $root 'native/texture-pools/obj/project.assets.json') -Raw | ConvertFrom-Json -AsHashtable
$runtime = $poolAssets.project.frameworks['net10.0'].downloadDependencies |
    Where-Object { $_.name -eq 'Microsoft.NETCore.App.Runtime.win-x64' } | Select-Object -First 1
$runtimePackage = 'microsoft.netcore.app.runtime.win-x64/' + $runtime.version.Split('[,]'.ToCharArray(), [StringSplitOptions]::RemoveEmptyEntries)[0]
$runtimeFolder = $poolAssets.packageFolders.Keys | ForEach-Object { Join-Path $_ $runtimePackage } |
    Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
Copy-Item -LiteralPath (Join-Path $runtimeFolder 'LICENSE.TXT') -Destination (Join-Path $worker 'DotNet.LICENSE.txt') -Force
Copy-Item -LiteralPath (Join-Path $runtimeFolder 'THIRD-PARTY-NOTICES.TXT') -Destination (Join-Path $worker 'DotNet.NOTICES.txt') -Force

cmake -S (Join-Path $root 'native/fbx') -B $fbxBuild -G Ninja -DCMAKE_BUILD_TYPE=Release "-DASSIMP_SOURCE_DIR=$assimp"
cmake --build $fbxBuild --target opensix-fbx --parallel
Copy-Item -LiteralPath (Join-Path $fbxBuild 'opensix-fbx.exe') -Destination $worker -Force
$notices = @('LICENSE','contrib/rapidjson/license.txt','contrib/zlib/LICENSE','contrib/utf8cpp/doc/LICENSE','contrib/earcut-hpp/LICENSE')
($notices | ForEach-Object { Get-Content -LiteralPath (Join-Path $assimp $_) -Raw }) -join "`n`n" |
    Set-Content -LiteralPath (Join-Path $worker 'Assimp.LICENSE.txt') -Encoding utf8

Push-Location $app
try {
    npm ci --ignore-scripts
    node './node_modules/electron/install.js'
    npm run build:ui
    if ($Portable) {
        & '.\node_modules\.bin\electron-builder.cmd' --win portable --x64 --config.electronDist=node_modules/electron/dist
    }
} finally {
    Pop-Location
}
