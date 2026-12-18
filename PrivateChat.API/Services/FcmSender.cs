using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using Google.Apis.Auth.OAuth2;
using Microsoft.Extensions.Options;

namespace PrivateChat.API.Services;

/// <summary>
/// Sends data-only notifications to the Android app through Firebase Cloud Messaging (HTTP v1).
/// Like web push, it carries only who wrote or called, never message content.
/// Turned off until Fcm:ServiceAccountJson is set.
/// </summary>
public sealed class FcmSender
{
    private readonly IHttpClientFactory _http;
    private readonly ILogger<FcmSender> _logger;
    private readonly ITokenAccess? _credential;
    private readonly string? _projectId;

    public FcmSender(IOptions<FcmOptions> options, IHttpClientFactory http, ILogger<FcmSender> logger)
    {
        _http = http;
        _logger = logger;
        var json = options.Value.ServiceAccountJson;
        if (string.IsNullOrWhiteSpace(json)) return;
        try
        {
            using var doc = JsonDocument.Parse(json);
            _projectId = doc.RootElement.GetProperty("project_id").GetString();
            _credential = CredentialFactory.FromJson<ServiceAccountCredential>(json)
                .ToGoogleCredential()
                .CreateScoped("https://www.googleapis.com/auth/firebase.messaging");
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Fcm:ServiceAccountJson is not a valid service account key; Android notifications are off.");
            _credential = null;
        }
    }

    public bool Enabled => _credential is not null && !string.IsNullOrEmpty(_projectId);

    public enum Result { Sent, TokenGone, Failed }

    public async Task<Result> SendAsync(string token, IReadOnlyDictionary<string, string> data, int ttlSeconds)
    {
        if (!Enabled) return Result.Failed;
        var accessToken = await _credential!.GetAccessTokenForRequestAsync();
        using var req = new HttpRequestMessage(HttpMethod.Post, $"https://fcm.googleapis.com/v1/projects/{_projectId}/messages:send")
        {
            Content = JsonContent.Create(new
            {
                message = new
                {
                    token,
                    data,
                    // High priority wakes the phone from Doze so a call can ring straight away.
                    android = new { priority = "high", ttl = $"{ttlSeconds}s" },
                },
            }),
        };
        req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", accessToken);
        using var res = await _http.CreateClient().SendAsync(req);
        if (res.IsSuccessStatusCode) return Result.Sent;

        var body = await res.Content.ReadAsStringAsync();
        // The app was uninstalled or the token was replaced.
        if (res.StatusCode == System.Net.HttpStatusCode.NotFound || body.Contains("UNREGISTERED")) return Result.TokenGone;
        _logger.LogWarning("FCM send failed: {Status} {Body}", (int)res.StatusCode, body.Length > 300 ? body[..300] : body);
        return Result.Failed;
    }
}
