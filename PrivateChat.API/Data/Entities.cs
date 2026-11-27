namespace PrivateChat.API.Data;

/// <summary>A registered (allow-listed) Google account.</summary>
public class User
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public required string Email { get; set; }          // lower-case Gmail address
    public required string GoogleSubject { get; set; }  // Google's stable "sub" id
    public string Name { get; set; } = "";
    public string? PictureUrl { get; set; }

    /// <summary>ECDH P-256 public key (JWK JSON) used for end-to-end encryption. Null until the device uploads it.</summary>
    public string? PublicKey { get; set; }
    public DateTime? PublicKeyUpdatedAt { get; set; }

    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
    public DateTime LastSeenAt { get; set; } = DateTime.UtcNow;
}

/// <summary>
/// An encrypted item waiting to be delivered. The server cannot read <see cref="Payload"/>;
/// it is deleted as soon as the recipient acknowledges it.
/// </summary>
public class Envelope
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public Guid SenderId { get; set; }
    public Guid RecipientId { get; set; }

    /// <summary>"msg" (a chat message – triggers push) or "rcpt" (delivery/read receipt).</summary>
    public required string Kind { get; set; }

    /// <summary>Opaque end-to-end encrypted blob (base64 iv + ciphertext).</summary>
    public required string Payload { get; set; }

    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
}

/// <summary>An end-to-end encrypted file (image/document) waiting to be downloaded.</summary>
public class Attachment
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public Guid OwnerId { get; set; }
    public Guid RecipientId { get; set; }
    public required byte[] Data { get; set; }
    public int Size { get; set; }
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
}

/// <summary>Refresh token (only a SHA-256 hash is stored). Rotated on every use.</summary>
public class RefreshToken
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public Guid UserId { get; set; }
    public required string TokenHash { get; set; }
    public Guid FamilyId { get; set; }
    public DateTime ExpiresAt { get; set; }
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
    public DateTime? RevokedAt { get; set; }
}

/// <summary>A browser Web Push subscription for notifications while the app is closed.</summary>
public class PushSubscriptionEntity
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public Guid UserId { get; set; }
    public required string Endpoint { get; set; }
    public required string P256dh { get; set; }
    public required string Auth { get; set; }
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
}
