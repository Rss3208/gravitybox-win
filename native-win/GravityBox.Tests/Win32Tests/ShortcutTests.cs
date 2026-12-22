using System;
using System.IO;
using GravityBox.Win32;
using Xunit;

namespace GravityBox.Tests.Win32Tests;

public class ShortcutTests
{
    [Fact]
    [Trait("Category", "Win32Shortcut")]
    public void ShortcutManager_ParsesAndUpdatesCjkShortcutWithoutCorruptingIconOrWorkingDir()
    {
        string baseTemp = Path.Combine(Path.GetTempPath(), $"gb-lnk-测试 空格-{Guid.NewGuid():N}");
        string appDir = Path.Combine(baseTemp, "Programs", "Antigravity");
        string desktopDir = Path.Combine(baseTemp, "桌面 快捷方式");
        Directory.CreateDirectory(appDir);
        Directory.CreateDirectory(desktopDir);

        string officialExe = Path.Combine(appDir, "Antigravity.exe");
        File.WriteAllText(officialExe, "MZ-FAKE-EXE");
        string iconFile = Path.Combine(appDir, "antigravity.ico");
        File.WriteAllText(iconFile, "ICO");

        string lnkPath = Path.Combine(desktopDir, "Antigravity 正式版.lnk");
        string insidersLnkPath = Path.Combine(desktopDir, "Antigravity - Insiders.lnk");

        try
        {
            ShortcutManager.CreateShortcut(
                lnkPath: lnkPath,
                targetPath: officialExe,
                arguments: "--reuse-window",
                workingDirectory: appDir,
                description: "Antigravity Official",
                iconPath: iconFile,
                iconIndex: 2);

            ShortcutManager.CreateShortcut(
                lnkPath: insidersLnkPath,
                targetPath: officialExe,
                arguments: "",
                workingDirectory: appDir);

            // 1. 扫描快捷方式：应精准命中正式版，自动过滤 Insiders
            var scanned = ShortcutManager.ScanShortcuts(
                officialExePath: officialExe,
                customSearchRoots: new[] { (desktopDir, "desktop") });

            Assert.Single(scanned);
            Assert.Equal(lnkPath, scanned[0].Path);
            Assert.Equal("desktop", scanned[0].Location);
            Assert.Equal("--reuse-window", scanned[0].Arguments);
            Assert.Equal(appDir, scanned[0].WorkingDirectory);
            Assert.False(scanned[0].HasDebugPort);

            // 2. 更新 Arguments 追加 --remote-debugging-port=0，验证工作目录与图标位置零损坏
            ShortcutManager.SetShortcutArguments(lnkPath, "--reuse-window --remote-debugging-port=0");

            var updated = ShortcutManager.InspectShortcut(lnkPath, "desktop");
            Assert.NotNull(updated);
            Assert.Equal("--reuse-window --remote-debugging-port=0", updated!.Arguments);
            Assert.True(updated.HasDebugPort);
            Assert.Equal(appDir, updated.WorkingDirectory);
            Assert.Equal(officialExe, updated.TargetPath, ignoreCase: true);

            var (savedIconPath, savedIconIdx) = ShortcutManager.ReadShortcutIconLocation(lnkPath);
            Assert.Equal(iconFile, savedIconPath, ignoreCase: true);
            Assert.Equal(2, savedIconIdx);

            // 3. 还原原始 Arguments
            ShortcutManager.SetShortcutArguments(lnkPath, "--reuse-window");
            var restored = ShortcutManager.InspectShortcut(lnkPath, "desktop");
            Assert.NotNull(restored);
            Assert.Equal("--reuse-window", restored!.Arguments);
            Assert.False(restored.HasDebugPort);
        }
        finally
        {
            try { Directory.Delete(baseTemp, recursive: true); } catch { }
        }
    }

    [Fact]
    [Trait("Category", "Win32Shortcut")]
    public void SystemLocaleHelper_ReturnsNonEmptyBcp47Languages()
    {
        var locales = SystemLocaleHelper.GetPreferredUiLanguages();
        Assert.NotEmpty(locales);
        Assert.All(locales, loc => Assert.False(string.IsNullOrWhiteSpace(loc)));
    }

    [Fact]
    [Trait("Category", "Win32Shortcut")]
    public void CompanionLaunchHelper_ParsesProcessArgsAndPreservesCjkSpacesAndDroppedPaths()
    {
        var parsed = CompanionLaunchHelper.ParseProcessArgs(new[]
        {
            "--launch-antigravity",
            "--target",
            @"C:\Program Files\Antigravity 正式版\Antigravity.exe",
            "--",
            "--reuse-window",
            @"D:\工作 目录\My Project 空格"
        });

        Assert.True(parsed.IsCompanionLaunch);
        Assert.Equal(@"C:\Program Files\Antigravity 正式版\Antigravity.exe", parsed.ExplicitTargetPath);
        Assert.Equal(new[] { "--reuse-window", @"D:\工作 目录\My Project 空格" }, parsed.PassthroughArgs);

        var nonCompanion = CompanionLaunchHelper.ParseProcessArgs(new[] { "--minimized" });
        Assert.False(nonCompanion.IsCompanionLaunch);
        Assert.Null(nonCompanion.ExplicitTargetPath);
        Assert.Empty(nonCompanion.PassthroughArgs);

        var launchArgs = CompanionLaunchHelper.BuildAntigravityLaunchArgs(parsed.PassthroughArgs);
        Assert.Equal(
            new[] { "--reuse-window", @"D:\工作 目录\My Project 空格", "--remote-debugging-port=0" },
            launchArgs);

        var existingPortArgs = CompanionLaunchHelper.BuildAntigravityLaunchArgs(new[] { "--remote-debugging-port=9222", "--reuse-window" });
        Assert.Equal(new[] { "--remote-debugging-port=9222", "--reuse-window" }, existingPortArgs);
    }

