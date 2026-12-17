namespace NYKOMART.Tracker.Core.Models;

public sealed record StoredSession(
    string BaseUrl,
    string DeviceId,
    string DeviceToken,
    string EmployeeId,
    string EmployeeName,
    string CompanyId);

public sealed record RegisterRequest(
    string Email,
    string Password,
    string DeviceName,
    string DeviceType,
    string OsVersion,
    string AppVersion);

public sealed record RegisterResponse(
    bool Ok,
    string DeviceId,
    string DeviceToken,
    string DeviceName,
    string DeviceType,
    string Status,
    EmployeeIdentity Employee,
    bool ConsentRequired);

public sealed record EmployeeIdentity(string Id, string Name, string CompanyId);

public sealed record DeviceInfo(
    string Id,
    string Name,
    string Type,
    string Status,
    string TrackingState,
    string? AppVersion);

public sealed record ConsentState(
    bool Granted,
    string Version,
    string? ConsentedAt);

public sealed record TrackerPolicy(
    int IdleThresholdSeconds,
    int HeartbeatSeconds,
    int ForegroundCheckSeconds,
    int SyncIntervalSeconds,
    bool PauseAllowed,
    bool Active);

public sealed record ApprovedFolder(
    string Id,
    string DisplayName,
    string Path,
    string? ProjectId,
    string? DeviceId);

public sealed record ApprovedApplication(string Id, string Name, string Executable);

public sealed record InstalledApplication(string Name, string Executable);

public sealed record InstalledApplicationsSyncResponse(bool Ok, int ApprovedCount, int AddedCount = 0, int ReactivatedCount = 0);

public sealed record FolderRequestResult(bool Ok, string Path, string DisplayName, string Status = "approved");

public sealed record FolderRequestInfo(
    string Id,
    string RequestedPath,
    string? Reason,
    string Status,
    string? ReviewNote);

public sealed record TrackerConfig(
    EmployeeIdentity Employee,
    DeviceInfo Device,
    ConsentState Consent,
    TrackerPolicy Policy,
    List<ApprovedFolder> Folders,
    List<ApprovedApplication> Applications,
    List<FolderRequestInfo> FolderRequests);

public sealed record DesktopEvent(
    string EventUuid,
    string EventType,
    DateTimeOffset EventAt,
    string? FolderMappingId = null,
    string? FileName = null,
    string? FileExtension = null,
    string? ApplicationName = null,
    string? ExecutableName = null,
    Dictionary<string, object?>? Metadata = null);

public sealed record WorkInterval(
    string IntervalUuid,
    string IntervalType,
    DateTimeOffset StartAt,
    DateTimeOffset? EndAt,
    string Source = "desktop_agent");

public sealed record SyncRequest(
    List<DesktopEvent> Events,
    List<WorkInterval> Intervals,
    int PendingEventCount);

public sealed record RejectedItem(string EventUuid, string? Error);

public sealed record RejectedIntervalItem(string IntervalUuid, string? Error);

public sealed record SyncResponse(
    bool Ok,
    DateTimeOffset ServerTime,
    List<string> AcceptedEventUuids,
    List<RejectedItem> Rejected,
    List<string> AcceptedIntervalUuids,
    List<RejectedIntervalItem>? RejectedIntervals);

public sealed record HeartbeatResponse(bool Ok, DateTimeOffset ServerTime, string Status);

public sealed record WorkDraft(
    string Id,
    string ReportDate,
    string Title,
    string GeneratedDescription,
    string? EmployeeDescription,
    int SuggestedDurationMinutes,
    string Status);

public sealed record TodayActivityEvent(
    string Id,
    string EventType,
    DateTimeOffset EventAt,
    string? FileName,
    string? ApplicationName,
    string? ExecutableName);

public sealed record TodayActivityResponse(
    bool Ok,
    string Date,
    int ActiveMinutes,
    int EventCount,
    List<TodayActivityEvent> Events,
    List<WorkDraft> Drafts);

public sealed record ApiError(string Message, int StatusCode);

public sealed record EmployeeNotification(
    string Id,
    string NotificationType,
    string Title,
    string Body,
    string? LinkUrl,
    string Priority,
    string Status,
    DateTimeOffset CreatedAt,
    string? ReadAt,
    string? TaskId,
    string? MessageId,
    string? ConversationId,
    string? SenderName,
    int ReminderCount);

public sealed record NotificationSettings(
    bool DesktopEnabled,
    bool MessageEnabled,
    bool TaskEnabled,
    bool HourlyRemindersEnabled,
    int ReminderIntervalMinutes,
    bool QuietHoursEnabled,
    string? QuietHoursStart,
    string? QuietHoursEnd,
    bool SoundEnabled,
    bool PreviewEnabled,
    string Timezone);

public sealed record NotificationPolicy(
    bool MandatoryTaskReminders,
    int MinReminderIntervalMinutes,
    int MaxReminderIntervalMinutes,
    bool QuietHoursEnforced,
    bool DesktopNotificationsRequired);

public sealed record NotificationsResponse(
    bool Ok,
    DateTimeOffset ServerTime,
    List<EmployeeNotification> Notifications,
    NotificationSettings Settings,
    int UnreadCount,
    int PendingTaskCount,
    NotificationPolicy? Policy = null);

/// <summary>
/// Small JSON file (latest.json) the app checks for updates. Written by the
/// release upload script next to the signed installer.
/// </summary>
public sealed record UpdateManifest(
    string LatestVersion,
    string? MinRequiredVersion,
    string DownloadUrl,
    string Sha256,
    string? ReleaseNotes = null,
    bool Mandatory = false)
{
    public Version Latest { get; init; } = new(0, 0, 0, 0);
    public Version? MinRequired { get; init; }
}
