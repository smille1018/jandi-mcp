#!/usr/bin/env node
// 잔디(JANDI) 개인용 MCP 서버 — 비공식. 사용자 본인 계정으로 볼 수 있는 범위만 다룬다.
// 이 파일은 도구 목록(껍데기)만 가진다. 실제 동작은 같은 폴더의 jandi-core.mjs 에 있고,
// 그 파일이 바뀌면 다음 도구 호출 때 자동으로 다시 불러온다(앱 재시작 불필요).
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import { JandiClient } from "./client.js";

const SHELL_VERSION = "0.2.0";
// 보내기·예약 도구는 기본으로 꺼져 있다. 켜려면 JANDI_ALLOW_WRITE=true
const ALLOW_WRITE = /^(1|true|yes)$/i.test(process.env.JANDI_ALLOW_WRITE || "false");
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CORE_FILE = path.join(HERE, "jandi-core.mjs");
const DEFAULT_EXPORT_DIR_HINT = process.env.JANDI_EXPORT_DIR || "~/Documents/jandi";

let core: { mtime: number; inst: { call(n: string, a: any): Promise<any> } } | null = null;
async function getCore() {
  const st = await fs.stat(CORE_FILE);
  if (!core || core.mtime !== st.mtimeMs) {
    const mod = await import(pathToFileURL(CORE_FILE).href + `?t=${st.mtimeMs}`);
    core = { mtime: st.mtimeMs, inst: mod.createCore() };
  }
  return core.inst;
}
function tool(name: string) {
  return async (args: any) => {
    try {
      return await (await getCore()).call(name, args);
    } catch (e) {
      return { content: [{ type: "text" as const, text: `오류: ${(e as Error).message}` }], isError: true };
    }
  };
}

async function setup() {
  const readline = await import("node:readline");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const out = process.stdout as any;
  (rl as any)._writeToOutput = (s: string) => {
    if (s.includes("refresh token")) out.write(s);
  };
  const token: string = await new Promise((res) =>
    rl.question("잔디 refresh token 을 붙여넣고 Enter (화면에 표시되지 않아요): ", (a) => res(a)),
  );
  rl.close();
  process.stdout.write("\n");
  if (!token.trim()) {
    console.error("입력이 비어 있어요.");
    process.exit(1);
  }
  const api = new JandiClient();
  await api.initWithRefreshToken(token);
  const teams = (await api.selectTeam()) || [];
  console.log("✅ 잔디 연결 성공. 토큰은 ~/.jandi-mcp/session.json 에 저장했어요 (본인만 읽기 가능).");
  console.log("이 계정의 팀:", teams.map((t: any) => t.name).join(", "));
  console.log(`기본 팀: ${api.teamName}${teams.length > 1 ? " (다른 팀은 설정의 JANDI_TEAM 으로 지정)" : ""}`);
}

