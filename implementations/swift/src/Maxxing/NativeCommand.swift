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
    private enum CommandError: LocalizedError {
        case invalidTimeout
        case timedOut(String)
        case excessiveOutput
        case captureFailed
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
        stdoutLimit: Int? = nil,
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

        let outputURL = capture.appendingPathComponent("stdout")
        let errorURL = capture.appendingPathComponent("stderr")
        let inputURL = capture.appendingPathComponent("stdin")
        try Data().write(to: outputURL)
        try Data().write(to: errorURL)
        try Data((input ?? "").utf8).write(to: inputURL)

        let outputPipe = stdoutLimit.map { _ in Pipe() }
        let stdout = outputPipe == nil ? try FileHandle(forWritingTo: outputURL) : nil
        defer { stdout?.closeFile() }
        let stderr = try FileHandle(forWritingTo: errorURL)
        defer { stderr.closeFile() }
        let stdin = try FileHandle(forReadingFrom: inputURL)
        defer { stdin.closeFile() }

        let process = Process()
        process.currentDirectoryURL = directory
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = arguments
        process.environment = environment
        if let outputPipe { process.standardOutput = outputPipe }
        else { process.standardOutput = stdout }
        process.standardError = stderr
        process.standardInput = stdin

        let exited = DispatchSemaphore(value: 0)
        process.terminationHandler = { _ in exited.signal() }
        let deadline = DispatchTime.now() + .nanoseconds(nanoseconds)
        guard deadline != .distantFuture else { throw CommandError.invalidTimeout }
        try process.run()
        func stop() {
            if process.isRunning { process.terminate() }
            if exited.wait(timeout: .now() + .milliseconds(500)) == .timedOut,
               process.isRunning {
                _ = kill(process.processIdentifier, SIGKILL)
            }
        }

        var boundedOutput: Data?
        if let outputPipe, let stdoutLimit {
            try? outputPipe.fileHandleForWriting.close()
            defer { try? outputPipe.fileHandleForReading.close() }
            do {
                boundedOutput = try readBounded(outputPipe.fileHandleForReading.fileDescriptor, limit: stdoutLimit,
                                                deadline: deadline, executable: executable)
            } catch {
                if process.isRunning { stop() }
                throw error
            }
        }

        var termination: String?
        if let checkResources {
            do {
                while exited.wait(timeout: min(deadline, .now() + .milliseconds(50))) == .timedOut {
                    guard DispatchTime.now() < deadline else { throw CommandError.timedOut(executable) }
                    try checkResources(process.processIdentifier)
                }
                try checkResources(process.processIdentifier)
            } catch {
                termination = error.localizedDescription
                if process.isRunning { stop() }
            }
        } else if exited.wait(timeout: deadline) == .timedOut {
            stop()
            throw CommandError.timedOut(executable)
        }

        let outputData = try boundedOutput ?? Data(contentsOf: outputURL)
        let output: String
        if strictUTF8Output {
            guard let decoded = String(validating: outputData, as: UTF8.self) else {
                throw CocoaError(.fileReadInapplicableStringEncoding)
            }
            output = decoded
        } else {
            output = String(decoding: outputData, as: UTF8.self)
        }
        let errorData = try Data(contentsOf: errorURL)
        return NativeCommandResult(exitCode: process.isRunning ? 124 : process.terminationStatus, output: output,
                                   error: String(decoding: errorData, as: UTF8.self),
                                   outputData: outputData, errorData: errorData, terminationReason: termination)
    }

    private static func readBounded(_ fd: Int32, limit: Int, deadline: DispatchTime, executable: String) throws -> Data {
        var output = Data()
        var buffer = [UInt8](repeating: 0, count: 16_384)
        var incoming = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
        while true {
            let now = DispatchTime.now().uptimeNanoseconds
            let end = deadline.uptimeNanoseconds
            guard now < end else { throw CommandError.timedOut(executable) }
            let milliseconds = Int32(min((end - now + 999_999) / 1_000_000, UInt64(Int32.max)))
            let ready = poll(&incoming, 1, milliseconds)
            if ready < 0 && errno == EINTR { continue }
            guard ready >= 0 else { throw CommandError.captureFailed }
            if ready == 0 { continue }
            let length = buffer.withUnsafeMutableBytes { read(fd, $0.baseAddress, $0.count) }
            if length < 0 && errno == EINTR { continue }
            guard length >= 0 else { throw CommandError.captureFailed }
            if length == 0 { return output }
            guard length <= limit - output.count else { throw CommandError.excessiveOutput }
            output.append(contentsOf: buffer.prefix(length))
        }
    }

    static func git(directory: URL, arguments: [String], input: String? = nil) throws -> String {
        let result = try gitResult(directory: directory, arguments: arguments, input: input)
        guard let output = String(validating: result.outputData, as: UTF8.self) else {
            throw CocoaError(.fileReadInapplicableStringEncoding)
        }
        return output
    }

    static func gitData(directory: URL, arguments: [String]) throws -> Data {
        try gitResult(directory: directory, arguments: arguments, input: nil).outputData
    }

    private static func gitResult(directory: URL, arguments: [String], input: String?) throws -> NativeCommandResult {
        var environment = ProcessInfo.processInfo.environment.filter { !$0.key.hasPrefix("GIT_") }
        environment["GIT_CONFIG_NOSYSTEM"] = "1"
        environment["GIT_CONFIG_GLOBAL"] = "/dev/null"
        let result = try run(
            directory: directory,
            executable: "/usr/bin/env",
            arguments: ["git", "--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", "-c", "core.fsmonitor=false"] + arguments,
            environment: environment,
            input: input, stdoutLimit: 4_194_304
        )
        guard result.exitCode == 0 else {
            throw CommandError.gitFailed(result.exitCode, result.error)
        }
        return result
    }
}
