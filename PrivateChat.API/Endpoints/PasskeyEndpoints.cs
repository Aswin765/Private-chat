using System.Text.Json;
using System.Text.Json.Nodes;
using Fido2NetLib;
using Fido2NetLib.Objects;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.EntityFrameworkCore;
using PrivateChat.API.Data;
using PrivateChat.API.Hubs;
using PrivateChat.API.Services;

namespace PrivateChat.API.Endpoints;

/// <summary>
/// Fingerprint / face sign-in with WebAuthn passkeys.
///
/// A user first signs in with Google, then registers this device ("register"). The phone or laptop
/// creates a key pair that only unlocks with the owner's fingerprint, face (or device PIN); the server
/// stores just the public key. Later the user can sign in with that device alone ("login"): the server
/// sends a random challenge, the device signs it after the biometric check, and the server verifies the
/// signature. Biometric data never leaves the device. The Google allow-list still applies on every sign-in.
/// </summary>
public static class PasskeyEndpoints
{
    private const int MaxPasskeysPerUser = 10;

    public static void MapPasskeyEndpoints(this WebApplication app)
    {
        // Signed-in device management uses the normal API limits; anonymous sign-in the strict auth limits.
        var g = app.MapGroup("/api/auth/passkeys").RequireAuthorization().RequireRateLimiting("api");
        var anon = app.MapGroup("/api/auth/passkeys").RequireRateLimiting("auth");

        // ---------- Register a passkey on this device (must already be signed in) ----------

        g.MapPost("/register/options", async (HttpContext ctx, AppDbContext db, PasskeyRelyingParty rp,
            PasskeyChallengeStore flows) =>
        {
            if (rp.Fido2 is null) return NotConfigured();
            var user = await db.Users.FindAsync(ctx.User.GetUserId());
            if (user is null) return Results.Unauthorized();

            var existing = await db.Passkeys.Where(p => p.UserId == user.Id).ToListAsync();
            if (existing.Count >= MaxPasskeysPerUser)
                return Results.Problem($"You can register up to {MaxPasskeysPerUser} devices. Remove one first.", statusCode: 409);

            var options = rp.Fido2.RequestNewCredential(new RequestNewCredentialParams
            {
                User = new Fido2User { Id = user.Id.ToByteArray(), Name = user.Email, DisplayName = user.Name },
                ExcludeCredentials = existing.Select(Descriptor).ToList(),
                AuthenticatorSelection = new AuthenticatorSelection
                {
                    // The device's own fingerprint / face sensor, not a USB security key.
                    AuthenticatorAttachment = AuthenticatorAttachment.Platform,
                    // Discoverable, so the user can sign in later without typing an email.
                    ResidentKey = ResidentKeyRequirement.Required,
                    // The device must verify the person (biometric or device PIN), not just presence.
                    UserVerification = UserVerificationRequirement.Required,
                },
                AttestationPreference = AttestationConveyancePreference.None,
            });

            var json = options.ToJson();
            return OptionsResult(flows.Put("register", user.Id, json), json);
        });

        g.MapPost("/register", async (PasskeyRegisterRequest req, HttpContext ctx, AppDbContext db,
            PasskeyRelyingParty rp, PasskeyChallengeStore flows, ILogger<Program> log, CancellationToken ct) =>
        {
            if (rp.Fido2 is null) return NotConfigured();
            var userId = ctx.User.GetUserId();
            var optionsJson = flows.Take(req.FlowId, "register", userId);
            if (optionsJson is null) return Expired();

            var response = Parse<AuthenticatorAttestationRawResponse>(req.Credential);
            if (response is null) return Results.BadRequest("Malformed credential.");

            RegisteredPublicKeyCredential credential;
            try
            {
                credential = await rp.Fido2.MakeNewCredentialAsync(new MakeNewCredentialParams
                {
                    AttestationResponse = response,
                    OriginalOptions = CredentialCreateOptions.FromJson(optionsJson),
                    IsCredentialIdUniqueToUserCallback = async (p, token) =>
                    {
                        var id = WebEncoders.Base64UrlEncode(p.CredentialId);
                        return !await db.Passkeys.AnyAsync(x => x.CredentialId == id, token);
                    },
                }, ct);
            }
            catch (Fido2VerificationException ex)
            {
                log.LogInformation("Passkey registration rejected: {Reason}", ex.Message);
                return Results.Problem("This device could not be registered. Please try again.", statusCode: 400);
            }

            if (credential.User.Id is not { } handle || new Guid(handle) != userId)
                return Results.Problem("This device could not be registered. Please try again.", statusCode: 400);

            var passkey = new Passkey
            {
                UserId = userId,
                CredentialId = WebEncoders.Base64UrlEncode(credential.Id),
                PublicKey = credential.PublicKey,
                SignCount = credential.SignCount,
                Name = CleanName(req.Name),
                Transports = credential.Transports is { Length: > 0 } t
                    ? string.Join(',', t.Select(x => x.ToString().ToLowerInvariant()))
                    : null,
            };
            db.Passkeys.Add(passkey);
            await db.SaveChangesAsync(ct);
            log.LogInformation("Passkey {PasskeyId} registered for user {UserId}", passkey.Id, userId);
            return Results.Ok(PasskeyDto.From(passkey));
        });

        // ---------- Manage registered devices ----------

        g.MapGet("/", async (HttpContext ctx, AppDbContext db) =>
        {
            var userId = ctx.User.GetUserId();
            var list = await db.Passkeys.AsNoTracking().Where(p => p.UserId == userId)
                .OrderBy(p => p.CreatedAt).ToListAsync();
            return list.Select(PasskeyDto.From);
        });

        g.MapDelete("/{id:guid}", async (Guid id, HttpContext ctx, AppDbContext db) =>
        {
            var userId = ctx.User.GetUserId();
            var deleted = await db.Passkeys.Where(p => p.Id == id && p.UserId == userId).ExecuteDeleteAsync();
            return deleted > 0 ? Results.NoContent() : Results.NotFound();
        });

        // ---------- Sign in with fingerprint / face (anonymous) ----------

        anon.MapPost("/login/options", (PasskeyRelyingParty rp, PasskeyChallengeStore flows) =>
        {
            if (rp.Fido2 is null) return NotConfigured();
            // No allow-list of credentials: the device offers whichever passkey it holds for this site.
            var options = rp.Fido2.GetAssertionOptions(new GetAssertionOptionsParams
            {
                AllowedCredentials = [],
                UserVerification = UserVerificationRequirement.Required,
            });
            var json = options.ToJson();
            return OptionsResult(flows.Put("login", null, json), json);
        });

        anon.MapPost("/login", async (PasskeyLoginRequest req, AppDbContext db, PasskeyRelyingParty rp,
            PasskeyChallengeStore flows, TokenService tokens, AllowList allow, ILogger<Program> log, CancellationToken ct) =>
        {
            if (rp.Fido2 is null) return NotConfigured();
            var optionsJson = flows.Take(req.FlowId, "login", null);
            if (optionsJson is null) return Expired();

            var response = Parse<AuthenticatorAssertionRawResponse>(req.Credential);
            if (response?.RawId is not { Length: > 0 }) return Results.BadRequest("Malformed credential.");

            var credentialId = WebEncoders.Base64UrlEncode(response.RawId);
            var passkey = await db.Passkeys.FirstOrDefaultAsync(p => p.CredentialId == credentialId, ct);
            if (passkey is null)
                return Results.Problem(
                    "This fingerprint / face sign-in is no longer set up. Sign in with Google, then turn it on again in Settings.",
                    statusCode: 401);

            VerifyAssertionResult result;
            try
            {
                result = await rp.Fido2.MakeAssertionAsync(new MakeAssertionParams
                {
                    AssertionResponse = response,
                    OriginalOptions = AssertionOptions.FromJson(optionsJson),
                    StoredPublicKey = passkey.PublicKey,
                    StoredSignatureCounter = (uint)passkey.SignCount,
                    IsUserHandleOwnerOfCredentialIdCallback = (p, _) =>
                        Task.FromResult(p.UserHandle is { Length: 16 } h && new Guid(h) == passkey.UserId),
                }, ct);
            }
            catch (Fido2VerificationException ex)
            {
                log.LogWarning("Passkey sign-in rejected for passkey {PasskeyId}: {Reason}", passkey.Id, ex.Message);
                return Results.Problem("Fingerprint / face sign-in failed. Please try again.", statusCode: 401);
            }

            var user = await db.Users.FindAsync([passkey.UserId], ct);
            if (user is null) return Results.Unauthorized();
            if (!allow.IsAllowed(user.Email))
            {
                log.LogWarning("Passkey sign-in blocked for non-approved account {Email}", user.Email);
                return Results.Problem("This account is not on the approved list.", statusCode: 403);
            }

            passkey.SignCount = result.SignCount;
            passkey.LastUsedAt = DateTime.UtcNow;
            user.LastSeenAt = DateTime.UtcNow;
            await db.SaveChangesAsync(ct);

            var pair = await tokens.IssueAsync(user);
            return Results.Ok(new AuthResponse(pair.AccessToken, pair.RefreshToken, pair.AccessTokenExpiresAt, UserDto.From(user)));
        });
    }

