namespace Warships.Auth;

// The cookie that carries the JWT. The app reads the same name
// (see src/Warships.App/Program.cs).
public static class AuthCookie
{
    public const string Name = "auth_token";

    public static CookieOptions Options(HttpRequest request, TimeSpan maxAge) => new()
    {
        HttpOnly = true,               // page scripts can't read the token
        Secure = request.IsHttps,      // HTTPS-only when deployed; still works on http://localhost
        SameSite = SameSiteMode.Lax,   // not sent with POSTs or WebSocket connections from other sites
        Path = "/",
        MaxAge = maxAge,               // survives browser restarts until the token expires
    };
}
