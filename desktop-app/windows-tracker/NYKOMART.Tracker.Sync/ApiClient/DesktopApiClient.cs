using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using NYKOMART.Tracker.Core.Interfaces;
using NYKOMART.Tracker.Core.Models;

namespace NYKOMART.Tracker.Sync.ApiClient;

public sealed class DesktopApiException : Exception
{
    public int StatusCode { get; }
    public DesktopApiException(int statusCode, string message) : base(message) => StatusCode = statusCode;
}

/// <summary>
/// HTTPS JSON client for /api/desktop/*. Uses only the device credential;
/// the Supabase service-role key never exists in the desktop app.
/// </summary>
public sealed class DesktopApiClient : IDesktopApiClient
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);
    private readonly HttpClient _http;

    public string BaseUrl { get; set; } = string.Empty;
    public string? DeviceToken { get; set; }

    public DesktopApiClient(HttpClient? http = null)
    {
        _http = http ?? new HttpClient { Timeout = TimeSpan.FromSeconds(20) };
        _http.DefaultRequestHeaders.UserAgent.ParseAdd("NYKOMART-Tracker/1.0");
    }

    public async Task<RegisterResponse> RegisterAsync(string baseUrl, RegisterRequest request, CancellationToken ct = default)
    {
        BaseUrl = baseUrl.TrimEnd('/');
        var result = await SendAsync<RegisterResponse>(HttpMethod.Post, "/api/desktop/register", request, includeToken: false, ct);
        DeviceToken = result.DeviceToken;
        return result;
    }

    public Task<TrackerConfig> GetConfigAsync(CancellationToken ct = default) =>
        SendAsync<TrackerConfig>(HttpMethod.Get, "/api/desktop/config", null, includeToken: true, ct);

    public async Task RecordConsentAsync(string consentVersion, CancellationToken ct = default)
    {
        await SendAsync<JsonElement>(HttpMethod.Post, "/api/desktop/consent",
            new { consentVersion }, includeToken: true, ct);
    }

    public Task<HeartbeatResponse> HeartbeatAsync(string appVersion, string trackingState, int pendingEventCount, CancellationToken ct = default) =>
        SendAsync<HeartbeatResponse>(HttpMethod.Post, "/api/desktop/heartbeat",
            new { appVersion, trackingState, pendingEventCount }, includeToken: true, ct);

    public async Task PauseAsync(string state, CancellationToken ct = default)
    {
        await SendAsync<JsonElement>(HttpMethod.Post, "/api/desktop/pause",
            new { state }, includeToken: true, ct);
    }

    public Task<SyncResponse> SyncAsync(SyncRequest request, CancellationToken ct = default) =>
        SendAsync<SyncResponse>(HttpMethod.Post, "/api/desktop/sync", request, includeToken: true, ct);

    public async Task RevokeAsync(string? deviceId = null, CancellationToken ct = default)
    {
        await SendAsync<JsonElement>(HttpMethod.Post, "/api/desktop/revoke", new { deviceId }, includeToken: true, ct);
    }

    public Task<TodayActivityResponse> GetTodayActivityAsync(CancellationToken ct = default) =>
        SendAsync<TodayActivityResponse>(HttpMethod.Get, "/api/desktop/my-activity", null, includeToken: true, ct);

    public Task<FolderRequestResult> RequestFolderAsync(string path, CancellationToken ct = default) =>
        SendAsync<FolderRequestResult>(HttpMethod.Post, "/api/desktop/folder-requests",
            new { path }, includeToken: true, ct);

    public Task<InstalledApplicationsSyncResponse> SyncInstalledApplicationsAsync(List<InstalledApplication> applications, CancellationToken ct = default) =>
        SendAsync<InstalledApplicationsSyncResponse>(HttpMethod.Post, "/api/desktop/applications",
            new { applications = applications.Select(a => new { name = a.Name, executable = a.Executable }).ToList() },
            includeToken: true, ct);

    public Task<NotificationsResponse> GetNotificationsAsync(CancellationToken ct = default) =>
        SendAsync<NotificationsResponse>(HttpMethod.Get, "/api/desktop/notifications", null, includeToken: true, ct);

    public async Task SendNotificationActionAsync(string notificationId, string action, CancellationToken ct = default)
    {
        await SendAsync<JsonElement>(HttpMethod.Post, "/api/desktop/notifications",
            new { notificationId, action }, includeToken: true, ct);
    }

    private async Task<T> SendAsync<T>(HttpMethod method, string path, object? body, bool includeToken, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(BaseUrl)) throw new InvalidOperationException("Server URL is not set.");
        using var request = new HttpRequestMessage(method, BaseUrl + path);
        if (includeToken)
        {
            if (string.IsNullOrWhiteSpace(DeviceToken)) throw new InvalidOperationException("Device is not registered.");
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", DeviceToken);
        }
        if (body is not null) request.Content = JsonContent.Create(body, options: JsonOptions);

        HttpResponseMessage response;
        try
        {
            response = await _http.SendAsync(request, ct);
        }
        catch (TaskCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new HttpRequestException("Server request timed out.");
        }

        using (response)
        {
            if (!response.IsSuccessStatusCode)
            {
                var text = await response.Content.ReadAsStringAsync(ct);
                var message = "Request failed.";
                try
                {
                    using var doc = JsonDocument.Parse(text);
                    if (doc.RootElement.TryGetProperty("error", out var err) && err.ValueKind == JsonValueKind.String)
                        message = err.GetString() ?? message;
                }
                catch
                {
                    // Non-JSON error page — keep generic message.
                }
                throw new DesktopApiException((int)response.StatusCode, message);
            }
            var parsed = await response.Content.ReadFromJsonAsync<T>(JsonOptions, ct);
            return parsed ?? throw new DesktopApiException((int)response.StatusCode, "Empty server response.");
        }
    }
}
