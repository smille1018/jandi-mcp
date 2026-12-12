// 도구 동작 본체. 서버 껍데기(index.ts)가 이 파일이 바뀌면 다시 불러오므로, 여기 수정은 앱 재시작 없이 반영된다.
import { promises as fs } from "node:fs";
import path from "node:path";
import { JandiClient } from "./client.js";
import { extract } from "./extract.js";
import {
  DEFAULT_DOWNLOAD_DIR,
  DEFAULT_EXPORT_DIR,
  Jandi,
  TZ,
  fmtSize,
  kst,
  kstDate,
  parseWhen,
  safeName,
  writeUnique,
} from "./jandi.js";

export const CORE_VERSION = "0.2.0";

type Result = { content: any[]; isError?: boolean };
const text = (s: string): Result => ({ content: [{ type: "text", text: s }] });
const fail = (e: unknown): Result => ({ content: [{ type: "text", text: `오류: ${(e as Error).message}` }], isError: true });

export function createCore() {
  const api = new JandiClient();
  const jandi = new Jandi(api);

  const handlers: Record<string, (a: any) => Promise<Result>> = {
    async jandi_list_rooms({ kind = "all", includeNotJoined = false }) {
      const rooms = (await jandi.listRooms(true))
        .filter((r) => kind === "all" || r.kind === kind)
        .filter((r) => includeNotJoined || r.isJoined)
        .sort((a, b) => (b.lastLinkId || 0) - (a.lastLinkId || 0));
      const label = { topic: "토픽", chat: "1:1", groupChat: "그룹" } as const;
      const lines = rooms.map(
        (r) =>
          `- [${label[r.kind]}] ${r.name} (id ${r.id}, ${r.memberCount}명${
            r.lastMessageAt ? `, 마지막 ${kst(Date.parse(r.lastMessageAt))}` : ""
          }${r.isJoined ? "" : ", 미참여"})${r.description ? ` — ${r.description}` : ""}`,
      );
      return text(`팀: ${api.teamName} (jandi-mcp v${CORE_VERSION})\n대화방 ${rooms.length}개 (최근 활동 순)\n${lines.join("\n")}`);
    },

    async jandi_read_messages({ room, since, until, maxMessages = 800 }) {
      const r = await jandi.resolveRoom(room);
      const s = parseWhen(since, Date.now() - 7 * 864e5);
      const u = parseWhen(until, Date.now());
      const { messages, truncated, limited } = await jandi.readMessages(r, s, u, maxMessages);
      const head = `대화방: ${r.name} (id ${r.id})\n기간: ${kst(s)} ~ ${kst(u)} (${TZ})\n메시지 ${messages.length}개${
        truncated ? ` — 많아서 최신 ${maxMessages}개만 가져옴. 기간을 나눠 읽으세요` : ""
      }${limited ? "\n※ 잔디 요금제 제한으로 오래된 메시지가 일부 보이지 않을 수 있음" : ""}`;
      return text(messages.length ? `${head}\n${jandi.formatMessages(messages)}` : `${head}\n(이 기간에 메시지가 없어요)`);
    },

    async jandi_search({ keyword, type = "message", room, fileType, page, count }) {
      if (type === "message" && !keyword) return text("메시지 검색은 keyword 가 필요해요.");
      const r = room ? await jandi.resolveRoom(room) : undefined;
      const res = await jandi.search({ keyword, type, room: r, page, count, fileType });
      const lines = res.items.map((it: any) =>
        it.file
          ? `- ${it.at} [${it.room}] ${it.author}: ${it.file.name} (${it.file.ext || "?"}, ${
              it.file.size ? fmtSize(it.file.size) : "?"
            }, fileId ${it.file.id})${it.text && it.text !== it.file.name ? ` — ${it.text.slice(0, 120)}` : ""}`
          : `- ${it.at} [${it.room}] ${it.author}: ${it.text.replace(/\s+/g, " ").slice(0, 300)}`,
      );
      return text(
        `검색 결과 ${res.total}건 중 ${res.items.length}건 (페이지 ${res.page}${res.hasMore ? ", 더 있음" : ""})\n${lines.join("\n")}`,
      );
    },

    async jandi_read_file({ fileId, saveMarkdown = false, dir, maxChars = 60000 }) {
      const { name, buf } = await jandi.fetchFile(fileId);
      const ext = path.extname(name).toLowerCase();
      if ([".png", ".jpg", ".jpeg", ".gif", ".webp"].includes(ext)) {
        if (buf.length > 4_000_000) return text(`${name}: 이미지가 너무 커서(${fmtSize(buf.length)}) 보여줄 수 없어요.`);
        const mime = ext === ".jpg" ? "image/jpeg" : `image/${ext.slice(1)}`;
        return {
          content: [
            { type: "text", text: `${name} (${fmtSize(buf.length)})` },
            { type: "image", data: buf.toString("base64"), mimeType: mime },
          ],
        };
      }
      const ex = await extract(buf, name);
      const header = `# ${name}\n\n(잔디 fileId ${fileId}, ${fmtSize(buf.length)}, ${ex.kind})${ex.note ? `\n\n> ${ex.note}` : ""}`;
      const body = ex.markdown.trim();
      let saved = "";
      if (saveMarkdown && body) {
        const md = [
          "---",
          `source: "잔디 첨부파일 / ${name.replace(/"/g, "'")}"`,
          `title: "${name.replace(/"/g, "'")}"`,
          `captured: ${kstDate(Date.now())}`,
          "record_type: jandi_file_text",
          `jandi_file_id: ${fileId}`,
          "---",
          "",
          header,
          "",
          body,
          "",
        ].join("\n");
        const base = name.replace(/\.[^.]+$/, "");
        saved = await writeUnique(
          path.join(dir || path.join(DEFAULT_EXPORT_DIR, "_files"), `${kstDate(Date.now())} ${safeName(base)} - 잔디 첨부.md`),
          md,
        );
      }
      const shown = body.length > maxChars ? body.slice(0, maxChars) + `\n\n…(이하 ${body.length - maxChars}자 생략)` : body;
      return text(`${header}${saved ? `\n\nmd 저장: ${saved}` : ""}\n\n${shown || "(읽을 수 있는 텍스트가 없어요)"}`);
    },

    async jandi_download_file({ fileId, dir }) {
      const saved = await jandi.downloadFile(fileId, dir || DEFAULT_DOWNLOAD_DIR);
      return text(`저장: ${saved.path} (${fmtSize(saved.bytes)})`);
    },

    async jandi_export_markdown({ rooms, since, until, dir }) {
      const out: string[] = [];
      for (const name of rooms) {
        try {
          const r = await jandi.resolveRoom(name);
          const res = await jandi.exportMarkdown(r, {
            sinceMs: since ? parseWhen(since, 0) : undefined,
            untilMs: until ? parseWhen(until, Date.now()) : undefined,
            dir: dir || DEFAULT_EXPORT_DIR,
          });
          out.push(
            res.written
              ? `✅ ${r.name}: ${res.count}개 → ${res.written}${res.truncated ? " (일부만 저장됨)" : ""}`
              : `— ${r.name}: 새 메시지 없음`,
          );
        } catch (e) {
          out.push(`❌ ${name}: ${(e as Error).message}`);
        }
      }
      return text(out.join("\n"));
    },

    async jandi_send_message({ room, text: msg }) {
      const r = await jandi.resolveRoom(room);
      await jandi.sendMessage(r, msg);
      return text(`보냄: ${r.name}`);
    },

    async jandi_schedule_message({ room, text: msg, at }) {
      const r = await jandi.resolveRoom(room);
      const when = parseWhen(at, 0);
      if (when < Date.now() + 60_000) return text("예약 시각은 지금보다 1분 이상 뒤여야 해요.");
      const res = await jandi.createReservation(r, msg, when);
      return text(`예약됨: ${r.name}, ${kst(when)}${res?.id ? ` (예약 id ${res.id})` : ""}`);
    },

    async jandi_list_scheduled({ room }) {
      const r = room ? await jandi.resolveRoom(room) : undefined;
      const d = await jandi.listReservations(r);
      const list: any[] = Array.isArray(d) ? d : d?.reservations || d?.records || [];
      if (!list.length) return text("예약된 메시지가 없어요.");
      const rooms = await jandi.listRooms();
      const lines = list.map((x) => {
        const t = typeof x.reservationTime === "number" ? x.reservationTime * 1000 : Date.parse(x.reservationTime);
        const rn = rooms.find((y) => y.id === x.roomId)?.name || x.roomId;
        return `- id ${x.id}: ${kst(t)} → ${rn}: ${String(x.content || x.text || "").slice(0, 120)}`;
      });
      return text(lines.join("\n"));
    },

    async jandi_cancel_scheduled({ id }) {
      await jandi.deleteReservation(id);
      return text(`예약 ${id} 취소됨`);
    },
  };

  return {
    version: CORE_VERSION,
    async call(name: string, args: any): Promise<Result> {
      const h = handlers[name];
      if (!h) return text(`이 도구(${name})는 지금 버전에 없어요. Claude 앱을 재시작하면 새 도구 목록이 반영돼요.`);
      try {
        return await h(args || {});
      } catch (e) {
        return fail(e);
      }
    },
  };
}

// 사용하지 않는 import 경고 방지
void fs;
