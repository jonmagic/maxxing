using System.ComponentModel;
using System.Text.Json;

namespace Maxxing;

internal sealed class CliInference : IInference
{
    private static readonly TimeSpan Timeout = TimeSpan.FromMinutes(2);
    private static readonly JsonDocumentOptions EventJson = new() { AllowDuplicateProperties = false };

    public async Task<string> CompleteAsync(ModelRoute route, string prompt)
    {
        // Provider CLIs start in an empty directory. Neither gets the candidate path,
        // repository configuration, shell access, or the other provider's credentials.
        var scratch = Directory.CreateTempSubdirectory("maxxing-inference-");
        try
        {
            var result = route.Provider switch
            {
                "openai" => await CodexAsync(scratch.FullName, route, prompt),
                "copilot" => await CopilotAsync(scratch.FullName, route, prompt),
                _ => throw new InvalidOperationException($"Unknown inference provider {route.Provider}."),
            };

            if (result.ExitCode != 0 || string.IsNullOrWhiteSpace(result.Output))
            {
                // CLI stderr may contain provider details or snippets of a prompt.
                throw new ProviderUnavailableException($"{route.Provider} returned no completion (exit {result.ExitCode}).");
            }

            return result.Output.Trim();
        }
        catch (Exception error) when (error is TimeoutException or Win32Exception or IOException)
        {
            throw new ProviderUnavailableException($"{route.Provider} could not complete its CLI session ({error.GetType().Name}).");
        }
        finally
        {
            scratch.Delete(recursive: true);
        }
    }

    private static async Task<CommandResult> CodexAsync(string scratch, ModelRoute route, string prompt)
    {
        var answer = Path.Combine(scratch, "answer.txt");
        var result = await Command.RunAsync(scratch, "codex",
            ["exec", "--ignore-user-config", "--ignore-rules", "--ephemeral", "--skip-git-repo-check",
                "--sandbox", "read-only", "--disable", "shell_tool", "--disable", "hooks",
                "--disable", "plugins", "--disable", "multi_agent_v2", "--enable", "skip_host_skill_discovery",
                "-c", "approval_policy=never", "-c", "web_search=disabled",
                "-c", $"model_reasoning_effort={route.Effort}", "--model", route.Model,
                "--color", "never", "--output-last-message", answer, "-"],
            Timeout, prompt, start =>
            {
                KeepEnvironment(start.Environment, "CODEX_HOME", "OPENAI_API_KEY");
            });
        return result with { Output = File.Exists(answer) ? await File.ReadAllTextAsync(answer) : "" };
    }

    private static async Task<CommandResult> CopilotAsync(string scratch, ModelRoute route, string prompt)
    {
        var result = await Command.RunAsync(scratch, "copilot",
            ["--silent", "--output-format", "json", "--stream", "off", "--no-color", "--no-auto-update", "--no-custom-instructions",
                "--no-bash-env", "--no-ask-user", "--disable-builtin-mcps", "--sync-session=off",
                "--available-tools=maxxing_no_tools", "--deny-tool=shell", "--deny-tool=read", "--deny-tool=write", "--deny-tool=url", "--deny-tool=memory", "--disallow-temp-dir",
                "--model", route.Model, "--reasoning-effort", route.Effort, "--max-ai-credits", "30"],
            Timeout, prompt, start =>
            {
                KeepEnvironment(start.Environment, "COPILOT_GITHUB_TOKEN");
                start.Environment["COPILOT_HOME"] = Path.Combine(scratch, "config");
                start.Environment["COPILOT_CACHE_HOME"] = Path.Combine(scratch, "cache");
                start.Environment["COPILOT_PLUGIN_DIR_ONLY"] = "true";
                start.Environment["COPILOT_DISABLE_LOGIN_SHELL_ENV"] = "true";
            });
        return result.ExitCode == 0 ? result with { Output = ReadCopilotReply(result.Output, route.Model) } : result;
    }

    internal static string ReadCopilotReply(string output, string model)
    {
        string? reply = null;
        using var lines = new StringReader(output);
        try
        {
            while (lines.ReadLine() is { } line)
            {
                if (string.IsNullOrWhiteSpace(line))
                {
                    continue;
                }

                using var document = JsonDocument.Parse(line, EventJson);
                var entry = document.RootElement;
                var type = entry.GetProperty("type").GetString()
                    ?? throw new ProviderUnavailableException("Copilot reported a null event type.");
                if (type.StartsWith("tool.", StringComparison.Ordinal))
                {
                    throw new ProviderUnavailableException("Copilot reported a tool execution event.");
                }

                if (type != "assistant.message")
                {
                    continue;
                }

                var message = entry.GetProperty("data");
                if (message.GetProperty("model").GetString() != model)
                {
                    throw new ProviderUnavailableException("Copilot returned a response from a different model.");
                }
                if (message.GetProperty("toolRequests").GetArrayLength() != 0)
                {
                    throw new ProviderUnavailableException("Copilot reported a tool request.");
                }
                if (message.TryGetProperty("phase", out var phase))
                {
                    if (phase.GetString() == "commentary" && reply is null)
                    {
                        continue;
                    }
                    if (phase.GetString() != "final_answer")
                    {
                        throw new ProviderUnavailableException("Copilot returned an unexpected message phase.");
                    }
                }
                var content = message.GetProperty("content").GetString()
                    ?? throw new ProviderUnavailableException("Copilot returned a null final response.");
                // The CLI can emit empty assistant events without a phase before the answer.
                if (phase.ValueKind == JsonValueKind.Undefined && content.Length == 0)
                {
                    continue;
                }
                if (reply is not null)
                {
                    throw new ProviderUnavailableException("Copilot returned multiple final responses.");
                }

                reply = content;
            }
        }
        catch (Exception error) when (error is JsonException or InvalidOperationException or KeyNotFoundException)
        {
            throw new ProviderUnavailableException("Copilot returned malformed JSONL.");
        }

        return reply ?? "";
    }

    private static void KeepEnvironment(IDictionary<string, string?> environment, params string[] credentials)
    {
        string[] common = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR", "SYSTEMROOT"];
        foreach (var key in environment.Keys.Except(common).Except(credentials).ToArray())
        {
            environment.Remove(key);
        }
    }
}
