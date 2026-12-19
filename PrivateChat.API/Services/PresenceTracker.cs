using System.Collections.Concurrent;

namespace PrivateChat.API.Services;

/// <summary>
/// Tracks which users currently have at least one live SignalR connection ("reachable": messages and
/// calls reach them straight away), and which of those connections belong to an app that is open on
/// screen ("active"). Contacts see someone as online only while they're active: the Android app keeps a
/// connection in the background so calls ring, and that alone shouldn't show them as online.
/// </summary>
public class PresenceTracker
{
    private readonly object _gate = new();
    private readonly ConcurrentDictionary<Guid, int> _connections = new();
    private readonly ConcurrentDictionary<string, Guid> _active = new(); // connection id → user id

    public void Connected(Guid userId) => _connections.AddOrUpdate(userId, 1, (_, c) => c + 1);

    /// <returns>true if the user was shown online (active) and no longer is.</returns>
    public bool Disconnected(Guid userId, string connectionId)
    {
        lock (_gate)
        {
            var wasActive = IsActive(userId);
            _active.TryRemove(connectionId, out _);
            while (_connections.TryGetValue(userId, out var count))
            {
                if (count <= 1)
                {
                    if (_connections.TryRemove(new KeyValuePair<Guid, int>(userId, count))) break;
                }
                else if (_connections.TryUpdate(userId, count - 1, count)) break;
            }
            return wasActive && !IsActive(userId);
        }
    }

    /// <summary>The client reports whether its app is visible on screen.</summary>
    /// <returns>true if the user's shown status changed (became online or went offline).</returns>
    public bool SetActive(Guid userId, string connectionId, bool active)
    {
        lock (_gate)
        {
            var was = IsActive(userId);
            if (active) _active[connectionId] = userId;
            else _active.TryRemove(connectionId, out _);
            return was != IsActive(userId);
        }
    }

    /// <summary>True if the user has a live connection, so messages and calls reach them straight away.</summary>
    public bool IsOnline(Guid userId) => _connections.ContainsKey(userId);

    /// <summary>True if the user has the app open on screen on at least one device: shown as online.</summary>
    public bool IsActive(Guid userId) => _active.Values.Contains(userId);

    /// <summary>Users with a live connection (open or in the background).</summary>
    public IReadOnlyCollection<Guid> OnlineUsers => _connections.Keys.ToArray();

    /// <summary>Users shown as online: the app is open on screen somewhere.</summary>
    public IReadOnlyCollection<Guid> ActiveUsers => _active.Values.Distinct().ToArray();
}
