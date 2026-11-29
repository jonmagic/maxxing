import Foundation

enum Dispatch {
    static let usage = "Usage: maxxing-swift {selfcheck|--help|--version|run-queue <bare-repo> <state-directory> <queue.json>}"
    private static let reserved: Set<String> = ["selfcheck", "--selfcheck-fixtures", "--selfcheck-in-process", "--help", "--version", "run-queue"]

    static func run(version: () -> String, isAlias: (String) -> Bool, selfcheck: (Bool, Bool) -> Void,
                           queue: (String, String, String) -> Void, action: ([String]) -> Bool) {
        let arguments = Array(CommandLine.arguments.dropFirst())
        switch arguments {
        case ["selfcheck"]:
            selfcheck(true, true)
        case ["--selfcheck-fixtures"]:
            selfcheck(true, false)
        case ["--selfcheck-in-process"]:
            selfcheck(false, false)
        case let args where args.count == 4 && args[0] == "run-queue":
            queue(args[1], args[2], args[3])
        case ["--help"]:
            print(usage)
        case ["--version"]:
            print(version())
        case let args where args.first.map(reserved.contains) == true:
            failUsage()
        case let args where args.count == 1 && isAlias(args[0]):
            print(usage)
        default:
            if !action(arguments) { failUsage() }
        }
    }

    private static func failUsage() -> Never {
        FileHandle.standardError.write(Data((usage + "\n").utf8))
        exit(2)
    }
}
