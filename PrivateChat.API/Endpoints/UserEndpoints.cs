using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;
using PrivateChat.API.Data;
using PrivateChat.API.Hubs;
using PrivateChat.API.Services;

namespace PrivateChat.API.Endpoints;

public static class UserEndpoints
{
    public static void MapUserEndpoints(this WebApplication app)
    {
        var g = app.MapGroup("/api/users").RequireAuthorization().RequireRateLimiting("api");

        g.MapGet("/me", async (HttpContext ctx, AppDbContext db) =>
        {
            var user = await db.Users.FindAsync(ctx.User.GetUserId());
            return user is null ? Results.Unauthorized() : Results.Ok(UserDto.From(user));
        });

        // Contacts = every other approved user who has signed in at least once.
        g.MapGet("/", async (HttpContext ctx, AppDbContext db, AllowList allow) =>
        {
            var me = ctx.User.GetUserId();
            var users = await db.Users.AsNoTracking().Where(u => u.Id != me).OrderBy(u => u.Name).ToListAsync();
            return users.Where(u => allow.IsAllowed(u.Email)).Select(UserDto.From);
        });

        // Upload this device's end-to-end encryption PUBLIC key. Private keys never leave the phone.
        g.MapPut("/me/key", async (UpdateKeyRequest req, HttpContext ctx, AppDbContext db, IHubContext<ChatHub> hub) =>
        {
            var normalized = NormalizePublicJwk(req.PublicKey);
            if (normalized is null) return Results.BadRequest("Expected an EC P-256 public key in JWK format.");

            var user = await db.Users.FindAsync(ctx.User.GetUserId());
            if (user is null) return Results.Unauthorized();

            if (user.PublicKey != normalized)
            {
                user.PublicKey = normalized;
                user.PublicKeyUpdatedAt = DateTime.UtcNow;
                await db.SaveChangesAsync();
                await hub.Clients.All.SendAsync("keyChanged", user.Id, normalized);
            }
            return Results.Ok(UserDto.From(user));
        });
    }

    /// <summary>Accepts only a public EC P-256 JWK (rejects anything containing a private "d" part).</summary>
    private static string? NormalizePublicJwk(string? json)
    {
        if (string.IsNullOrWhiteSpace(json) || json.Length > 1000) return null;
        try
        {
            var node = JsonNode.Parse(json) as JsonObject;
            if (node is null || node.ContainsKey("d")) return null;
            if ((string?)node["kty"] != "EC" || (string?)node["crv"] != "P-256") return null;
            var x = (string?)node["x"];
            var y = (string?)node["y"];
            if (x is not { Length: 43 } || y is not { Length: 43 }) return null; // 32 bytes base64url
            return JsonSerializer.Serialize(new { kty = "EC", crv = "P-256", x, y });
        }
        catch (JsonException)
        {
            return null;
        }
    }
}
