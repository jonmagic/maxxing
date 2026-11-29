import Foundation

private let usage = "Usage: maxxing-swift {selfcheck|--help|--version|run-queue <bare-repo> <state-directory> <queue.json>}"

#if os(macOS)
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
