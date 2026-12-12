import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CONFIG_DIR, JandiClient, JandiError, writePrivateJson } from "./client.js";

export const TZ = process.env.JANDI_TZ || "Asia/Seoul";

export type Room = {
  id: number;
  kind: "topic" | "chat" | "groupChat";
  name: string;
  description?: string;
  memberCount: number;
  isJoined: boolean;
  isStarred?: boolean;
  lastLinkId?: number;
  lastMessageAt?: string;
};

export type Msg = {
  linkId: number;
  messageId: number;
  time: number;
  author: string;
  type: string;
  text: string;
  files: { id: number; name: string; url?: string; size?: number }[];
  parent?: { author: string; text: string };
  commentCount?: number;
  edited?: boolean;
};

const fmtTime = new Intl.DateTimeFormat("ko-KR", {
  timeZone: TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
export function kst(ms: number) {
  const p = Object.fromEntries(fmtTime.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}
export function kstDate(ms: number) {
  return kst(ms).slice(0, 10);
}

/** "2026-11-01", "2026-11-01 09:00", "7d", "3일" 같은 입력을 ms로. */
export function parseWhen(v: string | undefined, fallbackMs: number): number {
  if (!v) return fallbackMs;
  const s = v.trim();
  const rel = s.match(/^(\d+)\s*(d|일|days?|w|주|weeks?|h|시간|hours?)$/i);
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const ms = /^(w|주|week)/.test(unit) ? 7 * 864e5 : /^(h|시간|hour)/.test(unit) ? 36e5 : 864e5;
    return Date.now() - n * ms;
  }
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?$/);
  if (m) {
    // 한국 시간 기준으로 해석
    return Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4] || "00"}:${m[5] || "00"}:00+09:00`);
  }
  const t = Date.parse(s);
  if (Number.isNaN(t)) throw new JandiError(`날짜를 이해하지 못했어요: "${v}" (예: 2026-11-01, 7d)`);
  return t;
}

function bodyOf(content: any): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  const b = content.body ?? content.text ?? content.title ?? content.name ?? "";
  return String(b).replace(/﻿/g, "").trim();
}

export class Jandi {
  private members = new Map<number, string>();
  private rooms: Room[] = [];
  private roomsAt = 0;

  constructor(public api: JandiClient) {}

  async init() {
    await this.api.selectTeam();
    if (this.members.size === 0) await this.loadMembers();
  }

  private async loadMembers() {
    const team = await this.api.request<any>("GET", `start-api/v4/teams/${this.api.teamId}`, { v: 4 });
    for (const m of team?.members || []) this.members.set(m.id, m.name);
    try {
      const bots = await this.api.request<any>("GET", `start-api/v4/teams/${this.api.teamId}/bots`, { v: 4 });
      for (const b of (Array.isArray(bots) ? bots : bots?.bots) || []) this.members.set(b.id, `${b.name}(봇)`);
    } catch {
      /* 봇 목록은 없어도 된다 */
    }
  }

  memberName(id: number | undefined) {
    if (!id) return "알 수 없음";
    return this.members.get(id) || `멤버#${id}`;
  }

  async listRooms(force = false): Promise<Room[]> {
    await this.init();
    if (!force && this.rooms.length && Date.now() - this.roomsAt < 5 * 60_000) return this.rooms;
    const d = await this.api.request<any>("GET", `start-api/v4/teams/${this.api.teamId}/rooms`, { v: 4 });
    const out: Room[] = [];
    for (const t of d?.topics || []) {
      out.push({
        id: t.id,
        kind: "topic",
        name: t.name,
        description: t.description || undefined,
        memberCount: (t.members || []).length,
        isJoined: t.isJoined !== false,
        isStarred: t.isStarred,
        lastLinkId: t.lastLinkId,
        lastMessageAt: t.lastMessage?.createdAt,
      });
    }
    for (const g of d?.groupChats || []) {
      out.push({
        id: g.id,
        kind: "groupChat",
        name: g.name || (g.members || []).map((m: any) => this.memberName(m.id ?? m)).join(", "),
        memberCount: (g.members || []).length,
        isJoined: true,
        isStarred: g.isStarred,
        lastLinkId: g.lastLinkId,
        lastMessageAt: g.lastMessage?.createdAt,
      });
    }
    for (const c of d?.chats || []) {
      const other =
        c.companionId ??
        (c.members || []).map((m: any) => m.id ?? m).find((id: number) => id !== this.api.memberId);
      const name = other === this.api.memberId || other === undefined ? "JANDI (나와의 대화)" : this.memberName(other);
      out.push({
        id: c.id,
        kind: "chat",
        name: `DM: ${name}`,
        memberCount: (c.members || []).length,
        isJoined: true,
        lastLinkId: c.lastLinkId,
        lastMessageAt: c.lastMessage?.createdAt,
      });
    }
    this.rooms = out;
    this.roomsAt = Date.now();
    return out;
  }

  /** 토픽 ID나 이름(일부)으로 대화방을 찾는다. */
  async resolveRoom(q: string | number): Promise<Room> {
    const rooms = await this.listRooms();
    const s = String(q).trim();
    if (/^\d+$/.test(s)) {
      const r = rooms.find((x) => x.id === Number(s));
      if (r) return r;
    }
    const norm = (x: string) => x.toLowerCase().replace(/[\s\[\]()_\-]/g, "");
    const exact = rooms.filter((r) => norm(r.name) === norm(s));
    if (exact.length === 1) return exact[0];
    const part = rooms.filter((r) => norm(r.name).includes(norm(s)));
    if (part.length === 1) return part[0];
    if (part.length > 1) {
      throw new JandiError(
        `"${s}"에 해당하는 대화방이 여러 개예요: ${part.map((r) => `${r.name}(${r.id})`).join(", ")}. 더 정확한 이름이나 ID를 주세요.`,
      );
    }
    throw new JandiError(`"${s}" 대화방을 찾지 못했어요. jandi_list_rooms 로 목록을 확인하세요.`);
  }

  private toMsg(rec: any): Msg | null {
    const m = rec.message;
    if (!m || rec.status === "archived" || m.status === "archived") return null;
    const type: string = m.contentType || "unknown";
    const files: Msg["files"] = [];
    const c = m.content || {};
    if (type === "file" || c.fileUrl) {
      files.push({ id: m.id, name: c.title || c.name || c.fileName || "파일", url: c.fileUrl, size: c.size });
    }
    for (const a of m.attachments || []) {
      const ac = a.content || a;
      files.push({ id: a.id, name: ac.title || ac.name || ac.fileName || "첨부", url: ac.fileUrl, size: ac.size });
    }
    let text = type === "file" ? bodyOf(c.description ?? "") : bodyOf(c);
    if (type === "sticker") text = text || "(스티커)";
    if (type === "poll") text = `[투표] ${text}`;
    let parent: Msg["parent"];
    if (rec.feedback && (type === "comment" || type.endsWith("comment") || rec.feedbackId > 0)) {
      parent = {
        author: this.memberName(rec.feedback.writerId),
        text: rec.feedback.contentType === "file" ? `[파일] ${bodyOf(rec.feedback.content)}` : bodyOf(rec.feedback.content),
      };
    }
    return {
      linkId: rec.id,
      messageId: rec.messageId,
      time: rec.time || Date.parse(m.createdAt),
      author: this.memberName(m.writerId ?? rec.fromEntity),
      type,
      text,
      files,
      parent,
      commentCount: m.commentCount || undefined,
      edited: m.isEdited || undefined,
    };
  }

  /** since~until 사이 메시지를 오래된 순으로. 최신부터 거꾸로 페이지를 넘긴다. */
  async readMessages(
    room: Room,
    sinceMs: number,
    untilMs = Date.now(),
    maxMessages = 1000,
  ): Promise<{ messages: Msg[]; truncated: boolean; limited: boolean }> {
    await this.init();
    const all: Msg[] = [];
    let linkId: number | undefined;
    let truncated = false;
    let limited = false;
    for (let page = 0; page < 200; page++) {
      const d = await this.api.request<any>(
        "GET",
        `message-api/v2/teams/${this.api.teamId}/rooms/${room.id}/messages`,
        { v: 2, query: linkId ? { count: 50, type: "old", linkId } : { count: 50 } },
      );
      const recs: any[] = d?.records || [];
      if (d?.isLimited) limited = true;
      if (!recs.length) break;
      let reachedStart = false;
      for (const r of recs) {
        const t = r.time || 0;
        if (t < sinceMs) {
          reachedStart = true;
          continue;
        }
        if (t > untilMs) continue;
        const msg = this.toMsg(r);
        if (msg) all.push(msg);
      }
      const minId = Math.min(...recs.map((r) => r.id));
      if (reachedStart || (d.firstLinkId && minId <= d.firstLinkId)) break;
      if (all.length >= maxMessages) {
        truncated = true;
        break;
      }
      linkId = minId;
    }
    all.sort((a, b) => a.linkId - b.linkId);
    const dedup = all.filter((m, i) => i === 0 || m.linkId !== all[i - 1].linkId);
    if (dedup.length > maxMessages) {
      truncated = true;
      return { messages: dedup.slice(-maxMessages), truncated, limited };
    }
    return { messages: dedup, truncated, limited };
  }

  formatMessages(msgs: Msg[], opts: { markdown?: boolean } = {}) {
    const lines: string[] = [];
    let day = "";
    for (const m of msgs) {
      const d = kstDate(m.time);
      if (d !== day) {
        day = d;
        lines.push(opts.markdown ? `\n## ${d}\n` : `\n=== ${d} ===`);
      }
      const head = `${kst(m.time).slice(11)} ${m.author}`;
      const parts: string[] = [];
      if (m.parent) parts.push(`↳ 댓글 (원글 ${m.parent.author}: "${truncate(m.parent.text, 80)}")`);
      if (m.text) parts.push(m.text);
      for (const f of m.files) parts.push(`[파일] ${f.name}${f.size ? ` (${fmtSize(f.size)})` : ""} (fileId: ${f.id})`);
      if (m.commentCount) parts.push(`(댓글 ${m.commentCount}개)`);
      const body = parts.join("\n").replace(/\n/g, opts.markdown ? "\n  " : "\n    ");
      lines.push(opts.markdown ? `- **${head}** ${body}` : `[${head}] ${body}`);
    }
    return lines.join("\n").trim();
  }

  async search(args: {
    keyword?: string;
    type: "message" | "file";
    room?: Room;
    writerId?: number;
    page?: number;
    count?: number;
    fileType?: string;
  }) {
    await this.init();
    const d = await this.api.request<any>("GET", `search-api/v1/teams/${this.api.teamId}/search`, {
      v: 1,
      query: {
        type: args.type,
        keyword: args.keyword,
        roomId: args.room?.id,
        writerId: args.writerId,
        page: args.page || 1,
        count: args.count || 30,
        order: "desc",
        accessType: "joined",
        withStarred: 1,
        fileType: args.type === "file" ? args.fileType || "all" : undefined,
      },
    });
    const rooms = await this.listRooms();
    const roomName = (id: number) => rooms.find((r) => r.id === id)?.name || `대화방#${id}`;
    const items = (d?.records || []).map((r: any) => ({
      room: roomName(r.roomId),
      roomId: r.roomId,
      messageId: r.messageId,
      author: this.memberName(r.writerId),
      at: r.createdAt ? kst(Date.parse(r.createdAt)) : "",
      text: String(r.text || "").replace(/﻿/g, "").trim(),
      file: r.file
        ? { id: r.file.id, name: r.file.title || r.file.fileName, ext: r.file.ext, size: r.file.size, url: r.file.fileUrl }
        : undefined,
    }));
    return { total: d?.totalCount ?? items.length, hasMore: !!d?.hasMore, page: d?.page || 1, items };
  }

  async findFile(fileId: number) {
    // 파일 메시지 단건 조회
    const m = await this.api.request<any>("GET", `message-api/v1/teams/${this.api.teamId}/messages/${fileId}`, {
      v: 1,
    });
    const msg = m?.message || m;
    const c = msg?.content || {};
    if (!c.fileUrl) throw new JandiError(`fileId ${fileId} 에서 파일 주소를 찾지 못했어요.`);
    return { name: c.title || c.name || c.fileName || `jandi-${fileId}`, url: c.fileUrl as string, size: c.size };
  }

  /** 웹앱과 같은 방식: 서명된 임시 다운로드 주소를 받아온다. */
  private async signedUrl(fileId: number): Promise<string | null> {
    for (const query of [{ fileId, mode: "ATTACHMENT" }, { fileId }]) {
      try {
        const d = await this.api.request<any>(
          "GET",
          `file-api/v1/teams/${this.api.teamId}/files/${fileId}/downloadUrl`,
          { v: 1, query },
        );
        const u = d?.downloadUrl || d?.originalUrl || d?.url;
        if (u) return u;
      } catch (e) {
        if ((e as JandiError).status === 403) throw new JandiError("이 팀 설정상 파일 다운로드가 허용되지 않아요.", 403);
      }
    }
    return null;
  }

  /** 파일 내용을 메모리로 가져온다. 서명된 주소 → 실패 시 원래 주소 순서로 시도. */
  async fetchFile(fileId: number): Promise<{ name: string; buf: Buffer; size?: number }> {
    await this.init();
    const f = await this.findFile(fileId);
    const signed = await this.signedUrl(fileId);
    if (signed) {
      const res = await fetch(signed);
      if (!res.ok) throw new JandiError(`파일 다운로드 실패 (HTTP ${res.status}, ${new URL(signed).host})`, res.status);
      return { name: f.name, buf: Buffer.from(await res.arrayBuffer()), size: f.size };
    }
    return { name: f.name, buf: (await this.api.download(f.url)).buf, size: f.size };
  }

  async downloadFile(fileId: number, dir: string) {
    const { name, buf } = await this.fetchFile(fileId);
    await fs.mkdir(dir, { recursive: true });
    const target = await uniquePath(path.join(dir, safeName(name)));
    await fs.writeFile(target, buf);
    return { path: target, name, bytes: buf.length };
  }

  async sendMessage(room: Room, text: string) {
    await this.init();
    const url = `message-api/v3/teams/${this.api.teamId}/rooms/${room.id}/messages`;
    const richText = [{ type: "text_block", elements: [{ type: "text", body: text }] }];
    // 웹앱이 보내는 형태를 순서대로 시도한다. 400(형식 오류)이면 아무것도 전송되지 않으므로 다음 형태로 넘어간다.
    const bodies = [
      { teamId: this.api.teamId, roomId: room.id, text, richText },
      { teamId: this.api.teamId, roomId: room.id, text, richText: JSON.stringify(richText) },
      { teamId: this.api.teamId, roomId: room.id, content: { body: text, richText } },
      { teamId: this.api.teamId, roomId: room.id, body: text },
    ];
    const errs: string[] = [];
    for (const [i, body] of bodies.entries()) {
      try {
        return await this.api.request<any>("POST", url, { v: 3, body });
      } catch (e) {
        const err = e as JandiError;
        if (err.status !== 400) throw err;
        errs.push(`형식${i + 1}: ${err.message.replace(/^.*\): /, "")}`);
      }
    }
    throw new JandiError(`메시지 전송 형식이 맞지 않아요 (${errs.join(" / ")})`, 400);
  }

  async listReservations(room?: Room) {
    await this.init();
    const d = await this.api.request<any>(
      "GET",
      `message-api/v1/teams/${this.api.teamId}/members/${this.api.memberId}/reservations`,
      { v: 1, query: { roomId: room?.id } },
    );
    return d;
  }

  async createReservation(room: Room, text: string, atMs: number) {
    await this.init();
    return this.api.request<any>(
      "POST",
      `message-api/v2/teams/${this.api.teamId}/members/${this.api.memberId}/reservations`,
      { v: 2, body: { reservationTime: Math.floor(atMs / 1000), roomId: room.id, fileIds: [], content: text } },
    );
  }

  async deleteReservation(id: number) {
    await this.init();
    return this.api.request<any>(
      "DELETE",
      `message-api/v1/teams/${this.api.teamId}/members/${this.api.memberId}/reservations/${id}`,
      { v: 1 },
    );
  }

  // ---------- md 내보내기 ----------
  private stateFile = path.join(CONFIG_DIR, "export-state.json");

  async exportMarkdown(room: Room, opts: { sinceMs?: number; untilMs?: number; dir: string }) {
    const state = ((await readJsonSafe(this.stateFile)) || {}) as Record<string, { lastLinkId: number; lastTime: number }>;
    const key = `${this.api.teamId}:${room.id}`;
    const prev = state[key];
    const sinceMs = opts.sinceMs ?? (prev ? prev.lastTime + 1 : Date.now() - 7 * 864e5);
    const untilMs = opts.untilMs ?? Date.now();
    const { messages, truncated, limited } = await this.readMessages(room, sinceMs, untilMs, 5000);
    const fresh = opts.sinceMs === undefined && prev ? messages.filter((m) => m.linkId > prev.lastLinkId) : messages;
    if (!fresh.length) return { written: null as string | null, count: 0, sinceMs, untilMs, truncated, limited };

    const first = fresh[0].time;
    const last = fresh[fresh.length - 1].time;
    const folder = path.join(opts.dir, safeName(room.name));
    await fs.mkdir(folder, { recursive: true });
    const file = await uniquePath(path.join(folder, `${kstDate(last)} ${safeName(room.name)} - 잔디 대화.md`));
    const title = `${room.name} 잔디 대화 (${kstDate(first)} ~ ${kstDate(last)})`;
    const md = [
      "---",
      `source: "잔디 ${this.api.teamName} / ${room.name}"`,
      `title: "${title.replace(/"/g, "'")}"`,
      `captured: ${kstDate(Date.now())}`,
      "record_type: jandi_export",
      `jandi_team: "${this.api.teamName}"`,
      `jandi_room_id: ${room.id}`,
      `range: "${kst(first)} ~ ${kst(last)} (${TZ})"`,
      `message_count: ${fresh.length}`,
      "---",
      "",
      `# ${title}`,
      "",
      truncated ? "> [!warning] 메시지가 많아 일부만 저장했습니다. 기간을 나눠 다시 내보내세요.\n" : null,
      limited ? "> [!warning] 잔디 요금제 제한으로 오래된 메시지 일부가 보이지 않을 수 있습니다.\n" : null,
      this.formatMessages(fresh, { markdown: true }),
      "",
    ]
      .filter((x) => x !== null)
      .join("\n");
    await fs.writeFile(file, md + "\n", "utf8");

    const lastMsg = fresh[fresh.length - 1];
    if (!prev || lastMsg.linkId > prev.lastLinkId) {
      state[key] = { lastLinkId: lastMsg.linkId, lastTime: lastMsg.time };
      await writePrivateJson(this.stateFile, state);
    }
    return { written: file, count: fresh.length, sinceMs: first, untilMs: last, truncated, limited };
  }
}

