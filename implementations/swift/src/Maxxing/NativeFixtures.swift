import Foundation
#if os(macOS)
import Darwin
#endif

public func runStandaloneSelfcheck(includeGit: Bool, probeSandbox: Bool) {
    do {
        if includeGit { try runGitFixture() }
        try NativeInference.selfcheckFixture()
        #if os(macOS)
        try NativeQueue.selfcheckBudget()
        if probeSandbox {
            try NativeQueue.selfcheckSandbox()
            try NativeQueue.selfcheckCaptureBounds()
            try NativeQueue.selfcheckProcessGroup()
        }
        #endif
        Swift.print("selfcheck passed")
    } catch {
        writeError("selfcheck failed: \(error)")
        exit(1)
    }
}

extension NativeInference {
    static func selfcheckFixture() throws {
        let valid = #"{"type":"assistant.message","data":{"model":"fixture","toolRequests":[],"content":" \tquoted \"},\" \\ �\n "}}"#
        let lifecycle = #"{"type":"session.start"}"# + "\n"
        let expected = " \tquoted \"},\" \\ \u{FFFD}\n "
        let reply = try readCopilotReply(Data((lifecycle + valid + "\r\n").utf8), model: "fixture")
        guard reply.utf8.elementsEqual(expected.utf8) else { throw InferenceError.fixtureFailed }

        let trailing = String(valid.dropLast()) + ",}"
        let asciiTrailing = #"{"type":"assistant.message","data":{"model":"fixture","toolRequests":[],"content":"fixture"},}"#
        let invalid = [
            Data(trailing.utf8),
            Data(valid.replacingOccurrences(of: "quoted", with: "\u{007F}quoted").utf8),
            Data(asciiTrailing.utf16.flatMap { [UInt8(truncatingIfNeeded: $0), UInt8($0 >> 8)] }),
            Data(valid.replacingOccurrences(of: #""fixture""#, with: #""wrong""#).utf8),
            Data(valid.replacingOccurrences(of: "[]", with: "[{}]").utf8),
            Data((#"{"type":"tool.execution_start"}"# + "\n" + valid).utf8),
            Data((#"{"type":"tool.execution_complete"}"# + "\n" + valid).utf8),
            Data((#"{"type":"tool.\u0301start"}"# + "\n" + valid).utf8),
            Data((#"{"type":"tool.execution_start","t\u0079pe":"session.start"}"# + "\n" + valid).utf8),
            Data(valid.replacingOccurrences(of: #""toolRequests":[]"#, with: #""toolRequests":[{}],"tool\u0052equests":[]"#).utf8),
            Data(valid.replacingOccurrences(of: #""model":"fixture""#, with: #""model":"wrong","m\u006fdel":"fixture""#).utf8),
            Data((valid + "\n" + valid).utf8),
            Data([0xEF, 0xBB, 0xBF]) + Data(valid.utf8),
            Data([0x00]) + Data(valid.utf8),
            Data(valid.replacingOccurrences(of: "quoted", with: "\u{0}").utf8),
            Data(valid.utf8.map { $0 == 0xEF ? 0xFF : $0 })
        ]
        for stream in invalid {
            do {
                _ = try readCopilotReply(stream, model: "fixture")
            } catch InferenceError.malformedJSONL {
                continue
            } catch InferenceError.unexpectedReply {
                continue
            }
            throw InferenceError.fixtureFailed
        }
        Swift.print("PASS SwiftNativeInference")
    }
}

#if os(macOS)
extension NativeQueue {
    static let expectedCandidateFixtures = [
        "PASS SwiftNativeInference", "PASS SwiftPrivateLedger", "PASS SwiftRollingAllowance",
        "PASS SwiftExactOutput", "PASS SwiftNoOpProposal", "PASS SwiftBoundedProposal", "PASS SwiftAliasedProposal",
        "PASS SwiftExactEditPath", "PASS SwiftIndexedRootAlias", "PASS SwiftIndexedFileAlias", "PASS SwiftIndexedSlashBytes",
        "selfcheck passed"
    ].joined(separator: "\n") + "\n"

    static func selfcheckCaptureBounds() throws {
        let oversized = [
            "exec /usr/bin/head -c 1048577 /dev/zero",
            "exec /usr/bin/head -c 65537 /dev/zero >&2"
        ]
        for command in oversized {
            do {
                _ = try NativeCommand.run(directory: files.temporaryDirectory, executable: "/bin/bash",
                    arguments: ["-c", command], environment: ["PATH": "/usr/bin:/bin"])
            } catch where error.localizedDescription == "Command output exceeds the capture limit." {
                continue
            }
            throw Failure("The default command capture accepted oversized output.")
        }
        let bothStreams = "01234567890123456789"
        let evidence = try NativeCommand.run(directory: files.temporaryDirectory, executable: "/bin/bash",
            arguments: ["-c", "printf '%s' \(bothStreams); printf '%s' \(bothStreams) >&2"],
            environment: ["PATH": "/usr/bin:/bin"], evidenceLimit: 32)
        guard evidence.output == bothStreams, evidence.outputData.count + evidence.errorData.count == 32,
              evidence.terminationReason == "Command output exceeds the capture limit." else {
            throw Failure("Bounded evidence did not preserve the streamed output and overflow result.")
        }
        Swift.print("PASS SwiftCommandCaptureBounds")
    }

    static func selfcheckProcessGroup() throws {
        let spawn = #"/bin/sleep 30 & printf '%s' "$!""#
        let commands: [(String, TimeInterval, Bool)] = [(spawn, 2, false), (spawn + "; wait", 0.3, true)]
        for (command, timeout, shouldTimeOut) in commands {
            let result = try NativeCommand.run(directory: files.temporaryDirectory, executable: "/bin/bash",
                arguments: ["-c", command], environment: ["PATH": "/usr/bin:/bin"], timeout: timeout,
                evidenceLimit: 128)
            let expectedTermination = shouldTimeOut ? "Command timed out: /bin/bash" : nil
            guard let descendant = pid_t(result.output), descendant > 1,
                  result.terminationReason == expectedTermination,
                  (result.exitCode != 0) == shouldTimeOut else {
                throw Failure("The command fixture did not observe the expected process exit.")
            }
            let disappearance = Date().addingTimeInterval(2)
            while true {
                if kill(descendant, 0) != 0 && errno == ESRCH { break }
                guard Date() < disappearance else { throw Failure("A native command left a live descendant.") }
                Thread.sleep(forTimeInterval: 0.01)
            }
        }
        Swift.print("PASS SwiftProcessGroupCleanup")
    }

    static func selfcheckBudget() throws {
        let scratch = files.temporaryDirectory.appendingPathComponent("maxxing-swift-budget-" + UUID().uuidString)
        try files.createDirectory(at: scratch, withIntermediateDirectories: false,
                                  attributes: [.posixPermissions: 0o700])
        defer { try? files.removeItem(at: scratch) }
        let ledger = scratch.appendingPathComponent("openai-reservations")
        let clock = ISO8601DateFormatter()
        guard let now = clock.date(from: "2026-11-28T00:30:00Z") else {
            throw Failure("Cannot initialize the reservation fixture clock.")
        }
        try Data("2026-11-27T23:45:00.0000000+00:00\n".utf8).write(to: ledger)
        try files.setAttributes([.posixPermissions: 0o644], ofItemAtPath: ledger.path)
        do {
            _ = try reserve(1, state: scratch, now: now)
            throw Failure("The reservation ledger accepted access by other users.")
        } catch let failure as Failure where failure.message == "OpenAI reservation ledger is not a private regular file." {
            Swift.print("PASS SwiftPrivateLedger")
        }
        try files.setAttributes([.posixPermissions: 0o600], ofItemAtPath: ledger.path)
        guard try !reserve(1, state: scratch, now: now),
              try reserve(1, state: scratch, now: now.addingTimeInterval(86_400)),
              try !reserve(1, state: scratch, now: now.addingTimeInterval(86_400)) else {
            throw Failure("The reservation window did not persist across midnight or replay.")
        }
        let compacted = try String(contentsOf: ledger, encoding: .utf8)
        guard compacted.split(separator: "\n").count == 1, !compacted.contains("2026-11-27") else {
            throw Failure("Expired reservations were not compacted.")
        }
        Swift.print("PASS SwiftRollingAllowance")
        guard stdoutMatches("ok\n", expected: "ok\n"),
              stdoutMatches("ok\r\n", expected: "ok"),
              !stdoutMatches("ok\n\n", expected: "ok"),
              !stdoutMatches("ok\n\n", expected: "ok\n"),
              !stdoutMatches("ok\r\n\r\n", expected: "ok\r\n"),
              !stdoutMatches("ok\r", expected: "ok") else {
            throw Failure("The stdout comparator accepted extra bytes or rejected exact output.")
        }
        Swift.print("PASS SwiftExactOutput")
        let editPath = project + "/Fixture.swift"
        let goal = Goal(id: "fixture", ambitionId: "fixture", title: "Fixture", body: "Fixture",
                        editableFiles: [editPath], contextFiles: [], checks: [])
        let noop = "{\"edits\":[{\"path\":\"\(editPath)\",\"old\":\"same\",\"new\":\"same\"}]}"
        do {
            _ = try plan(noop, goal: goal, sources: [Source(path: editPath, content: "same", mode: "100644")])
            throw Failure("The proposal parser accepted a no-op edit.")
        } catch let error as Failure where error.message == "Edit proposal does not change source bytes." {
            Swift.print("PASS SwiftNoOpProposal")
        }
        let growing = "{\"edits\":[{\"path\":\"\(editPath)\",\"old\":\"b\",\"new\":\"bb\"}]}"
        let fullSource = String(repeating: "a", count: maxSourceBytes - 1) + "b"
        do {
            _ = try plan(growing, goal: goal, sources: [Source(path: editPath, content: fullSource, mode: "100644")])
            throw Failure("The proposal exceeded the per-source limit.")
        } catch let error as Failure where error.message == "A planned source exceeds the verification byte limit." {}
        do {
            _ = try plan(growing, goal: goal, sources: [Source(path: editPath, content: "b", mode: "100644")], maxNetGrowth: 0)
            throw Failure("The proposal exceeded the snapshot budget.")
        } catch let error as Failure where error.message == "A planned snapshot exceeds the verification byte limit." {
            Swift.print("PASS SwiftBoundedProposal")
        }
        let creation = "{\"edits\":[{\"path\":\"\(editPath)\",\"old\":null,\"new\":\"new\"}]}"
        do {
            _ = try plan(creation, goal: goal, sources: [Source(path: editPath, content: nil, mode: "100644", blockedByAlias: true)])
            throw Failure("The proposal parser accepted a creation with an aliased path.")
        } catch let error as Failure where error.message.hasPrefix("Creation would alias") {
            Swift.print("PASS SwiftAliasedProposal")
        }
        let path = project + "/K.swift"
        guard exactEditablePath(path, in: [path]) == path,
              exactEditablePath(project + "/K.swift", in: [path]) == nil else {
            throw Failure("An edit path accepted a Unicode spelling alias.")
        }
        Swift.print("PASS SwiftExactEditPath")
        for alias in ["implementations/swift/src/maxxing/Alternate.swift", "implementations/SWIFT",
                      "implementations/SWIFT/docs/note.txt"] {
            do {
                _ = try indexedSwiftSources(project + "/main.swift\0" + alias)
                throw Failure("The index accepted an aliased Swift source directory.")
            } catch let error as Failure where error.message.hasPrefix("Aliased Swift source directory") {}
        }
        Swift.print("PASS SwiftIndexedRootAlias")
        do {
            _ = try indexedSwiftSources(project + "/A.swift\0" + project + "/A.SWIFT")
            throw Failure("The index accepted an aliased Swift file extension.")
        } catch let error as Failure where error.message.hasPrefix("Aliased path in the Swift source index") {
            Swift.print("PASS SwiftIndexedFileAlias")
        }
        let combining = "\u{0301}Fixture.swift"
        let sources = try indexedSwiftSources(project + "/" + combining)
        guard sources.count == 1, sources[0].utf8.elementsEqual(combining.utf8) else {
            throw Failure("The Git path parser lost a combining mark after a slash byte.")
        }
        Swift.print("PASS SwiftIndexedSlashBytes")
    }

    // Compile this verifier-owned probe on its own, without any candidate sources.
    static let trustedIsolationSource = """
        import Darwin
        import Foundation
        let args = CommandLine.arguments
        guard args.count >= 5 else { exit(2) }
        let files = FileManager.default
        func denied(_ path: String, _ flags: Int32) -> Bool {
            let fd = open(path, flags | O_NOFOLLOW)
            if fd >= 0 { _ = close(fd); return false }
            return errno == EPERM || errno == EACCES
        }
        func nonseekablePipe(_ fd: Int32) -> Bool {
            var info = stat()
            guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFIFO else { return false }
            return lseek(fd, 0, SEEK_CUR) == -1 && errno == ESPIPE
        }
        let scratch = files.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try Data("fixture".utf8).write(to: scratch, options: .withoutOverwriting)
        var filesystem = statfs()
        guard nonseekablePipe(STDOUT_FILENO), nonseekablePipe(STDERR_FILENO),
              statfs(files.temporaryDirectory.path, &filesystem) == 0,
              filesystem.f_bsize > 0,
              filesystem.f_blocks <= 64 * 1_048_576 / UInt64(filesystem.f_bsize),
              !files.fileExists(atPath: args[1]), denied(args[1], O_RDONLY),
              denied(args[0], O_WRONLY), denied(args[2], O_WRONLY),
              args.dropFirst(3).allSatisfy({ denied($0, O_RDONLY) }) else {
            FileHandle.standardError.write(Data("Gate isolation failed.\\n".utf8))
            exit(1)
        }
        let child = Process()
        child.executableURL = URL(fileURLWithPath: "/usr/bin/true")
        if (try? child.run()) != nil {
            child.waitUntilExit()
            exit(1)
        }
        Swift.print("PASS SwiftGateIsolation")
        """

}
#endif
