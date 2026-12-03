using Microsoft.Extensions.Options;
using PrivateChat.API.Services;

namespace PrivateChat.API.Endpoints;

public record IceServer(string[] Urls, string? Username = null, string? Credential = null);
public record IceConfig(IceServer[] IceServers);

public static class RtcEndpoints
{
    public static void MapRtcEndpoints(this WebApplication app)
    {
        // Only signed-in (approved) users get the TURN credentials.
        app.MapGet("/api/rtc/ice", (IOptions<RtcOptions> rtc) =>
        {
            var o = rtc.Value;
            static string[] Split(string s) => s.Split([',', ';', ' '], StringSplitOptions.RemoveEmptyEntries);

            var servers = new List<IceServer>();
            var stun = Split(o.StunUrls);
            if (stun.Length > 0) servers.Add(new IceServer(stun));
            var turn = Split(o.TurnUrls);
            if (turn.Length > 0) servers.Add(new IceServer(turn, o.TurnUsername, o.TurnCredential));
            return new IceConfig([.. servers]);
        })
        .RequireAuthorization()
        .RequireRateLimiting("api");
    }
}
