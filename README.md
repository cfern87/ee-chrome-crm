# Facebook Messenger CRM 📱

A powerful CRM system for managing Facebook Messenger conversations with advanced tagging, analytics, and a management dashboard.

## Features

### 🏷️ Tagging System
- **Multiple Tags Per Conversation**: Assign unlimited tags to each conversation
- **Custom Colors**: Choose from preset colors or set custom colors for each tag
- **Tag Management**: Create, edit, and delete tags with ease
- **Usage Analytics**: See how many conversations each tag is used in

### 🔍 Advanced Search
- **Boolean query builder**: Combine conditions with AND / OR, nest groups, and negate any group — e.g. *Hot lead AND NOT (contacted in the last 30 days OR archived)*
- **Search every field**: Name, last message, email, Facebook profile URL / username, Messenger chat URL, tags, tag groups, tag count, source, archive state, and your own custom fields
- **Tag dates**: Filter on when a tag was applied — *last tagged over 60 days ago*, *tagged "Hot lead" in the last week*
- **Rich operators**: contains / is / starts with / regex for text, ranges for numbers, relative and absolute windows for dates, has-any / has-all / has-none / is-exactly for tags
- **Saved search presets**: Name and save any query (with its sort order and archive scope), pin the ones you use daily to a one-click bar, and update them in place as your process changes. Organise them in the Saved searches library ("Manage saved searches…" in the picker): drag to reorder, group them into sections, see how many each matches and what uses it

### 💬 Bulk Messaging (Automated)
- **Template messages**: Compose once with `{{name}}` / `{{firstName}}` personalization
- **Pick recipients**: Select any set of saved contacts (or push a selection straight from the Conversations tab)
- **Human-like pacing**: A random 2–4 minute gap between every message, and a 30–45 minute pause after roughly every 20 messages (all configurable)
- **Send validation**: Each message is only marked *Sent* after the extension confirms the text actually appears as a new outgoing bubble in the thread — otherwise it's marked *Error*
- **Diagnostic logs**: Failed sends capture a timestamped log (URL, thread match, composer detection, delivery checks) so you can see exactly what went wrong
- **Bulk message history**: Review every campaign — the template used, who it went to, per-recipient status, and when each batch was sent

### 📊 Management Dashboard
- **Real-time Analytics**: View statistics on conversations, tags, and activity
- **Conversation Management**: Browse, search, and organize all your conversations
- **Tag Editor**: Manage all your tags from a centralized interface
- **Activity Charts**: Track conversation activity over the last 7 days
- **Import/Export**: Backup and restore your data

### 🔌 Chrome Extension
- **Direct Messenger Integration**: Manage tags directly from Facebook Messenger
- **Conversation Detection**: Automatically detects conversations as you browse
- **Quick Tag Addition**: Add tags to conversations without leaving Messenger
- **Real-time Sync**: All changes sync instantly across devices

### 💾 Data Management
- **Local Storage**: All data is stored locally in your browser
- **Export/Import**: Download your data as JSON for backup
- **Multi-device Sync**: Use IndexedDB for persistent storage

## Project Structure

```
facebook-crm/
├── packages/
│   ├── extension/          # Chrome Extension
│   │   ├── public/         # Static assets and manifest
│   │   ├── src/
│   │   │   ├── background.ts    # Service Worker
│   │   │   ├── content.ts       # Content script for Messenger
│   │   │   └── popup.js         # Extension popup UI
│   │   ├── vite.config.ts
│   │   └── package.json
│   │
│   ├── dashboard/          # React Management Dashboard
│   │   ├── src/
│   │   │   ├── App.tsx
│   │   │   ├── components/
│   │   │   │   ├── Dashboard.tsx        # Analytics dashboard
│   │   │   │   ├── ConversationList.tsx # Conversation browser
│   │   │   │   └── TagManager.tsx       # Tag management
│   │   │   ├── main.tsx
│   │   │   └── index.css
│   │   ├── index.html
│   │   ├── vite.config.ts
│   │   └── package.json
│   │
│   └── shared/             # Shared types and utilities
│       ├── types.ts
│       └── storage.ts
│
├── README.md
├── package.json
└── .gitignore
```

## Installation

### Prerequisites
- Node.js 16+ and npm
- Google Chrome or Chromium-based browser

### Setup

1. **Clone or initialize the repository**
```bash
git clone <repository-url>
cd facebook-crm
```

2. **Install dependencies**
```bash
npm install
```

This will install dependencies for both the extension and dashboard thanks to the workspace setup.

## Development

### Build the Extension

```bash
cd packages/extension
npm run build
```

The compiled extension will be in `packages/extension/dist/`.

### Load Extension in Chrome

