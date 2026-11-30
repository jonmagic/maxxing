import Foundation

public func runtimeVersion() -> Swift.String { swiftVersion }

public func runtimeIsHelpAlias(_ argument: Swift.String) -> Swift.Bool {
    swiftHelpArguments.contains(argument)
}

public func runtimeRunQueue(_ repository: Swift.String, _ state: Swift.String, _ manifest: Swift.String) {
    do {
        try NativeQueue.run(repository: Foundation.URL(fileURLWithPath: repository),
                            state: Foundation.URL(fileURLWithPath: state),
                            manifest: Foundation.URL(fileURLWithPath: manifest))
    } catch {
        writeError("queue stopped: \(error.localizedDescription)")
        exit(1)
    }
}

public func runtimeRunStatus(_ repository: Swift.String) {
    do {
        Swift.print("main \(try NativeQueue.status(repository: Foundation.URL(fileURLWithPath: repository)))")
    } catch {
        writeError("Status unavailable: invalid or unavailable bare repository")
        exit(1)
    }
}

public func runtimeRunAction(_ arguments: Swift.Array<Swift.String>) -> Swift.Bool {
    runSwiftAction(arguments)
}
