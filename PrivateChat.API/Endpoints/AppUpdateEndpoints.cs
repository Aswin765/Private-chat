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
            await updates.LatestAsync() is { } r
                ? Results.Ok(new AndroidUpdateDto(r.VersionCode, r.VersionName, r.Notes, r.Size))
                : Results.NoContent());

        g.MapGet("/download", async (AppUpdateService updates) =>
        {
            if (await updates.LatestAsync() is not { } r) return Results.NotFound();
            return await updates.DownloadUrlAsync(r.AssetId) is { } url
                ? Results.Ok(new DownloadLinkDto(url))
                : Results.Problem("Couldn't get the download link.", statusCode: StatusCodes.Status502BadGateway);
        });
    }
}
