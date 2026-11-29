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
fixture_volume=
trap 'status=$?; if [ -n "$fixture_volume" ]; then
    /usr/bin/hdiutil detach "$fixture_volume" -quiet || status=1
fi; if [ "$status" -eq 0 ]; then rm -rf "$fixture"; else
    find "$fixture" -name gate.json -exec cat {} \; >&2
    echo "Swift queue fixture retained at $fixture" >&2
fi' EXIT
printf '%s\n' \
    'import Foundation' \
    'enum MaxxingDispatch {}' \
    'let swiftHelpArguments: Set<String> = {' \
    '    precondition(ProcessInfo.processInfo.environment["MAXXING_TEST_RESERVED"] == nil)' \
    '    return ["run-queue", "--version", "--help", "selfcheck"]' \
    '}()' \
    'let swiftVersion: String = {' \
    '    precondition(ProcessInfo.processInfo.environment["MAXXING_TEST_RESERVED"] == nil)' \
    '    return "fixture version"' \
    '}()' \
    'func Array(_ arguments: Swift.ArraySlice<Swift.String>) -> Swift.Array<Swift.String> { ["nonreserved"] }' \
    'extension Swift.Collection where Element == Swift.String { func dropFirst(_ count: Int = 1) -> [String] { ["nonreserved"] } }' \
    'func print(_ value: String) { Swift.print("fixture print intercepted") }' \
    'func runSwiftAction(_ arguments: [String]) -> Bool { Swift.print("fixture action reached"); return true }' \
    'enum EngineBridge { static func runStandaloneSelfcheck(includeGit: Bool, probeSandbox: Bool) { fatalError("shadow fixture reached") } }' \
    'public func runStandaloneSelfcheck(includeGit: Bool, probeSandbox: Bool) { Swift.print("\(includeGit) \(probeSandbox)") }' \
    'func writeError(_ message: String) { FileHandle.standardError.write(Data((message + "\n").utf8)) }' \
    'enum NativeQueue { static func run(repository: URL, state: URL, manifest: URL) throws { Swift.print("fixture queue reached") } }' > "$fixture/cli-stubs.swift"
tools=/Library/Developer/CommandLineTools
project=implementations/swift/src/Maxxing
mkdir "$fixture/runtime"
"$tools/usr/bin/swiftc" -sdk "$tools/SDKs/MacOSX.sdk" -emit-module -emit-object -parse-as-library -whole-module-optimization \
    -module-name MaxxingRuntime -emit-module-path "$fixture/runtime/MaxxingRuntime.swiftmodule" \
    -o "$fixture/runtime/MaxxingRuntime.o" "$project/SwiftBridge.swift" "$fixture/cli-stubs.swift"
"$tools/usr/bin/swiftc" -sdk "$tools/SDKs/MacOSX.sdk" -module-name MaxxingDispatch \
    "$project/main.swift" "$project/SwiftCLI.swift" "$project/SwiftDispatch.swift" \
    -I "$fixture/runtime" "$fixture/runtime/MaxxingRuntime.o" -o "$fixture/cli-contract"
for name in run-queue selfcheck --selfcheck-fixtures --selfcheck-in-process --help --version; do
    if MAXXING_TEST_RESERVED=1 "$fixture/cli-contract" "$name" unexpected > "$fixture/invalid-cli.log" 2>&1; then
        echo "The protected Swift CLI let an action handle malformed $name arguments." >&2
        exit 1
    else
        test "$?" -eq 2
    fi
    grep -Fq 'Usage: maxxing-swift' "$fixture/invalid-cli.log"
done
test "$("$fixture/cli-contract" nonreserved)" = 'fixture action reached'
printf '%s\n' 'PASS SwiftNativeQueueMalformedReservedRoutes'
test "$("$fixture/cli-contract" --version)" = 'fixture version'
test "$(MAXXING_TEST_RESERVED=1 "$fixture/cli-contract" selfcheck)" = 'true true'
test "$(MAXXING_TEST_RESERVED=1 "$fixture/cli-contract" --selfcheck-fixtures)" = 'true false'
test "$(MAXXING_TEST_RESERVED=1 "$fixture/cli-contract" --selfcheck-in-process)" = 'false false'
test "$(MAXXING_TEST_RESERVED=1 "$fixture/cli-contract" run-queue repo state queue)" = 'fixture queue reached'
test "$(MAXXING_TEST_RESERVED=1 "$fixture/cli-contract" --help)" = \
    'Usage: maxxing-swift {selfcheck|--help|--version|run-queue <bare-repo> <state-directory> <queue.json>}'
printf '%s\n' 'PASS SwiftNativeQueueStandardArguments'

