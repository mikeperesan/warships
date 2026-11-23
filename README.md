# Warships

A real-time multiplayer naval game for CSE312. Each player commands three ships in a real-world ocean and battles everyone else in that ocean.

**Deployed app:** https://YOUR-DOMAIN (TODO: replace once deployed)

## Running locally

Requires Docker with Docker Compose. From the repo root:

```bash
docker compose up --build
```

Then open http://localhost:8080. No other setup is needed.

http://localhost:8080/health reports whether the app can reach the database.

## Project layout

| Path | What it is |
| --- | --- |
| `compose.yml` | Local setup: nginx, the auth server, the app, and Postgres |
| `compose.prod.yml` | Deployment overrides: ports 80/443 and the TLS certificate |
| `nginx/` | nginx configs. `app-routes.conf` holds the routes both setups share |
| `src/Warships.Auth/` | The auth server (ASP.NET Core Razor Pages): `/register`, `/login`, `/logout` |
| `src/Warships.App/` | The app (ASP.NET Core). Static files are in `wwwroot/` |

## How accounts work

- nginx sends `/register`, `/login` and `/logout` to the auth server. Every other request goes to the app, so the app never sees a password.
- On first start, the auth server creates an RSA key pair. The private key stays on the `jwt-private` volume, which only the auth server mounts. The public key goes on the `jwt-public` volume, which the app mounts read-only. Both volumes survive restarts.
- Logging in sets an `auth_token` cookie holding a JWT signed with RS256 that expires after 24 hours. The cookie is `HttpOnly`, `SameSite=Lax`, and `Secure` when served over HTTPS.
- The app checks each JWT with the public key alone. It doesn't call the auth server or look anything up in the database. It accepts only RS256 tokens, with a valid signature, before their `exp` time.
- Logging out deletes the cookie. All three account forms use XSRF tokens.

## Deployment

The deployed server runs the same containers. nginx serves HTTPS on port 443 and redirects port 80 to HTTPS. Steps for a fresh Ubuntu server (2 GB of RAM is enough; building the .NET image can run out of memory on 1 GB):

1. Point the domain's DNS A record at the server's public IP. Allow ports 22, 80 and 443 in the cloud provider's firewall.
2. Install Docker Engine and the Compose plugin: https://docs.docker.com/engine/install/ubuntu/
3. Install certbot and get a certificate. Nothing may be using port 80 while this runs.
   ```bash
   sudo snap install --classic certbot
   sudo certbot certonly --standalone -d your-domain.example
   ```
4. Clone the repo. Create `.env` from the example, then fill in `DOMAIN` and `POSTGRES_PASSWORD`.
   ```bash
   cp .env.example .env
   ```
5. Start everything:
   ```bash
   docker compose -f compose.yml -f compose.prod.yml up -d --build
   ```
6. Check that https://your-domain.example loads with no certificate warning, and that http://your-domain.example redirects to it.

To deploy new commits, run `git pull`, then the command from step 5 again.

Notes:

- The certificate's private key stays in `/etc/letsencrypt` on the server. Never copy it into the repo.
- The database has no published port, so it can't be reached from the internet. Don't add one.
- Postgres only reads `POSTGRES_PASSWORD` when it first creates its data volume, so set `.env` before the first start.
- Let's Encrypt certificates last about 90 days, which covers the rest of the semester. To renew one, stop nginx (`docker compose -f compose.yml -f compose.prod.yml stop nginx`), run `sudo certbot renew`, then start nginx again.

## Objective 4

TODO: describe what we built for Objective 4.