    private static PublicKeyCredentialDescriptor Descriptor(Passkey p) =>
        new(PublicKeyCredentialType.PublicKey, WebEncoders.Base64UrlDecode(p.CredentialId),
            p.Transports?.Split(',').Select(ParseTransport).OfType<AuthenticatorTransport>().ToArray());

    private static AuthenticatorTransport? ParseTransport(string s) =>
        Enum.TryParse<AuthenticatorTransport>(s, ignoreCase: true, out var t) ? t : null;

    private static IResult OptionsResult(string flowId, string optionsJson) =>
        Results.Content(new JsonObject { ["flowId"] = flowId, ["options"] = JsonNode.Parse(optionsJson) }.ToJsonString(),
            "application/json");

    private static T? Parse<T>(JsonElement element) where T : class
    {
        try { return element.ValueKind == JsonValueKind.Object ? element.Deserialize<T>() : null; }
        catch (JsonException) { return null; }
    }

    private static string CleanName(string? name)
    {
        var s = new string((name ?? "").Where(c => !char.IsControl(c)).ToArray()).Trim();
        if (s.Length == 0) s = "This device";
        return s.Length <= 100 ? s : s[..100];
    }

    private static IResult NotConfigured() =>
        Results.Problem("Fingerprint / face sign-in isn't configured on the server.", statusCode: 501);

    private static IResult Expired() =>
        Results.Problem("The request expired. Please try again.", statusCode: 400);
}
