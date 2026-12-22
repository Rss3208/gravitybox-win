using System;
using System.Diagnostics;
using System.IO;
using System.Threading.Tasks;
using GravityBox.App.Core;
using Microsoft.Win32;
using Xunit;

namespace GravityBox.Tests.CoreTests;

[Trait("Category", "LifecycleSync")]
public sealed class LifecycleSyncTests
{
    private sealed class FakeLifecycleHost : ILifecycleHostAdapter
    {
        public bool Running { get; set; }
        public bool DebugPortReady { get; set; }
        public bool CloseCausesExit { get; set; } = true;
        public int CloseCalls { get; private set; }
        public int LaunchCalls { get; private set; }

        public bool IsAntigravityRunning(string officialExePath) => Running;
        public bool HasActiveDebugPort(string profileDir) => Running && DebugPortReady;

        public int CloseAntigravityGracefully(string officialExePath)
        {
            CloseCalls++;
            if (CloseCausesExit)
            {
                Running = false;
                DebugPortReady = false;
            }
            return 1;
        }

        public bool LaunchAntigravityWithDebugPort(string officialExePath)
        {
            LaunchCalls++;
            Running = true;
            DebugPortReady = true;
            return true;
        }
    }

    [Fact]
    public async Task SafeRelaunch_TimesOutGracefully_WithoutForceKill()
    {
        var host = new FakeLifecycleHost { Running = true, DebugPortReady = false, CloseCausesExit = false };
        using var svc = new LifecycleSyncService(host)
        {
            GraceWaitTimeout = TimeSpan.FromMilliseconds(120),
            PollInterval = TimeSpan.FromMilliseconds(20),
            PostExitBuffer = TimeSpan.FromMilliseconds(10),
        };

        var result = await svc.SafeRelaunchAsync(@"C:\Users\demo\AppData\Local\Programs\Antigravity\Antigravity.exe", @"C:\Users\demo\AppData\Roaming\Antigravity");

        Assert.False(result.Ok);
        Assert.True(result.TimedOut);
        Assert.Equal(1, host.CloseCalls);
        Assert.Equal(0, host.LaunchCalls);
        Assert.True(host.Running);
        Assert.True(svc.IsAutoQuitSuppressed);
    }

    [Fact]
    public async Task SafeRelaunch_ClosesAndRelaunchesWithDebugPort()
    {
        var host = new FakeLifecycleHost { Running = true, DebugPortReady = false, CloseCausesExit = true };
        using var svc = new LifecycleSyncService(host)
        {
            GraceWaitTimeout = TimeSpan.FromMilliseconds(200),
            PollInterval = TimeSpan.FromMilliseconds(20),
            PostExitBuffer = TimeSpan.FromMilliseconds(10),
        };

        var result = await svc.OpenAntigravityAsync(@"C:\Users\demo\AppData\Local\Programs\Antigravity\Antigravity.exe", @"C:\Users\demo\AppData\Roaming\Antigravity");

        Assert.True(result.Ok);
        Assert.False(result.TimedOut);
        Assert.Equal(1, host.CloseCalls);
        Assert.Equal(1, host.LaunchCalls);
        Assert.True(host.DebugPortReady);
    }

    [Fact]
    public async Task LifecycleSync_SuppressesAutoExitDuringRelaunch_AndFiresWhenExitedNormally()
    {
        var host = new FakeLifecycleHost { Running = true, DebugPortReady = true };
        using var svc = new LifecycleSyncService(host);
        int exitFired = 0;
        svc.AutoExitRequested += () => exitFired++;

        await svc.CheckLifecycleSyncTickAsync("Antigravity.exe", syncEnabled: true);
        svc.SuppressLifecycleAutoQuit(TimeSpan.FromSeconds(5));
        host.Running = false;
        await svc.CheckLifecycleSyncTickAsync("Antigravity.exe", syncEnabled: true);
        Assert.Equal(0, exitFired);

        // Clear suppression by creating a fresh service without suppression
        using var svc2 = new LifecycleSyncService(host);
        int exitFired2 = 0;
        svc2.AutoExitRequested += () => exitFired2++;
        host.Running = true;
        await svc2.CheckLifecycleSyncTickAsync("Antigravity.exe", syncEnabled: true);
        host.Running = false;
        await svc2.CheckLifecycleSyncTickAsync("Antigravity.exe", syncEnabled: true);
        Assert.Equal(1, exitFired2);
    }

    [Fact]
    public void LaunchAtLogin_WritesAndDeletesHkcuRunWithoutUac()
    {
        string testSubKey = $@"Software\GravityBoxTest\Run-{Guid.NewGuid():N}";
        try
        {
            using var svc = new LifecycleSyncService(new FakeLifecycleHost(), testSubKey);
            Assert.False(svc.IsLaunchAtLoginEnabled());

            svc.SetLaunchAtLogin(true, @"C:\Users\demo\AppData\Local\Programs\GravityBox\GravityBox.exe");
            Assert.True(svc.IsLaunchAtLoginEnabled());

            using (var key = Registry.CurrentUser.OpenSubKey(testSubKey, writable: false))
            {
                string? val = key?.GetValue(LifecycleSyncService.RunValueName) as string;
                Assert.Contains("--minimized", val);
            }

            svc.SetLaunchAtLogin(false);
            Assert.False(svc.IsLaunchAtLoginEnabled());
        }
        finally
        {
            try { Registry.CurrentUser.DeleteSubKeyTree($@"Software\GravityBoxTest", throwOnMissingSubKey: false); } catch { }
        }
    }

