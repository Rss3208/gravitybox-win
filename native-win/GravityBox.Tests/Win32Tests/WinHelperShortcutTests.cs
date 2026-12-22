using System;
using System.IO;
using System.Text;
using System.Text.Json;
using GravityBox.Win32;
using GravityBox.WinHelper;
using Xunit;

namespace GravityBox.Tests.Win32Tests;

public sealed class WinHelperShortcutTests
{
    [Fact]
    [Trait("Category", "Win32Shortcut")]
    public void RestoreBackedUpShortcutsFromFile_RestoresCompanionTargetArgsWorkDirAndIcon()
    {
        string baseTemp = Path.Combine(Path.GetTempPath(), $"gb-helper-restore-{Guid.NewGuid():N}");
        string appDir = Path.Combine(baseTemp, "Programs", "Antigravity");
        string gbDir = Path.Combine(baseTemp, "Programs", "GravityBox");
        string desktopDir = Path.Combine(baseTemp, "Desktop");
        Directory.CreateDirectory(appDir);
        Directory.CreateDirectory(gbDir);
        Directory.CreateDirectory(desktopDir);

        string officialExe = Path.Combine(appDir, "Antigravity.exe");
        string gbExe = Path.Combine(gbDir, "GravityBox.exe");
        string customIcon = Path.Combine(appDir, "custom.ico");
        File.WriteAllText(officialExe, "MZ-AG");
        File.WriteAllText(gbExe, "MZ-GB");
        File.WriteAllText(customIcon, "ICO");

        string emptyIconLnk = Path.Combine(desktopDir, "Antigravity.lnk");
        string customIconLnk = Path.Combine(desktopDir, "Antigravity Custom.lnk");
        string schema1Lnk = Path.Combine(desktopDir, "Antigravity Schema1.lnk");
        string backupFile = Path.Combine(baseTemp, "shortcut-backups.json");

        try
        {
            string companionArgs = CompanionLaunchHelper.BuildCompanionShortcutArguments(officialExe, "--reuse-window");
            ShortcutManager.CreateShortcut(emptyIconLnk, gbExe, companionArgs, appDir, iconPath: officialExe, iconIndex: 0);
            ShortcutManager.CreateShortcut(customIconLnk, gbExe, companionArgs, appDir, iconPath: customIcon, iconIndex: 2);
            ShortcutManager.CreateShortcut(schema1Lnk, officialExe, "--old-arg --remote-debugging-port=0", appDir, iconPath: customIcon, iconIndex: 1);

            var backupDoc = new
            {
                schema = 2,
                updatedAt = "2026-12-22T03:00:00.000Z",
                entries = new object[]
                {
                    new
                    {
                        path = emptyIconLnk,
                        location = "desktop",
                        mode = "companion",
                        targetPath = officialExe,
                        originalTargetPath = officialExe,
                        originalArguments = "--reuse-window",
                        originalWorkingDirectory = appDir,
                        originalIconPath = "",
                        originalIconIndex = 0,
                        appliedTargetPath = gbExe,
                        appliedArguments = companionArgs,
                    },
                    new
                    {
                        path = customIconLnk,
                        location = "desktop",
                        mode = "companion",
                        targetPath = officialExe,
                        originalTargetPath = officialExe,
                        originalArguments = "--new-window",
                        originalWorkingDirectory = appDir,
                        originalIconPath = customIcon,
                        originalIconIndex = 2,
                        appliedTargetPath = gbExe,
                        appliedArguments = companionArgs,
                    },
                    new
                    {
                        path = schema1Lnk,
                        location = "desktop",
                        targetPath = officialExe,
                        originalArguments = "--old-arg",
                        appliedArguments = "--old-arg --remote-debugging-port=0",
                    },
                },
            };

            File.WriteAllText(backupFile, JsonSerializer.Serialize(backupDoc), Encoding.UTF8);

            int exitCode = Program.RestoreBackedUpShortcutsFromFile(backupFile);
            Assert.Equal(0, exitCode);

            var restoredEmpty = ShortcutManager.InspectShortcut(emptyIconLnk, "desktop");
            Assert.NotNull(restoredEmpty);
            Assert.Equal(officialExe, restoredEmpty!.TargetPath, ignoreCase: true);
            Assert.Equal("--reuse-window", restoredEmpty.Arguments);
            Assert.Equal(appDir, restoredEmpty.WorkingDirectory, ignoreCase: true);
            Assert.Equal(string.Empty, restoredEmpty.IconPath);
            Assert.Equal(0, restoredEmpty.IconIndex);
            Assert.False(restoredEmpty.IsCompanionLaunch);

            var restoredCustom = ShortcutManager.InspectShortcut(customIconLnk, "desktop");
            Assert.NotNull(restoredCustom);
            Assert.Equal(officialExe, restoredCustom!.TargetPath, ignoreCase: true);
            Assert.Equal("--new-window", restoredCustom.Arguments);
            Assert.Equal(appDir, restoredCustom.WorkingDirectory, ignoreCase: true);
            Assert.Equal(customIcon, restoredCustom.IconPath, ignoreCase: true);
            Assert.Equal(2, restoredCustom.IconIndex);

            var restoredSchema1 = ShortcutManager.InspectShortcut(schema1Lnk, "desktop");
            Assert.NotNull(restoredSchema1);
            Assert.Equal(officialExe, restoredSchema1!.TargetPath, ignoreCase: true);
            Assert.Equal("--old-arg", restoredSchema1.Arguments);
            Assert.Equal(customIcon, restoredSchema1.IconPath, ignoreCase: true);
            Assert.Equal(1, restoredSchema1.IconIndex);

            using var afterDoc = JsonDocument.Parse(File.ReadAllText(backupFile, Encoding.UTF8));
            Assert.Equal(2, afterDoc.RootElement.GetProperty("schema").GetInt32());
            Assert.Equal(0, afterDoc.RootElement.GetProperty("entries").GetArrayLength());
        }
        finally
        {
            try { Directory.Delete(baseTemp, recursive: true); } catch { }
        }
    }

