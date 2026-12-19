using System.Security.Cryptography;
using System.Text;
using Microsoft.Extensions.Options;
using PrivateChat.API.Services;

namespace PrivateChat.API.Endpoints;

public record AndroidUpdateDto(int VersionCode, string VersionName, string Notes, long Size);
public record DownloadLinkDto(string Url);

/// <summary>Lets the Android app see whether a newer version exists and download it (signed-in users only).</summary>
public static class AppUpdateEndpoints
{
    public static void MapAppUpdateEndpoints(this WebApplication app)
    {
        var g = app.MapGroup("/api/app/android").RequireAuthorization().RequireRateLimiting("api");

        g.MapGet("/", async (AppUpdateService updates) =>
        {
            if (!updates.Enabled)
                return Results.Problem("Updates aren't set up on the server (AppUpdate__GitHubToken on Render).", statusCode: 503);
            if (await updates.LatestAsync() is { } r)
                return Results.Ok(new AndroidUpdateDto(r.VersionCode, r.VersionName, r.Notes, r.Size));
            return updates.LastError is { } why ? Results.Problem(why, statusCode: 502) : Results.NoContent();
        });

        // A short-lived link on this server (not GitHub's file servers, which some mobile networks block or
        // slow down). The link works without sign-in for 15 minutes, so the app's downloader needs no token.
        g.MapGet("/download", async (HttpRequest request, AppUpdateService updates, IOptions<JwtOptions> jwt) =>
        {
            if (await updates.LatestAsync() is not { } r) return Results.NotFound();
            var expires = DateTimeOffset.UtcNow.AddMinutes(15).ToUnixTimeSeconds();
            var sig = Sign(jwt.Value.Key, r.AssetId, expires);
            return Results.Ok(new DownloadLinkDto($"{request.Scheme}://{request.Host}/api/app/android/apk/{r.AssetId}?e={expires}&s={sig}"));
        });

        app.MapGet("/api/app/android/apk/{assetId:long}", async (long assetId, long e, string s, HttpContext ctx,
            AppUpdateService updates, IOptions<JwtOptions> jwt) =>
        {
            if (e < DateTimeOffset.UtcNow.ToUnixTimeSeconds() || e > DateTimeOffset.UtcNow.AddMinutes(20).ToUnixTimeSeconds()
                || !CryptographicOperations.FixedTimeEquals(Encoding.ASCII.GetBytes(Sign(jwt.Value.Key, assetId, e)), Encoding.ASCII.GetBytes(s)))
                return Results.NotFound();

            using var res = await updates.OpenAssetAsync(assetId, ctx.RequestAborted);
            if (!res.IsSuccessStatusCode) return Results.Problem("Couldn't fetch the update from GitHub.", statusCode: 502);
            ctx.Response.ContentType = "application/vnd.android.package-archive";
            ctx.Response.Headers.CacheControl = "no-store";
            if (res.Content.Headers.ContentLength is { } len) ctx.Response.ContentLength = len;
            await using var body = await res.Content.ReadAsStreamAsync(ctx.RequestAborted);
            await body.CopyToAsync(ctx.Response.Body, 256 * 1024, ctx.RequestAborted); // streamed: never held in memory
            return Results.Empty;
        }).RequireRateLimiting("api");
    }

    private static string Sign(string key, long assetId, long expires) =>
        Convert.ToBase64String(HMACSHA256.HashData(Encoding.UTF8.GetBytes("apk-download:" + key), Encoding.UTF8.GetBytes($"{assetId}.{expires}")))
            .TrimEnd('=').Replace('+', '-').Replace('/', '_');
}
