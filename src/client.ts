// JANDI 웹앱이 내부적으로 쓰는 API(비공식)를 호출하는 클라이언트.
// 읽기 위주. 토큰은 ~/.jandi-mcp/session.json 에만 저장한다.
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

export const API = "https://i1.jandi.com/";
const TOKEN_URL = API + "inner-api/token";

export const CONFIG_DIR = process.env.JANDI_MCP_HOME || path.join(os.homedir(), ".jandi-mcp");
const SESSION_FILE = path.join(CONFIG_DIR, "session.json");

type Session = { refresh_token: string; access_token?: string; expires_at?: number };

export class JandiError extends Error {
  constructor(message: string, public status?: number) {
    super(message);
  }
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as T;
  } catch {
    return null;
  }
}

export async function writePrivateJson(file: string, data: unknown) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + ".tmp";
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  await fs.rename(tmp, file);
}

function jwtExp(token: string): number | undefined {
  try {
    const p = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    return typeof p.exp === "number" ? p.exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

export class JandiClient {
  private session: Session | null = null;
  private refreshing: Promise<void> | null = null;
  teamId = 0;
  memberId = 0;
  teamName = "";

  async loadSession() {
    if (!this.session) this.session = await readJson<Session>(SESSION_FILE);
    if (!this.session?.refresh_token) {
      throw new JandiError(
        "잔디 로그인 정보가 없습니다. 터미널에서 `node <설치경로>/jandi-mcp.mjs setup` 을 먼저 실행하세요.",
      );
    }
    return this.session;
  }

  /** setup 단계: refresh token을 받아 바로 교환해서 유효한지 확인하고 저장한다. */
  async initWithRefreshToken(refreshToken: string) {
    this.session = { refresh_token: refreshToken.trim() };
    await this.refresh();
  }

  private async refresh() {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      const s = await this.loadSession();
      const res = await fetch(TOKEN_URL, {
        method: "POST",
        headers: {
          Accept: "application/vnd.tosslab.jandi-v4+json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ grant_type: "refresh_token", refresh_token: s.refresh_token, platform: "web" }),
      });
      const data: any = await res.json().catch(() => null);
      if (!res.ok || !data?.access_token) {
        throw new JandiError(
          `잔디 토큰 갱신 실패 (HTTP ${res.status}). 로그인이 만료됐을 수 있어요. setup 을 다시 실행하세요.`,
          res.status,
        );
      }
      this.session = {
        refresh_token: data.refresh_token || s.refresh_token,
        access_token: data.access_token,
        expires_at: jwtExp(data.access_token) ?? Date.now() + (Number(data.expires_in) || 3600) * 1000,
      };
      await writePrivateJson(SESSION_FILE, this.session);
    })().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async accessToken() {
    const s = await this.loadSession();
    if (!s.access_token || !s.expires_at || s.expires_at - Date.now() < 60_000) await this.refresh();
    return this.session!.access_token!;
  }

  /** v: Accept 헤더의 jandi API 버전. 경로의 버전(v1/v2/...)과 맞춰야 한다. */
  async request<T = any>(
    method: string,
    urlOrPath: string,
    opts: { v: number; query?: Record<string, unknown>; body?: unknown; base?: string } = { v: 1 },
  ): Promise<T> {
    const url = new URL(urlOrPath.startsWith("http") ? urlOrPath : (opts.base || API) + urlOrPath);
    for (const [k, val] of Object.entries(opts.query || {})) {
      if (val !== undefined && val !== null && val !== "") url.searchParams.set(k, String(val));
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.accessToken();
      const headers: Record<string, string> = {
        Accept: `application/vnd.tosslab.jandi-v${opts.v}+json`,
        authorization: "bearer " + token,
      };
      if (this.teamId) headers["X-Team-ID"] = String(this.teamId);
      if (this.memberId) headers["X-Member-ID"] = String(this.memberId);
      if (opts.body !== undefined) headers["Content-Type"] = "application/json";
      let res: Response;
      try {
        res = await fetch(url, {
          method,
          headers,
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        });
      } catch (e: any) {
        const c = e?.cause;
        throw new JandiError(`네트워크 오류 (${method} ${url.host}${url.pathname}): ${e?.message}${c ? ` — ${c.code || ""} ${c.message || c}` : ""}`);
      }
      if (res.status === 401 && attempt === 0) {
        await this.refresh();
        continue;
      }
      const text = await res.text();
      let data: any = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = text;
      }
      if (!res.ok) {
        const msg = (data && (data.msg || data.message)) || text.slice(0, 200);
        throw new JandiError(`잔디 API 오류 ${res.status} (${method} ${url.pathname}): ${msg}`, res.status);
      }
      return data as T;
    }
    throw new JandiError("잔디 인증에 실패했습니다.");
  }

  async download(fileUrl: string): Promise<{ buf: Buffer; contentType: string | null }> {
    const token = await this.accessToken();
    const errors: string[] = [];
    for (const auth of [true, false]) {
      let res: Response;
      try {
        res = await fetch(encodeURI(decodeURI(fileUrl)), {
          headers: auth ? { authorization: "bearer " + token, Accept: "application/vnd.tosslab.jandi-v2+json" } : {},
          redirect: "follow",
        });
      } catch (e: any) {
        const c = e?.cause;
        errors.push(`${auth ? "auth" : "noauth"}: ${e?.message}${c ? ` (${c.code || ""} ${c.message || c})` : ""}`);
        continue;
      }
      if (res.ok) return { buf: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get("content-type") };
      errors.push(`${auth ? "auth" : "noauth"}: HTTP ${res.status} ${res.headers.get("content-type") || ""}`);
    }
    throw new JandiError(`파일 다운로드 실패 — ${errors.join(" / ")} — url host: ${new URL(fileUrl).host}`);
  }

  /** 계정의 팀 목록을 가져와 사용할 팀을 정한다. JANDI_TEAM 에 팀 이름이나 도메인 일부를 넣으면 그 팀을 고른다. */
  async selectTeam() {
    if (this.teamId) return;
    const me = await this.request<any>("GET", "account-api/v1/me", { v: 1 });
    const teams: any[] = me?.memberships || [];
    if (!teams.length) throw new JandiError("이 계정에 속한 잔디 팀을 찾지 못했습니다.");
    const want = (process.env.JANDI_TEAM || "").trim().toLowerCase();
    const team =
      (want && teams.find((t) => `${t.name} ${t.t_domain || t.domain || ""} ${t.teamId}`.toLowerCase().includes(want))) ||
      teams[0];
    this.teamId = team.teamId;
    this.memberId = team.memberId || team.id;
    this.teamName = team.name;
    return teams;
  }
}
