import Foundation

struct NativeRoute: Codable, Equatable {
    let provider: String
    let model: String
    let effort: String
}

enum NativeInference {
    private enum InferenceError: LocalizedError {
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
            result = try NativeCommand.run(directory: scratch, executable: "/usr/bin/env", arguments: arguments,
                                           environment: environment, input: prompt, timeout: 120, strictUTF8Output: isCopilot)
        } catch {
            throw InferenceError.commandFailed
        }
        guard result.exitCode == 0 else { throw InferenceError.commandFailed }
        if isCopilot {
            return try readCopilotReply(Data(result.output.utf8), model: route.model)
        }
        guard FileManager.default.fileExists(atPath: answer.path) else { throw InferenceError.noCompletion }
        guard let reply = String(validating: try Data(contentsOf: answer), as: UTF8.self), !isBlank(reply) else {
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

    private static func validateRecord(_ bytes: [UInt8]) throws {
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

    private static func readCopilotReply(_ output: Data, model: String) throws -> String {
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
        print("PASS SwiftNativeInference")
    }
}
