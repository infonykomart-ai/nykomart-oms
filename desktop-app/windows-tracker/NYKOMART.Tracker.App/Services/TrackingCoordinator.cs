using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using NYKOMART.Tracker.Core.Interfaces;
using NYKOMART.Tracker.Core.Models;
using NYKOMART.Tracker.Core.Rules;
using NYKOMART.Tracker.Sync.ApiClient;
using NYKOMART.Tracker.Sync.OfflineQueue;
using NYKOMART.Tracker.Windows.FolderWatcher;
using NYKOMART.Tracker.Windows.ForegroundApp;
using NYKOMART.Tracker.Windows.IdleDetection;
using NYKOMART.Tracker.Windows.InstalledApps;

namespace NYKOMART.Tracker.App.Services;

public enum TrackerState { Stopped, Active, Paused }

/// <summary>
/// Orchestrates folder watching, approved application timing, idle/pause
/// handling, offline queueing and synchronization. Idle time is never counted
/// as active work, and open intervals are closed at the last real observation.
/// </summary>
public sealed class TrackingCoordinator : IDisposable
{
    private readonly IDesktopApiClient _api;
    private readonly IOfflineQueue _queue;
    private readonly IFolderWatcherService _folders;
    private readonly IForegroundAppDetector _foreground;
    private readonly IIdleDetector _idle;
    private readonly IInstalledAppsCollector _installedApps;
    private DateTimeOffset? _lastInventorySync;
    private readonly object _gate = new();

    private CancellationTokenSource? _loopCts;
    private Task? _idleLoop;
    private Task? _foregroundLoop;
    private Task? _heartbeatLoop;
    private Task? _syncLoop;
    private CancellationTokenSource? _notificationCts;
    private Task? _notificationLoop;
    private readonly HashSet<string> _seenNotificationIds = new();
    private readonly List<EmployeeNotification> _notifications = new();

    private DateTimeOffset? _activeStart;
    private DateTimeOffset? _idleStart;
    private ForegroundAppInfo? _currentApp;
    private string? _currentAppKey;
    private DateTimeOffset? _appStart;
    private DateTimeOffset _lastTick = DateTimeOffset.UtcNow;

    private readonly List<string> _recentActivity = new();
    private bool _disposed;

    public TrackerState State { get; private set; } = TrackerState.Stopped;
    public TrackerConfig? Config { get; private set; }
    public StoredSession? Session { get; private set; }
    public TodayActivityResponse? TodayActivity { get; private set; }
    public string SyncStatusText { get; private set; } = "Not synced yet.";
    public string? LastError { get; private set; }
    public bool RemoteBlocked { get; private set; }
    public int PendingCount => _queue.PendingEventCount + _queue.PendingIntervalCount;
    public string AppVersion => UpdateService.CurrentVersionText;
    public NotificationSettings? NotificationPrefs { get; private set; }
    public NotificationPolicy? NotificationPolicyPrefs { get; private set; }
    public string NotificationStatusText { get; private set; } = "Notifications: not connected.";

    public IReadOnlyList<string> RecentActivity
    {
        get { lock (_gate) return _recentActivity.ToList(); }
    }

    public IReadOnlyList<EmployeeNotification> Notifications
    {
        get { lock (_gate) return _notifications.ToList(); }
    }

    /// <summary>Raised from background threads; UI must marshal to its dispatcher.</summary>
    public event Action? StateChanged;

    /// <summary>Raised for each new actionable notification (background thread).</summary>
    public event Action<EmployeeNotification>? NotificationReceived;

    public TrackingCoordinator(
        IDesktopApiClient? api = null,
        IOfflineQueue? queue = null,
        IFolderWatcherService? folders = null,
        IForegroundAppDetector? foreground = null,
        IIdleDetector? idle = null,
        IInstalledAppsCollector? installedApps = null)
    {
        _api = api ?? new DesktopApiClient();
        _queue = queue ?? new SqliteEventQueue();
        _folders = folders ?? new FolderWatcherService();
        _foreground = foreground ?? new ForegroundAppDetector();
        _idle = idle ?? new IdleDetector();
        _installedApps = installedApps ?? new InstalledAppsCollector();
        _folders.ActivityDetected += OnFolderActivity;
    }

