using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Linq;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using NYKOMART.Tracker.App.Services;
using NYKOMART.Tracker.Core.Models;
using NYKOMART.Tracker.Windows.Startup;

namespace NYKOMART.Tracker.App;

public partial class MainWindow : Window
{
    private const string ConsentVersion = "2026-12-16";
    private readonly TrackingCoordinator _coordinator;
    private readonly SessionStore _store;
    private readonly StartupManager _startupManager = new();
    private UpdateManifest? _pendingUpdate;
    private bool _pendingUpdateRequired;
    private StoredSession? _session;
    private List<EmployeeNotification> _notificationItems = new();
    private bool _busy;

    public bool AllowClose { get; set; }

    public MainWindow(TrackingCoordinator coordinator, SessionStore store)
    {
        InitializeComponent();
        _coordinator = coordinator;
        _store = store;
        DeviceNameBox.Text = Environment.MachineName;
        LoginVersionText.Text = $"Version {_coordinator.AppVersion} · Privacy: no keystrokes, screenshots, clipboard or file contents.";
        StartupCheck.Checked += StartupCheck_Changed;
        StartupCheck.Unchecked += StartupCheck_Changed;
        _coordinator.StateChanged += OnCoordinatorStateChanged;
        Loaded += MainWindow_Loaded;
    }

    private async void MainWindow_Loaded(object sender, RoutedEventArgs e)
    {
        StartupCheck.IsChecked = _startupManager.IsEnabled();
        _session = _store.Load();
        if (_session is not null)
        {
            await _coordinator.LoadSessionAsync(_session);
            RefreshUi();
            if (_coordinator.Config is not null && !_coordinator.Config.Consent.Granted)
            {
                await PromptConsentAsync();
            }
        }
        else
        {
            RefreshUi();
        }
    }

    private void OnCoordinatorStateChanged()
    {
        if (!Dispatcher.CheckAccess())
        {
            Dispatcher.BeginInvoke(new Action(RefreshUi));
            return;
        }
        RefreshUi();
    }