async function main() {
  // stdout 은 MCP 통신 전용. 라이브러리 경고가 섞이지 않게 stderr 로 보낸다.
  console.log = (...a: unknown[]) => console.error(...a);
  console.info = console.log;
  const server = new McpServer(
    { name: "jandi", version: SHELL_VERSION },
    {
      instructions:
        "잔디(JANDI) 메신저의 토픽·채팅을 읽고 요약하기 위한 도구입니다. 시간은 모두 한국 시간입니다. " +
        "대화방 이름을 모르면 jandi_list_rooms 로 먼저 확인하세요. 기간 요약은 jandi_read_messages, " +
        "키워드는 jandi_search, 첨부파일 내용은 jandi_search(type=file) 또는 메시지의 fileId 로 jandi_read_file, " +
        "Obsidian/md 보관은 jandi_export_markdown 을 쓰세요. 메시지 보내기·예약은 사용자가 명시적으로 요청했을 때만 하고, " +
        "보내기 전에 대화방과 문구를 사용자에게 확인받으세요.",
    },
  );

  server.registerTool(
    "jandi_list_rooms",
    {
      title: "잔디 대화방 목록",
      description: "참여 중인 토픽, 그룹 채팅, 1:1 채팅 목록과 ID, 마지막 메시지 시각을 보여줍니다.",
      inputSchema: {
        kind: z.enum(["all", "topic", "chat", "groupChat"]).optional().describe("기본 all"),
        includeNotJoined: z.boolean().optional().describe("참여하지 않은 공개 토픽도 포함 (기본 false)"),
      },
      annotations: { readOnlyHint: true },
    },
    tool("jandi_list_rooms"),
  );

  server.registerTool(
    "jandi_read_messages",
    {
      title: "잔디 대화 읽기",
      description:
        "한 대화방의 메시지를 기간으로 가져옵니다 (오래된 순). 진행 상황 파악·요약·결정사항 추출에 쓰세요. " +
        "기본은 최근 7일. 더 이전 맥락이 필요하면 since 를 늘리세요. 첨부파일은 fileId 가 함께 표시됩니다.",
      inputSchema: {
        room: z.string().describe("토픽 이름(일부도 가능) 또는 대화방 ID"),
        since: z.string().optional().describe('시작: "2026-11-01", "2026-11-01 09:00", "7d", "2w" 등. 기본 7d'),
        until: z.string().optional().describe("끝 (기본 지금)"),
        maxMessages: z.number().int().min(1).max(3000).optional().describe("최대 메시지 수 (기본 800, 최신 쪽 우선)"),
      },
      annotations: { readOnlyHint: true },
    },
    tool("jandi_read_messages"),
  );

  server.registerTool(
    "jandi_search",
    {
      title: "잔디 검색",
      description:
        "참여 중인 대화방에서 메시지나 파일을 검색합니다. type=file 이면 공유된 파일 목록(이름·크기·fileId)을 돌려주고, " +
        "keyword 없이 room 만 주면 그 방의 최근 파일 목록이 됩니다.",
      inputSchema: {
        keyword: z.string().optional().describe("검색어 (파일 검색은 생략 가능)"),
        type: z.enum(["message", "file"]).optional().describe("기본 message"),
        room: z.string().optional().describe("특정 대화방으로 좁히기 (이름 또는 ID)"),
        fileType: z
          .enum(["all", "document", "pdf", "image", "video", "audio", "spreadsheet", "presentation", "etc"])
          .optional(),
        page: z.number().int().min(1).optional(),
        count: z.number().int().min(1).max(100).optional().describe("기본 30"),
      },
      annotations: { readOnlyHint: true },
    },
    tool("jandi_search"),
  );

  server.registerTool(
    "jandi_read_file",
    {
      title: "잔디 첨부파일 읽기",
      description:
        "첨부파일 내용을 텍스트(Markdown)로 읽어 옵니다. PDF, Word(docx), Excel(xlsx·xls), PowerPoint(pptx), 한글(hwpx), " +
        "txt·csv·md 를 지원하고 이미지는 그대로 보여줍니다. 구형 hwp·doc·ppt 와 스캔 PDF는 읽지 못합니다. " +
        "saveMarkdown=true 면 md 파일로도 저장합니다.",
      inputSchema: {
        fileId: z.number().int().describe("jandi_search(type=file) 결과나 메시지에 표시된 fileId"),
        saveMarkdown: z.boolean().optional().describe("md 파일로도 저장 (기본 false)"),
        dir: z.string().optional().describe(`md 저장 폴더 (기본 ${DEFAULT_EXPORT_DIR_HINT}/_files)`),
        maxChars: z.number().int().min(1000).max(200000).optional().describe("대화에 보여줄 최대 글자 수 (기본 60000)"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    tool("jandi_read_file"),
  );

  server.registerTool(
    "jandi_download_file",
    {
      title: "잔디 파일 내려받기",
      description: "fileId 의 원본 파일을 내려받아 저장하고 경로를 알려줍니다. 내용을 읽으려면 jandi_read_file 을 쓰세요.",
      inputSchema: {
        fileId: z.number().int(),
        dir: z.string().optional().describe(`저장 폴더 (기본 ${DEFAULT_EXPORT_DIR_HINT}/_files)`),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    tool("jandi_download_file"),
  );

  server.registerTool(
    "jandi_export_markdown",
    {
      title: "잔디 대화를 md로 저장",
      description:
        "대화방 메시지를 Markdown 파일로 저장합니다 (Obsidian용). since 를 생략하면 지난번 저장 이후 새 메시지만 저장하고, " +
        "처음이면 최근 7일을 저장합니다. 기존 파일은 덮어쓰지 않습니다.",
      inputSchema: {
        rooms: z.array(z.string()).min(1).describe("대화방 이름들 또는 ID들"),
        since: z.string().optional().describe('예: "2026-10-01", "30d". 생략하면 이어서 저장'),
        until: z.string().optional(),
        dir: z.string().optional().describe(`저장 폴더 (기본 ${DEFAULT_EXPORT_DIR_HINT})`),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    tool("jandi_export_markdown"),
  );

  if (ALLOW_WRITE) {
    server.registerTool(
      "jandi_send_message",
      {
        title: "잔디 메시지 보내기",
        description:
          "대화방에 텍스트 메시지를 바로 보냅니다. 사용자가 명시적으로 요청했고, 대화방과 문구를 확인받은 경우에만 쓰세요.",
        inputSchema: { room: z.string().describe("대화방 이름 또는 ID"), text: z.string().min(1).max(5000) },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      },
      tool("jandi_send_message"),
    );
    server.registerTool(
      "jandi_schedule_message",
      {
        title: "잔디 예약 메시지",
        description:
          "메시지를 지정한 시각에 보내도록 예약합니다. 잔디 앱에서 확인·수정·취소할 수 있습니다. 사용자가 요청하고 내용을 확인받은 경우에만 쓰세요.",
        inputSchema: {
          room: z.string(),
          text: z.string().min(1).max(5000),
          at: z.string().describe('보낼 시각 (한국 시간): "2026-11-12 09:00"'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      },
      tool("jandi_schedule_message"),
    );
    server.registerTool(
      "jandi_list_scheduled",
      {
        title: "잔디 예약 메시지 목록",
        description: "내가 예약해 둔 메시지 목록을 보여줍니다.",
        inputSchema: { room: z.string().optional() },
        annotations: { readOnlyHint: true },
      },
      tool("jandi_list_scheduled"),
    );
    server.registerTool(
      "jandi_cancel_scheduled",
      {
        title: "잔디 예약 메시지 취소",
        description: "예약 메시지를 취소합니다. 사용자가 요청한 경우에만 쓰세요.",
        inputSchema: { id: z.number().int() },
        annotations: { readOnlyHint: false, destructiveHint: true },
      },
      tool("jandi_cancel_scheduled"),
    );
  }

  await server.connect(new StdioServerTransport());
}

const cmd = process.argv[2];
if (cmd === "setup") {
  setup().catch((e) => {
    console.error("❌", e.message);
    process.exit(1);
  });
} else if (cmd === "--version") {
  console.log(SHELL_VERSION);
} else {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
