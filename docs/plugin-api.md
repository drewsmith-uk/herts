# Herts plugin API v1

Develop against the software development kit (SDK) in a Herts source checkout. `@herts/plugin-api/client`, `@herts/plugin-api/server` and `@herts/plugin-api/types` are public import aliases provided by its TypeScript configuration and package builder. They are not currently a published npm package. Prepared output runs without a host rebuild or an npm installation on the receiving server.

Tasks and Reading under `plugins/` are full examples. `examples/notes/` is deliberately independent: it stores notes in its own namespace and embeds core conversations, including other enabled plugins’ actions and link buttons. It is built for tests but is not installed by default.

Use Herts' [shared theme variables](../themes/README.md#plugin-styling) for colours, typography, borders and shadows. Core components and shared classes already follow the selected theme. Use the same variables in plugin UI to support all built-in themes.

## Start a package

```sh
npm ci
npm run plugin:new -- my-notes
# Edit plugins/my-notes/plugin.json and src/*.tsx / src/*.ts
npx tsc --noEmit
npm run build:plugin -- plugins/my-notes
```

Start a development Herts instance with a separate data directory, then rescan and enable the package in Settings. Each edit requires rebuilding that package, rescanning and applying its update. Restarting the host is unnecessary. Build output shares the host React runtime and SDK; do not ship a second React or import Herts internals.

To build an external plugin project, copy it into a development checkout’s plugin directory. Alternatively, pass its folder to `build:plugin` with equivalent TypeScript aliases. Add any build dependencies to that development environment. Ship only `plugin.json`, declared built entry files and required assets. The builder bundles dependencies; libraries with native binaries or filesystem resources need an explicit packaging strategy. It does not copy those resources automatically.

Use a stable unique ID; never reuse another package’s ID to claim its data. The scaffold refuses to overwrite a directory. Source boundary checks run for every package build and reject relative imports into the host or other plugins. This is a development check, not a runtime sandbox.

## Manifest

```json
{
  "id": "my-notes",
  "name": "My Notes",
  "description": "Notes with Hermes conversations",
  "version": "1.0.0",
  "apiVersion": 1,
  "schemaVersion": 1,
  "client": "client.js",
  "server": "server.mjs"
}
```

At least one entry is required. Versions are displayed in Settings; the package content hash identifies a release. Increase `schemaVersion` only when storage needs a migration. Downgrading below the stored schema is refused. The host stores a copy of prepared code in its private data directory. Changes to a source folder cannot silently replace an active version.

Every plugin owns `/plugins/ID/...`. Optional `routes` declares additional top-level prefixes, such as `"/notes"`; those cannot overlap core or another plugin. Use namespace routes for new packages. Optional `shortcuts` contains `{name, description, url}` entries with app-relative `/#/plugins/ID/...` URLs. Only enabled plugin shortcuts appear in the manifest; Android may take time to refresh its launcher metadata.

Entry paths must be relative files inside the package. Browser assets can live in `assets/`; use `new URL('./assets/example.svg', import.meta.url)` in your bundled entry. Prepared JavaScript is served from an immutable same-origin URL and cached for offline use. Do not put secrets in any browser bundle or asset.

## Server entry

Export a default activation function accepting `ServerServices` and returning `ServerPlugin`. See [the interfaces](../sdk/server.ts) for exact signatures.

```ts
import type {ServerServices, ServerPlugin} from '@herts/plugin-api/server';

export default function activate(api: ServerServices): ServerPlugin {
  return {
    migrate(_from, tx) {
      if (!tx.get('settings')) tx.put('settings', {theme: 'plain'});
    },
    commands: {
      save: {
        apply(input, tx) {
          if (typeof input.title !== 'string' || !input.title.trim()) {
            throw Object.assign(new Error('A title is required.'), {statusCode: 400});
          }
          tx.put(`note:${input.id}`, {title: input.title.trim()});
          return {saved: true};
        }
      }
    }
  };
}
```

`get`, `entries`, `transaction`, and `files` are scoped to this plugin and its current reset generation. The host synchronises JSON records to clients. Keys that start with `private:` stay on the server. An explicit query can return them when necessary. They are not a secrets vault against other trusted plugin code.

Commands have optional asynchronous `prepare(input, api)` and synchronous `apply(input, tx, prepared)`. Validate input before using it. Prepare remote reads outside the transaction. The host commits data and the operation receipt in one transaction. A retry with the same operation ID and payload returns the previous result. Reusing an ID for a different payload is rejected. Apply must never return a Promise. Migrations also run synchronously in a transaction; a failed migration rolls back its writes and pauses the package. A successfully migrated schema is not automatically downgraded if later startup fails.

