import Foundation
#if os(macOS)
import CryptoKit
import Darwin

extension NativeQueue {
    private static let maxCommandEvidenceBytes = 131_072
    private static let maxGateEvidenceBytes = 524_288
    static let maxExpectedOutputBytes = 16_384

    private static let sandbox = """
        (version 1)
        (deny default)
        (allow process-exec sysctl-read)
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
          (literal (param "BINARY")) (subpath (param "RUNTIME_BUILD"))
          (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom"))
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

    static func indexedSwiftSources(_ index: String) throws -> [String] {
        let root = gitPathComponents(project)
        let locale = Locale(identifier: "en_US_POSIX")
        func folded(_ value: String) -> String {
            value.folding(options: [.caseInsensitive, .widthInsensitive], locale: locale)
                .precomposedStringWithCanonicalMapping
        }
        var sources: [String] = []
        var spellings: [String: Data] = [:]
        for path in try checkedGitPaths(index) {
            let parts = gitPathComponents(path)
            var depth = 0
            for (actual, expected) in zip(parts, root) {
                guard folded(actual) == folded(expected) else { break }
                guard actual.utf8.elementsEqual(expected.utf8) else {
                    throw Failure("Aliased Swift source directory in the index: \(path)")
                }
                depth += 1
            }
            if depth == parts.count, depth <= root.count {
                throw Failure("Swift source directory has a file in place of an ancestor: \(path)")
            }
            guard depth == root.count else { continue }
            if parts.count > root.count {
                for count in (root.count + 1)...parts.count {
                    let prefix = parts.prefix(count)
                    let key = prefix.map(folded).joined(separator: "/")
                    let spelling = Data(prefix.joined(separator: "/").utf8)
                    if let existing = spellings.updateValue(spelling, forKey: key), existing != spelling {
                        throw Failure("Aliased path in the Swift source index: \(path)")
                    }
                    guard spellings.count <= 10_000 else { throw Failure("Git path verification exceeds 10000 entries.") }
                }
            }
            if parts.count > root.count, let name = parts.last, isSwiftSource(name) {
                sources.append(parts.dropFirst(root.count).joined(separator: "/"))
            }
        }
        return sources.sorted { $0.utf8.lexicographicallyPrecedes($1.utf8) }
    }

    static func gitPathComponents(_ path: some StringProtocol) -> [String] {
        path.utf8.split(separator: 0x2f, omittingEmptySubsequences: false)
            .map { String(decoding: $0, as: UTF8.self) }
    }

    private static func isSwiftSource(_ path: some StringProtocol) -> Bool {
        path.utf8.suffix(6).elementsEqual(".swift".utf8)
    }

    private static func exactSnapshotSource(_ relative: String, under root: URL) throws -> String {
        let components = gitPathComponents(relative)
        var current = root
        for (index, part) in components.enumerated() {
            let name = String(part)
            guard !name.isEmpty, name != ".", name != "..",
                  try files.contentsOfDirectory(atPath: current.path).contains(where: { $0.utf8.elementsEqual(name.utf8) }) else {
                throw Failure("Indexed Swift source missing from snapshot: \(relative)")
            }
            current.appendPathComponent(name)
            let mode = index == components.count - 1 ? S_IFREG : S_IFDIR
            guard let info = try entry(current), info.st_mode & S_IFMT == mode else {
                throw Failure("Nonregular or symlinked Swift source path: \(relative)")
            }
        }
        return current.path
    }

    private static let supervisedCommand = """
        ulimit -f "$1" && ulimit -u "$2" || exit 125
        shift 2
        exec "$@"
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

