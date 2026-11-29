namespace Maxxing;

internal sealed class Verification
{
    private const string Project = "implementations/csharp/src/Maxxing";
    private const string SwiftProject = "implementations/swift/src/Maxxing";
    private readonly string dotnet;

    private const string Sandbox = """
        (version 1)
        (deny default)
        (allow process-exec process-fork sysctl-read)
        (allow process-info* signal (target same-sandbox))
        (allow mach-lookup (global-name "com.apple.system.logger"))
        (allow file-read-metadata)
        (allow file-read* (literal "/") (subpath "/usr/bin") (subpath "/usr/lib") (subpath "/usr/libexec")
                          (subpath "/usr/share") (subpath "/bin") (subpath "/System")
                          (subpath "/Library/Developer/CommandLineTools") (subpath "/Library/Apple")
                          (literal "/Applications/Xcode.app/Contents/Developer") (subpath "/Applications/Xcode.app/Contents/Developer/usr")
                          (subpath "/private/etc") (subpath (param "READ")) (subpath (param "SDK"))
                          (subpath (param "WRITE")) (literal (param "SWIFT_BINARY"))
                          (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom"))
        (allow file-write* (subpath (param "WRITE")) (literal "/dev/null"))
        """;

    public Verification()
    {
        if (!OperatingSystem.IsMacOS() || !File.Exists("/usr/bin/sandbox-exec"))
        {
            throw new InvalidOperationException("Live verification requires the macOS sandbox-exec adapter.");
        }

        dotnet = FindDotnet();
    }

