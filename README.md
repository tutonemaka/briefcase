# Briefcase

Tasks, work hours and weekly timesheets for Semper Fidelis Pacific Law & Advisory.

Live app: https://tutonemaka.github.io/briefcase/

## How it works

- **Employer phone:** write tasks and send the list to the secretary. Review her Friday timesheet, then approve it, mark it paid or send it back.
- **Secretary phone:** see tasks, tick them off, log hours (with a start/stop timer), note money spent on supplies, and submit the timesheet on Friday.
- Everything works offline. Records stay on each phone. Tasks, timesheets and replies travel between the phones as a share link (WhatsApp, Messenger or email).
- Pay is worked out at the hourly rate set by the employer (T$20 by default).

## Install

- **Android (Chrome):** open the link, tap ⋮, then *Add to Home screen* or *Install app*.
- **iPhone (Safari):** open the link, tap Share, then *Add to Home Screen*.

## Files

Plain HTML, CSS and JavaScript. No build step. `sw.js` caches the app for offline use; bump `VERSION` in it when files change.