1. Open `chrome://extensions/`
2. Enable "Developer mode" (top right)
3. Click "Load unpacked"
4. Select `packages/extension/dist/` folder
5. The extension is now active!

### Updating on another machine

**`git pull` alone does not update the extension.** Chrome loads
`packages/extension/dist/`, which is gitignored — pulling refreshes the source
but the browser keeps running the previously built bundle, so new features look
like they never arrived. After every pull:

```bash
npm install && npm run build
```

then hit **Reload** on the extension at `chrome://extensions/`.

Three safeguards make this hard to get wrong:

- **Every `npm run build` on `main` bumps the version** (`scripts/bump-version.js`, run
  from `packages/extension/build.mjs`) — once per build, never on commit.
  `BUMP=minor` or `BUMP=major` for a bigger step; `npm run watch` rebuilds
  don't bump. A build on any other branch keeps the current version: after
  merging into `main`, build there and commit the bump. `npm run deploy`
  never bumps; it ships the committed version and refuses one already
  released from another commit (`scripts/version-policy.mjs`).
- **`.githooks/post-merge`** rebuilds the extension automatically whenever a pull
  touches `packages/extension` or `packages/shared` (without bumping — it only
  catches `dist/` up with the pulled source). It only runs once `npm install`
  has pointed git at the hooks directory (the root `prepare` script does
  `git config core.hooksPath .githooks`). Commits run no hooks.
- **Settings → About this build** shows the version, the commit the loaded
  bundle was built from, and when it was built. A red banner appears if the
  loaded manifest and the bundle disagree, which is what a skipped or failed
  rebuild looks like. If the commit shown doesn't match `git log -1 --format=%h`,
  the loaded build predates your latest commits — run `npm run build`.

The version lives in `packages/extension/public/manifest.json` and is bumped by
`scripts/bump-version.js` on every build on `main`. That script also mirrors the
number into the three `package.json` files and into `dist/manifest.json`, so
every place that records a version moves together.

### Run the Dashboard

```bash
cd packages/dashboard
npm run dev
```

The dashboard will be available at `http://localhost:5173`

### Development Mode (Watch Mode)

For extension:
```bash
cd packages/extension
npm run watch  # Rebuilds dist/ on every save; still reload in Chrome
```

`npm run watch` runs the same multi-pass build as `npm run build`, restamping the
version and commit each time, so Settings → About tracks your working tree.
(`npm run dev` starts a plain Vite server instead — it doesn't produce a loadable
`dist/`, and the About panel reports `0.0.0 / unknown` under it.)

For dashboard:
```bash
cd packages/dashboard
npm run dev
```

## Usage

### Chrome Extension

1. **Open Facebook Messenger** at `https://www.facebook.com/messages/`
2. **Open any conversation** (the URL becomes `.../messages/t/<id>/`)
3. **Click the floating "🏷️ CRM" button** in the bottom-right corner
4. **In the panel you can**:
   - See the tags already on the open conversation
   - Add any existing tag with one click
   - Create a new tag (name + color) and apply it instantly
   - Remove tags with the ✕ on each chip
5. **View everything** across all conversations in the extension popup and the dashboard

> The panel keys off the thread id in the URL rather than Facebook's
> (frequently-changing, obfuscated) CSS class names, so it keeps working as
> Facebook updates its markup. When you switch conversations, the open panel
> updates automatically.

### Bulk Messaging

1. **Open the dashboard** and go to the **Messaging** tab (or select contacts in
   the **Conversations** tab and click **💬 Message**).
2. **Type your template** in the composer. Use `{{name}}` or `{{firstName}}` and
   each recipient gets a personalized copy (a live preview is shown).
3. **Pick recipients** on the right. Contacts without a saved chat URL are
   disabled — open that chat once in Messenger to capture its URL first.
4. *(Optional)* Expand **Sending pace** to tune the delay between messages, how
   often it pauses, and how long the pause lasts. Defaults: 2–4 min apart, pause
   ~20 messages for 30–45 min.
5. **Test first (recommended):** tick **Dry run — type but don't send** and run
   it on a single contact. The extension navigates to that chat, types your
   message into the composer, and stops *before* sending so you can eyeball it
   with zero risk. Untick it to send for real.
6. **Start campaign.** The extension drives a browser tab to each contact, types
   the message, sends it, and **verifies delivery** before marking it sent.
7. **Watch progress** on the Messaging tab (live counts + countdown) and review
   everything later in the **History** tab — template, recipients, per-recipient
   status/timestamps, batch timings, and full diagnostic logs for any errors.

