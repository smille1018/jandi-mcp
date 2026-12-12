# jandi-mcp — read your JANDI (잔디) workspace from Claude

An **unofficial** [Model Context Protocol](https://modelcontextprotocol.io) server that lets Claude Desktop read, search and summarize the topics, chats and attached files of your [JANDI](https://www.jandi.com) team — with your own account, on your own computer.

Ask Claude things like *"Summarize this week's decisions in the marketing topic"* or *"Read the PDF shared in the sales topic yesterday and list the deadlines"*.

> [!WARNING]
> **This is not an official JANDI product** and is not affiliated with, endorsed or supported by Toss Lab, Inc., the operator of JANDI.
> It talks to the same internal web API that the JANDI web app uses. That API is undocumented and may change or break at any time.
> You are responsible for using it in line with JANDI's Terms of Service and your organization's security policy.
> If your team is on JANDI's Enterprise plan, consider JANDI's [official Claude integration](https://blog.jandi.com/ko/2026/10/27/claude-jandi-mcp/) first.

## What it can do

| Tool | What it does |
| --- | --- |
| `jandi_list_rooms` | List the topics, group chats and 1:1 chats you belong to |
| `jandi_read_messages` | Read a room's messages for a period (default: last 7 days), with authors, threads/comments and file IDs |
| `jandi_search` | Search messages, or list shared files (name, size, file ID) |
| `jandi_read_file` | Read an attached file as text/Markdown: PDF (incl. Korean), Word `.docx`, Excel `.xlsx`, PowerPoint `.pptx`, Hangul `.hwpx`, text/CSV/Markdown; images are shown as images |
| `jandi_download_file` | Save the original file to disk |
| `jandi_export_markdown` | Save a room's conversation as Markdown files (Obsidian-friendly); later runs append only new messages |
| `jandi_send_message` | Send a message *(off by default)* |
| `jandi_schedule_message` / `jandi_list_scheduled` / `jandi_cancel_scheduled` | Scheduled messages *(off by default)* |

Not supported: JANDI Projects/tasks, legacy `.hwp` / `.doc` / `.ppt` / `.xls` files, and scanned (image-only) PDFs.
Tool descriptions and output are in Korean, since JANDI is mostly used in Korean; Claude answers in whatever language you write in.

## Requirements

- **macOS** (Windows and Linux should work but are untested)
- [**Claude Desktop**](https://claude.ai/download)
- [**Node.js 18+**](https://nodejs.org) — check with `node -v`
- A JANDI account you can sign in to in a web browser

## Install

### 1. Get the files

Download `jandi-mcp.mjs` and `jandi-core.mjs` from the [latest release](../../releases/latest) and put **both** in the same folder, for example `~/jandi-mcp/`.

Or build from source:

```bash
git clone https://github.com/smille1018/jandi-mcp.git ~/jandi-mcp
cd ~/jandi-mcp
npm install
npm run build        # creates dist/jandi-mcp.mjs and dist/jandi-core.mjs
```

### 2. Copy your JANDI refresh token

1. Sign in to your team at `https://<your-team>.jandi.com` in Chrome.
2. Open DevTools (`Cmd + Option + I`) → **Application** tab → **Cookies** → your JANDI domain.
3. Copy the **Value** of `_jd_.refresh_token`.

Treat this token like a password. Never paste it into chats, issues or screenshots.

### 3. Save the token

```bash
node ~/jandi-mcp/jandi-mcp.mjs setup
```

Paste the token when asked (input is hidden). On success it prints `✅ 잔디 연결 성공` and your team name.
The token is stored only in `~/.jandi-mcp/session.json`, readable only by your user account.

> After setup, the JANDI tab in your browser may be signed out once, because the token is rotated. Sign in again; from then on the two sessions are independent.

### 4. Register the server in Claude Desktop

Open the config file — Claude Desktop → **Settings → Developer → Edit Config**, or directly:

- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows: `%APPDATA%\Claude\claude_desktop_config.json`

Add a `jandi` entry under `mcpServers` (create the key if the file has none). Use **absolute paths**; get them with `which node` and `echo $HOME`.

```json
{
  "mcpServers": {
    "jandi": {
      "command": "/absolute/path/to/node",
      "args": ["/Users/you/jandi-mcp/jandi-mcp.mjs"],
      "env": {
        "JANDI_EXPORT_DIR": "/Users/you/Documents/jandi"
      }
    }
  }
}
```

If you built from source, point `args` at `.../jandi-mcp/dist/jandi-mcp.mjs`.

### 5. Restart Claude Desktop

Quit it completely (**Claude → Quit Claude**, not just closing the window) and open it again.
Then start a new chat and ask: **"잔디 토픽 목록 보여줘"** (or "List my JANDI topics").

## Example prompts

- "회의록 토픽 지난 2주 내용을 결정사항·할 일로 정리해줘"
- "Summarize what happened in the *marketing* topic since Monday"
- "잔디에서 '계약서' 검색해줘"
- "List the PDFs shared in the *sales* topic this month, then summarize the latest one"
- "Save the *notice* topic as Markdown" — later runs append only new messages

## Configuration

Set these in the `env` block of the Claude Desktop config.

| Variable | Default | Meaning |
| --- | --- | --- |
| `JANDI_TEAM` | first team of your account | Team to use when your account belongs to several; any part of the team name or domain |
| `JANDI_EXPORT_DIR` | `~/Documents/jandi` | Where `jandi_export_markdown` writes files |
| `JANDI_DOWNLOAD_DIR` | `<JANDI_EXPORT_DIR>/_files` | Where downloaded files and file-to-Markdown copies go |
| `JANDI_ALLOW_WRITE` | `false` | Set to `true` to enable sending and scheduling messages |
| `JANDI_TZ` | `Asia/Seoul` | Time zone used to display and parse dates |
| `JANDI_MCP_HOME` | `~/.jandi-mcp` | Where the session token and export state are stored |

## Security and privacy

- Everything runs locally. The server talks only to JANDI's own servers, with your own account, and can see only what you can see in JANDI.
- Messages and file contents you ask about are passed to your Claude conversation, like any other text you share with Claude. Check that your organization allows this before using it with work data.
- Your refresh token is stored in `~/.jandi-mcp/session.json` with permissions `600`. Delete that folder to sign out; signing out of JANDI also invalidates it.
- Sending is disabled unless you set `JANDI_ALLOW_WRITE=true`. Messages sent through the tool appear under your name.
- The server requests data only when you ask; it does not poll, crawl or run in the background. Please keep it that way and avoid bulk exports that put load on JANDI's servers.

## How it works

- `jandi-mcp.mjs` is a small MCP "shell" that declares the tools and stores the login.
- `jandi-core.mjs` holds the tool logic. The shell reloads it automatically when the file changes, so updating that file needs no Claude restart (updating the shell does).
- Both are single self-contained files with no `node_modules` needed at runtime.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| Claude doesn't see the JANDI tools | Check the config JSON (commas, straight quotes `"`), use absolute paths, then fully quit and reopen Claude |
| `잔디 로그인 정보가 없습니다` | Run step 3 (`setup`) |
| `잔디 토큰 갱신 실패` | Your JANDI login expired or you signed out. Copy a fresh token and run `setup` again |
| New version doesn't take effect | An old server process may still be running. Quit Claude, end any `node` process in Activity Monitor, reopen Claude |
| Everything fails suddenly | JANDI may have changed its internal API. Please open an issue with the error text (never the token) |

## Development

```bash
npm install
npm run typecheck
npm run build
```

Source layout: `src/index.ts` (shell and tool schemas), `src/core.ts` (tool handlers), `src/jandi.ts` (JANDI API wrapper), `src/client.ts` (auth and HTTP), `src/extract.ts` (file-to-text).

Issues and pull requests are welcome. Please never include tokens, team IDs or real message content in issues.

## License

[MIT](LICENSE). The prebuilt files bundle third-party open-source packages under their own licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

"JANDI" and "잔디" are trademarks of their respective owner and are used here only to describe compatibility.
