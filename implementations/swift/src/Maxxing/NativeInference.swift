import Foundation
#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif

struct NativeRoute: Codable, Equatable {
    let provider: String
    let model: String
    let effort: String
}

enum NativeInference {
    enum InferenceError: LocalizedError {
        case unknownProvider, promptTooLarge, commandFailed, noCompletion, malformedJSONL, unexpectedReply, fixtureFailed

        var errorDescription: String? {
            switch self {
            case .unknownProvider: return "Unknown inference provider."
            case .promptTooLarge: return "Inference prompt exceeds 48000 UTF-8 bytes."
            case .commandFailed: return "The provider CLI session failed."
            case .noCompletion: return "The provider returned no completion."
            case .malformedJSONL: return "Copilot returned malformed JSONL."
            case .unexpectedReply: return "Copilot did not return a single response from the configured model without tools."
            case .fixtureFailed: return "The Swift inference fixture failed."
            }
        }
    }

    static func complete(_ route: NativeRoute, prompt: String) throws -> String {
        guard route.provider == "openai" || route.provider == "copilot" else {
            throw InferenceError.unknownProvider
        }
        guard prompt.utf8.count <= 48_000 else { throw InferenceError.promptTooLarge }

        let files = FileManager.default
        let scratch = files.temporaryDirectory.appendingPathComponent("maxxing-inference-\(UUID().uuidString)", isDirectory: true)
        try files.createDirectory(at: scratch, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        let result = Result { try complete(route, prompt: prompt, in: scratch) }
        try files.removeItem(at: scratch)
        return try result.get()
    }

    private static func complete(_ route: NativeRoute, prompt: String, in scratch: URL) throws -> String {
        let isCopilot = route.provider == "copilot"
        let answer = scratch.appendingPathComponent("answer.txt")
        let common = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR", "SYSTEMROOT"]
        let allowed = Set(common + (isCopilot ? ["COPILOT_GITHUB_TOKEN"] : ["CODEX_HOME", "OPENAI_API_KEY"]))
        var environment = ProcessInfo.processInfo.environment.filter { allowed.contains($0.key) }
        let arguments: [String]
        if isCopilot {
            environment["COPILOT_HOME"] = scratch.appendingPathComponent("config").path
            environment["COPILOT_CACHE_HOME"] = scratch.appendingPathComponent("cache").path
            environment["COPILOT_PLUGIN_DIR_ONLY"] = "true"
            environment["COPILOT_DISABLE_LOGIN_SHELL_ENV"] = "true"
            arguments = ["copilot", "--silent", "--output-format", "json", "--stream", "off", "--no-color",
                         "--no-auto-update", "--no-custom-instructions", "--no-bash-env", "--no-ask-user",
                         "--disable-builtin-mcps", "--sync-session=off", "--available-tools=maxxing_no_tools",
                         "--deny-tool=shell", "--deny-tool=read", "--deny-tool=write", "--deny-tool=url",
                         "--deny-tool=memory", "--disallow-temp-dir", "--model", route.model,
                         "--reasoning-effort", route.effort, "--max-ai-credits", "30"]
        } else {
            arguments = ["codex", "exec", "--ignore-user-config", "--ignore-rules", "--ephemeral", "--skip-git-repo-check",
                         "--sandbox", "read-only", "--disable", "shell_tool", "--disable", "hooks", "--disable", "plugins",
                         "--disable", "multi_agent_v2", "--enable", "skip_host_skill_discovery", "-c", "approval_policy=never",
                         "-c", "web_search=disabled", "-c", "model_reasoning_effort=\(route.effort)", "--model", route.model,
                         "--color", "never", "--output-last-message", answer.path, "-"]
        }

        let result: NativeCommandResult
        do {
            let boundedFile = "ulimit -f 256 || exit 125\nexec /usr/bin/env \"$@\""
            let executable = isCopilot ? "/usr/bin/env" : "/bin/bash"
            let launched = isCopilot ? arguments : ["-c", boundedFile, "maxxing-inference"] + arguments
            result = try NativeCommand.run(directory: scratch, executable: executable, arguments: launched,
                                           environment: environment, input: prompt, timeout: 120, strictUTF8Output: isCopilot,
                                           pipeLimit: (stdout: 1_048_576, stderr: 131_072))
        } catch let error as NativeCommand.CleanupFailure {
            throw error
        } catch {
            throw InferenceError.commandFailed
        }
        guard result.exitCode == 0 else { throw InferenceError.commandFailed }
        if isCopilot {
            return try readCopilotReply(Data(result.output.utf8), model: route.model)
        }
        return try readAnswerFile(answer)
    }

    private static func readAnswerFile(_ answer: URL) throws -> String {
        let maximum = 262_144
        let descriptor = open(answer.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        guard descriptor >= 0 else { throw InferenceError.noCompletion }
        let file = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        defer { file.closeFile() }
        var info = stat()
        guard fstat(descriptor, &info) == 0, info.st_mode & S_IFMT == S_IFREG,
              info.st_size >= 0, info.st_size <= maximum else { throw InferenceError.noCompletion }
        var answerBytes = Data()
        while let chunk = try file.read(upToCount: min(16_384, maximum - answerBytes.count + 1)), !chunk.isEmpty {
            guard chunk.count <= maximum - answerBytes.count else { throw InferenceError.noCompletion }
            answerBytes.append(chunk)
        }
        guard let reply = String(validating: answerBytes, as: UTF8.self), !isBlank(reply) else {
            throw InferenceError.noCompletion
        }
        return reply
    }

    private static func isBlank(_ value: String) -> Bool {
        value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private static func isJSONWhitespace(_ byte: UInt8) -> Bool {
        byte == 0x20 || byte == 0x09 || byte == 0x0A || byte == 0x0D
    }

    private enum Container {
        case object(Set<Data>)
        case array
    }

    static func validateRecord(_ bytes: [UInt8]) throws {
        guard !bytes.starts(with: [0xEF, 0xBB, 0xBF]) else { throw InferenceError.malformedJSONL }
        var containers: [Container] = []
        var stringStart: Int?
        var lastString: Range<Int>?
        var escaped = false
        var previous: UInt8?

        for (index, byte) in bytes.enumerated() {
            if (byte < 0x20 || byte == 0x7f) && (stringStart != nil || !isJSONWhitespace(byte)) {
                throw InferenceError.malformedJSONL
            }
            if let start = stringStart {
                if escaped {
                    escaped = false
                } else if byte == 0x5C {
                    escaped = true
                } else if byte == 0x22 {
                    stringStart = nil
                    lastString = start..<(index + 1)
                    previous = byte
                }
                continue
            }
            if isJSONWhitespace(byte) { continue }
            switch byte {
            case 0x22: stringStart = index
            case 0x7B: containers.append(.object([]))
            case 0x5B: containers.append(.array)
            case 0x7D, 0x5D:
                guard previous != 0x2C, containers.popLast() != nil else { throw InferenceError.malformedJSONL }
            case 0x3A:
                guard previous == 0x22, let range = lastString, case .object(var keys)? = containers.popLast() else {
                    throw InferenceError.malformedJSONL
                }
                // Decode escapes before comparison, but do not fold distinct Unicode spellings.
                let key = try JSONDecoder().decode(String.self, from: Data(bytes[range]))
                guard keys.insert(Data(key.utf8)).inserted else { throw InferenceError.malformedJSONL }
                containers.append(.object(keys))
            default: break
            }
            previous = byte
        }
    }

    static func readCopilotReply(_ output: Data, model: String) throws -> String {
        guard String(validating: output, as: UTF8.self) != nil else { throw InferenceError.malformedJSONL }
        var reply: String?
        for line in output.split(separator: 0x0A) {
            if line.allSatisfy(isJSONWhitespace) { continue }
            let object: Any
            do {
                try validateRecord(Array(line))
                object = try JSONSerialization.jsonObject(with: Data(line))
            } catch {
                throw InferenceError.malformedJSONL
            }
            guard let event = object as? [String: Any], let type = event["type"] as? String else {
                throw InferenceError.malformedJSONL
            }
            guard !type.utf8.starts(with: "tool.".utf8) else { throw InferenceError.unexpectedReply }
            if type != "assistant.message" { continue }
            guard reply == nil, let message = event["data"] as? [String: Any],
                  let actualModel = message["model"] as? String, actualModel.utf8.elementsEqual(model.utf8),
                  let tools = message["toolRequests"] as? [Any], tools.isEmpty,
                  let content = message["content"] as? String, !isBlank(content) else {
                throw InferenceError.unexpectedReply
            }
            reply = content
        }
        guard let reply else { throw InferenceError.noCompletion }
        return reply
    }

}
