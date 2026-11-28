using System.Net.WebSockets;
using System.Threading.Channels;

namespace Warships.Chat;

// One browser's chat WebSocket. Messages go out through a queue with a single sender,
// because a WebSocket can't send two messages at once.
public class ChatConnection(WebSocket socket, int userId, string username)
{
    // Up to 5 messages in a row, then one more every 2 seconds.
    private const double Burst = 5;
    private const double SecondsPerMessage = 2;

    public WebSocket Socket { get; } = socket;
    public int UserId { get; } = userId;
    public string Username { get; } = username;

    // The rooms this player is in right now. Only changed by ChatServer, under its lock.
    public Rooms Rooms { get; set; } = Rooms.None;

    // A slow browser loses its oldest queued messages instead of holding up the chat.
    private readonly Channel<byte[]> _outbox = Channel.CreateBounded<byte[]>(
        new BoundedChannelOptions(64) { FullMode = BoundedChannelFullMode.DropOldest, SingleReader = true });

    private double _allowance = Burst;
    private long _lastCheck = Environment.TickCount64;

    public void Send(byte[] message) => _outbox.Writer.TryWrite(message);

    // Sends whatever is queued, then closes the connection.
    public void Close() => _outbox.Writer.TryComplete();

    // Only called from this connection's receive loop.
    public bool AllowMessage()
    {
        var now = Environment.TickCount64;
        _allowance = Math.Min(Burst, _allowance + (now - _lastCheck) / 1000.0 / SecondsPerMessage);
        _lastCheck = now;
        if (_allowance < 1)
        {
            return false;
        }
        _allowance -= 1;
        return true;
    }

    public async Task RunSendLoopAsync(CancellationToken cancel)
    {
        try
        {
            await foreach (var message in _outbox.Reader.ReadAllAsync(cancel))
            {
                await Socket.SendAsync(message, WebSocketMessageType.Text, endOfMessage: true, cancel);
            }
            if (Socket.State is WebSocketState.Open or WebSocketState.CloseReceived)
            {
                await Socket.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, cancel);
            }
        }
        catch (Exception e) when (e is WebSocketException or OperationCanceledException or ObjectDisposedException)
        {
            // The browser went away. Nothing left to do.
        }
    }
}

// A chat room: the sea's ("sea:med") or one team's ("team:<game run>:12").
public record Room(string Id, string Name);

// The (at most) two rooms a player is in.
public record Rooms(Room? Sea, Room? Team)
{
    public static readonly Rooms None = new(null, null);
}
