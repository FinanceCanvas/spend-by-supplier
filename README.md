# Spend by supplier FY26-27

One page where people allocate each 2026 supplier to a department, take responsibility for it, and enter what they expect to spend between Dec 26 and Mar 27.

## Deploy (shared, live list)

The shared list needs the small function in `netlify/functions/state.mjs`, which stores everyone's edits in Netlify Blobs. Netlify only builds functions from a Git repo or the Netlify CLI, not from drag-and-drop.

**Git:** push this folder to a repo, then in Netlify choose *Add new site → Import an existing project*. Leave the build command empty; the publish directory is `.` (already set in `netlify.toml`).

**CLI:** in this folder run `npm install`, then `npx netlify deploy --prod`.

**Optional access code:** in Netlify, *Site configuration → Environment variables*, add `ACCESS_CODE` with a code of your choice and redeploy. People are asked for it once per browser.

## Drag-and-drop won't work

Netlify doesn't run functions on drag-and-drop deploys, so the page can't reach the shared list. It then shows a message and won't let anyone change anything, so no one's work gets lost. Use Git or the CLI above.

## Names, history and Excel

- Everyone types their name when they open the page. It has to match someone on the Users tab, so add people there first. The very first name typed on a brand-new site is added automatically as Admin, so you can set up the list.
- The History tab records every change: who, when, what, and the before and after values. It keeps the latest 50,000 changes.
- *Download Excel* gives one workbook with Suppliers, Removed, By department, People and History sheets. It loads the SheetJS library from cdnjs when you click it.

## Updating the supplier list

The 483 suppliers are embedded in `index.html` (the `<script id="base">` block). Line ids are `s` + rank (`s001`…), so if you swap in a new list keep the ranks stable or allocations will move to different suppliers.
