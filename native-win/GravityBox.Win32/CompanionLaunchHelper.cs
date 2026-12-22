using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;

namespace GravityBox.Win32;

public sealed record CompanionProcessArgs(
    bool IsCompanionLaunch,
    string? ExplicitTargetPath,
    IReadOnlyList<string> PassthroughArgs
);

public sealed record CompanionShortcutInfo(
    bool IsCompanion,
    string TargetPath
);

public static class CompanionLaunchHelper
{
    public const string CompanionLaunchFlag = "--launch-antigravity";
    public const string TargetFlag = "--target";
    public const string DebugPortFlagPrefix = "--remote-debugging-port";
    public const string DebugPortArg = "--remote-debugging-port=0";
    public const string OfficialExecutableName = "Antigravity.exe";
    public const string CompanionExecutableName = "GravityBox.exe";
    public const int MaxShortcutArgumentsLength = 900;

    private static readonly Regex DebugPortZeroRegex = new(
        @"(?:^|\s+)--remote-debugging-port(?:=0|\s+0)(?=\s|$)",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    public static CompanionProcessArgs ParseProcessArgs(string[]? args)
    {
        if (args == null || args.Length == 0)
        {
            return new CompanionProcessArgs(false, null, Array.Empty<string>());
        }

        bool isCompanion = false;
        string? explicitTarget = null;
        var passthrough = new List<string>();
        bool afterSeparator = false;

        for (int i = 0; i < args.Length; i++)
        {
            string current = args[i] ?? string.Empty;
            if (afterSeparator)
            {
                passthrough.Add(current);
                continue;
            }

            if (string.Equals(current, "--", StringComparison.Ordinal))
            {
                afterSeparator = true;
                continue;
            }

            if (string.Equals(current, CompanionLaunchFlag, StringComparison.OrdinalIgnoreCase))
            {
                isCompanion = true;
                continue;
            }

            if (string.Equals(current, TargetFlag, StringComparison.OrdinalIgnoreCase))
            {
                if (i + 1 < args.Length)
                {
                    explicitTarget = args[++i];
                }
                continue;
            }

            if (current.StartsWith(TargetFlag + "=", StringComparison.OrdinalIgnoreCase))
            {
                explicitTarget = current[(TargetFlag.Length + 1)..];
                continue;
            }

            passthrough.Add(current);
        }

        if (!isCompanion)
        {
            return new CompanionProcessArgs(false, null, Array.Empty<string>());
        }

        return new CompanionProcessArgs(
            IsCompanionLaunch: true,
            ExplicitTargetPath: string.IsNullOrWhiteSpace(explicitTarget) ? null : explicitTarget.Trim(),
            PassthroughArgs: passthrough);
    }

    public static CompanionShortcutInfo ParseShortcutCompanionTarget(string? targetPath, string? arguments)
    {
        if (string.IsNullOrWhiteSpace(targetPath) || string.IsNullOrWhiteSpace(arguments))
        {
            return new CompanionShortcutInfo(false, string.Empty);
        }

        string fileName = Path.GetFileName(targetPath.Trim());
        if (!string.Equals(fileName, CompanionExecutableName, StringComparison.OrdinalIgnoreCase))
        {
            return new CompanionShortcutInfo(false, string.Empty);
        }

        var tokens = TokenizeCommandLine(arguments);
        bool hasFlag = false;
        string parsedTarget = string.Empty;

        for (int i = 0; i < tokens.Count; i++)
        {
            string tok = tokens[i];
            if (string.Equals(tok, "--", StringComparison.Ordinal))
            {
                break;
            }

            if (string.Equals(tok, CompanionLaunchFlag, StringComparison.OrdinalIgnoreCase))
            {
                hasFlag = true;
                continue;
            }

            if (string.Equals(tok, TargetFlag, StringComparison.OrdinalIgnoreCase))
            {
                if (i + 1 < tokens.Count && !string.Equals(tokens[i + 1], "--", StringComparison.Ordinal))
                {
                    parsedTarget = tokens[++i].Trim();
                }
                continue;
            }

            if (tok.StartsWith(TargetFlag + "=", StringComparison.OrdinalIgnoreCase))
            {
                parsedTarget = tok[(TargetFlag.Length + 1)..].Trim();
            }
        }

        if (!hasFlag)
        {
            return new CompanionShortcutInfo(false, string.Empty);
        }

        return new CompanionShortcutInfo(true, parsedTarget);
    }

    public static bool ValidateOfficialAntigravityExe(string? candidatePath, out string fullPath, out string reason)
    {
        if (!ValidateExecutablePathFormat(candidatePath, new[] { OfficialExecutableName }, out fullPath, out reason))
        {
            return false;
        }

        if (!File.Exists(fullPath))
        {
            fullPath = string.Empty;
            reason = "Official Antigravity.exe does not exist at target path.";
            return false;
        }

        reason = string.Empty;
        return true;
    }

    public static bool ValidateOfficialAntigravityExe(string? candidatePath)
    {
        return ValidateOfficialAntigravityExe(candidatePath, out _, out _);
    }

    public static bool IsOfficialAntigravityExePathFormat(string? candidatePath)
    {
        return ValidateExecutablePathFormat(candidatePath, new[] { OfficialExecutableName }, out _, out _);
    }

    public static bool ValidateShortcutTargetExe(string? candidatePath, out string fullPath, out string reason)
    {
        return ValidateExecutablePathFormat(
            candidatePath,
            new[] { OfficialExecutableName, CompanionExecutableName },
            out fullPath,
            out reason);
    }

    public static IReadOnlyList<string> BuildAntigravityLaunchArgs(IEnumerable<string>? passthroughArgs)
    {
        var result = new List<string>();
        bool hasDebugPort = false;
        int separatorIndex = -1;

        if (passthroughArgs != null)
        {
            foreach (string raw in passthroughArgs)
            {
                string arg = raw ?? string.Empty;
                if (separatorIndex < 0 && string.Equals(arg, "--", StringComparison.Ordinal))
                {
                    separatorIndex = result.Count;
                }
                else if (separatorIndex < 0 && IsDebugPortArg(arg))
                {
                    hasDebugPort = true;
                }

                result.Add(arg);
            }
        }

        if (!hasDebugPort)
        {
            if (separatorIndex >= 0)
            {
                result.Insert(separatorIndex, DebugPortArg);
            }
            else
            {
                result.Add(DebugPortArg);
            }
        }

        return result;
    }

    public static string BuildCompanionShortcutArguments(string officialExePath, string? originalArguments)
    {
        if (!ValidateExecutablePathFormat(officialExePath, new[] { OfficialExecutableName }, out string fullPath, out string reason))
        {
            throw new ArgumentException(reason, nameof(officialExePath));
        }

        if (fullPath.Contains('"'))
        {
            throw new ArgumentException("Official Antigravity path must not contain quotes.", nameof(officialExePath));
        }

        string cleanedOriginal = StripDebugPortZero(originalArguments);
        string built = string.IsNullOrEmpty(cleanedOriginal)
            ? $"{CompanionLaunchFlag} {TargetFlag} \"{fullPath}\" --"
            : $"{CompanionLaunchFlag} {TargetFlag} \"{fullPath}\" -- {cleanedOriginal}";

        if (built.Length > MaxShortcutArgumentsLength)
        {
            throw new InvalidOperationException(
                $"Companion shortcut arguments exceed maximum allowed length ({MaxShortcutArgumentsLength} chars).");
        }

        return built;
    }

    private static bool ValidateExecutablePathFormat(
        string? candidatePath,
        string[] allowedFileNames,
        out string fullPath,
        out string reason)
    {
        fullPath = string.Empty;
        if (string.IsNullOrWhiteSpace(candidatePath))
        {
            reason = "Executable path is empty.";
            return false;
        }

        string trimmed = candidatePath.Trim();
        if (trimmed.Contains('"'))
        {
            reason = "Executable path contains invalid quote characters.";
            return false;
        }

        if (IsUncOrDevicePath(trimmed))
        {
            reason = "UNC or device paths are not allowed.";
            return false;
        }

        if (trimmed.Contains("Insiders", StringComparison.OrdinalIgnoreCase))
        {
            reason = "Insiders paths are not allowed.";
            return false;
        }

        if (!Path.IsPathFullyQualified(trimmed))
        {
            reason = "Executable path must be fully qualified.";
            return false;
        }

        if (HasParentTraversalSegment(trimmed))
        {
            reason = "Path traversal segments are not allowed.";
            return false;
        }

        string normalized;
        try
        {
            normalized = Path.GetFullPath(trimmed);
        }
        catch
        {
            reason = "Executable path format is invalid.";
            return false;
        }

        if (IsUncOrDevicePath(normalized))
        {
            reason = "UNC or device paths are not allowed.";
            return false;
        }

        if (normalized.Contains("Insiders", StringComparison.OrdinalIgnoreCase))
        {
            reason = "Insiders paths are not allowed.";
            return false;
        }

        string fileName = Path.GetFileName(normalized);
        if (!allowedFileNames.Any(allowed => string.Equals(fileName, allowed, StringComparison.OrdinalIgnoreCase)))
        {
            reason = $"Executable name is not in the allowed whitelist ({string.Join(", ", allowedFileNames)}).";
            return false;
        }

        fullPath = normalized;
        reason = string.Empty;
        return true;
    }

    private static bool IsUncOrDevicePath(string path)
    {
        return path.StartsWith(@"\\", StringComparison.Ordinal)
            || path.StartsWith("//", StringComparison.Ordinal);
    }

    private static bool HasParentTraversalSegment(string path)
    {
        string[] segments = path.Split(new[] { '\\', '/' }, StringSplitOptions.RemoveEmptyEntries);
        return segments.Any(seg => string.Equals(seg, "..", StringComparison.Ordinal));
    }

    private static bool IsDebugPortArg(string arg)
    {
        return string.Equals(arg, DebugPortFlagPrefix, StringComparison.OrdinalIgnoreCase)
            || arg.StartsWith(DebugPortFlagPrefix + "=", StringComparison.OrdinalIgnoreCase);
    }

    private static string StripDebugPortZero(string? originalArguments)
    {
        if (string.IsNullOrWhiteSpace(originalArguments))
        {
            return string.Empty;
        }

        string stripped = DebugPortZeroRegex.Replace(originalArguments, " ");
        return Regex.Replace(stripped, @"\s+", " ").Trim();
    }

    public static IReadOnlyList<string> TokenizeCommandLine(string commandLine)
    {
        var tokens = new List<string>();
        if (string.IsNullOrWhiteSpace(commandLine))
        {
            return tokens;
        }

        var current = new StringBuilder();
        bool inQuotes = false;
        bool tokenStarted = false;
        int i = 0;

        while (i < commandLine.Length)
        {
            char c = commandLine[i];

            if (char.IsWhiteSpace(c) && !inQuotes)
            {
                if (tokenStarted)
                {
                    tokens.Add(current.ToString());
                    current.Clear();
                    tokenStarted = false;
                }
                i++;
                continue;
            }

            if (c == '\\')
            {
                int backslashCount = 0;
                while (i < commandLine.Length && commandLine[i] == '\\')
                {
                    backslashCount++;
                    i++;
                }

                if (i < commandLine.Length && commandLine[i] == '"')
                {
                    current.Append('\\', backslashCount / 2);
                    if (backslashCount % 2 == 0)
                    {
                        inQuotes = !inQuotes;
                    }
                    else
                    {
                        current.Append('"');
                    }
                    i++;
                }
                else
                {
                    current.Append('\\', backslashCount);
                }

                tokenStarted = true;
                continue;
            }

            if (c == '"')
            {
                inQuotes = !inQuotes;
                tokenStarted = true;
                i++;
                continue;
            }

            current.Append(c);
            tokenStarted = true;
            i++;
        }

        if (tokenStarted)
        {
            tokens.Add(current.ToString());
        }

        return tokens;
    }
}
