using System.Security.Cryptography;
using Microsoft.IdentityModel.Tokens;

namespace Warships.Chat;

public static class JwtPublicKey
{
    // Loads the auth server's public key from the shared volume. On the very first
    // start the auth server may not have written it yet, so wait up to a minute.
    public static RsaSecurityKey Load(string path)
    {
        for (var waited = 0; !File.Exists(path); waited++)
        {
            if (waited == 60)
            {
                throw new FileNotFoundException("The auth server never wrote its public key.", path);
            }
            Thread.Sleep(TimeSpan.FromSeconds(1));
        }

        var rsa = RSA.Create();
        rsa.ImportFromPem(File.ReadAllText(path));
        return new RsaSecurityKey(rsa);
    }
}
