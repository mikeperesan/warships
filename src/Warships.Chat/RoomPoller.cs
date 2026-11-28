using System.Text.Json;

namespace Warships.Chat;

// Once a second, asks the game who is in which sea and team, and hands the answer to the
// chat rooms. The game answers on its internal port (8081), which only containers on
// the Docker network can reach, so the room list never comes from a browser.
public class RoomPoller(ChatServer chat, IConfiguration config, ILogger<RoomPoller> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var url = config["Game:RoomsUrl"] ?? throw new InvalidOperationException("Game:RoomsUrl is not set.");
        using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(3) };
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(1));
        bool? reachable = null;   // log only when this changes, not every second

        do
        {
            try
            {
                var rooms = await http.GetFromJsonAsync<GameRooms>(url, stoppingToken)
                    ?? throw new JsonException("The game sent no rooms.");
                chat.UpdateRooms(rooms);
                if (reachable != true)
                {
                    logger.LogInformation("Getting chat rooms from the game.");
                    reachable = true;
                }
            }
            catch (Exception e) when ((e is HttpRequestException or JsonException or TaskCanceledException)
                                      && !stoppingToken.IsCancellationRequested)
            {
                // The app is starting or restarting. Keep the rooms as they were and try again.
                if (reachable != false)
                {
                    logger.LogWarning("Can't get chat rooms from the game yet: {Error}", e.Message);
                    reachable = false;
                }
            }
        }
        while (await timer.WaitForNextTickAsync(stoppingToken));
    }
}
