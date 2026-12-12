// 잔디 첨부파일에서 텍스트를 뽑아 Markdown으로 만든다.
import JSZip from "jszip";

export type Extracted = { markdown: string; kind: string; note?: string };

const TEXT_EXT = new Set(["txt", "md", "csv", "tsv", "json", "log", "html", "htm", "xml", "yaml", "yml"]);

function decodeXml(s: string) {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, "&");
}

async function pdf(buf: Buffer): Promise<Extracted> {
  const pdfjs: any = await import("pdfjs-dist/legacy/build/pdf.mjs");
  // 워커 없이 같은 스레드에서 돌리기 (번들 한 파일로 배포하기 위해)
  if (!(globalThis as any).pdfjsWorker) {
    (globalThis as any).pdfjsWorker = await import("pdfjs-dist/legacy/build/pdf.worker.mjs");
  }
  const { CMAPS } = await import("./cmaps.js");
  class EmbeddedCMapReaderFactory {
    constructor(_: any) {}
    async fetch({ name }: { name: string }) {
      const b64 = CMAPS[name];
      if (!b64) throw new Error(`CMap 없음: ${name}`);
      return { cMapData: new Uint8Array(Buffer.from(b64, "base64")), isCompressed: true };
    }
  }
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(buf),
    CMapReaderFactory: EmbeddedCMapReaderFactory,
    cMapUrl: "embedded://",
    cMapPacked: true,
    useWorkerFetch: false,
    disableFontFace: true,
    isEvalSupported: false,
    useSystemFonts: false,
    verbosity: 0,
  }).promise;
  const pages: string[] = [];
  let chars = 0;
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const tc = await page.getTextContent();
    let line = "";
    const lines: string[] = [];
    for (const it of tc.items as any[]) {
      if (typeof it.str !== "string") continue;
      line += it.str;
      if (it.hasEOL) {
        lines.push(line);
        line = "";
      }
    }
    if (line) lines.push(line);
    const t = lines.join("\n").replace(/[ \t]+\n/g, "\n").trim();
    chars += t.replace(/\s/g, "").length;
    pages.push(`### ${i}쪽\n\n${t}`);
    page.cleanup();
  }
  const n = doc.numPages;
  await doc.destroy();
  return {
    markdown: pages.join("\n\n"),
    kind: "pdf",
    note: chars < 5 * n ? "글자가 거의 없어요. 스캔본이나 이미지 위주 PDF라 텍스트로 읽을 수 없는 부분이 많습니다." : undefined,
  };
}

async function docx(buf: Buffer): Promise<Extracted> {
  const mammoth: any = await import("mammoth");
  const m = mammoth.default || mammoth;
  // 표 구조를 살리려고 HTML로 받은 뒤 간단히 Markdown으로 바꾼다.
  const { value } = await m.convertToHtml({ buffer: buf });
  return { markdown: htmlToMd(value), kind: "docx" };
}

async function xlsx(buf: Buffer, ext: string): Promise<Extracted> {
  const mod: any = await import("read-excel-file/node");
  const readXlsx = mod.default || mod;
  const sheets: { sheet: string; data: any[][] }[] = await readXlsx(buf);
  const fmt = (v: any) => (v instanceof Date ? v.toISOString().slice(0, 10) : v);
  const parts = sheets.map(({ sheet, data }) => {
    const rows = data.filter((r) => r.some((c) => c !== null && c !== "")).map((r) => r.map(fmt));
    const trimmed = rows.slice(0, 500);
    return `### 시트: ${sheet}${rows.length > 500 ? " (앞 500행만)" : ""}\n\n${mdTable(trimmed)}`;
  });
  return { markdown: parts.join("\n\n"), kind: ext };
}

