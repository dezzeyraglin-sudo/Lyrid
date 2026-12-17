# Backup automatic X post (NBA top picks)

\`api/cron/x-backup-post.js\` posts the daily NBA top picks to @PeeWopProps on X
**only if nothing has been posted from the account by about 11:30 AM Chicago
time**. It is a backup for days you forget to post. You still post normally.

## What it does

- Runs from Vercel Cron at 17:30 and 18:30 UTC. It only acts when the Chicago
  time is between 11:30 AM and 1:59 PM, so daylight saving time does not matter.
  The 18:30 UTC run is a retry if the first run was skipped or failed.
- **Off by default.** It does nothing unless \`X_AUTOPOST_ENABLED\` is \`true\`.
- Checks the account's own original posts (no replies or reposts) since
  midnight Chicago. If there is at least one, it skips, because you already
  posted. If that check fails for any reason (error, rate limit, permissions),
  it does **not** post.
- Picks today's top 2 to 3 TAKE picks from the NBA board, strongest first, one
  per player. If the board can't be built it uses today's \`nba_prop_log\` rows.
  With fewer than 2 TAKE picks it posts nothing.
- Uses the same wording as the morning picks post, for example:

  \`\`\`
  3 unders we like tonight 🏀

  Andrew Nembhard UNDER 14.5 PTS
  Morez Johnson Jr. UNDER 10.5 PTS
  Naji Marshall UNDER 6.5 R+A

  No locks. We post the misses too.
  Full NBA board + Discord: lyrid.app

  21+ | Bet responsibly.
  \`\`\`

  The headline adapts: "3 unders…" / "2 unders…" when every pick is an under,
  "2 plays we like tonight 🏀" for two mixed picks, otherwise "Tonight's top NBA
  plays 🏀". It stays within 280 characters and is blocked if it contains
  "lock" or "guarantee" (the fixed phrase "No locks." is allowed).
- Posts at most once a day (\`published_insights\` row \`x-backup-<date>\`). If the
  post fails, that row is removed so the retry run can try again. If the table
  can't be written, it posts nothing.

No database migration is needed. It uses the existing \`published_insights\` and
\`nba_prop_log\` tables.

## Environment variables to add in Vercel

Project Settings, then Environment Variables. Add them for Production.

| Variable | Value |
| --- | --- |
| \`X_API_KEY\` | The app's API Key (also called Consumer Key) |
| \`X_API_SECRET\` | The app's API Key Secret (also called Consumer Secret) |
| \`X_ACCESS_TOKEN\` | Access Token generated for @PeeWopProps |
| \`X_ACCESS_TOKEN_SECRET\` | Access Token Secret generated for @PeeWopProps |
| \`X_AUTOPOST_ENABLED\` | \`true\` to turn the backup on. Anything else, or unset, keeps it off. |
| \`X_USER_ID\` | Optional. Defaults to \`1496807894\` (@PeeWopProps). |

\`CRON_SECRET\` and the Supabase variables (\`SUPABASE_URL\` plus
\`SUPABASE_SERVICE_ROLE_KEY\` or \`SUPABASE_SERVICE_KEY\`) are already set and are
reused.

### How to get the X keys

1. Sign in at https://developer.x.com with the @PeeWopProps account (or an
   account that can act for it) and create a developer account if you don't
   have one.
2. Create a Project and an App (or use an existing app).
3. In the app's settings, set **User authentication settings** / app
   permissions to **Read and Write**. If the app was Read-only before, change it
   before generating tokens.
4. Under **Keys and tokens**, copy the **API Key** and **API Key Secret**.
5. Under **Access Token and Secret**, generate the **Access Token** and
   **Access Token Secret**. Make sure they belong to @PeeWopProps and show
   Read and Write access.
6. Add the four values to Vercel, then redeploy so the deployment picks them up.
7. When you're ready, add \`X_AUTOPOST_ENABLED=true\` and redeploy.

Keep these values private. Never paste them into chat or commit them.

## Checking it without posting

Call the endpoint with the \`CRON_SECRET\` bearer and \`?dry=1\`. It builds the
text, runs the already-posted check if the X keys exist, and returns what it
would post. It never posts and never writes.

\`\`\`
curl -H "Authorization: Bearer $CRON_SECRET" "https://lyrid.app/api/cron/x-backup-post?dry=1"
\`\`\`

\`?force=1\` ignores the time window only. It still respects
\`X_AUTOPOST_ENABLED\`, the already-posted check and the once-a-day limit.
