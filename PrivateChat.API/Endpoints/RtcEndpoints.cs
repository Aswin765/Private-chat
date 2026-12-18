using System.Security.Cryptography;
using System.Text;
using Microsoft.Extensions.Options;
using PrivateChat.API.Hubs;
using PrivateChat.API.Services;

namespace PrivateChat.API.Endpoints;

public record IceServer(string[] Urls, string? Username = null, string? Credential = null);
public record IceConfig(IceServer[] IceServers);

/// <summary>STUN / TURN servers for voice and video calls.</summary>
public static class RtcEndpoints
{
    public static void MapRtcEndpoints(this WebApplication app)
    {
        app.MapGet("/api/rtc/ice", (HttpContext ctx, IOptions<RtcOptions> rtc) =>
        {
            var o = rtc.Value;
            static string[] Split(string s) => s.Split([',', ';', ' '], StringSplitOptions.RemoveEmptyEntries);
            var servers = new List<IceServer>();
            var stun = Split(o.StunUrls);
            if (stun.Length > 0) servers.Add(new IceServer(stun));
            var turn = Split(o.TurnUrls);
            if (turn.Length > 0)
            {
                if (!string.IsNullOrWhiteSpace(o.TurnSecret))
                {
                    var (user, credential) = TurnCredentials(o.TurnSecret, ctx.User.GetUserId(), o.TurnCredentialHours, DateTimeOffset.UtcNow);
                    servers.Add(new IceServer(turn, user, credential));
                }
                else
                {
                    servers.Add(new IceServer(turn, o.TurnUsername, o.TurnCredential));
                }
            }
            return new IceConfig([.. servers]);
        })
        .RequireAuthorization()
        .RequireRateLimiting("api");
    }

    /// <summary>
    /// Time-limited TURN credentials (the "TURN REST API" scheme coturn and most TURN services accept):
    /// username = "expiry:userId", password = base64(HMAC-SHA1(secret, username)). They stop working after
    /// the expiry, so a copied password can't be used to relay traffic for long.
    /// </summary>
    public static (string Username, string Credential) TurnCredentials(string secret, Guid userId, int hours, DateTimeOffset now)
    {
        var expires = now.AddHours(Math.Clamp(hours, 1, 48)).ToUnixTimeSeconds();
        var username = $"{expires}:{userId:N}";
        var hash = HMACSHA1.HashData(Encoding.UTF8.GetBytes(secret), Encoding.UTF8.GetBytes(username));
        return (username, Convert.ToBase64String(hash));
    }
}
