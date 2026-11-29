namespace Maxxing;

internal static class TargetStatus
{
    public static async Task<int> RunAsync(string directory)
    {
        if (!Directory.Exists(directory))
        {
            return Fail("repository directory is unavailable");
        }

        var git = new Git(directory);
        var diagnostic = "bare Git repository is unavailable";
        try
        {
            if ((await git.RunAsync("--git-dir=.", "--no-lazy-fetch", "rev-parse", "--is-bare-repository")).Trim() != "true")
            {
                return Fail(diagnostic);
            }

            diagnostic = "refs/heads/main is unavailable";
            var tip = (await git.RunAsync("--git-dir=.", "--no-lazy-fetch", "show-ref", "--verify", "--hash", "refs/heads/main")).Trim();
            Console.WriteLine($"main {tip}");
            return 0;
        }
        catch (Exception error) when (error is InvalidOperationException or IOException or TimeoutException
            or System.ComponentModel.Win32Exception or UnauthorizedAccessException)
        {
            return Fail(diagnostic);
        }
    }

    private static int Fail(string diagnostic)
    {
        Console.Error.WriteLine($"status: {diagnostic}");
        return 1;
    }
}
