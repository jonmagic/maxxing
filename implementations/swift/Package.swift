// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "MaxxingSwift",
    platforms: [.macOS("15.0")],
    products: [
        .executable(name: "maxxing-swift", targets: ["MaxxingDispatch"])
    ],
    targets: [
        .target(
            name: "MaxxingRuntime",
            path: "src/Maxxing",
            exclude: ["main.swift", "SwiftCLI.swift", "SwiftDispatch.swift"]
        ),
        .executableTarget(
            name: "MaxxingDispatch",
            dependencies: ["MaxxingRuntime"],
            path: "src/Maxxing",
            exclude: [
                "NativeCommand.swift",
                "NativeFixtures.swift",
                "NativeGate.swift",
                "NativeGitFixture.swift",
                "NativeInference.swift",
                "NativeQueue.swift",
                "SwiftActions.swift",
                "SwiftBridge.swift"
            ],
            sources: ["main.swift", "SwiftCLI.swift", "SwiftDispatch.swift"]
        )
    ]
)
