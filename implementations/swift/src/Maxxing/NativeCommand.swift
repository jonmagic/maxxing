import Dispatch
import Foundation
#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif

struct NativeCommandResult {
    let exitCode: Int32
    let output: String
    let error: String
    let outputData: Data
    let errorData: Data
    let terminationReason: String?
}

enum NativeCommand {
    struct CleanupFailure: LocalizedError {
        let code: Int32
        var errorDescription: String? { "Cannot finish native process cleanup (errno \(code))." }
    }

    private enum CommandError: LocalizedError {
        case invalidTimeout
        case timedOut(String)
        case excessiveOutput
        case captureFailed
        case processControl(Int32)
        case gitFailed(Int32, String)

        var errorDescription: String? {
            switch self {
            case .invalidTimeout:
                return "The command timeout must be finite, nonnegative, and representable."
            case .timedOut(let executable):
                return "Command timed out: \(executable)"
            case .excessiveOutput:
                return "Command output exceeds the capture limit."
            case .captureFailed:
                return "Cannot read bounded command output."
            case .processControl(let errno):
                return "Native process supervision failed (errno \(errno))."
            case .gitFailed(let code, let message):
                return "Git exited with status \(code): \(message)"
            }
        }
    }

    static func run(
        directory: URL,
        executable: String,
        arguments: [String],
        environment: [String: String],
        input: String? = nil,
        timeout: TimeInterval = 90,
        strictUTF8Output: Bool = false,
        pipeLimit: (stdout: Int, stderr: Int)? = nil,
        evidenceLimit: Int? = nil,
        inheritedGroup: Bool = false,
        checkResources: ((Int32) throws -> Void)? = nil
    ) throws -> NativeCommandResult {
        guard timeout.isFinite, timeout >= 0,
              let nanoseconds = Int(exactly: (timeout * 1_000_000_000).rounded(.up)) else {
            throw CommandError.invalidTimeout
        }

        let files = FileManager.default
        let capture = files.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try files.createDirectory(at: capture, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? files.removeItem(at: capture) }

        let inputURL = capture.appendingPathComponent("stdin")
        try Data((input ?? "").utf8).write(to: inputURL)
        let stdin = try FileHandle(forReadingFrom: inputURL)
        defer { stdin.closeFile() }
        let pipes = [Pipe(), Pipe()]
        defer {
            for pipe in pipes {
                try? pipe.fileHandleForWriting.close()
                try? pipe.fileHandleForReading.close()
            }
        }

        let deadline = DispatchTime.now() + .nanoseconds(nanoseconds)
        guard deadline != .distantFuture else { throw CommandError.invalidTimeout }
        let child = try Child.start(directory: directory, executable: executable, arguments: arguments,
                                    environment: environment, stdin: stdin, pipes: pipes, inheritedGroup: inheritedGroup)
        for pipe in pipes { try? pipe.fileHandleForWriting.close() }

        let limits = pipeLimit ?? (stdout: evidenceLimit ?? 1_048_576, stderr: evidenceLimit ?? 65_536)
        var captured = [Data(), Data()]
        var descendantsStopped = false
        func observeLeader() throws -> Bool {
            if descendantsStopped { return true }
            guard try child.hasExited() else { return false }
            try child.stopDescendants()
            descendantsStopped = true
            return true
        }
        func check() throws {
            if try !observeLeader() { try checkResources?(child.pid) }
        }
        let operation = Result {
            try readBounded(pipes.map { $0.fileHandleForReading.fileDescriptor }, limits: [limits.stdout, limits.stderr],
                            totalLimit: evidenceLimit, deadline: deadline, executable: executable,
                            monitor: check, beforeRead: { _ = try observeLeader() }, into: &captured)
            try child.wait(until: deadline, executable: executable, monitor: check)
        }
        let failure: Error?
        switch operation {
        case .success: failure = nil
        case .failure(let error): failure = error
        }
        let exitCode = try child.finish(cancelled: failure != nil, descendantsStopped: descendantsStopped)
        if let cleanup = failure as? CleanupFailure { throw cleanup }
        if let failure, evidenceLimit == nil { throw failure }
        let termination = failure?.localizedDescription

        let outputData = captured[0]
        let errorData = captured[1]
        let output: String
        if strictUTF8Output {
            guard let decoded = String(validating: outputData, as: UTF8.self) else {
                throw CocoaError(.fileReadInapplicableStringEncoding)
            }
            output = decoded
        } else {
            output = String(decoding: outputData, as: UTF8.self)
        }
        return NativeCommandResult(exitCode: exitCode, output: output,
                                   error: String(decoding: errorData, as: UTF8.self),
                                   outputData: outputData, errorData: errorData, terminationReason: termination)
    }