    private void RefreshUi()
    {
        var session = _coordinator.Session;
        LoginPanel.Visibility = session is null ? Visibility.Visible : Visibility.Collapsed;
        DashboardPanel.Visibility = session is null ? Visibility.Collapsed : Visibility.Visible;
        if (session is null)
        {
            TrackingBanner.Visibility = Visibility.Collapsed;
            return;
        }

        var cfg = _coordinator.Config;
        var state = _coordinator.State;

        EmployeeText.Text = session.EmployeeName;
        DeviceStatusText.Text = cfg is not null
            ? $"{cfg.Device.Name} · {cfg.Device.Type} computer · device status: {cfg.Device.Status}"
            : _coordinator.RemoteBlocked
                ? $"{session.EmployeeName} · device revoked — sign out and register again"
                : $"{session.EmployeeName} · {_coordinator.SyncStatusText}";

        TrackingBanner.Visibility = Visibility.Visible;
        if (_coordinator.RemoteBlocked)
        {
            TrackingBanner.Background = Brush("#FEE2E2");
            TrackingBanner.BorderBrush = Brush("#FCA5A5");
            BannerText.Foreground = Brush("#991B1B");
            BannerText.Text = "■ This device was revoked or blocked. Click Sign out (top right), then register this computer again.";
        }
        else if (cfg is not null && !cfg.Consent.Granted)
        {
            TrackingBanner.Background = Brush("#FEF3C7");
            TrackingBanner.BorderBrush = Brush("#FCD34D");
            BannerText.Foreground = Brush("#78350F");
            BannerText.Text = "⏳ Consent pending — open Sync & Settings, click Review privacy notice, tick the consent box and press I Consent to start tracking.";
        }
        else if (cfg is not null && cfg.Device.Status != "active")
        {
            TrackingBanner.Background = Brush("#FEF3C7");
            TrackingBanner.BorderBrush = Brush("#FCD34D");
            BannerText.Foreground = Brush("#78350F");
            BannerText.Text = "⏳ Waiting for device activation — accept the privacy consent to activate this computer.";
        }
        else if (state == TrackerState.Active)
        {
            TrackingBanner.Background = Brush("#DCFCE7");
            TrackingBanner.BorderBrush = Brush("#86EFAC");
            BannerText.Foreground = Brush("#14532D");
            BannerText.Text = "● Tracking active — this computer is monitored for approved work folders and applications only.";
        }
        else if (state == TrackerState.Paused)
        {
            TrackingBanner.Background = Brush("#FEF3C7");
            TrackingBanner.BorderBrush = Brush("#FCD34D");
            BannerText.Foreground = Brush("#78350F");
            BannerText.Text = "⏸ Tracking paused by you — no activity is being recorded.";
        }
        else
        {
            TrackingBanner.Background = Brush("#E2E8F0");
            TrackingBanner.BorderBrush = Brush("#CBD5E1");
            BannerText.Foreground = Brush("#334155");
            BannerText.Text = cfg is null
                ? "■ Offline — cannot reach OMS. Check the internet connection and click Refresh."
                : "■ Tracking stopped — no activity is recorded.";
        }
        BannerPauseButton.Visibility = state == TrackerState.Active ? Visibility.Visible : Visibility.Collapsed;
        BannerResumeButton.Visibility = state == TrackerState.Paused ? Visibility.Visible : Visibility.Collapsed;
        BannerStopButton.Visibility = state != TrackerState.Stopped ? Visibility.Visible : Visibility.Collapsed;

        var consentGranted = cfg?.Consent.Granted == true;
        var deviceActive = cfg?.Device.Status == "active";
        StartButton.IsEnabled = !_busy && state == TrackerState.Stopped && consentGranted && deviceActive && !_coordinator.RemoteBlocked;
        PauseButton.IsEnabled = !_busy && state == TrackerState.Active;
        ResumeButton.IsEnabled = !_busy && state == TrackerState.Paused;
        StopButton.IsEnabled = !_busy && state != TrackerState.Stopped;
        RefreshTodayButton.IsEnabled = !_busy;
        SyncNowButton.IsEnabled = !_busy;
        RevokeButton.IsEnabled = !_busy && !_coordinator.RemoteBlocked;
        OpenOmsButton.IsEnabled = !string.IsNullOrWhiteSpace(session.BaseUrl);

        StateText.Text = state switch
        {
            TrackerState.Active => "Status: active. Idle time is excluded automatically.",
            TrackerState.Paused => "Status: paused. Paused time is never counted as work.",
            _ => consentGranted && deviceActive
                ? "Status: stopped."
                : cfg is null
                    ? "Status: offline — retry when the internet is back."
                    : "Status: stopped — consent is required before tracking starts.",
        };

        var today = _coordinator.TodayActivity;
        TodaySummaryText.Text = today is not null
            ? $"{today.ActiveMinutes} active minute(s) today · {today.EventCount} desktop event(s) recorded"
            : "Today's server snapshot is not loaded yet.";

        TodayEventsList.Items.Clear();
        if (today is not null)
        {
            foreach (var ev in today.Events.Take(150))
            {
                var detail = ev.EventType switch
                {
                    "app_active" => $"App: {ev.ApplicationName ?? ev.ExecutableName}",
                    _ => $"{ev.EventType.Replace('_', ' ')}: {ev.FileName ?? ev.ApplicationName ?? ""}",
                };
                TodayEventsList.Items.Add($"{ev.EventAt.ToLocalTime():HH:mm}  {detail}");
            }
        }
        else
        {
            foreach (var line in _coordinator.RecentActivity) TodayEventsList.Items.Add(line);
        }

        DraftsList.Items.Clear();
        if (today is null || today.Drafts.Count == 0)
        {
            DraftsList.Items.Add("No generated drafts yet for today.");
        }
        else
        {
            foreach (var d in today.Drafts)
            {
                var text = string.IsNullOrWhiteSpace(d.EmployeeDescription) ? d.GeneratedDescription : d.EmployeeDescription;
                var mins = d.SuggestedDurationMinutes > 0 ? $" (~{d.SuggestedDurationMinutes} min suggested)" : "";
                DraftsList.Items.Add($"[{d.Status}] {d.Title}{mins} — {text}");
            }
        }

        FoldersList.Items.Clear();
        if (cfg is null || cfg.Folders.Count == 0)
        {
            FoldersList.Items.Add("No approved folders yet. Add a work folder above; safe folders are auto-approved.");
        }
        else
        {
            foreach (var f in cfg.Folders) FoldersList.Items.Add($"{f.DisplayName} — {f.Path}");
        }

        RequestsList.Items.Clear();
        if (cfg is null || cfg.FolderRequests.Count == 0)
        {
            RequestsList.Items.Add("No folder requests.");
        }
        else
        {
            foreach (var r in cfg.FolderRequests)
            {
                RequestsList.Items.Add($"[{r.Status}] {r.RequestedPath}{(string.IsNullOrWhiteSpace(r.Reason) ? "" : " — " + r.Reason)}");
            }
        }

        AppsList.Items.Clear();
        if (cfg is null || cfg.Applications.Count == 0)
        {
            AppsList.Items.Add("No approved applications yet. Ask your administrator.");
        }
        else
        {
            foreach (var a in cfg.Applications) AppsList.Items.Add($"{a.Name} ({a.Executable})");
        }

        NotificationStatusText.Text = _coordinator.NotificationStatusText;
        _notificationItems = _coordinator.Notifications.ToList();
        NotificationsList.Items.Clear();
        if (_notificationItems.Count == 0)
        {
            NotificationsList.Items.Add("No pending notifications.");
        }
        else
        {
            foreach (var n in _notificationItems)
            {
                var unread = string.IsNullOrWhiteSpace(n.ReadAt) && n.Status != "completed" && n.Status != "failed" ? "● " : "  ";
                var body = (n.Body ?? string.Empty).Replace("\r", "").Replace("\n", " — ");
                NotificationsList.Items.Add($"{unread}[{n.Title}] {body} ({n.CreatedAt.ToLocalTime():HH:mm})");
            }
        }

        SyncText.Text = _coordinator.SyncStatusText;
        PendingText.Text = $"Pending local items: {_coordinator.PendingCount} (stored encrypted with Windows DPAPI)";
        LastErrorText.Text = _coordinator.LastError ?? string.Empty;
        ConsentText.Text = cfg is null
            ? "Consent state loads when OMS is reachable."
            : cfg.Consent.Granted
                ? $"Consent granted (version {cfg.Consent.Version}{(string.IsNullOrWhiteSpace(cfg.Consent.ConsentedAt) ? "" : " on " + cfg.Consent.ConsentedAt)})."
                : "Consent not recorded yet — tracking cannot start.";
        VersionText.Text = $"Application version {_coordinator.AppVersion} · OS {Environment.OSVersion.VersionString}";
        DeviceInfoText.Text =
            $"Device: {cfg?.Device.Name ?? session.EmployeeName} · Type: {cfg?.Device.Type ?? "—"} · Status: {cfg?.Device.Status ?? "—"} · " +
            $"Policy: idle after {cfg?.Policy.IdleThresholdSeconds ?? 300}s, heartbeat {cfg?.Policy.HeartbeatSeconds ?? 60}s, sync {cfg?.Policy.SyncIntervalSeconds ?? 60}s.";
    }