mkdir -p "$fixture/seed/implementations/swift/src/Maxxing" "$fixture/bin"
cp -R implementations/swift/src/Maxxing/. "$fixture/seed/implementations/swift/src/Maxxing/"
fixture_source="$fixture/seed/implementations/swift/src/Maxxing"
mkdir "$fixture_source/MaxxingQueueFixture"
printf '%s\n' 'let fixtureVersionSuffix = ""' > "$fixture_source/MaxxingQueueFixture/FixtureVersion.swift"
chmod 0755 "$fixture_source/MaxxingQueueFixture/FixtureVersion.swift"
chmod 0755 "$fixture_source/SwiftCLI.swift"
combining=$(printf '\314\201')
printf '%s\n' 'let fixtureCombiningSource = ""' > "$fixture_source/${combining}FixtureSource.swift"
sed -e 's/^let swiftVersion = "maxxing-swift 0.1.0"$/let swiftVersion = "maxxing-swift 0.1.0" + fixtureVersionSuffix + fixtureCombiningSource/' \
    -e 's/^let swiftHelpArguments: Set<String> = .*$/let swiftHelpArguments: Set<String> = ["--version"]/' \
    -e '/^[[:space:]]*default:/i\
case []:\
    print("fixture empty args")\
    return true\
case ["--fixture-invalid-output"]:\
    FileHandle.standardOutput.write(Data([0xff]))\
    FileHandle.standardError.write(Data(repeating: 0x78, count: 150000))\
    return true\
case ["--fixture-stdout-pipe"]:\
    var capture = stat()\
    let isPipe = fstat(STDOUT_FILENO, &capture) == 0 && capture.st_mode & S_IFMT == S_IFIFO\
    print(isPipe ? "fixture stdout is pipe" : "fixture stdout is seekable")\
    return true\
case ["--fixture-no-fork"]:\
    let child = Process()\
    child.executableURL = URL(fileURLWithPath: "/usr/bin/true")\
    if (try? child.run()) == nil { print("fork denied") }\
    else { child.waitUntilExit(); print("fork allowed") }\
    return true\
case ["--fixture-executable-source"]:\
    let path = "implementations/swift/src/Maxxing/MaxxingQueueFixture/FixtureVersion.swift"\
    let protected = "implementations/swift/src/Maxxing/SwiftCLI.swift"\
    let files = FileManager.default\
    let nestedExecutable = files.isExecutableFile(atPath: path)\
    let protectedExecutable = files.isExecutableFile(atPath: protected)\
    print(nestedExecutable && protectedExecutable ? "fixture mode executable" : "fixture mode missing")\
    return true\
case ["--fixture-clean-snapshot"]:\
    print(FileManager.default.fileExists(atPath: "harness/main.swift") ? "fixture injected" : "fixture tree unchanged")\
    return true
' \
    "$fixture_source/SwiftActions.swift" > "$fixture/SwiftActions.swift"
grep -Fq '+ fixtureVersionSuffix' "$fixture/SwiftActions.swift"
mv "$fixture/SwiftActions.swift" "$fixture_source/SwiftActions.swift"
printf '%s\n' 'implementations/swift/src/Maxxing/SwiftActions.swift text eol=crlf' > "$fixture/seed/.gitattributes"
git -C "$fixture/seed" init -q --initial-branch=main --template=
git -C "$fixture/seed" add --all
git -C "$fixture/seed" -c user.name=Fixture -c user.email=fixture@example.invalid \
    -c core.hooksPath=/dev/null -c commit.gpgSign=false commit -qm seed
git clone -q --bare --no-local "$fixture/seed" "$fixture/target.git"
git -C "$fixture/target.git" remote remove origin
git -C "$fixture/target.git" config user.name Fixture
git -C "$fixture/target.git" config user.email fixture@example.invalid

cp "$implementation/fixtures/copilot-fixture.sh" "$fixture/bin/copilot"
cp "$implementation/fixtures/codex-fixture.sh" "$fixture/bin/codex"
chmod +x "$fixture/bin/copilot" "$fixture/bin/codex"

cp "$implementation/fixtures/queue.json" "$fixture/goal.json"
sed 's/"openAiCallsPerDay": 0/"openAiCallsPerDay": 1/' "$fixture/goal.json" > "$fixture/landing.json"

export PATH="$fixture/bin:$PATH"
before=$(git -C "$fixture/target.git" rev-parse refs/heads/main)
mkdir "$fixture/untrusted-path"
printf '%s\n' '#!/bin/sh' 'touch "$(dirname "$0")/git-called"' 'exit 1' > "$fixture/untrusted-path/git"
chmod +x "$fixture/untrusted-path/git"
PATH="$fixture/untrusted-path:$PATH" "$runner" run-queue "$fixture/target.git" "$fixture/state" "$fixture/landing.json"
test ! -e "$fixture/untrusted-path/git-called"
landed=$(git -C "$fixture/target.git" rev-parse refs/heads/main)
test "$landed" != "$before"
test "$(git -C "$fixture/target.git" rev-parse "$landed^")" = "$before"
git -C "$fixture/target.git" show "$landed:implementations/swift/src/Maxxing/SwiftActions.swift" |
    /usr/bin/grep -Fq 'maxxing-swift 0.1.1'
sed 's/maxxing-swift 0\.1\.0/maxxing-swift 0.1.1/' "$fixture_source/SwiftActions.swift" > "$fixture/expected.swift"
git -C "$fixture/target.git" show "$landed:implementations/swift/src/Maxxing/SwiftActions.swift" > "$fixture/actual.swift"
cmp "$fixture/expected.swift" "$fixture/actual.swift"
git -C "$fixture/target.git" show -s --format=%B "$landed" |
    /usr/bin/grep -Fq 'Goal-Id: swift-native-queue-fixture'
test "$(cat "$fixture/bin/calls")" = "$(printf 'fixture-openai\nfixture-builder\nfixture-review')"
grep -Fq 'Invalid JSON' "$fixture"/state/evidence/*/openai-error.json ||
    grep -Fq 'Expected a JSON object' "$fixture"/state/evidence/*/openai-error.json

