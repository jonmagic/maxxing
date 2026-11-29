namespace Maxxing;

internal static class SelfCheckInference
{
    private static readonly ModelRoute OpenAi = new("openai", "builder-one", "low");
    private static readonly ModelRoute Copilot = new("copilot", "builder-two", "low");
    private static readonly ModelRoute Reviewer = new("copilot", "reviewer", "low");

    public static async Task RunAsync(string fixtures)
    {
        var root = Directory.CreateDirectory(Path.Combine(fixtures, "inference")).FullName;
        var ledger = Path.Combine(root, "reservations");
        var log = Path.Combine(root, "routing.jsonl");
        var clock = new FixtureClock();
        var provider = new FixtureInference();
        InferenceRouter Router(int calls) => new(provider, OpenAi, Copilot, Reviewer,
            new OpenAiAllowance(ledger, calls, clock), log);

        var initial = Router(1);
        Require((await initial.BuildAsync("contract one")).Route == OpenAi, "OpenAI was not preferred.");
        if (!OperatingSystem.IsWindows())
        {
            var mode = File.GetUnixFileMode(ledger);
            Require((mode & ~(UnixFileMode.UserRead | UnixFileMode.UserWrite)) == 0,
                "The shared reservation ledger permits access by other users.");
        }
        Require((await initial.ReviewAsync("independent evidence", OpenAi)).Route == Reviewer, "Wrong reviewer.");
        Require((await Router(1).BuildAsync("contract two")).Route == Copilot, "Allowance did not persist.");
        Require(provider.Calls.SequenceEqual([OpenAi, Reviewer, Copilot]), "Unexpected inference route.");

        clock.UtcNow = clock.UtcNow.AddHours(24);
        provider.FailOpenAi = true;
        var next = Router(3);
        Require((await next.BuildAsync("contract three")).Route == Copilot, "Provider failure did not overflow.");
        Require((await next.BuildAsync("contract four")).Route == Copilot, "Provider cooldown was ignored.");
        Require(provider.Calls.TakeLast(3).SequenceEqual([OpenAi, Copilot, Copilot]), "Unexpected fallback order.");
        Require(File.ReadLines(ledger).Count() == 2, "Failed OpenAI call did not consume a reservation.");
        Require((await next.ReviewAsync("independent evidence two", Copilot)).Route == Reviewer,
            "Copilot overflow lacked an independent model.");
        Require(File.ReadLines(ledger).Count() == 2, "Review spent the OpenAI allowance.");

        var eventLog = """{"type":"assistant.message","data":{"model":"builder-two","content":"{\"old\":\"first\\nsecond\"}","toolRequests":[]}}""";
        Require(CliInference.ReadCopilotReply(eventLog, Copilot.Model) == """{"old":"first\nsecond"}""",
            "Copilot's JSONL adapter altered a literal newline escape.");

        var toolEvent = """{"type":"tool.execution_start","data":{}}""" + "\n";
        var duplicate = """{"type":"tool.execution_start","type":"session.start","data":{}}""" + "\n";
        var commentary = """{"type":"assistant.message","data":{"model":"builder-two","phase":"commentary","content":"ignore","toolRequests":[]}}""" + "\n";
        var emptyEvent = """{"type":"assistant.message","data":{"model":"builder-two","content":"","toolRequests":[]}}""" + "\n";
        Require(CliInference.ReadCopilotReply(commentary + emptyEvent + emptyEvent + eventLog + "\n" + emptyEvent, Copilot.Model) ==
                """{"old":"first\nsecond"}""", "Copilot preliminary events displaced the final response.");
        var emptyToolRequest = emptyEvent.Replace("[]", "[{}]", StringComparison.Ordinal);
        foreach (var invalid in new[] { toolEvent + eventLog, duplicate + eventLog, emptyToolRequest + eventLog, eventLog + "\n" + eventLog })
        {
            try
            {
                CliInference.ReadCopilotReply(invalid, Copilot.Model);
                throw new InvalidOperationException("Copilot's JSONL adapter accepted an invalid event.");
            }
            catch (ProviderUnavailableException)
            {
                // A valid final message does not make an earlier invalid event acceptable.
            }
        }
        Console.WriteLine("PASS InferenceRouting");
    }

    private static void Require(bool condition, string message)
    {
        if (!condition)
        {
            throw new InvalidOperationException(message);
        }
    }

    private sealed class FixtureClock : TimeProvider
    {
        public DateTimeOffset UtcNow { get; set; } = new(2030, 1, 1, 0, 0, 0, TimeSpan.Zero);

        public override DateTimeOffset GetUtcNow() => UtcNow;
    }

    private sealed class FixtureInference : IInference
    {
        public bool FailOpenAi { get; set; }
        public List<ModelRoute> Calls { get; } = [];

        public Task<string> CompleteAsync(ModelRoute route, string prompt)
        {
            Calls.Add(route);
            return route == OpenAi && FailOpenAi
                ? Task.FromException<string>(new ProviderUnavailableException("fixture outage"))
                : Task.FromResult("fixture answer");
        }
    }
}
