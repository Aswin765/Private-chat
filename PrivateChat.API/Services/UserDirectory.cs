using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Caching.Memory;
using PrivateChat.API.Data;

namespace PrivateChat.API.Services;

/// <summary>
/// Small in-memory cache of user names, so the hot path (sending a message) doesn't need extra
/// database round trips to check the sender and recipient. The user list is a short allow-list
/// and users are never deleted, so a few minutes of caching is safe.
/// </summary>
public class UserDirectory(IServiceScopeFactory scopes, IMemoryCache cache)
{
    private static readonly TimeSpan Ttl = TimeSpan.FromMinutes(10);

    /// <summary>The user's display name, or null if no such user exists.</summary>
    public async Task<string?> NameAsync(Guid userId)
    {
        if (cache.TryGetValue(Key(userId), out string? name)) return name;

        using var scope = scopes.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        name = await db.Users.AsNoTracking().Where(u => u.Id == userId).Select(u => u.Name).FirstOrDefaultAsync();
        if (name is not null) cache.Set(Key(userId), name, Ttl); // only cache hits: a new user may sign up any time
        return name;
    }

    public async Task<bool> ExistsAsync(Guid userId) => await NameAsync(userId) is not null;

    /// <summary>The user's email, or null if no such user exists (cached like the name).</summary>
    public async Task<string?> EmailAsync(Guid userId)
    {
        if (cache.TryGetValue(EmailKey(userId), out string? email)) return email;

        using var scope = scopes.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        email = await db.Users.AsNoTracking().Where(u => u.Id == userId).Select(u => u.Email).FirstOrDefaultAsync();
        if (email is not null) cache.Set(EmailKey(userId), email, Ttl);
        return email;
    }

    /// <summary>Call after a user's profile changes.</summary>
    public void Forget(Guid userId) => cache.Remove(Key(userId));

    private static string Key(Guid id) => $"user-name:{id}";
    private static string EmailKey(Guid id) => $"user-email:{id}";
}
