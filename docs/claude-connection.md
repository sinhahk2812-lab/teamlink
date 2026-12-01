# Claude connection (MCP)

Lets Claude on **your own computer** (Claude Desktop or Claude Code) read your TeamLink chats and, if you allow it,
send messages for you. Example requests: "What did I miss in TeamLink today?", "Search TeamLink for the calendar
design link", "Tell Himanshu on TeamLink that the file is ready".

## Set up

1. In TeamLink open **Settings → Claude connection (MCP)**.
2. Tick **Let Claude on this computer read my chats**.
3. Press **Create key**. The key is shown once and is filled into the boxes below it.
4. **Claude Desktop:** copy the box under "Claude Desktop" into Claude's config file
   (Claude Desktop → Settings → Developer → Edit Config), save, quit Claude completely and open it again.
   **Claude Code:** run the command from the "Claude Code" box once in a terminal.
5. Only if you want it: tick **Let Claude send messages as me**.

TeamLink must be running (it may sit in the tray) whenever Claude uses it.

## What Claude can do

| Tool | What it does |
| --- | --- |
| `teamlink_status` | Who you are, how many teammates are online, unread count, whether sending is allowed |
| `list_people` | Teammates with department and online status |
| `list_chats` | Your chats with unread counts and the latest message |
| `read_messages` | The latest messages of one chat (by id or exact name) |
| `search_messages` | Search all message text and file names |
| `send_message` | Send a text message as you — only when sending is switched on |

## Safety

- Off until you switch it on. Listens on `127.0.0.1` only (port 24253); other computers cannot reach it.
- Needs your key. TeamLink stores only a fingerprint of it. **New key** or **Remove key** cuts off the old one at once.
- Web pages cannot use it (requests with a browser `Origin` are refused).
- Sealed and locked messages are never given to Claude. Reading through Claude does not mark chats as read.
- Sending is a separate switch and is off by default. Files cannot be sent or downloaded through Claude.
- What Claude reads goes to Claude (Anthropic) as part of your conversation with it, like anything else you show it.

## For developers

The endpoint is MCP "streamable HTTP": `POST http://127.0.0.1:24253/mcp` with `Authorization: Bearer <key>`.
`core/mcp-stdio.js` is a stdio bridge to it (env `TEAMLINK_MCP_KEY`, `TEAMLINK_MCP_PORT`). The port can be changed
with the `TEAMLINK_MCP_PORT` environment variable when starting TeamLink. Code: `core/mcp.js`.