    #if os(macOS)
    private struct Child {
        let pid: pid_t
        let ownsGroup: Bool

        static func start(directory: URL, executable: String, arguments: [String], environment: [String: String],
                          stdin: FileHandle, pipes: [Pipe], inheritedGroup: Bool) throws -> Child {
            func checked(_ result: Int32) throws {
                guard result == 0 else { throw CommandError.processControl(result) }
            }
            var fdActions: posix_spawn_file_actions_t?
            try checked(posix_spawn_file_actions_init(&fdActions))
            defer { _ = posix_spawn_file_actions_destroy(&fdActions) }
            if #available(macOS 26.0, *) {
                try checked(posix_spawn_file_actions_addchdir(&fdActions, directory.path))
            } else {
                try checked(posix_spawn_file_actions_addchdir_np(&fdActions, directory.path))
            }
            try checked(posix_spawn_file_actions_adddup2(&fdActions, stdin.fileDescriptor, STDIN_FILENO))
            try checked(posix_spawn_file_actions_adddup2(&fdActions, pipes[0].fileHandleForWriting.fileDescriptor, STDOUT_FILENO))
            try checked(posix_spawn_file_actions_adddup2(&fdActions, pipes[1].fileHandleForWriting.fileDescriptor, STDERR_FILENO))

            var attributes: posix_spawnattr_t?
            try checked(posix_spawnattr_init(&attributes))
            defer { _ = posix_spawnattr_destroy(&attributes) }
            let ownFlags = inheritedGroup ? 0 : POSIX_SPAWN_SETPGROUP
            try checked(posix_spawnattr_setflags(&attributes, Int16(bitPattern: UInt16(POSIX_SPAWN_CLOEXEC_DEFAULT | ownFlags))))
            if !inheritedGroup { try checked(posix_spawnattr_setpgroup(&attributes, 0)) }

            let argv = [executable] + arguments
            let values = environment.map { "\($0.key)=\($0.value)" }
            guard (argv + values + [directory.path]).allSatisfy({ !$0.utf8.contains(0) }) else {
                throw CommandError.processControl(EINVAL)
            }
            var argPointers = argv.map { strdup($0) }
            var envPointers = values.map { strdup($0) }
            defer {
                for pointer in argPointers + envPointers { free(pointer) }
            }
            guard (argPointers + envPointers).allSatisfy({ $0 != nil }) else { throw CommandError.processControl(ENOMEM) }
            argPointers.append(nil)
            envPointers.append(nil)
            var pid: pid_t = 0
            try checked(posix_spawn(&pid, executable, &fdActions, &attributes, &argPointers, &envPointers))
            return Child(pid: pid, ownsGroup: !inheritedGroup)
        }

        func hasExited() throws -> Bool {
            var information = siginfo_t()
            var result: Int32
            repeat {
                result = waitid(P_PID, id_t(pid), &information, WEXITED | WNOHANG | WNOWAIT)
            } while result != 0 && errno == EINTR
            guard result == 0 else { throw CommandError.processControl(errno) }
            return information.si_pid == pid
        }

        func wait(until deadline: DispatchTime, executable: String, monitor: () throws -> Void) throws {
            while try !hasExited() {
                guard DispatchTime.now() < deadline else { throw CommandError.timedOut(executable) }
                try monitor()
                Thread.sleep(forTimeInterval: 0.01)
            }
        }

