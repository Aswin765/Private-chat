using System.Threading.RateLimiting;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;
using Microsoft.IdentityModel.Tokens;
using PrivateChat.API.Data;
using PrivateChat.API.Endpoints;
using PrivateChat.API.Hubs;
using PrivateChat.API.Services;

// Helper: `dotnet run -- generate-vapid` prints a key pair for push notifications.
if (args.Contains("generate-vapid"))
{
    var keys = WebPush.VapidHelper.GenerateVapidKeys();
    Console.WriteLine($"Push__VapidPublicKey={keys.PublicKey}");
    Console.WriteLine($"Push__VapidPrivateKey={keys.PrivateKey}");
    return;
}

var builder = WebApplication.CreateBuilder(args);
var config = builder.Configuration;
var isDev = builder.Environment.IsDevelopment();

// ---------- Options ----------
builder.Services.Configure<AuthOptions>(config.GetSection("Auth"));
builder.Services.Configure<JwtOptions>(config.GetSection("Jwt"));
builder.Services.Configure<PushOptions>(config.GetSection("Push"));
builder.Services.Configure<ChatOptions>(config.GetSection("Chat"));
builder.Services.Configure<RtcOptions>(config.GetSection("Rtc"));
builder.Services.Configure<FcmOptions>(config.GetSection("Fcm"));
builder.Services.Configure<AppUpdateOptions>(config.GetSection("AppUpdate"));

var jwtOptions = config.GetSection("Jwt").Get<JwtOptions>() ?? new JwtOptions();
if (jwtOptions.Key.Length < 32)
    throw new InvalidOperationException("Jwt:Key must be at least 32 characters (set the Jwt__Key environment variable).");

// ---------- Database (Neon Postgres in production, SQLite file for local development) ----------
var connectionString = config["DATABASE_URL"] ?? config.GetConnectionString("Default");
builder.Services.AddDbContextPool<AppDbContext>(o =>
{
    if (!string.IsNullOrWhiteSpace(connectionString))
        o.UseNpgsql(DbUrl.ToNpgsql(connectionString));
    else if (isDev)
        o.UseSqlite("Data Source=privatechat-dev.db");
    else
        throw new InvalidOperationException("Set DATABASE_URL (Neon Postgres connection string).");
});

// ---------- Auth ----------
builder.Services
    .AddAuthentication(JwtBearerDefaults.AuthenticationScheme)
    .AddJwtBearer(o =>
    {
        o.MapInboundClaims = false;
        o.TokenValidationParameters = new TokenValidationParameters
        {
            ValidateIssuer = true,
            ValidIssuer = jwtOptions.Issuer,
            ValidateAudience = true,
            ValidAudience = jwtOptions.Audience,
            ValidateIssuerSigningKey = true,
            IssuerSigningKey = TokenService.SigningKey(jwtOptions),
            ValidateLifetime = true,
            ClockSkew = TimeSpan.FromSeconds(30),
            NameClaimType = "sub",
        };
        // Browsers can't set headers on WebSockets, so SignalR sends the token in the query string.
        o.Events = new JwtBearerEvents
        {
            OnMessageReceived = ctx =>
            {
                var token = ctx.Request.Query["access_token"];
                if (!string.IsNullOrEmpty(token) && ctx.HttpContext.Request.Path.StartsWithSegments("/hubs"))
                    ctx.Token = token;
                return Task.CompletedTask;
            },
        };
    });
builder.Services.AddAuthorization();

// ---------- CORS (only the React app's origin) ----------
var origins = (config["Cors:AllowedOrigins"] ?? "")
    .Split([',', ';', ' '], StringSplitOptions.RemoveEmptyEntries)
    .Select(o => o.TrimEnd('/'))
    .ToArray();
builder.Services.AddCors(o => o.AddDefaultPolicy(p => p
    .WithOrigins(origins)
    .AllowAnyHeader()
    .AllowAnyMethod()
    .SetPreflightMaxAge(TimeSpan.FromHours(1))));

// ---------- Rate limiting ----------
builder.Services.AddRateLimiter(o =>
{
    o.RejectionStatusCode = StatusCodes.Status429TooManyRequests;

    static string Key(HttpContext ctx) =>
        ctx.User.FindFirst("sub")?.Value ?? ctx.Connection.RemoteIpAddress?.ToString() ?? "unknown";

    // Sign-in attempts per IP per minute. RateLimit:AuthPerMinute lets the e2e tests (every browser on one IP) raise it.
    var authPerMinute = config.GetValue("RateLimit:AuthPerMinute", 20);
    o.AddPolicy("auth", ctx => RateLimitPartition.GetFixedWindowLimiter(
        ctx.Connection.RemoteIpAddress?.ToString() ?? "unknown",
        _ => new FixedWindowRateLimiterOptions { PermitLimit = authPerMinute, Window = TimeSpan.FromMinutes(1) }));
    o.AddPolicy("api", ctx => RateLimitPartition.GetFixedWindowLimiter(Key(ctx),
        _ => new FixedWindowRateLimiterOptions { PermitLimit = 300, Window = TimeSpan.FromMinutes(1) }));
    o.AddPolicy("upload", ctx => RateLimitPartition.GetFixedWindowLimiter(Key(ctx),
        _ => new FixedWindowRateLimiterOptions { PermitLimit = 30, Window = TimeSpan.FromMinutes(1) }));
});

