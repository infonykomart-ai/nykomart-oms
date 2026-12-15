; Inno Setup script for NYKOMART Work Tracker.
; Build the publish folder first with scripts\publish.ps1, then compile this
; file with Inno Setup 6 (ISCC.exe). Sign BOTH the published exe and the final
; installer with a code-signing certificate before distribution.

#define MyAppName "NYKOMART Work Tracker"
#define MyAppVersion "1.0.0"
#define MyAppPublisher "NYKO MART"
#define MyAppExeName "NYKOMART.Tracker.exe"
; Pass the app version at build time so the installer hides the update
; auto-check button when the installed build is already current:
;   ISCC.exe /DMyAppVersion=1.0.1 installer.iss
#ifndef MyAppVersion
  #define MyAppVersion "1.0.0"
#endif

[Setup]
; Small icon shown in the installer wizard and in Windows "Apps" settings.
SetupIconFile=..\NYKOMART.Tracker.App\Assets\app.ico
UninstallDisplayIcon={app}\{#MyAppExeName}
AppId={{8D3A9F3B-6B7C-4C2E-9B2D-2B7A7E1F5C11}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
DefaultDirName={autopf}\NYKOMART Work Tracker
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
OutputDir=output
OutputBaseFilename=NYKOMART-Work-Tracker-Setup-{#MyAppVersion}
Compression=lzma2/ultra64
SolidCompression=yes
LZMAUseSeparateProcess=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
; Set SignTool in Inno Setup to your certificate (signtool sign /sha1 ...) so
; the installer is signed at compile time.

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; GroupDescription: "Additional icons:"; Flags: unchecked

[Files]
Source: "publish\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "Launch {#MyAppName}"; Flags: nowait postinstall skipifsilent

[UninstallRun]
; Stop the running app so files can be removed.
Filename: "taskkill.exe"; Parameters: "/IM {#MyAppExeName} /F"; Flags: runhidden; RunOnceId: "StopTracker"

[UninstallDelete]
Type: filesandordirs; Name: "{localappdata}\NYKOMART\Tracker"