    public async Task<StoredSession> RegisterAsync(
        string baseUrl, string email, string password, string deviceName, string deviceType)
    {
        _queue.Initialize();
        var os = Environment.OSVersion.VersionString;
        var response = await _api.RegisterAsync(baseUrl.TrimEnd('/'), new RegisterRequest(
            email, password, deviceName, deviceType, os, AppVersion));
        var session = new StoredSession(
            baseUrl.TrimEnd('/'), response.DeviceId, response.DeviceToken,
            response.Employee.Id, response.Employee.Name, response.Employee.CompanyId);
        Session = session;
        Config = null;
        RemoteBlocked = false;
        LastError = null;
        SyncStatusText = "Registered. Waiting for consent.";
        StartNotificationLoop();
        Notify();
        return session;
    }

    /// <summary>Loads config for a saved session and starts tracking if consent is already granted.</summary>
    public async Task LoadSessionAsync(StoredSession session)
    {
        Session = session;
        RemoteBlocked = false;
        LastError = null;
        _api.BaseUrl = session.BaseUrl;
        _api.DeviceToken = session.DeviceToken;
        _queue.Initialize();
        StartNotificationLoop();
        try
        {
            Config = await _api.GetConfigAsync();
            SyncStatusText = "Online";
            if (Config.Consent.Granted)
            {
                // Approved applications are auto-populated from this PC.
                await SyncInventoryIfPossibleAsync(force: true);
                Config = await _api.GetConfigAsync();
            }
            if (Config.Consent.Granted && Config.Device.Status == "active" && Config.Policy.Active)
                await StartInternalAsync();
            else
                Notify();
        }
        catch (DesktopApiException ex) when (ex.StatusCode == 401 || ex.StatusCode == 403)
        {
            ApplyAuthFailure(ex);
            Notify();
        }
        catch (Exception)
        {
            SyncStatusText = "Offline — using saved credentials. Will retry.";
            LastError = null;
            Notify();
        }
    }

    public async Task AcceptConsentAsync(string consentVersion)
    {
        await _api.RecordConsentAsync(consentVersion);
        Config = await _api.GetConfigAsync();
        _lastInventorySync = null;
        await SyncInventoryIfPossibleAsync(force: true);
        Config = await _api.GetConfigAsync();
        if (Config.Policy.Active) await StartInternalAsync();
        else Notify();
    }

    public async Task RefreshConfigAsync()
    {
        try
        {
            if (Config?.Consent.Granted == true) await SyncInventoryIfPossibleAsync(force: true);
            Config = await _api.GetConfigAsync();
            Notify();
        }
        catch (DesktopApiException ex) when (ex.StatusCode == 401 || ex.StatusCode == 403)
        {
            ApplyAuthFailure(ex);
            await StopInternalAsync();
            Notify();
        }
        catch (Exception)
        {
            // Keep old config when offline.
        }
    }

    /// <summary>
    /// Splits real device revocation/unknown-token errors from a device that
    /// simply has not accepted consent yet (HTTP 403 "Device is not active").
    /// The old code called both "revoked or blocked", which scared employees
    /// on a freshly installed PC. Only revoked/unknown sets RemoteBlocked.
    /// </summary>
    private void ApplyAuthFailure(DesktopApiException ex)
    {
        var revoked = ex.StatusCode == 401 ||
            ex.Message.Contains("revoked", StringComparison.OrdinalIgnoreCase) ||
            ex.Message.Contains("unknown device", StringComparison.OrdinalIgnoreCase);
        LastError = ex.Message;
        if (revoked)
        {
            RemoteBlocked = true;
            SyncStatusText = "Device revoked or blocked. Click Sign out, then register this computer again.";
        }
        else
        {
            RemoteBlocked = false;
            SyncStatusText = "Consent pending — accept the privacy notice to activate this computer.";
        }
    }

