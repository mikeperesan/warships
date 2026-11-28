using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.IdentityModel.Tokens;
using Warships.Chat;

var builder = WebApplication.CreateBuilder(args);

// Who is logged in comes only from the JWT in the auth_token cookie, checked with the
// auth server's public key exactly as the app checks it. nginx sends /chat/ here, so
// the browser sends the same cookie it sends to the app.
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
            ClockSkew = TimeSpan.Zero,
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

// The chat rooms, and the task that asks the game once a second who is in which room.
builder.Services.AddSingleton<ChatServer>();
builder.Services.AddHostedService<RoomPoller>();

var app = builder.Build();

// Stop browsers from guessing content types (same rule as the homework).
app.Use(async (context, next) =>
{
    context.Response.Headers.XContentTypeOptions = "nosniff";
    await next();
});

app.UseAuthentication();
app.UseAuthorization();
// The ping every 30 seconds also keeps nginx from closing a quiet chat.
app.UseWebSockets(new WebSocketOptions { KeepAliveInterval = TimeSpan.FromSeconds(30) });

// The chat WebSocket. RequireAuthorization rejects the handshake (401) unless the
// auth_token cookie holds a valid JWT, so only logged-in users can chat.
app.Map("/chat/ws", async (HttpContext context, ChatServer chat) =>
{
    if (!context.WebSockets.IsWebSocketRequest)
    {
        context.Response.StatusCode = StatusCodes.Status400BadRequest;
        return;
    }

    // Same rule as the game's WebSocket: only our own pages may open a connection that
    // carries the player's cookie.
    var expectedOrigin = $"{context.Request.Scheme}://{context.Request.Host}";
    if (!string.Equals(context.Request.Headers.Origin.ToString(), expectedOrigin, StringComparison.OrdinalIgnoreCase))
    {
        context.Response.StatusCode = StatusCodes.Status403Forbidden;
        return;
    }

    // Every message is sent under the username in the verified JWT, never a name the
    // browser picks.
    var userId = int.Parse(context.User.FindFirst("sub")!.Value);
    var username = context.User.Identity!.Name!;

    using var socket = await context.WebSockets.AcceptWebSocketAsync();
    await chat.RunConnectionAsync(socket, userId, username, context.RequestAborted);
}).RequireAuthorization();

// Whether the chat server is up and has heard from the game lately.
app.MapGet("/chat/health", (ChatServer chat) => Results.Ok(new
{
    status = "ok",
    connections = chat.ConnectionCount,
    secondsSinceGameUpdate = chat.SecondsSinceRoomsUpdate,
}));

app.Run();