    [Fact]
    [Trait("Category", "Win32Shortcut")]
    public void CompanionLaunchHelper_ParsesShortcutTargetQuotedAndUnquoted()
    {
        string gbExe = @"C:\Program Files\GravityBox\GravityBox.exe";
        string agExe = @"C:\Users\Demo User\AppData\Local\Programs\Antigravity\Antigravity.exe";

        var quoted = CompanionLaunchHelper.ParseShortcutCompanionTarget(
            gbExe,
            $"--launch-antigravity --target \"{agExe}\" -- --reuse-window");
        Assert.True(quoted.IsCompanion);
        Assert.Equal(agExe, quoted.TargetPath);

        string unquotedAgExe = @"C:\Antigravity\Antigravity.exe";
        var unquoted = CompanionLaunchHelper.ParseShortcutCompanionTarget(
            gbExe,
            $"--launch-antigravity --target {unquotedAgExe} --");
        Assert.True(unquoted.IsCompanion);
        Assert.Equal(unquotedAgExe, unquoted.TargetPath);

        var equalsForm = CompanionLaunchHelper.ParseShortcutCompanionTarget(
            gbExe,
            $"--launch-antigravity --target=\"{agExe}\" --");
        Assert.True(equalsForm.IsCompanion);
        Assert.Equal(agExe, equalsForm.TargetPath);

        // 普通 GravityBox 快捷方式无 --launch-antigravity，不得误判
        var plainGravityBox = CompanionLaunchHelper.ParseShortcutCompanionTarget(gbExe, "--minimized");
        Assert.False(plainGravityBox.IsCompanion);

        // 目标不是 GravityBox.exe 时不得误判
        var otherExe = CompanionLaunchHelper.ParseShortcutCompanionTarget(
            agExe,
            $"--launch-antigravity --target \"{agExe}\"");
        Assert.False(otherExe.IsCompanion);
    }

    [Fact]
    [Trait("Category", "Win32Shortcut")]
    public void CompanionLaunchHelper_RejectsUnsafeTargetsAndBuildsBoundedArguments()
    {
        string baseTemp = Path.Combine(Path.GetTempPath(), $"gb-helper-{Guid.NewGuid():N}");
        string appDir = Path.Combine(baseTemp, "Antigravity");
        string insidersDir = Path.Combine(baseTemp, "Antigravity - Insiders");
        Directory.CreateDirectory(appDir);
        Directory.CreateDirectory(insidersDir);

        string officialExe = Path.Combine(appDir, "Antigravity.exe");
        string fakeCmd = Path.Combine(appDir, "cmd.exe");
        string insidersExe = Path.Combine(insidersDir, "Antigravity.exe");
        File.WriteAllText(officialExe, "MZ");
        File.WriteAllText(fakeCmd, "MZ");
        File.WriteAllText(insidersExe, "MZ");

        try
        {
            Assert.True(CompanionLaunchHelper.ValidateOfficialAntigravityExe(officialExe));
            Assert.False(CompanionLaunchHelper.ValidateOfficialAntigravityExe(fakeCmd));
            Assert.False(CompanionLaunchHelper.ValidateOfficialAntigravityExe(insidersExe));
            Assert.False(CompanionLaunchHelper.ValidateOfficialAntigravityExe(@"\\server\share\Antigravity.exe"));
            Assert.False(CompanionLaunchHelper.ValidateOfficialAntigravityExe(@"\\?\UNC\server\share\Antigravity.exe"));
            Assert.False(CompanionLaunchHelper.ValidateOfficialAntigravityExe(@"relative\Antigravity.exe"));
            Assert.False(CompanionLaunchHelper.ValidateOfficialAntigravityExe(Path.Combine(appDir, "..", "Antigravity", "Antigravity.exe")));
            Assert.False(CompanionLaunchHelper.ValidateOfficialAntigravityExe(Path.Combine(baseTemp, "missing", "Antigravity.exe")));

            string built = CompanionLaunchHelper.BuildCompanionShortcutArguments(
                officialExe,
                "--reuse-window --remote-debugging-port=0");
            Assert.Equal($"--launch-antigravity --target \"{officialExe}\" -- --reuse-window", built);

            string builtEmpty = CompanionLaunchHelper.BuildCompanionShortcutArguments(officialExe, "--remote-debugging-port=0");
            Assert.Equal($"--launch-antigravity --target \"{officialExe}\" --", builtEmpty);

            string tooLongArgs = "--flag " + new string('a', 910);
            Assert.Throws<InvalidOperationException>(() =>
                CompanionLaunchHelper.BuildCompanionShortcutArguments(officialExe, tooLongArgs));

            Assert.Throws<ArgumentException>(() =>
                CompanionLaunchHelper.BuildCompanionShortcutArguments(fakeCmd, ""));
            Assert.Throws<ArgumentException>(() =>
                CompanionLaunchHelper.BuildCompanionShortcutArguments(insidersExe, ""));
            Assert.Throws<ArgumentException>(() =>
                CompanionLaunchHelper.BuildCompanionShortcutArguments(@"\\server\share\Antigravity.exe", ""));
        }
        finally
        {
            try { Directory.Delete(baseTemp, recursive: true); } catch { }
        }
    }
}