Use `api.interval` and `api.onChange` for managed jobs; stop custom resources in `dispose`. Observe `api.signal` during network work. Disabling or resetting aborts the activation and blocks its late storage writes. Transactions from an older reset generation are rejected even after re-enabling. Cleanup and asynchronous activation are time-bounded; trusted synchronous code can still block the process.

`tx.notify` writes a deduplicated notification alongside your data change: `{id, title, body, route, contextId?}`. Use a stable notice ID for each event. Disabled plugin notifications are paused. Notifications and private files are removed by reset. `api.resumed` distinguishes a deliberate re-enable from an ordinary startup; Tasks uses it to combine overdue reminders.

Core context APIs allow read-only conversation resolution, creation of local context records, and canonical linking. `tx.reference(itemId, contextId)` preserves a route/reference back to a core conversation even if the plugin is later unavailable. Resolving, linking or viewing a conversation does not submit work. Deliberate messaging uses the shared client conversation panel. The optional typed `api.hermes` service provides profile and routine operations for plugins. It never exposes backend credentials or arbitrary RPC access.

`conversation(context)` can provide a destination/title for core notifications. `conversationList(conversation)` can contribute namespaced filter tags and data. Use `await web.readArticle(url, signal)` for public-page fetching and readable-text extraction. Parsing and sanitisation run in workers with memory/concurrency limits, a five-second processing deadline and retry backoff. The legacy `await web.fetchHtml` / synchronous `web.extractArticle` pair remains supported for installed plugins: the awaited fetch prepares the result in a worker, and extraction accepts only that unmodified HTML/URL pair. Arbitrary synchronous HTML parsing is no longer supported.

## Browser entry

Export a default factory returning `ClientPlugin`. Its exact contribution interfaces are in [pluginContract.ts](../src/pluginContract.ts); public services are exported by [sdk/client.ts](../sdk/client.ts).

The client API also exports the shared UI components in [src/ui.tsx](../src/ui.tsx): `PageHeader`, `Button`, `ButtonLink`, `IconButton`, `SectionNav`, `SectionLink`, `ItemList`, `ItemRow`, `ItemMeta`, `SettingsSection`, `SettingRow`, `FormField`, `EmptyState`, `StatusMessage` and `DialogFrame`. Use them for new plugin screens so typography, spacing, responsive behaviour and theme treatment remain consistent. `Button` defaults to `type="button"`; use `type="submit"` for form submission. `IconButton` requires an accessible label.

`ItemRow` provides leading/content/trailing slots; its default is a card, while `variant="preview"` supports conversation-style lists. An `href` renders a link row; put no interactive children inside a link row. Rows without an `href` render a div and accept a DOM ref and event handlers for plugin-owned drag/drop. Keep mutations, gestures and sorting in the plugin. `SettingsSection` automatically becomes a flat subsection when nested inside another section, including the host's plugin settings container. `FormField` provides an associated label. It uses `htmlFor` when supplied. Otherwise, the label wraps its input. Associate help and error text with the input's `aria-describedby` when present. `DialogFrame` handles native modal focus and Escape. Pass `busy` to prevent dismissal during a save. Enable `dismissOnBackdrop` only when appropriate. It does not submit or save anything.

Older cached app versions may not expose these UI helpers. Check for `PageHeader` in the plugin factory before you return components that use these helpers. If it is absent, explain how to update Herts through Settings → App updates. This keeps recovery available when another device activates an updated plugin before that browser has updated its app shell.

| Contribution | Use |
| --- | --- |
| `tab`, `routes` | Navigation and plugin screens. Match only your manifest routes. |
| `Provider`, `Sidebar` | Shared context and sidebar for your plugin’s active screen. |
| `Settings`, `Conflicts` | Plugin preferences and queued-operation conflict review. |
| `ConversationActions` | Actions shown with the core conversation panel in any view. |
| `ConversationBadge` | Optional status beside each conversation row, derived from your plugin’s current records, including offline changes. |
| `MessageLink` | A button beside a message link; the core already renders the link. |
| `filter` | Optional conversation-list filter, paired with a namespaced server tag. |
| `swipe` | Conversation row action. Multiple contributions open a chooser. `canRunOffline` allows local actions such as opening an existing item. Return a notice with an optional destination link, or navigate directly for an open action. |
| `shares` | Accept shared content and open a review screen. Selection must not send. |
| `reduce`, `reconcile` | Optimistic local records and post-acknowledgement alias handling. |
| `start` | Optional client activation, returning cleanup. |

