using Npgsql;

var builder = WebApplication.CreateBuilder(args);

// One shared pool of Postgres connections. The connection string comes from
// the ConnectionStrings__Default environment variable in compose.yml.
var connectionString = builder.Configuration.GetConnectionString("Default")
    ?? throw new InvalidOperationException("ConnectionStrings__Default is not set.");
builder.Services.AddNpgsqlDataSource(connectionString);

var app = builder.Build();

// Stop browsers from guessing content types (same rule as the homework).
app.Use(async (context, next) =>
{
    context.Response.Headers.XContentTypeOptions = "nosniff";
    await next();
});

// "/" serves wwwroot/index.html. Everything else in wwwroot is served as-is.
app.UseDefaultFiles();
app.UseStaticFiles();

// Reports whether the app can reach the database.
app.MapGet("/health", async (NpgsqlDataSource db) =>
{
    try
    {
        await using var command = db.CreateCommand("SELECT 1");
        await command.ExecuteScalarAsync();
        return Results.Ok(new { status = "ok" });
    }
    catch (NpgsqlException)
    {
        return Results.Json(new { status = "database unavailable" }, statusCode: 503);
    }
});

app.Run();