// ---------- App services ----------
builder.Services.AddSingleton<AllowList>();
builder.Services.AddSingleton<PresenceTracker>();
builder.Services.AddSingleton<PushService>();
builder.Services.AddSingleton<HubRateLimiter>();
builder.Services.AddSingleton<IUserIdProvider, SubUserIdProvider>();
builder.Services.AddScoped<TokenService>();
builder.Services.AddSingleton(new PasskeyRelyingParty(origins, config["Auth:PasskeyRpId"], config["Auth:AndroidCertSha256"]));
builder.Services.AddSingleton<FcmSender>();
builder.Services.AddSingleton<AppUpdateService>();
builder.Services.AddSingleton<PasskeyChallengeStore>();
builder.Services.AddHostedService<CleanupService>();
builder.Services.AddMemoryCache();
builder.Services.AddHttpClient();
builder.Services.AddSingleton<UserDirectory>();
builder.Services.AddSingleton<BackgroundDb>();
builder.Services.AddHostedService<KeepAwakeService>(); // stops Render's free plan putting the API to sleep
builder.Services.AddHostedService<DbKeepWarmService>(); // keeps Neon awake while someone is online

builder.Services.AddSignalR(o =>
{
    o.AddFilter<AllowListHubFilter>();
    o.MaximumReceiveMessageSize = 128 * 1024;
    o.EnableDetailedErrors = isDev;
});

// Render / most hosts terminate HTTPS at a proxy in front of the container.
builder.Services.Configure<ForwardedHeadersOptions>(o =>
{
    o.ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto;
    o.ForwardLimit = 1;
    o.KnownIPNetworks.Clear();
    o.KnownProxies.Clear();
});

builder.Services.AddOpenApi();

var app = builder.Build();

// Create tables on first start (no migrations needed for this small schema).
// The free Neon database can take a while to wake, so wait for it instead of exiting
// (an exit makes Render report a "server failure" and start the service again).
for (var attempt = 1; ; attempt++)
{
    try
    {
        using var scope = app.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        await db.Database.EnsureCreatedAsync();
        await SchemaUpgrade.EnsureAddedTablesAsync(db); // tables added after the first deploy (e.g. Passkeys)
        break;
    }
    catch (Exception ex) when (attempt < 6)
    {
        app.Logger.LogWarning(ex, "Database not ready (attempt {Attempt} of 6), retrying", attempt);
        await Task.Delay(TimeSpan.FromSeconds(5 * attempt));
    }
}

app.UseForwardedHeaders();

if (isDev) app.MapOpenApi();
else app.UseHsts();

// Security headers – this is a JSON API, nothing should ever render or frame it.
app.Use(async (ctx, next) =>
{
    var h = ctx.Response.Headers;
    h.XContentTypeOptions = "nosniff";
    h.XFrameOptions = "DENY";
    h["Referrer-Policy"] = "no-referrer";
    h.ContentSecurityPolicy = "default-src 'none'; frame-ancestors 'none'";
    h["Cross-Origin-Resource-Policy"] = "cross-origin";
    await next();
});

app.UseCors();
app.UseAuthentication();

// An access token lasts up to 15 minutes: stop it working as soon as the account is removed from the approved list.
app.Use(async (ctx, next) =>
{
    if (ctx.User.Identity?.IsAuthenticated == true)
    {
        var email = ctx.User.FindFirst("email")?.Value;
        if (email is null || !ctx.RequestServices.GetRequiredService<AllowList>().IsAllowed(email))
        {
            ctx.Response.StatusCode = StatusCodes.Status403Forbidden;
            return;
        }
    }
    await next();
});

app.UseAuthorization();
app.UseRateLimiter();

app.MapGet("/health", () => Results.Ok(new { status = "ok" }));
app.MapAuthEndpoints();
app.MapPasskeyEndpoints();
app.MapUserEndpoints();
app.MapAttachmentEndpoints();
app.MapPushEndpoints();
app.MapAppUpdateEndpoints();
app.MapAdminEndpoints();
app.MapRtcEndpoints();
// Close a connection when its access token expires: the client reconnects straight away with a
// fresh token, so a stolen token or a removed user can't keep a socket open indefinitely.
app.MapHub<ChatHub>("/hubs/chat", o => o.CloseOnAuthenticationExpiration = true);

app.Run();

/// <summary>Neon gives a postgres:// URL; Npgsql wants key=value pairs.</summary>
static class DbUrl
{
    public static string ToNpgsql(string value)
    {
        if (!value.StartsWith("postgres://") && !value.StartsWith("postgresql://")) return value;

        var uri = new Uri(value);
        var userInfo = Uri.UnescapeDataString(uri.UserInfo).Split(':', 2);
        var db = uri.AbsolutePath.Trim('/');
        var port = uri.Port > 0 ? uri.Port : 5432;
        return $"Host={uri.Host};Port={port};Database={db};Username={userInfo[0]};" +
               $"Password={(userInfo.Length > 1 ? userInfo[1] : "")};SSL Mode=Require;Maximum Pool Size=10;" +
               // TCP keepalive stops idle pooled connections being silently dropped by proxies,
               // so the first message after a quiet spell doesn't hit a dead connection.
               "Keepalive=30";
    }
}
