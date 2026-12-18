using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using PrivateChat.API.Data;
using PrivateChat.API.Hubs;
using PrivateChat.API.Services;

namespace PrivateChat.API.Endpoints;

public static class PushEndpoints
{
    // Only real browser push services – prevents the server being used to call arbitrary URLs (SSRF).
    private static readonly string[] AllowedPushHosts =
    [
        "fcm.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com", ".push.apple.com",
        ".notify.windows.com", ".push.services.mozilla.com",
    ];

    public static void MapPushEndpoints(this WebApplication app)
    {
        // Public, non-secret settings the React app needs at runtime.
        app.MapGet("/api/config", (IOptions<AuthOptions> auth, IOptions<PushOptions> push, IOptions<ChatOptions> chat,
                PasskeyRelyingParty passkeys) =>
            new ClientConfig(auth.Value.GoogleClientId, push.Value.Enabled ? push.Value.VapidPublicKey : null,
                chat.Value.MaxAttachmentBytes, passkeys.Fido2 is not null))
            .RequireRateLimiting("auth");

        var g = app.MapGroup("/api/push").RequireAuthorization().RequireRateLimiting("api");

        g.MapPost("/subscribe", async (PushSubscribeRequest req, HttpContext ctx, AppDbContext db) =>
        {
            if (!IsAllowedEndpoint(req.Endpoint) || string.IsNullOrEmpty(req.P256dh) || string.IsNullOrEmpty(req.Auth)
                || req.P256dh.Length > 200 || req.Auth.Length > 100)
                return Results.BadRequest("Invalid push subscription.");

            var me = ctx.User.GetUserId();
            var existing = await db.PushSubscriptions.FirstOrDefaultAsync(s => s.Endpoint == req.Endpoint);
            if (existing is null)
            {
                db.PushSubscriptions.Add(new PushSubscriptionEntity
                    { UserId = me, Endpoint = req.Endpoint, P256dh = req.P256dh, Auth = req.Auth });
            }
            else
            {
                // A browser keeps its keys for the life of a subscription, so only that browser can know them.
                // Without this check anyone who learned the address could move another person's notifications.
                if (existing.UserId != me && (existing.P256dh != req.P256dh || existing.Auth != req.Auth))
                    return Results.Conflict("This push subscription belongs to another account.");
                existing.UserId = me;
                existing.P256dh = req.P256dh;
                existing.Auth = req.Auth;
            }

            // Keep at most 5 devices per user.
            await db.SaveChangesAsync();
            var extra = await db.PushSubscriptions.Where(s => s.UserId == me)
                .OrderByDescending(s => s.CreatedAt).Skip(5).Select(s => s.Id).ToListAsync();
            if (extra.Count > 0) await db.PushSubscriptions.Where(s => extra.Contains(s.Id)).ExecuteDeleteAsync();

            return Results.NoContent();
        });

        // The Android app registers its Firebase token here (stored as a subscription with an "fcm:" endpoint).
        g.MapPost("/fcm", async (FcmTokenRequest req, HttpContext ctx, AppDbContext db, FcmSender fcm) =>
        {
            if (string.IsNullOrWhiteSpace(req.Token) || req.Token.Length > 4096 || req.Token.Any(char.IsWhiteSpace))
                return Results.BadRequest("Invalid token.");
            var me = ctx.User.GetUserId();
            var endpoint = PushService.FcmPrefix + req.Token;
            var existing = await db.PushSubscriptions.FirstOrDefaultAsync(s => s.Endpoint == endpoint);
            if (existing is null)
                db.PushSubscriptions.Add(new PushSubscriptionEntity { UserId = me, Endpoint = endpoint, P256dh = "fcm", Auth = "fcm" });
            else if (existing.UserId != me)
                // An FCM token belongs to one app install, which holds it as a secret: another account
                // presenting it means that install signed in with another account.
                existing.UserId = me;
            await db.SaveChangesAsync();
            return Results.Ok(new { enabled = fcm.Enabled });
        });

        g.MapPost("/fcm/remove", async (FcmTokenRequest req, HttpContext ctx, AppDbContext db) =>
        {
            var me = ctx.User.GetUserId();
            var endpoint = PushService.FcmPrefix + req.Token;
            await db.PushSubscriptions.Where(s => s.UserId == me && s.Endpoint == endpoint).ExecuteDeleteAsync();
            return Results.NoContent();
        });

        g.MapPost("/unsubscribe", async (PushUnsubscribeRequest req, HttpContext ctx, AppDbContext db) =>
        {
            var me = ctx.User.GetUserId();
            await db.PushSubscriptions.Where(s => s.UserId == me && s.Endpoint == req.Endpoint).ExecuteDeleteAsync();
            return Results.NoContent();
        });
    }

    private static bool IsAllowedEndpoint(string? endpoint)
    {
        if (endpoint is null || endpoint.Length > 1000) return false;
        if (!Uri.TryCreate(endpoint, UriKind.Absolute, out var uri) || uri.Scheme != Uri.UriSchemeHttps) return false;
        var host = uri.Host.ToLowerInvariant();
        return AllowedPushHosts.Any(h => h.StartsWith('.') ? host.EndsWith(h) : host == h);
    }
}
