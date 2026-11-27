using Google.Apis.Auth;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using PrivateChat.API.Data;
using PrivateChat.API.Services;

namespace PrivateChat.API.Endpoints;

public static class AuthEndpoints
{
    public static void MapAuthEndpoints(this WebApplication app)
    {
        var g = app.MapGroup("/api/auth").RequireRateLimiting("auth");

        // Exchange a Google ID token (from "Sign in with Google") for our own session tokens.
        g.MapPost("/google", async (GoogleLoginRequest req, AppDbContext db, TokenService tokens,
            AllowList allow, IOptions<AuthOptions> auth, ILogger<Program> log) =>
        {
            if (string.IsNullOrWhiteSpace(auth.Value.GoogleClientId))
                return Results.Problem("Server is missing Auth:GoogleClientId.", statusCode: 500);

            GoogleJsonWebSignature.Payload payload;
            try
            {
                payload = await GoogleJsonWebSignature.ValidateAsync(req.Credential,
                    new GoogleJsonWebSignature.ValidationSettings { Audience = [auth.Value.GoogleClientId] });
            }
            catch (InvalidJwtException ex)
            {
                log.LogInformation("Rejected Google token: {Reason}", ex.Message);
                return Results.Unauthorized();
            }

            if (!payload.EmailVerified || string.IsNullOrEmpty(payload.Email))
                return Results.Problem("Google account email is not verified.", statusCode: 403);

            var email = AllowList.Normalize(payload.Email);
            if (!allow.IsAllowed(email))
            {
                log.LogWarning("Sign-in blocked for non-approved account {Email}", email);
                return Results.Problem("This Google account is not on the approved list.", statusCode: 403);
            }

            var user = await db.Users.FirstOrDefaultAsync(u => u.GoogleSubject == payload.Subject)
                       ?? await db.Users.FirstOrDefaultAsync(u => u.Email == email);
            if (user is null)
            {
                user = new User { Email = email, GoogleSubject = payload.Subject };
                db.Users.Add(user);
            }
            user.Email = email;
            user.GoogleSubject = payload.Subject;
            user.Name = Truncate(payload.Name ?? email.Split('@')[0], 200);
            user.PictureUrl = payload.Picture is { Length: <= 1000 } p && p.StartsWith("https://") ? p : null;
            user.LastSeenAt = DateTime.UtcNow;
            await db.SaveChangesAsync();

            var pair = await tokens.IssueAsync(user);
            return Results.Ok(new AuthResponse(pair.AccessToken, pair.RefreshToken, pair.AccessTokenExpiresAt, UserDto.From(user)));
        });

        g.MapPost("/refresh", async (RefreshRequest req, TokenService tokens, AllowList allow) =>
        {
            if (string.IsNullOrWhiteSpace(req.RefreshToken)) return Results.Unauthorized();
            var result = await tokens.RotateAsync(req.RefreshToken);
            if (result is null) return Results.Unauthorized();

            var (user, pair) = result.Value;
            if (!allow.IsAllowed(user.Email))
            {
                await tokens.RevokeAsync(pair.RefreshToken); // removed from the approved list
                return Results.Problem("This Google account is no longer approved.", statusCode: 403);
            }
            return Results.Ok(new AuthResponse(pair.AccessToken, pair.RefreshToken, pair.AccessTokenExpiresAt, UserDto.From(user)));
        });

        g.MapPost("/logout", async (RefreshRequest req, TokenService tokens) =>
        {
            if (!string.IsNullOrWhiteSpace(req.RefreshToken)) await tokens.RevokeAsync(req.RefreshToken);
            return Results.NoContent();
        });
    }

    private static string Truncate(string s, int max) => s.Length <= max ? s : s[..max];
}
