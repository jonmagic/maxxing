namespace Maxxing;

internal sealed class Git(string directory)
{
    public async Task<string> RunAsync(params string[] arguments)
    {
        var result = await InvokeAsync(arguments);
        if (result.ExitCode != 0)
        {
            throw new InvalidOperationException($"git {arguments[0]} exited {result.ExitCode}.\n{result.Output}{result.Error}");
        }

        return result.Output;
    }

    public async Task<string> TipAsync(string reference) =>
        (await RunAsync("rev-parse", "--verify", reference)).Trim();

    public Task<CommandResult> RebaseAsync(string target, string originalBase) =>
        InvokeAsync("rebase", "--onto", target, originalBase);

    public Task<CommandResult> AdvanceAsync(string reference, string candidate, string expected) =>
        InvokeAsync("update-ref", reference, candidate, expected);

    private Task<CommandResult> InvokeAsync(params string[] arguments) =>
        Command.RunAsync(directory, "git", ["-c", "core.hooksPath=/dev/null", .. arguments]);
}