    private static SolidColorBrush Brush(string hex)
    {
        return new SolidColorBrush((Color)ColorConverter.ConvertFromString(hex));
    }

    // ---- Auto-update UI ----
    public void ShowUpdateStatus(string message)
    {
        UpdateStatusText.Text = message;
        UpdateStatusText2.Text = message;
    }

    public void OnUpdateAvailable(UpdateManifest manifest, bool required)
    {
        _pendingUpdate = manifest;
        _pendingUpdateRequired = required;
        var title = required
            ? $"Update required — version {manifest.LatestVersion}"
            : $"New update available — version {manifest.LatestVersion}";
        var notes = string.IsNullOrWhiteSpace(manifest.ReleaseNotes)
            ? (required ? "This update is required. Please update now." : "A newer version is ready. Update when you are ready.")
            : manifest.ReleaseNotes;
        UpdateTitleText.Text = title;
        UpdateNotesText.Text = notes;
        UpdateTitleText2.Text = title;
        UpdateNotesText2.Text = notes;
        UpdateBox.Visibility = Visibility.Visible;
        UpdateBox2.Visibility = Visibility.Visible;
        UpdateLaterButton.Visibility = required ? Visibility.Collapsed : Visibility.Visible;
        UpdateLaterButton2.Visibility = required ? Visibility.Collapsed : Visibility.Visible;
        ShowUpdateStatus(required
            ? $"Update {manifest.LatestVersion} is required."
            : $"Update {manifest.LatestVersion} is available.");
    }

