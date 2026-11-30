# whatsapp-mcp

A standalone WhatsApp MCP server built on Node, `@whiskeysockets/baileys`, and the official MCP TypeScript SDK. It uses a fresh auth state in `./auth` — no existing WhatsApp session is copied or reused. You pair it yourself by scanning a QR code.

## Requirements

- Node.js 18+ (developed and tested on Node 24)
- Bun is used for dependency installs here, but plain `npm install` also works

## Install and run

```sh
cd /home/jemo/projects/whatsapp-mcp
bun install
bun run build
bun run start          # or: npm run build && npm start / node dist/index.js
```

Configuration (all optional):

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` / `MCP_PORT` | `8080` | Streamable HTTP port |
| `HOST` | `127.0.0.1` | HTTP bind address |
| `AUTH_DIR` | `./auth` | Baileys auth/session folder |

The process exposes **both** transports at once:

- **stdio** MCP on stdin/stdout (for desktop MCP clients)
- **Streamable HTTP** MCP at `http://127.0.0.1:8080/mcp` (stateful sessions)

All server logs, including the QR code, go to **stderr** so stdio stays clean.

## Pairing

1. Start the server. Before pairing, it prints a terminal QR code (refreshed roughly every minute).
2. On your phone, open **WhatsApp → Settings → Linked devices → Link a device** and scan that QR.
3. Call `whatsapp_status` until it reports `"connected": true`. When a client supports MCP image content, `whatsapp_status` also returns the QR as a PNG while pairing.
4. After pairing, credentials live in `./auth` (gitignored) and later starts reconnect without a QR.

## Add it to an MCP client

stdio (Claude Desktop, Cursor, etc.):

```json
{
  "mcpServers": {
    "whatsapp": {
      "command": "node",
      "args": ["/home/jemo/projects/whatsapp-mcp/dist/index.js"]
    }
  }
}
```

Streamable HTTP:

```json
{
  "mcpServers": {
    "whatsapp": {
      "type": "http",
      "url": "http://127.0.0.1:8080/mcp"
    }
  }
}
```

## Tools

| Tool | Input | Result |
| --- | --- | --- |
| `whatsapp_status` | none | `{ connected, user, qrAvailable, qr? }` plus a QR PNG image when pairing |
| `whatsapp_list_chats` | `limit` (default 25) | `{ chats: [...] }`, most-recent first |
| `whatsapp_read_messages` | `jid`, `limit` (default 25) | `{ messages: [...] }` — last N messages, chronological |
| `whatsapp_search_contacts` | `q` | `{ contacts: [...] }` matching cached names/numbers |
| `whatsapp_send_message` | `to`, `text` | `{ ok, messageId }` on success; `{ ok: false, error }` otherwise |

`to` accepts phone digits, a JID, or a cached chat/contact name. Sending fails fast when the bridge is not connected.

Read tools use an in-memory cache populated by Baileys history sync and live events after pairing; they do not mark messages read or write anything to WhatsApp.

## Project layout

```
package.json      scripts and dependencies
README.md         this file
src/index.ts      entry point: stdio + Streamable HTTP transports
src/mcp.ts         MCP tool registration
src/whatsapp.ts    Baileys bridge, auth state, caches, QR rendering
dist/             compiled output from `bun run build` (gitignored)
auth/             created at runtime; session data (gitignored)
```

`git init` has been run in this folder. Nothing is committed automatically.
