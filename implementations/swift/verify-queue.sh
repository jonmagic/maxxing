#!/bin/sh
# Exercise real Swift queue landings with disposable Git and fixture inference.
set -eu

if [ "$#" -ne 1 ]; then
    echo "Usage: sh implementations/swift/verify-queue.sh /absolute/path/to/maxxing-swift" >&2
    exit 2
fi
runner=$1
implementation=$(CDPATH= cd "$(dirname "$0")" && pwd -P)
fixture=$(mktemp -d)
trap 'status=$?; if [ "$status" -eq 0 ]; then rm -rf "$fixture"; else
    find "$fixture" -name gate.json -exec cat {} \; >&2
    echo "Swift queue fixture retained at $fixture" >&2
fi' EXIT
mkdir -p "$fixture/seed/implementations/swift/src/Maxxing" "$fixture/bin"
cp implementations/swift/src/Maxxing/*.swift "$fixture/seed/implementations/swift/src/Maxxing/"
git -C "$fixture/seed" init -q --initial-branch=main --template=
git -C "$fixture/seed" add --all
git -C "$fixture/seed" -c user.name=Fixture -c user.email=fixture@example.invalid \
    -c core.hooksPath=/dev/null -c commit.gpgSign=false commit -qm seed
git clone -q --bare --no-local "$fixture/seed" "$fixture/target.git"
git -C "$fixture/target.git" remote remove origin
git -C "$fixture/target.git" config user.name Fixture
git -C "$fixture/target.git" config user.email fixture@example.invalid

cp "$implementation/fixtures/copilot-fixture.sh" "$fixture/bin/copilot"
chmod +x "$fixture/bin/copilot"

cp "$implementation/fixtures/queue.json" "$fixture/goal.json"

export PATH="$fixture/bin:$PATH"
before=$(git -C "$fixture/target.git" rev-parse refs/heads/main)
"$runner" run-queue "$fixture/target.git" "$fixture/state" "$fixture/goal.json"
landed=$(git -C "$fixture/target.git" rev-parse refs/heads/main)
test "$landed" != "$before"
test "$(git -C "$fixture/target.git" rev-parse "$landed^")" = "$before"
git -C "$fixture/target.git" show "$landed:implementations/swift/src/Maxxing/main.swift" |
    /usr/bin/grep -Fq 'maxxing-swift 0.1.1'
git -C "$fixture/target.git" show -s --format=%B "$landed" |
    /usr/bin/grep -Fq 'Goal-Id: swift-native-queue-fixture'
test "$(cat "$fixture/bin/calls")" = "$(printf 'fixture-builder\nfixture-review')"

"$runner" run-queue "$fixture/target.git" "$fixture/state" "$fixture/goal.json"
test "$(git -C "$fixture/target.git" rev-parse refs/heads/main)" = "$landed"
test "$(cat "$fixture/bin/calls")" = "$(printf 'fixture-builder\nfixture-review')"
printf '%s\n' 'PASS SwiftNativeQueueLandingAndReplay'

git clone -q --bare --no-local "$fixture/seed" "$fixture/reject.git"
git -C "$fixture/reject.git" remote remove origin
git -C "$fixture/reject.git" config user.name Fixture
git -C "$fixture/reject.git" config user.email fixture@example.invalid
sed 's/"expectedOutput": "maxxing-swift 0.1.1"/"expectedOutput": "wrong output"/' \
    "$fixture/goal.json" > "$fixture/reject.json"
if "$runner" run-queue "$fixture/reject.git" "$fixture/reject-state" "$fixture/reject.json"; then
    echo "The Swift queue accepted a failed contract check." >&2
    exit 1
fi
test "$(git -C "$fixture/reject.git" rev-parse refs/heads/main)" = "$before"
test "$(cat "$fixture/bin/calls")" = "$(printf 'fixture-builder\nfixture-review\nfixture-builder')"
grep -Fq 'Contract check stdout did not match expected output.' "$fixture"/reject-state/evidence/*/gate.json
printf '%s\n' 'PASS SwiftNativeQueueFailedGate'
