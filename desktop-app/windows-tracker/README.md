# NYKOMART Work Tracker (Windows)

C# / .NET 10 WPF desktop agent. See `docs/desktop-work-tracker.md` for the
full deployment guide.

## Projects

- `NYKOMART.Tracker.Core` — models, interfaces, path/application/idle rules
- `NYKOMART.Tracker.Windows` — FileSystemWatcher, foreground app detection,
  idle detection (`GetLastInputInfo`), Windows startup registration
- `NYKOMART.Tracker.Sync` — HTTPS API client, SQLite offline queue, DPAPI
  protection
- `NYKOMART.Tracker.App` — WPF UI, system tray, tracking coordinator
- `NYKOMART.Tracker.Tests` — xUnit tests for core rules and JSON contract

## Build / test (Windows with .NET 10 SDK)

```powershell
dotnet test NYKOMART.Tracker.sln -c Release
dotnet run --project NYKOMART.Tracker.App
```

## Installer

```powershell
$env:CERT_THUMBPRINT = "<cert thumbprint>"
powershell -ExecutionPolicy Bypass -File scripts\publish.ps1
```

The installer is built with Inno Setup 6 (`installer\installer.iss`). Sign the
executable and installer before release.

## Privacy

The agent records only metadata for administrator-approved folders and
applications: file name, extension, event type, SKU code read from the
approved folder name, sub-folder names or file name (for example CJ-24),
app name/executable/duration, website domain only (for example pinterest.com,
never the full page address), and active/idle intervals. It never records file contents, keystrokes,
clipboard, screenshots, browser content, window titles, passwords, webcam or
microphone data.
