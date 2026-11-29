namespace Maxxing;

internal static class SelfCheck
{
    private const string Target = "refs/heads/main";
    private const string Original = "draft\n";
    private const string Expected = "verified\n";
    private static readonly Goal Contract =
        new("update-message", "first-landing", "Update the message", "Set message.txt to verified.");

    private enum Scenario
    {
        RebaseAndRecover,
        FailedGate,
        RejectReview,
        MissingReason,
        BlankReason,
        DuplicateDecision,
        ExtraReviewField,
        WrongReviewType,
        TrailingReviewText,
        LegacyReview,
        FailedHealth,
        StaleTip,
    }

    public static async Task<int> RunAsync()
    {
        var fixtures = Directory.CreateTempSubdirectory("maxxing-selfcheck-");
        try
        {
            await VerifyAsync(fixtures.FullName, Scenario.RebaseAndRecover, "landed");
            await VerifyAsync(fixtures.FullName, Scenario.FailedGate, "gate-failed");
            await VerifyAsync(fixtures.FullName, Scenario.RejectReview, "review-rejected");
            await VerifyAsync(fixtures.FullName, Scenario.MissingReason, "review-rejected");
            await VerifyAsync(fixtures.FullName, Scenario.BlankReason, "review-rejected");
            await VerifyAsync(fixtures.FullName, Scenario.DuplicateDecision, "review-rejected");
            await VerifyAsync(fixtures.FullName, Scenario.ExtraReviewField, "review-rejected");
            await VerifyAsync(fixtures.FullName, Scenario.WrongReviewType, "review-rejected");
            await VerifyAsync(fixtures.FullName, Scenario.TrailingReviewText, "review-rejected");
            await VerifyAsync(fixtures.FullName, Scenario.LegacyReview, "review-rejected");
            await VerifyAsync(fixtures.FullName, Scenario.FailedHealth, "health-failed");
            await VerifyAsync(fixtures.FullName, Scenario.StaleTip, "advance-failed");
            await SelfCheckQueue.RunAsync(fixtures.FullName);
            await SelfCheckInference.RunAsync(fixtures.FullName);
            VerifySourceScopes();
            VerifySwiftSourceIndex();
            await VerifyScopedGuidesAsync(fixtures.FullName);
            fixtures.Delete(recursive: true);
            Console.WriteLine("selfcheck passed");
            return 0;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine($"selfcheck failed: {error.Message}");
            Console.Error.WriteLine($"Fixture and evidence retained at {fixtures.FullName}");
            return 1;
        }
    }

