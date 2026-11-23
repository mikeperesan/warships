using System.Security.Cryptography;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Tokens;

namespace Warships.Auth;

// Signs login tokens (JWTs) with the auth server's RSA private key, using RS256.
// The app checks them with the matching public key, which we write to a shared volume.
public class JwtIssuer
{
    private readonly SigningCredentials _credentials;
    private readonly string _issuer;
    private readonly string _audience;

    public TimeSpan Lifetime { get; }

    private JwtIssuer(RSA privateKey, IConfiguration jwt)
    {
        _credentials = new SigningCredentials(new RsaSecurityKey(privateKey), SecurityAlgorithms.RsaSha256);
        _issuer = jwt["Issuer"]!;
        _audience = jwt["Audience"]!;
        Lifetime = TimeSpan.FromHours(jwt.GetValue<double>("LifetimeHours"));
    }

    public static JwtIssuer Create(IConfiguration jwt)
    {
        var privateKey = LoadOrCreatePrivateKey(jwt["PrivateKeyPath"]!);

        // Rewritten on every start, so the app always has the key that matches.
        WriteAtomically(jwt["PublicKeyPath"]!, privateKey.ExportSubjectPublicKeyInfoPem(),
            UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.GroupRead | UnixFileMode.OtherRead);

        return new JwtIssuer(privateKey, jwt);
    }

    public string CreateToken(int userId, string username)
    {
        var now = DateTime.UtcNow;
        // No "nbf" (not-before) claim: if this server's clock is a few seconds ahead of the
        // app's, the app would reject brand-new tokens. "exp" is what limits a token's life.
        var handler = new JsonWebTokenHandler { SetDefaultTimesOnTokenCreation = false };
        return handler.CreateToken(new SecurityTokenDescriptor
        {
            Issuer = _issuer,
            Audience = _audience,
            Claims = new Dictionary<string, object>
            {
                ["sub"] = userId.ToString(),
                ["name"] = username,
            },
            IssuedAt = now,
            Expires = now + Lifetime,
            SigningCredentials = _credentials,
        });
    }

    // The private key lives on a volume that only this container mounts.
    // It's created once and reused, so tokens stay valid across restarts.
    private static RSA LoadOrCreatePrivateKey(string path)
    {
        if (File.Exists(path))
        {
            var existing = RSA.Create();
            existing.ImportFromPem(File.ReadAllText(path));
            return existing;
        }

        var created = RSA.Create(2048);
        WriteAtomically(path, created.ExportPkcs8PrivateKeyPem(),
            UnixFileMode.UserRead | UnixFileMode.UserWrite);
        return created;
    }

    // Writes to a temporary file, then renames it, so nobody ever reads a half-written key.
    private static void WriteAtomically(string path, string contents, UnixFileMode mode)
    {
        var tempPath = path + ".tmp";
        File.WriteAllText(tempPath, contents);
        if (!OperatingSystem.IsWindows())
        {
            File.SetUnixFileMode(tempPath, mode);
        }
        File.Move(tempPath, path, overwrite: true);
    }
}
