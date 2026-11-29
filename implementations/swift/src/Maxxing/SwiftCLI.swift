import Foundation

private let usage = "Usage: maxxing-swift {selfcheck|--help|--version|run-queue <bare-repo> <state-directory> <queue.json>}"

#if os(macOS)
private func fixtureRubyProfile() throws {
    let rubyPath = "implementations/ruby/src/Maxxing/First.rb"
    let swiftPath = "implementations/swift/src/Maxxing/First.swift"
    func decode(_ path: String, languageField: String) throws -> NativeQueue.Goal {
        let json = """
            {"id":"profile","ambitionId":"fixture","title":"Profile","body":"Profile fixture",
             "editableFiles":["\(path)"],"contextFiles":[],"checks":[]\(languageField)}
            """
        return try JSONDecoder().decode(NativeQueue.Goal.self, from: Data(json.utf8))
    }
    let rubyField = ",\"language\":\"ruby\""
    let ruby = try decode(rubyPath, languageField: rubyField)
    let implicitSwift = try decode(swiftPath, languageField: "")
    let explicitSwift = try decode(swiftPath, languageField: ",\"language\":\"swift\"")
    guard ruby.profile == .ruby, implicitSwift.profile == .swift, explicitSwift.profile == .swift else {
        throw NativeQueue.Failure("Incorrect explicit or default language profile.")
    }
    for goal in [ruby, implicitSwift, explicitSwift] { try NativeQueue.validateSourcePaths(goal) }

    let root = ruby.profile.root
    let trackedFile = "implementations/swift/README.md"
    let fileAncestor = root + "/Blocked"
    let emptyAlias = "implementations/ruby/src/maxxing"
    let composed = "implementations/\u{00E9}"
    let decomposed = "implementations/e\u{0301}"
    let entries: [(path: String, isTree: Bool)] = [
        ("implementations", true), ("implementations/swift", true), (trackedFile, false),
        (root, true), (fileAncestor, false), (emptyAlias, true), (composed, true), (decomposed, true)
    ]
    let aliasInputs = NativeQueue.rubyBaseAliasInputs(
        entries, authorized: ruby.editableFiles + [fileAncestor + "/New.rb", decomposed + "/New.rb"])
    let expectedInputs = [trackedFile, fileAncestor, emptyAlias, composed].joined(separator: "\0") + "\0"
    guard aliasInputs.utf8.elementsEqual(expectedInputs.utf8) else {
        throw NativeQueue.Failure("Ruby base alias inputs did not preserve files and byte-distinct terminal trees.")
    }

    let unrelated = "implementations/ruby/src/Other/First.rb"
    for (path, field) in [(unrelated, rubyField), (swiftPath, rubyField), (rubyPath, ""),
                          (ruby.profile.root + "/\u{0301}First.rb", rubyField),
                          (implicitSwift.profile.root + "/\u{0301}First.swift", "")] {
        let invalid = try decode(path, languageField: field)
        do {
            try NativeQueue.validateSourcePaths(invalid)
        } catch is NativeQueue.Failure {
            continue
        }
        throw NativeQueue.Failure("Profile accepted an invalid source path: \(path)")
    }

    func proposal(_ path: String) -> String {
        "{\"edits\":[{\"path\":\"\(path)\",\"old\":null,\"new\":\"# fixture\"}]}"
    }
    let sources = [NativeQueue.Source(path: rubyPath, content: nil, mode: "100644")]
    let writes = try NativeQueue.plan(proposal(rubyPath), goal: ruby, sources: sources)
    guard writes.count == 1, writes[0].source.path == rubyPath else {
        throw NativeQueue.Failure("The exact Ruby path was not authorized.")
    }
    for path in [unrelated, ruby.profile.root + "/first.rb", ruby.profile.root + "/Second.rb"] {
        do {
            _ = try NativeQueue.plan(proposal(path), goal: ruby, sources: sources)
        } catch let failure as NativeQueue.Failure where failure.message == "Invalid or unapproved source edit." {
            continue
        }
        throw NativeQueue.Failure("An unapproved Ruby edit was accepted: \(path)")
    }
}

