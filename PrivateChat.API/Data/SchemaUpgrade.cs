using Microsoft.EntityFrameworkCore;

namespace PrivateChat.API.Data;

/// <summary>
/// The app uses EnsureCreated (no migrations), which does nothing when the database already exists.
/// This adds tables introduced after the first deployment, using EF's own CREATE script for the
/// current provider made idempotent with IF NOT EXISTS. Existing tables and data are never touched.
/// </summary>
public static class SchemaUpgrade
{
    /// <summary>Tables added after the original schema. Add new ones here.</summary>
    private static readonly string[] AddedTables = ["Passkeys"];

    public static async Task EnsureAddedTablesAsync(AppDbContext db)
    {
        var script = db.Database.GenerateCreateScript().Replace("\r\n", "\n");
        var statements = script.Split(";\n", StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);

        foreach (var table in AddedTables)
        {
            var quoted = $"\"{table}\"";
            foreach (var stmt in statements.Where(s => s.StartsWith("CREATE ") && s.Contains(quoted)))
            {
                var sql = stmt
                    .Replace("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS ")
                    .Replace("CREATE UNIQUE INDEX ", "CREATE UNIQUE INDEX IF NOT EXISTS ")
                    .Replace("CREATE INDEX ", "CREATE INDEX IF NOT EXISTS ");
                await db.Database.ExecuteSqlRawAsync(sql);
            }
        }
    }
}