Conversations excludes linked and manually hidden items by default. The single **Show all** control includes both, bypassing enabled plugins’ conversation filters. To identify linked conversations, use `filter.id: 'linked'`. Return `false` from `filter.visible` when your records link to a conversation. Return `filters: ['linked']` from the server's `conversationList` hook for the same conversation. The host combines these filters across enabled plugins and rechecks current records offline. Use `ConversationBadge` to identify the association when the conversation is shown. Filter labels and hidden messages remain available for older hosts; the current host uses the shared control and empty-state message.

Use `usePluginRecords(ID)` to read synchronized records and `mutatePlugin(ID, command, input, contextId?)` to queue changes durably. Include a UUID operation `id`. Pass the associated context ID when a conversation must wait for that queued change before sending. `reduce` must be deterministic, pure and repeatable; conflicting operations remain available for explicit review. `resolvePluginOperation` discards or retries an edit with a new operation identity.

`pluginLocal(ID)` provides namespaced `kv`, `drafts` and `articles` stores for this device. Capture the returned handle before asynchronous work; its reset generation stays fixed. The host clears old local data and rejects stale writes after reset. Save conversation composer drafts through `conversationDrafts`, which is core-owned and survives plugin reset. Use `useEntryDraft` for shared message capture; its unsaved entries are scoped to the plugin generation. Other capture forms can use plugin-local drafts.

Plugin capture drafts must be JSON-serializable. The host keeps a synchronous browser-storage recovery copy until the IndexedDB write completes. Reloading during a pending write preserves the draft. Draft deletion uses the same protection. Recovery never submits a message or creates a task; reset discards recovery copies from earlier plugin generations.

`pluginLocal(ID).hasRecording(owner)` checks whether a plugin's `Voice` capture owner has a saved recording on this device. Use it before removing a capture location, so dictation remains reachable. Older hosts may not expose this helper; feature-detect it and ask for a Herts update before allowing removal.

Use `<ConversationPanel context={context}/>` for the shared conversation interface. Use the canonical context returned by the server; an unsent local item can supply `{id, title, link: null, aliases: []}`. Do not build a separate send loop or automatically resume on mount. The panel preserves unconfirmed submissions and reuses the same Hermes context across every view. It also includes shared session settings (model/provider, effort, fast mode and server folder); edits remain staged until the next Send. New conversations inherit core Herts defaults automatically. Plugins do not need their own settings API or Hermes access.

For detail pages, put `ConversationHeader` above the shared panel.
Supply `title`, `backHref`, and `backLabel` for navigation.
Its children contain editable titles and additional controls inside **More**.
The `actions` property supplies controls that must remain visible, such as **Routines**.
The fixed header shows a compact title. Scrolling content contains the full title.
Plugin conversation actions and history refresh are available through **More**.
Set `showActions={false}` on the accompanying `ConversationPanel` to prevent duplicate actions.
The panel keeps Stop, approvals, and recovery controls beside the composer.
Use `DialogFrame` for plugin action forms.

The panel defaults to showing its Conversation section heading and the first-send explanation for an unlinked item. Use `showHeading={false}` when the entire page is already a conversation. Use `showEmptyNotice={false}` only when the parent supplies the same first-send explanation. These options affect presentation; the composer, history and execution/recovery controls remain available.

`useDraftPersistence`, `useUpdateWork` and `useUpdatePreparation` help save forms before app/plugin changes. Register blockers for active recordings or unfinished forms, and clean up timers/subscriptions. Core voice support uses `Voice`; plugin capture recordings are tagged with the current plugin generation, while conversation recordings remain core-owned.

## Test and release

Write plugin documentation in ASD-STE100 Simplified Technical English. Follow the [project writing guide](documentation-style.md). Run `npm run check:docs` before release.

Run `npm run check`, installer tests and browser tests. Add tests that cover your actual behavior, operation retries, offline edits, disable/re-enable and reset during asynchronous work. Never point these at a production Hermes backend. The included framework tests use temporary directories and synthetic data.

A plugin release must work with the declared API version, retain its stable ID and migrate existing records. Test it with Tasks and Reading both disabled and enabled: core functionality must not depend on them, and shared conversation hooks should appear without cross-plugin imports. Back up before migrating valuable data. Package errors are visible in Settings; do not silently clear data to recover from them.

