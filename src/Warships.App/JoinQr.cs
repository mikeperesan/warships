using System.Text;
using QRCoder;

namespace Warships.App;

// The QR code on the big screen (screen.html): phones in the room scan it to open the game.
public static class JoinQr
{
    // An SVG of the QR code for some text: one black square per dark module on white,
    // with QRCoder's blank border around it so phones can find the code's edges.
    public static string Svg(string text)
    {
        using var generator = new QRCodeGenerator();
        using var data = generator.CreateQrCode(text, QRCodeGenerator.ECCLevel.M);
        var modules = data.ModuleMatrix;
        var size = modules.Count;
        var squares = new StringBuilder();
        for (var y = 0; y < size; y++)
        {
            for (var x = 0; x < size; x++)
            {
                if (modules[y][x])
                {
                    squares.Append($"M{x} {y}h1v1h-1z");
                }
            }
        }
        return $"""<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {size} {size}" shape-rendering="crispEdges"><rect width="{size}" height="{size}" fill="#fff"/><path d="{squares}" fill="#000"/></svg>""";
    }
}
