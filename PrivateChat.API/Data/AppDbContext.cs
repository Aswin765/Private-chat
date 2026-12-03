using Microsoft.EntityFrameworkCore;

namespace PrivateChat.API.Data;

public class AppDbContext(DbContextOptions<AppDbContext> options) : DbContext(options)
{
    public DbSet<User> Users => Set<User>();
    public DbSet<Envelope> Envelopes => Set<Envelope>();
    public DbSet<Attachment> Attachments => Set<Attachment>();
    public DbSet<RefreshToken> RefreshTokens => Set<RefreshToken>();
    public DbSet<PushSubscriptionEntity> PushSubscriptions => Set<PushSubscriptionEntity>();
    public DbSet<Passkey> Passkeys => Set<Passkey>();

    protected override void OnModelCreating(ModelBuilder b)
    {
        // The Neon database keeps all tables in the "Private" schema (not "public").
        // SQLite (local fallback) has no schemas, so only apply this for Postgres.
        if (Database.IsNpgsql()) b.HasDefaultSchema("Private");

        b.Entity<User>(e =>
        {
            e.HasIndex(x => x.Email).IsUnique();
            e.HasIndex(x => x.GoogleSubject).IsUnique();
            e.Property(x => x.Email).HasMaxLength(320);
            e.Property(x => x.Name).HasMaxLength(200);
            e.Property(x => x.PictureUrl).HasMaxLength(1000);
            e.Property(x => x.PublicKey).HasMaxLength(1000);
        });

        b.Entity<Envelope>(e =>
        {
            e.HasIndex(x => new { x.RecipientId, x.CreatedAt });
            e.HasIndex(x => x.CreatedAt);
            e.Property(x => x.Kind).HasMaxLength(8);
        });

        b.Entity<Attachment>(e =>
        {
            e.HasIndex(x => x.CreatedAt);
        });

        b.Entity<RefreshToken>(e =>
        {
            e.HasIndex(x => x.TokenHash).IsUnique();
            e.HasIndex(x => x.FamilyId);
            e.Property(x => x.TokenHash).HasMaxLength(64);
        });

        b.Entity<PushSubscriptionEntity>(e =>
        {
            e.HasIndex(x => x.Endpoint).IsUnique();
            e.HasIndex(x => x.UserId);
            e.Property(x => x.Endpoint).HasMaxLength(1000);
            e.Property(x => x.P256dh).HasMaxLength(200);
            e.Property(x => x.Auth).HasMaxLength(100);
        });

        b.Entity<Passkey>(e =>
        {
            e.HasIndex(x => x.CredentialId).IsUnique();
            e.HasIndex(x => x.UserId);
            e.Property(x => x.CredentialId).HasMaxLength(1400);
            e.Property(x => x.Name).HasMaxLength(100);
            e.Property(x => x.Transports).HasMaxLength(200);
        });
    }
}
