using System.Net.WebSockets;
using System.Text.Json;

namespace Warships.Chat;

// Every chat room. Each sea has a room for everyone sailing in it or looking at its teams
// in port, and each team has a room of its own. Players never pick a room: the game says
// which sea and team each player is on (RoomPoller asks it once a second), and that
// decides which rooms they can read and write.
//
// Connections and the game's updates arrive on different threads, so everything here
// runs under one lock. A chat is small, so that's plenty fast.
public class ChatServer
{
    public const int MaxLength = 200;     // characters per message
    private const int HistoryLength = 30; // messages each room remembers for players who join it

    private readonly Lock _gate = new();
    private readonly Dictionary<int, ChatConnection> _connections = [];   // by user id
    private readonly Dictionary<string, Queue<ChatLine>> _history = [];   // by room id
    private Dictionary<int, RoomMember> _members = [];                    // from the game, by user id
    private string _gameRun = "";
    private long? _roomsUpdatedAt;

    public int ConnectionCount
    {
        get
        {
            lock (_gate)
            {
                return _connections.Count;
            }
        }
    }

    public double? SecondsSinceRoomsUpdate
    {
        get
        {
            lock (_gate)
            {
                return _roomsUpdatedAt is { } at ? Math.Round((Environment.TickCount64 - at) / 1000.0, 1) : null;
            }
        }
    }

    // ---- Connections (each runs on its own task) ----

    public async Task RunConnectionAsync(WebSocket socket, int userId, string username, CancellationToken requestAborted)
    {
        var connection = new ChatConnection(socket, userId, username);
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(requestAborted);
        Connect(connection);
        var sending = connection.RunSendLoopAsync(stop.Token);

        try
        {
            await ReceiveLoopAsync(connection, stop.Token);
        }
        catch (Exception e) when (e is WebSocketException or OperationCanceledException)
        {
            // The browser closed the tab or lost its connection.
        }
        finally
        {
            Disconnect(connection);
            connection.Close();
            stop.CancelAfter(TimeSpan.FromSeconds(2));
            await sending;
        }
    }

    private async Task ReceiveLoopAsync(ChatConnection connection, CancellationToken cancel)
    {
        // Room for a 200-character message even if every character is escaped.
        var buffer = new byte[2048];
        while (true)
        {
            var result = await connection.Socket.ReceiveAsync(new ArraySegment<byte>(buffer), cancel);
            if (result.MessageType == WebSocketMessageType.Close)
            {
                return;
            }
            // Our page only sends small text messages. Anything else isn't from it.
            if (!result.EndOfMessage || result.MessageType != WebSocketMessageType.Text)
            {
                return;
            }
            HandleMessage(connection, buffer[..result.Count]);
        }
    }

    // The only thing a browser can send: {"type":"say","room":"sea" or "team","text":"..."}.
    private void HandleMessage(ChatConnection connection, byte[] data)
    {
        if (!connection.AllowMessage())
        {
            connection.Send(Notice("Slow down: one message every 2 seconds."));
            return;
        }
        try
        {
            using var document = JsonDocument.Parse(data);
            var message = document.RootElement;
            if (message.GetProperty("type").GetString() != "say")
            {
                return;
            }
            var room = message.GetProperty("room").GetString();
            var text = Clean(message.GetProperty("text").GetString());
            if (text.Length == 0)
            {
                return;
            }
            if (text.Length > MaxLength)
            {
                connection.Send(Notice($"Messages are up to {MaxLength} characters."));
                return;
            }
            Say(connection, room, text);
        }
        catch (Exception e) when (e is JsonException or KeyNotFoundException or InvalidOperationException)
        {
            // Malformed message: ignore it.
        }
    }

    // Line breaks and other control characters become spaces, and the characters that
    // reverse the direction of text are dropped, so nobody can make their message look
    // like part of someone else's.
    private static string Clean(string? text)
    {
        if (text is null)
        {
            return "";
        }
        var characters = text
            .Where(c => c is not (>= '‪' and <= '‮') and not (>= '⁦' and <= '⁩'))
            .Select(c => char.IsControl(c) ? ' ' : c);
        return string.Concat(characters).Trim();
    }