## Shared message entry

Use `MessageComposer` for text, attachments and dictation. Transcription appends to the editable draft and never sends automatically. Its `Send` action submits the reviewed message through the core receipt workflow. Optional `saveLabel` and `onSaved` properties provide a separate save-only action. `prepare(draft)` can create the plugin item before either action; make it idempotent using `draft.id`. Save actions remain available offline; Send remains explicit and disabled while offline or unconfirmed.

`useEntryDraft({ key, pluginId, route, ... })` supplies a stable draft/context ID, metadata fields, scoped attachment owner, persistence and completion callbacks for capture adapters. Optional `initialText`/`initialFields` prefill shared content; `legacy` can adopt old plugin drafts and recordings before clearing their old location. A context is retained only after meaningful content, metadata or a recording exists. Pass an explicit `id` to resume a saved capture. Call `complete()` after successfully saving or sending to release the capture slot. Existing core drafts remain available to the saved item's conversation. `entryDraftStatus(pluginId, key)` reports whether that capture slot still contains a draft or recording; check it before deleting its destination.

`ConversationPanel` accepts an optional `refreshVersion` when a plugin observes new backend messages; changing it refreshes history without restarting the composer. It owns a scrollable history viewport. Outside built-in detail screens, wrap it in a flex column that can shrink (`min-height: 0`). `ConversationHeader` keeps the title and back link visible. Open **More** for metadata and contributed actions. Do not add independent window scrolling in conversation contributions.

Lists reached through multiple route aliases can declare a stable `data-list-position` value on a containing element. The shell uses it to restore the same reading position when returning from details.

## Online remote actions

Use `ServerPlugin.actions` for deliberate operations that change Hermes state. The handler receives `(input, effects)`; validate input and call typed `api.hermes` methods with `effects`. `effects.check()` checks activation/reset validity, and `effects.effect(name, asyncWork)` records a remote step before dispatch and saves its confirmed result. Do not put remote mutations in `commands.prepare` or `queries`: the offline command queue can retry preparation.

The client calls `performPluginAction(pluginId, command, input, operationId)` with a stable UUID and reads `pluginActionStatus(pluginId, operationId)` after an unconfirmed response. Omitting the operation ID from the status call lists recent actions. These helpers are optional additions to API v1: feature-detect them before showing controls. Actions return promptly with `pending`, then become `finished`, `failed` or `unknown`. They are not offline-queued. A duplicate ID with the same request returns its existing status; different content is rejected. Unknown operations are never automatically retried. Receipts are core-owned and survive reset; disabling/resetting blocks subsequent steps without undoing already accepted remote work.

Conversation links and contexts may carry `profile` and `botChat`. Treat conversation IDs and aliases as opaque: non-default profile IDs are namespaced by the host. Preserve these fields when linking a conversation, and use the returned canonical context with `ConversationPanel`. Existing plugins continue using the same IDs for the configured default profile. `api.hermes` supports bot roster/detail/avatar/model reads, profile creation/configuration, permanent-chat opening, and profile-scoped routine management/results. See `sdk/server.ts` and `shared/bots.ts` for types.

## UI acceptance

Plugins use the same UI standard as core screens. `SearchField`, `DialogHeading`, `MessageMarkdown`, `useListState` and the existing shared components are available from the client SDK. Check a new export before using it when supporting older browser hosts.

