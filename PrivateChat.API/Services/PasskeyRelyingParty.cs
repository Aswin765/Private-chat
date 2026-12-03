using Fido2NetLib;

namespace PrivateChat.API.Services;

/// <summary>
/// WebAuthn (passkey) settings for fingerprint / face sign-in. <see cref="Fido2"/> is null when the
/// website's origin isn't known (Cors:AllowedOrigins empty), which turns the feature off.
/// </summary>
public sealed class PasskeyRelyingParty
{
    public Fido2? Fido2 { get; }
    public string? RpId { get; }

    public PasskeyRelyingParty(string[] websiteOrigins, string? rpIdOverride)
    {
        if (websiteOrigins.Length == 0) return;

        // Passkeys belong to the website's domain (the React app), not to this API's domain.
        RpId = string.IsNullOrWhiteSpace(rpIdOverride) ? new Uri(websiteOrigins[0]).Host : rpIdOverride.Trim();
        Fido2 = new Fido2(new Fido2Configuration
        {
            RPID = RpId,
            RPName = "PrivateChat",
            Origins = websiteOrigins.ToHashSet(StringComparer.OrdinalIgnoreCase),
            TimestampDriftTolerance = 300_000,
        });
    }
}
