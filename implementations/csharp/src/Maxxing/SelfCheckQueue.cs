using System.Text.Json;

namespace Maxxing;

internal static class SelfCheckQueue
{
    private const string Source = "implementations/csharp/src/Maxxing/Greet.cs";
    private const string Draft = "bye\n";
    private const string Verified = "hello\n";
    private const string Approved = """{"accept":true,"reason":"The greeting matches the fixture check."}""";
    private const string Incomplete = """{"accept":true}""";
    private static readonly ModelRoute Builder = new("copilot", "fixture-builder", "low");
    private static readonly ModelRoute Reviewer = new("copilot", "fixture-reviewer", "low");

    private enum Case
    {
        Land,
        IncompleteReview,
        InterruptedAfterAdvance,
        WipedState,
    }

    public static async Task RunAsync(string fixtures)
    {
        foreach (var scenario in Enum.GetValues<Case>())
        {
            await RunAsync(Directory.CreateDirectory(Path.Combine(fixtures, "queue-" + scenario)).FullName, scenario);
            Console.WriteLine($"PASS Queue{scenario}");
        }
    }

    private static async Task RunAsync(string root, Case scenario)
    {
        var repository = Directory.CreateDirectory(Path.Combine(root, "target.git")).FullName;
        var seed = Directory.CreateDirectory(Path.Combine(root, "seed")).FullName;
        var state = Path.Combine(root, "state");
        var manifest = Path.Combine(root, "queue.json");
        var expected = Path.Combine(root, "expected");
        var seedSource = Path.Combine(seed, Source);
        Directory.CreateDirectory(Path.GetDirectoryName(seedSource)!);
        await File.WriteAllTextAsync(seedSource, Draft);
        await File.WriteAllTextAsync(expected, Verified);
        Require((await Command.RunAsync(seed, "cmp", expected, Source)).ExitCode == 1,
            "the check must fail on the untouched seed");

        var git = new Git(repository);
        await git.RunAsync("init", "--bare", "--initial-branch=main", "--template=");
        await git.RunAsync("config", "user.name", "Maxxing Queue Fixture");
        await git.RunAsync("config", "user.email", "queue-fixture@example.invalid");
        var checkout = new Git(seed);
        await checkout.RunAsync("init", "--initial-branch=main", "--template=");
        await checkout.RunAsync("config", "user.name", "Maxxing Queue Fixture");
        await checkout.RunAsync("config", "user.email", "queue-fixture@example.invalid");
        await checkout.RunAsync("add", "--", Source);
        await checkout.RunAsync("commit", "-m", "Seed the queue fixture");
        await git.RunAsync("fetch", "--no-tags", "--no-write-fetch-head", seed, "refs/heads/main:refs/heads/main");
        var before = await git.TipAsync(GoalQueue.Target);

        var item = new WorkItem("fixture-greet", "queue-selfcheck", "Verify the greeting", "Set the greeting to hello.",
            [Source], [], [new(["greet"], "")]);
        var settings = new QueueSettings(0, new("openai", "fixture-unused", "low"), Builder, Reviewer, [item]);
        await File.WriteAllTextAsync(manifest, JsonSerializer.Serialize(settings, GoalQueue.Json));
        var inference = new FixtureInference(scenario == Case.IncompleteReview ? Incomplete : Approved);
        var interrupted = false;
        var checks = 0;

        async Task<CommandResult> CheckAsync(string workspace, ContractCheck[] contractChecks)
        {
            Require(contractChecks is [{ Args: ["greet"], ExpectedOutput: "" }],
                "the queue did not forward the fixture check");
            var candidate = new Git(workspace);
            var checkedRef = checks++ == 0 ? $":{Source}" : $"HEAD:{Source}";
            Require(await candidate.RunAsync("show", checkedRef) == Verified, "the checked Git bytes differ");
            return await Command.RunAsync(workspace, "cmp", expected, Source);
        }

        try
        {
            var exit = await GoalQueue.RunAsync(repository, state, manifest, inference, CheckAsync,
                scenario == Case.InterruptedAfterAdvance ? () => throw new Interrupted() : null);
            Require(scenario != Case.InterruptedAfterAdvance && exit == (scenario == Case.IncompleteReview ? 1 : 0),
                "unexpected exit from the queue");
        }
        catch (Interrupted)
        {
            interrupted = true;
        }

        Require(interrupted == (scenario == Case.InterruptedAfterAdvance), "the post-advance interruption did not run");
        Require(inference.Builds == 1 && inference.Reviews == 1, "expected one builder and one independent review");
        Require(await File.ReadAllTextAsync(seedSource) == Draft, "the seed checkout was changed");
        var evidence = Path.Combine(state, "evidence");
        var attempt = Directory.GetDirectories(evidence).Single();
        var after = await git.TipAsync(GoalQueue.Target);
        var rawReview = await File.ReadAllTextAsync(Path.Combine(attempt, "review.json"));
        if (scenario == Case.IncompleteReview)
        {
            Require(before == after && checks == 1 && rawReview == Incomplete &&
                !File.Exists(Path.Combine(attempt, "health.json")), "incomplete review reached health or changed the target");
            return;
        }

        Require(await git.TipAsync($"{after}^") == before &&
            await git.RunAsync("show", $"{after}:{Source}") == Verified &&
            rawReview == Approved && checks == 2 &&
            File.Exists(Path.Combine(attempt, "health.json")), "the verified change did not land exactly once");
        Require(File.Exists(Path.Combine(attempt, "advance.json")) == !interrupted,
            "the interruption must occur before the advance receipt");
        if (scenario == Case.WipedState)
        {
            Directory.Delete(state, recursive: true);
        }

        var replay = new FixtureInference(null);
        var replayExit = await GoalQueue.RunAsync(repository, state, manifest, replay,
            (_, _) => throw new InvalidOperationException("Replay ran a check."));
        Require(replayExit == 0 && await git.TipAsync(GoalQueue.Target) == after, "replay did not preserve the landed ref");
        Require(Directory.GetDirectories(evidence).Length == (scenario == Case.WipedState ? 0 : 1),
            "replay created an attempt");
    }

    private sealed class FixtureInference(string? verdict) : IInference
    {
        public int Builds { get; private set; }
        public int Reviews { get; private set; }

        public Task<string> CompleteAsync(ModelRoute route, string prompt)
        {
            var reply = verdict ?? throw new InvalidOperationException("Replay called inference.");
            if (route == Builder)
            {
                Builds++;
                Require(prompt.Contains(Source, StringComparison.Ordinal) && prompt.Contains("bye", StringComparison.Ordinal),
                    "the builder did not receive the pinned source");
                return Task.FromResult(JsonSerializer.Serialize(new
                {
                    edits = new[] { new { path = Source, old = Draft, @new = Verified } },
                }));
            }

            Require(route == Reviewer && Builds == 1 && prompt.Contains("+hello", StringComparison.Ordinal),
                "the independent reviewer did not receive the checked diff");
            Reviews++;
            return Task.FromResult(reply);
        }
    }

    private sealed class Interrupted : Exception;

    private static void Require(bool condition, string message)
    {
        if (!condition)
        {
            throw new InvalidOperationException(message);
        }
    }
}