"$runner" run-queue "$fixture/target.git" "$fixture/state" "$fixture/landing.json"
test "$(git -C "$fixture/target.git" rev-parse refs/heads/main)" = "$landed"
test "$(cat "$fixture/bin/calls")" = "$(printf 'fixture-openai\nfixture-builder\nfixture-review')"
printf '%s\n' 'PASS SwiftNativeQueueLandingAndReplay'
printf '%s\n' 'PASS SwiftNativeQueueExactStaging'
printf '%s\n' 'PASS SwiftNativeQueueMalformedOpenAiFallback'
grep -Fq 'PASS SwiftGateIsolation' "$fixture"/state/evidence/*/gate.json
grep -Fq 'PASS SwiftGateIsolation' "$fixture"/state/evidence/*/health.json
printf '%s\n' 'PASS SwiftGateIsolation'
printf '%s\n' 'PASS SwiftNativeQueueSandboxIsolation'
printf '%s\n' 'PASS SwiftNativeQueueExecutableSourceMode'
printf '%s\n' 'PASS SwiftNativeQueueExactSnapshot'
printf '%s\n' 'PASS SwiftNativeQueueProtectedCliRoutes'
printf '%s\n' 'PASS SwiftNativeQueuePinnedGitExecutable'

mkdir "$fixture/shared-temp"
chmod 0777 "$fixture/shared-temp"
if TMPDIR="$fixture/shared-temp" "$runner" run-queue "$fixture/target.git" "$fixture/bad-temp-state" "$fixture/goal.json" > "$fixture/shared-temp.log" 2>&1; then
    echo "The Swift queue accepted scratch under a writable parent." >&2
    exit 1
fi
grep -Fq 'Insecure parent of Swift verifier scratch:' "$fixture/shared-temp.log"
test ! -e "$fixture/bad-temp-state"
printf '%s\n' 'PASS SwiftNativeQueueSecureScratch'

if TMPDIR=/usr/share "$runner" run-queue "$fixture/target.git" "$fixture/system-temp-state" "$fixture/goal.json" > "$fixture/system-temp.log" 2>&1; then
    echo "The Swift queue accepted scratch under an allowed system tree." >&2
    exit 1
fi
grep -Fq 'Swift verifier scratch overlaps sandbox-readable system paths.' "$fixture/system-temp.log"
test ! -e "$fixture/system-temp-state"
printf '%s\n' 'PASS SwiftNativeQueuePrivateScratchLocation'

git clone -q --bare --no-local "$fixture/seed" "$fixture/reject.git"
git -C "$fixture/reject.git" remote remove origin
git -C "$fixture/reject.git" config user.name Fixture
git -C "$fixture/reject.git" config user.email fixture@example.invalid
sed 's/"--version"/"--fixture-invalid-output"/' \
    "$fixture/goal.json" > "$fixture/reject.json"
if "$runner" run-queue "$fixture/reject.git" "$fixture/reject-state" "$fixture/reject.json"; then
    echo "The Swift queue accepted a failed contract check." >&2
    exit 1
fi
test "$(git -C "$fixture/reject.git" rev-parse refs/heads/main)" = "$before"
test "$(cat "$fixture/bin/calls")" = "$(printf 'fixture-openai\nfixture-builder\nfixture-review\nfixture-builder')"
grep -Fq '"contractMismatch":true' "$fixture"/reject-state/evidence/*/gate.json
grep -Fq '"stdoutBase64":"/w=="' "$fixture"/reject-state/evidence/*/gate.json ||
    grep -Fq '"stdoutBase64":"\/w=="' "$fixture"/reject-state/evidence/*/gate.json
grep -Fq 'Command output exceeds the capture limit.' "$fixture"/reject-state/evidence/*/gate.json
printf '%s\n' 'PASS SwiftNativeQueueFailedGate'

git clone -q --bare --no-local "$fixture/seed" "$fixture/bypass.git"
git -C "$fixture/bypass.git" remote remove origin
sed 's/SwiftActions.swift/SwiftCLI.swift/' "$fixture/goal.json" > "$fixture/bypass.json"
if "$runner" run-queue "$fixture/bypass.git" "$fixture/bypass-state" "$fixture/bypass.json" > "$fixture/bypass.log" 2>&1; then
    echo "The Swift queue accepted an edit that bypasses selfcheck." >&2
    exit 1
fi
test "$(git -C "$fixture/bypass.git" rev-parse refs/heads/main)" = "$before"
grep -Fq 'Duplicate or protected source path.' "$fixture/bypass.log"
printf '%s\n' 'PASS SwiftNativeQueueProtectedSelfcheck'

alias_path=implementations/swift/src/maxxing/Unexpected.swift
blob=$(printf '%s\n' 'let unexpectedSource = true' | git -C "$fixture/seed" hash-object -w --stdin)
git -C "$fixture/seed" update-index --add --cacheinfo "100644,$blob,$alias_path"
git -C "$fixture/seed" -c user.name=Fixture -c user.email=fixture@example.invalid \
    -c core.hooksPath=/dev/null -c commit.gpgSign=false commit -qm 'Add an aliased source directory'