    private void HideUpdateBox()
    {
        UpdateBox.Visibility = Visibility.Collapsed;
        UpdateBox2.Visibility = Visibility.Collapsed;
        if (!_pendingUpdateRequired) _pendingUpdate = null;
    }

    private async void UpdateNowButton_Click(object sender, RoutedEventArgs e)
    {
        var manifest = _pendingUpdate;
        if (manifest is null) return;
        if (_busy) return;
        try
        {
            _busy = true;
            UpdateNowButton.IsEnabled = false;
            UpdateNowButton2.IsEnabled = false;
            ShowUpdateStatus($"Downloading update {manifest.LatestVersion}…");
            var service = ((App)System.Windows.Application.Current).UpdateServiceForWindow(this);
            bool started = await service.DownloadAndInstallAsync(manifest, ShowUpdateStatus);
            if (!started) ShowUpdateStatus("Update could not be installed. Please try again later.");
        }
        catch (Exception ex)
        {
            ShowUpdateStatus("Update failed: " + ex.Message);
        }
        finally
        {
            _busy = false;
            UpdateNowButton.IsEnabled = true;
            UpdateNowButton2.IsEnabled = true;
        }
    }

    private void UpdateLaterButton_Click(object sender, RoutedEventArgs e)
    {
        if (_pendingUpdateRequired) return;
        HideUpdateBox();
        ShowUpdateStatus("Update postponed. You can update later from Settings.");
    }

    private async Task PromptConsentAsync()
    {
        // Refresh config first when possible, so an already-granted device is not asked twice.
        if (_coordinator.Config is null) await _coordinator.RefreshConfigAsync();
        if (_coordinator.Config?.Consent.Granted == true) return;

        var dialog = new ConsentWindow { Owner = this };
        if (dialog.ShowDialog() != true)
        {
            MessageBox.Show("Consent is required before tracking can start. You can close the app; nothing will be recorded.",
                "NYKOMART Work Tracker", MessageBoxButton.OK, MessageBoxImage.Information);
            RefreshUi();
            return;
        }
        try
        {
            _busy = true;
            RefreshUi();
            await _coordinator.AcceptConsentAsync(ConsentVersion);
        }
        catch (Exception ex)
        {
            MessageBox.Show("Could not record consent: " + ex.Message, "NYKOMART Work Tracker",
                MessageBoxButton.OK, MessageBoxImage.Warning);
        }
        finally
        {
            _busy = false;
            RefreshUi();
        }
    }

