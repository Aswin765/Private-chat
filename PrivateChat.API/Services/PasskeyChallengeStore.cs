using System.Security.Cryptography;
using Microsoft.Extensions.Caching.Memory;

namespace PrivateChat.API.Services;

/// <summary>
/// Holds the WebAuthn options (with their random challenge) between the "options" and "verify"
/// steps of a passkey ceremony. Each entry is single-use and expires after a few minutes.
/// In-memory: fine for the single API instance this app runs as.
/// </summary>
public sealed class PasskeyChallengeStore : IDisposable
{
    private static readonly TimeSpan Lifetime = TimeSpan.FromMinutes(5);
    private readonly MemoryCache _cache = new(new MemoryCacheOptions { SizeLimit = 10_000 });

    private sealed record Entry(string Kind, Guid? UserId, string OptionsJson);

    /// <summary>Stores the options and returns an opaque flow id for the client to send back.</summary>
    public string Put(string kind, Guid? userId, string optionsJson)
    {
        var flowId = Convert.ToHexString(RandomNumberGenerator.GetBytes(16));
        _cache.Set(flowId, new Entry(kind, userId, optionsJson),
            new MemoryCacheEntryOptions { AbsoluteExpirationRelativeToNow = Lifetime, Size = 1 });
        return flowId;
    }

    /// <summary>Removes and returns the options if the flow exists, matches the kind and belongs to the user.</summary>
    public string? Take(string? flowId, string kind, Guid? userId)
    {
        if (string.IsNullOrEmpty(flowId) || flowId.Length > 64) return null;
        if (!_cache.TryGetValue(flowId, out Entry? entry) || entry is null) return null;
        _cache.Remove(flowId);
        return entry.Kind == kind && entry.UserId == userId ? entry.OptionsJson : null;
    }

    public void Dispose() => _cache.Dispose();
}
