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
    UserDirectory users,
    BackgroundDb background,
    AllowList allow,
    IOptions<ChatOptions> chat) : Hub
{
    private Guid Me => Context.User.GetUserId();

    public override async Task OnConnectedAsync()
    {
        // The access token may predate the user's removal from the approved list.
        var email = Context.User?.FindFirst("email")?.Value;
        if (email is null || !allow.IsAllowed(email))
            throw new HubException("This account is no longer approved.");

        // A connection alone isn't "online": the app reports when it's open on screen (SetActive).
        presence.Connected(Me);
        await base.OnConnectedAsync();
    }

    public override async Task OnDisconnectedAsync(Exception? exception)
    {
        if (presence.Disconnected(Me, Context.ConnectionId)) // was open on screen: now last seen
        {
            TouchLastSeen();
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

        // Cached lookups: no database round trips here once the users are known.
        var senderName = await users.NameAsync(Me) ?? throw new HubException("Unknown sender.");
        if (await users.EmailAsync(req.To) is not { } toEmail || !allow.IsAllowed(toEmail))
            throw new HubException("Unknown recipient.");

        // Stored messages wait until the recipient comes online: cap how many one sender can pile up.
        var online = presence.IsOnline(req.To);
        if (!online)
        {
            var me = Me;
            var waiting = await db.Envelopes.CountAsync(e => e.SenderId == me && e.RecipientId == req.To);
            if (waiting >= chat.Value.MaxPendingEnvelopesPerRecipient)
                throw new HubException("Too many messages are waiting for this contact to come online.");
        }

        var env = new Envelope
        {
            Id = Guid.CreateVersion7(), CreatedAt = DateTime.UtcNow,
            SenderId = Me, RecipientId = req.To, Kind = req.Kind, Payload = req.Payload,
        };
        db.Envelopes.Add(env);

        // Relay to an online recipient straight away and store the copy at the same time, instead of
        // making the recipient wait for the database write. The stored copy is what makes delivery
        // reliable: it stays until the recipient acknowledges it (see Ack), and clients ignore duplicates.
        var save = db.SaveChangesAsync();
        var relay = online
            ? Clients.User(req.To.ToString()).SendAsync("envelope", new EnvelopeDto(env.Id, env.SenderId, env.Kind, env.Payload, env.CreatedAt))
            : Task.CompletedTask;
        await Task.WhenAll(save, relay);

        // Push unless the recipient has the app open on screen. "Online" alone is not enough: a phone
        // with the app in the background keeps its connection for a while but shows nothing.
        if (env.Kind == "msg" && !presence.IsActive(req.To))
            push.NotifyNewMessage(req.To, Me, senderName);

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
        var me = Me;
        var deleted = await db.Envelopes.Where(e => e.RecipientId == me && ids.Contains(e.Id)).ExecuteDeleteAsync();

        // A live message can be acknowledged before the sender's copy has finished saving.
        // Try again shortly so it isn't delivered a second time on the next sync.
        if (deleted < ids.Length)
            background.Run(d => d.Envelopes.Where(e => e.RecipientId == me && ids.Contains(e.Id)).ExecuteDeleteAsync(),
                TimeSpan.FromSeconds(5));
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
            await Clients.User(req.To.ToString()).SendAsync("signal", Me, req.Payload);

        // Ring the phone with a push whenever the app isn't open on screen, even if it still holds a
        // connection: a backgrounded or sleeping phone can't ring by itself.
        if (req.Ring && !presence.IsActive(req.To))
        {
            var caller = await users.NameAsync(Me);
            if (caller is not null && await users.EmailAsync(req.To) is { } toEmail && allow.IsAllowed(toEmail))
                push.NotifyIncomingCall(req.To, Me, caller);
        }
        return online;
    }

    /// <summary>The client reports whether the app is visible on screen (decides whether pushes are needed).</summary>
    public async Task SetActive(bool active)
    {
        if (!presence.SetActive(Me, Context.ConnectionId, active)) return;
        TouchLastSeen();
        await Clients.Others.SendAsync("presence", Me, active, DateTime.UtcNow);
    }

    public async Task Typing(Guid to)
    {
        if (!limiter.TryAcquire(Me, 1)) return; // silently drop
        await Clients.User(to.ToString()).SendAsync("typing", Me);
    }

    public Task<Guid[]> Online() => Task.FromResult(presence.ActiveUsers.ToArray());

    private void Limit(int cost)
    {
        if (!limiter.TryAcquire(Me, cost)) throw new HubException("Slow down – too many requests.");
    }

    private void TouchLastSeen()
    {
        var me = Me;
        var now = DateTime.UtcNow;
        background.Run(d => d.Users.Where(u => u.Id == me).ExecuteUpdateAsync(s => s.SetProperty(u => u.LastSeenAt, now)));
    }
}

/// <summary>
/// Checks the approved list on every hub call, not only on connect, so removing someone from the
/// list cuts off a connection that is already open (their access token can last up to 15 minutes).
/// </summary>
public sealed class AllowListHubFilter(AllowList allow) : IHubFilter
{
    public async ValueTask<object?> InvokeMethodAsync(HubInvocationContext ctx, Func<HubInvocationContext, ValueTask<object?>> next)
    {
        var email = ctx.Context.User?.FindFirst("email")?.Value;
        if (email is null || !allow.IsAllowed(email))
        {
            ctx.Context.Abort();
            throw new HubException("This account is no longer approved.");
        }
        return await next(ctx);
    }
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