async function readJsonSafe(file: string) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return null;
  }
}

export async function writeUnique(p: string, data: string | Buffer) {
  const target = await uniquePath(p);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, data);
  return target;
}

export function safeName(s: string) {
  return s.replace(/[\/\\:*?"<>|\u0000-\u001f]/g, "_").replace(/\s+/g, " ").trim().slice(0, 80) || "untitled";
}

async function uniquePath(p: string) {
  const ext = path.extname(p);
  const base = p.slice(0, p.length - ext.length);
  for (let i = 1; i < 1000; i++) {
    const cand = i === 1 ? p : `${base} (${i})${ext}`;
    try {
      await fs.access(cand);
    } catch {
      return cand;
    }
  }
  throw new Error("파일 이름을 정하지 못했습니다.");
}

function truncate(s: string, n: number) {
  const one = s.replace(/\s+/g, " ");
  return one.length > n ? one.slice(0, n) + "…" : one;
}

export function fmtSize(n: number) {
  if (n > 1 << 20) return `${(n / (1 << 20)).toFixed(1)}MB`;
  if (n > 1 << 10) return `${Math.round(n / 1024)}KB`;
  return `${n}B`;
}

export const DEFAULT_EXPORT_DIR =
  process.env.JANDI_EXPORT_DIR ||
  path.join(os.homedir(), "Documents/jandi");
export const DEFAULT_DOWNLOAD_DIR = process.env.JANDI_DOWNLOAD_DIR || path.join(DEFAULT_EXPORT_DIR, "_files");
