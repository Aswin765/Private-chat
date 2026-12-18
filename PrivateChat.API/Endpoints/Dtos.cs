using System.Text.Json;
using PrivateChat.API.Data;

namespace PrivateChat.API.Endpoints;

public record GoogleLoginRequest(string Credential);
public record RefreshRequest(string RefreshToken);
public record AuthResponse(string AccessToken, string RefreshToken, DateTime ExpiresAt, UserDto User);
public record UpdateKeyRequest(string PublicKey);
public record PushSubscribeRequest(string Endpoint, string P256dh, string Auth);
public record FcmTokenRequest(string Token);
public record PushUnsubscribeRequest(string Endpoint);
public record AttachmentCreated(Guid Id, int Size);
public record ClientConfig(string GoogleClientId, string? VapidPublicKey, int MaxAttachmentBytes, bool PasskeysEnabled);

public record PasskeyRegisterRequest(string FlowId, string? Name, JsonElement Credential);
public record PasskeyLoginRequest(string FlowId, JsonElement Credential);

public record PasskeyDto(Guid Id, string Name, DateTime CreatedAt, DateTime? LastUsedAt)
{
    public static PasskeyDto From(Passkey p) => new(p.Id, p.Name, p.CreatedAt, p.LastUsedAt);
}

public record UserDto(Guid Id, string Email, string Name, string? PictureUrl, string? PublicKey, DateTime LastSeenAt)
{
    public static UserDto From(User u) => new(u.Id, u.Email, u.Name, u.PictureUrl, u.PublicKey, u.LastSeenAt);
}
