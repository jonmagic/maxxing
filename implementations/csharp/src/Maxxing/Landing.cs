using System.Security.Cryptography;
using System.Text.Json;

namespace Maxxing;

internal sealed record Goal(string Id, string AmbitionId, string Title, string Body)
{
    public string ContractHash => Convert.ToHexStringLower(
        SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(new { Title, Body })));
}

internal sealed record ReviewInput(Goal Goal, string Diff, CommandResult Gate);
internal sealed record Provenance(string Commit, string GoalId, string ContractHash, string AttemptId, string AmbitionId);

internal static class Landing
{
    public static async Task<string> RunAsync(
        Git repo,
        string target,
        string workspace,
        string evidence,
        Goal goal,
        Func<string, Task> build,
        Func<string, Task<CommandResult>> gate,
        Func<ReviewInput, Task<string>> review,
        Func<string, Task<CommandResult>> health,
        bool requireOriginalBase = false,
        Action? afterRefAdvance = null)
    {
        var baseCommit = await repo.TipAsync(target);
        var previous = await FindAsync(repo, baseCommit, goal);
        if (previous is not null)
        {
            return "already-landed";
        }

        var attemptId = Guid.NewGuid().ToString("N");
        var attempt = Directory.CreateDirectory(Path.Combine(evidence, attemptId)).FullName;
        await SaveAsync(attempt, "contract", goal);
        await repo.RunAsync("worktree", "add", "--detach", workspace, baseCommit);
        try
        {
            var git = new Git(workspace);
            await build(workspace);
            await git.RunAsync("add", "--all");
            var diff = await git.RunAsync("diff", "--cached", "--binary", baseCommit);
            await File.WriteAllTextAsync(Path.Combine(attempt, "candidate.diff"), diff);
            if (diff.Length == 0)
            {
                return "empty-candidate";
            }

            var gateResult = await gate(workspace);
            await SaveAsync(attempt, "gate", gateResult);
            if (gateResult.ExitCode != 0)
            {
                return "gate-failed";
            }

            try
            {
                var verdict = await review(new ReviewInput(goal, diff, gateResult));
                await File.WriteAllTextAsync(Path.Combine(attempt, "review.json"), verdict);
                using var document = JsonDocument.Parse(verdict, new JsonDocumentOptions
                {
                    AllowDuplicateProperties = false,
                });
                var root = document.RootElement;
                if (root.ValueKind != JsonValueKind.Object ||
                    root.GetPropertyCount() != 2 ||
                    !root.TryGetProperty("accept", out var decision) || decision.ValueKind != JsonValueKind.True ||
                    !root.TryGetProperty("reason", out var reason) || reason.ValueKind != JsonValueKind.String ||
                    string.IsNullOrWhiteSpace(reason.GetString()))
                {
                    return "review-rejected";
                }
            }
            catch (Exception error) when (error is JsonException or TimeoutException or InvalidOperationException
                or ProviderUnavailableException)
            {
                await SaveAsync(attempt, "review-error", error.Message);
                return "review-rejected";
            }

            await git.RunAsync("commit", "-m", goal.Title,
                "--trailer", $"Goal-Id: {goal.Id}",
                "--trailer", $"Contract-Hash: {goal.ContractHash}",
                "--trailer", $"Attempt-Id: {attemptId}",
                "--trailer", $"Ambition-Id: {goal.AmbitionId}");

            var liveTip = await repo.TipAsync(target);
            if (liveTip != baseCommit)
            {
                if (await FindAsync(repo, liveTip, goal) is not null)
                {
                    return "already-landed";
                }

                if (requireOriginalBase)
                {
                    return "base-changed";
                }

                var rebase = await git.RebaseAsync(liveTip, baseCommit);
                await SaveAsync(attempt, "rebase", rebase);
                if (rebase.ExitCode != 0)
                {
                    return "rebase-failed";
                }
            }

            var candidate = await git.TipAsync("HEAD");
            if (candidate == liveTip)
            {
                return "empty-candidate";
            }

            var healthResult = await health(workspace);
            await SaveAsync(attempt, "health", healthResult);
            if (healthResult.ExitCode != 0)
            {
                return "health-failed";
            }

            var update = await repo.AdvanceAsync(target, candidate, liveTip);
            if (update.ExitCode == 0)
            {
                afterRefAdvance?.Invoke();
            }
            await SaveAsync(attempt, "advance", update);
            return update.ExitCode == 0 ? "landed" : "advance-failed";
        }
        finally
        {
            await repo.RunAsync("worktree", "remove", "--force", workspace);
        }
    }

    public static async Task<Provenance?> FindAsync(Git repo, string target, Goal goal)
    {
        const string format = "%H%x09%(trailers:key=Goal-Id,valueonly,separator=%x2c)" +
            "%x09%(trailers:key=Contract-Hash,valueonly,separator=%x2c)" +
            "%x09%(trailers:key=Attempt-Id,valueonly,separator=%x2c)" +
            "%x09%(trailers:key=Ambition-Id,valueonly,separator=%x2c)";
        var history = await repo.RunAsync("log", $"--format={format}", target);
        foreach (var line in history.Split('\n', StringSplitOptions.RemoveEmptyEntries))
        {
            var fields = line.Split('\t');
            if (fields is [var commit, var id, var hash, var attempt, var ambition] &&
                id == goal.Id && hash == goal.ContractHash && ambition == goal.AmbitionId &&
                Guid.TryParseExact(attempt, "N", out _))
            {
                return new Provenance(commit, id, hash, attempt, ambition);
            }
        }

        return null;
    }

    private static Task SaveAsync<T>(string attempt, string name, T value) =>
        File.WriteAllTextAsync(Path.Combine(attempt, $"{name}.json"), JsonSerializer.Serialize(value));
}
