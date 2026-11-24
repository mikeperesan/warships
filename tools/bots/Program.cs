// Practice bots: computer captains to play with and against. They register, log in and
// play over a WebSocket exactly like a browser does. Start them with the rest of the app:
//
//   docker compose --profile bots up --build
//
// Settings (environment variables, all optional):
//   BOT_SEA     the sea to play in: med, caribbean, north or scs (default north)
//   BOT_TEAMS   how many all-bot enemy teams to keep at sea (default 2)
//   BOT_SERVER  where the game is (default http://nginx, the nginx container)
using Warships.Bots;

var server = Environment.GetEnvironmentVariable("BOT_SERVER") ?? "http://nginx";
var sea = Environment.GetEnvironmentVariable("BOT_SEA") ?? "north";
var teamCount = int.TryParse(Environment.GetEnvironmentVariable("BOT_TEAMS"), out var teams) ? teams : 2;

Console.WriteLine($"Practice bots: {teamCount} enemy teams in '{sea}', plus 2 bots to fill human teams.");

// Each squad is one all-bot team. The helpers join human players' teams in port, and the
// scout only watches the sea's teams in port to spot them.
var squads = new List<Bot[]>();
for (var i = 0; i < teamCount; i++)
{
    squads.Add([await StartBotAsync(), await StartBotAsync(), await StartBotAsync()]);
}
var helpers = new[] { await StartBotAsync(), await StartBotAsync() };
var scout = await StartBotAsync();
await scout.WatchAsync(sea);

while (true)
{
    // Replace any bot whose connection dropped (for example, the app restarted).
    if (scout.Closed)
    {
        scout = await StartBotAsync();
        await scout.WatchAsync(sea);
    }
    foreach (var squad in squads)
    {
        for (var i = 0; i < squad.Length; i++)
        {
            if (squad[i].Closed)
            {
                squad[i] = await StartBotAsync();
            }
        }
    }
    for (var i = 0; i < helpers.Length; i++)
    {
        if (helpers[i].Closed)
        {
            helpers[i] = await StartBotAsync();
        }
    }

    foreach (var squad in squads.Where(squad => squad.All(bot => bot.IsIdle)))
    {
        await FormTeamAsync(squad);
    }
    await HelpHumansAsync();
    await Task.Delay(1000);
}

async Task<Bot> StartBotAsync()
{
    while (true)
    {
        try
        {
            return await Bot.StartAsync(server, Names.Next());
        }
        catch (Exception e)
        {
            Console.WriteLine($"Waiting for the game to be up ({e.Message})");
            await Task.Delay(3000);
        }
    }
}

// Three bots start a team together, so it launches right away.
async Task FormTeamAsync(Bot[] squad)
{
    await squad[0].JoinAsync(sea, team: null, "battleship");
    for (var waited = 0; squad[0].TeamInPort is null && waited < 50; waited++)
    {
        await Task.Delay(100);
    }
    if (squad[0].TeamInPort is not { } teamId)
    {
        return;
    }
    await squad[1].JoinAsync(sea, teamId, "destroyer");
    await squad[2].JoinAsync(sea, teamId, "patrol");
    Console.WriteLine($"Bot team sailing: {string.Join(", ", squad.Select(bot => bot.Username))}");
}

// Fill the empty ships on any team in port that has a human captain, so they launch at once.
// A helper left in a team with no human (the human left) steps off again.
async Task HelpHumansAsync()
{
    var botNames = squads.SelectMany(squad => squad).Concat(helpers).Select(bot => bot.Username).ToHashSet();
    if (scout.LastSeaView?["teams"] is not System.Text.Json.Nodes.JsonArray teamsInPort)
    {
        return;
    }

    foreach (var helper in helpers.Where(h => h.TeamInPort is not null))
    {
        var team = teamsInPort.FirstOrDefault(t => t!["id"]!.GetValue<int>() == helper.TeamInPort);
        var crew = team?["crew"]!.AsObject().Select(c => c.Value?.ToString()).Where(name => name is not null);
        if (crew is not null && crew.All(name => botNames.Contains(name!)))
        {
            await helper.LeaveAsync();
        }
    }

    foreach (var team in teamsInPort)
    {
        var crew = team!["crew"]!.AsObject();
        var hasHuman = crew.Any(c => c.Value is not null && !botNames.Contains(c.Value.ToString()));
        if (!hasHuman)
        {
            continue;
        }
        var freeShips = crew.Where(c => c.Value is null).Select(c => c.Key).ToList();
        var freeHelpers = helpers.Where(h => h.IsIdle).ToList();
        for (var i = 0; i < Math.Min(freeShips.Count, freeHelpers.Count); i++)
        {
            await freeHelpers[i].JoinAsync(sea, team["id"]!.GetValue<int>(), freeShips[i]);
            Console.WriteLine($"{freeHelpers[i].Username} joined {team["name"]} as the {freeShips[i]}");
        }
    }
}