async function pptx(buf: Buffer): Promise<Extracted> {
  const zip = await JSZip.loadAsync(buf);
  const slides = Object.keys(zip.files)
    .filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f))
    .sort((a, b) => Number(a.match(/\d+/)![0]) - Number(b.match(/\d+/)![0]));
  const out: string[] = [];
  for (const [i, f] of slides.entries()) {
    const xml = await zip.file(f)!.async("string");
    const paras = xml
      .split(/<\/a:p>/)
      .map((p) => decodeXml((p.match(/<a:t>([^<]*)<\/a:t>/g) || []).map((t) => t.replace(/<\/?a:t>/g, "")).join("")))
      .filter((s) => s.trim());
    out.push(`### 슬라이드 ${i + 1}\n\n${paras.join("\n")}`);
  }
  return { markdown: out.join("\n\n"), kind: "pptx" };
}

async function hwpx(buf: Buffer): Promise<Extracted> {
  const zip = await JSZip.loadAsync(buf);
  const sections = Object.keys(zip.files)
    .filter((f) => /^Contents\/section\d+\.xml$/i.test(f))
    .sort();
  const out: string[] = [];
  for (const f of sections) {
    const xml = await zip.file(f)!.async("string");
    const paras = xml
      .split(/<\/hp:p>/)
      .map((p) => decodeXml((p.match(/<hp:t[^>]*>([^<]*)<\/hp:t>/g) || []).map((t) => t.replace(/<[^>]+>/g, "")).join("")))
      .filter((s) => s.trim());
    out.push(paras.join("\n\n"));
  }
  return { markdown: out.join("\n\n"), kind: "hwpx" };
}

function mdTable(rows: any[][]) {
  if (!rows.length) return "(빈 시트)";
  const w = Math.max(...rows.map((r) => r.length));
  const cell = (v: any) => String(v ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");
  const line = (r: any[]) => "| " + Array.from({ length: w }, (_, i) => cell(r[i])).join(" | ") + " |";
  return [line(rows[0]), "| " + Array(w).fill("---").join(" | ") + " |", ...rows.slice(1).map(line)].join("\n");
}

export function htmlToMd(html: string) {
  let s = html;
  s = s.replace(/<table[\s\S]*?<\/table>/g, (t) => {
    const rows = [...t.matchAll(/<tr[\s\S]*?<\/tr>/g)].map((r) =>
      [...r[0].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g)].map((c) => decodeXml(c[1].replace(/<[^>]+>/g, " ").trim())),
    );
    return "\n\n" + mdTable(rows) + "\n\n";
  });
  s = s
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/g, (_, n, t) => `\n\n${"#".repeat(Number(n) + 1)} ${t}\n\n`)
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/g, "\n- $1")
    .replace(/<(strong|b)>([\s\S]*?)<\/\1>/g, "**$2**")
    .replace(/<br\s*\/?>/g, "\n")
    .replace(/<\/p>/g, "\n\n")
    .replace(/<[^>]+>/g, "");
  return decodeXml(s).replace(/\n{3,}/g, "\n\n").trim();
}

export async function extract(buf: Buffer, fileName: string): Promise<Extracted> {
  const ext = (fileName.split(".").pop() || "").toLowerCase();
  if (TEXT_EXT.has(ext)) {
    const t = buf.toString("utf8");
    return { markdown: ext === "html" || ext === "htm" ? htmlToMd(t) : t, kind: ext };
  }
  if (ext === "pdf") return pdf(buf);
  if (ext === "docx") return docx(buf);
  if (["xlsx", "xlsm"].includes(ext)) return xlsx(buf, ext);
  if (ext === "pptx") return pptx(buf);
  if (ext === "hwpx") return hwpx(buf);
  if (ext === "hwp")
    return {
      markdown: "",
      kind: "hwp",
      note: "한글(.hwp) 구형 형식은 아직 읽지 못해요. 한글에서 .hwpx 나 PDF로 저장해 올리면 읽을 수 있어요.",
    };
  if (["doc", "ppt", "xls"].includes(ext))
    return { markdown: "", kind: ext, note: `구형 오피스(.${ext}) 형식은 아직 읽지 못해요. .${ext}x 나 PDF로 변환이 필요해요.` };
  return { markdown: "", kind: ext || "unknown", note: `.${ext} 형식은 텍스트로 읽을 수 없어요.` };
}
