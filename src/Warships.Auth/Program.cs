using Microsoft.AspNetCore.DataProtection;
using Warships.Auth;

var builder = WebApplication.CreateBuilder(args);

// Postgres, for the users table. The connection string comes from compose.yml.
var connectionString = builder.Configuration.GetConnectionString("Default")
    ?? throw new InvalidOperationException("ConnectionStrings__Default is not set.");
builder.Services.AddNpgsqlDataSource(connectionString);
builder.Services.AddSingleton<UserStore>();

// Loads the RSA key pair (creating it on first run) and signs login tokens.
builder.Services.AddSingleton(JwtIssuer.Create(builder.Configuration.GetSection("Jwt")));

// Keys behind the XSRF tokens in our forms. Kept on the private volume so a
// form loaded before a restart still submits after it.
builder.Services.AddDataProtection()
    .PersistKeysToFileSystem(new DirectoryInfo(builder.Configuration["DataProtectionKeyPath"]!));
builder.Services.AddAntiforgery(options =>
{
    options.Cookie.SecurePolicy = CookieSecurePolicy.SameAsRequest;
});

// The register, login and logout pages live in Pages/.
// Razor Pages checks the XSRF token on every POST automatically.
builder.Services.AddRazorPages();

var app = builder.Build();

await app.Services.GetRequiredService<UserStore>().CreateTableAsync();

// Stop browsers from guessing content types (same rule as the homework).
app.Use(async (context, next) =>
{
    context.Response.Headers.XContentTypeOptions = "nosniff";
    await next();
});

app.MapRazorPages();

app.Run();