    private async void RegisterButton_Click(object sender, RoutedEventArgs e)
    {
        if (_busy) return;
        var baseUrl = (ServerUrlBox.Text ?? string.Empty).Trim();
        var email = (EmailBox.Text ?? string.Empty).Trim();
        var password = PasswordBox.Password;
        var deviceName = (DeviceNameBox.Text ?? string.Empty).Trim();
        var deviceType = (DeviceTypeBox.SelectedItem as ComboBoxItem)?.Content?.ToString() ?? "office";

        if (!baseUrl.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
        {
            LoginErrorText.Text = "Server URL must start with https://";
            return;
        }
        if (email.Length == 0 || password.Length == 0 || deviceName.Length == 0)
        {
            LoginErrorText.Text = "Email, password and device name are required.";
            return;
        }

        try
        {
            _busy = true;
            LoginErrorText.Text = "";
            RegisterButton.IsEnabled = false;
            var session = await _coordinator.RegisterAsync(baseUrl, email, password, deviceName, deviceType);
            _store.Save(session);
            _session = session;
            PasswordBox.Clear();
            RefreshUi();
            await PromptConsentAsync();
        }
        catch (Exception ex)
        {
            LoginErrorText.Text = ex.Message;
        }
        finally
        {
            _busy = false;
            RegisterButton.IsEnabled = true;
            RefreshUi();
        }
    }

    private async void StartButton_Click(object sender, RoutedEventArgs e)
    {
        await RunActionAsync(async () =>
        {
            if (_coordinator.Config is null) await _coordinator.RefreshConfigAsync();
            if (_coordinator.Config is null) throw new InvalidOperationException("Cannot reach OMS. Connect to the internet and try again.");
            await _coordinator.StartAsync();
        });
    }

    private async void ResumeButton_Click(object sender, RoutedEventArgs e) => await RunActionAsync(() => _coordinator.ResumeAsync());
    private async void PauseButton_Click(object sender, RoutedEventArgs e) => await RunActionAsync(() => _coordinator.PauseAsync());
    private async void StopButton_Click(object sender, RoutedEventArgs e) => await RunActionAsync(() => _coordinator.StopAsync());
    private async void SyncNowButton_Click(object sender, RoutedEventArgs e) => await RunActionAsync(() => _coordinator.SyncNowAsync());
    private async void RefreshTodayButton_Click(object sender, RoutedEventArgs e) => await RunActionAsync(async () =>
    {
        await _coordinator.RefreshConfigAsync();
        await _coordinator.RefreshTodayAsync();
    });

    private async void AddFolderButton_Click(object sender, RoutedEventArgs e)
    {
        var path = (FolderPathBox.Text ?? string.Empty).Trim();
        if (path.Length == 0)
        {
            MessageBox.Show("Enter a full Windows folder path, for example D:\\Work\\Orders.",
                "NYKOMART Work Tracker", MessageBoxButton.OK, MessageBoxImage.Information);
            return;
        }
        await RunActionAsync(async () =>
        {
            await _coordinator.RequestWorkFolderAsync(path);
            FolderPathBox.Clear();
        });
    }

    private async Task RunActionAsync(Func<Task> action)
    {
        if (_busy) return;
        try
        {
            _busy = true;
            RefreshUi();
            await action();
        }
        catch (Exception ex)
        {
            MessageBox.Show(ex.Message, "NYKOMART Work Tracker", MessageBoxButton.OK, MessageBoxImage.Warning);
        }
        finally
        {
            _busy = false;
            RefreshUi();
        }
    }

    private async void OpenOmsButton_Click(object sender, RoutedEventArgs e)
    {
        var session = _coordinator.Session;
        if (session is null || string.IsNullOrWhiteSpace(session.BaseUrl)) return;
        try
        {
            Process.Start(new ProcessStartInfo(session.BaseUrl.TrimEnd('/') + "/dashboard/attendance") { UseShellExecute = true });
        }
        catch (Exception ex)
        {
            MessageBox.Show("Could not open the browser: " + ex.Message, "NYKOMART Work Tracker", MessageBoxButton.OK, MessageBoxImage.Warning);
        }
    }

    private async void SignOutButton_Click(object sender, RoutedEventArgs e)
    {
        if (MessageBox.Show("Sign out of this computer? Tracking stops and the saved device credential is removed from this PC.",
                "Sign out", MessageBoxButton.YesNo, MessageBoxImage.Question) != MessageBoxResult.Yes) return;
        await RunActionAsync(async () =>
        {
            _store.Clear();
            _session = null;
            await _coordinator.SignOutAsync();
        });
    }

    private async void RevokeButton_Click(object sender, RoutedEventArgs e)
    {
        if (MessageBox.Show("Revoke this device? Tracking stops immediately and this computer must be registered again by an administrator or with a new login.",
                "Revoke device", MessageBoxButton.YesNo, MessageBoxImage.Warning) != MessageBoxResult.Yes) return;
        await RunActionAsync(async () =>
        {
            await _coordinator.RevokeAsync();
            _store.Clear();
            _session = null;
            await _coordinator.SignOutAsync();
        });
    }

    private void ReviewConsentButton_Click(object sender, RoutedEventArgs e)
    {
        var dialog = new ConsentWindow { Owner = this };
        if (dialog.ShowDialog() == true && _coordinator.Config?.Consent.Granted != true)
        {
            _ = RunActionAsync(() => _coordinator.AcceptConsentAsync(ConsentVersion));
        }
    }

    private void StartupCheck_Changed(object sender, RoutedEventArgs e)
    {
        try
        {
            if (StartupCheck.IsChecked == true)
            {
                var exe = Environment.ProcessPath;
                if (!string.IsNullOrWhiteSpace(exe)) _startupManager.Enable(exe);
            }
            else
            {
                _startupManager.Disable();
            }
        }
        catch (Exception ex)
        {
            MessageBox.Show("Could not change Windows startup: " + ex.Message, "NYKOMART Work Tracker", MessageBoxButton.OK, MessageBoxImage.Warning);
        }
    }

    private EmployeeNotification? SelectedNotification()
    {
        var index = NotificationsList.SelectedIndex;
        if (index < 0 || index >= _notificationItems.Count) return null;
        return _notificationItems[index];
    }

    private async void AckNotificationButton_Click(object sender, RoutedEventArgs e)
    {
        var notification = SelectedNotification();
        if (notification is null) return;
        await _coordinator.ReportNotificationActionAsync(notification.Id, "acknowledged");
        await _coordinator.RefreshNotificationsAsync();
    }

    private async void ReadNotificationButton_Click(object sender, RoutedEventArgs e)
    {
        var notification = SelectedNotification();
        if (notification is null) return;
        await _coordinator.ReportNotificationActionAsync(notification.Id, "read");
        await _coordinator.RefreshNotificationsAsync();
    }

    private async void OpenNotificationButton_Click(object sender, RoutedEventArgs e)
    {
        var notification = SelectedNotification();
        if (notification is null) return;
        var session = _coordinator.Session;
        if (session is null || string.IsNullOrWhiteSpace(session.BaseUrl)) return;
        var link = string.IsNullOrWhiteSpace(notification.LinkUrl) ? "/dashboard/notifications" : notification.LinkUrl!;
        var url = link.StartsWith("http", StringComparison.OrdinalIgnoreCase)
            ? link
            : session.BaseUrl.TrimEnd('/') + (link.StartsWith("/") ? link : "/" + link);
        try
        {
            Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
        }
        catch (Exception ex)
        {
            MessageBox.Show("Could not open the browser: " + ex.Message, "NYKOMART Work Tracker", MessageBoxButton.OK, MessageBoxImage.Warning);
        }
        await _coordinator.ReportNotificationActionAsync(notification.Id, "read");
        await _coordinator.RefreshNotificationsAsync();
    }

    private void MinimizeButton_Click(object sender, RoutedEventArgs e)
    {
        Hide();
    }

    private void Window_Closing(object? sender, CancelEventArgs e)
    {
        if (AllowClose)
        {
            return;
        }
        // Keep tracking in the tray; the tray icon stays visible while tracking.
        e.Cancel = true;
        Hide();
    }
}
