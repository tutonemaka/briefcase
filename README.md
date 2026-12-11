# Briefcase

Tasks, work hours and weekly timesheets for Semper Fidelis Pacific Law & Advisory.

Live app: https://tutonemaka.github.io/briefcase/

## How it works

- **Employer:** writes tasks, reviews the secretary's Friday timesheet, then approves it, marks it paid or sends it back.
- **Secretary:** sees tasks, ticks them off, logs hours with the dial or timer, records money handled, and submits the timesheet on Friday.
- Both phones sync through the office Supabase project (`briefcase`). Each phone keeps a full copy, so the app works offline and catches up when back online. If both phones change the same record, the changes are merged field by field.

## Security

- Only the two emails in the `members` table can sign in or see data. This is enforced by Postgres row-level security, not by the app.
- Sign-ups from any other email, and email changes, are rejected by a database trigger.
- Only the employer can change the pay rate, approve or pay a timesheet, or delete records.
- The app contains only the publishable key. No service key is used anywhere.

## Files

Plain HTML, CSS and JavaScript with no build step. `vendor/supabase.js` is the Supabase client (v2.120.0). `sw.js` caches the app for offline use; bump `VERSION` in it when files change.