    [Fact]
    public void CompanionLauncher_LaunchesOfficialExeWithDroppedCjkArgsAndRejectsUnsafeTargets()
    {
        string baseTemp = Path.Combine(Path.GetTempPath(), $"gb-companion-launch-{Guid.NewGuid():N}");
        string appDir = Path.Combine(baseTemp, "Antigravity");
        string insidersDir = Path.Combine(baseTemp, "Antigravity - Insiders");
        Directory.CreateDirectory(appDir);
        Directory.CreateDirectory(insidersDir);

        string officialExe = Path.Combine(appDir, "Antigravity.exe");
        string fakeCmd = Path.Combine(appDir, "cmd.exe");
        string insidersExe = Path.Combine(insidersDir, "Antigravity.exe");
        File.WriteAllText(officialExe, "MZ-AG");
        File.WriteAllText(fakeCmd, "MZ-CMD");
        File.WriteAllText(insidersExe, "MZ-INS");

        try
        {
            // 非联动参数不触发启动
            ProcessStartInfo? captured = null;
            var ignored = CompanionLauncher.TryHandleCompanionLaunch(
                new[] { "--minimized" },
                processStarter: psi => { captured = psi; return true; });
            Assert.False(ignored.Handled);
            Assert.False(ignored.AntigravityLaunched);
            Assert.Null(captured);

            // 正常联动启动：含空格与中文的拖放目录参数完整透传，UseShellExecute=false，并自动补调试端口
            var ok = CompanionLauncher.TryHandleCompanionLaunch(
                new[]
                {
                    "--launch-antigravity",
                    "--target",
                    officialExe,
                    "--",
                    "--reuse-window",
                    @"D:\工作 目录\My Repo 空格",
                },
                configuredLanguage: "zh-Hans",
                processStarter: psi => { captured = psi; return true; });

            Assert.True(ok.Handled);
            Assert.True(ok.AntigravityLaunched);
            Assert.Null(ok.ErrorMessage);
            Assert.NotNull(captured);
            Assert.False(captured!.UseShellExecute);
            Assert.Equal(officialExe, captured.FileName, ignoreCase: true);
            Assert.Equal(appDir, captured.WorkingDirectory, ignoreCase: true);
            Assert.Equal(
                new[] { "--reuse-window", @"D:\工作 目录\My Repo 空格", "--remote-debugging-port=0" },
                captured.ArgumentList);

            // 省略 --target 时回退到 configuredCustomPath
            captured = null;
            var fallback = CompanionLauncher.TryHandleCompanionLaunch(
                new[] { "--launch-antigravity", "--" },
                configuredCustomPath: officialExe,
                processStarter: psi => { captured = psi; return true; });
            Assert.True(fallback.AntigravityLaunched);
            Assert.Equal(officialExe, captured!.FileName, ignoreCase: true);

            // 非法显式目标（cmd.exe / Insiders / UNC / 不存在的路径）必须拒绝，且不得回退到官方路径
            foreach (string badTarget in new[]
            {
                fakeCmd,
                insidersExe,
                @"\\server\share\Antigravity.exe",
                Path.Combine(baseTemp, "missing", "Antigravity.exe"),
            })
            {
                captured = null;
                var rejected = CompanionLauncher.TryHandleCompanionLaunch(
                    new[] { "--launch-antigravity", "--target", badTarget, "--" },
                    configuredCustomPath: officialExe,
                    configuredLanguage: "en",
                    processStarter: psi => { captured = psi; return true; });
                Assert.True(rejected.Handled);
                Assert.False(rejected.AntigravityLaunched);
                Assert.Null(captured);
                Assert.False(string.IsNullOrWhiteSpace(rejected.ErrorMessage));
            }
        }
        finally
        {
            try { Directory.Delete(baseTemp, recursive: true); } catch { }
        }
    }

    [Fact]
    public async Task CompanionLauncher_SuppressesAutoQuitDuring15sStartupGracePeriod()
    {
        var host = new FakeLifecycleHost { Running = false, DebugPortReady = false };
        using var svc = new LifecycleSyncService(host);
        int exitFired = 0;
        svc.AutoExitRequested += () => exitFired++;

        Assert.Equal(TimeSpan.FromSeconds(15), CompanionLauncher.StartupAutoQuitGracePeriod);
        svc.SuppressLifecycleAutoQuit(CompanionLauncher.StartupAutoQuitGracePeriod);
        Assert.True(svc.IsAutoQuitSuppressed);

        await svc.CheckLifecycleSyncTickAsync("Antigravity.exe", syncEnabled: true);
        Assert.Equal(0, exitFired);

        // Even if Antigravity briefly appears then disappears during grace period, no auto-quit fires
        host.Running = true;
        await svc.CheckLifecycleSyncTickAsync("Antigravity.exe", syncEnabled: true);
        host.Running = false;
        await svc.CheckLifecycleSyncTickAsync("Antigravity.exe", syncEnabled: true);
        Assert.Equal(0, exitFired);
    }
}
