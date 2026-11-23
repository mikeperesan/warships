using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.RazorPages;

namespace Warships.Auth.Pages;

public class LogoutModel : PageModel
{
    public void OnGet()
    {
    }

    // A JWT can't be cancelled, so logging out means deleting the cookie that holds it.
    public IActionResult OnPost()
    {
        Response.Cookies.Delete(AuthCookie.Name, AuthCookie.Options(Request, TimeSpan.Zero));
        return Redirect("/");
    }
}
