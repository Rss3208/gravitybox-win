using System;
using System.IO;
using System.Text.Json.Nodes;
using System.Threading;
using System.Threading.Tasks;
using GravityBox.App.Core;
using GravityBox.App.ViewModels;
using Xunit;

namespace GravityBox.Tests.ViewModelTests;

[Trait("Category", "Settings")]
public sealed class SettingsTests : IDisposable
{
    private readonly string _tempRoot;

    public SettingsTests()
    {
        _tempRoot = Path.Combine(Path.GetTempPath(), $"gb-settings-test-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempRoot);
    }

    public void Dispose()
    {
        try
        {
            if (Directory.Exists(_tempRoot)) Directory.Delete(_tempRoot, recursive: true);
        }
        catch { }
    }

    private sealed class FakeSettingsBridge : IBackendBridge
    {
        public string? LastLanguageSet { get; private set; }
        public bool SmartClearCalled { get; private set; }
        public string? RestoredSnapshotId { get; private set; }
        public bool RevalueApplied { get; private set; }
        public bool RevalueRolledBack { get; private set; }
        public bool ShortcutApplied { get; private set; }
        public bool ShortcutRestored { get; private set; }

        public string StateDir => string.Empty;
        public string PipeName => "stub";
        public bool IsOwnedProcessRunning => true;
        public int? OwnedPid => 100;
        public string? PreferredLocale { get; set; } = "zh-Hans";
        public event Action<string>? OnExit { add { } remove { } }
        public Task LaunchAsync(CancellationToken cancellationToken = default) => Task.CompletedTask;
        public Task StopAsync(CancellationToken cancellationToken = default) => Task.CompletedTask;
        public ValueTask DisposeAsync() => ValueTask.CompletedTask;

        public Task<JsonObject> SendAsync(string command, JsonObject? parameters = null, TimeSpan? timeout = null, CancellationToken cancellationToken = default)
        {
            switch (command)
            {
                case "language_set":
                    LastLanguageSet = parameters?["language"].AsString();
                    return Task.FromResult(new JsonObject { ["ok"] = true });
                case "maintenance_scan":
                    return Task.FromResult(new JsonObject { ["ok"] = true, ["runtimeBytes"] = 1024, ["logsBytes"] = 2048, ["protectedBytes"] = 4096 });
                case "maintenance_history":
                    return Task.FromResult(new JsonObject
                    {
                        ["ok"] = true,
                        ["snapshots"] = new JsonArray { new JsonObject { ["id"] = "snap-maint-1" } },
                    });
                case "maintenance_smart_clear":
                    SmartClearCalled = true;
                    return Task.FromResult(new JsonObject { ["ok"] = true });
                case "maintenance_restore":
                    RestoredSnapshotId = parameters?["snapshotId"].AsString();
                    return Task.FromResult(new JsonObject { ["ok"] = true });
                case "api_pricing_revalue_preview":
                    return Task.FromResult(new JsonObject
                    {
                        ["ok"] = true,
                        ["preview"] = new JsonObject { ["previewId"] = "rev-1", ["before"] = 1.0, ["after"] = 2.0 },
                    });
                case "api_pricing_revalue":
                    RevalueApplied = true;
                    return Task.FromResult(new JsonObject { ["ok"] = true });
                case "api_pricing_revalue_rollback":
                    RevalueRolledBack = true;
                    return Task.FromResult(new JsonObject { ["ok"] = true });
                case "shortcut_scan":
                    return Task.FromResult(new JsonObject
                    {
                        ["ok"] = true,
                        ["shortcuts"] = new JsonArray
                        {
                            new JsonObject { ["path"] = "Desktop\\Antigravity.lnk", ["location"] = "desktop", ["name"] = "Antigravity", ["hasDebugPort"] = false, ["hasBackup"] = false },
                        },
                    });
                case "shortcut_apply":
                    ShortcutApplied = true;
                    return Task.FromResult(new JsonObject { ["ok"] = true });
                case "shortcut_restore":
                    ShortcutRestored = true;
                    return Task.FromResult(new JsonObject { ["ok"] = true });
                default:
                    return Task.FromResult(new JsonObject { ["ok"] = true });
            }
        }
    }

    [Fact]
    public async Task SettingsViewModel_CoversLanguage_Maintenance_Revalue_AndShortcuts()
    {
        string repoRoot = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "..", "..", "..", ".."));
        var config = new ConfigurationStore(_tempRoot);
        var l10n = new L10nService(Path.Combine(repoRoot, "assets", "i18n"));
        using var lifecycle = new LifecycleSyncService();
        var bridge = new FakeSettingsBridge();
        var vm = new SettingsViewModel(bridge, config, l10n, lifecycle);