        func stopDescendants() throws {
            guard ownsGroup else { return }
            if kill(-pid, SIGKILL) != 0 && errno != ESRCH {
                let error = errno
                // An unreaped, exited leader can be the group's only member on Darwin.
                guard error == EPERM, try hasExited(), try !hasLiveDescendants() else {
                    throw CleanupFailure(code: error)
                }
            }
            let limit = DispatchTime.now() + .seconds(2)
            while try hasLiveDescendants() {
                guard DispatchTime.now() < limit else { throw CleanupFailure(code: ETIMEDOUT) }
                Thread.sleep(forTimeInterval: 0.01)
            }
        }

        func finish(cancelled: Bool, descendantsStopped: Bool) throws -> Int32 {
            if cancelled {
                _ = kill(pid, SIGTERM)
                try? wait(until: .now() + .milliseconds(500), executable: "child", monitor: {})
                if !ownsGroup { _ = kill(pid, SIGKILL) }
            }
            let cleanup = Result {
                if !descendantsStopped { try stopDescendants() }
            }
            if case .failure = cleanup { _ = kill(pid, SIGKILL) }
            let cleanupDeadline = DispatchTime.now() + .seconds(2)
            var status: Int32 = 0
            while true {
                let result = waitpid(pid, &status, WNOHANG)
                if result == pid { break }
                guard result == 0 || errno == EINTR else { throw CleanupFailure(code: errno) }
                guard DispatchTime.now() < cleanupDeadline else { throw CleanupFailure(code: ETIMEDOUT) }
                Thread.sleep(forTimeInterval: 0.01)
            }
            try cleanup.get()
            let signal = status & 0x7F
            return signal == 0 ? (status >> 8) & 0xFF : signal
        }