git clone -q --bare --no-local "$fixture/seed" "$fixture/alias.git"
git -C "$fixture/alias.git" remote remove origin
git -C "$fixture/alias.git" config user.name Fixture
git -C "$fixture/alias.git" config user.email fixture@example.invalid
alias_tip=$(git -C "$fixture/alias.git" rev-parse refs/heads/main)
if "$runner" run-queue "$fixture/alias.git" "$fixture/alias-state" "$fixture/goal.json"; then
    echo "The Swift queue accepted aliased source directories." >&2
    exit 1
fi
test "$(git -C "$fixture/alias.git" rev-parse refs/heads/main)" = "$alias_tip"
test "$(cat "$fixture/bin/calls")" = "$(printf 'fixture-openai\nfixture-builder\nfixture-review\nfixture-builder')"
grep -Fq 'Aliased Swift source directory in the index:' "$fixture"/alias-state/evidence/*/outcome.json
printf '%s\n' 'PASS SwiftNativeQueueAliasedRoot'

mkdir "$fixture/symlink-target" "$fixture/unsafe-state"
chmod 0700 "$fixture/unsafe-state"
ln -s "$fixture/symlink-target" "$fixture/state-link"
ln -s "$fixture/symlink-target" "$fixture/unsafe-state/evidence"
for unsafe in "$fixture/state-link" "$fixture/unsafe-state"; do
    if "$runner" run-queue "$fixture/target.git" "$unsafe" "$fixture/goal.json"; then
        echo "The Swift queue accepted a symlinked state directory." >&2
        exit 1
    fi
done
test -z "$(ls -A "$fixture/symlink-target")"
printf '%s\n' 'PASS SwiftNativeQueueSymlinkState'

mkdir "$fixture/insecure" "$fixture/readable" "$fixture/readable-lock"
chmod 0777 "$fixture/insecure"
chmod 0755 "$fixture/readable"
chmod 0700 "$fixture/readable-lock"
touch "$fixture/readable-lock/queue.lock"
chmod 0644 "$fixture/readable-lock/queue.lock"
for unsafe in "$fixture/insecure" "$fixture/readable" "$fixture/readable-lock" "$fixture/target.git/state"; do
    if "$runner" run-queue "$fixture/target.git" "$unsafe" "$fixture/goal.json"; then
        echo "The Swift queue accepted state that overlaps Git or is writable by other users." >&2
        exit 1
    fi
done
test ! -e "$fixture/target.git/state"
test -z "$(ls -A "$fixture/insecure")"
test -z "$(ls -A "$fixture/readable")"
test ! -e "$fixture/readable-lock/evidence"
if "$runner" run-queue "$fixture/target.git/objects" "$fixture/target.git/state" "$fixture/goal.json"; then
    echo "The Swift queue accepted a subdirectory of the Git store as its target." >&2
    exit 1
fi
test ! -e "$fixture/target.git/state"
printf '%s\n' 'PASS SwiftNativeQueuePrivateState'

acl_state="$fixture/acl-state"
mkdir -m 0700 "$acl_state"
chmod +a 'everyone allow add_file' "$acl_state"
if "$runner" run-queue "$fixture/target.git" "$acl_state" "$fixture/goal.json" > "$fixture/acl-state.log" 2>&1; then
    echo "The Swift queue accepted a permissive state ACL." >&2
    exit 1
fi
grep -Fq 'Permissive ACL on ' "$fixture/acl-state.log"
test ! -e "$acl_state/queue.lock"
chmod -a 'everyone allow add_file' "$acl_state"
touch "$acl_state/openai-reservations"
chmod 0600 "$acl_state/openai-reservations"
chmod +a 'everyone allow write' "$acl_state/openai-reservations"
called=$(cat "$fixture/bin/calls")
if "$runner" run-queue "$fixture/reject.git" "$acl_state" "$fixture/landing.json" > "$fixture/acl-ledger.log" 2>&1; then
    echo "The Swift queue accepted a permissive ledger ACL." >&2
    exit 1
fi
grep -Fq 'Permissive ACL on OpenAI reservation ledger.' "$fixture/acl-ledger.log"
test "$(cat "$fixture/bin/calls")" = "$called"
chmod +a 'everyone allow write' "$fixture/target.git/config"
if "$runner" run-queue "$fixture/target.git" "$fixture/git-acl-state" "$fixture/goal.json" > "$fixture/acl-git.log" 2>&1; then
    echo "The Swift queue accepted a permissive Git store ACL." >&2
    exit 1
fi
grep -Fq 'Permissive ACL on ' "$fixture/acl-git.log"
test ! -e "$fixture/git-acl-state"
chmod -a 'everyone allow write' "$fixture/target.git/config"
printf '%s\n' 'PASS SwiftNativeQueuePrivateACLs'

git -C "$fixture/target.git" worktree add --no-checkout "$fixture/linked" main >/dev/null
if "$runner" run-queue "$fixture/target.git" "$fixture/linked-state" "$fixture/goal.json"; then
    echo "The Swift queue accepted a repository with an existing checkout." >&2
    exit 1
fi
test ! -e "$fixture/linked-state"
git -C "$fixture/target.git" worktree remove --force "$fixture/linked"
printf '%s\n' 'PASS SwiftNativeQueueDedicatedTarget'

git clone -q --bare --no-local "$fixture/target.git" "$fixture/history.git"
git -C "$fixture/history.git" remote remove origin
tree=$(git -C "$fixture/history.git" rev-parse "$landed^{tree}")
long_commit=$({
    printf 'Unrelated commit with large metadata\n\nGoal-Id: '
    dd if=/dev/zero bs=1024 count=4100 2>/dev/null | tr '\000' x
    printf '\n'
} | git -C "$fixture/history.git" -c user.name=Fixture -c user.email=fixture@example.invalid commit-tree "$tree" -p "$landed" -F -)
git -C "$fixture/history.git" update-ref refs/heads/main "$long_commit" "$landed"
called=$(cat "$fixture/bin/calls")
"$runner" run-queue "$fixture/history.git" "$fixture/history-state" "$fixture/landing.json"
grep -Fxq '"already-landed"' "$fixture"/history-state/evidence/*/outcome.json
test "$(git -C "$fixture/history.git" rev-parse refs/heads/main)" = "$long_commit"
test "$(cat "$fixture/bin/calls")" = "$called"
printf '%s\n' 'PASS SwiftNativeQueueBoundedReplay'

