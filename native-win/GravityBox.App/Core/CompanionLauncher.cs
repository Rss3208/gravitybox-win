using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Text;
using System.Text.Json;
using GravityBox.Win32;

namespace GravityBox.App.Core;

public sealed record CompanionLaunchOutcome(
    bool Handled,
    bool AntigravityLaunched,
    string? ErrorMessage,
    string? TargetPath = null);

public static class CompanionLauncher
{
    public static readonly TimeSpan StartupAutoQuitGracePeriod = TimeSpan.FromSeconds(15);

    public static CompanionLaunchOutcome TryHandleCompanionLaunch(
        string[]? args,
        string? configuredCustomPath = null,
        string? configuredLanguage = null,
        Func<ProcessStartInfo, bool>? processStarter = null,
        IEnumerable<string>? fallbackCandidatesOverride = null)
    {
        var parsed = CompanionLaunchHelper.ParseProcessArgs(args);
        if (!parsed.IsCompanionLaunch)
        {
            return new CompanionLaunchOutcome(Handled: false, AntigravityLaunched: false, ErrorMessage: null);
        }

        bool useEnglish = IsEnglishLanguage(configuredLanguage);
        string? resolvedExe = null;
        string lastReason = useEnglish
            ? "Official Antigravity.exe could not be found."
            : "未找到官方 Antigravity.exe。";

        if (!string.IsNullOrWhiteSpace(parsed.ExplicitTargetPath))
        {
            // Explicit --target must strictly pass whitelist; never fall back to another path if tampered or missing.
            if (!CompanionLaunchHelper.ValidateOfficialAntigravityExe(
                    parsed.ExplicitTargetPath,
                    out string validExplicit,
                    out string reason))
            {
                return new CompanionLaunchOutcome(
                    Handled: true,
                    AntigravityLaunched: false,
                    ErrorMessage: FormatErrorMessage(reason, useEnglish));
            }
            resolvedExe = validExplicit;
        }
        else
        {
            foreach (string candidate in EnumerateFallbackCandidates(configuredCustomPath, fallbackCandidatesOverride))
            {
                if (CompanionLaunchHelper.ValidateOfficialAntigravityExe(candidate, out string validCandidate, out string reason))
                {
                    resolvedExe = validCandidate;
                    break;
                }
                lastReason = reason;
            }
        }

        if (resolvedExe == null)
        {
            return new CompanionLaunchOutcome(
                Handled: true,
                AntigravityLaunched: false,
                ErrorMessage: FormatErrorMessage(lastReason, useEnglish));
        }

        var psi = new ProcessStartInfo
        {
            FileName = resolvedExe,
            WorkingDirectory = Path.GetDirectoryName(resolvedExe) ?? string.Empty,
            UseShellExecute = false,
        };

        foreach (string launchArg in CompanionLaunchHelper.BuildAntigravityLaunchArgs(parsed.PassthroughArgs))
        {
            psi.ArgumentList.Add(launchArg);
        }

        try
        {
            Func<ProcessStartInfo, bool> starter = processStarter ?? (info => Process.Start(info) != null);
            bool started = starter(psi);
            if (!started)
            {
                return new CompanionLaunchOutcome(
                    Handled: true,
                    AntigravityLaunched: false,
                    ErrorMessage: FormatErrorMessage(
                        useEnglish ? "Process.Start returned null." : "未能启动官方进程。",
                        useEnglish),
                    TargetPath: resolvedExe);
            }

            return new CompanionLaunchOutcome(
                Handled: true,
                AntigravityLaunched: true,
                ErrorMessage: null,
                TargetPath: resolvedExe);
        }
        catch (Exception ex)
        {
            return new CompanionLaunchOutcome(
                Handled: true,
                AntigravityLaunched: false,
                ErrorMessage: FormatErrorMessage(ex.Message, useEnglish),
                TargetPath: resolvedExe);
        }
    }

    public static (string? CustomAntigravityPath, string? AppLanguage) TryReadConfigHints(string stateDir)
    {
        try
        {
            string configPath = Path.Combine(stateDir, "config.json");
            if (!File.Exists(configPath))
            {
                return (null, null);
            }

            using var doc = JsonDocument.Parse(File.ReadAllText(configPath, Encoding.UTF8));
            string? customPath = doc.RootElement.TryGetProperty("customAntigravityPath", out var cp)
                && cp.ValueKind == JsonValueKind.String
                ? cp.GetString()
                : null;
            string? appLang = doc.RootElement.TryGetProperty("appLanguage", out var lang)
                && lang.ValueKind == JsonValueKind.String
                ? lang.GetString()
                : null;
            return (customPath, appLang);
        }
        catch
        {
            return (null, null);
        }
    }

    private static IEnumerable<string> EnumerateFallbackCandidates(
        string? configuredCustomPath,
        IEnumerable<string>? fallbackCandidatesOverride)
    {
        if (!string.IsNullOrWhiteSpace(configuredCustomPath))
        {
            yield return configuredCustomPath;
        }

        if (fallbackCandidatesOverride != null)
        {
            foreach (string candidate in fallbackCandidatesOverride)
            {
                if (!string.IsNullOrWhiteSpace(candidate))
                {
                    yield return candidate;
                }
            }
            yield break;
        }

        string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        if (!string.IsNullOrWhiteSpace(localAppData))
        {
            yield return Path.Combine(localAppData, "Programs", "Antigravity", "Antigravity.exe");
        }

        string programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        if (!string.IsNullOrWhiteSpace(programFiles))
        {
            yield return Path.Combine(programFiles, "Antigravity", "Antigravity.exe");
        }
    }

    private static bool IsEnglishLanguage(string? configuredLanguage)
    {
        if (!string.IsNullOrWhiteSpace(configuredLanguage))
        {
            string norm = configuredLanguage.Trim();
            if (norm.StartsWith("en", StringComparison.OrdinalIgnoreCase)) return true;
            if (norm.StartsWith("zh", StringComparison.OrdinalIgnoreCase)) return false;
        }

        return CultureInfo.CurrentUICulture.TwoLetterISOLanguageName.Equals("en", StringComparison.OrdinalIgnoreCase);
    }

    private static string FormatErrorMessage(string detail, bool useEnglish)
    {
        return useEnglish
            ? $"Failed to launch Antigravity: {detail}"
            : $"未能启动官方 Antigravity：{detail}";
    }
}
