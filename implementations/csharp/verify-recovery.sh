#!/bin/sh
# Demonstrate abrupt process death after the ref update, using only fixture inference.
set -eu
umask 077

project=implementations/csharp/src/Maxxing
manifest="$PWD/implementations/csharp/goals/first-queue.json"
dotnet build "$project" --nologo
program="$PWD/$project/bin/Debug/net10.0/Maxxing.dll"
fixture=$(mktemp -d "${TMPDIR:-/tmp}/maxxing-recovery.XXXXXX")
fixture=$(cd "$fixture" && pwd -P)
target="$fixture/target.git"
worker=
cleanup() {
    result=$?
    if [ -n "$worker" ]; then
        kill "$worker" 2>/dev/null || true
        wait "$worker" 2>/dev/null || true
    fi
    touch "$fixture/release"
    if [ "$result" -eq 0 ]; then
        rm -rf "$fixture"
    else
        printf 'Recovery fixture retained at %s\n' "$fixture" >&2
    fi
}
trap cleanup EXIT

mkdir -p "$fixture/seed/$project" "$fixture/provider" "$fixture/shim"
cp "$project"/*.cs "$project/Maxxing.csproj" "$fixture/seed/$project/"
git -C "$fixture/seed" init -q --initial-branch=main --template=''
git -C "$fixture/seed" add --all
git -C "$fixture/seed" -c user.name=Fixture -c user.email=fixture@example.invalid \
    -c core.hooksPath=/dev/null -c commit.gpgSign=false commit -qm 'Seed recovery fixture'
git init -q --bare --initial-branch=main --template='' "$target"
git -C "$target" fetch -q --no-tags --no-write-fetch-head "$fixture/seed" refs/heads/main:refs/heads/main
git -C "$target" config user.name Fixture
git -C "$target" config user.email fixture@example.invalid

cat >"$fixture/provider/copilot" <<'SH'
#!/bin/sh
set -eu
/bin/cat >/dev/null
while [ "$#" -gt 1 ] && [ "$1" != --model ]; do shift; done
test "$1" = --model
case "$2" in
    claude-sonnet-5.5)
        printf '%s\n' '{"type":"assistant.message","data":{"model":"claude-sonnet-5.5","toolRequests":[],"content":"{\"edits\":[{\"path\":\"implementations/csharp/src/Maxxing/Program.cs\",\"old\":\"if (args is [\\\"--version\\\"])\",\"new\":\"if (args is [\\\"about\\\"])\\n{\\n    Console.WriteLine(\\\"Maxxing runs verified goals.\\\");\\n    return 0;\\n}\\n\\nif (args is [\\\"--version\\\"])\"}]}"}}'
        ;;
    gpt-5.3-codex)
        printf '%s\n' '{"type":"assistant.message","data":{"model":"gpt-5.3-codex","toolRequests":[],"content":"{\"accept\":true,\"reason\":\"The fixture check passed.\"}"}}'
        ;;
    *) exit 2 ;;
esac
SH

cat >"$fixture/shim/git" <<'SH'
#!/bin/sh
set -eu
if [ "$PWD" = "$MAXXING_CRASH_FIXTURE/target.git" ] && [ "${3:-}" = update-ref ] && [ "${4:-}" = refs/heads/main ]; then
    /usr/bin/git "$@"
    printf '%s\n' "$5" >"$MAXXING_CRASH_FIXTURE/ref-advanced"
    # Keep the ref update result away from the queue process until it is killed.
    count=0
    while [ ! -e "$MAXXING_CRASH_FIXTURE/release" ] && [ "$count" -lt 200 ]; do
        /bin/sleep 0.1
        count=$((count + 1))
    done
    touch "$MAXXING_CRASH_FIXTURE/shim-exited"
    exit 0
fi
exec /usr/bin/git "$@"
SH
printf '%s\n' '#!/bin/sh' 'exit 2' >"$fixture/provider/codex"
chmod +x "$fixture/provider/copilot" "$fixture/provider/codex" "$fixture/shim/git"

before=$(git -C "$target" rev-parse refs/heads/main)
env -u OPENAI_API_KEY -u COPILOT_GITHUB_TOKEN MAXXING_CRASH_FIXTURE="$fixture" \
    PATH="$fixture/shim:$fixture/provider:$PATH" \
    dotnet "$program" run-queue "$target" "$fixture/state" "$manifest" >"$fixture/first.log" 2>&1 &
worker=$!
count=0
while [ ! -s "$fixture/ref-advanced" ]; do
    kill -0 "$worker" 2>/dev/null
    test "$count" -lt 900
    /bin/sleep 0.1
    count=$((count + 1))
done

landed=$(cat "$fixture/ref-advanced")
test "$landed" = "$(git -C "$target" rev-parse refs/heads/main)"
test "$before" = "$(git -C "$target" rev-parse "$landed^1")"
kill -KILL "$worker"
status=0
wait "$worker" || status=$?
worker=
test "$status" -eq 137
touch "$fixture/release"
count=0
while [ ! -e "$fixture/shim-exited" ]; do
    test "$count" -lt 100
    /bin/sleep 0.1
    count=$((count + 1))
done
test -z "$(find "$fixture/state/evidence" -name advance.json -print)"

cp "$fixture/state/routing.jsonl" "$fixture/routing-before"
env -u OPENAI_API_KEY -u COPILOT_GITHUB_TOKEN PATH="$fixture/provider:$PATH" \
    dotnet "$program" run-queue "$target" "$fixture/state" "$manifest" >"$fixture/replay.log" 2>&1
grep -Fxq 'goal first-cli-about already-landed' "$fixture/replay.log"
cmp "$fixture/routing-before" "$fixture/state/routing.jsonl"
test "$landed" = "$(git -C "$target" rev-parse refs/heads/main)"
printf '%s\n' 'PASS CSharpQueueAbruptRefAdvanceReplay'

git -C "$target" worktree list --porcelain >"$fixture/worktrees"
if grep -Fq "worktree $fixture/state/candidate-" "$fixture/worktrees"; then
    printf '%s\n' 'Observed an abandoned worktree after replay.'
fi
