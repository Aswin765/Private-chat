using System.Collections.Concurrent;
using System.Net;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using PrivateChat.API.Data;
using WebPush;

namespace PrivateChat.API.Services;

/// <summary>
/// Sends Web Push notifications. The notification never contains message content
/// (the server can't read it anyway) – only "New message" and the sender's id.
/// </summary>
public class PushService(IServiceScopeFactory scopes, IOptions<PushOptions> options, FcmSender fcm, ILogger<PushService> logger)
{
    public const string AppName = "The One";

    /// <summary>Android app devices are stored as push subscriptions whose endpoint is "fcm:" + the FCM token.</summary>
    public const string FcmPrefix = "fcm:";

    private readonly WebPushClient _client = new();
    // Per (recipient, sender): a burst of messages from one person gives one notification,
    // but a message from someone else is never swallowed.
    private readonly ConcurrentDictionary<(Guid, Guid), DateTime> _lastPush = new();
    private static readonly TimeSpan Throttle = TimeSpan.FromSeconds(4);

    public bool Enabled => options.Value.Enabled || fcm.Enabled;

    /// <summary>Fire-and-forget; never throws.</summary>
    public void NotifyNewMessage(Guid recipientId, Guid senderId, string senderName)
    {
        if (!Enabled) return;

        var now = DateTime.UtcNow;
        if (_lastPush.TryGetValue((recipientId, senderId), out var last) && now - last < Throttle) return;
        _lastPush[(recipientId, senderId)] = now;

        _ = Task.Run(async () =>
        {
            try
            {
                await SendAsync(recipientId, JsonSerializer.Serialize(new
                {
                    title = AppName,
                    body = $"New message from {senderName}",
                    tag = senderId.ToString(),
                    peerId = senderId.ToString(),
                    kind = "msg",
                }), ttlSeconds: 24 * 3600);
            }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "Push notification failed");
            }
        });
    }

    private readonly ConcurrentDictionary<(Guid, Guid), DateTime> _lastCallPush = new();

    /// <summary>"Incoming call" notification for a recipient whose app isn't open. Fire-and-forget; never throws.</summary>
    public void NotifyIncomingCall(Guid recipientId, Guid callerId, string callerName)
    {
        if (!Enabled) return;

        // The caller re-sends the offer every few seconds while ringing – notify once per ring.
        var now = DateTime.UtcNow;
        if (_lastCallPush.TryGetValue((recipientId, callerId), out var last) && now - last < TimeSpan.FromSeconds(50)) return;
        _lastCallPush[(recipientId, callerId)] = now;

        _ = Task.Run(async () =>
        {
            try
            {
                await SendAsync(recipientId, JsonSerializer.Serialize(new
                {
                    title = AppName,
                    body = $"📞 Incoming call from {callerName}",
                    tag = $"call-{callerId}",
                    peerId = callerId.ToString(),
                    kind = "call",
                }), ttlSeconds: 60); // a call that reaches the phone later than this has stopped ringing
            }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "Call push notification failed");
            }
        });
    }

    private async Task SendAsync(Guid userId, string payload, int ttlSeconds)
    {
        using var scope = scopes.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var subs = await db.PushSubscriptions.Where(s => s.UserId == userId).ToListAsync();
        if (subs.Count == 0) return;

        var sendOptions = !options.Value.Enabled ? [] : new Dictionary<string, object>
        {
            ["vapidDetails"] = new VapidDetails(options.Value.Subject, options.Value.VapidPublicKey, options.Value.VapidPrivateKey),
            ["TTL"] = ttlSeconds,
            // High urgency: Android delivers it straight away even when the phone is idle (Doze).
            ["headers"] = new Dictionary<string, object> { ["Urgency"] = "high" },
        };

        var removed = false;
        foreach (var s in subs)
        {
            if (s.Endpoint.StartsWith(FcmPrefix))
            {
                if (await SendFcmAsync(s.Endpoint[FcmPrefix.Length..], payload, ttlSeconds) == FcmSender.Result.TokenGone)
                {
                    db.PushSubscriptions.Remove(s);
                    removed = true;
                }
                continue;
            }
            if (!options.Value.Enabled) continue;
            try
            {
                await _client.SendNotificationAsync(new PushSubscription(s.Endpoint, s.P256dh, s.Auth), payload, sendOptions);
            }
            catch (WebPushException ex) when (ex.StatusCode is HttpStatusCode.Gone or HttpStatusCode.NotFound)
            {
                db.PushSubscriptions.Remove(s); // subscription expired / unsubscribed
                removed = true;
            }
            catch (Exception ex)
            {
                // One broken device must not stop the others from being notified.
                logger.LogWarning(ex, "Push to one device failed");
            }
        }
        if (removed) await db.SaveChangesAsync();
    }

    private async Task<FcmSender.Result> SendFcmAsync(string token, string payload, int ttlSeconds)
    {
        try
        {
            // FCM data values must be strings: pass the same fields the web notification has.
            using var doc = JsonDocument.Parse(payload);
            var data = doc.RootElement.EnumerateObject().ToDictionary(p => p.Name, p => p.Value.ToString());
            return await fcm.SendAsync(token, data, ttlSeconds);
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "Push to one Android device failed");
            return FcmSender.Result.Failed;
        }
    }
}