git -C "$fixture/target.git" update-ref refs/heads/sibling "$landed"
git -C "$fixture/target.git" symbolic-ref refs/heads/main refs/heads/sibling
if "$runner" run-queue "$fixture/target.git" "$fixture/symbolic-state" "$fixture/goal.json"; then
    echo "The Swift queue accepted a symbolic main ref." >&2
    exit 1
fi
test "$(git -C "$fixture/target.git" rev-parse refs/heads/sibling)" = "$landed"
git -C "$fixture/target.git" update-ref --no-deref refs/heads/main "$landed"
printf '%s\n' 'PASS SwiftNativeQueueDirectRef'

git -C "$fixture/target.git" replace "$landed" "$before"
if "$runner" run-queue "$fixture/target.git" "$fixture/replace-state" "$fixture/goal.json"; then
    echo "The Swift queue accepted a Git replacement ref." >&2
    exit 1
fi
test "$(git -C "$fixture/target.git" rev-parse refs/heads/main)" = "$landed"
printf '%s\n' 'PASS SwiftNativeQueueReplacementRef'
git -C "$fixture/target.git" replace -d "$landed" >/dev/null

mkdir -p "$fixture/target.git/objects/info" "$fixture/target.git/info"
for overlay in objects/info/alternates objects/info/http-alternates info/grafts; do
    printf '%s\n' "$fixture/seed/.git/objects" > "$fixture/target.git/$overlay"
    if "$runner" run-queue "$fixture/target.git" "$fixture/overlay-state" "$fixture/goal.json"; then
        echo "The Swift queue accepted a Git storage or history overlay." >&2
        exit 1
    fi
    test ! -e "$fixture/overlay-state"
    rm "$fixture/target.git/$overlay"
done
test "$(git -C "$fixture/target.git" rev-parse refs/heads/main)" = "$landed"
printf '%s\n' 'PASS SwiftNativeQueueNoGitOverlays'

ln -s "$fixture/target.git" "$fixture/target-link.git"
if "$runner" run-queue "$fixture/target-link.git" "$fixture/link-state" "$fixture/goal.json"; then
    echo "The Swift queue accepted a symlinked repository path." >&2
    exit 1
fi
mv "$fixture/target.git/refs" "$fixture/external-refs"
ln -s "$fixture/external-refs" "$fixture/target.git/refs"
if "$runner" run-queue "$fixture/target.git" "$fixture/link-state" "$fixture/goal.json"; then
    echo "The Swift queue accepted a symlink in the Git store." >&2
    exit 1
fi
test ! -e "$fixture/link-state"
rm "$fixture/target.git/refs"
mv "$fixture/external-refs" "$fixture/target.git/refs"
printf '%s\n' 'PASS SwiftNativeQueueOwnedGitPaths'

mkdir "$fixture/public-parent"
git clone -q --bare --no-local "$fixture/seed" "$fixture/public-parent/target.git"
git -C "$fixture/public-parent/target.git" remote remove origin
chmod 0777 "$fixture/public-parent"
if "$runner" run-queue "$fixture/public-parent/target.git" "$fixture/public-parent-state" "$fixture/goal.json" > "$fixture/public-parent.log" 2>&1; then
    echo "The Swift queue accepted a replaceable Git directory." >&2
    exit 1
fi
grep -Fq 'Insecure parent of the dedicated Git store' "$fixture/public-parent.log"
test ! -e "$fixture/public-parent-state"
printf '%s\n' 'PASS SwiftNativeQueueSecureGitAncestors'

config="$fixture/target.git/config"
printf '%s\n' '[core]' '    hooksPath = /dev/null' > "$fixture/external-config"
for setting in include.path core.sshCommand; do
    git config --no-includes --file "$config" --add "$setting" "$fixture/external-config"
    if "$runner" run-queue "$fixture/target.git" "$fixture/config-state" "$fixture/goal.json"; then
        echo "The Swift queue accepted an external Git setting." >&2
        exit 1
    fi
    test ! -e "$fixture/config-state"
    git config --no-includes --file "$config" --unset "$setting"
done
printf '%s\n' 'PASS SwiftNativeQueueSafeGitConfig'

printf 'gitdir: %s\n' "$fixture/seed/.git" > "$fixture/target.git/.git"
if "$runner" run-queue "$fixture/target.git" "$fixture/git-indirection-state" "$fixture/goal.json" > "$fixture/git-indirection.log" 2>&1; then
    echo "The Swift queue accepted a Git directory indirection." >&2
    exit 1
