using Microsoft.Extensions.Options;
using PrivateChat.API.Services;

namespace PrivateChat.API.Endpoints;

/// <summary>
/// Lets the server's owner restart it from the app. The process exits and Render starts it again
/// (about a minute); every app reconnects by itself and sends what's waiting.
/// </summary>
public static class AdminEndpoints
{
    private static DateTime _lastRestart = DateTime.MinValue;

    public static void MapAdminEndpoints(this WebApplication app)
    {
        var g = app.MapGroup("/api/admin").RequireAuthorization().RequireRateLimiting("auth");

        g.MapGet("/", (HttpContext ctx, IOptions<AuthOptions> auth) => Results.Ok(new { isAdmin = IsAdmin(ctx, auth.Value) }));

        g.MapPost("/restart", (HttpContext ctx, IOptions<AuthOptions> auth, ILoggerFactory logs) =>
        {
            if (!IsAdmin(ctx, auth.Value)) return Results.Forbid();
            if (DateTime.UtcNow - _lastRestart < TimeSpan.FromMinutes(2))
                return Results.Problem("The server is already restarting.", statusCode: StatusCodes.Status429TooManyRequests);
            _lastRestart = DateTime.UtcNow;
            logs.CreateLogger("Admin").LogWarning("Restart requested from the app");
            // Answer first, then exit with an error code so Render starts the service again.
            _ = Task.Run(async () =>
            {
                await Task.Delay(1500);
                Environment.Exit(1);
            });
            return Results.Accepted();
        });
    }

    private static bool IsAdmin(HttpContext ctx, AuthOptions auth)
    {
        var email = ctx.User.FindFirst("email")?.Value;
        if (string.IsNullOrWhiteSpace(email)) return false;
        return auth.AdminEmails.Split([',', ';', ' '], StringSplitOptions.RemoveEmptyEntries)
            .Any(a => string.Equals(a.Trim(), email.Trim(), StringComparison.OrdinalIgnoreCase));
    }
}
