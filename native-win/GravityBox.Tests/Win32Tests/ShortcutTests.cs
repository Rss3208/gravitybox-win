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

    [Fact]
    [Trait("Category", "Win32Shortcut")]
    public void ShortcutManager_UpdateShortcutPreservesIconAndScansCompanionOnly()
    {
        string baseTemp = Path.Combine(Path.GetTempPath(), $"gb-lnk-comp-{Guid.NewGuid():N}");
        string appDir = Path.Combine(baseTemp, "Programs", "Antigravity");
        string gbDir = Path.Combine(baseTemp, "Programs", "GravityBox");
        string desktopDir = Path.Combine(baseTemp, "Desktop");
        Directory.CreateDirectory(appDir);
        Directory.CreateDirectory(gbDir);
        Directory.CreateDirectory(desktopDir);

        string officialExe = Path.Combine(appDir, "Antigravity.exe");
        string gbExe = Path.Combine(gbDir, "GravityBox.exe");
        File.WriteAllText(officialExe, "MZ-AG");
        File.WriteAllText(gbExe, "MZ-GB");

        string agLnk = Path.Combine(desktopDir, "Antigravity.lnk");
        string gbSelfLnk = Path.Combine(desktopDir, "GravityBox.lnk");
        string insidersCompanionLnk = Path.Combine(desktopDir, "Antigravity - Insiders.lnk");
        string insidersDir = Path.Combine(baseTemp, "Programs", "Antigravity - Insiders");
        Directory.CreateDirectory(insidersDir);
        string insidersExe = Path.Combine(insidersDir, "Antigravity.exe");
        File.WriteAllText(insidersExe, "MZ-INS");

        try
        {
            // 创建空 IconLocation 的原生 Antigravity 快捷方式
            ShortcutManager.CreateShortcut(
                lnkPath: agLnk,
                targetPath: officialExe,
                arguments: "--reuse-window",
                workingDirectory: appDir);

            // 创建 GravityBox 自身快捷方式（不得被扫描）
            ShortcutManager.CreateShortcut(
                lnkPath: gbSelfLnk,
                targetPath: gbExe,
                arguments: "--minimized",
                workingDirectory: gbDir);

            // 创建恶意/Insiders 联动快捷方式（不得被扫描）
            ShortcutManager.CreateShortcut(
                lnkPath: insidersCompanionLnk,
                targetPath: gbExe,
                arguments: $"--launch-antigravity --target \"{insidersExe}\" --",
                workingDirectory: insidersDir);

            var initial = ShortcutManager.InspectShortcut(agLnk, "desktop");
            Assert.NotNull(initial);
            Assert.Equal(string.Empty, initial!.IconPath);
            Assert.Equal(0, initial.IconIndex);
            Assert.False(initial.IsCompanionLaunch);

            // 切换到联动模式：若原图标为空，显式锁定为官方 Antigravity.exe,0
            string companionArgs = CompanionLaunchHelper.BuildCompanionShortcutArguments(officialExe, initial.Arguments);
            ShortcutManager.UpdateShortcut(
                lnkPath: agLnk,
                targetPath: gbExe,
                arguments: companionArgs,
                iconPath: officialExe,
                iconIndex: 0);

            var companion = ShortcutManager.InspectShortcut(agLnk, "desktop");
            Assert.NotNull(companion);
            Assert.Equal(gbExe, companion!.TargetPath, ignoreCase: true);
            Assert.Equal(companionArgs, companion.Arguments);
            Assert.Equal(appDir, companion.WorkingDirectory, ignoreCase: true);
            Assert.Equal(officialExe, companion.IconPath, ignoreCase: true);
            Assert.Equal(0, companion.IconIndex);
            Assert.True(companion.IsCompanionLaunch);
            Assert.Equal(officialExe, companion.CompanionTargetPath, ignoreCase: true);

            // ScanShortcuts 应识别联动后的 Antigravity.lnk，排除 GravityBox.lnk 与 Insiders
            var scannedWithTarget = ShortcutManager.ScanShortcuts(
                officialExePath: officialExe,
                customSearchRoots: new[] { (desktopDir, "desktop") });
            Assert.Single(scannedWithTarget);
            Assert.Equal(agLnk, scannedWithTarget[0].Path);
            Assert.True(scannedWithTarget[0].IsCompanionLaunch);

            var scannedNoTarget = ShortcutManager.ScanShortcuts(
                officialExePath: null,
                customSearchRoots: new[] { (desktopDir, "desktop") });
            Assert.Single(scannedNoTarget);
            Assert.Equal(agLnk, scannedNoTarget[0].Path);

            // 完整还原回原生状态（含空图标继承）
            ShortcutManager.UpdateShortcut(
                lnkPath: agLnk,
                targetPath: officialExe,
                arguments: "--reuse-window",
                workingDirectory: appDir,
                iconPath: string.Empty,
                iconIndex: 0);

            var restored = ShortcutManager.InspectShortcut(agLnk, "desktop");
            Assert.NotNull(restored);
            Assert.Equal(officialExe, restored!.TargetPath, ignoreCase: true);
            Assert.Equal("--reuse-window", restored.Arguments);
            Assert.Equal(appDir, restored.WorkingDirectory, ignoreCase: true);
            Assert.Equal(string.Empty, restored.IconPath);
            Assert.Equal(0, restored.IconIndex);
            Assert.False(restored.IsCompanionLaunch);
        }
        finally
        {
            try { Directory.Delete(baseTemp, recursive: true); } catch { }
        }
    }
}
