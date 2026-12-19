using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Threading;
using System.Windows;
using NYKOMART.Tracker.App.Services;
using NYKOMART.Tracker.Core.Models;

namespace NYKOMART.Tracker.App;

public partial class App : System.Windows.Application
{
    private Mutex? _singleInstance;
    private bool _ownsMutex;
    private TrackingCoordinator? _coordinator;
    private MainWindow? _mainWindow;
    private System.Windows.Forms.NotifyIcon? _tray;
    private UpdateService? _updateService;
    private EmployeeNotification? _lastPopupNotification;
    private readonly Queue<EmployeeNotification> _popupQueue = new();
    private bool _popupPumpRunning;
    private bool _exiting;

    public TrackingCoordinator Coordinator => _coordinator!;

    private static string CrashLogPath => System.IO.Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "NYKOMART", "Tracker", "crash.log");

    private static void WriteCrashLog(Exception ex)
    {
        try
        {
            System.IO.Directory.CreateDirectory(System.IO.Path.GetDirectoryName(CrashLogPath)!);
            System.IO.File.AppendAllText(CrashLogPath, $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss}] {ex}\n\n");
        }
        catch
        {
            // Logging must never hide the original error.
        }
    }

    protected override void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);
        DispatcherUnhandledException += (_, args) =>
        {
            WriteCrashLog(args.Exception);
            MessageBox.Show("NYKOMART Work Tracker hit an error: " + args.Exception.Message +
                "\n\nDetails were saved to: " + CrashLogPath,
                "NYKOMART Work Tracker", MessageBoxButton.OK, MessageBoxImage.Error);
            args.Handled = true;
        };
        try
        {
        _singleInstance = new Mutex(true, "NYKOMART.Tracker.SingleInstance", out var createdNew);
        _ownsMutex = createdNew;
        if (!createdNew)
        {
            System.Windows.MessageBox.Show("NYKOMART Work Tracker is already running. Check the system tray.",
                "NYKOMART Work Tracker", MessageBoxButton.OK, MessageBoxImage.Information);
            Shutdown();
            return;
        }

        _coordinator = new TrackingCoordinator();
        _coordinator.NotificationReceived += OnNotificationReceived;
        _mainWindow = new NYKOMART.Tracker.App.MainWindow(_coordinator, new SessionStore());
        this.MainWindow = _mainWindow;
        SetupTray();
        _coordinator.StateChanged += () => UpdateTrayText();
        _mainWindow.Show();
        UpdateTrayText();

        TrackerAppLifetime.ExitRequested = ExitApplication;
        _updateService = new UpdateService();
        _updateService.StatusChanged += message =>
            _mainWindow?.Dispatcher.BeginInvoke(new Action(() => _mainWindow.ShowUpdateStatus(message)));
        _updateService.UpdateAvailable += (manifest, required) =>
            _mainWindow?.Dispatcher.BeginInvoke(new Action(() => _mainWindow.OnUpdateAvailable(manifest, required)));
            _updateService.Start();
        }
        catch (Exception ex)
        {
            WriteCrashLog(ex);
            MessageBox.Show("NYKOMART Work Tracker could not start: " + ex.Message +
                "\n\nDetails were saved to: " + CrashLogPath,
                "NYKOMART Work Tracker", MessageBoxButton.OK, MessageBoxImage.Error);
            Shutdown(1);
        }
    }

    public async void ExitApplication()
    {
        if (_exiting) return;
        _exiting = true;
        try
        {
            if (_coordinator is not null) await _coordinator.ShutdownAsync();
        }
        catch
        {
            // Never block exit.
        }
        if (_mainWindow is not null) _mainWindow.AllowClose = true;
        if (_tray is not null)
        {
            _tray.Visible = false;
            _tray.Dispose();
        }
        try { _updateService?.Stop(); } catch { /* ignore */ }
        _coordinator?.Dispose();
        Shutdown();
    }

    public void ShowMainWindow()
    {
        if (_mainWindow is null) return;
        _mainWindow.Show();
        if (_mainWindow.WindowState == WindowState.Minimized) _mainWindow.WindowState = WindowState.Normal;
        _mainWindow.Activate();
    }

    private void SetupTray()
    {
        _tray = new System.Windows.Forms.NotifyIcon
        {
            Icon = LoadPngIcon() ?? System.Drawing.SystemIcons.Application,
            Visible = true,
            Text = "NYKOMART Work Tracker",
        };
        var menu = new System.Windows.Forms.ContextMenuStrip();
        menu.Items.Add("Open NYKOMART Work Tracker", null, (_, _) => ShowMainWindow());
        menu.Items.Add("Pause / Resume tracking", null, async (_, _) =>
        {
            if (_coordinator is null) return;
            try
            {
                if (_coordinator.State == TrackerState.Active) await _coordinator.PauseAsync();
                else if (_coordinator.State == TrackerState.Paused) await _coordinator.ResumeAsync();
                else await _coordinator.StartAsync();
            }
            catch (Exception ex)
            {
                _tray?.ShowBalloonTip(3000, "NYKOMART Work Tracker", ex.Message, System.Windows.Forms.ToolTipIcon.Warning);
            }
        });
        menu.Items.Add("Exit", null, (_, _) => ExitApplication());
        _tray.ContextMenuStrip = menu;
        _tray.DoubleClick += (_, _) => ShowMainWindow();
        _tray.BalloonTipClicked += (_, _) => OnBalloonTipClicked();
    }

    private void OnNotificationReceived(EmployeeNotification notification)
    {
        _mainWindow?.Dispatcher.BeginInvoke(new Action(() => EnqueueNotificationPopup(notification)));
    }

    /// <summary>
    /// Desktop popups follow the employee Desktop notifications setting.
    /// An explicit admin policy can require them. When popups are off, the
    /// notification still stays in the OMS Notification Center and the
    /// desktop Notifications tab.
    /// </summary>
    private bool PopupsAllowed()
    {
        var settings = _coordinator?.NotificationPrefs;
        if (settings is null) return true;
        return settings.DesktopEnabled || _coordinator?.NotificationPolicyPrefs?.DesktopNotificationsRequired == true;
    }

    private void EnqueueNotificationPopup(EmployeeNotification notification)
    {
        if (!PopupsAllowed())
        {
            _popupQueue.Clear();
            return;
        }
        _popupQueue.Enqueue(notification);
        if (!_popupPumpRunning) ShowNextPopup();
    }

    private void ShowNextPopup()
    {
        if (!PopupsAllowed())
        {
            _popupQueue.Clear();
            _popupPumpRunning = false;
            return;
        }
        if (_popupQueue.Count == 0)
        {
            _popupPumpRunning = false;
            return;
        }
        _popupPumpRunning = true;
        var notification = _popupQueue.Dequeue();
        ShowNotificationPopup(notification);
        // Space multiple balloons so the click opens the right notification.
        var timer = new System.Windows.Threading.DispatcherTimer { Interval = TimeSpan.FromSeconds(6) };
        timer.Tick += (_, _) =>
        {
            timer.Stop();
            ShowNextPopup();
        };
        timer.Start();
    }

    /// <summary>
    /// Windows native tray notification. Works while the app is in the
    /// background and the OMS browser is minimized or closed. If Windows
    /// Focus Assist suppresses it, the notification stays in the OMS
    /// notification center and the desktop Notifications tab.
    /// </summary>
    private void ShowNotificationPopup(EmployeeNotification notification)
    {
        if (_tray is null || !PopupsAllowed()) return;
        _lastPopupNotification = notification;
        var settings = _coordinator?.NotificationPrefs;
        var body = settings is { PreviewEnabled: false }
            ? "Open OMS to view this notification."
            : notification.Body;
        body = (body ?? string.Empty).Replace("\r", "").Replace("\n", " — ");
        if (body.Length > 250) body = body[..247] + "...";
        var title = notification.Title ?? "NYKOMART";
        if (title.Length > 63) title = title[..63];
        try
        {
            _tray.ShowBalloonTip(10000, title, body, System.Windows.Forms.ToolTipIcon.Info);
            _ = _coordinator?.ReportNotificationActionAsync(notification.Id, "displayed");
        }
        catch
        {
            // Windows may suppress notifications (Focus Assist / disabled).
        }
    }

    private void OnBalloonTipClicked()
    {
        var notification = _lastPopupNotification;
        if (notification is null) return;
        OpenNotificationLink(notification);
        _ = _coordinator?.ReportNotificationActionAsync(notification.Id, "read");
    }

    private void OpenNotificationLink(EmployeeNotification notification)
    {
        var baseUrl = _coordinator?.Session?.BaseUrl;
        if (string.IsNullOrWhiteSpace(baseUrl)) return;
        var link = string.IsNullOrWhiteSpace(notification.LinkUrl) ? "/dashboard/notifications" : notification.LinkUrl!;
        var url = link.StartsWith("http", StringComparison.OrdinalIgnoreCase)
            ? link
            : baseUrl.TrimEnd('/') + (link.StartsWith("/") ? link : "/" + link);
        try
        {
            Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
        }
        catch
        {
            // Browser launch failure must not break the notification loop.
        }
    }

    public UpdateService UpdateServiceForWindow(MainWindow window) => _updateService ?? new UpdateService();

    /// <summary>Loads the embedded NYKO MART PNG for the tray as a WinForms icon.</summary>
    private static System.Drawing.Icon? LoadPngIcon()
    {
        try
        {
            var uri = new Uri("pack://application:,,,/Assets/logo.png", UriKind.Absolute);
            var streamInfo = System.Windows.Application.GetResourceStream(uri);
            if (streamInfo is null) return null;
            using var stream = streamInfo.Stream;
            using var image = System.Drawing.Image.FromStream(stream);
            using var scaled = new System.Drawing.Bitmap(image, 32, 32);
            // Clone so the icon survives after the streams are disposed.
            return (System.Drawing.Icon)System.Drawing.Icon.FromHandle(scaled.GetHicon()).Clone();
        }
        catch
        {
            return null;
        }
    }

    private void UpdateTrayText()
    {
        if (_tray is null || _coordinator is null) return;
        var state = _coordinator.State switch
        {
            TrackerState.Active => "Tracking active",
            TrackerState.Paused => "Paused",
            _ => "Stopped",
        };
        var text = $"NYKOMART Work Tracker — {state}";
        _tray.Text = text.Length > 63 ? text[..63] : text;
    }

    protected override void OnExit(ExitEventArgs e)
    {
        try { _tray?.Dispose(); } catch { /* ignore */ }
        if (_ownsMutex)
        {
            try { _singleInstance?.ReleaseMutex(); } catch { /* ignore */ }
        }
        _singleInstance?.Dispose();
        base.OnExit(e);
    }
}
