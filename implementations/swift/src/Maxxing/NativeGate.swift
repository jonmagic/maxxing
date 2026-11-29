import Foundation
#if os(macOS)
import CryptoKit
import Darwin

extension NativeQueue {
    private static let sandbox = """
        (version 1)
        (deny default)
        (allow sysctl-read)
        (if (string=? (param "FORK") "1") (allow process-fork))
        (allow process-info* signal (target same-sandbox))
        (allow mach-lookup (global-name "com.apple.system.logger"))
        (if (string=? (param "COMPILE") "1") (allow file-read-metadata))
        (allow file-read* (literal "/") (subpath "/usr/bin") (subpath "/usr/lib") (subpath "/usr/libexec")
          (subpath "/usr/share") (subpath "/bin") (literal "/System") (subpath "/System/Library")
          (subpath "/Library/Developer/CommandLineTools") (subpath "/Library/Apple")
          (literal "/Applications/Xcode.app/Contents/Developer") (subpath "/Applications/Xcode.app/Contents/Developer/usr")
          (literal "/private/etc/passwd") (literal "/private/etc/group") (literal "/private/etc/localtime")
          (subpath (param "READ")) (subpath (param "WRITE"))
          (literal (param "BINARY")) (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom"))
        (allow file-write* (subpath (param "WRITE")) (literal "/dev/null"))
        """

    private static func ancestorMetadata(for paths: [String]) -> (parameters: [String], rules: String) {
        var ancestors = Set<String>()
        for path in paths {
            var parent = URL(fileURLWithPath: path).deletingLastPathComponent()
            while parent.path != "/" {
                ancestors.insert(parent.path)
                parent.deleteLastPathComponent()
            }
        }
        var parameters: [String] = []
        var filters: [String] = []
        for (index, path) in ancestors.sorted().enumerated() {
            let name = "PARENT_\(index)"
            parameters += ["-D", name + "=" + path]
            filters.append("(literal (param \"\(name)\"))")
        }
        return (parameters, "\n(allow file-read-metadata " + filters.joined(separator: " ") + ")")
    }

    static func verify(_ repository: URL, state: URL, tree: String, selfcheckBase: String, checks: [Check], evidence: URL, name: String) throws -> [GateResult] {
        var results: [GateResult] = []
        do {
            try gate(repository, state: state, revision: tree, selfcheckBase: selfcheckBase, checks: checks, results: &results)
        } catch {
            try save(results, name, evidence)
            try save(error.localizedDescription, name + "-error", evidence)
            throw error
        }
        try save(results, name, evidence)
        guard let last = results.last, last.exitCode == 0, !last.contractMismatch else {
            throw Failure("\(name) failed; see \(name).json.")
        }
        return results
    }

    static func stdoutMatches(_ actual: String, expected: String) -> Bool {
        let bytes = Array(actual.utf8)
        if bytes.elementsEqual(expected.utf8) { return true }
        guard expected.utf8.last != 10, expected.utf8.last != 13, bytes.last == 10 else { return false }
        if bytes.dropLast().elementsEqual(expected.utf8) { return true }
        return bytes.dropLast().last == 13 && bytes.dropLast(2).elementsEqual(expected.utf8)
    }

    private static let rubyRoot = "implementations/ruby/src/Maxxing"
    private static let rubyInterpreter = "/usr/bin/ruby"
    private static let rubyGit = "/Library/Developer/CommandLineTools/usr/bin/git"

    private static func pathComponents<S: StringProtocol>(_ path: S) -> [String] {
        path.utf8.split(separator: 0x2F, omittingEmptySubsequences: false)
            .map { String(decoding: $0, as: UTF8.self) }
    }

    static func indexedSwiftSources(_ index: String) throws -> [String] {
        try indexedSources(index, under: project, suffix: ".swift", language: "Swift")
    }

    static func indexedRubySources(_ index: String) throws -> [String] {
        try indexedSources(index, under: rubyRoot, suffix: ".rb", language: "Ruby")
    }

