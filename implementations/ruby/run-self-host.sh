#!/bin/bash
set -euo pipefail

if [[ $# != 3 ]]; then
    echo 'Usage: bash implementations/ruby/run-self-host.sh <bare-repo> <state-directory> <queue.json>' >&2
    exit 2
fi
repo=$1
state=$2
queue=$3

umask 077
unset RUBYOPT RUBYLIB
implementation=$(cd "$(dirname "$0")" && pwd -P)
mkdir -p "$implementation/bin"
scratch=$(mktemp -d "$implementation/bin/self-host.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
git=/Library/Developer/CommandLineTools/usr/bin/git
ruby=/usr/bin/ruby
project=implementations/ruby/src/Maxxing

prepare() {
    local tip=$1 destination=$2
    local guide=implementations/ruby/AGENTS.md
    local guide_mode
    guide_mode=$("$git" -C "$repo" ls-tree --format='%(objectmode)' "$tip" -- "$guide")
    if [[ "$guide_mode" != 100644 && "$guide_mode" != 100755 ]]; then
        echo 'The Ruby handoff requires a tracked Ruby AGENTS.md.' >&2
        exit 1
    fi
    mkdir "$destination"
    "$git" --no-replace-objects -C "$repo" archive --format=tar "$tip" "$project" | tar -xf - -C "$destination"
    local source="$destination/$project"
    if [[ ! -f "$source/main.rb" || -L "$source/main.rb" || -n $(find "$source" -type l -print -quit) ]]; then
        echo 'The verified Ruby source tree is missing a regular main.rb or contains a symlink.' >&2
        exit 1
    fi
    while IFS= read -r -d '' file; do
        "$ruby" --disable=gems -c "$file"
    done < <(find "$source" -type f -name '*.rb' -print0)
    "$ruby" --disable=gems "$source/main.rb" selfcheck
    if [[ $("$git" -C "$repo" rev-parse --verify refs/heads/main) != "$tip" ]]; then
        echo 'The target changed during the Ruby handoff checks.' >&2
        exit 1
    fi
}

tip=$("$git" -C "$repo" rev-parse --verify refs/heads/main)
prepare "$tip" "$scratch/before"
"$ruby" --disable=gems "$scratch/before/$project/main.rb" run-queue "$repo" "$state" "$queue"

landed=$("$git" -C "$repo" rev-parse --verify refs/heads/main)
goal_trailers='%(trailers:key=Goal-Id,valueonly,separator=%x2c)'
if [[ "$landed" != "$tip" ]]; then
    test "$("$git" -C "$repo" rev-parse "$landed^1")" = "$tip"
    test "$("$git" -C "$repo" log -1 --format="$goal_trailers" "$landed")" = ruby-cli-help-alias
    test "$("$git" -C "$repo" diff --name-only "$tip" "$landed")" = "$project/cli_actions.rb"
else
    "$git" -C "$repo" log --format="$goal_trailers" "$tip" -- "$project/cli_actions.rb" |
        /usr/bin/grep -Fx ruby-cli-help-alias >/dev/null
fi
prepare "$landed" "$scratch/after"
runner="$scratch/after/$project/main.rb"
test "$("$ruby" --disable=gems "$runner" help)" = "$("$ruby" --disable=gems "$runner" --help)"
"$ruby" --disable=gems "$runner" run-queue "$repo" "$state" "$queue"
test "$("$git" -C "$repo" rev-parse --verify refs/heads/main)" = "$landed"
printf 'Ruby self-build and replay verified at %s\n' "$landed"