private func fixtureScopedGuides() throws {
    let implementation = "implementations"
    let nested = implementation + "/\u{0301}swift"
    let decomposed = nested + "/e\u{0301}"
    let composed = nested + "/\u{00E9}"
    let untracked = nested + "/untracked/AGENTS.md"
    let expected = ["AGENTS.md", implementation + "/AGENTS.md", nested + "/AGENTS.md",
                    decomposed + "/AGENTS.md", composed + "/AGENTS.md"]
    let tracked = expected + [implementation + "/sibling/AGENTS.md", composed + "/deeper/AGENTS.md"]
    var entries: [Data: Data] = [:]
    var blobs: [String: Data] = [:]
    for (index, path) in tracked.enumerated() {
        let object = String(index)
        let mode = index == 2 ? "100755" : "100644"
        entries[Data(path.utf8)] = Data("\(mode) blob \(object)\t\(path)\0".utf8)
        blobs[object] = Data("guide \(index)\r\n".utf8)
    }
    let invalid = nested + "/invalid/AGENTS.md"
    let oversized = nested + "/oversized/AGENTS.md"
    let link = nested + "/link/AGENTS.md"
    let alias = nested + "/alias/AGENTS.md"
    entries[Data(invalid.utf8)] = Data("100644 blob invalid\t\(invalid)\0".utf8)
    entries[Data(oversized.utf8)] = Data("100644 blob oversized\t\(oversized)\0".utf8)
    entries[Data(link.utf8)] = Data("120000 blob link\t\(link)\0".utf8)
    entries[Data(alias.utf8)] = Data("100644 blob alias\t\(nested)/Alias/AGENTS.md\0".utf8)
    blobs["invalid"] = Data([0xFF])
    blobs["oversized"] = Data(String(repeating: "\u{00E9}", count: 4_001).utf8)
    var lookups = Set<Data>()
    var reads: [String] = []
    let guides = try NativeQueue.scopedGuides([
        composed + "/First.swift", decomposed + "/Second.swift", nested + "/Third.swift",
        nested + "/untracked/Absent.swift", nested + "/invalid/File.swift", nested + "/oversized/File.swift",
        nested + "/link/File.swift", nested + "/alias/File.swift"
    ], treeEntry: { path in
        let key = Data(path.utf8)
        lookups.insert(key)
        return entries[key] ?? Data()
    }, readBlob: { object in
        reads.append(object)
        guard let data = blobs[object] else { throw NativeQueue.Failure("Unexpected fixture blob read: \(object)") }
        return data
    })
    let expectedReads = Set(expected.indices.map { String($0) } + ["invalid", "oversized"])
    guard guides.map({ Data($0.path.utf8) }) == expected.map({ Data($0.utf8) }),
          guides.map({ Data($0.content.utf8) }) == expected.indices.map({ Data("guide \($0)\r\n".utf8) }),
          lookups.contains(Data(untracked.utf8)), Set(reads) == expectedReads, reads.count == expectedReads.count else {
        throw NativeQueue.Failure("Unexpected scoped guide selection, order, or blob reads.")
    }
}

private func fixtureCandidateRetry() throws {
    enum Step: Equatable { case rejected, success, ineligible }
    func check(_ enabled: Bool, _ script: [Step], calls expected: Int, result: Step) throws {
        let rejection = NativeQueue.CandidateRejection(message: "scripted rejection", evidence: "scripted evidence")
        var calls = 0
        let actual: Step
        do {
            try NativeQueue.retryCandidate(enabled: enabled) { previous in
                calls += 1
                guard calls <= script.count,
                      previous?.evidence == (calls == 1 ? nil : rejection.evidence) else {
                    throw NativeQueue.Failure("Unexpected retry invocation or evidence.")
                }
                switch script[calls - 1] {
                case .rejected: throw rejection
                case .success: return
                case .ineligible: throw NativeQueue.Failure("gate failed; see gate.json")
                }
            }
            actual = .success
        } catch is NativeQueue.CandidateRejection {
            actual = .rejected
        } catch let failure as NativeQueue.Failure where failure.message == "gate failed; see gate.json" {
            actual = .ineligible
        }
        guard calls == expected, actual == result else {
            throw NativeQueue.Failure("Expected \(expected) candidate calls and \(result); got \(calls) and \(actual).")
        }
    }
    try check(false, [.rejected, .success], calls: 1, result: .rejected)
    try check(true, [.rejected, .success], calls: 2, result: .success)
    try check(true, [.rejected, .rejected, .success], calls: 2, result: .rejected)
    try check(true, [.ineligible, .success], calls: 1, result: .ineligible)
}

