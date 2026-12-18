using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using PrivateChat.API.Data;
using PrivateChat.API.Hubs;
using PrivateChat.API.Services;

namespace PrivateChat.API.Endpoints;

/// <summary>
/// Encrypted file relay. Files are encrypted on the sender's phone with a random key that is sent
/// inside the (also encrypted) chat message, so the server only ever stores unreadable bytes.
/// </summary>
public static class AttachmentEndpoints
{
    // AES-GCM adds a 16 byte tag; allow a little slack over the plaintext limit.
    private const int Overhead = 1024;

    public static void MapAttachmentEndpoints(this WebApplication app)
    {
        var g = app.MapGroup("/api/attachments").RequireAuthorization();

        var maxBody = app.Services.GetRequiredService<IOptions<ChatOptions>>().Value.MaxAttachmentBytes + Overhead;

        g.MapPost("/", async (Guid to, HttpRequest request, AppDbContext db, IOptions<ChatOptions> chat, AllowList allow) =>
        {
            var me = request.HttpContext.User.GetUserId();
            var o = chat.Value;
            var max = o.MaxAttachmentBytes + Overhead;
            var recipientEmail = await db.Users.Where(u => u.Id == to).Select(u => u.Email).FirstOrDefaultAsync();
            if (to == me || recipientEmail is null || !allow.IsAllowed(recipientEmail))
                return Results.BadRequest("Unknown recipient.");
            if (request.ContentLength > max)
                return Results.StatusCode(StatusCodes.Status413PayloadTooLarge);

            // Files wait in the database until they're downloaded: cap what one account can have waiting.
            var waiting = await db.Attachments.Where(a => a.OwnerId == me).SumAsync(a => (long?)a.Size) ?? 0;
            if (waiting + (request.ContentLength ?? 0) > o.MaxPendingUploadBytesPerUser)
                return Results.Problem("Too many files are still waiting to be downloaded. Try again once they've been received.",
                    statusCode: StatusCodes.Status507InsufficientStorage);

            // Each upload is held in memory, so only a few run at once.
            var gate = Gate(o.MaxConcurrentUploads);
            if (!await gate.WaitAsync(TimeSpan.FromSeconds(60), request.HttpContext.RequestAborted))
                return Results.Problem("The server is busy. Try again in a moment.", statusCode: StatusCodes.Status503ServiceUnavailable);
            try
            {
                var data = await ReadBody(request, max);
                if (data is null) return Results.StatusCode(StatusCodes.Status413PayloadTooLarge);
                if (data.Length == 0) return Results.BadRequest("Empty file.");
                var att = new Attachment { OwnerId = me, RecipientId = to, Data = data, Size = data.Length };
                db.Attachments.Add(att);
                await db.SaveChangesAsync();
                return Results.Ok(new AttachmentCreated(att.Id, att.Size));
            }
            finally
            {
                gate.Release();
            }
        })
        .RequireRateLimiting("upload")
        .WithMetadata(new Microsoft.AspNetCore.Mvc.RequestSizeLimitAttribute(maxBody + 64 * 1024));

        g.MapGet("/{id:guid}", async (Guid id, HttpContext ctx, AppDbContext db, IOptions<ChatOptions> chat) =>
        {
            var me = ctx.User.GetUserId();
            // Files up to 50 MB are loaded into memory to send, so only a few downloads run at once.
            var gate = DownloadGate(chat.Value.MaxConcurrentUploads);
            if (!await gate.WaitAsync(TimeSpan.FromSeconds(60), ctx.RequestAborted))
                return Results.Problem("The server is busy. Try again in a moment.", statusCode: StatusCodes.Status503ServiceUnavailable);
            try
            {
                var att = await db.Attachments.AsNoTracking()
                    .FirstOrDefaultAsync(a => a.Id == id && (a.RecipientId == me || a.OwnerId == me));
                if (att is null) return Results.NotFound();

                ctx.Response.Headers.CacheControl = "no-store";
                ctx.Response.ContentType = "application/octet-stream";
                ctx.Response.ContentLength = att.Data.Length;
                await ctx.Response.Body.WriteAsync(att.Data, ctx.RequestAborted);
                return Results.Empty;
            }
            finally
            {
                gate.Release();
            }
        })
        .RequireRateLimiting("api");

        // The recipient deletes the file once it is saved on the phone.
        g.MapDelete("/{id:guid}", async (Guid id, HttpContext ctx, AppDbContext db) =>
        {
            var me = ctx.User.GetUserId();
            await db.Attachments.Where(a => a.Id == id && (a.RecipientId == me || a.OwnerId == me)).ExecuteDeleteAsync();
            return Results.NoContent();
        })
        .RequireRateLimiting("api");
    }

    private static SemaphoreSlim? _gate, _downloadGate;

    private static SemaphoreSlim Gate(int count) =>
        LazyInitializer.EnsureInitialized(ref _gate, () => new SemaphoreSlim(Math.Max(1, count)));

    private static SemaphoreSlim DownloadGate(int count) =>
        LazyInitializer.EnsureInitialized(ref _downloadGate, () => new SemaphoreSlim(Math.Max(1, count)));

    /// <summary>Reads the body into one array of the right size (no second copy). Null if it's over max.</summary>
    private static async Task<byte[]?> ReadBody(HttpRequest request, int max)
    {
        var ct = request.HttpContext.RequestAborted;
        if (request.ContentLength is { } len and >= 0)
        {
            if (len > max) return null;
            var buf = new byte[len];
            var off = 0;
            while (off < len)
            {
                var n = await request.Body.ReadAsync(buf.AsMemory(off), ct);
                if (n == 0) return buf[..off]; // client sent less than it said
                off += n;
            }
            return await request.Body.ReadAsync(new byte[1], ct) > 0 ? null : buf;
        }
        using var ms = new MemoryStream();
        var buffer = new byte[81920];
        int read;
        while ((read = await request.Body.ReadAsync(buffer, ct)) > 0)
        {
            if (ms.Length + read > max) return null;
            ms.Write(buffer, 0, read);
        }
        return ms.ToArray();
    }
}
