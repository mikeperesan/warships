namespace Warships.App.Game;

// Runs the game 20 times a second for as long as the app is up.
public class GameLoop(GameServer game, ILogger<GameLoop> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(1.0 / Balance.TicksPerSecond));
        while (await timer.WaitForNextTickAsync(stoppingToken))
        {
            try
            {
                await game.TickTimes.Time(game.TickAsync);
            }
            catch (Exception e)
            {
                logger.LogError(e, "Game tick failed");
            }
        }
    }
}
