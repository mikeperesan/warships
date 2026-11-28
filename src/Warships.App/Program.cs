using System.Security.Claims;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.IdentityModel.Tokens;
using Npgsql;
using Warships.App;
using Warships.App.Game;
using Warships.App.Geo;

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

// The game: PostGIS queries, the game state, and the loop that runs it 20 times a second.
builder.Services.AddSingleton<GeoStore>();
builder.Services.AddSingleton<GameServer>();
builder.Services.AddHostedService<GameLoop>();

var app = builder.Build();

// Load the map into PostGIS, then read the list of seas from it.
await app.Services.GetRequiredService<GeoStore>().SetUpAsync();
await app.Services.GetRequiredService<GameServer>().LoadSeasAsync();

// Stop browsers from guessing content types (same rule as the homework).
app.Use(async (context, next) =>
{
    context.Response.Headers.XContentTypeOptions = "nosniff";
    await next();
});

// "/" serves wwwroot/index.html. Everything else in wwwroot is served as-is.
// "no-cache" makes browsers check for a newer version on every load (a quick 304 if
// nothing changed), so players never run old JavaScript after we deploy.
app.UseDefaultFiles();
app.UseStaticFiles(new StaticFileOptions
{
    OnPrepareResponse = file => file.Context.Response.Headers.CacheControl = "no-cache",
});

app.UseAuthentication();
app.UseAuthorization();
app.UseWebSockets(new WebSocketOptions { KeepAliveInterval = TimeSpan.FromSeconds(30) });

// The logged-in user's name, or null if there's no valid token.
app.MapGet("/api/me", (ClaimsPrincipal user) =>
    Results.Ok(new { username = user.Identity?.IsAuthenticated == true ? user.Identity.Name : null }));

// The game's WebSocket. RequireAuthorization rejects the handshake (401) unless the
// auth_token cookie holds a valid JWT, so only logged-in users can join.
app.Map("/ws", async (HttpContext context, GameServer game) =>
{
    if (!context.WebSockets.IsWebSocketRequest)
    {
        context.Response.StatusCode = StatusCodes.Status400BadRequest;
        return;
    }

    // Browsers always send Origin on WebSocket handshakes. Refusing other sites stops a
    // malicious page from opening a game connection that carries your cookie.
    var expectedOrigin = $"{context.Request.Scheme}://{context.Request.Host}";
    if (!string.Equals(context.Request.Headers.Origin.ToString(), expectedOrigin, StringComparison.OrdinalIgnoreCase))
    {
        context.Response.StatusCode = StatusCodes.Status403Forbidden;
        return;
    }

    // Everything this player does uses the id and username from their verified JWT,
    // never anything the browser sends later.
    var userId = int.Parse(context.User.FindFirst("sub")!.Value);
    var username = context.User.Identity!.Name!;

    using var socket = await context.WebSockets.AcceptWebSocketAsync();
    await game.RunConnectionAsync(socket, userId, username, context.RequestAborted);
}).RequireAuthorization();

// Every sea's outline, for the globe in the lobby.
app.MapGet("/api/seas/outlines", async (GeoStore geo) =>
    Results.Text(await geo.GetSeaOutlinesJsonAsync(), "application/json"));

// A sea's water, coastlines and bounding box, for drawing the map.
app.MapGet("/api/seas/{id}/map", async (string id, GeoStore geo) =>
    await geo.GetMapJsonAsync(id) is { } json ? Results.Text(json, "application/json") : Results.NotFound());

// The big screen's QR code: this site's own address, for phones in the room to scan.
// The address only goes into the QR code's squares, never into the SVG as text.
app.MapGet("/api/join-qr.svg", (HttpContext context) =>
    Results.Text(JoinQr.Svg($"{context.Request.Scheme}://{context.Request.Host}/"), "image/svg+xml"));

// The home page's leaderboard: the best captains of the last 24 hours ("day"), or of
// all time. Usernames are already public in the game, so no login is needed to see it.
app.MapGet("/api/leaderboard", async (string? period, GeoStore geo) =>
    Results.Ok(await geo.GetLeaderboardAsync(period == "day" ? TimeSpan.FromDays(1) : null)));

// A captain's profile page (profile.html): career totals and recent battles, or just
// { battles: 0 } before their first battle. Usernames are public in the game already.
// Anything that can't be a username is simply not found.
app.MapGet("/api/profile/{username}", async (string username, GeoStore geo) =>
    username.Length is < 3 or > 20
        ? Results.NotFound()
        : Results.Ok(await geo.GetProfileAsync(username) ?? (object)new { username, battles = 0 }));

// Objective 4 evidence: how long each kind of PostGIS query takes in the running game.
app.MapGet("/api/stats", (GameServer game, GeoStore geo) => Results.Ok(new
{
    players = game.PlayerCount,
    ships = game.ShipCount,
    ticks = game.TickTimes.Snapshot(),
    droppedMessages = PlayerConnection.DroppedMessages,
    postgis = new
    {
        waterChecksEveryTick = geo.WaterChecks.Snapshot(),
        positionWritesEveryTick = geo.PositionWrites.Snapshot(),
        splashQueries = geo.SplashQueries.Snapshot(),
        spawnQueries = geo.SpawnQueries.Snapshot(),
        radarChecksEveryTick = geo.RadarChecks.Snapshot(),
        torpedoChecks = geo.TorpedoChecks.Snapshot(),
        portChecks = geo.PortChecks.Snapshot(),
        crateChecks = geo.CrateChecks.Snapshot(),
        crateSpawns = geo.CrateSpawns.Snapshot(),
    },
}));

// For the chat server only (src/Warships.Chat): who is looking at which sea and who is
// on which team. The app answers it only on its second port, 8081, which nginx never
// sends anything to, so no browser can reach it. (It checks the port the request came in
// on, not the Host header: a browser can put anything in its Host header.)
app.MapGet("/internal/rooms", async (HttpContext context, GameServer game) =>
    context.Connection.LocalPort == 8081 ? Results.Ok(await game.GetChatRoomsAsync()) : Results.NotFound());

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
