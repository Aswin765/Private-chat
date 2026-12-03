using System.Security.Claims;
using System.Threading.RateLimiting;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using PrivateChat.API.Data;
using PrivateChat.API.Services;

namespace PrivateChat.API.Hubs;

public record SendRequest(Guid To, string Kind, string Payload);
public record SendResult(Guid Id, DateTime CreatedAt);
public record SignalRequest(Guid To, string Payload, bool Ring);
public record EnvelopeDto(Guid Id, Guid From, string Kind, string Payload, DateTime CreatedAt);

/// <summary>
/// Real-time relay. Every message is end-to-end encrypted by the clients; the hub only stores
/// the opaque payload until the recipient acknowledges it, then deletes it.
/// Client events: "envelope", "presence", "typing", "keyChanged".
/// </summary>
[Authorize]
public class ChatHub(
    AppDbContext db,
    PresenceTracker presence,
    PushService push,
    HubRateLimiter limiter,
    IOptions<ChatOptions> chat) : Hub
{
    private Guid Me => Context.User.GetUserId();

    public override async Task OnConnectedAsync()
    {
        if (presence.Connected(Me))
            await Clients.Others.SendAsync("presence", Me, true, DateTime.UtcNow);
        await TouchLastSeen();
        await base.OnConnectedAsync();
    }

    public override async Task OnDisconnectedAsync(Exception? exception)
    {
        if (presence.Disconnected(Me))
        {
            await TouchLastSeen();
            await Clients.Others.SendAsync("presence", Me, false, DateTime.UtcNow);
        }
        await base.OnDisconnectedAsync(exception);
    }

    /// <summary>Stores and relays an encrypted envelope. Returns the server id (single tick on the client).</summary>
    public async Task<SendResult> Send(SendRequest req)
    {
        Limit(1);

        // msg = chat message, rcpt = delivery/read receipt, ctl = control (e.g. "delete for everyone").
        if (req.Kind is not ("msg" or "rcpt" or "ctl")) throw new HubException("Invalid kind.");
        if (string.IsNullOrEmpty(req.Payload) || req.Payload.Length > chat.Value.MaxPayloadChars)
            throw new HubException("Invalid payload size.");
        if (req.To == Me) throw new HubException("Cannot send to yourself.");

        var sender = await db.Users.AsNoTracking().FirstOrDefaultAsync(u => u.Id == Me)
                     ?? throw new HubException("Unknown sender.");
        if (!await db.Users.AnyAsync(u => u.Id == req.To)) throw new HubException("Unknown recipient.");

        var env = new Envelope { SenderId = Me, RecipientId = req.To, Kind = req.Kind, Payload = req.Payload };
        db.Envelopes.Add(env);
        await db.SaveChangesAsync();

        await Clients.User(req.To.ToString())
            .SendAsync("envelope", new EnvelopeDto(env.Id, env.SenderId, env.Kind, env.Payload, env.CreatedAt));

        if (env.Kind == "msg" && !presence.IsOnline(req.To))
            push.NotifyNewMessage(req.To, Me, sender.Name);

        return new SendResult(env.Id, env.CreatedAt);
    }

    /// <summary>Everything that arrived while this user was offline (oldest first).</summary>
    public async Task<List<EnvelopeDto>> Pending()
    {
        Limit(1);
        return await db.Envelopes.AsNoTracking()
            .Where(e => e.RecipientId == Me)
            .OrderBy(e => e.CreatedAt)
            .Take(300)
            .Select(e => new EnvelopeDto(e.Id, e.SenderId, e.Kind, e.Payload, e.CreatedAt))
            .ToListAsync();
    }

    /// <summary>The recipient has safely stored these envelopes on the phone – delete them from the server.</summary>
    public async Task Ack(Guid[] ids)
    {
        Limit(1);
        if (ids.Length == 0) return;
        if (ids.Length > 500) throw new HubException("Too many ids.");
        await db.Envelopes.Where(e => e.RecipientId == Me && ids.Contains(e.Id)).ExecuteDeleteAsync();
    }

    /// <summary>
    /// Live relay for call set-up and live-location updates. The payload is end-to-end encrypted and is
    /// NEVER stored: if the recipient is offline it is dropped. Returns whether the recipient is online.
    /// With Ring = true (a call offer) an offline recipient gets an "Incoming call" push notification.
    /// </summary>
    public async Task<bool> Signal(SignalRequest req)
    {
        Limit(1);
        if (req.To == Me) throw new HubException("Cannot signal yourself.");
        if (string.IsNullOrEmpty(req.Payload) || req.Payload.Length > 32 * 1024) throw new HubException("Invalid payload size.");

        var online = presence.IsOnline(req.To);
        if (online)
        {
            await Clients.User(req.To.ToString()).SendAsync("signal", Me, req.Payload);
        }
        else if (req.Ring)
        {
            var caller = await db.Users.AsNoTracking().Where(u => u.Id == Me).Select(u => u.Name).FirstOrDefaultAsync();
            if (caller is not null && await db.Users.AnyAsync(u => u.Id == req.To))
                push.NotifyIncomingCall(req.To, Me, caller);
        }
        return online;
    }

    public async Task Typing(Guid to)
    {
        if (!limiter.TryAcquire(Me, 1)) return; // silently drop
        await Clients.User(to.ToString()).SendAsync("typing", Me);
    }

    public Task<Guid[]> Online() => Task.FromResult(presence.OnlineUsers.ToArray());

    private void Limit(int cost)
    {
        if (!limiter.TryAcquire(Me, cost)) throw new HubException("Slow down – too many requests.");
    }

    private Task TouchLastSeen() =>
        db.Users.Where(u => u.Id == Me).ExecuteUpdateAsync(s => s.SetProperty(u => u.LastSeenAt, DateTime.UtcNow));
}

/// <summary>Per-user token bucket for hub calls (about 3 calls/second sustained, bursts up to 60).</summary>
public sealed class HubRateLimiter : IDisposable
{
    private readonly PartitionedRateLimiter<Guid> _limiter = PartitionedRateLimiter.Create<Guid, Guid>(id =>
        RateLimitPartition.GetTokenBucketLimiter(id, _ => new TokenBucketRateLimiterOptions
        {
            TokenLimit = 60,
            TokensPerPeriod = 3,
            ReplenishmentPeriod = TimeSpan.FromSeconds(1),
            QueueLimit = 0,
            AutoReplenishment = true,
        }));

    public bool TryAcquire(Guid user, int cost)
    {
        using var lease = _limiter.AttemptAcquire(user, cost);
        return lease.IsAcquired;
    }

    public void Dispose() => _limiter.Dispose();
}

/// <summary>SignalR addresses users by the JWT "sub" claim (our user id).</summary>
public class SubUserIdProvider : IUserIdProvider
{
    public string? GetUserId(HubConnectionContext connection) => connection.User?.FindFirst("sub")?.Value;
}

public static class ClaimsExtensions
{
    public static Guid GetUserId(this ClaimsPrincipal? user) =>
        Guid.TryParse(user?.FindFirst("sub")?.Value, out var id)
            ? id
            : throw new UnauthorizedAccessException("Missing user id.");
}