    public async Task<CommandResult> RunAsync(string candidate, ContractCheck[] checks)
    {
        // Materialize exactly the index into a disposable tree with no .git link.
        // Build/test processes cannot change the index, evidence, or landing refs.
        var scratch = Directory.CreateTempSubdirectory("maxxing-gate-");
        try
        {
            var root = FollowDirectoryLinks(scratch.FullName);
            var tree = Directory.CreateDirectory(Path.Combine(root, "tree")).FullName;
            var temp = Directory.CreateDirectory(Path.Combine(root, "tmp")).FullName;
            var swiftBinary = Path.Combine(root, "maxxing-swift");
            var git = new Git(candidate);
            var indexedSwiftSources = IndexedSwiftSources(await git.RunAsync("ls-files", "--cached", "-z"));
            await git.RunAsync("checkout-index", "--all", $"--prefix={tree}/");
            List<(string Executable, string[] Args, string? ExpectedOutput, bool Compiles)> commands =
            [
                (dotnet, ["build", Project, "--disable-build-servers", "--nologo"], null, true),
                (dotnet, ["run", "--no-build", "--project", Project, "--", "selfcheck"], null, false),
                .. checks.Select(check => (dotnet, check.Args, (string?)check.ExpectedOutput, false))
            ];
            if (indexedSwiftSources.Length != 0)
            {
                var sources = indexedSwiftSources.Select(path => ResolveIndexedSource(tree, path)).ToArray();
                await VerifySwiftBlobsAsync(git, indexedSwiftSources, sources);
                var cliArguments = Array.Empty<string>();
                var splitSwiftCli = indexedSwiftSources.Contains(SwiftProject + "/SwiftBridge.swift", StringComparer.Ordinal);
                if (splitSwiftCli)
                {
                    var entrypoints = new[] { "main.swift", "SwiftCLI.swift", "SwiftDispatch.swift" }
                        .Select(name => Path.Combine(tree, SwiftProject, name)).ToArray();
                    if (entrypoints.Except(sources, StringComparer.Ordinal).Any())
                    {
                        throw new InvalidOperationException("The Swift gate is missing a trusted CLI source.");
                    }
                    var module = Directory.CreateDirectory(Path.Combine(root, "swift-runtime")).FullName;
                    var runtimeObject = Path.Combine(module, "MaxxingRuntime.o");
                    commands.Add(("/Library/Developer/CommandLineTools/usr/bin/swiftc",
                        ["-sdk", "/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk",
                            "-module-cache-path", Path.Combine(module, "modules"), "-emit-module", "-emit-object",
                            "-parse-as-library", "-whole-module-optimization", "-module-name", "MaxxingRuntime",
                            "-emit-module-path", Path.Combine(module, "MaxxingRuntime.swiftmodule"), "-o", runtimeObject,
                            .. sources.Except(entrypoints, StringComparer.Ordinal)], null, true));
                    cliArguments = ["-module-name", "MaxxingDispatch", "-I", module, runtimeObject];
                    sources = entrypoints;
                }
                commands.Add(("/Library/Developer/CommandLineTools/usr/bin/swiftc",
                    ["-sdk", "/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk",
                        "-module-cache-path", Path.Combine(root, "swift-module-cache"),
                        "-o", swiftBinary, .. cliArguments, .. sources], null, true));
                commands.Add((swiftBinary, [splitSwiftCli ? "--selfcheck-fixtures" : "selfcheck"], null, false));
            }
            var results = new List<CommandResult>();
            foreach (var (executable, args, expectedOutput, compiles) in commands)
            {
                var commandTemp = Directory.CreateDirectory(Path.Combine(temp, Guid.NewGuid().ToString("N"))).FullName;
                var home = Directory.CreateDirectory(Path.Combine(commandTemp, "home")).FullName;
                var readable = compiles ? root : tree;
                var writable = compiles ? root : commandTemp;
                var result = await Command.RunAsync(tree, "/usr/bin/sandbox-exec",
                    ["-D", $"READ={readable}", "-D", $"WRITE={writable}", "-D", $"SWIFT_BINARY={swiftBinary}",
                        "-D", $"SDK={Path.GetDirectoryName(dotnet)}",
                        "-p", Sandbox, executable, .. args],
                    TimeSpan.FromSeconds(90), configure: start =>
                    {
                        start.Environment.Clear();
                        start.Environment["PATH"] = "/Library/Developer/CommandLineTools/usr/bin:/Applications/Xcode.app/Contents/Developer/usr/bin:/usr/bin:/bin";
                        start.Environment["HOME"] = home;
                        start.Environment["TMPDIR"] = commandTemp;
                        start.Environment["DOTNET_ROOT"] = Path.GetDirectoryName(dotnet);
                        start.Environment["DOTNET_CLI_HOME"] = home;
                        start.Environment["DOTNET_CLI_TELEMETRY_OPTOUT"] = "1";
                        start.Environment["DOTNET_NOLOGO"] = "1";
                        start.Environment["DOTNET_CLI_USE_MSBUILD_SERVER"] = "0";
                    });
                if (result.ExitCode == 0 && expectedOutput is not null &&
                    result.Output.TrimEnd('\r', '\n') != expectedOutput)
                {
                    result = result with
                    {
                        ExitCode = 1,
                        Error = result.Error + "\nContract check stdout did not match the expected output.",
                    };
                }
                results.Add(result);
                if (result.ExitCode != 0)
                {
                    break;
                }
            }

            return new CommandResult(results[^1].ExitCode,
                string.Join("\n", results.Select(result => result.Output)),
                string.Join("\n", results.Select(result => result.Error)));
        }
        finally
        {
            scratch.Delete(recursive: true);
        }
    }