    public async Task StartAsync()
    {
        if (Config is null) throw new InvalidOperationException("Configuration is not loaded.");
        if (!Config.Consent.Granted) throw new InvalidOperationException("Consent is required before tracking.");
        if (Config.Device.Status != "active") throw new InvalidOperationException("This device is not active. Ask an admin.");
        if (_lastInventorySync is null)
        {
            await SyncInventoryIfPossibleAsync(force: true);
            try { Config = await _api.GetConfigAsync(); } catch { /* keep cached config offline */ }
        }
        try { await _api.PauseAsync("active"); } catch (Exception) { /* offline: state change still works locally */ }
        await StartInternalAsync();
    }

    /// <summary>
    /// Sends the applications installed on this PC so OMS auto-approves them.
    /// Runs only after consent is granted. Failures are silent; the regular
    /// tracking flow keeps working.
    /// </summary>
    private async Task SyncInventoryIfPossibleAsync(bool force = false, CancellationToken ct = default)
    {
        if (Session is null || Config?.Consent.Granted != true) return;
        if (!force && _lastInventorySync is not null &&
            DateTimeOffset.UtcNow - _lastInventorySync.Value < TimeSpan.FromMinutes(5)) return;
        try
        {
            var apps = _installedApps.Collect();
            if (apps.Count == 0) return;
            var result = await _api.SyncInstalledApplicationsAsync(apps.ToList(), ct);
            _lastInventorySync = DateTimeOffset.UtcNow;
            if (result.AddedCount + result.ReactivatedCount > 0)
                SyncStatusText = $"Auto-approved {result.ApprovedCount} installed application(s).";
        }
        catch (DesktopApiException ex) when (ex.StatusCode == 401 || ex.StatusCode == 403)
        {
            // Auth/consent errors are handled by the main loops.
        }
        catch
        {
            // Offline — try again on the next inventory sync.
        }
    }

    /// <summary>Adds a work folder from this PC. New safe paths are auto-approved;
    /// a previously removed path waits for admin review.</summary>
    public async Task<FolderRequestResult> RequestWorkFolderAsync(string path, CancellationToken ct = default)
    {
        if (Session is null) throw new InvalidOperationException("Sign in first.");
        var result = await _api.RequestFolderAsync(path, ct);
        try { Config = await _api.GetConfigAsync(ct); } catch { /* next refresh loads it */ }
        SyncStatusText = result.Status == "pending"
            ? $"Folder sent for admin review: {result.DisplayName}"
            : $"Folder auto-approved: {result.DisplayName}";
        Notify();
        return result;
    }

    private Task StartInternalAsync()
    {
        lock (_gate)
        {
            if (State == TrackerState.Active) return Task.CompletedTask;
            RemoteBlocked = false;
            LastError = null;
            State = TrackerState.Active;
            var now = DateTimeOffset.UtcNow;
            var idleThreshold = Config?.Policy.IdleThresholdSeconds ?? 300;
            if (ActivityRules.IsIdle(_idle.GetIdleTime(), idleThreshold))
            {
                // Already idle at start: do not count that time as active.
                _activeStart = null;
                _idleStart = now;
                EnqueueEventLocked(new DesktopEvent(Guid.NewGuid().ToString(), "idle_start", now));
            }
            else
            {
                _activeStart = now;
                _idleStart = null;
            }
            _currentApp = null;
            _currentAppKey = null;
            _appStart = null;
            _lastTick = now;
            _folders.Start(Config?.Folders ?? new List<ApprovedFolder>());
            StartLoopsLocked();
        }
        SyncStatusText = "Tracking active";
        Notify();
        return Task.CompletedTask;
    }

    public async Task PauseAsync()
    {
        lock (_gate)
        {
            if (State != TrackerState.Active) return;
            var now = DateTimeOffset.UtcNow;
            FlushAppLocked(now);
            CloseActiveLocked(now);
            CloseIdleLocked(now);
            State = TrackerState.Paused;
            EnqueueEventLocked(new DesktopEvent(
                Guid.NewGuid().ToString(), "tracking_paused", now, Metadata: new Dictionary<string, object?> { ["source"] = "employee" }));
        }
        try { await _api.PauseAsync("paused"); } catch (Exception) { /* queued state resumes later */ }
        SyncStatusText = "Paused by employee";
        Notify();
    }

