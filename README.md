# Spend by supplier FY26-27

One page where people allocate each 2026 supplier to a department, take responsibility for it, and enter what they expect to spend between Dec 26 and Mar 27. It's invite only: nobody can see or change anything without a personal link.

## 1. Deploy

The page needs the function in `netlify/functions/state.mjs`, which checks invite links and stores everyone's edits in Netlify Blobs. Netlify only runs functions on sites deployed from Git or the Netlify CLI, not drag-and-drop.

- **Git:** push this folder to a repo, then in Netlify choose *Add new project → Import an existing project*. Leave the build command empty; the publish directory is `.` (already set in `netlify.toml`).
- **CLI:** in this folder run `npm install`, then `npx netlify deploy --prod`.

## 2. Set the admin key (required)

In Netlify, go to *Project configuration → Environment variables* and add:

| Key | Value |
|---|---|
| `ADMIN_KEY` | a long secret only you know, e.g. 20+ random characters |

Deploy again so the function picks it up. (`ACCESS_CODE` from earlier versions is no longer used. Delete it if you set it.)

## 3. Set yourself up

Open the site, click **Admin set-up**, type your name and the admin key. You're signed in as an admin. If you lose your link, do the same again to get back in.

## 4. Invite people

On the **Users** tab, add each person (name, email, department, role, Member or Admin), then click **Create invite link**. Copy the link or click **Email it** to open a ready-written email.

- Each link is personal and signs that person in. Their name is attached to every change they make, and they can't change it.
- **New link** replaces someone's link; the old one stops working straight away.
- **Delete** removes someone; their link stops working straight away.
- Members can work on suppliers. Only admins see the Users tab and can manage people, departments, settings and backups.
- The page always keeps at least one admin.

Links are stored only as one-way hashes, so nobody (including admins) can look up an existing link; they can only make a new one.

## History and Excel

- The **History** tab records every change: who, when, what, and the before and after values (latest 50,000 changes), including invite links created.
- **Download Excel** gives one workbook with Suppliers, Removed, By department, People and History sheets. It loads the SheetJS library from cdnjs when clicked.

## Updating the supplier list

The 483 suppliers are embedded in `index.html` (the `<script id="base">` block). Line ids are `s` + rank (`s001`…), so if you swap in a new list keep the ranks stable or allocations will move to different suppliers.
