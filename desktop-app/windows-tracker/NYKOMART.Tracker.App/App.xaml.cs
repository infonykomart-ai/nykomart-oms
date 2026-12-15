using System;
using System.Threading;
using System.Windows;
using NYKOMART.Tracker.App.Services;

namespace NYKOMART.Tracker.App;

public partial class App : System.Windows.Application
{
    private Mutex? _singleInstance;
    private bool _ownsMutex;
    private TrackingCoordinator? _coordinator;
    private MainWindow? _mainWindow;
    private System.Windows.Forms.NotifyIcon? _tray;
    private bool _exiting;

    public TrackingCoordinator Coordinator => _coordinator!;

    protected override void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);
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
        _mainWindow = new NYKOMART.Tracker.App.MainWindow(_coordinator, new SessionStore());
        this.MainWindow = _mainWindow;
        SetupTray();
        _coordinator.StateChanged += () => UpdateTrayText();
        _mainWindow.Show();
        UpdateTrayText();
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
            Icon = System.Drawing.SystemIcons.Application,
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
