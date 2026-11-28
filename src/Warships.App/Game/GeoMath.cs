namespace Warships.App.Game;

// A real-world position in degrees.
public readonly record struct GeoPoint(double Lon, double Lat);

public static class GeoMath
{
    private const double EarthRadiusMeters = 6_371_000;
    private const double MetersPerDegree = 111_320;

    // The point `meters` away in compass direction `heading` (0 = north, 90 = east).
    // Treats the Earth as flat, which is accurate for one tick's worth of sailing.
    public static GeoPoint Move(GeoPoint from, double heading, double meters)
    {
        var radians = ToRadians(heading);
        var north = meters * Math.Cos(radians);
        var east = meters * Math.Sin(radians);
        return new GeoPoint(
            from.Lon + east / (MetersPerDegree * Math.Cos(ToRadians(from.Lat))),
            from.Lat + north / MetersPerDegree);
    }

    // Great-circle distance in meters (haversine formula).
    public static double Distance(GeoPoint a, GeoPoint b)
    {
        var lat1 = ToRadians(a.Lat);
        var lat2 = ToRadians(b.Lat);
        var dLat = lat2 - lat1;
        var dLon = ToRadians(b.Lon - a.Lon);
        var h = Math.Sin(dLat / 2) * Math.Sin(dLat / 2)
              + Math.Cos(lat1) * Math.Cos(lat2) * Math.Sin(dLon / 2) * Math.Sin(dLon / 2);
        return 2 * EarthRadiusMeters * Math.Asin(Math.Min(1, Math.Sqrt(h)));
    }

    // The compass direction from one point to another (0 = north, 90 = east), on the same
    // flat approximation as Move.
    public static double Bearing(GeoPoint from, GeoPoint to)
    {
        var east = (to.Lon - from.Lon) * Math.Cos(ToRadians(from.Lat));
        var north = to.Lat - from.Lat;
        return (Math.Atan2(east, north) * 180 / Math.PI + 360) % 360;
    }

    // The point a fraction t of the way along the straight longitude/latitude line from a to b.
    public static GeoPoint Lerp(GeoPoint a, GeoPoint b, double t) =>
        new(a.Lon + (b.Lon - a.Lon) * t, a.Lat + (b.Lat - a.Lat) * t);

    public static bool IsValid(GeoPoint point) =>
        double.IsFinite(point.Lon) && double.IsFinite(point.Lat)
        && point.Lon is >= -180 and <= 180 && point.Lat is >= -90 and <= 90;

    private static double ToRadians(double degrees) => degrees * Math.PI / 180;
}
