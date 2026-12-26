# Using Saturday

A normal new installation starts empty; use its desktop shortcut to return to the same workspace. Keep paired backups before restore/update experiments and reconnect your assistant after an application update.

Saturday keeps your job records and documents on your computer. Use the web app on its own or connect an optional assistant. For installation, start with the [README](../README.md#install-and-start).

## Add and find jobs

1. Open **Jobs** and choose **Add job**.
2. Enter a **Job title** and **Company**. The main form also has an optional posting link, description, notes, and a star checkbox. Under **More details**, you can add employment type, work arrangement, location, compensation, source, an application deadline. Add reminders from job detail after saving.
3. Save the job to open its detail page. Use **Edit** there to correct its information later.

Saving checks all jobs, including closed jobs, for a matching posting link or the same title/company with a matching or missing location. Capitalization and repeated spaces are ignored for title, company and location; posting links ignore host capitalization and fragments while keeping query parameters. If **A similar job already exists** appears, nothing was saved. Open a matching job, choose **Keep editing**, or explicitly **Create anyway** to save a separate opening. Your fields, star and selected tags are retained. **Save job** always checks again; editing a job does not merge or deduplicate records.

**Jobs** starts with Active jobs. **Status** also offers Closed, All, or any one current stage. Open a row for job details; the list has no inline stage actions. Every new job starts in the first available open stage and receives an initial milestone.

Use **Search jobs** to match title, company or location. Advanced filters retain separate title/company/location searches, milestone history, work arrangement, employment type, origin, source, dates and assistant assessment. Status, Starred and Sort apply as soon as you change them. Search applies when you press Enter, and Advanced filters (including Tags; choices are toggle pills, and From/Through or Minimum/Maximum appear once you pick Date range or Scored) open from the **Advanced filters** button, which shows how many are applied, and apply with **Apply filters** (a note beside the button says when changes are not applied yet). Choices within a category match any choice, while categories combine with AND. Text treats `%`, `_` and backslash literally.

Choosing a stage in **Status** selects where a job is now and includes closed jobs. **Milestone history** (under Advanced filters) selects jobs with a recorded milestone, including scheduled milestones; while it is selected without a stage, Status reads All so closed jobs are not hidden. Removing the Status chip returns to Active. Names can change without breaking saved stage links.

Sort by recently updated/created, highest score, earliest reminder or deadline. Missing scores/dates sort last; scores allow decimals and zero without a fixed scale. Jobs shows matching counts and 50 results per page. Apply/filter/sort changes reset paging; URLs, chips and detail return links preserve other applied choices. Dates and inclusive ranges use the server computer's local calendar.

## Record progress and notes

On job detail, **Change stage** is the primary action and opens a dialog. Choose an available destination, today's or a past date, and an optional note. Saving changes the current stage immediately and records a milestone together. Moving backward or skipping stages is allowed. A stage marked closed closes the job; selecting an open stage reopens it. There are no dedicated Dismiss/Reopen buttons and no automatic movement from dates or history.

**Add history** opens a dialog on job detail. Record a general note (text required), a past milestone, or a confirmed future milestone. It never changes current placement. For example, adding a missing Screening milestone while at Offer leaves the job at Offer. Future entries display **Scheduled** and count in milestone history; they are not completed-interview statistics.

Each history entry has an **Edit history** button that opens a prefilled dialog. Use **Save history** to save corrections or **Delete history** there to permanently remove the entry after confirmation. Editing/removing the only milestone supporting the current stage is blocked: change to another stage first, then correct it. Date/note-only corrections remain possible. Other history corrections change historical counts without moving the job.

These short forms use the same dialogs as Network, becoming bottom sheets on phones. Cancel closes the dialog; Saturday asks before discarding unsaved edits. Saving closes it and refreshes job detail while retaining the original Dashboard or Jobs return link. Add/Edit job remain separate pages.

Updates from an assistant use the same rules. Refresh to see other-client changes. If two clients change stage, the last successfully committed move determines placement and both actual moves retain their milestones. After an uncertain save response, inspect placement/history before retrying.

## Configure workflow stages

Open **Settings → Workflow**. Stages are listed in compact rows grouped as Open, Closed and Archived. The Starting stage cue identifies where new jobs begin, and each row links to its current jobs. Use the up and down arrows to reorder within a type. **Edit** opens a row to rename it, change whether it closes the job, or archive it (archiving needs the stage to be empty). Add a stage with a unique name and optional **Closes the job**. A starting-stage change asks for confirmation and affects future jobs only.

Use **Edit stage** on a row to rename it or change whether it closes jobs. Closure is locked while jobs or history reference that stage; create a replacement stage if you need different behavior. Renaming updates labels throughout existing history without changing IDs or counts.

**Archive stage** is available only when it has no current jobs and at least one open stage remains. Move occupied jobs first. Archiving retains milestones and removes the stage from movement choices. **Restore stage** retains its ID and appends it within its open/closed type. If another available stage uses its name, rename the archived row before restoring. There is no permanent stage deletion.

Configuration takes effect immediately without restarting. Other open browsers or assistant clients see it on their next read/refresh. Workflow is ordinary application data available through allowed browser access; server and authentication maintenance remain host-only. MCP can discover stages but has no workflow-configuration tools.

## Read the Dashboard

**Job pipeline** appears first and shows current placement across all jobs, with open stages first and closed destinations afterward. Each column shows its full count and up to 20 cards, most recently updated first. Use the arrows below the board, swipe horizontally on a phone, or scroll horizontally with a trackpad to browse stages. Each gesture advances one stage without navigating or changing browser history; vertical gestures still scroll the job list or page. Returning to Dashboard may reset the visible stage. Neighboring stage previews fade at the outer edges, and the first and last stages align with the board edges without empty gaps. When a stage name has keyboard focus, use Left/Right to browse adjacent stages. The cards slide horizontally when browsing; reduced-motion preferences make the change instant. On phones, the arrows sit beside the stage-position text below the card. Saturday shows only the stages that fit, with one stage at a time on phones and no horizontal scrollbar. Select a stage name to see all jobs in that stage; small page arrows within a stage browse its jobs. Cards show the role and company on two lines.

Open a card to view details and use **Change stage** there. The Dashboard return link preserves job pages, but may reset the visible stage window; pages adjust if jobs have moved away. The board has no dragging or inline stage controls.

Below the board, **Needs attention** and **Coming up** appear on the left and **Milestone history** on the right; they stack in that order on smaller screens. **View all jobs** beside the board heading opens the full Jobs list.

**Milestone history** counts distinct jobs with each milestone across active and closed jobs, including scheduled milestones. Counts overlap; repeat milestones count a job once. Each row has a bar showing that stage's share of all jobs, and the count links open the matching Jobs history filter, separately from current-stage filters.

**Needs attention** lists active reminders for jobs and people, including closed jobs, alongside open-job application deadlines, grouped by urgency (Overdue, Today, Upcoming) and ordered by time. Each row shows how late or soon it is ("3 days overdue", "Tomorrow · 09:00", "Due in 2 days"); hover the date for the full date. Five rows show, always including at least one from each group, with **Show N more** / **Show less** inside the same card to reveal the rest. Long notes show two lines; hover for the whole note. Choose the check mark on a reminder to **dismiss** it; the message offers **Undo**, and dismissed reminders are also under Past reminders on the job or person. When something is overdue or due today, small links under the header ("3 overdue", "1 due today") jump to the list. Cards on the board show a star for starred jobs, a red dot when a reminder is overdue, and how long the job has been in its stage (5d under a month, then months such as 3mo, then years such as 1y; closed stages omit it). **Coming up** shows future history on open jobs. Dashboard uses saved stage names and ordering. Archived milestone counts remain available under **Archived milestones**; archived stages have no board columns.

Job detail puts compact Reminders and Job details on the left at desktop widths, followed in reading order by History, Documents, Network and Job description on the right. On phones they stack in that order, with Job details initially collapsed. History initially shows five recent and three upcoming entries; Show more reveals the rest. Documents initially shows three files, with Show more for the loaded preview and Manage documents for the complete list. Long notes/descriptions have Show more/Show less disclosures; these preserve the full content and work without JavaScript.

## Reminders, starred jobs, and assessments

Use **Star** on a job to mark it for attention; starred jobs show a star in lists. In **Reminders**, choose **Add reminder** and enter a date, time and optional note. Each job or person can have multiple reminders. Time visibly defaults to **00:00** in the form; cards hide that time and show only the date. Other times remain visible. Schedules stay exactly as entered across devices and travel, without timezone conversion. Midnight means the beginning of the selected day, so a midnight reminder becomes overdue as that day starts. Today and overdue calculations use the server computer's local clock and refresh with the page.

Active cards offer **Dismiss reminder** and **Edit reminder**. Dismissal keeps the reminder under **Past reminders**; it does not claim an appointment happened or add history. Past cards offer only **Edit reminder**. Both editors contain confirmed **Delete reminder**, **Cancel** and **Save reminder**. An **Active** checkbox can restore a dismissed reminder; editing its note or schedule alone keeps it inactive and preserves its dismissal date. An unchanged old schedule can immediately be overdue when restored. Reminder lists have independent five-item pages; past reminders are inside a disclosure.

**Change stage**, **Add history** and **Add interaction** can include an optional **Add reminder** section. Both records save together, then remain independent. Reminder notes start from the activity note and can be changed separately. Appointment details/outcomes belong in history or interactions. Adding activity, deleting history, unlinking a person or closing a job never automatically dismisses reminders. Closed-job reminders remain on Dashboard. Reminders do not send notifications or recur.

**Assistant assessment** appears as a Score button in the metadata row after the current stage when a score exists. Select it to open a popup with the full score and notes managed through MCP. Missing scores are hidden. You can read both in the UI but cannot edit them there. There is no fixed scoring scale; ask your assistant to use a consistent scale and explain its criteria. An empty score means unscored; zero is a valid score.

## Network and job relationships

Open **Network → Add person**. Name is required; role, organization, phone, email, profile/website and general Notes are optional. Save, then use **Edit details** for corrections. Duplicate names/emails are allowed; Saturday does not merge people automatically.

Type a **Name** and choose a Reminder or Sort; Reminder and Sort apply as soon as you change them, and Name applies when you press Enter. Open **More filters** (the button beside Name, with a count of applied filters) for **Role**, **Organization** and Tags, then press **Apply filters**. Every supplied field must match; text uses literal contains matching, including `%`, `_` and backslash. Filters/pages live in the URL for refresh, sharing and Back/Forward. Clear filters shows everyone; it appears once a filter is applied or edited. Lists have 50 people per page; sorts are Name, Earliest reminder, and Latest recorded interaction. Missing dates sort last.

On a person's page, **Link to job** searches existing jobs (including closed jobs). On a job, its **Network → Link person** chooser searches existing people by name/role/organization. Both popups work the same way: results appear as you type, each choice is a card with its initials, details and (for jobs) its stage, already-linked records are marked, and the confirm button names what you picked (for example **Link Ada Lovelace**). Select a record, optionally enter a **Relationship note**, and explicitly confirm the link. A person can link to many jobs and a job to many people. On either side, the linked row's **⋮ actions menu** offers **Edit link note** and **Unlink**. Unlink keeps both records and their history. Person **Notes** are general context; **Relationship note** applies only to that job.

From the job chooser, **Add person** opens the normal form and returns to the chooser with the saved person selected. Confirm **Link person** to create the relationship; saving alone does not link. Cancel returns to the job. If the job is unavailable, the person can still be saved in Network. **Add job** in the person's Link to job popup works the same way: it opens the normal Add job form and returns to the popup with the new job selected, and you still confirm **Link job**.

People use the same **Reminders** card and editor as jobs. A reminder belongs to exactly one job or person. For application-specific contact, attach it to the job; for general networking, attach it to the person. List summaries show the earliest active reminder. Reminder filters match any active reminder; Upcoming includes later today, Today matches the calendar date, and Overdue compares the saved schedule with the server's current local date/time.

**Interactions** is optional. Add a completed interaction with its date and **Interaction note**; backdated entries are supported, future contact belongs in Reminders. **Edit interaction** opens the saved date/note, with **Delete interaction** inside and confirmation before permanent removal. Cancelling deletion keeps the editor and unsaved note. Recording an interaction never clears a reminder. History sorts by date, then recording order; paginated history and linked jobs have independent pages. “Last recorded interaction” summarizes notes on file, including unanswered outreach; “None recorded” does not prove you have never contacted someone.

On job detail, **Link person** keeps search, person selection and the optional relationship note in one dialog. Search by name, role or organization, choose a person from the five results per page, then add a note if needed. You can select a different person directly without leaving the form. Cancel and the link button stay visible while the dialog scrolls. Link to job on a person's page keeps its selection and note the same way through search and paging. Confirm Link person to save; creating or selecting someone does not link them automatically. Unsaved selections/notes ask before dismissal, and failed saves keep the draft.

Opening a person from filtered Network results preserves those filters and the list page through detail, Edit details, Save and Cancel. Opening from a job provides a Back to Job link retaining that job's original Dashboard/Jobs context. Independent linked-job and interaction pages survive editing. A direct person link returns to Network by default.

Reminder and Network interaction dialogs, plus **Edit link note** on either side of a relationship, ask before discarding unsaved edits through Cancel, Close, Escape, or the backdrop. Failed saves keep the draft for correction or sign-in and retry.

## Tags

Job tags and People tags are separate collections. Add tags while creating/editing a record, or choose **Edit tags** below its detail header. Every tag appears as one chip you can switch on or off: selected tags are tinted with a check mark. With more than a dozen tags a search box appears and filters as you type; if nothing matches, choose **Create “name”** to make it. Unchecking a tag removes only that assignment. Linking a person to a job keeps their tags independent.

Names use letters and numbers with spaces between words. `Career faIR` is saved as `career_fair` and displayed as **career fair**. Underscores pasted into a name/search are treated as spaces. Names are limited to 50 characters after normalization; punctuation and non-ASCII letters are not supported. Names must be unique within their collection. Search ignores capitalization and treats spaces/underscores equally.

Pick a tag color from the ten swatches, or choose a custom color with the browser's color picker or a six-digit hex value such as `#12abcd`. Tags show the color as a soft tint with a dot, and the text stays easy to read on any color. Tags sort alphabetically; selected tags appear first in pickers. Record lists show two tags (three on wide screens) and a +N chip for the rest, whose tooltip names them; open detail to see all. Dashboard pipeline cards remain compact.

**Create a tag** inside a picker immediately saves its reusable name/color. The surrounding job/person is saved only when you submit its own form. Cancelling the editor leaves the new tag available. For a duplicate name, choose **Use existing tag**; its saved color is preserved. Without JavaScript, ordinary form submission supports the choices already shown; enhanced search, paging and inline creation require JavaScript.

On Jobs or Network, open **Advanced filters** (Jobs) or **More filters** (Network), select Tags and press **Apply filters**. Any selected tag can match, while other filter categories must also match. Jobs keeps its Status selection. Applied chips remove individual filters. A deleted or merged-away tag in a bookmarked filter shows as unavailable and returns no matches until removed.

Open **Settings → Tags** to create or edit definitions in either collection. Renaming or recoloring updates every display. **Delete tag**, inside its edit dialog, asks for confirmation and removes the definition and its assignments while keeping jobs and people. Unused tags remain available until deleted or merged.

**Merge tags** combines exactly two tags from the same collection. Select First tag and Second tag, review the result name/color (defaulted from the first), and confirm **Merge tags**. Every record using either tag receives the result once. The first tag's ID survives and the second definition is removed; this has no Undo action. A name belonging to a third tag is rejected. For example, five jobs plus four jobs with two overlapping produces seven tagged jobs, with four assignment sets changed. Filters for the first ID continue to work; filters for the removed ID must be replaced.

If another client deletes or merges a selected tag while you edit, your other draft values remain. Remove or replace the unavailable selection and retry. An expired login also keeps the draft; sign in in another tab and retry manually. Deleting a job/person removes its assignments and keeps reusable tag definitions. Database backups include tag definitions and assignments.

## Deleting jobs and people

On job or person detail, open the **⋮ actions menu** and choose **Delete job** or **Delete person**. Review the named record and confirm, or Cancel. This is permanent; there is no Trash or Undo.

- **Delete job** removes the job, its complete history, reminders, tag assignments, person relationships and all job-specific documents. Linked people, their interactions and documents stored elsewhere remain.
- **Delete person** removes that person's interactions, reminders, tag assignments and job relationships. Linked jobs and their history/documents remain.

Your connected assistant can also delete a specific job or person through MCP with the same scope and recovery behavior. It must read the record, explain what will be removed and obtain your explicit authorization. A request to close a job or unlink someone does not authorize permanent deletion.

The counts describe the last loaded state. Confirmation includes changes saved before deletion starts, so newly added history, relationships or job documents are included. Use **Unlink** to remove just one relationship, or **Change stage** to close an application while keeping its history and files.

Successful deletion returns to your originating list or job and shows a confirmation. If job document cleanup is interrupted, Saturday finishes it during recovery before accepting conflicting data access. A recovery-required message means cleanup has not finished; do not submit another deletion. If reopening cannot finish it, use the [host recovery command](agent-guide.md#file-storage-and-recovery-commands). Existing backups retain their contents; restoring one is a separate operation that may replace newer changes.

## Documents and Profile

**Documents** holds reusable files. Choose **Upload** to save a file immediately (up to 25 MiB), or **New document** to create Markdown. Search by filename, narrow by **Type** (Markdown, PDF, Image and so on) and choose **Sort by** Name, Recently updated or Largest first; Type and Sort apply as soon as you change them. Each row offers Edit and a menu with Preview, Download, Rename, Duplicate, and permanent Delete. There is no Trash or automatic version history.

A document's page shows its type, size and last update, with Download, Edit and a menu for Rename, Duplicate and Delete (HTML documents also offer Generate PDF). Markdown has a visual editor and a source mode, chosen with the **Visual | Markdown** switch above the text: use the style menu for Paragraph and Headings 1–3, and the buttons for bold, italic, strikethrough, lists, quotes and links. Tables and checkbox lists can be viewed and edited visually; pressing Enter inside a table cell does nothing, because a cell is one line. Before a document opens visually, Saturday checks that the visual editor would write back exactly what it read. HTML is shown as plain text in the visual editor: a tag such as `<style>` or `<div>` in a Markdown file is kept, edited and saved as the text it is (written as `&lt;style&gt;`), and is never interpreted. Images, link or footnote definitions, headings underlined with `---` or `===`, and anything else the editor would rewrite (for example a checkbox item with a wrapped second line, or a table cell with extra spaces inside code) stay in source mode to preserve them, and a note above the text names which one is the reason. If a visual edit would produce text that cannot be read back, the save is refused, your edits are kept, and the Markdown source opens so you can fix it. The toolbar stays at the top of the screen as you scroll a long document. On a computer, **Save** and **Cancel** sit at the right of the toolbar; on a phone they stay at the bottom, above the keyboard. A note shows when there are unsaved changes, and Ctrl or ⌘ + S also saves. Saturday keeps a draft of unsaved edits in this browser and offers to restore it if the page is reloaded or closed. Pasting from Word or Google Docs keeps basic formatting only; tables and images are simplified. A new document starts with its name “Untitled” selected so you can type over it. HTML and TXT use source editors. Editing is limited to valid UTF-8 text up to 1 MiB. PDFs support browser preview/download; other binary formats download only. Nothing is saved until you save. If another editor or assistant changes the file, reload and reconcile, or save your draft as a separate copy.

Open **Profile** from the Documents header to choose the documents your assistant reads. The page shows how many of the five are set up, grouped as **About you** (Master CV, Career direction, Assistant preferences) and **Templates** (Resume template, Cover letter template):

| Designation           | Required format |
| --------------------- | --------------- |
| Master CV             | Markdown        |
| Resume template       | HTML            |
| Cover letter template | HTML            |
| Career direction      | Markdown        |
| Assistant preferences | Markdown        |

For an empty slot choose **Select document** to pick an existing file (search by filename; the list shows only files the slot can use), or open its menu to **Upload a file** or **Create new document**. For a slot that is set, **Edit** changes the file, and the menu offers **Choose another document**, **Upload a replacement**, **Create new document** and **Clear selection**. The picker also has **Upload** and **Create new**, and the file you upload or save is selected automatically. Selected files must be readable UTF-8 within the 1 MiB limit. They remain ordinary Documents entries with designation labels. Clearing or replacing a selection keeps the old file. If one selected file can no longer be read, only that slot shows an error; select another document or clear it. PDF/Word conversion is not included.

On a job, choose **Manage documents** to upload/create attachments or **Copy to this job** for an independent copy of a reusable document (search by filename, pick a file, and adjust the destination name). Editing a job copy never edits its source. The main Documents page does not browse job folders.

To export a resume, save self-contained HTML and choose **Generate PDF** from its preview. Saturday saves a new PDF beside the HTML; existing PDFs are preserved with numbered filenames. Later HTML edits do not update previous PDFs. Scripts and external resources are blocked, so use self-contained print CSS and installed fonts. PDF generation requires Chrome prepared during setup.

## Messages and confirmations

Short confirmations ("Document saved.", "Reminder dismissed.") appear as a message at the bottom of the screen and fade after a few seconds. Moving the pointer onto a message, or tabbing into it, keeps it on screen. A message with an action, such as **Undo**, stays longer. Failures appear in red and stay until you dismiss them with the **×** button. A newer confirmation replaces an older one; errors and messages with an action can stack, and the oldest leaves first.

Actions that delete or replace data, or that lower protection (such as turning off the password), ask you to confirm in a dialog. While Saturday is carrying out the action the dialog cannot be closed and its buttons are disabled, so it cannot be submitted twice. On a phone, dialogs rise above the on-screen keyboard.

## Appearance

Open **Settings → Preferences → Appearance → Theme** and choose **System**, **Light**, or **Dark**. Changes apply immediately and are remembered in this browser for this Saturday address; other devices can use different choices. System is the default and follows your device’s appearance as it changes. Tabs at the same address stay in sync. No restart is needed. If JavaScript or browser storage is unavailable, Saturday follows the system theme.

## Recently viewed

Use **Recent** beside **Add job** on the Jobs page or beside **Add person** on the Network page. Each button opens only that page’s recently viewed records, with no Jobs/People switch. Desktop opens a popover; on a phone, it opens a bottom sheet. Lists show unique records, most recently viewed first. Viewing never changes a record's update date or activity history.

In **Settings → Preferences → Recently viewed**, enable or disable recording, choose **5, 10, or 20** items per list (default **10**), or clear both lists. These save as soon as you change them; there is no Save button. Disabling hides Recent and stops recording while keeping existing history until cleared. These preferences and lists are shared across devices accessing the workspace. Saturday retains up to 50 records per type and removes deleted records automatically. Recording requires JavaScript and a successfully opened detail page; assistant reads and preloaded links do not count.

Database backups include navigation preferences and recents.

## Data and assistant connection

**Settings → Storage** shows the data directory (with **Open folder**), the database file (with **Copy path**) and the number and size of your documents. Expand **Diagnostics** for build, storage versions, descriptor, backup/recovery, and log paths. Source setup normally uses the repository's `data/`; managed installs use a separate [per-user installation root](installation-guide.md#data-locations-and-installation-descriptor). Repeating setup preserves data. Missing initialized storage requires repair/recovery, not a reset.

**Settings → Assistant** shows connection status first, then **Copy configuration** for a supported local MCP client (use **Show configuration** to read it). Managed installations point clients at the `mcp-entry.mjs` launcher beside `installation.json` so configuration survives updates; refresh existing managed connectors once after updating from an earlier release. Reconnect the client (using **Reconnect Saturday** when manual reconnect is needed), call `get_saturday_info`, and compare installation, dataset, and build identities with Settings. Read a known job when available. Copying configuration alone does not verify access. See the [assistant guide](assistant-guide.md) for connection steps and the [MCP reference](mcp-reference.md) for tools.

Jobs and people show numbers such as **#123** in lists, headings, and relationship pickers. Their sequences are separate; say “job #123” or “person #123” when asking your assistant to change a record. Refresh the browser after assistant writes. The assistant can correct history and change stages using the same safeguards as the browser. Closing/reopening uses an ordinary closed/open stage; permanent history deletion requires explicit authorization and confirmation. Assistant scores are read-only in the UI.

## Backup and restore

In **Settings → Backups**, choose what to include, then **Back up now**. Saved backups are listed with Download, Restore and Delete; **Import a backup** and **Advanced file recovery** hold the less common options:

| Contents                     | Saves                                                                            | Download                    |
| ---------------------------- | -------------------------------------------------------------------------------- | --------------------------- |
| Database and files (default) | Core records, reusable documents, Profile selections, and job attachments        | One importable combined ZIP |
| Database only                | Jobs, people, relationships, tags and assignments, reminders, and both histories | SQLite backup               |
| Files only                   | File manifest, Profile selections, reusable documents, and attachments           | File ZIP                    |

Core backups exclude extension databases. Backups contain private information and are unencrypted. They are kept until you delete them; there is no automatic schedule or retention policy. Download copies to another drive to protect against disk failure.

### Saved backups

History shows contents, date, size, and Download, Restore, and confirmed Delete actions. A complete combined backup requires both artifacts; an incomplete entry is labeled **Partial** and retains the available artifact for independent recovery. Delete removes only selected backup artifacts, not live records, and rejects sources used by an active restore preview.

Use **Import a combined backup ZIP** to add a downloaded complete backup to history. Standalone database imports are under **Import a database backup** (up to 100 MiB); an uploaded database takes priority over the selected saved backup. File ZIP imports are under **Advanced file recovery**. Importing an archive is separate from confirming a restore.

### Restore a backup

Select a saved backup and choose **Preview restore** (or Restore from its history entry). Review current/incoming counts and warnings, then confirm. Database restore replaces all core records rather than merging them; file restore replaces the selected collection; a combined restore replaces both. Recovery snapshots are saved first. Database-only restore leaves files in place, and file-only restore leaves records in place. Refresh other tabs after completion.

Previews expire after ten minutes and become invalid on relevant changes. Each preview can be attempted once, including failed attempts. If a response is interrupted, inspect current data and recovery backups before preparing another restore. A corrupt active database requires offline recovery; the in-app workflow needs a healthy target.

Only supported storage formats can be restored. Unsupported database schemas, file manifests and backup formats are rejected without changing the source or live data; use a compatible app. Same-dataset database restores preserve allocation counters so older backups do not reuse newer record numbers.

### File backups and dataset mismatches

Under **Advanced file recovery**, preview **Add missing files** or **Replace entire file collection**. Add missing stops on conflicts; Replace installs the incoming collection. A complete file recovery archive is retained before changes. File ZIPs have no total-size cap, but staging/recovery needs enough disk space; the database artifact limit remains 100 MiB.

Job attachments belong to a database dataset, not just a job number. If database and files come from different datasets, normal job-attachment access is blocked. Files are kept; user documents and explicit recovery downloads/copies to Documents remain available. Restore matching database/file backups in either order to recover normal access. Add missing cannot merge different populated datasets.

Same-dataset folders without a current job remain recoverable, and their numbers are reserved against future job creation. Interrupted coordinated restores block access until [offline recovery](agent-guide.md#file-storage-and-recovery-commands) completes. Do not delete recovery markers or change dataset IDs.

Archives live in the configured backup directories, normally `data/backups/database/` and `data/backups/files/`. Diagnostics shows the actual paths. Import a supported backup stored elsewhere through Settings.

## Extensions

Enable the master switch in **Settings → Extensions** to show navigation. Install trusted packages using the [extension guide](extension-guide.md); extensions execute code with Saturday's access. Interview Practice is the included starter, with a question bank, saved answers, and drafts saved only through **Save answer**.

The Extensions directory provides open, enable/disable, independent backup/restore, and confirmed removal. Disable preserves data. Removal disables the extension and requires stopping Saturday/MCP and completing the displayed uninstall command. The master switch preserves individual choices. Back up each extension separately; core database/file backups exclude its database.

## LAN access

1. On the computer running Saturday, open the **Saturday** desktop shortcut and go to **Settings → LAN access**.
2. Choose **Allow LAN access**, read the warning, then confirm. Cancel leaves the preference unchanged. Password protection is optional and configured separately.
3. Choose **Restart now** or **Later**. Settings shows the saved startup preference, running mode, and **Restart required** while they differ. Later applies the preference at the next restart or launch of a stopped server. Opening an already-running instance does not restart it.
4. Once LAN access is running, connect your phone to the same trusted network and open a displayed **Phone address** in its browser. Sign in if password login is enabled. Jobs, documents, uploads/downloads, and both logout actions work from the phone.
5. Choose **Disable LAN access** on the server computer to save local-only mode, then restart now or later. Phone access continues until that restart completes. Disabling LAN does not disable password protection.

Use the address matching the server computer’s Wi-Fi/Ethernet interface. Multiple addresses may appear; VPN/virtual interfaces are labelled as candidates rather than confirmed Wi-Fi addresses. Addresses and the actual port can change: reload Settings to refresh, or reopen the desktop shortcut after a failed reconnect. Copy the address, or select its text manually if clipboard access is unavailable.

Keep the server computer awake. If the phone cannot connect, check that both devices use the intended network, that guest Wi-Fi/client isolation permits device-to-device traffic, and that the computer’s firewall permits Saturday. Saturday does not alter OS firewall/router settings or configure public internet access. LAN mode listens on all IPv4 interfaces, so any reachable device may connect. HTTP does not encrypt passwords, sessions, or career data. Without password protection, reachable devices can read/edit the workspace.

LAN/password preferences, server/start-at-login controls, opening host folders, local assistant configuration, **Retry start**, **Repair**, **Uninstall**, and branch moves require the server computer’s local browser opened by the desktop shortcut. They remain unavailable from the phone even when password protection is off, and remote Settings omits host file paths, logs, and local configuration while keeping ordinary workspace, workflow, and backup actions available. When both saved and running LAN access and password login are enabled, a signed-in LAN browser can check for, start, and follow ordinary updates in **Settings → Updates**; passwordless LAN and pending LAN restarts keep Updates local-only. Password-protected restarts sign all browsers out. Local stdio MCP remains independent; enabling LAN does not publish an MCP endpoint.

## Password login

Open Saturday with its **Saturday** desktop shortcut, then go to **Settings → Password**. Protection is optional and off by default. Choose **Set a password**, enter and confirm a password, then **Enable password login**. Any non-empty password is accepted, with no minimum length or required character mix. The current browser stays signed in; other browsers must enter the same password. No username or online account is needed. Password login applies to local and LAN browsers; it does not enable LAN access by itself.

**Sign out after inactivity (hours)** accepts 0.25–720 hours, including fractions such as 0.5 for 30 minutes. The default is 1 hour. Navigation, actions, scrolling, and typing keep the session active; passive reading without interaction eventually counts as inactivity. Background polling does not keep you signed in. Without JavaScript, only navigation and form requests count. Each browser session has its own timer; tabs sharing a session share its activity.

Select **No expiration** to disable inactivity logout. Saving either preference takes effect without restarting. Reducing a timeout can sign out other idle browsers; increasing it cannot revive expired sessions. Switching from No expiration to hours gives live sessions a fresh inactivity period. Closing the browser may end a session. Restarting Saturday, changing the password, or logging out ends it even with No expiration selected. Up to 100 sessions are retained; a successful new login at that limit signs out the oldest.

**Log out** and **Log out all devices** are together in Settings. Logout-all confirms before revoking every session, including the current browser. Other browsers must sign in on their next request. When signed in on the host computer, **Change password** and **Disable password login** both require the current password. Disabling also asks for confirmation and takes effect immediately without restarting. Changing the password signs out other sessions; disabling revokes all sessions. Forgotten-password recovery requires the server computer's command line. Saturday's MCP tools cannot manage authentication. Sign-in changes wait while installation/update work is queued or running.

If a session expires during editing, Saturday keeps enhanced-form inputs in the original tab and offers **Sign in in another tab**. After signing in, return and retry the action yourself; writes are never automatically replayed. Previously downloaded/copied data cannot be recalled by logout.

With password protection on, a server restart returns you to Sign in. Installation operations continue after the UI shuts down, but their separate live progress gateway is disabled. Reopen Saturday later, sign in, and inspect the result in Settings. Your trusted local stdio MCP connection remains independent of browser login.

If you forget the password, follow [Locked out of Saturday](installation-guide.md#locked-out-of-saturday). Open a terminal on the computer hosting Saturday and run its local disable command. An authorized AI agent can help only if it has command-line access to that computer; Saturday MCP access alone cannot recover or disable the password. Recovery stops the UI, turns network access off, and preserves records, documents, and backups. Reopen the desktop shortcut afterward and optionally enable a new password. The guide also covers missing/corrupt access settings.

## Installation and server settings

Use the desktop shortcut to reopen Saturday. Settings provides server controls, optional startup at login, and manual update/repair/uninstall on the host computer. **Settings → Updates** shows one status region with your installed version and commit, any available or blocked update reason (including busy, older, unverified, or unmanaged runtimes, or candidates missing launcher compatibility), drain and step-by-step progress during an update, **Check status again** if the connection drops while polling, **Retry start** on the host if an installed update did not finish restarting, or **Repair now** on the host if an operation was interrupted partway. Ordinary updates can run while a compatible assistant stays open: managed launcher connections stay open and resume automatically on the new build—even before the web UI finishes restarting or while **Retry start** is needed for a failed web restart—while direct connections disconnect cleanly and may need **Reconnect Saturday** afterward. Settings shows one update result and cannot infer whether a specific external assistant client refreshed its tools. Refreshing or reopening Settings reads the saved result without repeating an update.

On a signed-in LAN browser (when both saved and running LAN mode and password login are enabled), **Settings → Updates** shows a scoped update status and lets you check for and start ordinary updates over the same network address. During restart downtime the page keeps the last confirmed step and polls with bounded backoff; when sign-in is required again it opens the ordinary sign-in page and returns to Settings afterward. Signing in while an update fence is active shows **Updating** and keeps your return path until the update finishes. If Saturday stays unreachable, Settings shows **Status unavailable** and points you to an already configured host-admin connection on the server computer for status, **Retry start**, or **Repair**; once normal service returns, Settings can read the saved result again. See the installation guide for:

- [Installation and requirements](installation-guide.md#requirements)
- [Open, stop, and restart](installation-guide.md#open-stop-and-restart)
- [Start at login](installation-guide.md#start-at-login)
- [Updates](installation-guide.md#updates) (including [moving between branches](installation-guide.md#moving-between-branches)), [repair](installation-guide.md#repair), and [uninstall](installation-guide.md#uninstall)

Uninstall keeps data by default. Back up and review the exact directories before choosing the separate data-deletion option.
