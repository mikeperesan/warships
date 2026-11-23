using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.RazorPages;

namespace Warships.Auth.Pages;

public partial class RegisterModel(UserStore users) : PageModel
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
        }
        else if (Password is null || Password.Length < 8 || Password.Length > 64)
        {
            Error = "Passwords are 8 to 64 characters.";
        }
        else if (!await users.CreateUserAsync(Username, Password))
        {
            Error = "That username is taken.";
        }

        if (Error is not null)
        {
            return Page();
        }

        return Redirect("/login?registered=true");
    }

    // \z (not $) so a trailing newline doesn't sneak through.
    [GeneratedRegex(@"^[A-Za-z0-9_]{3,20}\z")]
    private static partial Regex UsernamePattern();
}