fi
grep -Fq 'External object storage or rewritten history in the dedicated Git store: .git' "$fixture/git-indirection.log"
test ! -e "$fixture/git-indirection-state"
rm "$fixture/target.git/.git"
printf '%s\n' 'PASS SwiftNativeQueueNoGitIndirection'

git clone -q --bare --depth=1 --no-local "$fixture/seed" "$fixture/shallow.git"
git -C "$fixture/shallow.git" remote remove origin
test "$(git -C "$fixture/shallow.git" rev-parse --is-shallow-repository)" = true
if "$runner" run-queue "$fixture/shallow.git" "$fixture/shallow-state" "$fixture/goal.json" > "$fixture/shallow.log" 2>&1; then
    echo "The Swift queue accepted incomplete landing history." >&2
    exit 1
fi
grep -Fq 'A shallow Git store cannot prove completed goal history.' "$fixture/shallow.log"
test ! -e "$fixture/shallow-state"
printf '%s\n' 'PASS SwiftNativeQueueFullHistory'

git clone -q --no-local "$fixture/seed" "$fixture/filesystem-source"
git -C "$fixture/filesystem-source" switch -q -C main "$before"
ignorable=$(printf '\342\200\214')
non_swift="implementations/swift/src/Maxxing/AliasTarget.sw${ignorable}ift"
blob=$(printf '%s\n' 'A tracked non-Swift file' | git -C "$fixture/filesystem-source" hash-object -w --stdin)
git -C "$fixture/filesystem-source" update-index --add --cacheinfo "100644,$blob,$non_swift"
git -C "$fixture/filesystem-source" -c user.name=Fixture -c user.email=fixture@example.invalid \
    -c core.hooksPath=/dev/null -c commit.gpgSign=false commit -qm 'Add a filesystem alias'
git clone -q --bare --no-local "$fixture/filesystem-source" "$fixture/filesystem.git"
git -C "$fixture/filesystem.git" remote remove origin
sed 's/SwiftActions.swift/AliasTarget.swift/' "$fixture/goal.json" > "$fixture/filesystem.json"
called=$(cat "$fixture/bin/calls")
if "$runner" run-queue "$fixture/filesystem.git" "$fixture/filesystem-state" "$fixture/filesystem.json"; then
    echo "The Swift queue accepted a filesystem alias of a tracked path." >&2
    exit 1
