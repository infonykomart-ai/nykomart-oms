using System.Text.Json;
using NYKOMART.Tracker.Core.Models;
using NYKOMART.Tracker.Core.Rules;
using Xunit;

namespace NYKOMART.Tracker.Tests;

public class ActivityRulesTests
{
    [Fact]
    public void PathPolicy_normalizes_and_blocks_system_folders()
    {
        Assert.Equal(@"D:\Work\Orders", PathPolicy.Normalize("D:/Work/Orders/"));
        Assert.True(PathPolicy.IsSafeApprovedFolder(@"D:\Work\Orders"));
        Assert.False(PathPolicy.IsSafeApprovedFolder(@"C:\Windows\System32"));
        Assert.False(PathPolicy.IsSafeApprovedFolder(@"C:\Program Files\App"));
        Assert.False(PathPolicy.IsSafeApprovedFolder(@"C:\Users\me\AppData\Roaming"));
        Assert.False(PathPolicy.IsSafeApprovedFolder(@"C:\Users\me\Chrome\Default"));
        Assert.False(PathPolicy.IsSafeApprovedFolder(@"D:\"));
        Assert.False(PathPolicy.IsSafeApprovedFolder("relative\\folder"));
    }

    [Fact]
    public void PathPolicy_requires_path_inside_approved_folder_boundary()
    {
        Assert.True(PathPolicy.IsInsideApprovedFolder(@"D:\Work\Orders\a.xlsx", @"D:\Work\Orders"));
        Assert.True(PathPolicy.IsInsideApprovedFolder(@"d:\work\orders\sub\b.xlsx", @"D:\Work\Orders"));
        Assert.False(PathPolicy.IsInsideApprovedFolder(@"D:\Work\Orders2\a.xlsx", @"D:\Work\Orders"));
        Assert.False(PathPolicy.IsInsideApprovedFolder(@"D:\Work\Other\a.xlsx", @"D:\Work\Orders"));
    }

    [Fact]
    public void PathPolicy_matches_only_approved_applications()
    {
        var apps = new[]
        {
            new ApprovedApplication("1", "Microsoft Excel", "excel.exe"),
            new ApprovedApplication("2", "Photoshop", "Photoshop"),
        };
        Assert.True(PathPolicy.IsApprovedApplication("EXCEL.EXE", apps));
        Assert.True(PathPolicy.IsApprovedApplication("excel", apps));
        Assert.True(PathPolicy.IsApprovedApplication("photoshop.exe", apps));
        Assert.False(PathPolicy.IsApprovedApplication("chrome.exe", apps));
        Assert.False(PathPolicy.IsApprovedApplication("", apps));
    }

    [Fact]
    public void Website_domain_keeps_only_the_host_name()
    {
        Assert.Equal("pinterest.com", WebsiteDomainRules.ExtractHost("https://www.pinterest.com/pin/12345/?utm_source=x"));
        Assert.Equal("instagram.com", WebsiteDomainRules.ExtractHost("instagram.com/nykomart"));
        Assert.Equal("google.com", WebsiteDomainRules.ExtractHost("http://google.com/search?q=secret"));
        Assert.Null(WebsiteDomainRules.ExtractHost("chrome://settings"));
        Assert.Null(WebsiteDomainRules.ExtractHost("file:///C:/Users/me/doc.pdf"));
        Assert.Null(WebsiteDomainRules.ExtractHost("localhost:3000"));
        Assert.Null(WebsiteDomainRules.ExtractHost("192.168.1.5/admin"));
        Assert.Null(WebsiteDomainRules.ExtractHost("some search words here"));
        Assert.Null(WebsiteDomainRules.ExtractHost(""));
        Assert.True(WebsiteDomainRules.IsBrowserExecutable("CHROME.EXE"));
        Assert.False(WebsiteDomainRules.IsBrowserExecutable("excel.exe"));
    }

    [Fact]
    public void Sku_rules_extract_codes_from_folder_and_file_names()
    {
        Assert.Equal(new[] { "CJ-24" }, SkuRules.Extract("CJ-24 Listing Photos"));
        Assert.Equal(new[] { "ST-39B" }, SkuRules.Extract("st-39b_main.jpg"));
        Assert.Equal(new[] { "OCT-01" }, SkuRules.Extract("OCT-01"));
        Assert.Empty(SkuRules.Extract("Oct-12"));
        Assert.Empty(SkuRules.Extract("Photo 1 and 2 photos"));
        Assert.Equal("CJ-24,ST-39B", SkuRules.ExtractJoined("CJ-24 folder", "sub", "ST-39B.jpg"));
        Assert.Null(SkuRules.ExtractJoined("Orders", "2026", "sheet.xlsx"));
    }

    [Fact]
    public void Idle_and_duration_rules_do_not_count_idle_or_negative_time()
    {
        Assert.False(ActivityRules.IsIdle(TimeSpan.FromSeconds(299), 300));
        Assert.True(ActivityRules.IsIdle(TimeSpan.FromSeconds(300), 300));
        Assert.Equal(0, ActivityRules.DurationSeconds(DateTimeOffset.UtcNow, DateTimeOffset.UtcNow.AddSeconds(-5)));
        Assert.Equal(90, ActivityRules.DurationSeconds(DateTimeOffset.UtcNow, DateTimeOffset.UtcNow.AddSeconds(90)));
        Assert.Equal(86_400, ActivityRules.DurationSeconds(DateTimeOffset.UtcNow, DateTimeOffset.UtcNow.AddDays(3)));
    }

    [Fact]
    public void Heartbeat_staleness_detects_missing_or_old_heartbeat()
    {
        var now = DateTimeOffset.UtcNow;
        Assert.True(ActivityRules.IsHeartbeatStale(null, now, 60));
        Assert.False(ActivityRules.IsHeartbeatStale(now.AddSeconds(-120), now, 60));
        Assert.True(ActivityRules.IsHeartbeatStale(now.AddMinutes(-5), now, 60));
    }

    [Fact]
    public void Tracker_config_contract_reads_server_camelCase_json()
    {
        const string json = """
        {
          "employee": { "id": "e1", "name": "Asha", "companyId": "c1" },
          "device": { "id": "d1", "name": "PC-1", "type": "office", "status": "active", "trackingState": "active", "appVersion": null },
          "consent": { "granted": true, "version": "2026-12-15", "consentedAt": "2026-12-15T10:00:00Z" },
          "policy": { "idleThresholdSeconds": 300, "heartbeatSeconds": 60, "foregroundCheckSeconds": 15, "syncIntervalSeconds": 60, "pauseAllowed": true, "active": true },
          "folders": [ { "id": "f1", "displayName": "Orders", "path": "D:\\Work\\Orders", "projectId": null, "deviceId": null } ],
          "applications": [ { "id": "a1", "name": "Microsoft Excel", "executable": "excel.exe" } ],
          "folderRequests": []
        }
        """;
        var cfg = JsonSerializer.Deserialize<TrackerConfig>(json, new JsonSerializerOptions(JsonSerializerDefaults.Web));
        Assert.NotNull(cfg);
        Assert.Equal("Asha", cfg!.Employee.Name);
        Assert.True(cfg.Consent.Granted);
        Assert.Equal(300, cfg.Policy.IdleThresholdSeconds);
        Assert.Single(cfg.Folders);
        Assert.Equal("excel.exe", cfg.Applications[0].Executable);
    }

    [Fact]
    public void Update_rules_compare_versions_and_require_minimum()
    {
        Assert.True(UpdateRules.IsNewerVersion(new Version(1, 0, 0), new Version(1, 0, 1)));
        Assert.False(UpdateRules.IsNewerVersion(new Version(1, 0, 1), new Version(1, 0, 1)));
        Assert.False(UpdateRules.IsNewerVersion(new Version(1, 0, 2), new Version(1, 0, 1)));

        var latest = UpdateRules.Build("1.1.0", "1.0.5", "https://example.invalid/setup.exe", new string('a', 64));
        Assert.Equal(new Version(1, 1, 0), latest.Latest);
        Assert.True(UpdateRules.IsUpdateRequired(new Version(1, 0, 0), latest.Latest, latest.MinRequired, latest.Mandatory));
        Assert.False(UpdateRules.IsUpdateRequired(new Version(1, 0, 9), latest.Latest, latest.MinRequired, latest.Mandatory));
        Assert.False(UpdateRules.IsUpdateRequired(new Version(1, 1, 0), latest.Latest, latest.MinRequired, latest.Mandatory));

        var optional = UpdateRules.Build("1.1.0", null, "https://example.invalid/setup.exe", new string('b', 64));
        Assert.False(UpdateRules.IsUpdateRequired(new Version(1, 0, 0), optional.Latest, optional.MinRequired, optional.Mandatory));
    }

    [Fact]
    public void Update_rules_parse_versions_and_check_sha256_text()
    {
        Assert.Equal(new Version(1, 0, 1), UpdateRules.ParseVersion("v1.0.1"));
        Assert.Equal(new Version(0, 0, 0, 0), UpdateRules.ParseVersion("not-a-version"));
        Assert.Equal(new Version(0, 0, 0, 0), UpdateRules.ParseVersion(null));
        Assert.True(UpdateRules.IsSha256Hex(new string('a', 64)));
        Assert.True(UpdateRules.IsSha256Hex(new string('A', 64)));
        Assert.False(UpdateRules.IsSha256Hex("abc"));
        Assert.False(UpdateRules.IsSha256Hex(new string('g', 64)));
        Assert.False(UpdateRules.IsSha256Hex(null));
    }

    [Fact]
    public void Sync_response_contract_reads_rejected_interval_uuids()
    {
        const string json = """
        {
          "ok": true,
          "serverTime": "2026-12-15T10:00:00Z",
          "acceptedEventUuids": ["e1"],
          "rejected": [ { "eventUuid": "e2", "error": "Event is too old." } ],
          "acceptedIntervalUuids": ["i1"],
          "rejectedIntervals": [ { "intervalUuid": "i2", "error": "endAt is before startAt." } ]
        }
        """;
        var res = JsonSerializer.Deserialize<SyncResponse>(json, new JsonSerializerOptions(JsonSerializerDefaults.Web));
        Assert.NotNull(res);
        Assert.Equal("e1", res!.AcceptedEventUuids[0]);
        Assert.Equal("e2", res.Rejected[0].EventUuid);
        Assert.Equal("i2", res.RejectedIntervals![0].IntervalUuid);
    }
}
