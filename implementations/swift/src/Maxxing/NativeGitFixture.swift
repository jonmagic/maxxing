import Foundation

private func git(_ arguments: [String], in directory: URL) throws -> Data {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
    process.currentDirectoryURL = directory
    process.arguments = ["git", "-c", "core.hooksPath=/dev/null"] + arguments
    var environment = ProcessInfo.processInfo.environment.filter { !$0.key.hasPrefix("GIT_") }
    environment["GIT_CONFIG_GLOBAL"] = "/dev/null"
    environment["GIT_CONFIG_NOSYSTEM"] = "1"
    process.environment = environment

    let output = Pipe()
    process.standardOutput = output
    process.standardError = output
    process.standardInput = FileHandle.nullDevice
    try process.run()
    let data = output.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()
    guard process.terminationReason == .exit, process.terminationStatus == 0 else {
        FileHandle.standardError.write(data)
        throw FixtureError.gitFailed(arguments[0], process.terminationStatus)
    }
    return data
}

private enum FixtureError: Error, CustomStringConvertible {
    case gitFailed(String, Int32)
    case contentMismatch

    var description: String {
        switch self {
        case let .gitFailed(command, status):
            return "git \(command) failed (status \(status))"
        case .contentMismatch:
            return "Committed fixture contents did not match"
        }
    }
}

func runFixture(in directory: URL) throws {
    let contents = Data("Swift Git fixture\n".utf8)
    _ = try git(["init", "--quiet", "--template="], in: directory)
    try contents.write(to: directory.appendingPathComponent("fixture.txt"))
    _ = try git(["add", "--", "fixture.txt"], in: directory)
    _ = try git(["-c", "user.name=Swift Fixture", "-c", "user.email=fixture@example.invalid",
                 "commit", "--quiet", "-m", "Add fixture"], in: directory)
    guard try git(["show", "HEAD:fixture.txt"], in: directory) == contents else {
        throw FixtureError.contentMismatch
    }
}

func runGitFixture() throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("maxxing-swift-" + UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
                                            attributes: [.posixPermissions: 0o700])
    let result = Result { try runFixture(in: directory) }
    try FileManager.default.removeItem(at: directory)
    try result.get()
    print("PASS SwiftGitFixture")
}

func writeError(_ message: String) {
    FileHandle.standardError.write(Data((message + "\n").utf8))
}
