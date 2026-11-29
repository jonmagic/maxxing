using Maxxing;

if (args is ["selfcheck"])
{
    return await SelfCheck.RunAsync();
}

if (args is ["run-queue", var repo, var state, var queue])
{
    try
    {
        return await GoalQueue.RunAsync(repo, state, queue, new CliInference());
    }
    catch (Exception error) when (error is InvalidOperationException or IOException or TimeoutException
        or System.Text.Json.JsonException or ProviderUnavailableException)
    {
        Console.Error.WriteLine($"queue stopped: {error.Message}");
        return 1;
    }
}

if (args is ["--version"])
{
    var version = System.Reflection.Assembly.GetExecutingAssembly().GetName().Version!;
    Console.WriteLine($"maxxing {version.ToString(3)}");
    return 0;
}

if (args is ["status", var target])
{
    return await TargetStatus.RunAsync(target);
}

Console.WriteLine("Usage: maxxing selfcheck | run-queue <bare-repo> <state-directory> <queue.json> | status <bare-repo> | --version");
return args.Length == 0 || args is ["--help" or "help"] ? 0 : 2;
