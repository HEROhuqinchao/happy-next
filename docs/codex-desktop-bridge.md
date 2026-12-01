# Codex Desktop bridge on macOS

On **Start a new chat**, choose Codex and an online Mac running the updated Happy Next daemon. The **Codex projects** panel shows registered project directories. Tap a directory to use it in the composer, or open its chats. **All projects** opens the full catalog, where **Use this directory** returns to the composer.

The same catalog is available under **Codex Desktop** on the device page. It uses the existing encrypted Happy Next machine RPC, including on the public server. Read-only browsing also works when the shared Codex daemon is offline.

## Connect both apps to the local daemon

Use a Codex Desktop build that supports the local App Server daemon. From a shell on the Mac, run the CLI shipped with the installed desktop app:

```sh
/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex app-server daemon start
```

When current desktop tasks are idle, quit the desktop app and launch it with the shared daemon enabled:

```sh
open -a /Applications/ChatGPT.app --env CODEX_APP_SERVER_USE_LOCAL_DAEMON=1
```

The bundle path may differ by installed version. If using a custom `CODEX_HOME`, use the same path for Codex Desktop, its App Server daemon, and the Happy Next daemon. Sharing the daemon requires a compatible desktop build and App Server version. An already running turn in a separate desktop process stays with that process.

## Run the fork against the public Happy Next server

Build the local branch and run its CLI daemon with your existing pairing. Switch the Happy daemon when its existing sessions are idle, or pair a separate profile for development.

```sh
corepack yarn install --frozen-lockfile
corepack yarn workspace happy-wire build
corepack yarn workspace happy-next-cli build
HAPPY_SERVER_URL=https://api.happy-next.com node packages/happy-cli/bin/happy.mjs daemon start
EXPO_PUBLIC_HAPPY_SERVER_URL=https://api.happy-next.com corepack yarn workspace happy-app web
```

The development app includes the new device page entry. Open a native Codex chat in the desktop app, select its directory in Happy Next, and compare the thread ID. During an active turn, use **Add to running turn**. The Mac's existing Happy Next LaunchAgent can run the fork's built CLI at login using the usual CLI installation flow.

## Directory triggers

In a writable chat, enter a fixed message and choose **Send this draft when a file changes**. Create or update `request.ready` in the chat's working directory to send the message when the chat is idle. The daemon stores the rule locally and displays pending or uncertain delivery. If delivery is uncertain, check the native chat before triggering the rule again.
