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

        g.MapPost("/", async (Guid to, HttpRequest request, AppDbContext db, IOptions<ChatOptions> chat) =>
        {
            var me = request.HttpContext.User.GetUserId();
            var max = chat.Value.MaxAttachmentBytes + Overhead;

            if (to == me || !await db.Users.AnyAsync(u => u.Id == to))
                return Results.BadRequest("Unknown recipient.");
            if (request.ContentLength is > 0 and var len && len > max)
                return Results.StatusCode(StatusCodes.Status413PayloadTooLarge);

            using var ms = new MemoryStream();
            var buffer = new byte[81920];
            int read;
            while ((read = await request.Body.ReadAsync(buffer)) > 0)
            {
                if (ms.Length + read > max) return Results.StatusCode(StatusCodes.Status413PayloadTooLarge);
                ms.Write(buffer, 0, read);
            }
            if (ms.Length == 0) return Results.BadRequest("Empty file.");

            var att = new Attachment { OwnerId = me, RecipientId = to, Data = ms.ToArray(), Size = (int)ms.Length };
            db.Attachments.Add(att);
            await db.SaveChangesAsync();
            return Results.Ok(new AttachmentCreated(att.Id, att.Size));
        })
        .RequireRateLimiting("upload")
        .WithMetadata(new Microsoft.AspNetCore.Mvc.RequestSizeLimitAttribute(6 * 1024 * 1024));

        g.MapGet("/{id:guid}", async (Guid id, HttpContext ctx, AppDbContext db) =>
        {
            var me = ctx.User.GetUserId();
            var att = await db.Attachments.AsNoTracking()
                .FirstOrDefaultAsync(a => a.Id == id && (a.RecipientId == me || a.OwnerId == me));
            if (att is null) return Results.NotFound();

            ctx.Response.Headers.CacheControl = "no-store";
            return Results.File(att.Data, "application/octet-stream");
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
}