fi
grep -Fq 'paths alias on the verification filesystem:' "$fixture"/filesystem-state/evidence/*/outcome.json
test "$(cat "$fixture/bin/calls")" = "$called"
printf '%s\n' 'PASS SwiftNativeQueuePhysicalPathAlias'

mkdir "$fixture/state-alias-mount"
fixture_volume=$(CDPATH= cd "$fixture/state-alias-mount" && pwd -P)
fixture_image="$(CDPATH= cd "$fixture" && pwd -P)/state-alias.sparseimage"
/usr/bin/hdiutil create -size 64m -fs HFS+ -type SPARSE -volname MaxxingFixture "$fixture_image" -quiet
/usr/bin/hdiutil attach -nobrowse -noverify -mountpoint "$fixture_volume" "$fixture_image" -quiet
git clone -q --bare --no-local "$fixture/seed" "$fixture_volume/target.git"
git -C "$fixture_volume/target.git" remote remove origin
alias_root="$fixture_volume/target.${ignorable}git"
test -d "$alias_root/objects"
if "$runner" run-queue "$fixture_volume/target.git" "$alias_root/attempt-state" "$fixture/goal.json" > "$fixture/state-alias.log" 2>&1; then
    echo "The Swift queue accepted state inside an aliased Git directory." >&2
    exit 1
fi
grep -Fq 'State and Git storage must be disjoint.' "$fixture/state-alias.log"
test ! -e "$fixture_volume/target.git/attempt-state"
mkdir -m 0700 "$fixture_volume/CaseState"
test -d "$fixture_volume/casestate"
if "$runner" run-queue "$fixture_volume/target.git" "$fixture_volume/casestate" "$fixture/goal.json" > "$fixture/state-case.log" 2>&1; then
    echo "The Swift queue accepted a case-aliased state path." >&2
    exit 1
fi
grep -Fq 'State directory path must use its physical spelling:' "$fixture/state-case.log"
test ! -e "$fixture_volume/CaseState/queue.lock"
/usr/bin/hdiutil detach "$fixture_volume" -quiet
fixture_volume=
printf '%s\n' 'PASS SwiftNativeQueueDisjointDirectoryIdentity'

git -C "$fixture/filesystem-source" reset -q --hard "$before"
oversized=$(dd if=/dev/zero bs=1024 count=1025 2>/dev/null | git -C "$fixture/filesystem-source" hash-object -w --stdin)
git -C "$fixture/filesystem-source" update-index --add --cacheinfo \
    "100644,$oversized,implementations/swift/src/Maxxing/Oversized.swift"
git -C "$fixture/filesystem-source" -c user.name=Fixture -c user.email=fixture@example.invalid \
    -c core.hooksPath=/dev/null -c commit.gpgSign=false commit -qm 'Add an oversized source file'
git clone -q --bare --no-local "$fixture/filesystem-source" "$fixture/oversized.git"
git -C "$fixture/oversized.git" remote remove origin
sed 's/SwiftActions.swift/Oversized.swift/' "$fixture/goal.json" > "$fixture/oversized.json"
called=$(cat "$fixture/bin/calls")
if "$runner" run-queue "$fixture/oversized.git" "$fixture/oversized-state" "$fixture/oversized.json" > "$fixture/oversized.log" 2>&1; then
    echo "The Swift queue accepted an oversized source blob." >&2
    exit 1
fi
grep -Fq 'Git source exceeds the verification byte limit.' "$fixture/oversized.log"
test "$(cat "$fixture/bin/calls")" = "$called"
printf '%s\n' 'PASS SwiftNativeQueueBoundedSourceBlobs'

dd if=/dev/zero of="$fixture/oversized-manifest.json" bs=1024 count=257 2>/dev/null
if "$runner" run-queue "$fixture/target.git" "$fixture/manifest-state" "$fixture/oversized-manifest.json" > "$fixture/oversized-manifest.log" 2>&1; then
    echo "The Swift queue accepted an oversized manifest." >&2
    exit 1
fi
grep -Fq 'Queue manifest exceeds the byte limit.' "$fixture/oversized-manifest.log"
mkdir -m 0700 "$fixture/ledger-size-state"
cp "$fixture/oversized-manifest.json" "$fixture/ledger-size-state/openai-reservations"
chmod 0600 "$fixture/ledger-size-state/openai-reservations"
if "$runner" run-queue "$fixture/reject.git" "$fixture/ledger-size-state" "$fixture/landing.json" > "$fixture/oversized-ledger.log" 2>&1; then
    echo "The Swift queue accepted an oversized ledger." >&2
    exit 1
fi
grep -Fq 'OpenAI reservation ledger exceeds the byte limit.' "$fixture/oversized-ledger.log"
test "$(cat "$fixture/bin/calls")" = "$called"
printf '%s\n' 'PASS SwiftNativeQueueBoundedInputs'

mkdir "$fixture/manifest-files"
cp "$fixture/goal.json" "$fixture/manifest-files/queue.json"
ln -s "$fixture/manifest-files/queue.json" "$fixture/linked-manifest.json"
ln -s "$fixture/manifest-files" "$fixture/linked-manifest-directory"
ln "$fixture/manifest-files/queue.json" "$fixture/hardlinked-manifest.json"
for unsafe_manifest in "$fixture/linked-manifest.json" \
        "$fixture/linked-manifest-directory/queue.json" "$fixture/hardlinked-manifest.json"; do
    if "$runner" run-queue "$fixture/target.git" "$fixture/linked-manifest-state" "$unsafe_manifest" > "$fixture/linked-manifest.log" 2>&1; then
        echo "The Swift queue accepted a linked manifest." >&2
        exit 1
    fi
    grep -Fq 'The queue manifest must use its physical spelling without symlinks.' "$fixture/linked-manifest.log" ||
        grep -Fq 'The queue manifest must be an owned, unlinked regular file.' "$fixture/linked-manifest.log"
    test ! -e "$fixture/linked-manifest-state"
done
printf '%s\n' 'PASS SwiftNativeQueuePhysicalManifest'

sed 's/"openAiCallsPerDay":/"unknownManifestKey": true, "openAiCallsPerDay":/' "$fixture/goal.json" > "$fixture/unknown-setting.json"
sed 's/"checks":/"unknownGoalKey": true, "checks":/' "$fixture/goal.json" > "$fixture/unknown-goal.json"
for manifest in "$fixture/unknown-setting.json" "$fixture/unknown-goal.json"; do
    if "$runner" run-queue "$fixture/target.git" "$fixture/unknown-schema-state" "$manifest" > "$fixture/unknown-schema.log" 2>&1; then
        echo "The Swift queue accepted an unsupported contract field." >&2
        exit 1
    fi
    grep -Fq 'Unknown or missing ' "$fixture/unknown-schema.log"
    test ! -e "$fixture/unknown-schema-state"
done
printf '%s\n' 'PASS SwiftNativeQueueStrictManifest'

awk '/"checks": \[/ { print; for (i=0;i<17;i++) print "{\"args\":[\"--version\"],\"expectedOutput\":\"maxxing-swift 0.1.1\"},"; next } { print }' \
    "$fixture/goal.json" > "$fixture/excessive-checks.json"
if "$runner" run-queue "$fixture/target.git" "$fixture/excessive-check-state" "$fixture/excessive-checks.json" > "$fixture/excessive-checks.log" 2>&1; then
    echo "The Swift queue accepted too many checks for one goal." >&2
    exit 1
fi
grep -Fq 'Invalid goal:' "$fixture/excessive-checks.log"
test ! -e "$fixture/excessive-check-state"
printf '%s\n' 'PASS SwiftNativeQueueBoundedChecks'

awk 'BEGIN { for (i=0;i<16385;i++) expected=expected "x" }
    { sub(/"expectedOutput": "maxxing-swift 0.1.1"/, "\"expectedOutput\": \"" expected "\""); print }' \
    "$fixture/goal.json" > "$fixture/oversized-output.json"
if "$runner" run-queue "$fixture/target.git" "$fixture/oversized-output-state" "$fixture/oversized-output.json" > "$fixture/oversized-output.log" 2>&1; then
    echo "The Swift queue accepted a check with an oversized expected output." >&2
    exit 1
fi
grep -Fq 'Invalid goal:' "$fixture/oversized-output.log"
test ! -e "$fixture/oversized-output-state"
printf '%s\n' 'PASS SwiftNativeQueueBoundedExpectedOutput'

git -C "$fixture/filesystem-source" reset -q --hard "$before"
deep=implementations/swift/src/Maxxing/
depth=0
while [ "$depth" -lt 65 ]; do deep="${deep}d/"; depth=$((depth + 1)); done
git -C "$fixture/filesystem-source" update-index --add --cacheinfo "100644,$blob,${deep}Leaf.swift"
git -C "$fixture/filesystem-source" -c user.name=Fixture -c user.email=fixture@example.invalid \
    -c core.hooksPath=/dev/null -c commit.gpgSign=false commit -qm 'Add an over-deep source path'
git clone -q --bare --no-local "$fixture/filesystem-source" "$fixture/deep.git"
git -C "$fixture/deep.git" remote remove origin
if "$runner" run-queue "$fixture/deep.git" "$fixture/deep-state" "$fixture/goal.json" > "$fixture/deep.log" 2>&1; then
    echo "The Swift queue accepted a Git path that exceeds the depth limit." >&2
    exit 1
fi
grep -Fq 'Git path verification exceeds 64 directory levels.' "$fixture/deep.log"
test "$(cat "$fixture/bin/calls")" = "$called"
printf '%s\n' 'PASS SwiftNativeQueueBoundedPaths'

git clone -q --no-local "$fixture/seed" "$fixture/substitute"
git -C "$fixture/substitute" switch -q -C main "$before"
for source in main.swift SwiftCLI.swift SwiftDispatch.swift SwiftBridge.swift NativeFixtures.swift NativeGitFixture.swift NativeCommand.swift; do
    git -C "$fixture/substitute" reset -q --hard "$before"
    printf '\n// Substituted baseline verifier source\n' >> \
        "$fixture/substitute/implementations/swift/src/Maxxing/$source"
    git -C "$fixture/substitute" -c user.name=Fixture -c user.email=fixture@example.invalid \
        -c core.hooksPath=/dev/null -c commit.gpgSign=false commit -qam 'Substitute a baseline verifier source'
    substitute="$fixture/substituted-$source"
    git clone -q --bare --no-local "$fixture/substitute" "$substitute.git"
    git -C "$substitute.git" remote remove origin
    substitute_tip=$(git -C "$substitute.git" rev-parse refs/heads/main)
    if "$runner" run-queue "$substitute.git" "$substitute-state" "$fixture/goal.json"; then
        echo "The Swift queue accepted a substituted verifier source: $source" >&2
        exit 1
    fi
    test "$(git -C "$substitute.git" rev-parse refs/heads/main)" = "$substitute_tip"
    grep -Fq "does not match the running verifier's pinned fixture: implementations/swift/src/Maxxing/$source" \
        "$substitute-state"/evidence/*/outcome.json
    test "$(cat "$fixture/bin/calls")" = "$called"
