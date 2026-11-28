using System.Diagnostics;

namespace Maxxing;

internal sealed record CommandResult(int ExitCode, string Output, string Error);

internal static class Command
{
    public static async Task<CommandResult> RunAsync(string directory, string executable, params string[] arguments)
        => await RunAsync(directory, executable, arguments, TimeSpan.FromSeconds(30));

    public static async Task<CommandResult> RunAsync(string directory, string executable, string[] arguments,
        TimeSpan timeout, string? input = null, Action<ProcessStartInfo>? configure = null)
    {
        var start = new ProcessStartInfo(executable)
        {
            WorkingDirectory = directory,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            RedirectStandardInput = input is not null,
            UseShellExecute = false,
        };
        foreach (var argument in arguments)
        {
            start.ArgumentList.Add(argument);
        }

        // The fixture must use its own repository even when launched from a Git hook.
        foreach (var key in start.Environment.Keys.Where(key => key.StartsWith("GIT_", StringComparison.Ordinal)).ToArray())
        {
            start.Environment.Remove(key);
        }

        start.Environment["GIT_CONFIG_NOSYSTEM"] = "1";
        start.Environment["GIT_CONFIG_GLOBAL"] = "/dev/null";
        configure?.Invoke(start);

        using var process = Process.Start(start) ?? throw new InvalidOperationException($"Could not start {executable}.");
        using var deadline = new CancellationTokenSource(timeout);
        var output = process.StandardOutput.ReadToEndAsync(deadline.Token);
        var error = process.StandardError.ReadToEndAsync(deadline.Token);
        try
        {
            await Task.WhenAll(process.WaitForExitAsync(deadline.Token), output, error, WriteInputAsync());
            return new CommandResult(process.ExitCode, await output, await error);
        }
        catch (OperationCanceledException) when (deadline.IsCancellationRequested)
        {
            if (!process.HasExited)
            {
                process.Kill(entireProcessTree: true);
            }
            throw new TimeoutException($"{executable} exceeded its deadline.");
        }

        async Task WriteInputAsync()
        {
            if (input is null)
            {
                return;
            }

            try
            {
                await process.StandardInput.WriteAsync(input.AsMemory(), deadline.Token);
            }
            catch (IOException) when (process.HasExited)
            {
                // Let the caller classify the process exit when it did not consume stdin.
            }
            finally
            {
                process.StandardInput.Close();
            }
        }
    }
}