        private func hasLiveDescendants() throws -> Bool {
            var members = [pid_t](repeating: 0, count: 256)
            let byteCount = members.withUnsafeMutableBytes {
                errno = 0
                return proc_listpids(UInt32(PROC_PGRP_ONLY), UInt32(pid), $0.baseAddress, Int32($0.count))
            }
            let enumerationError = errno
            guard byteCount > 0 else { throw CleanupFailure(code: enumerationError == 0 ? EIO : enumerationError) }
            let width = MemoryLayout<pid_t>.size
            guard Int(byteCount) % width == 0, Int(byteCount) / width < members.count else {
                throw CleanupFailure(code: EOVERFLOW)
            }
            for member in members.prefix(Int(byteCount) / width) where member != 0 && member != pid {
                var info = proc_bsdinfo()
                let size = Int32(MemoryLayout<proc_bsdinfo>.size)
                errno = 0
                let read = proc_pidinfo(member, PROC_PIDTBSDINFO, 0, &info, size)
                let inspectionError = errno
                if read == size {
                    if info.pbi_pgid == UInt32(pid) && info.pbi_status != UInt32(SZOMB) { return true }
                } else {
                    errno = 0
                    let group = getpgid(member)
                    guard group == -1 && errno == ESRCH else {
                        throw CleanupFailure(code: inspectionError == 0 ? EIO : inspectionError)
                    }
                }
            }
            return false
        }
    }
    #else
    private struct Child {
        let process: Process
        let exited: DispatchSemaphore
        var pid: Int32 { process.processIdentifier }

        static func start(directory: URL, executable: String, arguments: [String], environment: [String: String],
                          stdin: FileHandle, pipes: [Pipe], inheritedGroup: Bool) throws -> Child {
            let process = Process()
            process.currentDirectoryURL = directory
            process.executableURL = URL(fileURLWithPath: executable)
            process.arguments = arguments
            process.environment = environment
            process.standardInput = stdin
            process.standardOutput = pipes[0]
            process.standardError = pipes[1]
            let exited = DispatchSemaphore(value: 0)
            process.terminationHandler = { _ in exited.signal() }
            try process.run()
            return Child(process: process, exited: exited)
        }

        func wait(until deadline: DispatchTime, executable: String, monitor: () throws -> Void) throws {
            while exited.wait(timeout: min(deadline, .now() + .milliseconds(50))) == .timedOut {
                guard DispatchTime.now() < deadline else { throw CommandError.timedOut(executable) }
                try monitor()
            }
        }

        func hasExited() throws -> Bool { !process.isRunning }

        func stopDescendants() throws {}

        func finish(cancelled: Bool, descendantsStopped: Bool) throws -> Int32 {
            if cancelled && process.isRunning {
                process.terminate()
                if exited.wait(timeout: .now() + .milliseconds(500)) == .timedOut && process.isRunning {
                    _ = kill(pid, SIGKILL)
                }
            }
            process.waitUntilExit()
            return process.terminationStatus
        }
    }
    #endif

    private static func readBounded(_ descriptors: [Int32], limits: [Int], totalLimit: Int?,
                                    deadline: DispatchTime, executable: String, monitor: () throws -> Void,
                                    beforeRead: () throws -> Void, into output: inout [Data]) throws {
        var total = 0
        var buffer = [UInt8](repeating: 0, count: 16_384)
        var incoming = descriptors.map { pollfd(fd: $0, events: Int16(POLLIN), revents: 0) }
        var nextCheck = DispatchTime.now()
        while incoming.contains(where: { $0.fd >= 0 }) {
            let now = DispatchTime.now()
            guard now < deadline else { throw CommandError.timedOut(executable) }
            if now >= nextCheck {
                try monitor()
                nextCheck = .now() + .milliseconds(50)
            }
            let end = min(deadline, nextCheck).uptimeNanoseconds
            let delta = end - now.uptimeNanoseconds
            let milliseconds = Int32(min((delta + 999_999) / 1_000_000, UInt64(Int32.max)))
            let ready = incoming.withUnsafeMutableBufferPointer { poll($0.baseAddress, nfds_t($0.count), milliseconds) }
            if ready < 0 && errno == EINTR { continue }
            guard ready >= 0 else { throw CommandError.captureFailed }
            if ready == 0 { continue }
            for index in incoming.indices where incoming[index].revents != 0 {
                try beforeRead()
                let fd = incoming[index].fd
                let length = buffer.withUnsafeMutableBytes { read(fd, $0.baseAddress, $0.count) }
                if length < 0 && errno == EINTR { continue }
                guard length >= 0 else { throw CommandError.captureFailed }
                if length == 0 {
                    incoming[index].fd = -1
                    continue
                }
                let individual = limits[index] - output[index].count
                let remaining = totalLimit.map { $0 - total } ?? individual
                let accepted = min(length, individual, remaining)
                output[index].append(contentsOf: buffer.prefix(accepted))
                total += accepted
                guard accepted == length else { throw CommandError.excessiveOutput }
            }
        }
    }

    static func git(directory: URL, arguments: [String], input: String? = nil) throws -> String {
        let result = try gitResult(directory: directory, arguments: arguments, input: input)
        guard let output = String(validating: result.outputData, as: UTF8.self) else {
            throw CocoaError(.fileReadInapplicableStringEncoding)
        }
        return output
    }

    static func gitData(directory: URL, arguments: [String], inheritedGroup: Bool = false) throws -> Data {
        try gitResult(directory: directory, arguments: arguments, input: nil, inheritedGroup: inheritedGroup).outputData
    }

    private static func gitResult(directory: URL, arguments: [String], input: String?, inheritedGroup: Bool = false) throws -> NativeCommandResult {
        #if os(macOS)
        let executable = "/Library/Developer/CommandLineTools/usr/bin/git"
        #else
        let executable = "/usr/bin/git"
        #endif
        let environment = ["PATH": "/usr/bin:/bin", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
                           "GIT_ATTR_NOSYSTEM": "1", "GIT_TERMINAL_PROMPT": "0"]
        let result = try run(
            directory: directory,
            executable: executable,
            arguments: ["--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", "-c", "core.fsmonitor=false", "-c", "core.attributesFile=/dev/null"] + arguments,
            environment: environment,
            input: input, pipeLimit: (stdout: 4_194_304, stderr: 65_536), inheritedGroup: inheritedGroup
        )
        guard result.exitCode == 0 else {
            throw CommandError.gitFailed(result.exitCode, result.error)
        }
        return result
    }
}