    private void Connect(ChatConnection connection)
    {
        lock (_gate)
        {
            // One chat per account, like the game: a new tab replaces the old one.
            if (_connections.TryGetValue(connection.UserId, out var old))
            {
                old.Send(Json(new { type = "replaced" }));
                old.Close();
            }
            _connections[connection.UserId] = connection;
            connection.Send(Json(new { type = "hello", username = connection.Username }));
            connection.Rooms = RoomsFor(connection.UserId);
            connection.Send(RoomsMessage(connection.Rooms));
        }
    }

    private void Disconnect(ChatConnection connection)
    {
        lock (_gate)
        {
            if (IsCurrent(connection))
            {
                _connections.Remove(connection.UserId);
            }
        }
    }

    // ---- Messages ----

    private void Say(ChatConnection connection, string? roomKind, string text)
    {
        lock (_gate)
        {
            if (!IsCurrent(connection))
            {
                return;
            }
            // Only the rooms the game says this player is in.
            var room = roomKind switch
            {
                "sea" => connection.Rooms.Sea,
                "team" => connection.Rooms.Team,
                _ => null,
            };
            if (room is null)
            {
                connection.Send(Notice("You're not in that room right now."));
                return;
            }

            var line = new ChatLine(connection.Username, text);
            if (!_history.TryGetValue(room.Id, out var history))
            {
                history = new Queue<ChatLine>();
                _history[room.Id] = history;
            }
            history.Enqueue(line);
            while (history.Count > HistoryLength)
            {
                history.Dequeue();
            }

            var message = Json(new { type = "chat", room = roomKind, from = line.From, text = line.Text });
            foreach (var other in _connections.Values)
            {
                if (other.Rooms.Sea?.Id == room.Id || other.Rooms.Team?.Id == room.Id)
                {
                    other.Send(message);
                }
            }
        }
    }

    // ---- Who is in which room (from RoomPoller, once a second) ----

    public void UpdateRooms(GameRooms rooms)
    {
        lock (_gate)
        {
            _gameRun = rooms.Game;
            _members = [];
            foreach (var member in rooms.Members)
            {
                _members[member.UserId] = member;
            }
            _roomsUpdatedAt = Environment.TickCount64;

            // Players whose rooms changed get their new rooms, with each room's recent messages.
            foreach (var connection in _connections.Values)
            {
                var now = RoomsFor(connection.UserId);
                if (now != connection.Rooms)
                {
                    connection.Rooms = now;
                    connection.Send(RoomsMessage(now));
                }
            }

            // A team's chat ends with the team.
            var teams = _members.Values.Select(member => RoomsFor(member.UserId).Team?.Id).ToHashSet();
            foreach (var roomId in _history.Keys.Where(id => id.StartsWith("team:") && !teams.Contains(id)).ToList())
            {
                _history.Remove(roomId);
            }
        }
    }

    private Rooms RoomsFor(int userId)
    {
        if (!_members.TryGetValue(userId, out var member))
        {
            return Rooms.None;
        }
        // Team ids start again from 1 each time the game restarts, so the room id includes
        // the game run: a new Team 1 never sees an old Team 1's messages.
        return new Rooms(
            new Room($"sea:{member.SeaId}", member.SeaName),
            member.TeamId is { } teamId ? new Room($"team:{_gameRun}:{teamId}", member.TeamName ?? "Your team") : null);
    }

    private byte[] RoomsMessage(Rooms rooms) => Json(new
    {
        type = "rooms",
        sea = RoomView(rooms.Sea),
        team = RoomView(rooms.Team),
    });

    private object? RoomView(Room? room) => room is null
        ? null
        : new
        {
            name = room.Name,
            messages = _history.TryGetValue(room.Id, out var history) ? history.ToArray() : [],
        };

    // ---- Helpers ----

    private bool IsCurrent(ChatConnection connection) =>
        _connections.TryGetValue(connection.UserId, out var current) && current == connection;

    private static byte[] Notice(string text) => Json(new { type = "notice", text });

    // System.Text.Json escapes <, > and & by default, as an extra guard. The page also
    // only ever shows messages with textContent, never as HTML.
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    private static byte[] Json(object value) => JsonSerializer.SerializeToUtf8Bytes(value, JsonOptions);
}

// One chat message, as rooms remember it.
public record ChatLine(string From, string Text);

// What the game reports: everyone looking at a sea or on a team. Game is a random id for
// this run of the game.
public record GameRooms(string Game, RoomMember[] Members);

public record RoomMember(int UserId, string SeaId, string SeaName, int? TeamId, string? TeamName);
