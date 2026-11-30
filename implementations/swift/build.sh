#!/bin/bash
set -euo pipefail

if [[ $# != 2 && ( $# != 3 || ${3:-} != --debug ) ]]; then
    echo 'Usage: bash implementations/swift/build.sh <source-directory> <output> [--debug]' >&2
    exit 2
fi

source=$(cd "$1" && pwd -P)
mkdir -p "$(dirname "$2")"
output=$(cd "$(dirname "$2")" && pwd -P)/$(basename "$2")
tools=/Library/Developer/CommandLineTools
compiler=("$tools/usr/bin/swiftc" -sdk "$tools/SDKs/MacOSX.sdk")
if [[ $# == 3 ]]; then compiler+=(-g); fi
sources=()
entrypoints=()
while IFS= read -r -d '' file; do
    case "$file" in
        "$source/main.swift"|"$source/SwiftCLI.swift"|"$source/SwiftDispatch.swift") entrypoints+=("$file") ;;
        *) sources+=("$file") ;;
    esac
done < <(find "$source" -type f -name '*.swift' -print0)

if [[ -f "$source/SwiftBridge.swift" ]]; then
    module=$(mktemp -d "$(dirname "$output")/runtime.XXXXXX")
    trap 'rm -rf "$module"' EXIT
    "${compiler[@]}" -emit-module -emit-object -parse-as-library -whole-module-optimization -module-name MaxxingRuntime \
        -emit-module-path "$module/MaxxingRuntime.swiftmodule" -o "$module/MaxxingRuntime.o" "${sources[@]}"
    "${compiler[@]}" -module-name MaxxingDispatch -I "$module" "$module/MaxxingRuntime.o" "${entrypoints[@]}" -o "$output"
else
    "${compiler[@]}" "${sources[@]}" "${entrypoints[@]}" -o "$output"
fi
