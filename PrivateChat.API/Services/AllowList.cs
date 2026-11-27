using Microsoft.Extensions.Options;

namespace PrivateChat.API.Services;

/// <summary>Only Gmail addresses in the configured list may sign in.</summary>
public class AllowList
{
    private readonly HashSet<string> _emails;

    public AllowList(IOptions<AuthOptions> options, ILogger<AllowList> logger)
    {
        _emails = options.Value.AllowedEmails
            .Split([',', ';', ' ', '\n', '\r', '\t'], StringSplitOptions.RemoveEmptyEntries)
            .Select(Normalize)
            .ToHashSet(StringComparer.OrdinalIgnoreCase);

        if (_emails.Count == 0)
            logger.LogWarning("Auth:AllowedEmails is empty – nobody will be able to sign in.");
    }

    public bool IsAllowed(string email) => _emails.Contains(Normalize(email));

    public static string Normalize(string email) => email.Trim().ToLowerInvariant();
}