    private static func indexedSources(_ index: String, under directory: String, suffix: String,
                                       language: String) throws -> [String] {
        let root = pathComponents(directory)
        let locale = Locale(identifier: "en_US_POSIX")
        func folded(_ value: String) -> String {
            value.folding(options: [.caseInsensitive, .widthInsensitive], locale: locale)
                .precomposedStringWithCanonicalMapping
        }
        var sources: [String] = []
        var spellings: [String: Data] = [:]
        for path in try checkedGitPaths(index) {
            let parts = pathComponents(path)
            guard parts.allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." }) else {
                throw Failure("Invalid Git path component: \(path)")
            }
            var depth = 0
            for (actual, expected) in zip(parts, root) {
                guard folded(actual) == folded(expected) else { break }
                guard actual.utf8.elementsEqual(expected.utf8) else {
                    throw Failure("Aliased \(language) source directory in the index: \(path)")
                }
                depth += 1
            }
            if depth == parts.count, depth <= root.count {
                throw Failure("\(language) source directory has a file in place of an ancestor: \(path)")
            }
            guard depth == root.count else { continue }
            if parts.count > root.count {
                for count in (root.count + 1)...parts.count {
                    let prefix = parts.prefix(count)
                    let key = prefix.map(folded).joined(separator: "/")
                    let spelling = Data(prefix.joined(separator: "/").utf8)
                    if let existing = spellings.updateValue(spelling, forKey: key), existing != spelling {
                        throw Failure("Aliased path in the \(language) source index: \(path)")
                    }
                    guard spellings.count <= 10_000 else { throw Failure("Git path verification exceeds 10000 entries.") }
                }
            }
            if parts.count > root.count, parts.last?.utf8.suffix(suffix.utf8.count).elementsEqual(suffix.utf8) == true {
                sources.append(parts.dropFirst(root.count).joined(separator: "/"))
            }
        }
        return sources.sorted { $0.utf8.lexicographicallyPrecedes($1.utf8) }
    }

    private static func exactSnapshotSource(_ relative: String, under root: URL, language: String = "Swift") throws -> String {
        let components = pathComponents(relative)
        var current = root
        for (index, part) in components.enumerated() {
            let name = String(part)
            guard !name.isEmpty, name != ".", name != "..",
                  try files.contentsOfDirectory(atPath: current.path).contains(where: { $0.utf8.elementsEqual(name.utf8) }) else {
                throw Failure("Indexed \(language) source missing from snapshot: \(relative)")
            }
            current.appendPathComponent(name)
            let mode = index == components.count - 1 ? S_IFREG : S_IFDIR
            guard let info = try entry(current), info.st_mode & S_IFMT == mode else {
                throw Failure("Nonregular or symlinked \(language) source path: \(relative)")
            }
        }
        return current.path
    }

    private static let supervisedCommand = """
        ulimit -f "$1" && ulimit -u "$2" || exit 125
        shift 2
        set -m
        "$@" & child=$!
        trap 'kill -KILL -- "-$child" 2>/dev/null; wait "$child" 2>/dev/null; exit 124' TERM INT
        wait "$child"
        result=$?
        kill -KILL -- "-$child" 2>/dev/null || :
        exit "$result"
        """

    private static func checkMemory(_ root: Int32, limit: UInt64) throws {
        func exited(_ pid: Int32) -> Bool { kill(pid, 0) != 0 && errno == ESRCH }
        var pending = [root]
        var seen = Set<Int32>()
        var bytes: UInt64 = 0
        while let pid = pending.popLast() {
            guard seen.insert(pid).inserted else { continue }
            guard seen.count <= 128 else { throw Failure("Gate exceeded its process tree limit.") }
            var info = rusage_info_v4()
            let found = withUnsafeMutablePointer(to: &info) { pointer in
                pointer.withMemoryRebound(to: rusage_info_t?.self, capacity: 1) {
                    proc_pid_rusage(pid, RUSAGE_INFO_V4, $0)
                }
            }
            guard found == 0 else {
                if exited(pid) { continue }
                throw Failure("Cannot measure the memory of a live gate process.")
            }
            bytes += info.ri_phys_footprint
            guard bytes <= limit else { throw Failure("Gate processes exceeded their memory limit.") }
            var children = [pid_t](repeating: 0, count: 64)
            let count = children.withUnsafeMutableBytes {
                errno = 0
                return proc_listchildpids(pid, $0.baseAddress, Int32($0.count))
            }
            if count < 0 || (count == 0 && errno != 0) {
                if exited(pid) { continue }
                throw Failure("Cannot enumerate children of a live gate process.")
            }
            guard count < children.count else { throw Failure("Gate exceeded its child process limit.") }
            if count > 0 { pending.append(contentsOf: children.prefix(Int(count))) }
        }
    }

    private static func diskImage(_ arguments: [String], in root: URL) throws {
        let result = try NativeCommand.run(directory: root, executable: "/usr/bin/hdiutil",
            arguments: arguments + ["-quiet"], environment: ["PATH": "/usr/bin:/bin"], timeout: 30)
        guard result.exitCode == 0 else { throw Failure("Cannot configure gate scratch volume: \(result.error)") }
    }

    private static func mountScratch(at mount: URL, in root: URL, sizeMiB: Int) throws {
        let image = root.appendingPathComponent("candidate-scratch.sparseimage")
        try files.createDirectory(at: mount, withIntermediateDirectories: false)
        try diskImage(["create", "-size", "\(sizeMiB)m", "-fs", "HFS+", "-type", "SPARSE",
                       "-volname", "Maxxing Candidate Scratch", image.path], in: root)
        try diskImage(["attach", "-nobrowse", "-noverify", "-mountpoint", mount.path, image.path], in: root)
        guard try entry(mount)?.st_dev != entry(root)?.st_dev else {
            throw Failure("Candidate scratch has no separate volume.")
        }
        try Data().write(to: mount.appendingPathComponent(".metadata_never_index"))
    }

    private static func unmountScratch(at mount: URL, in root: URL) throws {
        guard let mounted = try entry(mount), try mounted.st_dev != entry(root)?.st_dev else { return }
        do {
            try diskImage(["detach", mount.path], in: root)
        } catch {
            try diskImage(["detach", "-force", mount.path], in: root)
        }
    }

    private static func withCommandScratch<T>(build: URL?, under temp: URL, mounts: inout [(URL, URL)],
                                              run: (URL) throws -> T) throws -> T {
        if let build { return try run(build) }
        let directory = temp.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try files.createDirectory(at: directory, withIntermediateDirectories: false)
        let volume = directory.appendingPathComponent("scratch", isDirectory: true)
        mounts.append((volume, directory))
        let result = Result {
            try mountScratch(at: volume, in: directory, sizeMiB: 64)
            return try run(volume)
        }
        try unmountScratch(at: volume, in: directory)
        mounts.removeLast()
        try files.removeItem(at: directory)
        return try result.get()
    }

    private static func removeScratchRoot(_ root: URL, mounts: [(URL, URL)]) throws {
        var cleanupError: Error?
        for (volume, container) in mounts.reversed() {
            do { try unmountScratch(at: volume, in: container) }
            catch { cleanupError = error }
        }
        if let cleanupError { throw cleanupError }
        try files.removeItem(at: root)
    }

    private static func checkedGitPaths(_ indexed: String) throws -> [String] {
        guard indexed.utf8.count <= 1_048_576 else { throw Failure("Git path listing exceeds the verification limit.") }
        let paths = indexed.utf8.split(separator: 0).map { String(decoding: $0, as: UTF8.self) }
        guard paths.count <= 10_000 else { throw Failure("Git path verification exceeds 10000 entries.") }
        for path in paths {
            let depth = path.utf8.reduce(1) { count, byte in count + (byte == 0x2F ? 1 : 0) }
            guard depth <= 64 else { throw Failure("Git path verification exceeds 64 directory levels.") }
        }
        return paths
    }

    static func verifyGitPathAliases(_ indexed: String, authorized: [String]) throws {
        let tracked = try checkedGitPaths(indexed).map { Data($0.utf8) }
        let paths = Set(tracked + authorized.map { Data($0.utf8) })
            .sorted { $0.lexicographicallyPrecedes($1) }
        func createPlaceholders(under volume: URL) throws {
            var directories = Set<Data>()
            var remaining = 10_000
            func reservePlaceholder() throws {
                guard remaining > 0 else { throw Failure("Git path verification exceeds 10000 entries.") }
                remaining -= 1
            }
            for bytes in paths {
                let path = String(decoding: bytes, as: UTF8.self)
                let components = pathComponents(path)
                guard components.count <= 64 else { throw Failure("Git path verification exceeds 64 directory levels.") }
                var url = volume
                var prefix = ""
                for (index, part) in components.enumerated() {
                    guard !part.isEmpty, part != ".", part != ".." else { throw Failure("Invalid Git path component.") }
                    url.appendPathComponent(String(part))
                    prefix += "/" + part
                    if index == components.count - 1 {
                        try reservePlaceholder()
                        let fd = open(url.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
                        if fd >= 0 { _ = close(fd); continue }
                    } else {
                        if !directories.insert(Data(prefix.utf8)).inserted { continue }
                        try reservePlaceholder()
                        if mkdir(url.path, 0o700) == 0 { continue }
                    }
                    if errno == EEXIST || errno == ENOTDIR {
                        throw Failure("Indexed or authorized Git paths alias on the verification filesystem: \(path)")
                    }
                    throw Failure("Cannot check Git path spelling on the verification filesystem (errno \(errno)).")
                }
            }
        }
        let root = try createScratchRoot(prefix: "maxxing-swift-paths-")
        var mounts: [(URL, URL)] = []
        let tested = Result {
            let host = root.appendingPathComponent("host", isDirectory: true)
            try files.createDirectory(at: host, withIntermediateDirectories: false)
            try createPlaceholders(under: host)
            try withCommandScratch(build: nil, under: root, mounts: &mounts) { volume in
                let skeleton = volume.appendingPathComponent("paths", isDirectory: true)
                try files.createDirectory(at: skeleton, withIntermediateDirectories: false)
                try createPlaceholders(under: skeleton)
            }
        }
        try removeScratchRoot(root, mounts: mounts)
        try tested.get()
    }

    static func readSourceBlob(_ repository: URL, object: String, limit: Int = NativeQueue.maxSourceBytes) throws -> Data {
        let size = try git(repository, ["cat-file", "-s", object]).trimmingCharacters(in: .newlines)
        guard let length = Int(size), length >= 0, length <= limit else {
            throw Failure("Git source exceeds the verification byte limit.")
        }
        let data = try NativeCommand.gitData(directory: repository, arguments: ["cat-file", "blob", object])
        guard data.count == length else { throw Failure("Git source size changed while reading its blob.") }
        return data
    }

    static func swiftSourceBytes(_ repository: URL, revision: String) throws -> Int {
        let listing = try git(repository, ["--literal-pathspecs", "ls-tree", "-r", "-l", "-z", revision, "--", project])
        var total = 0
        for record in listing.split(separator: "\0") {
            guard let tab = record.firstIndex(of: "\t") else { throw Failure("Malformed Git tree record.") }
            guard record[record.index(after: tab)...].hasSuffix(".swift") else { continue }
            let fields = record[..<tab].split(separator: " ")
            guard fields.count == 4, fields[1] == "blob", fields[0] == "100644" || fields[0] == "100755" else {
                throw Failure("Indexed Swift source is not a regular blob.")
            }
            guard let size = Int(fields[3]), size >= 0, size <= maxSourceBytes, size <= maxSnapshotBytes - total else {
                throw Failure("Git source exceeds the verification byte limit.")
            }
            total += size
        }
        return total
    }

    private static func snapshot(_ repository: URL, revision: String, tree: URL, ruby: Bool = false) throws -> [String] {
        let listing = try NativeCommand.gitData(directory: repository, arguments: ["ls-tree", "-r", "-z", revision, "--"])
        var records: [Data: [Substring]] = [:]
        var paths: [String] = []
        for record in listing.split(separator: 0) {
            guard let tab = record.firstIndex(of: 9),
                  let header = String(bytes: record[..<tab], encoding: .utf8),
                  let path = String(bytes: record[record.index(after: tab)...], encoding: .utf8) else {
                throw Failure("Malformed Git tree record.")
            }
            paths.append(path)
            guard records.updateValue(header.split(separator: " "), forKey: Data(path.utf8)) == nil else {
                throw Failure("Duplicate Git tree path: \(path)")
            }
        }
        let index = paths.joined(separator: "\0")
        let directory = ruby ? rubyRoot : project
        let language = ruby ? "Ruby" : "Swift"
        let tracked = try ruby ? indexedRubySources(index) : indexedSwiftSources(index)
        if ruby {
            guard tracked.contains(where: { $0.utf8.elementsEqual("main.rb".utf8) }) else {
                throw Failure("No Ruby main.rb in the verified tree.")
            }
            try verifyGitPathAliases(index, authorized: [])
        } else {
            guard !tracked.isEmpty else { throw Failure("No Swift sources in the verified tree.") }
        }
        var remaining = maxSnapshotBytes
        return try tracked.map { relative in
            let path = directory + "/" + relative
            guard let fields = records[Data(path.utf8)], fields.count == 3, fields[1] == "blob",
                  fields[0] == "100644" || fields[0] == "100755" else {
                throw Failure("Invalid indexed \(language) source: \(path)")
            }
            let file = tree.appendingPathComponent(path)
            try files.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            let contents = try readSourceBlob(repository, object: String(fields[2]), limit: min(maxSourceBytes, remaining))
            remaining -= contents.count
            try contents.write(to: file, options: .withoutOverwriting)
            return try exactSnapshotSource(path, under: tree, language: language)
        }
    }

    private struct RubyGateCommand {
        let args: [String]
        let expected: String?
        let allowFork: Bool

        var policy: String {
            let executables = allowFork ? [rubyInterpreter, rubyGit] : [rubyInterpreter]
            let rules = executables.map { "(allow process-exec (literal \"\($0)\"))" }
            return sandbox + "\n" + rules.joined(separator: "\n")
        }
    }

    private static func rubyCommands(sources: [String], main: String, checks: [Check]) -> [RubyGateCommand] {
        let syntax = sources.sorted { $0.utf8.lexicographicallyPrecedes($1.utf8) }.map {
            RubyGateCommand(args: ["--disable=gems", "-c", $0], expected: nil, allowFork: false)
        }
        return syntax + [RubyGateCommand(args: ["--disable=gems", main, "selfcheck"],
                                        expected: "PASS RubyGitFixture\nselfcheck passed", allowFork: true)] + checks.map {
            RubyGateCommand(args: ["--disable=gems", main] + $0.args, expected: $0.expectedOutput, allowFork: false)
        }
    }

    static func fixtureRubyGate() throws {
        let combining = "\u{0301}nested/a.rb"
        let prefix = "implementations/ruby/src/Maxxing/"
        let index = [prefix + combining, prefix + "main.rb", prefix + "notes.txt", prefix + "A.rb"].joined(separator: "\0")
        let sources = try indexedRubySources(index)
        let absent = try indexedRubySources("README.md")
        guard sources.map({ Data($0.utf8) }) == ["A.rb", "main.rb", combining].map({ Data($0.utf8) }),
              absent.isEmpty else { throw Failure("Unexpected indexed Ruby source selection.") }
        for invalid in ["implementations/ruby/src", "implementations/ruby/src/maxxing/main.rb",
                        prefix + "a.rb\0" + prefix + "A.rb", prefix + "../main.rb"] {
            do { _ = try indexedRubySources(invalid) }
            catch is Failure { continue }
            throw Failure("Invalid Ruby index accepted: \(invalid)")
        }
        let commands = rubyCommands(sources: Array(sources.reversed()), main: "main.rb",
                                    checks: [Check(args: ["lookup", "two words"], expectedOutput: "exact output")])
        let rubyRule = #"(allow process-exec (literal "/usr/bin/ruby"))"#
        let gitRule = #"(allow process-exec (literal "/Library/Developer/CommandLineTools/usr/bin/git"))"#
        guard commands.map(\.args) == [["--disable=gems", "-c", "A.rb"], ["--disable=gems", "-c", "main.rb"],
                                      ["--disable=gems", "-c", combining], ["--disable=gems", "main.rb", "selfcheck"],
                                      ["--disable=gems", "main.rb", "lookup", "two words"]],
              commands.map(\.expected) == [nil, nil, nil, "PASS RubyGitFixture\nselfcheck passed", "exact output"],
              commands.map(\.allowFork) == [false, false, false, true, false],
              commands.map({ $0.policy.components(separatedBy: "\n").filter { $0.contains("process-exec") } }) ==
                [[rubyRule], [rubyRule], [rubyRule], [rubyRule, gitRule], [rubyRule]] else {
            throw Failure("Unexpected Ruby gate command or sandbox policy.")
        }
    }

    static func verifyRuby(_ repository: URL, tree: String, checks: [Check], evidence: URL, name: String) throws -> [GateResult] {
        var results: [GateResult] = []
        do {
            let root = try createScratchRoot(prefix: "maxxing-ruby-gate-")
            var mounts: [(URL, URL)] = []
            let run = Result {
                let snapshotRoot = root.appendingPathComponent("tree", isDirectory: true)
                let temp = root.appendingPathComponent("tmp", isDirectory: true)
                for directory in [snapshotRoot, temp] {
                    try files.createDirectory(at: directory, withIntermediateDirectories: false)
                }
                let revision = try git(repository, ["rev-parse", "--verify", "--end-of-options", tree + "^{tree}"])
                    .trimmingCharacters(in: .newlines)
                let sources = try snapshot(repository, revision: revision, tree: snapshotRoot, ruby: true)
                let main = try exactSnapshotSource(rubyRoot + "/main.rb", under: snapshotRoot, language: "Ruby")
                let processLimit = try gateProcessLimit(in: snapshotRoot)
                for command in rubyCommands(sources: sources, main: main, checks: checks) {
                    let passed = try withCommandScratch(build: nil, under: temp, mounts: &mounts) { scratch in
                        let result = try runGateCommand(rubyInterpreter, args: command.args, expected: command.expected,
                            directory: snapshotRoot, readRoot: snapshotRoot, scratch: scratch, allowFork: command.allowFork,
                            compile: false, processLimit: processLimit, policy: command.policy, repository: repository,
                            state: nil, path: "/Library/Developer/CommandLineTools/usr/bin:/usr/bin:/bin")
                        results.append(result)
                        return result.exitCode == 0 && !result.contractMismatch
                    }
                    if !passed { break }
                }
            }
            try removeScratchRoot(root, mounts: mounts)
            try run.get()
        } catch {
            try save(results, name, evidence)
            try save(error.localizedDescription, name + "-error", evidence)
            throw error
        }
        try save(results, name, evidence)
        guard let last = results.last, last.exitCode == 0, !last.contractMismatch else {
            throw Failure("\(name) failed; see \(name).json.")
        }
        return results
    }

    private static func createScratchRoot(prefix: String) throws -> URL {
        guard let physicalTemp = realpath(files.temporaryDirectory.path, nil) else {
            throw Failure("Cannot resolve the sandbox scratch directory.")
        }
        defer { free(physicalTemp) }
        let tempDirectory = URL(fileURLWithPath: String(cString: physicalTemp), isDirectory: true)
        let root = tempDirectory.appendingPathComponent(prefix + UUID().uuidString, isDirectory: true)
        try files.createDirectory(at: root, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        return root
    }

    private static func gate(_ repository: URL, state: URL, revision: String, selfcheckBase: String, checks: [Check], results: inout [GateResult]) throws {
        let root = try createScratchRoot(prefix: "maxxing-swift-gate-")
        var mounts: [(URL, URL)] = []
        let result = Result {
            let tree = root.appendingPathComponent("tree", isDirectory: true)
            let build = root.appendingPathComponent("build", isDirectory: true)
            let temp = root.appendingPathComponent("tmp", isDirectory: true)
            for directory in [tree, build, temp] {
                try files.createDirectory(at: directory, withIntermediateDirectories: false)
            }
            let trusted = root.appendingPathComponent("trusted", isDirectory: true)
            try files.createDirectory(at: trusted, withIntermediateDirectories: false)
            let sources = try snapshot(repository, revision: revision, tree: tree)
            _ = try snapshot(repository, revision: selfcheckBase, tree: trusted)
            let main = project + "/main.swift"
            for path in protectedSources {
                let candidate = try Data(contentsOf: tree.appendingPathComponent(path))
                let baseline = try Data(contentsOf: trusted.appendingPathComponent(path))
                guard candidate == baseline else { throw Failure("A candidate edits protected selfcheck source.") }
            }
            let compiler = tools + "/usr/bin/swiftc"
            func compilation(_ name: String, _ sources: [String]) throws -> (String, [String], URL) {
                let container = build.appendingPathComponent(name, isDirectory: true)
                try files.createDirectory(at: container, withIntermediateDirectories: false)
                let directory = container.appendingPathComponent("scratch", isDirectory: true)
                mounts.append((directory, container))
                try mountScratch(at: directory, in: container, sizeMiB: 512)
                let binary = directory.appendingPathComponent(name).path
                let args = ["-sdk", tools + "/SDKs/MacOSX.sdk", "-module-cache-path",
                            directory.appendingPathComponent("modules").path, "-o", binary] + sources
                return (binary, args, directory)
            }
            let (binary, compile, programBuild) = try compilation("maxxing-swift", sources)
            let trustedHarness = trusted.appendingPathComponent("harness/main.swift")
            try files.createDirectory(at: trustedHarness.deletingLastPathComponent(), withIntermediateDirectories: false)
            try Data("import Foundation\ntry runGitFixture()\n".utf8).write(to: trustedHarness)
            let trustedGit = try exactSnapshotSource(project + "/NativeGitFixture.swift", under: trusted)
            let gitSource = try Data(contentsOf: URL(fileURLWithPath: trustedGit))
            let digest = SHA256.hash(data: gitSource).map { String(format: "%02x", Int($0)) }.joined()
            guard digest == trustedGitFixtureSHA256 else {
                throw Failure("The base Git fixture does not match the running verifier's pinned fixture.")
            }
            let (testBinary, testCompile, trustedBuild) = try compilation("maxxing-selfcheck", [trustedHarness.path, trustedGit])
            let probeSource = trusted.appendingPathComponent("harness/Isolation.swift")
            try Data(trustedIsolationSource.utf8).write(to: probeSource)
            let (probe, probeCompile, probeBuild) = try compilation("maxxing-isolation", [probeSource.path])
            let harness = tree.appendingPathComponent("harness/main.swift")
            try files.createDirectory(at: harness.deletingLastPathComponent(), withIntermediateDirectories: false)
            let fixtureHarnessSource = """
                import Foundation
                try NativeInference.selfcheckFixture()
                try NativeQueue.selfcheckBudget()
                print("selfcheck passed")
                """
            try Data(fixtureHarnessSource.utf8).write(to: harness)
            let fixtureSources = [harness.path] + sources.filter { $0 != tree.appendingPathComponent(main).path }
            let (sandboxTest, fixtureCompile, fixtureBuild) = try compilation("maxxing-candidate-fixtures", fixtureSources)
            let previous = temp.appendingPathComponent("previous-check")
            try Data("fixture".utf8).write(to: previous)
            let privatePaths = [repository.appendingPathComponent("HEAD"), state.appendingPathComponent("queue.lock")]
            let aliases = try privatePaths.compactMap { path -> String? in
                let alias = URL(fileURLWithPath: "/System/Volumes/Data" + path.path)
                guard let original = try entry(path), let mounted = try entry(alias),
                      original.st_dev == mounted.st_dev, original.st_ino == mounted.st_ino else { return nil }
                return alias.path
            }
            let commands: [(String, [String], String?, URL, Bool, URL?)] = [
                (compiler, compile, nil, tree, true, programBuild),
                (compiler, testCompile, nil, trusted, true, trustedBuild),
                (compiler, probeCompile, nil, trusted, true, probeBuild),
                (compiler, fixtureCompile, nil, tree, true, fixtureBuild),
                (testBinary, [], "PASS SwiftGitFixture", trusted, true, nil),
                (probe, [previous.path, sources[0]] + privatePaths.map(\.path) + aliases, "PASS SwiftGateIsolation", tree, false, nil),
                (sandboxTest, [], expectedCandidateFixtures, tree, false, nil)
            ] + checks.map { (binary, $0.args, Optional($0.expectedOutput), tree, false, nil) }
            let processLimit = try gateProcessLimit(in: tree)
            for (executable, args, expected, readRoot, allowFork, compileDirectory) in commands {
                let passed = try withCommandScratch(build: compileDirectory, under: temp, mounts: &mounts) { scratch in
                    let result = try runGateCommand(executable, args: args, expected: expected, directory: tree,
                        readRoot: readRoot, scratch: scratch, allowFork: allowFork, compile: executable == compiler,
                        processLimit: processLimit, policy: sandbox + "\n(allow process-exec)", repository: repository,
                        state: state, path: tools + "/usr/bin:/usr/bin:/bin")
                    results.append(result)
                    return result.exitCode == 0 && !result.contractMismatch
                }
                if !passed { break }
            }
        }
        try removeScratchRoot(root, mounts: mounts)
        try result.get()
    }

    private static func gateProcessLimit(in directory: URL) throws -> String {
        let processes = try NativeCommand.run(directory: directory, executable: "/bin/ps",
            arguments: ["-U", String(geteuid()), "-o", "pid="], environment: ["PATH": "/usr/bin:/bin"])
        guard processes.exitCode == 0 else { throw Failure("Cannot count gate processes.") }
        return String(processes.output.split(separator: "\n").count + 32)
    }

    private static func runGateCommand(_ executable: String, args: [String], expected: String?, directory: URL,
        readRoot: URL, scratch: URL, allowFork: Bool, compile: Bool, processLimit: String, policy: String,
        repository: URL, state: URL?, path: String) throws -> GateResult {
        let environment = ["PATH": path, "HOME": scratch.path, "TMPDIR": scratch.path]
        let metadata = ancestorMetadata(for: [readRoot.path, scratch.path, executable])
        var privateStorage = "\n" + #"(deny file-read* (subpath (param "GIT_STORE")))"#
        var sandboxArgs = ["-D", "READ=" + readRoot.path, "-D", "WRITE=" + scratch.path,
                           "-D", "FORK=" + (allowFork ? "1" : "0"), "-D", "BINARY=" + executable,
                           "-D", "GIT_STORE=" + repository.path, "-D", "COMPILE=" + (compile ? "1" : "0")]
        if let state {
            sandboxArgs += ["-D", "STATE=" + state.path]
            privateStorage += "\n" + #"(deny file-read* (subpath (param "STATE")))"#
        }
        sandboxArgs += metadata.parameters + ["-p", policy + metadata.rules + privateStorage, executable] + args
        let result = try NativeCommand.run(directory: directory, executable: "/bin/bash",
            arguments: ["-c", supervisedCommand, "maxxing-gate", compile ? "65536" : "4096", processLimit,
                        "/usr/bin/sandbox-exec"] + sandboxArgs,
            environment: environment, timeout: 90,
            checkResources: { pid in try checkMemory(pid, limit: compile ? 2_147_483_648 : 268_435_456) })
        let stdout = String(validating: result.outputData, as: UTF8.self)
        let stderr = String(validating: result.errorData, as: UTF8.self)
        let mismatch = result.terminationReason != nil || stdout == nil ||
            (expected.map { !stdoutMatches(stdout ?? "", expected: $0) } ?? false)
        return GateResult(exitCode: result.exitCode, output: result.output, error: result.error,
                          contractMismatch: mismatch,
                          stdoutBase64: stdout == nil ? result.outputData.base64EncodedString() : nil,
                          stderrBase64: stderr == nil ? result.errorData.base64EncodedString() : nil,
                          terminationReason: result.terminationReason)
    }
}
#endif
