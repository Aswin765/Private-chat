using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using PrivateChat.API.Data;

namespace PrivateChat.API.Services;

/// <summary>Hourly job: removes expired undelivered messages, files and refresh tokens to keep the free DB small.</summary>
public class CleanupService(IServiceScopeFactory scopes, IOptions<ChatOptions> chat, ILogger<CleanupService> logger)
    : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken ct)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromHours(1));
        do
        {
            try
            {
                using var scope = scopes.CreateScope();
                var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
                var cutoff = DateTime.UtcNow.AddDays(-chat.Value.RetentionDays);
                var now = DateTime.UtcNow;

                var e = await db.Envelopes.Where(x => x.CreatedAt < cutoff).ExecuteDeleteAsync(ct);
                var a = await db.Attachments.Where(x => x.CreatedAt < cutoff).ExecuteDeleteAsync(ct);
                var t = await db.RefreshTokens.Where(x => x.ExpiresAt < now).ExecuteDeleteAsync(ct);

                if (e + a + t > 0)
                    logger.LogInformation("Cleanup removed {E} envelopes, {A} attachments, {T} tokens", e, a, t);
            }
            catch (Exception ex) when (!ct.IsCancellationRequested)
            {
                logger.LogWarning(ex, "Cleanup failed");
            }
        } while (await timer.WaitForNextTickAsync(ct));
    }
}
