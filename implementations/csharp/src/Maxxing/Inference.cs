using System.Globalization;
using System.Text;
using System.Text.Json;

namespace Maxxing;

internal sealed record ModelRoute(string Provider, string Model, string Effort);
internal sealed record InferenceReply(ModelRoute Route, string Text);

internal interface IInference
{
    Task<string> CompleteAsync(ModelRoute route, string prompt);
}

internal sealed class ProviderUnavailableException(string message) : Exception(message);

internal sealed class InferenceRouter(
    IInference inference,
    ModelRoute openAiBuilder,
    ModelRoute copilotBuilder,
    ModelRoute copilotReviewer,
    OpenAiAllowance allowance,
    string evidence)
{
    private const int PromptByteLimit = 48_000;
    private bool openAiUnavailable;

    public async Task<InferenceReply> BuildAsync(string prompt)
    {
        CheckSize(prompt);
        if (!openAiUnavailable && allowance.TryReserve())
        {
            try
            {
                return await InvokeAsync("build", openAiBuilder, prompt);
            }
            catch (ProviderUnavailableException)
            {
                // Give a failing provider the rest of this queue run to recover.
                openAiUnavailable = true;
            }
        }
        else
        {
            Record("build", openAiBuilder, openAiUnavailable ? "provider-cooldown" : "allowance-exhausted");
        }

        return await InvokeAsync("build", copilotBuilder, prompt);
    }

    public async Task<InferenceReply> ReviewAsync(string prompt, ModelRoute builder)
    {
        CheckSize(prompt);
        if (copilotReviewer.Model.Equals(builder.Model, StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException("The reviewer model must differ from the builder model.");
        }

        return await InvokeAsync("review", copilotReviewer, prompt);
    }

    private async Task<InferenceReply> InvokeAsync(string role, ModelRoute route, string prompt)
    {
        Record(role, route, "started");
        try
        {
            var completed = await inference.CompleteAsync(route, prompt);
            Record(role, route, "completed");
            return new InferenceReply(route, completed);
        }
        catch (ProviderUnavailableException)
        {
            Record(role, route, "unavailable");
            throw;
        }
    }

    private static void CheckSize(string prompt)
    {
        if (Encoding.UTF8.GetByteCount(prompt) > PromptByteLimit)
        {
            throw new InvalidOperationException($"Inference context exceeds {PromptByteLimit} bytes. Split the goal or reduce its context.");
        }
    }

    private void Record(string role, ModelRoute route, string status)
    {
        File.AppendAllText(evidence,
            JsonSerializer.Serialize(new { At = DateTimeOffset.UtcNow, Role = role, Route = route, Status = status }) + "\n");
        Console.WriteLine($"{role} {route.Provider}/{route.Model} {status}");
    }
}

// The queue holds the state lock for each reservation and provider invocation.
// Reserve before spending so crashes and uncertain provider responses still count.
internal sealed class OpenAiAllowance(string path, int callsPerDay, TimeProvider clock)
{
    public bool TryReserve()
    {
        if (callsPerDay == 0)
        {
            return false;
        }

        var now = clock.GetUtcNow();
        var oldest = now.AddHours(-24);
        var recent = File.Exists(path)
            ? File.ReadLines(path).Count(line => DateTimeOffset.ParseExact(line, "O", CultureInfo.InvariantCulture) > oldest)
            : 0;
        if (recent >= callsPerDay)
        {
            return false;
        }

        var options = new FileStreamOptions { Mode = FileMode.Append, Access = FileAccess.Write, Share = FileShare.Read };
        if (!OperatingSystem.IsWindows())
        {
            options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        }
        using var file = new FileStream(path, options);
        file.Write(Encoding.UTF8.GetBytes(now.ToString("O", CultureInfo.InvariantCulture) + "\n"));
        file.Flush(flushToDisk: true);
        return true;
    }
}
