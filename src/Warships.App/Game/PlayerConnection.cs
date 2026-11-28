using System.Net.WebSockets;
using System.Threading.Channels;

namespace Warships.App.Game;

// One browser's WebSocket. Messages go out through a queue with a single sender,
// because a WebSocket can't send two messages at once.
public class PlayerConnection(WebSocket socket, int userId, string username)
{
    public WebSocket Socket { get; } = socket;
    public int UserId { get; } = userId;
    public string Username { get; } = username;

    // Changed only by the game loop.
    public Player? Player { get; set; }    // set from joining a team until the team is gone
    public Sea? Watching { get; set; }     // the sea whose teams this player is looking at
    public Sea? Spectating { get; set; }   // the sea a big screen is showing (screen.html)

    // A slow browser loses its oldest queued messages instead of slowing everyone down.
    private readonly Channel<byte[]> _outbox = Channel.CreateBounded<byte[]>(
        new BoundedChannelOptions(256) { FullMode = BoundedChannelFullMode.DropOldest, SingleReader = true },
        _ => Interlocked.Increment(ref _droppedMessages));

    // Messages dropped for slow browsers, across all connections (shown at /api/stats).
    private static long _droppedMessages;
    public static long DroppedMessages => Interlocked.Read(ref _droppedMessages);

    private long _rateWindow;
    private int _commandsInWindow;

    public void Send(byte[] message) => _outbox.Writer.TryWrite(message);

    // Sends whatever is queued, then closes the connection.
    public void Close() => _outbox.Writer.TryComplete();

    // Only called from this connection's receive loop.
    public bool AllowCommand()
    {
        var second = Environment.TickCount64 / 1000;
        if (second != _rateWindow)
        {
            _rateWindow = second;
            _commandsInWindow = 0;
        }
        return ++_commandsInWindow <= Balance.MaxCommandsPerSecond;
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