    private static async Task VerifyAsync(string fixtures, Scenario scenario, string outcome)
    {
        var root = Directory.CreateDirectory(Path.Combine(fixtures, scenario.ToString())).FullName;
        var seed = Directory.CreateDirectory(Path.Combine(root, "seed")).FullName;
        var workspace = Path.Combine(root, "candidate");
        var evidence = Path.Combine(root, "evidence");
        var expected = Path.Combine(root, "expected.txt");
        await File.WriteAllTextAsync(expected, Expected);
        await File.WriteAllTextAsync(Path.Combine(seed, "message.txt"), Original);

        var git = new Git(seed);
        await git.RunAsync("init", "--initial-branch=fixture", "--template=");
        await git.RunAsync("config", "user.name", "Maxxing Selfcheck");
        await git.RunAsync("config", "user.email", "selfcheck@example.invalid");
        await git.RunAsync("add", "message.txt");
        await git.RunAsync("commit", "-m", "Seed the fixture");
        await git.RunAsync("branch", "main");
        var initialTip = await git.TipAsync(Target);
        var expectedTip = initialTip;
        var reviewCalls = 0;
        var healthCalls = 0;

        async Task AdvanceElsewhereAsync()
        {
            await File.WriteAllTextAsync(Path.Combine(seed, "upstream.txt"), "upstream\n");
            await git.RunAsync("add", "upstream.txt");
            await git.RunAsync("commit", "-m", "Advance the target independently");
            expectedTip = await git.TipAsync("HEAD");
            var advance = await git.AdvanceAsync(Target, expectedTip, initialTip);
            Require(advance.ExitCode == 0, $"Could not advance the fixture target. {advance.Error}");
        }

        async Task BuildAsync(string path)
        {
            await File.WriteAllTextAsync(Path.Combine(path, "message.txt"),
                scenario == Scenario.FailedGate ? "wrong\n" : Expected);
            if (scenario == Scenario.RebaseAndRecover)
            {
                await AdvanceElsewhereAsync();
            }
        }

        Task<CommandResult> GateAsync(string path) =>
            Command.RunAsync(path, "cmp", expected, "message.txt");

        Task<string> ReviewAsync(ReviewInput input)
        {
            reviewCalls++;
            Require(input.Goal.ContractHash == Contract.ContractHash, "The reviewer received the wrong contract.");
            Require(input.Gate.ExitCode == 0 && input.Diff.Contains("+verified\n", StringComparison.Ordinal),
                "The reviewer received an unverified candidate.");
            return Task.FromResult(scenario switch
            {
                Scenario.RejectReview => """{"accept":false,"reason":"Fixture rejection"}""",
                Scenario.MissingReason => """{"accept":true}""",
                Scenario.BlankReason => """{"accept":true,"reason":"\t\u00a0"}""",
                Scenario.DuplicateDecision => """{"accept":true,"\u0061ccept":true,"reason":"Fixture acceptance"}""",
                Scenario.ExtraReviewField => """{"accept":true,"reason":"Fixture acceptance","extra":null}""",
                Scenario.WrongReviewType => """{"accept":"true","reason":"Fixture acceptance"}""",
                Scenario.TrailingReviewText => """{"accept":true,"reason":"Fixture acceptance"} trailing""",
                Scenario.LegacyReview => """{"approved":true}""",
                Scenario.RebaseAndRecover => """{"reason":"Fixture acceptance","accept":true}""",
                _ => """{"accept":true,"reason":"Fixture acceptance"}""",
            });
        }

        async Task<CommandResult> HealthAsync(string path)
        {
            healthCalls++;
            if (scenario == Scenario.RebaseAndRecover)
            {
                Require(File.Exists(Path.Combine(path, "upstream.txt")), "Health check ran before rebase.");
            }
            if (scenario == Scenario.StaleTip)
            {
                await AdvanceElsewhereAsync();
            }

            return scenario == Scenario.FailedHealth
                ? await Command.RunAsync(path, "cmp", expected, "missing.txt")
                : await GateAsync(path);
        }

        var actual = await Landing.RunAsync(
            git, Target, workspace, evidence, Contract, BuildAsync, GateAsync, ReviewAsync, HealthAsync);
        Require(actual == outcome, $"{scenario}: expected {outcome}, got {actual}.");
        Require(!Directory.Exists(workspace), $"{scenario}: candidate worktree survived.");
        Require(await File.ReadAllTextAsync(Path.Combine(seed, "message.txt")) == Original,
            $"{scenario}: the seed checkout was changed by the builder.");
        Require(reviewCalls == (scenario == Scenario.FailedGate ? 0 : 1), $"{scenario}: unexpected review count.");
        Require(healthCalls == (scenario is Scenario.RebaseAndRecover or Scenario.FailedHealth or Scenario.StaleTip ? 1 : 0),
            $"{scenario}: unexpected health check count.");

        if (scenario == Scenario.RebaseAndRecover)
        {
            Require(await git.RunAsync("show", $"{Target}:message.txt") == Expected, "The verified change is missing.");
            Require(await git.TipAsync($"{Target}^") == expectedTip, "Landing did not preserve the upstream commit.");
            var attempt = Path.GetFileName(Directory.GetDirectories(evidence).Single());
            Directory.Delete(evidence, recursive: true);
            var provenance = await Landing.FindAsync(git, Target, Contract);
            var landedTip = await git.TipAsync(Target);
            Require(provenance == new Provenance(landedTip, Contract.Id, Contract.ContractHash, attempt, Contract.AmbitionId),
                "Landing provenance could not be reconstructed after deleting attempt evidence.");
            var replay = await Landing.RunAsync(
                git, Target, workspace, evidence, Contract,
                _ => throw new InvalidOperationException("A landed contract ran again."),
                GateAsync, ReviewAsync, HealthAsync);
            Require(replay == "already-landed" && await git.TipAsync(Target) == landedTip,
                "Replaying a landed contract changed the target.");
        }
        else
        {
            Require(await git.TipAsync(Target) == expectedTip, $"{scenario}: the target advanced unexpectedly.");
        }

        Console.WriteLine($"PASS {scenario}");
    }

