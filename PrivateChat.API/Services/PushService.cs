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
public class PushService(IServiceScopeFactory scopes, IOptions<PushOptions> options, ILogger<PushService> logger)
{
    private readonly WebPushClient _client = new();
    private readonly ConcurrentDictionary<Guid, DateTime> _lastPush = new();
    private static readonly TimeSpan Throttle = TimeSpan.FromSeconds(15);

    public bool Enabled => options.Value.Enabled;

    /// <summary>Fire-and-forget; never throws.</summary>
    public void NotifyNewMessage(Guid recipientId, Guid senderId, string senderName)
    {
        if (!Enabled) return;

        var now = DateTime.UtcNow;
        if (_lastPush.TryGetValue(recipientId, out var last) && now - last < Throttle) return;
        _lastPush[recipientId] = now;

        _ = Task.Run(async () =>
        {
            try
            {
                await SendAsync(recipientId, JsonSerializer.Serialize(new
                {
                    title = "PrivateChat",
                    body = $"New message from {senderName}",
                    tag = senderId.ToString(),
                }));
            }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "Push notification failed");
            }
        });
    }

    private async Task SendAsync(Guid userId, string payload)
    {
        using var scope = scopes.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var subs = await db.PushSubscriptions.Where(s => s.UserId == userId).ToListAsync();
        if (subs.Count == 0) return;

        var vapid = new VapidDetails(options.Value.Subject, options.Value.VapidPublicKey, options.Value.VapidPrivateKey);

        foreach (var s in subs)
        {
            try
            {
                await _client.SendNotificationAsync(new PushSubscription(s.Endpoint, s.P256dh, s.Auth), payload, vapid);
            }
            catch (WebPushException ex) when (ex.StatusCode is HttpStatusCode.Gone or HttpStatusCode.NotFound)
            {
                db.PushSubscriptions.Remove(s); // subscription expired / unsubscribed
            }
        }
        await db.SaveChangesAsync();
    }
}
