import { startGame } from "./game.js";

// Shows who is logged in. The login token is in an HttpOnly cookie that this script
// can't read, so it asks the app instead. Logged-in players go on to the game lobby.
async function showAccount() {
    const account = document.getElementById("account");
    const response = await fetch("/api/me");
    const me = await response.json();

    // textContent and createElement never treat the username as HTML.
    if (me.username) {
        account.textContent = `Logged in as ${me.username}. `;
        account.append(link("/logout", "Log out"));
        startGame();
    } else {
        account.append(link("/login", "Log in"), " or ", link("/register", "register"), " to play.");
    }
}

function link(href, text) {
    const a = document.createElement("a");
    a.href = href;
    a.textContent = text;
    return a;
}

showAccount();