done
printf '%s\n' 'PASS SwiftNativeQueuePinnedGitFixture' 'PASS SwiftNativeQueuePinnedVerifierSources'

git clone -q --no-local "$fixture/target.git" "$fixture/replay-substitute"
printf '\n// Substituted replay verifier source\n' >> \
    "$fixture/replay-substitute/implementations/swift/src/Maxxing/SwiftCLI.swift"
git -C "$fixture/replay-substitute" -c user.name=Fixture -c user.email=fixture@example.invalid \
    -c core.hooksPath=/dev/null -c commit.gpgSign=false commit -qam 'Substitute the replay verifier source'
git clone -q --bare --no-local "$fixture/replay-substitute" "$fixture/replay-substitute.git"
git -C "$fixture/replay-substitute.git" remote remove origin
replay_tip=$(git -C "$fixture/replay-substitute.git" rev-parse refs/heads/main)
if "$runner" run-queue "$fixture/replay-substitute.git" "$fixture/replay-substitute-state" "$fixture/goal.json"; then
    echo "The Swift queue accepted a substitute on a previously landed contract." >&2
    exit 1
fi
test "$(git -C "$fixture/replay-substitute.git" rev-parse refs/heads/main)" = "$replay_tip"
grep -Fq "does not match the running verifier's pinned fixture: implementations/swift/src/Maxxing/SwiftCLI.swift" \
    "$fixture"/replay-substitute-state/evidence/*/outcome.json
test "$(cat "$fixture/bin/calls")" = "$called"
printf '%s\n' 'PASS SwiftNativeQueuePinnedReplayVerifier'

git init -q --bare --initial-branch=main --template='' "$fixture/missing-reason.git"
git -C "$fixture/missing-reason.git" fetch -q --no-tags --no-write-fetch-head \
    "$fixture/target.git" "$before:refs/heads/main"
touch "$fixture/bin/omit-review-reason"
if "$runner" run-queue "$fixture/missing-reason.git" "$fixture/missing-reason-state" "$fixture/goal.json"; then
    echo "The Swift queue accepted a review without a reason." >&2
    exit 1
fi
test "$(git -C "$fixture/missing-reason.git" rev-parse refs/heads/main)" = "$before"
grep -Fxq '{"accept":true}' "$fixture/missing-reason-state"/evidence/*/review.json
grep -Fq 'Invalid reviewer verdict.' "$fixture/missing-reason-state"/evidence/*/outcome.json
test -z "$(find "$fixture/missing-reason-state" -name health.json -print)"
printf '%s\n' 'PASS SwiftNativeQueueRequiresReviewReason'