Follow the UI completion criteria in [AGENTS.md](../AGENTS.md). Add each new screen to the shared theme and viewport suite. Test delayed requests and offline drafts. Inspect screenshots with long content before you consider the screen complete. Select focused checks or the full suite with the [test selection policy](testing.md#test-selection-policy). Release checks stage the browser build instead of replacing the live `dist` directory.

### Shared form and transcript controls

Use `FormDialog` for editors with a scrolling body and persistent, separately laid-out footer. Its error region receives focus after a failed submission. `ModelPicker` is shared with conversation settings. `SwipeRow` supplies the same gesture cancellation and keyboard action as Conversations. `MessageAuthor`, `MessageMarkdown` and `useMessageSpeech` provide consistent transcript presentation, link contributions and playback cancellation.

`pluginLocal(id).watchDrafts(next, error)` observes saved drafts after journal recovery; it returns an unsubscribe function. Do not recover pending draft writes inside a Dexie live-query observation. Keep the remote operation receipt until local cleanup has completed. A successful remote mutation must never be reissued because draft deletion or refresh failed.

`pluginActionStatus(id, undefined, { profile, offset })` supports scoped history pagination. Unreviewed pending/unknown actions remain present on every page. `reviewPluginAction(id, operationId)` marks an unknown outcome reviewed; it does not change its outcome or execute it again.

## Device notifications

`pluginNotifications(id)` returns a device notification service scoped to the plugin's current generation and package.
Feature-detect this SDK export before use.
Call `ready()` to check worker support.
An older worker requires a Browser App update.

`list()` reads saved records on this device.
`watch(next, error)` observes those records and returns a cleanup function.
Call `requestPermission()` only from a user action.
A denied permission does not delete saved records.

`set(input, expectedRevision)` saves and displays a notification.
The input contains `key`, `title`, optional `body`, `route`, `restoreOnDismiss`, and plugin-owned `metadata`.
Use an app route such as `/plugins/example/item`.
Use `null` as the expected revision for a new record.
For an update, pass the saved record's `revision`.
A conflicting revision rejects the update.
Records also contain `createdAt` and an optional `displayError`.

`remove(key)` removes the record before closing the notification.
`retry(key)` attempts notification display again.
After an unconfirmed operation, read the saved records before another mutation.
Do not repeat remote work to recover a notification.

Records use the existing `pluginLocal` namespace and reset generation.
They do not synchronise with the server.
Disabling a plugin closes its notifications and stops restoration.
Re-enabling restores retained notifications with `restoreOnDismiss` enabled.
Reset removes records from earlier generations.
The worker checks saved plugin state before notification restoration.
Other devices apply lifecycle changes when they receive the updated catalogue.

`subscribeCore(listener)` observes app state and returns a cleanup function.
`getConversationTitle(contextId, route)` reads the saved title for a destination.
A plugin can supply the optional `conversationTitle(contextId, route)` contribution for its own screens.
Return `undefined` when the destination is unknown.
This contribution must not submit work or change records.
Use `ConversationHeader.savedTitle` when the displayed title includes an unsaved edit.

## Capture and preview options

Check `composerCapabilities?.taskCapture` before using the new task capture options on an older host.
Set `primaryAction="save"`, `saveLabel`, and `onSaved` to make saving the primary action.
This setting also makes Ctrl/Cmd+Enter save the draft.
Enter inserts a newline. The default primary action remains Send.
Check `composerCapabilities?.captureLayout` before using `capture`.
Set `capture` to apply the task capture layout, independently of `primaryAction`.
Use `inputLabel`, `sendLabel`, and `destination` for capture labels.
Set `agentOptions` to put conversation settings inside **Agent options**.
These options do not change receipt handling or automatically submit messages.

Use `messagePreview(text, attachmentCount)` for plain-text list previews.
It removes Markdown presentation and summarizes recognized attachment references without changing the stored text.
Use `compactDate(timestamp)` for list dates. Supply an accessible exact timestamp separately.
Use `readingTitle(title, url)` to show the host name and path when no article title exists.

Use `ActionMenu` for additional page controls. Its native dialog supports Escape and restores focus.
Use `ListPlaceholder` during the first list load. Keep cached rows visible during refresh.

Use `ActionRow` and `ActionRowLink` for labelled page actions.
Supply an `icon` and the visible action label as children.
`ActionRow.value` shows a current value, such as a task destination.
Put visibility controls in `ConversationHeader.visibilityActions` to add one divider without extra spacing.
Use `RenameAction` for an explicit title editor.
A `DialogFrame` editor closes Page actions before it opens.
Closing the editor returns focus to **More**.
The `RenameAction.save(title, baseTitle)` callback must reject failures and resolve only after the required save acknowledgement.
The editor retains failed changes and prevents dismissal during saving.
Pass `ConversationPanel.fullTitle` to show the full title inside the scrolling content.
Use `SettingsGroup` for expandable preference groups.

## Conversation lists and saved articles

The optional server hook `prepareConversationList(contexts)` receives the conversation contexts once per list request.
Return a function that accepts one conversation and returns the same result as `conversationList`.
Keep `conversationList` for earlier hosts.

Use `api.keys(prefix)` to read record keys without their values.
Use `api.onChange(callback, true)` to receive changes to the current plugin only.
Earlier hosts can send all changes.

Use `pluginLocal(id).articles.summaries()` to read the item ID, version, status and availability of each saved article.
Use `removeVersion(itemId, version)` on the same table to remove only a matching copy.