    [Fact]
    [Trait("Category", "Win32Shortcut")]
    public void ShortcutUpdateRpc_RejectsUnsafeTargetsAndExposesCompanionMetadata()
    {
        string baseTemp = Path.Combine(Path.GetTempPath(), $"gb-helper-rpc-{Guid.NewGuid():N}");
        string appDir = Path.Combine(baseTemp, "Programs", "Antigravity");
        string gbDir = Path.Combine(baseTemp, "Programs", "GravityBox");
        Directory.CreateDirectory(appDir);
        Directory.CreateDirectory(gbDir);

        string officialExe = Path.Combine(appDir, "Antigravity.exe");
        string gbExe = Path.Combine(gbDir, "GravityBox.exe");
        string lnkPath = Path.Combine(baseTemp, "Antigravity.lnk");
        string insidersLnk = Path.Combine(baseTemp, "Antigravity - Insiders.lnk");
        File.WriteAllText(officialExe, "MZ-AG");
        File.WriteAllText(gbExe, "MZ-GB");

        try
        {
            ShortcutManager.CreateShortcut(lnkPath, officialExe, "--reuse-window", appDir);
            ShortcutManager.CreateShortcut(insidersLnk, officialExe, "", appDir);

            // 拒绝 powershell.exe / UNC / Insiders 目标
            foreach (string badTarget in new[]
            {
                @"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe",
                @"\\server\share\Antigravity.exe",
                @"C:\Programs\Antigravity - Insiders\Antigravity.exe",
            })
            {
                string badReq = JsonSerializer.Serialize(new
                {
                    id = "1",
                    method = "shortcut_update",
                    @params = new { path = lnkPath, targetPath = badTarget },
                });
                using var badResp = JsonDocument.Parse(Program.ProcessLine(badReq));
                Assert.False(badResp.RootElement.GetProperty("ok").GetBoolean());
            }

            // 拒绝修改 Insiders .lnk
            string insidersReq = JsonSerializer.Serialize(new
            {
                id = "2",
                method = "shortcut_update",
                @params = new { path = insidersLnk, targetPath = gbExe },
            });
            using (var insidersResp = JsonDocument.Parse(Program.ProcessLine(insidersReq)))
            {
                Assert.False(insidersResp.RootElement.GetProperty("ok").GetBoolean());
            }

            // 允许切换为合法 GravityBox.exe 联动目标并锁定官方图标
            string compArgs = CompanionLaunchHelper.BuildCompanionShortcutArguments(officialExe, "--reuse-window");
            string okReq = JsonSerializer.Serialize(new
            {
                id = "3",
                method = "shortcut_update",
                @params = new
                {
                    path = lnkPath,
                    targetPath = gbExe,
                    arguments = compArgs,
                    iconPath = officialExe,
                    iconIndex = 0,
                },
            });
            using (var okResp = JsonDocument.Parse(Program.ProcessLine(okReq)))
            {
                Assert.True(okResp.RootElement.GetProperty("ok").GetBoolean());
            }

            // shortcut_inspect 与 shortcut_scan 应返回新字段
            string inspectReq = JsonSerializer.Serialize(new
            {
                id = "4",
                method = "shortcut_inspect",
                @params = new { path = lnkPath, location = "desktop" },
            });
            using (var inspectResp = JsonDocument.Parse(Program.ProcessLine(inspectReq)))
            {
                Assert.True(inspectResp.RootElement.GetProperty("ok").GetBoolean());
                Assert.True(inspectResp.RootElement.GetProperty("isCompanionLaunch").GetBoolean());
                Assert.Equal(officialExe, inspectResp.RootElement.GetProperty("companionTargetPath").GetString(), ignoreCase: true);
                Assert.Equal(officialExe, inspectResp.RootElement.GetProperty("iconPath").GetString(), ignoreCase: true);
                Assert.Equal(0, inspectResp.RootElement.GetProperty("iconIndex").GetInt32());
            }

            string scanReq = JsonSerializer.Serialize(new
            {
                id = "5",
                method = "shortcut_scan",
                @params = new
                {
                    officialExePath = officialExe,
                    searchDirs = new[] { new { path = baseTemp, location = "desktop" } },
                },
            });
            using (var scanResp = JsonDocument.Parse(Program.ProcessLine(scanReq)))
            {
                var arr = scanResp.RootElement.GetProperty("shortcuts");
                Assert.Equal(1, arr.GetArrayLength());
                Assert.True(arr[0].GetProperty("isCompanionLaunch").GetBoolean());
                Assert.Equal(officialExe, arr[0].GetProperty("companionTargetPath").GetString(), ignoreCase: true);
            }
        }
        finally
        {
            try { Directory.Delete(baseTemp, recursive: true); } catch { }
        }
    }
}
