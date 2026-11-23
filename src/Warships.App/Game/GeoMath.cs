namespace Warships.App.Game;

// A real-world position in degrees.
public readonly record struct GeoPoint(double Lon, double Lat);

public static class GeoMath
{
    private const double EarthRadiusMeters = 6_371_000;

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

    // The point a fraction t of the way along the straight longitude/latitude line from a to b.
    // PostGIS checks routes along this same line, so ships follow exactly the path it approved.
    public static GeoPoint Lerp(GeoPoint a, GeoPoint b, double t) =>
        new(a.Lon + (b.Lon - a.Lon) * t, a.Lat + (b.Lat - a.Lat) * t);

    // Compass heading from one point to another: 0 = north, 90 = east.
    public static double Heading(GeoPoint from, GeoPoint to)
    {
        var east = (to.Lon - from.Lon) * Math.Cos(ToRadians((from.Lat + to.Lat) / 2));
        var north = to.Lat - from.Lat;
        var degrees = Math.Atan2(east, north) * 180 / Math.PI;
        return (degrees + 360) % 360;
    }

    public static bool IsValid(GeoPoint point) =>
        double.IsFinite(point.Lon) && double.IsFinite(point.Lat)
        && point.Lon is >= -180 and <= 180 && point.Lat is >= -90 and <= 90;

    private static double ToRadians(double degrees) => degrees * Math.PI / 180;
}