private func fixtureCopilotContext() throws {
    for (provider, limit) in [("copilot", 72_000), ("openai", 48_000)] {
        let boundary = String(repeating: "\u{00E9}", count: limit / 2)
        try NativeInference.validatePrompt(boundary, provider: provider)
        do {
            try NativeInference.validatePrompt(boundary + "x", provider: provider)
        } catch NativeInference.InferenceError.promptTooLarge(let actualLimit) where actualLimit == limit {
            continue
        }
        throw NativeInference.InferenceError.fixtureFailed
    }
}

private func fixtureDisjointEdits() throws {
    let path = NativeQueue.project + "/DisjointFixture.swift"
    let goal = NativeQueue.Goal(id: "disjoint-fixture", ambitionId: "fixture", title: "Disjoint edits",
                                body: "Exercise the edit planner.", editableFiles: [path], contextFiles: [], checks: [])
    let sources = [NativeQueue.Source(path: path, content: "left:right", mode: "100644")]
    let disjoint = """
        {"edits":[{"path":"\(path)","old":"left:","new":"right/"},{"path":"\(path)","old":"right","new":"ok"}]}
        """
    let writes = try NativeQueue.plan(disjoint, goal: goal, sources: sources)
    guard writes.count == 1, writes[0].source.path == path, writes[0].content == Data("right/ok".utf8) else {
        throw NativeQueue.Failure("Disjoint edits did not produce the expected source bytes.")
    }
    let overlap = """
        {"edits":[{"path":"\(path)","old":"left:","new":"a"},{"path":"\(path)","old":":right","new":"b"}]}
        """
    do {
        _ = try NativeQueue.plan(overlap, goal: goal, sources: sources)
    } catch let failure as NativeQueue.Failure where failure.message == "Overlapping or duplicate old fragments: \(path)" {
        return
    }
    throw NativeQueue.Failure("Overlapping edits were accepted.")
}
#endif

func runSwiftCli(_ arguments: [String]) {
    switch arguments {
    #if os(macOS)
    case ["--fixture-ruby-profile"]:
        do {
            try fixtureRubyProfile()
            print("PASS SwiftRubyProfile")
        } catch {
            writeError("Ruby profile fixture failed: \(error.localizedDescription)")
            exit(1)
        }
    case ["--fixture-ruby-gate"]:
        do {
            try NativeQueue.fixtureRubyGate()
            print("PASS SwiftRubyGate")
        } catch {
            writeError("Ruby gate fixture failed: \(error.localizedDescription)")
            exit(1)
        }
    case ["--fixture-scoped-guides"]:
        do {
            try fixtureScopedGuides()
            print("PASS SwiftScopedAgentGuides")
        } catch {
            writeError("scoped guides fixture failed: \(error.localizedDescription)")
            exit(1)
        }
    case ["--fixture-gate-classification"]:
        guard NativeQueue.isDeterministicGateRejection(NativeQueue.Failure("gate failed; see gate.json.")),
              !NativeQueue.isDeterministicGateRejection(NativeQueue.Failure("gate failed; see gate.json")),
              !NativeQueue.isDeterministicGateRejection(NativeQueue.Failure("health failed; see health.json.")) else {
            writeError("gate classification fixture failed: unexpected gate rejection classification")
            exit(1)
        }
        print("PASS SwiftGateClassification")
    case ["--fixture-candidate-retry"]:
        do {
            try fixtureCandidateRetry()
            print("PASS SwiftCandidateRetry")
        } catch {
            writeError("candidate retry fixture failed: \(error.localizedDescription)")
            exit(1)
        }
    case ["--fixture-copilot-context"]:
        do {
            try fixtureCopilotContext()
            print("PASS SwiftCopilotContext")
        } catch {
            writeError("Copilot context fixture failed: \(error.localizedDescription)")
            exit(1)
        }
    case ["--fixture-disjoint-edits"]:
        do {
            try fixtureDisjointEdits()
            print("PASS SwiftDisjointEdits")
        } catch {
            writeError("disjoint edits fixture failed: \(error.localizedDescription)")
            exit(1)
        }
    #endif
    case let args where args.count == 4 && args[0] == "run-queue":
        do {
            try NativeQueue.run(repository: URL(fileURLWithPath: args[1]), state: URL(fileURLWithPath: args[2]), manifest: URL(fileURLWithPath: args[3]))
        } catch {
            writeError("queue stopped: \(error.localizedDescription)")
            exit(1)
        }
    case ["--help"], ["help"]:
        print(usage)
    case ["--version"]:
        print("maxxing-swift 0.1.0")
    default:
        writeError(usage)
        exit(2)
    }
}
