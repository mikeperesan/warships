using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.RazorPages;

namespace Warships.Auth.Pages;

public class LoginModel(UserStore users, JwtIssuer jwt) : PageModel
{
    [BindProperty] public string? Username { get; set; }
    [BindProperty] public string? Password { get; set; }

    public string? Error { get; private set; }
    public bool JustRegistered { get; private set; }

    public void OnGet(bool registered = false)
    {
        JustRegistered = registered;
    }

    public async Task<IActionResult> OnPostAsync()
    {
        var user = Username is null || Password is null
            ? null
            : await users.CheckPasswordAsync(Username, Password);

        if (user is null)
        {
            // Same message either way, so it doesn't reveal which usernames exist.
            Error = "Incorrect username or password.";
            return Page();
        }

        var token = jwt.CreateToken(user.Value.Id, user.Value.Username);
        Response.Cookies.Append(AuthCookie.Name, token, AuthCookie.Options(Request, jwt.Lifetime));
        return Redirect("/");
    }
}
