import Foundation

private let usage = "Usage: maxxing-swift {selfcheck|--help|--version|run-queue <bare-repo> <state-directory> <queue.json>}"

#if os(macOS)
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