    internal static string[] IndexedSwiftSources(string index)
    {
        var root = SwiftProject.Split('/');
        var sources = new List<string>();
        var spellings = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var path in index.Split('\0', StringSplitOptions.RemoveEmptyEntries))
        {
            var parts = path.Split('/');
            var depth = 0;
            foreach (var (actual, expected) in parts.Zip(root))
            {
                if (!actual.Normalize(System.Text.NormalizationForm.FormKC)
                        .Equals(expected, StringComparison.OrdinalIgnoreCase))
                {
                    break;
                }

                if (!actual.Equals(expected, StringComparison.Ordinal))
                {
                    throw new InvalidOperationException($"Aliased Swift source directory in the index: {path}.");
                }
                depth++;
            }

            if (depth == parts.Length && depth <= root.Length)
            {
                throw new InvalidOperationException($"Swift source directory has a file in place of an ancestor: {path}.");
            }

            if (depth != root.Length)
            {
                continue;
            }

            for (var count = root.Length + 1; count <= parts.Length; count++)
            {
                var prefix = string.Join('/', parts.Take(count));
                var normalized = prefix.Normalize(System.Text.NormalizationForm.FormKC);
                if (!spellings.TryAdd(normalized, prefix) && spellings[normalized] != prefix)
                {
                    throw new InvalidOperationException($"Aliased path in the Swift source index: {path}.");
                }
            }

            if (parts.Length > root.Length && path.EndsWith(".swift", StringComparison.Ordinal))
            {
                sources.Add(path);
            }
        }
        return sources.Order(StringComparer.Ordinal).ToArray();
    }

    private static async Task VerifySwiftBlobsAsync(Git git, string[] paths, string[] snapshot)
    {
        var expected = (await git.RunAsync("ls-files", "--stage", "-z"))
            .Split('\0', StringSplitOptions.RemoveEmptyEntries)
            .Select(record => record.Split('\t', 2))
            .ToLookup(record => record[1], record => record[0], StringComparer.Ordinal);
        for (var index = 0; index < paths.Length; index++)
        {
            var entries = expected[paths[index]].ToArray();
            if (entries is not [var entry] || entry.Split(' ') is not ["100644" or "100755", var blob, "0"])
            {
                throw new InvalidOperationException($"Invalid indexed Swift source: {paths[index]}.");
            }

            var hash = (await git.RunAsync("hash-object", "--no-filters", "--", snapshot[index])).Trim();
            if (hash != blob)
            {
                throw new InvalidOperationException($"Swift snapshot bytes differ from the index: {paths[index]}.");
            }
        }
    }

    private static string ResolveIndexedSource(string snapshot, string path)
    {
        var parts = path.Split('/');
        var resolved = snapshot;
        for (var index = 0; index < parts.Length; index++)
        {
            var part = parts[index];
            if (!Directory.EnumerateFileSystemEntries(resolved)
                    .Any(entry => Path.GetFileName(entry).Equals(part, StringComparison.Ordinal)))
            {
                throw new InvalidOperationException($"Indexed Swift source is missing from the snapshot: {path}.");
            }

            resolved = Path.Combine(resolved, part);
            var attributes = File.GetAttributes(resolved);
            if ((attributes & FileAttributes.ReparsePoint) != 0 ||
                ((attributes & FileAttributes.Directory) != 0) != (index < parts.Length - 1))
            {
                throw new InvalidOperationException($"Invalid indexed Swift source path: {path}.");
            }
        }
        return resolved;
    }

    private static string FindDotnet()
    {
        foreach (var dir in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator))
        {
            var file = new FileInfo(Path.Combine(dir, "dotnet"));
            if (file.Exists)
            {
                var resolved = file.ResolveLinkTarget(returnFinalTarget: true)?.FullName ?? file.FullName;
                return Path.Combine(FollowDirectoryLinks(Path.GetDirectoryName(resolved)!), Path.GetFileName(resolved));
            }
        }

        throw new InvalidOperationException("The .NET SDK is missing from PATH.");
    }

    private static string FollowDirectoryLinks(string path)
    {
        var directory = new DirectoryInfo(path);
        var linked = directory.ResolveLinkTarget(returnFinalTarget: true);
        if (linked is not null)
        {
            return linked.FullName;
        }

        return directory.Parent is null ? directory.FullName :
            Path.Combine(FollowDirectoryLinks(directory.Parent.FullName), directory.Name);
    }
}
