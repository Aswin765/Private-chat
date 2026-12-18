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

    public PasskeyRelyingParty(string[] websiteOrigins, string? rpIdOverride, string? androidCertSha256 = null)
    {
        if (websiteOrigins.Length == 0) return;

        // Passkeys belong to the website's domain (the React app), not to this API's domain.
        RpId = string.IsNullOrWhiteSpace(rpIdOverride) ? new Uri(websiteOrigins[0]).Host : rpIdOverride.Trim();
        Fido2 = new Fido2(new Fido2Configuration
        {
            RPID = RpId,
            RPName = "The One",
            Origins = websiteOrigins.Concat(AndroidOrigins(androidCertSha256)).ToHashSet(StringComparer.Ordinal),
            TimestampDriftTolerance = 300_000,
        });
    }

    /// <summary>
    /// The Android app signs passkey requests with the origin "android:apk-key-hash:" + the base64url
    /// SHA-256 of its signing certificate (from a fingerprint like "F6:56:34:...").
    /// </summary>
    public static IEnumerable<string> AndroidOrigins(string? sha256Fingerprints) =>
        (sha256Fingerprints ?? "")
            .Split([',', ';', ' ', '\n'], StringSplitOptions.RemoveEmptyEntries)
            .Select(f => Convert.FromHexString(f.Replace(":", "")))
            .Where(b => b.Length == 32)
            .Select(b => "android:apk-key-hash:" + Convert.ToBase64String(b).TrimEnd('=').Replace('+', '-').Replace('/', '_'));
}
