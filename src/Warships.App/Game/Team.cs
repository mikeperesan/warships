namespace Warships.App.Game;

public enum TeamState
{
    Forming,     // in port, waiting for captains
    Launching,   // PostGIS is picking starting spots
    AtSea,
}

public class Team(int id, string name, int color, Sea sea, TimeSpan launchAt)
{
    public int Id { get; } = id;
    public string Name { get; set; } = name;   // its first captain can rename it in port
    public int FounderId { get; init; }        // the user who started the team
    public int Color { get; } = color;        // index into the browser's team colors
    public Sea Sea { get; } = sea;
    public TimeSpan LaunchAt { get; } = launchAt;
    public TeamState State { get; set; } = TeamState.Forming;
    public TimeSpan? LaunchedAt { get; set; }

    // Who captains each kind of ship, by ShipClass.Id. One player per ship.
    public Dictionary<string, Player> Crew { get; } = [];

    public bool IsFull => Crew.Count == Balance.Classes.Length;

    // At sea with no ship left afloat: the team is out.
    public bool IsSunk => State == TeamState.AtSea && Crew.Values.All(player => player.Ship is null);
}
