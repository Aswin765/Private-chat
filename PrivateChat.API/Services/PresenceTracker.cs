using System.Collections.Concurrent;

namespace PrivateChat.API.Services;

/// <summary>Tracks which users currently have at least one live SignalR connection.</summary>
public class PresenceTracker
{
    private readonly ConcurrentDictionary<Guid, int> _connections = new();

    /// <returns>true if the user just came online.</returns>
    public bool Connected(Guid userId) => _connections.AddOrUpdate(userId, 1, (_, c) => c + 1) == 1;

    /// <returns>true if the user just went offline.</returns>
    public bool Disconnected(Guid userId)
    {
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

    public bool IsOnline(Guid userId) => _connections.ContainsKey(userId);

    public IReadOnlyCollection<Guid> OnlineUsers => _connections.Keys.ToArray();
}