    private static func checkedGitPaths(_ indexed: String) throws -> [Substring] {
        guard indexed.utf8.count <= 1_048_576 else { throw Failure("Git path listing exceeds the verification limit.") }
        let paths = indexed.split(separator: "\0")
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
                let components = gitPathComponents(path)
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
            guard isSwiftSource(record[record.index(after: tab)...]) else { continue }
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

    private static let pinnedSwiftSources = [
        ("main.swift", "73b5fa204e74286779842c9b79f31526519435eea07e57f1efb7142210fc7c7c"),
        ("NativeCommand.swift", "cad89c05096c0bbb97cf98550047b6507fdb777b67c669efa52680928ece8232"),
        ("NativeFixtures.swift", "36f3b00a1e41a7cb2243e929a333ccd2bd4ef75905e48b56e44238dee361327c"),
        ("NativeGitFixture.swift", "dc651645e469da3d6b2b726ad2a296cc3c04d3d049e65d74919aca81776a161b"),
        ("SwiftBridge.swift", "cae95851f09c8447c785c265f8110f107741e7009f64063ab2f6b2a76d5110cc"),
        ("SwiftCLI.swift", "1c0096b3b87f9f7da8797db7e350738b7e4e624bdca94bb65960f1b6ff623839"),
        ("SwiftDispatch.swift", "a53887546739abbfb92c55629888ee2fc55d70cec967d5401a6b285fb4924134"),
    ].map { (path: project + "/" + $0.0, digest: $0.1) }
    static let protectedSources = pinnedSwiftSources.map(\.path)

    static func requirePinnedSources(_ repository: URL, revision: String) throws {
        let listing = try git(repository, ["--literal-pathspecs", "ls-tree", "-r", "-z", revision, "--"] + protectedSources)
        var records: [Data: [Substring]] = [:]
        for record in listing.split(separator: "\0") {
            guard let tab = record.firstIndex(of: "\t") else { throw Failure("Malformed pinned Git tree record.") }
            let path = record[record.index(after: tab)...]
            let fields = record[..<tab].split(separator: " ")
            guard records.updateValue(fields, forKey: Data(path.utf8)) == nil else {
                throw Failure("Duplicate pinned Git tree record.")
            }
        }
        for pin in pinnedSwiftSources {
            guard let fields = records[Data(pin.path.utf8)], fields.count == 3,
                  (fields[0] == "100644" || fields[0] == "100755"), fields[1] == "blob" else {
                throw Failure("Missing or nonregular pinned Swift verifier source: \(pin.path)")
            }
            let bytes = try readSourceBlob(repository, object: String(fields[2]))
            let digest = SHA256.hash(data: bytes).map { String(format: "%02x", Int($0)) }.joined()
            guard digest == pin.digest else {
                throw Failure("Swift source does not match the running verifier's pinned fixture: \(pin.path)")
            }
        }
    }

    private static func snapshot(_ repository: URL, revision: String, tree: URL) throws -> [String] {
        let listing = try git(repository, ["ls-tree", "-r", "-z", revision, "--"])
        var records: [Data: [Substring]] = [:]
        var paths: [String] = []
        for record in listing.split(separator: "\0") {
            guard let tab = record.firstIndex(of: "\t") else { throw Failure("Malformed Git tree record.") }
            let path = String(record[record.index(after: tab)...])
            paths.append(path)
            records[Data(path.utf8)] = record[..<tab].split(separator: " ")
        }
        let tracked = try indexedSwiftSources(paths.joined(separator: "\0"))
        guard !tracked.isEmpty else { throw Failure("No Swift sources in the verified tree.") }
        var remaining = maxSnapshotBytes
        return try tracked.map { relative in
            let path = project + "/" + relative
            guard let fields = records[Data(path.utf8)], fields.count == 3, fields[1] == "blob",
                  fields[0] == "100644" || fields[0] == "100755" else {
                throw Failure("Invalid indexed Swift source: \(path)")
            }
            let file = tree.appendingPathComponent(path)
            try files.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            let contents = try readSourceBlob(repository, object: String(fields[2]), limit: min(maxSourceBytes, remaining))
            remaining -= contents.count
            try contents.write(to: file, options: .withoutOverwriting)
            try files.setAttributes([.posixPermissions: fields[0] == "100755" ? 0o755 : 0o644], ofItemAtPath: file.path)
            return try exactSnapshotSource(path, under: tree)
        }
    }

    static func securedTemporaryDirectory() throws -> URL {
        func secure(_ path: String) throws -> URL {
            guard let physicalTemp = realpath(path, nil) else {
                throw Failure("Cannot resolve the sandbox scratch directory.")
            }
            defer { free(physicalTemp) }
            let directory = URL(fileURLWithPath: String(cString: physicalTemp), isDirectory: true)
            let systemPaths = ["/usr", "/bin", "/System", "/Library", "/Applications", "/dev", "/private/etc"]
            guard directory.path != "/", !systemPaths.contains(where: { directory.path == $0 || directory.path.hasPrefix($0 + "/") }) else {
                throw Failure("Swift verifier scratch overlaps sandbox-readable system paths.")
            }
            try checkTrustedParents(of: directory.appendingPathComponent("entry"), label: "Swift verifier scratch")
            return directory
        }
        let actual = files.temporaryDirectory.path
        if let configured = ProcessInfo.processInfo.environment["TMPDIR"], !configured.isEmpty, configured != actual {
            _ = try secure(configured)
        }
        return try secure(actual)
    }

    private static func createScratchRoot(prefix: String) throws -> URL {
        let root = try securedTemporaryDirectory().appendingPathComponent(prefix + UUID().uuidString, isDirectory: true)
        try files.createDirectory(at: root, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        return root
    }

    private static func gateProcessLimit(in directory: URL) throws -> String {
        let processes = try NativeCommand.run(directory: directory, executable: "/bin/ps",
            arguments: ["-U", String(geteuid()), "-o", "pid="], environment: ["PATH": "/usr/bin:/bin"])
        guard processes.exitCode == 0 else { throw Failure("Cannot count gate processes.") }
        return String(processes.output.split(separator: "\n").count + 32)
    }

    private static func runSandboxed(_ executable: String, _ arguments: [String], readRoot: URL, scratch: URL,
                                     repository: URL, state: URL, allowFork: Bool, processLimit: String,
                                     evidenceLimit: Int, runtimeBuild: URL? = nil) throws -> NativeCommandResult {
        let compiler = executable == tools + "/usr/bin/swiftc"
        let environment = ["PATH": tools + "/usr/bin:/usr/bin:/bin", "HOME": scratch.path, "TMPDIR": scratch.path]
        let modulePaths = runtimeBuild.map { [$0.path] } ?? []
        let metadata = ancestorMetadata(for: [readRoot.path, scratch.path, executable] + modulePaths)
        let privateStorage = "\n" + #"(deny file-read* (subpath (param "GIT_STORE")) (subpath (param "STATE")))"#
        let sandboxArgs = ["-D", "READ=" + readRoot.path, "-D", "WRITE=" + scratch.path,
                           "-D", "FORK=" + (allowFork ? "1" : "0"), "-D", "BINARY=" + executable,
                           "-D", "RUNTIME_BUILD=" + (runtimeBuild?.path ?? "/dev/null"),
                           "-D", "GIT_STORE=" + repository.path, "-D", "STATE=" + state.path,
                           "-D", "COMPILE=" + (compiler ? "1" : "0")] +
            metadata.parameters + ["-p", sandbox + metadata.rules + privateStorage, executable] + arguments
        return try NativeCommand.run(directory: readRoot, executable: "/bin/bash",
            arguments: ["-c", supervisedCommand, "maxxing-gate", compiler ? "65536" : "4096", processLimit,
                        "/usr/bin/sandbox-exec"] + sandboxArgs,
            environment: environment, timeout: 90, evidenceLimit: evidenceLimit,
            checkResources: { pid in try checkMemory(pid, limit: compiler ? 2_147_483_648 : 268_435_456) })
    }

    static func selfcheckSandbox() throws {
        let root = try createScratchRoot(prefix: "maxxing-swift-isolation-")
        var mounts: [(URL, URL)] = []
        let tested = Result {
            let tree = root.appendingPathComponent("tree", isDirectory: true)
            let repository = root.appendingPathComponent("repository", isDirectory: true)
            let state = root.appendingPathComponent("state", isDirectory: true)
            let build = root.appendingPathComponent("build", isDirectory: true)
            for path in [tree, repository, state, build] {
                try files.createDirectory(at: path, withIntermediateDirectories: false)
            }
            let input = tree.appendingPathComponent("main.swift")
            try Data(trustedIsolationSource.utf8).write(to: input)
            let previous = root.appendingPathComponent("previous")
            let ref = repository.appendingPathComponent("HEAD")
            let lock = state.appendingPathComponent("queue.lock")
            for file in [previous, ref, lock] { try Data().write(to: file) }

            let volume = build.appendingPathComponent("scratch", isDirectory: true)
            mounts.append((volume, build))
            try mountScratch(at: volume, in: build, sizeMiB: 512)
            let executable = volume.appendingPathComponent("maxxing-isolation").path
            let limit = try gateProcessLimit(in: tree)
            let compiler = tools + "/usr/bin/swiftc"
            let compile = try runSandboxed(compiler, ["-sdk", tools + "/SDKs/MacOSX.sdk", "-module-cache-path",
                volume.appendingPathComponent("modules").path, "-o", executable, input.path],
                readRoot: tree, scratch: volume, repository: repository, state: state, allowFork: true,
                processLimit: limit, evidenceLimit: maxCommandEvidenceBytes)
            guard compile.exitCode == 0, compile.terminationReason == nil else {
                throw Failure("Cannot compile the Swift isolation fixture: \(compile.error)")
            }
            let result = try withCommandScratch(build: nil, under: root, mounts: &mounts) { scratch in
                try runSandboxed(executable, [previous.path, input.path, ref.path, lock.path],
                    readRoot: tree, scratch: scratch, repository: repository, state: state, allowFork: false,
                    processLimit: limit, evidenceLimit: maxCommandEvidenceBytes)
            }
            guard result.exitCode == 0, result.terminationReason == nil, stdoutMatches(result.output, expected: "PASS SwiftGateIsolation") else {
                throw Failure("The Swift isolation fixture failed: \(result.error)")
            }
        }
        try removeScratchRoot(root, mounts: mounts)
        try tested.get()
        Swift.print("PASS SwiftGateIsolation")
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
            try requirePinnedSources(repository, revision: selfcheckBase)
            try requirePinnedSources(repository, revision: revision)
            let sources = try snapshot(repository, revision: revision, tree: tree)
            _ = try snapshot(repository, revision: selfcheckBase, tree: trusted)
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
            let entrypoints = Set(entrypointSources.map { tree.appendingPathComponent(project + "/" + $0).path })
            let runtimeSources = sources.filter { !entrypoints.contains($0) }
            let (runtimeObject, runtimeArguments, runtimeBuild) = try compilation("MaxxingRuntime.o", runtimeSources)
            let runtimeCompile = ["-emit-object", "-emit-module", "-parse-as-library", "-whole-module-optimization",
                                  "-module-name", "MaxxingRuntime", "-emit-module-path",
                                  runtimeBuild.appendingPathComponent("MaxxingRuntime.swiftmodule").path] + runtimeArguments
            let sharedRuntime = ["-I", runtimeBuild.path, runtimeObject]
            let trustedEntrypoints = try entrypointSources.map { try exactSnapshotSource(project + "/" + $0, under: trusted) }
            let (binary, compile, programBuild) = try compilation("maxxing-swift", trustedEntrypoints)
            let trustedHarness = trusted.appendingPathComponent("harness/main.swift")
            try files.createDirectory(at: trustedHarness.deletingLastPathComponent(), withIntermediateDirectories: false)
            try Data("import Foundation\ntry runGitFixture(inheritedGroup: true)\n".utf8).write(to: trustedHarness)
            let trustedGit = try exactSnapshotSource(project + "/NativeGitFixture.swift", under: trusted)
            let trustedCommand = try exactSnapshotSource(project + "/NativeCommand.swift", under: trusted)
            let (testBinary, testCompile, trustedBuild) = try compilation("maxxing-selfcheck",
                [trustedHarness.path, trustedGit, trustedCommand])
            let probeSource = trusted.appendingPathComponent("harness/Isolation.swift")
            try Data(trustedIsolationSource.utf8).write(to: probeSource)
            let (probe, probeCompile, probeBuild) = try compilation("maxxing-isolation", [probeSource.path])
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
                (compiler, runtimeCompile, nil, tree, true, runtimeBuild),
                (compiler, ["-module-name", "MaxxingDispatch"] + compile + sharedRuntime, nil, trusted, true, programBuild),
                (compiler, testCompile, nil, trusted, true, trustedBuild),
                (compiler, probeCompile, nil, trusted, true, probeBuild),
                (testBinary, [], "PASS SwiftGitFixture", trusted, true, nil),
                (probe, [previous.path, sources[0]] + privatePaths.map(\.path) + aliases, "PASS SwiftGateIsolation", tree, false, nil),
                (binary, ["--selfcheck-in-process"], expectedCandidateFixtures, tree, false, nil),
                (binary, ["--help"], "Usage: maxxing-swift {selfcheck|--help|--version|run-queue <bare-repo> <state-directory> <queue.json>|status <bare-repo>}", tree, false, nil)
            ] + checks.map { (binary, $0.args, Optional($0.expectedOutput), tree, false, nil) }
            let processLimit = try gateProcessLimit(in: tree)
            func stdoutReserve(_ expected: String?) -> Int { expected.map { $0.utf8.count + 2 } ?? 0 }
            var reservedStdout = commands.reduce(0) { $0 + stdoutReserve($1.2) }
            var remainingEvidence = maxGateEvidenceBytes
            for (executable, args, expected, readRoot, allowFork, compileDirectory) in commands {
                reservedStdout -= stdoutReserve(expected)
                let commandEvidenceLimit = min(maxCommandEvidenceBytes, remainingEvidence - reservedStdout)
                guard commandEvidenceLimit >= stdoutReserve(expected) else { throw Failure("Insufficient gate evidence budget.") }
                let passed = try withCommandScratch(build: compileDirectory, under: temp, mounts: &mounts) { scratch in
                    let result = try runSandboxed(executable, args, readRoot: readRoot, scratch: scratch,
                        repository: repository, state: state, allowFork: allowFork, processLimit: processLimit,
                        evidenceLimit: commandEvidenceLimit, runtimeBuild: compileDirectory == programBuild ? runtimeBuild : nil)
                    remainingEvidence -= result.outputData.count + result.errorData.count
                    let stdout = String(validating: result.outputData, as: UTF8.self)
                    let stderr = String(validating: result.errorData, as: UTF8.self)
                    let mismatch = result.terminationReason != nil || stdout == nil ||
                        (expected.map { !stdoutMatches(result.output, expected: $0) } ?? false)
                    results.append(GateResult(exitCode: result.exitCode, output: result.output,
                                              error: result.error, contractMismatch: mismatch,
                                              stdoutBase64: stdout == nil ? result.outputData.base64EncodedString() : nil,
                                              stderrBase64: stderr == nil ? result.errorData.base64EncodedString() : nil,
                                              terminationReason: result.terminationReason))
                    return result.exitCode == 0 && !mismatch
                }
                if !passed { break }
            }
        }
        try removeScratchRoot(root, mounts: mounts)
        try result.get()
    }
}
#endif
