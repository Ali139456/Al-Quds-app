# Al-Quds Backend

Node + Express API and admin portal. The database is Supabase Postgres, and uploaded images are kept in Supabase Storage.

## Environment variables

`.env.example` lists them all. In production, set them in Railway > Variables. Never commit real values.

| Name | Needed | Purpose |
|------|--------|---------|
| `DATABASE_URL` | yes | Supabase **Session pooler** connection string |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | yes | Admin portal login (password of 10+ characters) |
| `SESSION_SECRET` | yes | Signs logins; 32+ random characters. Changing it logs everyone out |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | yes | Image uploads |
| `SEED_DEMO_USERS=1`, `OTP_DEMO_MODE=1` | testing only | Demo accounts; rider login codes shown in the app |
| `RESEED_MENU_ON_START=1` | no | Resets the menu to `db/seed-menu.js` on every start, replacing menu edits made in the portal |

## Running

The variables must be set in the terminal; the server does not read `.env` by itself.

```bash
npm install
node --env-file=.env server.js
```

- Admin portal: http://localhost:4000/admin
- Health check: http://localhost:4000/health (`/api` answers 503 until the database is ready)

On the first start the server creates the tables (`db/schema.sql`) and adds the menu, deals, coupons and settings (`db/seed.js`). Later starts keep the existing data.

## Logins

- **Customers** register with email and password. Guests can order without an account.
- **Riders** are added in the admin portal and log in with their phone number. No SMS provider is connected, so the login code appears beside the rider in the portal's Riders page.
- **Admin** uses `ADMIN_EMAIL` and `ADMIN_PASSWORD`. Every `/api/admin` route needs this login.

Apps send the login token as `Authorization: Bearer <token>`.

## Tests

The test covers the customer, rider, admin and inventory flows. It changes data, so it refuses any database that is not on localhost.

```bash
DATABASE_URL=postgresql://postgres:password@localhost:5432/alquds_test npm test
```