    public async Task ResumeAsync()
    {
        if (State != TrackerState.Paused) return;
        try { await _api.PauseAsync("active"); } catch (Exception) { /* offline */ }
        await StartInternalAsync();
    }

    public async Task StopAsync()
    {
        await StopInternalAsync();
        try { await _api.PauseAsync("stopped"); } catch (Exception) { /* offline */ }
        SyncStatusText = "Tracking stopped";
        Notify();
    }

    public async Task ShutdownAsync()
    {
        await StopInternalAsync();
        try
        {
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(3));
            await SyncNowAsync(cts.Token);
        }
        catch
        {
            // Queue stays on disk and syncs next launch.
        }
    }

    private Task StopInternalAsync()
    {
        CancellationTokenSource? cts;
        lock (_gate)
        {
            if (State == TrackerState.Stopped) return Task.CompletedTask;
            var now = DateTimeOffset.UtcNow;
            FlushAppLocked(now);
            CloseActiveLocked(now);
            CloseIdleLocked(now);
            State = TrackerState.Stopped;
            cts = _loopCts;
            _loopCts = null;
        }
        _folders.Stop();
        try { cts?.Cancel(); } catch { /* ignore */ }
        cts?.Dispose();
        return Task.CompletedTask;
    }

    public async Task RevokeAsync()
    {
        if (Session is null) return;
        await _api.RevokeAsync(Session.DeviceId);
        await StopInternalAsync();
        StopNotificationLoop();
        RemoteBlocked = true;
        SyncStatusText = "Device revoked. Tracking stopped.";
        Notify();
    }

    public async Task SignOutAsync()
    {
        await StopInternalAsync();
        StopNotificationLoop();
        Session = null;
        Config = null;
        TodayActivity = null;
        NotificationPrefs = null;
        NotificationPolicyPrefs = null;
        NotificationStatusText = "Notifications: not connected.";
        RemoteBlocked = false;
        LastError = null;
        _api.DeviceToken = null;
        lock (_gate) _recentActivity.Clear();
        SyncStatusText = "Signed out.";
        Notify();
    }

    public async Task RefreshTodayAsync(CancellationToken ct = default)
    {
        if (Session is null) return;
        try
        {
            TodayActivity = await _api.GetTodayActivityAsync(ct);
            Notify();
        }
        catch (DesktopApiException ex) when (ex.StatusCode == 401 || ex.StatusCode == 403)
        {
            ApplyAuthFailure(ex);
            await StopInternalAsync();
            Notify();
        }
        catch (Exception)
        {
            // Keep the last snapshot while offline.
        }
    }

    private void StartNotificationLoop()
    {
        lock (_gate)
        {
            if (_notificationLoop is not null && !_notificationLoop.IsCompleted) return;
            _notificationCts?.Cancel();
            _notificationCts = new CancellationTokenSource();
            var ct = _notificationCts.Token;
            _notificationLoop = Task.Run(() => NotificationLoopAsync(ct), ct);
        }
    }

    private void StopNotificationLoop()
    {
        CancellationTokenSource? cts;
        lock (_gate)
        {
            cts = _notificationCts;
            _notificationCts = null;
            _notificationLoop = null;
            _seenNotificationIds.Clear();
            _notifications.Clear();
        }
        try { cts?.Cancel(); } catch { /* ignore */ }
        cts?.Dispose();
    }

    /// <summary>
    /// Polls the authenticated device notification endpoint every 15 seconds.
    /// Runs independently of tracking state, so popups still arrive while the
    /// employee is in Excel or the OMS browser is minimized/closed.
    /// </summary>
    private async Task NotificationLoopAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            try
            {
                var response = await _api.GetNotificationsAsync(ct);
                var fresh = new List<EmployeeNotification>();
                var currentIds = new HashSet<string>(response.Notifications.Select(n => n.Id));
                lock (_gate)
                {
                    NotificationPrefs = response.Settings;
                    NotificationPolicyPrefs = response.Policy;
                    _notifications.Clear();
                    _notifications.AddRange(response.Notifications);
                    // Keep the seen set bounded to the current pending list.
                    _seenNotificationIds.RemoveWhere(id => !currentIds.Contains(id));
                    foreach (var n in response.Notifications)
                    {
                        if (_seenNotificationIds.Add(n.Id)) fresh.Add(n);
                    }
                }
                // The employee Desktop notifications switch controls popups;
                // an explicit admin policy can require them. Rows stay in the
                // Notification Center and the desktop Notifications tab.
                var popupsEnabled = response.Settings.DesktopEnabled ||
                    response.Policy?.DesktopNotificationsRequired == true;
                NotificationStatusText = response.Notifications.Count > 0
                    ? $"Notifications: {response.Notifications.Count} pending · checked {DateTime.Now:HH:mm:ss}{(popupsEnabled ? "" : " · popups off")}"
                    : $"Notifications: connected · checked {DateTime.Now:HH:mm:ss}{(popupsEnabled ? "" : " · popups off")}";
                Notify();

                // Cap popups per poll so a reconnect never floods the desktop.
                if (popupsEnabled)
                {
                    foreach (var n in fresh.OrderByDescending(x => x.CreatedAt).Take(3))
                    {
                        try { NotificationReceived?.Invoke(n); } catch { /* UI listener must not break polling */ }
                    }
                }
                foreach (var n in fresh)
                {
                    try { await _api.SendNotificationActionAsync(n.Id, "delivered", ct); } catch { /* retried by server state */ }
                }
                // 2026-12-24 (load) — 5s -> 15s: fewer requests to Supabase per
                // device, while popups still arrive within about 15 seconds.
                await Task.Delay(TimeSpan.FromSeconds(15), ct);
            }
            catch (OperationCanceledException) { break; }
            catch (DesktopApiException ex) when (ex.StatusCode == 401 || ex.StatusCode == 403)
            {
                NotificationStatusText = "Notifications: device blocked or revoked.";
                Notify();
                try { await Task.Delay(TimeSpan.FromSeconds(30), ct); } catch (OperationCanceledException) { break; }
            }
            catch (Exception)
            {
                NotificationStatusText = "Notifications: offline — will retry.";
                Notify();
                try { await Task.Delay(TimeSpan.FromSeconds(10), ct); } catch (OperationCanceledException) { break; }
            }
        }
    }

    public async Task RefreshNotificationsAsync()
    {
        if (Session is null) return;
        try
        {
            var response = await _api.GetNotificationsAsync();
            lock (_gate)
            {
                NotificationPrefs = response.Settings;
                NotificationPolicyPrefs = response.Policy;
                _notifications.Clear();
                _notifications.AddRange(response.Notifications);
                var currentIds = new HashSet<string>(response.Notifications.Select(n => n.Id));
                _seenNotificationIds.RemoveWhere(id => !currentIds.Contains(id));
                foreach (var n in response.Notifications) _seenNotificationIds.Add(n.Id);
            }
            NotificationStatusText = response.Notifications.Count > 0
                ? $"Notifications: {response.Notifications.Count} pending · checked {DateTime.Now:HH:mm:ss}"
                : $"Notifications: connected · checked {DateTime.Now:HH:mm:ss}";
            Notify();
        }
        catch
        {
            // Keep the last snapshot while offline.
        }
    }

    public async Task ReportNotificationActionAsync(string notificationId, string action)
    {
        try { await _api.SendNotificationActionAsync(notificationId, action); }
        catch { /* server state stays actionable and retries on reconnect */ }
    }

    private void StartLoopsLocked()
    {
        _loopCts?.Cancel();
        _loopCts = new CancellationTokenSource();
        var ct = _loopCts.Token;
        _idleLoop = Task.Run(() => IdleLoopAsync(ct), ct);
        _foregroundLoop = Task.Run(() => ForegroundLoopAsync(ct), ct);
        _heartbeatLoop = Task.Run(() => HeartbeatLoopAsync(ct), ct);
        _syncLoop = Task.Run(() => SyncLoopAsync(ct), ct);
    }

    private async Task IdleLoopAsync(CancellationToken ct)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(5));
        try
        {
            while (await timer.WaitForNextTickAsync(ct))
            {
                bool changed = false;
                bool wakeRescan = false;
                lock (_gate)
                {
                    if (State != TrackerState.Active) { _lastTick = DateTimeOffset.UtcNow; continue; }
                    var now = DateTimeOffset.UtcNow;
                    // Sleep/hibernate gap: close open spans at the last real tick.
                    if (now - _lastTick > TimeSpan.FromSeconds(30))
                    {
                        FlushAppLocked(_lastTick);
                        CloseActiveLocked(_lastTick);
                        CloseIdleLocked(_lastTick);
                        _lastTick = now;
                        changed = true;
                        wakeRescan = true;
                    }
                    _lastTick = now;

                    var threshold = Config?.Policy.IdleThresholdSeconds ?? 300;
                    var idleFor = _idle.GetIdleTime();
                    if (ActivityRules.IsIdle(idleFor, threshold))
                    {
                        if (_idleStart is null)
                        {
                            FlushAppLocked(now);
                            CloseActiveLocked(now);
                            _idleStart = now;
                            EnqueueEventLocked(new DesktopEvent(Guid.NewGuid().ToString(), "idle_start", now));
                            changed = true;
                        }
                    }
                    else if (_idleStart is not null)
                    {
                        CloseIdleLocked(now);
                        _activeStart = now;
                        _idleStart = null;
                        EnqueueEventLocked(new DesktopEvent(Guid.NewGuid().ToString(), "idle_end", now));
                        changed = true;
                    }
                    else if (_activeStart is null)
                    {
                        // Resume a new active span after a sleep gap / idle start.
                        _activeStart = now;
                        changed = true;
                    }
                }
                if (wakeRescan)
                {
                    // Recover file changes missed while the PC was asleep.
                    try { _folders.RescanAll(); } catch { /* next error rescan retries */ }
                }
                if (changed) Notify();
            }
        }
        catch (OperationCanceledException) { }
        catch (Exception ex) { LastError = "Idle loop: " + ex.Message; Notify(); }
    }

    private async Task ForegroundLoopAsync(CancellationToken ct)
    {
        try
        {
            while (!ct.IsCancellationRequested)
            {
                var seconds = Math.Max(5, Config?.Policy.ForegroundCheckSeconds ?? 15);
                await Task.Delay(TimeSpan.FromSeconds(seconds), ct);
                bool changed = false;
                lock (_gate)
                {
                    if (State != TrackerState.Active || _idleStart is not null) { _currentApp = null; _currentAppKey = null; _appStart = null; continue; }
                    var now = DateTimeOffset.UtcNow;
                    var fg = _foreground.GetForegroundApp();
                    var approved = fg is not null && PathPolicy.IsApprovedApplication(fg.ExecutableName, Config?.Applications ?? new List<ApprovedApplication>());
                    // A browser session is split by website domain, so the time
                    // spent on each site is reported separately. Only the host
                    // name is kept (never the path or page contents).
                    var newKey = approved
                        ? fg!.ExecutableName + "|" + (fg.WebsiteDomain ?? string.Empty)
                        : null;
                    if (!string.Equals(_currentAppKey, newKey, StringComparison.OrdinalIgnoreCase))
                    {
                        FlushAppLocked(now);
                        if (approved && fg is not null)
                        {
                            _currentApp = fg;
                            _currentAppKey = newKey;
                            _appStart = now;
                        }
                        changed = true;
                    }
                    else if (approved && fg is not null && _appStart is not null &&
                             now - _appStart.Value >= TimeSpan.FromSeconds(60))
                    {
                        // Send the time spent so far every minute so the OMS
                        // report shows fresh time even when the same app/site
                        // stays open for hours.
                        FlushAppLocked(now);
                        _currentApp = fg;
                        _currentAppKey = newKey;
                        _appStart = now;
                    }
                }
                if (changed) Notify();
            }
        }
        catch (OperationCanceledException) { }
        catch (Exception ex) { LastError = "App loop: " + ex.Message; Notify(); }
    }

    private async Task HeartbeatLoopAsync(CancellationToken ct)
    {
        try
        {
            while (!ct.IsCancellationRequested)
            {
                var seconds = Math.Max(15, Config?.Policy.HeartbeatSeconds ?? 60);
                await Task.Delay(TimeSpan.FromSeconds(seconds), ct);
                try
                {
                    var state = State.ToString().ToLowerInvariant();
                    var response = await _api.HeartbeatAsync(AppVersion, state, PendingCount, ct);
                    if (!RemoteBlocked)
                    {
                        SyncStatusText = $"Online — heartbeat {response.ServerTime.ToLocalTime():HH:mm:ss}";
                        LastError = null;
                        Notify();
                    }
                }
                catch (DesktopApiException ex) when (ex.StatusCode == 401 || ex.StatusCode == 403)
                {
                    ApplyAuthFailure(ex);
                    await StopInternalAsync();
                    Notify();
                    return;
                }
                catch (Exception)
                {
                    SyncStatusText = $"Offline — {PendingCount} item(s) queued locally";
                    Notify();
                }
            }
        }
        catch (OperationCanceledException) { }
    }

    private async Task SyncLoopAsync(CancellationToken ct)
    {
        try
        {
            while (!ct.IsCancellationRequested)
            {
                var seconds = Math.Max(15, Config?.Policy.SyncIntervalSeconds ?? 60);
                await Task.Delay(TimeSpan.FromSeconds(seconds), ct);
                try
                {
                    if (DateTimeOffset.UtcNow - (_lastInventorySync ?? DateTimeOffset.MinValue) > TimeSpan.FromMinutes(15))
                    {
                        await SyncInventoryIfPossibleAsync(force: true, ct);
                        try { Config = await _api.GetConfigAsync(ct); } catch { /* keep last config */ }
                    }
                    await SyncNowAsync(ct);
                }
                catch (OperationCanceledException) { throw; }
                catch { /* handled inside */ }
            }
        }
        catch (OperationCanceledException) { }
    }

    public async Task SyncNowAsync(CancellationToken ct = default)
    {
        if (Session is null) return;
        var (events, intervals) = _queue.DequeueBatch(100, 100);
        if (events.Count == 0 && intervals.Count == 0)
        {
            await RefreshTodayAsync(ct);
            return;
        }
        try
        {
            var response = await _api.SyncAsync(new SyncRequest(events, intervals, PendingCount), ct);
            var rejectedEventIds = response.Rejected.Select(r => r.EventUuid).Where(id => !string.IsNullOrWhiteSpace(id)).ToList();
            var rejectedIntervalIds = (response.RejectedIntervals ?? new List<RejectedIntervalItem>())
                .Select(r => r.IntervalUuid).Where(id => !string.IsNullOrWhiteSpace(id)).ToList();

            _queue.MarkSynced(
                response.AcceptedEventUuids.Concat(rejectedEventIds),
                response.AcceptedIntervalUuids.Concat(rejectedIntervalIds));
            SyncStatusText = $"Synced {response.ServerTime.ToLocalTime():HH:mm:ss}";
            LastError = rejectedEventIds.Count + rejectedIntervalIds.Count > 0
                ? $"{rejectedEventIds.Count + rejectedIntervalIds.Count} item(s) rejected by server."
                : null;
            Notify();
            await RefreshTodayAsync(ct);
        }
        catch (DesktopApiException ex) when (ex.StatusCode == 401 || ex.StatusCode == 403)
        {
            ApplyAuthFailure(ex);
            await StopInternalAsync();
            Notify();
        }
        catch (DesktopApiException ex)
        {
            _queue.MarkAttemptFailed(events.Select(e => e.EventUuid), intervals.Select(i => i.IntervalUuid));
            SyncStatusText = "Sync error — will retry";
            LastError = ex.Message;
            Notify();
        }
        catch (Exception)
        {
            SyncStatusText = $"Offline — {PendingCount} item(s) queued locally";
            Notify();
        }
    }

    private void OnFolderActivity(DesktopEvent evt)
    {
        lock (_gate)
        {
            if (State != TrackerState.Active || _idleStart is not null) return;
            EnqueueEventLocked(evt);
        }
        Notify();
    }

    private void FlushAppLocked(DateTimeOffset now)
    {
        if (_currentApp is null || _appStart is null) { _currentApp = null; _currentAppKey = null; _appStart = null; return; }
        var seconds = ActivityRules.DurationSeconds(_appStart.Value, now);
        if (seconds > 0)
        {
            var metadata = new Dictionary<string, object?> { ["duration_seconds"] = seconds };
            if (!string.IsNullOrWhiteSpace(_currentApp.WebsiteDomain))
                metadata["website_domain"] = _currentApp.WebsiteDomain;
            EnqueueEventLocked(new DesktopEvent(
                Guid.NewGuid().ToString(),
                "app_active",
                _appStart.Value,
                ApplicationName: _currentApp.ApplicationName,
                ExecutableName: _currentApp.ExecutableName,
                Metadata: metadata));
        }
        _currentApp = null;
        _currentAppKey = null;
        _appStart = null;
    }

    private void CloseActiveLocked(DateTimeOffset now)
    {
        if (_activeStart is null) return;
        if (now > _activeStart.Value)
        {
            EnqueueIntervalLocked(new WorkInterval(Guid.NewGuid().ToString(), "active", _activeStart.Value, now));
        }
        _activeStart = null;
    }

    private void CloseIdleLocked(DateTimeOffset now)
    {
        if (_idleStart is null) return;
        if (now > _idleStart.Value)
        {
            EnqueueIntervalLocked(new WorkInterval(Guid.NewGuid().ToString(), "idle", _idleStart.Value, now));
        }
        _idleStart = null;
    }

    private void EnqueueEventLocked(DesktopEvent evt)
    {
        try
        {
            _queue.EnqueueEvent(evt);
            var label = evt.EventType switch
            {
                "file_created" or "file_modified" or "file_deleted" or "file_renamed" => $"{evt.EventType.Replace('_', ' ')}: {evt.FileName}",
                "app_active" => $"App: {evt.ApplicationName}{(evt.Metadata?["website_domain"] is string site && site.Length > 0 ? " — " + site : "")} ({evt.Metadata?["duration_seconds"]}s)",
                _ => evt.EventType.Replace('_', ' ')
            };
            if (!evt.EventType.StartsWith("idle_", StringComparison.Ordinal) &&
                evt.EventType != "tracking_paused" && evt.EventType != "tracking_resumed")
            {
                _recentActivity.Insert(0, $"{DateTime.Now:HH:mm:ss}  {label}");
                if (_recentActivity.Count > 50) _recentActivity.RemoveRange(50, _recentActivity.Count - 50);
            }
        }
        catch (Exception ex)
        {
            LastError = "Local queue error: " + ex.Message;
        }
    }

    private void EnqueueIntervalLocked(WorkInterval interval)
    {
        try { _queue.EnqueueInterval(interval); }
        catch (Exception ex) { LastError = "Local queue error: " + ex.Message; }
    }

    private void Notify()
    {
        try { StateChanged?.Invoke(); } catch { /* UI listener must not break tracking */ }
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _folders.ActivityDetected -= OnFolderActivity;
        _folders.Dispose();
        try { _loopCts?.Cancel(); } catch { /* ignore */ }
        _loopCts?.Dispose();
        try { _notificationCts?.Cancel(); } catch { /* ignore */ }
        _notificationCts?.Dispose();
    }
}
