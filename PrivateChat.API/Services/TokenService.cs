using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Tokens;
using PrivateChat.API.Data;

namespace PrivateChat.API.Services;

public record TokenPair(string AccessToken, string RefreshToken, DateTime AccessTokenExpiresAt);

public class TokenService(AppDbContext db, IOptions<JwtOptions> jwt, IOptions<AuthOptions> auth)
{
    public static SymmetricSecurityKey SigningKey(JwtOptions o) => new(Encoding.UTF8.GetBytes(o.Key));

    public async Task<TokenPair> IssueAsync(User user, Guid? familyId = null)
    {
        var expires = DateTime.UtcNow.AddMinutes(auth.Value.AccessTokenMinutes);
        var access = new JsonWebTokenHandler().CreateToken(new SecurityTokenDescriptor
        {
            Issuer = jwt.Value.Issuer,
            Audience = jwt.Value.Audience,
            Expires = expires,
            Subject = new ClaimsIdentity(
            [
                new Claim(JwtRegisteredClaimNames.Sub, user.Id.ToString()),
                new Claim(JwtRegisteredClaimNames.Email, user.Email),
            ]),
            SigningCredentials = new SigningCredentials(SigningKey(jwt.Value), SecurityAlgorithms.HmacSha256),
        });

        var raw = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32))
            .Replace('+', '-').Replace('/', '_').TrimEnd('=');

        db.RefreshTokens.Add(new RefreshToken
        {
            UserId = user.Id,
            TokenHash = Hash(raw),
            FamilyId = familyId ?? Guid.NewGuid(),
            ExpiresAt = DateTime.UtcNow.AddDays(auth.Value.RefreshTokenDays),
        });
        await db.SaveChangesAsync();

        return new TokenPair(access, raw, expires);
    }

    /// <summary>
    /// Exchanges a refresh token for a new pair. If an already-used token is presented again
    /// (possible theft), the whole token family is revoked and the user must sign in again.
    /// </summary>
    private static readonly TimeSpan RotationGrace = TimeSpan.FromSeconds(30);

    public async Task<(User user, TokenPair tokens)?> RotateAsync(string raw)
    {
        var hash = Hash(raw);
        var token = await db.RefreshTokens.FirstOrDefaultAsync(t => t.TokenHash == hash);
        if (token is null) return null;

        if (token.RevokedAt is not null)
        {
            // Two refreshes sent at once (e.g. the app and its background service) both present the same
            // token: the second one arrives just after the first rotated it. That isn't theft, so for a few
            // seconds after a rotation (not a sign-out, which revokes the whole family) give it a new pair.
            var rotatedRecently = token.RevokedAt > DateTime.UtcNow - RotationGrace
                && token.ExpiresAt > DateTime.UtcNow
                && await db.RefreshTokens.AnyAsync(t => t.FamilyId == token.FamilyId && t.RevokedAt == null && t.CreatedAt >= token.RevokedAt);
            if (rotatedRecently && await db.Users.FindAsync(token.UserId) is { } again)
                return (again, await IssueAsync(again, token.FamilyId));

            await RevokeFamilyAsync(token.FamilyId);
            return null;
        }
        if (token.ExpiresAt < DateTime.UtcNow) return null;

        var user = await db.Users.FindAsync(token.UserId);
        if (user is null) return null;

        token.RevokedAt = DateTime.UtcNow;
        var pair = await IssueAsync(user, token.FamilyId); // also saves the revocation
        return (user, pair);
    }

    public async Task RevokeAsync(string raw)
    {
        var hash = Hash(raw);
        var token = await db.RefreshTokens.FirstOrDefaultAsync(t => t.TokenHash == hash);
        if (token is not null) await RevokeFamilyAsync(token.FamilyId);
    }

    private async Task RevokeFamilyAsync(Guid familyId)
    {
        var now = DateTime.UtcNow;
        await db.RefreshTokens
            .Where(t => t.FamilyId == familyId && t.RevokedAt == null)
            .ExecuteUpdateAsync(s => s.SetProperty(t => t.RevokedAt, now));
    }

    private static string Hash(string raw) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(raw)));
}