        await vm.SetLanguageAsync("en");
        Assert.Equal("en", bridge.LastLanguageSet);
        Assert.Equal("en", l10n.ResolvedLocale);

        await vm.ScanMaintenanceAsync();
        Assert.True(vm.HasRestorePoint);
        Assert.Equal("snap-maint-1", vm.LatestSnapshotId);
        await vm.RunSmartClearAsync();
        Assert.True(bridge.SmartClearCalled);
        await vm.RestoreLatestSnapshotAsync();
        Assert.Equal("snap-maint-1", bridge.RestoredSnapshotId);

        await vm.PreviewRevalueAsync();
        Assert.Equal("rev-1", vm.RevaluePreviewId);
        await vm.ApplyRevalueAsync();
        Assert.True(bridge.RevalueApplied);
        await vm.RollbackRevalueAsync();
        Assert.True(bridge.RevalueRolledBack);

        await vm.ScanShortcutsAsync();
        Assert.Single(vm.Shortcuts);
        await vm.ApplyAllShortcutsAsync();
        Assert.True(bridge.ShortcutApplied);
        await vm.RestoreAllShortcutsAsync();
        Assert.True(bridge.ShortcutRestored);

        vm.SelectQuotaRefreshMinutes(15);
        Assert.Equal(15, config.Value.QuotaRefreshMinutes);
    }

    [Fact]
    public async Task SettingsViewModel_ParsesCanonicalMaintenanceScanBuckets()
    {
        string repoRoot = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "..", "..", "..", ".."));
        var config = new ConfigurationStore(_tempRoot);
        var l10n = new L10nService(Path.Combine(repoRoot, "assets", "i18n"));
        using var lifecycle = new LifecycleSyncService();
        var vm = new SettingsViewModel(new CanonicalSettingsBridge(), config, l10n, lifecycle);

        await vm.RefreshAsync();

        Assert.Equal(2_500_000, vm.RuntimeCacheBytes);
        Assert.Equal(1_200_000, vm.LogsBytes);
        Assert.Equal(8_000_000, vm.ProtectedBytes);
        Assert.Contains("2.5 MB", vm.RuntimeCacheSizeText);
        Assert.Single(vm.Shortcuts);
    }

    private sealed class CanonicalSettingsBridge : IBackendBridge
    {
        public string StateDir => string.Empty;
        public string PipeName => "stub";
        public bool IsOwnedProcessRunning => true;
        public int? OwnedPid => 104;
        public string? PreferredLocale { get; set; } = "zh-Hans";
        public event Action<string>? OnExit { add { } remove { } }
        public Task LaunchAsync(CancellationToken cancellationToken = default) => Task.CompletedTask;
        public Task StopAsync(CancellationToken cancellationToken = default) => Task.CompletedTask;
        public ValueTask DisposeAsync() => ValueTask.CompletedTask;

        public Task<JsonObject> SendAsync(string command, JsonObject? parameters = null, TimeSpan? timeout = null, CancellationToken cancellationToken = default)
        {
            return Task.FromResult<JsonObject>(command switch
            {
                "maintenance_scan" => new JsonObject
                {
                    ["ok"] = true,
                    ["buckets"] = new JsonObject
                    {
                        ["runtimeCache"] = new JsonObject { ["bytes"] = 2_500_000 },
                        ["historyLogs"] = new JsonObject { ["bytes"] = 1_200_000 },
                    },
                    ["protectedBytes"] = 8_000_000,
                },
                "maintenance_history" => new JsonObject { ["ok"] = true, ["snapshots"] = new JsonArray() },
                "pricing_sync_status" => new JsonObject { ["ok"] = true, ["status"] = new JsonObject { ["message"] = "已同步" } },
                "shortcut_scan" => new JsonObject
                {
                    ["ok"] = true,
                    ["shortcuts"] = new JsonArray
                    {
                        new JsonObject { ["path"] = "Desktop\\Antigravity.lnk", ["location"] = "desktop", ["name"] = "Antigravity", ["hasDebugPort"] = true, ["hasBackup"] = true },
                    },
                },
                _ => new JsonObject { ["ok"] = true },
            });
        }
    }

    [Fact]
    public async Task SettingsViewModel_FollowAntigravityLaunch_CoversEnableDisableRollbackRestoreAndDrift()
    {
        string repoRoot = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "..", "..", "..", ".."));
        var config = new ConfigurationStore(_tempRoot);
        var l10n = new L10nService(Path.Combine(repoRoot, "assets", "i18n"));
        using var lifecycle = new LifecycleSyncService();
        var bridge = new CompanionSettingsBridge();
        string fakeGbExe = @"C:\Programs\GravityBox\GravityBox.exe";
        var vm = new SettingsViewModel(bridge, config, l10n, lifecycle, companionExePath: fakeGbExe);

        // 1. 开启联动自启：发送 mode=companion + companionExePath，并持久化
        bridge.ModeToReport = "companion";
        await vm.SetFollowAntigravityLaunchAsync(true);
        Assert.Equal("companion", bridge.LastApplyMode);
        Assert.Equal(fakeGbExe, bridge.LastApplyCompanionExePath);
        Assert.Equal(fakeGbExe, bridge.LastScanCompanionExePath);
        Assert.True(vm.FollowAntigravityLaunch);
        Assert.True(config.Value.FollowAntigravityLaunch);
        Assert.Null(vm.ErrorBanner);
        Assert.Equal("联动自启", vm.Shortcuts[0].ModeDisplayText);
        Assert.Contains("1 个联动自启", vm.ShortcutsSummaryText);

        // 2. 漂移检测：companionExeStale 或 hostResetDetected 提示重新同步
        bridge.StaleToReport = true;
        await vm.ScanShortcutsAsync();
        Assert.Equal("需重新同步", vm.Shortcuts[0].ModeDisplayText);
        Assert.Contains("重新同步", vm.ShortcutsSummaryText);
        bridge.StaleToReport = false;

        bridge.HostResetToReport = true;
        bridge.ModeToReport = "official";
        await vm.ScanShortcutsAsync();
        Assert.Equal("需重新同步", vm.Shortcuts[0].ModeDisplayText);
        Assert.Contains("重新同步", vm.ShortcutsSummaryText);
        bridge.HostResetToReport = false;

        // 3. 关闭联动开关：平滑退回 debug-port
        bridge.ModeToReport = "debug-port";
        await vm.SetFollowAntigravityLaunchAsync(false);
        Assert.Equal("debug-port", bridge.LastApplyMode);
        Assert.False(vm.FollowAntigravityLaunch);
        Assert.False(config.Value.FollowAntigravityLaunch);

        // 4. 0 快捷方式匹配时回滚开关并给出 ErrorBanner
        bridge.UpdatedCountToReturn = 0;
        bridge.SkippedCountToReturn = 0;
        await vm.SetFollowAntigravityLaunchAsync(true);
        Assert.False(vm.FollowAntigravityLaunch);
        Assert.False(config.Value.FollowAntigravityLaunch);
        Assert.False(string.IsNullOrWhiteSpace(vm.ErrorBanner));

        // 5. 还原全部时同步复位 FollowAntigravityLaunch
        bridge.UpdatedCountToReturn = 1;
        bridge.ModeToReport = "companion";
        await vm.SetFollowAntigravityLaunchAsync(true);
        Assert.True(vm.FollowAntigravityLaunch);

        bridge.ModeToReport = "official";
        await vm.RestoreAllShortcutsAsync();
        Assert.False(vm.FollowAntigravityLaunch);
        Assert.False(config.Value.FollowAntigravityLaunch);
    }

    private sealed class CompanionSettingsBridge : IBackendBridge
    {
        public string? LastScanCompanionExePath { get; private set; }
        public string? LastApplyMode { get; private set; }
        public string? LastApplyCompanionExePath { get; private set; }
        public string ModeToReport { get; set; } = "official";
        public bool StaleToReport { get; set; }
        public bool HostResetToReport { get; set; }
        public int UpdatedCountToReturn { get; set; } = 1;
        public int SkippedCountToReturn { get; set; }

        public string StateDir => string.Empty;
        public string PipeName => "stub";
        public bool IsOwnedProcessRunning => true;
        public int? OwnedPid => 105;
        public string? PreferredLocale { get; set; } = "zh-Hans";
        public event Action<string>? OnExit { add { } remove { } }
        public Task LaunchAsync(CancellationToken cancellationToken = default) => Task.CompletedTask;
        public Task StopAsync(CancellationToken cancellationToken = default) => Task.CompletedTask;
        public ValueTask DisposeAsync() => ValueTask.CompletedTask;

        public Task<JsonObject> SendAsync(string command, JsonObject? parameters = null, TimeSpan? timeout = null, CancellationToken cancellationToken = default)
        {
            switch (command)
            {
                case "shortcut_scan":
                    LastScanCompanionExePath = parameters?["companionExePath"].AsString();
                    return Task.FromResult(new JsonObject
                    {
                        ["ok"] = true,
                        ["shortcuts"] = new JsonArray
                        {
                            new JsonObject
                            {
                                ["path"] = @"Desktop\Antigravity.lnk",
                                ["location"] = "desktop",
                                ["name"] = "Antigravity",
                                ["targetPath"] = @"C:\Programs\Antigravity\Antigravity.exe",
                                ["arguments"] = "--reuse-window",
                                ["hasDebugPort"] = ModeToReport == "debug-port",
                                ["hasBackup"] = ModeToReport != "official" || HostResetToReport,
                                ["mode"] = ModeToReport,
                                ["isCompanionLaunch"] = ModeToReport == "companion",
                                ["companionExeStale"] = StaleToReport,
                                ["hostResetDetected"] = HostResetToReport,
                            },
                        },
                    });
                case "shortcut_apply":
                    LastApplyMode = parameters?["mode"].AsString();
                    LastApplyCompanionExePath = parameters?["companionExePath"].AsString();
                    var updated = new JsonArray();
                    for (int i = 0; i < UpdatedCountToReturn; i++) updated.Add(@"Desktop\Antigravity.lnk");
                    var skipped = new JsonArray();
                    for (int i = 0; i < SkippedCountToReturn; i++) skipped.Add(@"Desktop\Antigravity.lnk");
                    return Task.FromResult(new JsonObject
                    {
                        ["ok"] = true,
                        ["updated"] = updated,
                        ["skipped"] = skipped,
                        ["failed"] = new JsonArray(),
                    });
                case "shortcut_restore":
                    return Task.FromResult(new JsonObject
                    {
                        ["ok"] = true,
                        ["restored"] = new JsonArray { @"Desktop\Antigravity.lnk" },
                        ["skipped"] = new JsonArray(),
                        ["failed"] = new JsonArray(),
                    });
                default:
                    return Task.FromResult(new JsonObject { ["ok"] = true });
            }
        }
    }
}
