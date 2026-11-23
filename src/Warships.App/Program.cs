using System.Security.Claims;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.IdentityModel.Tokens;
using Npgsql;
using Warships.App;

var builder = WebApplication.CreateBuilder(args);

// One shared pool of Postgres connections. The connection string comes from
// the ConnectionStrings__Default environment variable in compose.yml.
var connectionString = builder.Configuration.GetConnectionString("Default")
    ?? throw new InvalidOperationException("ConnectionStrings__Default is not set.");
builder.Services.AddNpgsqlDataSource(connectionString);

// Who is logged in comes only from the JWT in the auth_token cookie. The app checks
// its signature with the auth server's public key: no call to the auth server, and
// no database lookup.
var jwt = builder.Configuration.GetSection("Jwt");
var publicKey = JwtPublicKey.Load(jwt["PublicKeyPath"]!);

builder.Services.AddAuthentication(JwtBearerDefaults.AuthenticationScheme)
    .AddJwtBearer(options =>
    {
        // Keep claim names as they are in the token ("sub", "name").
        options.MapInboundClaims = false;

        options.TokenValidationParameters = new TokenValidationParameters
        {
            IssuerSigningKey = publicKey,
            // Only RS256. Rejects "none", HS256 and anything else, even if the token asks for it.
            ValidAlgorithms = [SecurityAlgorithms.RsaSha256],
            ValidIssuer = jwt["Issuer"],
            ValidAudience = jwt["Audience"],
            RequireExpirationTime = true,
            ValidateLifetime = true,
            // The default allows 5 extra minutes after "exp". We allow none.
            ClockSkew = TimeSpan.Zero,
            // User.Identity.Name is the "name" claim (the username).
            NameClaimType = "name",
        };

        options.Events = new JwtBearerEvents
        {
            // Read the token from our cookie instead of the Authorization header.
            OnMessageReceived = context =>
            {
                context.Token = context.Request.Cookies["auth_token"];
                return Task.CompletedTask;
            },
        };
    });
builder.Services.AddAuthorization();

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

app.UseAuthentication();
app.UseAuthorization();

// The logged-in user's name, or null if there's no valid token.
app.MapGet("/api/me", (ClaimsPrincipal user) =>
    Results.Ok(new { username = user.Identity?.IsAuthenticated == true ? user.Identity.Name : null }));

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
