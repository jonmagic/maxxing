#!/bin/bash
set -euo pipefail

if [[ $# != 3 ]]; then
    echo 'Usage: bash implementations/typescript/run-self-host.sh <bare-repo> <state-directory> <queue.json>' >&2
    exit 2
fi
repo=$1
state=$2
queue=$3

umask 077
unset NODE_OPTIONS NODE_PATH NODE_COMPILE_CACHE
export LC_ALL=C
implementation=$(cd "$(dirname "$0")" && pwd -P)
mkdir -p "$implementation/bin"
scratch=$(mktemp -d "$implementation/bin/self-host.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
node=/opt/homebrew/bin/node
project=implementations/typescript/src/Maxxing
goal=typescript-cli-help-alias

git_at_target() {
    /usr/bin/env -i PATH=/usr/bin:/bin LC_ALL=C GIT_CONFIG_NOSYSTEM=1 \
        GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null \
        /Library/Developer/CommandLineTools/usr/bin/git --no-replace-objects \
        -c core.hooksPath=/dev/null -C "$repo" "$@"
}

prepare() {
    local tip=$1 destination=$2 historical=$3
    local source="$destination/$project"
    local guide_mode
    guide_mode=$(git_at_target ls-tree --format='%(objectmode)' "$tip" -- implementations/typescript/AGENTS.md)
    if [[ "$guide_mode" != 100644 && "$guide_mode" != 100755 ]]; then
        echo 'The TypeScript handoff requires a tracked TypeScript AGENTS.md.' >&2
        exit 1
    fi
    mkdir -p "$source"
    git_at_target ls-tree -r -z "$tip" -- "$project" > "$destination/index"
    local entry header name
    local main=false
    while IFS= read -r -d '' entry; do
        header=${entry%%$'\t'*}
        name=${entry#*$'\t'}
        name=${name#"$project/"}
        if [[ ! "$header" =~ ^100(644|755)\ blob\ [0-9a-f]{40}$ || ! "$name" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]*\.ts$ ]]; then
            echo 'The TypeScript handoff requires regular, flat TypeScript source files.' >&2
            exit 1
        fi
        (set -o noclobber; git_at_target cat-file blob "${header##* }" > "$source/$name")
        if [[ "$name" == main.ts ]]; then
            main=true
        fi
        "$node" --no-addons --experimental-vm-modules --input-type=module -e '
            import { readFileSync } from "node:fs";
            import { stripTypeScriptTypes } from "node:module";
            import { TextDecoder } from "node:util";
            import { SourceTextModule } from "node:vm";
            const source = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(0));
            new SourceTextModule(stripTypeScriptTypes(source, { mode: "strip" }));
        ' < "$source/$name"
    done < "$destination/index"
    if [[ "$main" != true ]]; then
        echo 'The verified TypeScript source tree is missing main.ts.' >&2
        exit 1
    fi
    if [[ "$historical" == true ]]; then
        "$node" --no-addons "$source/main.ts" --fixture-trusted-health
    else
        "$node" --no-addons "$source/main.ts" selfcheck
    fi
    if [[ $(git_at_target rev-parse --verify refs/heads/main) != "$tip" ]]; then
        echo 'The target changed during the TypeScript handoff checks.' >&2
        exit 1
    fi
}

"$node" --no-addons --input-type=module -e '
    import { readFileSync } from "node:fs";
    const [queue, goal] = process.argv.slice(1);
    const { goals } = JSON.parse(readFileSync(queue, "utf8"));
    if (!Array.isArray(goals) || goals.length !== 1 || goals[0]?.id !== goal) {
        throw new Error("The TypeScript handoff requires the single self-build contract.");
    }
' -- "$queue" "$goal"

tip=$(git_at_target rev-parse --verify refs/heads/main)
goal_trailers='%(trailers:key=Goal-Id,valueonly,separator=%x2c)'
git_at_target log --format="$goal_trailers" "$tip" -- "$project/cli.ts" > "$scratch/trailers"
historical=false
if /usr/bin/grep -Fx "$goal" "$scratch/trailers" >/dev/null; then
    # The historical contract compares the whole help line, which now lists more commands.
    historical=true
fi
prepare "$tip" "$scratch/before" "$historical"
before="$scratch/before/$project/main.ts"
if [[ "$historical" == false ]]; then
    "$node" --no-addons "$before" run-queue "$repo" "$state" "$queue"
fi

landed=$(git_at_target rev-parse --verify refs/heads/main)
if [[ "$historical" == false ]]; then
    test "$landed" != "$tip"
    test "$(git_at_target rev-parse "$landed^1")" = "$tip"
    test "$(git_at_target show -s --format="$goal_trailers" "$landed")" = "$goal"
    test "$(git_at_target diff --no-renames --name-only "$tip" "$landed")" = "$project/cli.ts"
else
    test "$landed" = "$tip"
fi

runner=$before
if [[ "$historical" == false ]]; then
    prepare "$landed" "$scratch/after" false
    runner="$scratch/after/$project/main.ts"
fi
"$node" --no-addons "$runner" help > "$scratch/help"
"$node" --no-addons "$runner" --help > "$scratch/option-help"
/usr/bin/cmp "$scratch/help" "$scratch/option-help"
test -s "$scratch/help"
if [[ "$historical" == false ]]; then
    "$node" --no-addons "$runner" run-queue "$repo" "$state" "$queue"
fi
test "$(git_at_target rev-parse --verify refs/heads/main)" = "$landed"
if [[ "$historical" == true ]]; then
    printf 'TypeScript historical self-build and current help verified at %s\n' "$landed"
else
    printf 'TypeScript self-build and replay verified at %s\n' "$landed"
fi
