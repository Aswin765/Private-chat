namespace PrivateChat.API.Services;

public class AuthOptions
{
    /// <summary>OAuth 2.0 Web Client ID from Google Cloud Console (xxxx.apps.googleusercontent.com).</summary>
    public string GoogleClientId { get; set; } = "";

    /// <summary>Comma / semicolon separated list of Gmail addresses allowed to sign in.</summary>
    public string AllowedEmails { get; set; } = "";

    /// <summary>
    /// WebAuthn relying-party id for fingerprint / face sign-in (passkeys): the domain of the
    /// WEBSITE (e.g. privatechat-xyz.netlify.app), not of this API. Defaults to the host of the
    /// first Cors:AllowedOrigins entry. Changing it later invalidates every registered passkey.
    /// </summary>
    public string PasskeyRpId { get; set; } = "";

    public int AccessTokenMinutes { get; set; } = 15;
    public int RefreshTokenDays { get; set; } = 30;
}

public class JwtOptions
{
    /// <summary>HMAC secret, at least 32 random characters. Keep it secret (environment variable in production).</summary>
    public string Key { get; set; } = "";
    public string Issuer { get; set; } = "PrivateChat";
    public string Audience { get; set; } = "PrivateChat";
}

public class PushOptions
{
    public string VapidPublicKey { get; set; } = "";
    public string VapidPrivateKey { get; set; } = "";
    /// <summary>Contact for push services, e.g. "mailto:admin@example.com".</summary>
    public string Subject { get; set; } = "mailto:admin@example.com";

    public bool Enabled => !string.IsNullOrWhiteSpace(VapidPublicKey) && !string.IsNullOrWhiteSpace(VapidPrivateKey);
}

/// <summary>
/// Servers that help two phones find each other for audio/video calls (WebRTC).
/// STUN is enough on most Wi-Fi; a TURN relay is needed when both phones are behind strict
/// mobile-carrier NATs. TURN only ever relays already-encrypted call audio/video.
/// </summary>
public class RtcOptions
{
    /// <summary>Comma separated, e.g. "stun:stun.l.google.com:19302".</summary>
    public string StunUrls { get; set; } = "stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302";
    /// <summary>Comma separated, e.g. "turn:relay.example.com:3478,turns:relay.example.com:443?transport=tcp".</summary>
    public string TurnUrls { get; set; } = "";
    public string TurnUsername { get; set; } = "";
    public string TurnCredential { get; set; } = "";
}

public class ChatOptions
{
    /// <summary>Undelivered messages / files are deleted after this many days.</summary>
    public int RetentionDays { get; set; } = 30;
    public int MaxAttachmentBytes { get; set; } = 5 * 1024 * 1024;
    public int MaxPayloadChars { get; set; } = 64 * 1024;
}
