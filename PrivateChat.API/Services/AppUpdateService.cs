using System.Net.Http.Headers;
using System.Text.Json;
using Microsoft.Extensions.Options;

namespace PrivateChat.API.Services;

public record AndroidRelease(int VersionCode, string VersionName, string Notes, long Size, long AssetId);

/// <summary>
/// The newest Android build, read from the GitHub releases the Android repository's build publishes
/// (tag "build-&lt;versionCode&gt;", asset "the-one.apk"). The repository is private, so the server holds the
/// token and hands the app a short-lived download link; the app never sees the token.
/// </summary>
public sealed class AppUpdateService(IOptions<AppUpdateOptions> options, IHttpClientFactory http, ILogger<AppUpdateService> logger)
{
    private static readonly TimeSpan CacheFor = TimeSpan.FromMinutes(5);
    private (AndroidRelease? Release, DateTime At)? _cache;

    public bool Enabled => !string.IsNullOrWhiteSpace(options.Value.GitHubToken);

    /// <summary>Why the last check found nothing, in words the app can show (null when it worked).</summary>
    public string? LastError { get; private set; }

    public async Task<AndroidRelease?> LatestAsync()
    {
        if (!Enabled) return null;
        if (_cache is { } c && DateTime.UtcNow - c.At < CacheFor) return c.Release;

        AndroidRelease? release = null;
        try
        {
            using var client = Client();
            using var res = await client.GetAsync($"https://api.github.com/repos/{options.Value.Repository}/releases/latest");
            if (res.IsSuccessStatusCode)
            {
                using var doc = JsonDocument.Parse(await res.Content.ReadAsStringAsync());
                var r = doc.RootElement;
                var tag = r.GetProperty("tag_name").GetString() ?? "";
                var asset = r.GetProperty("assets").EnumerateArray()
                    .FirstOrDefault(a => a.GetProperty("name").GetString()?.EndsWith(".apk") == true);
                if (tag.StartsWith("build-") && int.TryParse(tag["build-".Length..], out var code) && asset.ValueKind == JsonValueKind.Object)
                    release = new AndroidRelease(code, r.GetProperty("name").GetString() ?? tag,
                        r.TryGetProperty("body", out var b) ? b.GetString() ?? "" : "",
                        asset.GetProperty("size").GetInt64(), asset.GetProperty("id").GetInt64());
            }
            else if (res.StatusCode != System.Net.HttpStatusCode.NotFound)
            {
                logger.LogWarning("GitHub release check failed: {Status}", (int)res.StatusCode);
                LastError = res.StatusCode is System.Net.HttpStatusCode.Unauthorized or System.Net.HttpStatusCode.Forbidden
                    ? "GitHub didn't accept the server's token (AppUpdate__GitHubToken on Render)."
                    : $"GitHub answered {(int)res.StatusCode}.";
                return _cache?.Release; // keep the last answer rather than hide an update
            }
            else
            {
                LastError = "GitHub found no release. Check that the token can read the private-chat-android repository.";
            }
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "GitHub release check failed");
            LastError = "The server couldn't reach GitHub.";
            return _cache?.Release;
        }
        if (release is not null) LastError = null;
        _cache = (release, DateTime.UtcNow);
        return release;
    }

    /// <summary>A download link for the APK that works for a few minutes without a token.</summary>
    public async Task<string?> DownloadUrlAsync(long assetId)
    {
        using var req = new HttpRequestMessage(HttpMethod.Get, $"https://api.github.com/repos/{options.Value.Repository}/releases/assets/{assetId}");
        req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/octet-stream"));
        using var client = Client(followRedirects: false);
        using var res = await client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead);
        var location = res.Headers.Location;
        return location is { IsAbsoluteUri: true, Scheme: "https" } ? location.ToString() : null;
    }

    /// <summary>
    /// Opens the APK download from GitHub, for the server to pass on. Phones on some networks can't reach
    /// GitHub's file servers, so the app downloads through this server instead. The caller disposes it.
    /// </summary>
    public async Task<HttpResponseMessage> OpenAssetAsync(long assetId, CancellationToken ct)
    {
        var client = Client();
        client.Timeout = TimeSpan.FromMinutes(10);
        var req = new HttpRequestMessage(HttpMethod.Get, $"https://api.github.com/repos/{options.Value.Repository}/releases/assets/{assetId}");
        req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/octet-stream"));
        // GitHub answers with a redirect to its file servers; HttpClient drops the token when it follows it.
        return await client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, ct);
    }

    private HttpClient Client(bool followRedirects = true)
    {
        var client = followRedirects
            ? http.CreateClient()
            : new HttpClient(new HttpClientHandler { AllowAutoRedirect = false });
        client.DefaultRequestHeaders.UserAgent.ParseAdd("PrivateChat-API");
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", options.Value.GitHubToken);
        client.DefaultRequestHeaders.Add("X-GitHub-Api-Version", "2022-11-28");
        client.Timeout = TimeSpan.FromSeconds(20);
        return client;
    }
}