> **How it works:** the background service worker owns the queue and pacing via
> `chrome.alarms` (so it survives the worker being suspended between sends). For
> each recipient it focuses a reusable "sender" tab — foreground, because
> Facebook throttles timers in background tabs, which would break delivery
> validation. Delivery is confirmed by checking that the composer clears **and**
> a new bubble containing the exact message text appears in the thread. Campaign
> history is stored per-machine in `chrome.storage.local` (logs are too verbose
> for the synced store).
>
> ⚠️ Keep the sender tab/window open while a campaign runs. Automating Messenger
> may be against Facebook's Terms of Service — use responsibly and at your own
> risk; aggressive pacing can get an account flagged.

### Management Dashboard

1. **Start the dashboard**:
```bash
cd packages/dashboard
npm run dev
```

2. **Navigate to** `http://localhost:5173`

3. **Tabs available**:
   - **Dashboard**: View analytics and activity charts
   - **Conversations**: Browse and manage all conversations
   - **Tags**: Create and manage tags
   - **Settings**: Configure preferences and export/import data

## Features Breakdown

### Dashboard Analytics
- Total conversations count
- Active vs archived conversations
- Total tags in use
- Average tags per conversation
- Most used tags with usage charts
- 7-day activity visualization
- Recent conversations feed

### Conversation Management
- Search conversations by name or content
- Advanced boolean search across every tracked field, with saved presets
- View full conversation details
- Add/remove tags from conversations
- Archive conversations
- Delete conversations permanently
- View last message and timestamp

### Tag Management
- Create tags with custom names and colors
- 10 preset colors for quick selection
- Edit existing tags
- Delete tags (removes from all conversations)
- View usage count per tag
- Visual tag statistics

### Settings
- Toggle auto-tagging
- Toggle notifications
- Export data to JSON file
- Import data from JSON file
- Theme selection (light/dark)

## Data Storage

All data is stored in:
- **Chrome Extension**: `chrome.storage.local`
- **Dashboard**: `localStorage`

Both use the same data structure, allowing seamless sync between the extension and dashboard.

### Data Structure

```typescript
interface CRMStore {
  conversations: Record<string, Conversation>;
  tags: Record<string, Tag>;
  notes: Record<string, ConversationNote>;
  settings: CRMSettings;
}

interface Conversation {
  id: string;
  participantName: string;
  participantId: string;
  lastMessage: string;
  lastMessageTime: number;
  tags: string[];
  archived: boolean;
  createdAt: number;
  updatedAt: number;
}

interface Tag {
  id: string;
  name: string;
  color: string;
  createdAt: number;
}
```

## Backup & Restore

### Export Data
1. Go to **Settings** tab in dashboard
2. Click **📥 Export Data**
3. A JSON file will be downloaded with all your data

### Import Data
1. Go to **Settings** tab in dashboard
2. Click **📤 Import Data**
3. Select a previously exported JSON file
4. Your data will be restored immediately

## Tech Stack

### Extension
- **TypeScript**: Type-safe development
- **React**: UI components for popup
- **Vite**: Fast build tool
- **Chrome APIs**: For storage and messaging

### Dashboard
- **React 18**: Modern UI framework
- **TypeScript**: Type safety
- **Tailwind CSS**: Utility-first styling
- **Lucide React**: Beautiful icons
- **Vite**: Fast dev server and builds

### Shared
- **UUID**: Unique ID generation
- **TypeScript**: Shared type definitions

## Building for Production

### Extension
```bash
cd packages/extension
npm run build
```

### Dashboard
```bash
cd packages/dashboard
npm run build
```

The built files will be in respective `dist/` directories.

## Limitations & Future Enhancements

### Current Limitations
- Data is stored locally (no cloud sync)
- Requires manual conversation detection
- No automated backup
- Limited to your browser's storage limits (~5-10MB)

### Future Enhancements
- Backend server for cloud sync
- Real-time Facebook Graph API integration
- Automated message tracking
- Analytics reports and exports
- Team collaboration features
- Conversation templates
- Auto-tagging rules
- Integration with other platforms (Instagram, WhatsApp)

## Troubleshooting

### Extension not showing tags
1. Refresh the Messenger page
2. Check that the extension is enabled in Chrome
3. Open DevTools (F12) and check console for errors

### Dashboard shows no data
1. Ensure localStorage is enabled
2. Check if you're using the same browser profile
3. Try exporting extension data and importing to dashboard

### Extension popup shows blank
1. Reload the extension from `chrome://extensions/`
2. Hard refresh the popup window
3. Check browser console for errors

## License

MIT License - feel free to use, modify, and distribute

## Support

For issues, feature requests, or questions:
1. Check this README for common solutions
2. Open an issue in the repository
3. Review the code structure for insights

---

Built with ❤️ for managing Facebook Messenger conversations
