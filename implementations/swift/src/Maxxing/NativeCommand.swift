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
}

enum NativeCommand {
    private enum CommandError: LocalizedError {
        case invalidTimeout
        case timedOut(String)
        case gitFailed(Int32, String)

        var errorDescription: String? {
            switch self {
            case .invalidTimeout:
                return "The command timeout must be finite, nonnegative, and representable."
            case .timedOut(let executable):
                return "Command timed out: \(executable)"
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
        strictUTF8Output: Bool = false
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

        let stdout = try FileHandle(forWritingTo: outputURL)
        defer { stdout.closeFile() }
        let stderr = try FileHandle(forWritingTo: errorURL)
        defer { stderr.closeFile() }
        let stdin = try FileHandle(forReadingFrom: inputURL)
        defer { stdin.closeFile() }

        let process = Process()
        process.currentDirectoryURL = directory
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = arguments
        process.environment = environment
        process.standardOutput = stdout
        process.standardError = stderr
        process.standardInput = stdin

        let exited = DispatchSemaphore(value: 0)
        process.terminationHandler = { _ in exited.signal() }
        let deadline = DispatchTime.now() + .nanoseconds(nanoseconds)
        guard deadline != .distantFuture else { throw CommandError.invalidTimeout }
        try process.run()
        if exited.wait(timeout: deadline) == .timedOut {
            if process.isRunning { process.terminate() }
            if exited.wait(timeout: .now() + .milliseconds(250)) == .timedOut,
               process.isRunning {
                _ = kill(process.processIdentifier, SIGKILL)
            }
            throw CommandError.timedOut(executable)
        }

        let outputData = try Data(contentsOf: outputURL)
        let output: String
        if strictUTF8Output {
            guard let decoded = String(validating: outputData, as: UTF8.self) else {
                throw CocoaError(.fileReadInapplicableStringEncoding)
            }
            output = decoded
        } else {
            output = String(decoding: outputData, as: UTF8.self)
        }
        return NativeCommandResult(
            exitCode: process.terminationStatus,
            output: output,
            error: String(decoding: try Data(contentsOf: errorURL), as: UTF8.self)
        )
    }

    static func git(directory: URL, arguments: [String]) throws -> String {
        var environment = ProcessInfo.processInfo.environment.filter { !$0.key.hasPrefix("GIT_") }
        environment["GIT_CONFIG_NOSYSTEM"] = "1"
        environment["GIT_CONFIG_GLOBAL"] = "/dev/null"
        let result = try run(
            directory: directory,
            executable: "/usr/bin/env",
            arguments: ["git", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false"] + arguments,
            environment: environment
        )
        guard result.exitCode == 0 else {
            throw CommandError.gitFailed(result.exitCode, result.error)
        }
        return result.output
    }
}
