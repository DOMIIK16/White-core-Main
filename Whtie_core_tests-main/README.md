# White Core

Referral platform built with Express, EJS and Supabase (Postgres + Auth), deployed on Vercel.

- **Production:** <https://whitecore-eight.vercel.app>
- **Health check:** <https://whitecore-eight.vercel.app/healthz>

## What is in the project

| Path | Purpose |
| --- | --- |
| `server.js` | Express app and all routes. Exports the app for Vercel and listens on `PORT` for local development. |
| `lib/db.js` | Postgres pool (`DATABASE_URL`) and transaction helper. |
| `lib/supabase.js` | Supabase Auth calls (create user, sign in, change password, delete user). |
| `db/engagement.sql` | Idempotent SQL for leaderboard helpers, missions, XP, streaks and badges. |
| `views/` | EJS templates. |
| `public/` | CSS, JS, images and video. Vercel serves this folder from its CDN. |
| `vercel.json` | Tells Vercel to include the EJS `views` folder in the function bundle. |

## Database design used by the app

The Supabase project already contains the production schema. The app uses:

- `profiles` – one row per user, created automatically by the `handle_new_user` trigger on `auth.users`.
- `profile_stats` (view) – available balance, total earned, pending withdrawals, active referral count.
- `tier_plans` – `tier1` = Member (60% commission, 100 registration fee) and `tier2` = Silver (70%, 200).
- `referrals` – created by the trigger when a registration includes a valid referral code.
- `payments` – registration and tier-upgrade payments.
- `transactions` and `withdrawals` – balances and payout requests.
- `leaderboard` (view) – all-time rank, active referrals and confirmed commissions.
- `monthly_leaderboard` (view) – monthly rank based on commissions and referrals activated this month.
- `missions`, `user_missions` and `check_ins` – quest definitions, per-user mission state and daily streaks.

Credentials live in Supabase Auth (`auth.users`); the app never stores passwords in its own tables.

## Environment variables

Copy `.env.example` to `.env` for local development. In Vercel, add the same variables under
**Project → Settings → Environment Variables** for Production, Preview and Development.

| Variable | Required | Description |
| --- | --- | --- |
| `DATABASE_URL` | yes | Supabase Postgres connection string. Use the **transaction pooler**, port `6543`. |
| `SUPABASE_URL` | yes | `https://<project-ref>.supabase.co` |
| `SUPABASE_ANON_KEY` | yes | Supabase **publishable** key. |
| `SUPABASE_SERVICE_ROLE_KEY` | yes | Supabase **secret** key. Server-side only – never expose it to the browser. |
| `SESSION_SECRET` | yes on Vercel | Long random string used to sign the session cookie. |
| `APP_URL` | no | Canonical site URL used in referral links. Defaults to the request host. |
| `WITHDRAWAL_MIN` | no | Minimum withdrawal amount. Defaults to `4000`. |

> **Important:** use the pooler host (`aws-0-eu-west-1.pooler.supabase.com:6543`) rather than the direct
> `db.<project-ref>.supabase.co` host. Direct connections are IPv6-only and do not work reliably from
> Vercel functions.

Generate a production session secret with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

## Local development

```bash
npm install
cp .env.example .env   # then fill in the values
npm run dev
```

Open `http://localhost:3000`. The health check is at `http://localhost:3000/healthz`.

Other scripts:

```bash
npm start       # node server.js (expects the variables to already be in the environment)
npm run check   # syntax check
```

## Deploy to Vercel

Vercel detects Express automatically. `server.js` is the entrypoint and exports the app, so no
build command, output directory or rewrite configuration is needed.

### Current deployment

The project is live as `whitecore` with:

| Setting | Value |
| --- | --- |
| Framework preset | Express |
| Node.js version | 22.x |
| Root directory | `.` |
| Build / output directory | Automatic |
| Function region | `dub1` (closest to the Supabase `eu-west-1` database) |
| Deployment protection | Vercel Authentication disabled (public site) |
| Environment variables | `DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `SESSION_SECRET`, `APP_URL`, `WITHDRAWAL_MIN` (all environments) |

Publish a new production build from this folder with:

```bash
vercel --prod
```

### Deploying from scratch

```bash
npm i -g vercel
vercel link            # or: vercel project create whitecore
vercel project update --framework express --node-version 22.x --yes
vercel env add DATABASE_URL --environment production,preview,development --value "<value>"
# repeat for SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY, SESSION_SECRET, APP_URL
vercel project protection disable --sso   # make the *.vercel.app URL public
vercel --prod
```

### Deploy from Git

Push the project to GitHub/GitLab/Bitbucket and import it at <https://vercel.com/new>.
Add the environment variables, then deploy.

### After deploying

1. Open <https://whitecore-eight.vercel.app/healthz> – it should return `{"status":"ok","database":"connected"}`.
2. Register an account and confirm the dashboard loads.
3. Confirm that `public/css`, `public/images` and `public/videos` load from the CDN.
4. Open `/leaderboard` and the dashboard **Quests** tab to confirm the engagement pages load.

Notes:

- `express.static()` is ignored by Vercel; `public/**` is served by Vercel's CDN instead. Local
  development still uses `express.static()`.
- EJS templates are not static assets. `vercel.json` includes `views/**` in the function bundle and
  pins the Express preset and the `dub1` function region.
- `.env` is excluded from deployments through `.vercelignore`; use the dashboard for production values.

## Payments and withdrawals

There is no payment gateway in this project. Payments are recorded as `pending` and must be confirmed
by an operator in the Supabase SQL editor:

```sql
-- Confirm a registration or tier-upgrade payment.
-- This activates a pending referral, credits the referrer's commission and
-- moves the user to the paid tier.
select public.confirm_payment('<payment-id>');
```

Find pending payments with:

```sql
select id, user_id, purpose, tier_id, amount, created_at
from public.payments
where status = 'pending'
order by created_at;
```

A database trigger (`on_payment_paid_update` / `on_payment_paid_insert` → `public.apply_paid_payment()`)
also applies this logic whenever a payment row reaches `paid`, including edits made directly in the
table editor. It sets `paid_at`, applies the tier, activates the referral and inserts the referrer's
`referral_commission` transaction (once per referral). `confirm_payment` remains the canonical
operator action and is safe alongside the trigger.

Withdrawal requests call `public.request_withdrawal(...)` using the payout account saved in Settings.
Process them with:

```sql
select public.set_withdrawal_status('<withdrawal-id>', 'paid');    -- or approved / rejected / cancelled
```

The `WITHDRAWAL_MIN` environment variable controls the minimum request amount shown in the dashboard.

## Leaderboard, quests and streaks

Apply the engagement schema once per database (it is idempotent):

```bash
psql "$DATABASE_URL" -f db/engagement.sql
```

You can also paste the file into the Supabase SQL editor. It creates the mission tables, the XP and
streak functions and the `monthly_leaderboard` view. No app redeploy is needed for the SQL itself, but
the pages that use it ship with the Express app.

### Leaderboard

- `/leaderboard` is public so the standings can be shared.
- **All time** uses the existing `public.leaderboard` view: confirmed `referral_commission` and `refund`
  transactions, plus active referrals.
- **This month** uses `public.monthly_leaderboard`: commissions confirmed since the 1st plus referrals
  activated since the 1st. The “Form” column compares the monthly place with the all-time place.
- Signed-in visitors see a “Your standing” card with rank, total earned, available balance and active
  referrals.

### Quests, XP and streaks

Everything is XP-only; no quest or badge pays cash, so there is no extra financial liability.

- **Daily check-in**: one per day (Africa/Lagos), tracked in `check_ins` with a streak counter. The first
  check-in grants the `daily_checkin` mission XP automatically.
- **Share mission**: clicking any share/copy button calls `public.track_share()`. The mission becomes
  claimable for that day.
- **Other missions** (`payout_details`, `first_referral`, `three_referrals`, `five_referrals`,
  `monthly_three`, `silver_tier`) calculate progress from the database when the page loads. Pressing
  **Claim** calls `public.claim_mission(code)`, which re-checks the goal server-side before granting XP.
- **Levels** are derived from total claimed XP: Newcomer (0), Scout (100), Connector (250),
  Influencer (500), Legend (1000).
- **Badges** are derived, not stored: First Recruit, Core Connector (5 referrals), Silver, Payout Ready,
  Week Streak (7 days), Top 10 and Signal Booster (shared at least once).

To change mission rewards or add a mission, edit `public.missions`. Supported `metric` values are
`checkin`, `share`, `payout_details`, `active_referrals`, `active_referrals_month` and `tier_silver`.
Supported cadences are `once`, `daily` and `monthly`.

## Security notes

- The Supabase **secret** key is used only on the server. The publishable key is used for password sign-in.
- Passwords are hashed and managed by Supabase Auth; they are never written to the application tables.
- Sessions are signed HTTP-only cookies (`SameSite=Lax`, `Secure` on Vercel), not in-memory sessions,
  so they survive serverless cold starts and multiple function instances.
- Registration uses the Supabase admin API with `email_confirm: true`, so there is no email verification
  step. Add an email confirmation flow before opening sign-ups to the public if you need verified emails.
- There is no password-reset email flow. The login page points users to the feedback page.
- The previous UI contained "change PIN" screens, but the database has no PIN column and the withdrawal
  function does not use one, so those screens were removed.
- Consider adding rate limiting or a CAPTCHA in front of `/register` and `/login` before a large launch.
