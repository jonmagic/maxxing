#!/bin/bash
set -euo pipefail

if [[ $# != 3 ]]; then
    echo "Usage: bash implementations/swift/run-self-host.sh <bare-repo> <state-directory> <queue.json>" >&2
    exit 2
fi
repo=$1
state=$2
queue=$3

implementation=$(cd "$(dirname "$0")" && pwd -P)
mkdir -p "$implementation/bin"
scratch=$(mktemp -d "$implementation/bin/self-host.XXXXXX")
trap 'rm -rf "$scratch"' EXIT

python3 - "$queue" "$scratch" <<'PY'
import json
from pathlib import Path
import re
import sys

def unambiguous_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"Duplicate manifest key {key!r}")
        result[key] = value
    return result

manifest = json.loads(Path(sys.argv[1]).read_text(), object_pairs_hook=unambiguous_object)
goals = manifest.pop("goals")
if not isinstance(goals, list) or not goals:
    raise ValueError("The queue requires at least one goal.")
ids = [goal["id"] for goal in goals]
if len(set(ids)) != len(ids) or any(not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,79}", goal_id) for goal_id in ids):
    raise ValueError("Goal IDs must be valid and unique.")
for index, goal in enumerate(goals):
    path = Path(sys.argv[2]) / f"goal-{index:06d}-{goal['id']}.json"
    path.write_text(json.dumps({**manifest, "goals": [goal]}))
PY

fixture_done=false
for goal in "$scratch"/goal-*.json; do
    source=$(mktemp -d "$scratch/source.XXXXXX")
    tip=$(git -C "$repo" rev-parse --verify refs/heads/main)
    name=${goal##*/}
    name=${name#goal-??????-}
    git -C "$repo" archive "$tip" implementations/swift/src/Maxxing | tar -xf - -C "$source"
    sources=("$source"/implementations/swift/src/Maxxing/*.swift)
    runner="$source/maxxing-swift"
    /Library/Developer/CommandLineTools/usr/bin/swiftc \
        -sdk /Library/Developer/CommandLineTools/SDKs/MacOSX.sdk \
        "${sources[@]}" -o "$runner"
    "$runner" selfcheck
    if ! $fixture_done; then
        (cd "$source" && sh "$implementation/verify-queue.sh" "$runner")
        fixture_done=true
    fi
    if [[ $(git -C "$repo" rev-parse --verify refs/heads/main) != "$tip" ]]; then
        echo "Target changed during the Swift handoff checks. Rebuild from the new tip." >&2
        exit 1
    fi
    printf 'Swift goal %s starting from %s\n' "${name%.json}" "$tip"
    "$runner" run-queue "$repo" "$state" "$goal"
    printf 'Swift goal %s verified at %s\n' "${name%.json}" "$(git -C "$repo" rev-parse --verify refs/heads/main)"
done
