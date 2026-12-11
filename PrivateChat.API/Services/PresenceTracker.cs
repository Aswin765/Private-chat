using System.Collections.Concurrent;

namespace PrivateChat.API.Services;

/// <summary>
/// Tracks which users currently have at least one live SignalR connection, and which of those
/// connections belong to an app that is open on screen ("active"). A phone with the app in the
/// background (or a socket the server hasn't noticed is dead yet) is online but not active, so it
/// still needs a push notification for new messages and calls.
/// </summary>
public class PresenceTracker
{
    private readonly ConcurrentDictionary<Guid, int> _connections = new();
    private readonly ConcurrentDictionary<string, Guid> _active = new(); // connection id → user id

    /// <returns>true if the user just came online.</returns>
    public bool Connected(Guid userId) => _connections.AddOrUpdate(userId, 1, (_, c) => c + 1) == 1;

    /// <returns>true if the user just went offline.</returns>
    public bool Disconnected(Guid userId, string connectionId)
    {
        _active.TryRemove(connectionId, out _);
        while (_connections.TryGetValue(userId, out var count))
        {
            if (count <= 1)
            {
                if (_connections.TryRemove(new KeyValuePair<Guid, int>(userId, count))) return true;
            }
            else if (_connections.TryUpdate(userId, count - 1, count)) return false;
        }
        return false;
    }

    /// <summary>The client reports whether its app is visible on screen.</summary>
    public void SetActive(Guid userId, string connectionId, bool active)
    {
        if (active) _active[connectionId] = userId;
        else _active.TryRemove(connectionId, out _);
    }

    public bool IsOnline(Guid userId) => _connections.ContainsKey(userId);

    /// <summary>True if the user has the app open on screen on at least one device.</summary>
    public bool IsActive(Guid userId) => _active.Values.Contains(userId);

    public IReadOnlyCollection<Guid> OnlineUsers => _connections.Keys.ToArray();
}
