using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.RazorPages;

namespace Warships.Auth.Pages;

public partial class RegisterModel(UserStore users, JwtIssuer jwt) : PageModel
{
    [BindProperty] public string? Username { get; set; }
    [BindProperty] public string? Password { get; set; }

    public string? Error { get; private set; }

    public void OnGet()
    {
    }

 public async Task<IActionResult> OnPostAsync()
 {
     if (Username is null || !UsernamePattern().IsMatch(Username))
     {
         Error = "Usernames are 3 to 20 letters, digits or underscores.";
         return Page();
     }
     if (Password is null || Password.Length < 8 || Password.Length > 64)
     {
         Error = "Passwords are 8 to 64 characters.";
         return Page();
     }

     var userId = await users.CreateUserAsync(Username, Password);
     if (userId is null)
     {
         Error = "That username is taken.";
         return Page();
     }

     // Log the new player straight in, exactly as the login page does, so they
     // don't have to type their name and password a second time.
     var token = jwt.CreateToken(userId.Value, Username);
     Response.Cookies.Append(AuthCookie.Name, token, AuthCookie.Options(Request, jwt.Lifetime));
     return Redirect("/");
 }

    // \z (not $) so a trailing newline doesn't sneak through.
    [GeneratedRegex(@"^[A-Za-z0-9_]{3,20}\z")]
    private static partial Regex UsernamePattern();
}
