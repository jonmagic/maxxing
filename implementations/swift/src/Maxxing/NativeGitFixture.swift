import Foundation

private enum FixtureError: Error, CustomStringConvertible {
    case contentMismatch

    var description: String { "Committed fixture contents did not match" }
}

func runFixture(in directory: URL, inheritedGroup: Bool) throws {
    func git(_ arguments: [String]) throws -> Data {
        try NativeCommand.gitData(directory: directory, arguments: arguments, inheritedGroup: inheritedGroup)
    }

    let contents = Data("Swift Git fixture\n".utf8)
    _ = try git(["init", "--quiet", "--template="])
    try contents.write(to: directory.appendingPathComponent("fixture.txt"))
    _ = try git(["add", "--", "fixture.txt"])
    _ = try git(["-c", "user.name=Swift Fixture", "-c", "user.email=fixture@example.invalid",
                 "commit", "--quiet", "-m", "Add fixture"])
    guard try git(["show", "HEAD:fixture.txt"]) == contents else {
        throw FixtureError.contentMismatch
    }
}

func runGitFixture(inheritedGroup: Bool = false) throws {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("maxxing-swift-" + UUID().uuidString)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false,
                                            attributes: [.posixPermissions: 0o700])
    let result = Result { try runFixture(in: directory, inheritedGroup: inheritedGroup) }
    try FileManager.default.removeItem(at: directory)
    try result.get()
    Swift.print("PASS SwiftGitFixture")
}

func writeError(_ message: String) {
    FileHandle.standardError.write(Data((message + "\n").utf8))
}
