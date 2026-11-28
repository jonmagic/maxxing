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
                          (subpath "/private/etc") (subpath (param "WORK")) (subpath (param "SDK"))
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
            await new Git(candidate).RunAsync("checkout-index", "--all", $"--prefix={tree}/");
            List<(string Executable, string[] Args, string? ExpectedOutput, bool Compiles)> commands =
            [
                (dotnet, ["build", Project, "--disable-build-servers", "--nologo"], null, true),
                (dotnet, ["run", "--no-build", "--project", Project, "--", "selfcheck"], null, false),
                .. checks.Select(check => (dotnet, check.Args, (string?)check.ExpectedOutput, false))
            ];
            var swiftDirectory = Path.Combine(tree, SwiftProject);
            var swiftPrefix = SwiftProject + "/";
            var indexedSwiftSources = (await new Git(candidate).RunAsync(
                    "--literal-pathspecs", "ls-files", "--cached", "-z", "--", SwiftProject))
                .Split('\0', StringSplitOptions.RemoveEmptyEntries)
                .Where(path => path.StartsWith(swiftPrefix, StringComparison.Ordinal))
                .Select(path => path[swiftPrefix.Length..])
                .Where(name => !name.Contains('/') && name.EndsWith(".swift", StringComparison.Ordinal))
                .Order(StringComparer.Ordinal).ToArray();
            if (Directory.Exists(swiftDirectory))
            {
                var sources = Directory.EnumerateFiles(swiftDirectory, "*.swift")
                    .Where(path => Path.GetExtension(path) == ".swift")
                    .OrderBy(path => path, StringComparer.Ordinal).ToArray();
                if (!indexedSwiftSources.SequenceEqual(sources.Select(Path.GetFileName), StringComparer.Ordinal) ||
                    sources.Any(path => (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0))
                {
                    throw new InvalidOperationException("The Swift gate snapshot differs from the indexed Swift sources.");
                }

                if (sources.Length > 0)
                {
                    var binary = Path.Combine(root, "maxxing-swift");
                    commands.Add(("/Library/Developer/CommandLineTools/usr/bin/swiftc",
                        ["-sdk", "/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk",
                            "-module-cache-path", Path.Combine(root, "swift-module-cache"),
                            "-o", binary, .. sources], null, true));
                    commands.Add((binary, ["selfcheck"], null, false));
                    const string swiftFixture = "implementations/swift/verify-queue.sh";
                    if (sources.Any(path => Path.GetFileName(path) == "NativeQueue.swift") &&
                        File.Exists(Path.Combine(tree, swiftFixture)))
                    {
                        commands.Add(("/bin/sh", [swiftFixture, binary], null, false));
                    }
                }
            }
            else if (indexedSwiftSources.Length > 0)
            {
                throw new InvalidOperationException("The Swift source directory is missing from the gate snapshot.");
            }
            var results = new List<CommandResult>();
            foreach (var (executable, args, expectedOutput, compiles) in commands)
            {
                var commandTemp = Directory.CreateDirectory(Path.Combine(temp, Guid.NewGuid().ToString("N"))).FullName;
                var home = Directory.CreateDirectory(Path.Combine(commandTemp, "home")).FullName;
                var writable = compiles ? root : commandTemp;
                var result = await Command.RunAsync(tree, "/usr/bin/sandbox-exec",
                    ["-D", $"WORK={root}", "-D", $"WRITE={writable}", "-D", $"SDK={Path.GetDirectoryName(dotnet)}",
                        "-p", Sandbox, executable, .. args],
                    executable == "/bin/sh" ? TimeSpan.FromMinutes(4) : TimeSpan.FromSeconds(90), configure: start =>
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
