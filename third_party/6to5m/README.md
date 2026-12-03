# 6to5m

OpenSix builds the `6ixpack` conversion worker from [6to5m](https://github.com/DesignWithTommy/6to5m) at commit [5d62e74](https://github.com/DesignWithTommy/6to5m/commit/5d62e745bb4413d7f21923b23c713b6651728868). 6to5m is licensed under GPL-3.0; the license text accompanies the binary (`6to5m.LICENSE.txt`). 6to5m vendors a copy of the game-data library under `vendor/`, which is covered by [its own notes](../sixng/README.md).

The build script applies one patch to that checkout.

The [strings patch](neutral-strings.patch) changes the strings of the worker and of the vendored library that name the project: the environment variable names, the command names that the help and the messages suggest, the names of the settings files and folders, the generator tags of the exported files, and the name of the command-line module (`sixng_cli.rs` becomes `game_cli.rs`). It touches no logic. The worker is also built with `--remap-path-prefix` (see `scripts/build.ps1`), so that panic messages carry no build path.
