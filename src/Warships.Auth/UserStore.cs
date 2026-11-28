using Npgsql;

namespace Warships.Auth;

// All database access for accounts. Every query passes values as parameters
// ($1, $2), never by building SQL strings, so there's no SQL injection.
public class UserStore(NpgsqlDataSource db)
{
    public async Task CreateTableAsync()
    {
        await using var command = db.CreateCommand("""
            CREATE TABLE IF NOT EXISTS users (
                id            INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
                username      TEXT NOT NULL,
                password_hash TEXT NOT NULL,
                created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
            );
            -- "Bob" and "bob" count as the same name, so nobody can pose as someone else.
            CREATE UNIQUE INDEX IF NOT EXISTS users_username_key ON users (lower(username));
            """);
        await command.ExecuteNonQueryAsync();
    }

    // Returns the new user's id, or null if the username is already taken.
    public async Task<int?> CreateUserAsync(string username, string password)
    {
        var passwordHash = BCrypt.Net.BCrypt.HashPassword(password);

        // RETURNING gives back the id of the row just added. When the name is taken,
        // ON CONFLICT DO NOTHING adds no row, so there's nothing to return (null).
        await using var command = db.CreateCommand(
            "INSERT INTO users (username, password_hash) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING id");
        command.Parameters.AddWithValue(username);
        command.Parameters.AddWithValue(passwordHash);
        return await command.ExecuteScalarAsync() as int?;
    }

    // Returns the user's id and username (as they registered it) if the password
    // is right, or null if the username doesn't exist or the password is wrong.
    public async Task<(int Id, string Username)?> CheckPasswordAsync(string username, string password)
    {
        await using var command = db.CreateCommand(
            "SELECT id, username, password_hash FROM users WHERE lower(username) = lower($1)");
        command.Parameters.AddWithValue(username);

        await using var reader = await command.ExecuteReaderAsync();
        if (!await reader.ReadAsync())
        {
            return null;
        }

        var id = reader.GetInt32(0);
        var storedUsername = reader.GetString(1);
        var passwordHash = reader.GetString(2);
        return BCrypt.Net.BCrypt.Verify(password, passwordHash) ? (id, storedUsername) : null;
    }
}
