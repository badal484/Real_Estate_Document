# Backup and restore

This page explains how Eigen Estate's database is protected, how to take a backup before a risky change, how to get the data back, and how the monthly restore drill works. It is written for someone who is not an engineer. Follow the steps in order and copy the commands exactly.

## Why this matters

The database holds every company's leads, conversations, calls and bills. If it is deleted, damaged by a bad change, or wrongly edited, we must be able to put it back as it was. A backup only counts if we have **proved** we can restore it, which is why there is a monthly drill.

## How backups work

We use two kinds of backup.

**1. Render's "undo to any minute" (point-in-time recovery).**
Render keeps a running record of every change to the database. From the Render dashboard you can create a copy of the database exactly as it was at any minute in the recent past.

| Render plan | How far back you can go |
| --- | --- |
| Free database | **No backups at all.** Free databases are also deleted 30 days after they are created. Never use one for real data. |
| Paid database, Hobby workspace | The last 3 days |
| Paid database, Pro workspace or higher | The last 7 days |

You cannot go back to the last 10 minutes, and the restore always creates a **new** database. The old one is left untouched until you switch over.

**2. Our own backup files.**
The script `backend/scripts/db-backup.sh` saves a complete copy of the database as one compressed file on your computer. Use it:

- before any risky change (a new migration, a bulk edit, a data import, a switch of database);
- for the monthly drill;
- to keep a copy for longer than Render's 3 or 7 days.

Render can also make an export from its dashboard (Recovery page → Create export). Render keeps it for 7 days, it is only available on paid databases, and someone has to click the button; Render does not make one automatically.

> **Backups contain customers' personal data.** Keep backup files only in `~/eigen-backups` on your own computer and in one agreed encrypted place. Never email them, never put them in the project folder or on GitHub (git is set to ignore them), and delete them when they are no longer needed.

## One-time setup on your Mac

1. Install the PostgreSQL tools, if you have not already: `brew install postgresql@16`
2. Find the database address: Render dashboard → the database → **Info** → **External Database URL** → copy. This address contains the password; treat it like a password.
3. If you are not sure which PostgreSQL version Render runs, just run the backup. The script checks the version and tells you exactly what to install if it does not match.

## Take a backup before a risky change

1. Open Terminal in the project folder.
2. Load the database address without it showing on screen or being saved in your history:

   ```sh
   printf 'Paste the External Database URL and press Enter: '; read -rs DB_URL; echo
   ```

3. Take the backup:

   ```sh
   backend/scripts/db-backup.sh "$DB_URL"
   ```

   It ends with `DONE:` and the file name, for example
   `~/eigen-backups/eigen_eigen_prod_2026-12-04T103000Z.dump`. If it says `REFUSED:`, read the reason; it says what to fix.

4. Prove the backup is good (it takes about a minute and only uses your own computer):

   ```sh
   backend/scripts/db-restore-check.sh ~/eigen-backups/<the file name from step 3>
   ```

   It must end with **PASS**. Only then go ahead with the risky change.

5. Write down the backup file name and the time in `.plan/PROGRESS.md` next to the change.

## Restore: getting the data back

**First, stop and think.** Data written after the point you restore to will not be in the restored copy. Note the time things went wrong, and tell the team before you start.

Never restore over the live database. Both methods below build a **new** database, check it, and only then point the app at it, so you can always go back.

### Method A: Render "undo to any minute" (preferred if the problem is less than 3 or 7 days old)

1. Render dashboard → the production database → **Recovery**.
2. Under point-in-time recovery, choose the time just **before** the problem. Times are shown in UTC. India is UTC + 5 hours 30 minutes, so 15:30 in India is 10:00 UTC.
3. Give the new database a clear name, for example `eigen-prod-restored-2026-12-04`, keep "copy settings" on, and click **Start Recovery**. Wait until it shows as available.
4. Check it: take a backup of the **new** database with `db-backup.sh` (its External URL is on its Info page), then run `db-restore-check.sh` on that file. It must say PASS. Also open the app's main pages against it if you can, and confirm that recent leads look right.
5. Switch the app over: Render dashboard → the backend service (`contingency-copilot-backend`) → **Environment** → change `DATABASE_URL` to the new database's **Internal Database URL** → Save. Render redeploys the backend.
6. Check the live app: sign in, and open leads, conversations and billing.
7. Keep the old database **suspended, not deleted**, for at least 7 days in case something was missed. Then delete it.

### Method B: from one of our backup files (if the problem is older than Render's window)

1. Render dashboard → **New → Postgres**. Use the **same region** as the backend and a paid plan. Name it, for example, `eigen-prod-restored-2026-12-04`.
2. Copy its **External Database URL** and load it as in "Take a backup", step 2, but name the variable `NEW_DB_URL`.
3. Restore the file into it:

   ```sh
   pg_restore --no-owner --no-acl --exit-on-error --dbname="$NEW_DB_URL" ~/eigen-backups/<backup file>
   ```

4. Check it and switch over exactly as in Method A, steps 4–7.

If any step fails, **do not switch**. The live app keeps running on the old database while you get help.

## The monthly restore drill

**When:** the first working day of every month, and after any change to how the database is hosted.
**Who:** Badal, or whoever is named in `.plan/PROGRESS.md`.
**How long:** about 15 minutes.

1. Take a fresh backup of **production** ("Take a backup", steps 1–3).
2. Run the restore check on it. It restores the backup into a scratch database on your Mac called `eigen_restore_check`, then checks four things:
   - the restore finishes without any error;
   - every table in the backup is there after the restore;
   - every table has **exactly** the same number of rows as in the backup;
   - the history of database changes (migrations) is identical.

   Then it deletes the scratch copy. Add `--keep` at the end if you want to look inside it first.
3. Every three months, also practise **Method A** up to step 4 (create the recovered database and check it), then delete the recovered database. Render charges for it only while it exists.
4. Record the result in the table below and in `.plan/PROGRESS.md`.
5. **If the result is FAIL:** treat it as urgent. Do not make risky changes until a drill passes again. Read the `[FAIL]` lines; they say what went wrong.

| Date | Backup file | Rows checked | Result | Done by | Notes |
| --- | --- | --- | --- | --- | --- |
| | | | | | |

## Messages you may see

| Message | What it means | What to do |
| --- | --- | --- |
| `REFUSED: no database URL given` | The address was not passed in | Repeat step 2 of "Take a backup", then step 3 |
| `REFUSED: could not connect` | Wrong address, no internet, or Render is blocking your computer | Re-copy the External URL; check the database's **Access Control** on Render |
| `REFUSED: pg_dump is version X but the server is version Y` | Your tools are older than Render's database | Run the `brew install` command it prints, then rerun with the `PG_BIN=...` it shows |
| `REFUSED: output folder ... is inside the git repository` | You asked to save the backup inside the project | Leave out the folder to use `~/eigen-backups` |
| `REFUSED: scratch database name must end in _restore_check` | Safety lock: the check only ever overwrites a database with that ending | Leave out `--scratch-url` |
| `[FAIL] checksum does NOT match` | The backup file changed after it was made | Do not trust this file; take a new backup |
| `[FAIL] row count differs` or `tables ... missing` | The restored copy is not complete | Take a new backup and check again; if it fails again, get help |

## Using a Render export instead of our script

Download the export from the database's **Recovery** page. It is a `.dir.tar.gz` file. Unpack it with `tar xzf <file>.dir.tar.gz`, then run the check on the folder that contains `toc.dat`:

```sh
backend/scripts/db-restore-check.sh <unpacked folder>
```
