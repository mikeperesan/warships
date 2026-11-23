namespace Warships.App.Game;

public class Ship(int id, Player owner, GeoPoint position)
{
    public int Id { get; } = id;
    public Player Owner { get; } = owner;
    public GeoPoint Position { get; private set; } = position;
    public double Heading { get; private set; }
    public int Health { get; set; } = Balance.ShipHealth;
    public TimeSpan ReadyToFireAt { get; set; }    // game time (GameClock)
    public TimeSpan ProtectedUntil { get; set; }

    // Counts move orders, so a slow route check can't override a newer order.
    public int LatestRouteRequest { get; set; }

    // The ship sails a straight line at constant speed.
    private GeoPoint _routeStart;
    private GeoPoint _routeEnd;
    private double _routeLength;
    private double _routeTravelled;

    public void SailTo(GeoPoint destination)
    {
        _routeStart = Position;
        _routeEnd = destination;
        _routeLength = GeoMath.Distance(Position, destination);
        _routeTravelled = 0;
        if (_routeLength > 1)
        {
            Heading = GeoMath.Heading(Position, destination);
        }
    }

    public void Stop()
    {
        _routeLength = 0;
        _routeTravelled = 0;
    }

    public void Advance(double meters)
    {
        if (_routeTravelled >= _routeLength)
        {
            return;
        }
        _routeTravelled = Math.Min(_routeLength, _routeTravelled + meters);
        Position = GeoMath.Lerp(_routeStart, _routeEnd, _routeTravelled / _routeLength);
    }
}