    private static void VerifySourceScopes()
    {
        var item = new WorkItem("source-scope", "selfcheck", "Check source scopes", "Fixture contract",
            ["implementations/csharp/src/Maxxing/Program.cs", "implementations/swift/src/Maxxing/main.swift"],
            ["implementations/swift/src/Maxxing/SelfCheck.swift"], []);
        SourceEdits.ValidatePaths(item);

        foreach (var path in new[]
        {
            "implementations/swift/src/Maxxing/../main.swift",
            "implementations/swift/src/Maxxing/main.cs",
            "implementations/swift/src/Maxxing/SelfCheck.swift",
            "implementations/swift/src/Maxxing/main.swift\n",
        })
        {
            try
            {
                SourceEdits.ValidatePaths(item with { EditableFiles = [path], ContextFiles = [] });
            }
            catch (InvalidOperationException)
            {
                continue;
            }
            throw new InvalidOperationException($"Source scope accepted a disallowed path {path}.");
        }
        Console.WriteLine("PASS SourceScopes");
    }

    private static void VerifySwiftSourceIndex()
    {
        const string path = "implementations/swift/src/Maxxing";
        var index = $"{path}/main.swift\0{path}/Nested/Helper.swift\0{path}/AGENTS.md\0";
        Require(Verification.IndexedSwiftSources(index).SequenceEqual([$"{path}/Nested/Helper.swift", $"{path}/main.swift"]),
            "The Swift source index omitted a nested source or included a guide.");
        foreach (var alias in new[]
        {
            "implementations/swift/src/maxxing/Alias.swift",
            "implementations/SWIFT",
            "implementations/SWIFT/docs/note.txt",
            $"{path}/main.SWIFT",
        })
        {
            try
            {
                Verification.IndexedSwiftSources(index + alias + "\0");
            }
            catch (InvalidOperationException error) when (error.Message.StartsWith("Aliased ", StringComparison.Ordinal))
            {
                continue;
            }
            throw new InvalidOperationException($"The Swift source index accepted an aliased path: {alias}.");
        }
        Console.WriteLine("PASS IndexedSwiftSources");
    }

    private static async Task VerifyScopedGuidesAsync(string fixtures)
    {
        const string project = "implementations/csharp/src/Maxxing";
        var root = Directory.CreateDirectory(Path.Combine(fixtures, "guides")).FullName;
        Directory.CreateDirectory(Path.Combine(root, project));
        Directory.CreateDirectory(Path.Combine(root, "implementations/swift"));
        var expected = new[] { "AGENTS.md", "implementations/csharp/AGENTS.md", $"{project}/AGENTS.md" };
        foreach (var guide in expected.Append("implementations/swift/AGENTS.md"))
        {
            await File.WriteAllTextAsync(Path.Combine(root, guide), guide);
        }
        var git = new Git(root);
        await git.RunAsync("init", "--template=");
        await git.RunAsync("add", "--all");
        await File.WriteAllTextAsync(Path.Combine(root, "implementations/csharp/src/AGENTS.md"), "untracked");

        var item = new WorkItem("guidance", "selfcheck", "Check guidance scope", "Fixture contract",
            [$"{project}/Program.cs"], [], []);
        var prompt = await SourceEdits.BuildPromptAsync(root, item, new Goal(item.Id, item.AmbitionId, item.Title, item.Body));
        using var document = System.Text.Json.JsonDocument.Parse(prompt[(prompt.LastIndexOf('\n') + 1)..]);
        var actual = document.RootElement.GetProperty("guides").EnumerateObject().Select(guide => guide.Name);
        Require(actual.SequenceEqual(expected), "Builder guidance omitted a tracked ancestor or included an unrelated guide.");
        Console.WriteLine("PASS ScopedAgentGuides");
    }

    private static void Require(bool condition, string message)
    {
        if (!condition)
        {
            throw new InvalidOperationException(message);
        }
    }
}
