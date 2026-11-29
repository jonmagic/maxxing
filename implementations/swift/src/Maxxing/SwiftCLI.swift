import Foundation

private let usage = "Usage: maxxing-swift {selfcheck|--help|--version|run-queue <bare-repo> <state-directory> <queue.json>}"

func runSwiftCli(_ arguments: [String]) {
    switch arguments {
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
