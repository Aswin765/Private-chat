using Microsoft.EntityFrameworkCore;
using PrivateChat.API.Data;

namespace PrivateChat.API.Services;

/// <summary>
/// Render's free plan puts a service to sleep after 15 minutes without incoming HTTP requests;
/// waking it up takes 30–60 seconds, which is the main cause of "slow" messages.
/// This pings the service's own public URL every 10 minutes so it never falls asleep.
/// (One always-on free service fits inside Render's 750 free instance hours a month.)
/// The URL comes from KeepAwake:Url, or RENDER_EXTERNAL_URL which Render sets automatically.
/// Set KeepAwake:Enabled=false to turn it off.
/// </summary>
public class KeepAwakeService(IConfiguration config, IHttpClientFactory http, ILogger<KeepAwakeService> logger)
    : BackgroundService
{
    private static readonly TimeSpan Interval = TimeSpan.FromMinutes(10);

    protected override async Task ExecuteAsync(CancellationToken ct)
    {
        var baseUrl = (config["KeepAwake:Url"] ?? config["RENDER_EXTERNAL_URL"])?.TrimEnd('/');
        if (string.IsNullOrWhiteSpace(baseUrl) || !config.GetValue("KeepAwake:Enabled", true)) return;

        logger.LogInformation("Keep-awake ping enabled for {Url}", baseUrl);
        var client = http.CreateClient();
        client.Timeout = TimeSpan.FromSeconds(30);

        using var timer = new PeriodicTimer(Interval);
        while (await timer.WaitForNextTickAsync(ct))
        {
            try
            {
                using var res = await client.GetAsync($"{baseUrl}/health", ct);
            }
            catch (Exception ex) when (!ct.IsCancellationRequested)
            {
                logger.LogDebug(ex, "Keep-awake ping failed");
            }
        }
    }
}

/// <summary>
/// Neon's free database pauses after 5 minutes without queries, and the next query then waits
/// for it to resume. While anyone has the app open on screen, this runs a tiny query every 4 minutes
/// so the database stays ready. Phones stay connected in the background ("Stay connected"), so a
/// connection alone doesn't count: otherwise the database never sleeps and uses up the free compute hours.
/// </summary>
public class DbKeepWarmService(IServiceScopeFactory scopes, PresenceTracker presence, ILogger<DbKeepWarmService> logger)
    : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken ct)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromMinutes(4));
        while (await timer.WaitForNextTickAsync(ct))
        {
            if (presence.ActiveUsers.Count == 0) continue;
            try
            {
                using var scope = scopes.CreateScope();
                var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
                await db.Database.ExecuteSqlRawAsync("SELECT 1", ct);
            }
            catch (Exception ex) when (!ct.IsCancellationRequested)
            {
                logger.LogDebug(ex, "Database keep-warm query failed");
            }
        }
    }
}

/// <summary>Runs small database writes in the background so they never delay a hub call.</summary>
public class BackgroundDb(IServiceScopeFactory scopes, ILogger<BackgroundDb> logger)
{
    public void Run(Func<AppDbContext, Task> work, TimeSpan delay = default) => _ = Task.Run(async () =>
    {
        try
        {
            if (delay > TimeSpan.Zero) await Task.Delay(delay);
            using var scope = scopes.CreateScope();
            await work(scope.ServiceProvider.GetRequiredService<AppDbContext>());
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "Background database work failed");
        }
    });
}
