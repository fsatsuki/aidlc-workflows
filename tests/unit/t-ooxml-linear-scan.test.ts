// covers: file:tools/aidlc-ooxml.ts, function:docxText, function:xlsxText
//
// The Word and Excel readers walk each XML part forward once. They used to
// search for a closing tag with a regular expression from every start tag, so
// a part whose start tags are never closed (`<a`, `<row>`, `<si>` repeated)
// took time with the square of its length, and a few hundred KB of it held a
// run for minutes (issue #4298). This pins that a part of 64,000 such tags is
// read in under a second, and that the walk reads every other part as the
// regular expressions did: the reference below is the old readers, kept as
// they were, and is compared on the fixtures and on seeded random small inputs.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FIXTURES_DIR } from "../harness/fixtures.ts";
import { docxText, readParts, table, xlsxText } from "../../core/tools/aidlc-ooxml.ts";

// --- reference: the readers before the forward walk ---------------------------
function decode(text: string): string {
  return text.replace(/&(lt|gt|quot|apos|amp|#x[0-9a-fA-F]+|#[0-9]+);/g, (whole, name: string) => {
    if (name === "lt") return "<";
    if (name === "gt") return ">";
    if (name === "quot") return '"';
    if (name === "apos") return "'";
    if (name === "amp") return "&";
    const code = name.startsWith("#x") ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
    return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

function attr(attrs: string, name: string): string | undefined {
  const m = new RegExp(`(?:^|\\s)(?:[\\w.-]+:)?${name}\\s*=\\s*"([^"]*)"`).exec(attrs);
  return m ? decode(m[1]) : undefined;
}

// mc:AlternateContent carries the same content twice (Choice, then Fallback): only the Choice is read.
function refDropFallbacks(xml: string): string {
  return xml.replace(/<(?:[\w.-]+:)?Fallback\b[\s\S]*?<\/(?:[\w.-]+:)?Fallback>/g, "");
}
/** A Word document's text: paragraphs as lines, tables as Markdown tables. */
function refDocxText(parts: Map<string, string>): string {
  const xml = parts.get("word/document.xml");
  if (xml === undefined) throw new Error("it has no document part");
  const out: string[] = [];
  let para = "";
  let inText = false;
  let depth = 0;
  let rows: string[][] = [];
  let row: string[] = [];
  let cellParas: string[] = [];
  for (const m of refDropFallbacks(xml).matchAll(/<(\/?)(?:[\w.-]+:)?([\w.-]+)\b[^>]*?(\/?)>|([^<]+)/g)) {
    const [, closing, name, selfClosing, text] = m;
    if (text !== undefined) {
      if (inText) para += decode(text);
      continue;
    }
    if (name === "t") inText = closing !== "/" && selfClosing !== "/";
    else if (name === "tab" && closing !== "/") para += "\t";
    else if ((name === "br" || name === "cr") && closing !== "/") para += "\n";
    else if (name === "p" && closing === "/") {
      if (depth > 0) cellParas.push(para);
      else out.push(para);
      para = "";
    } else if (name === "p" && selfClosing === "/") {
      if (depth === 0) out.push("");
    } else if (name === "tbl") {
      if (closing !== "/") {
        depth++;
        if (depth === 1) rows = [];
      } else if (--depth === 0) {
        out.push(...table(rows), "");
      }
    } else if (name === "tr" && depth === 1) {
      if (closing !== "/") row = [];
      else rows.push(row);
    } else if (name === "tc" && depth === 1) {
      if (closing !== "/") cellParas = [];
      else row.push(cellParas.join("\n"));
    }
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function columnIndex(ref: string): number | null {
  const letters = /^([A-Za-z]+)/.exec(ref)?.[1];
  if (letters === undefined) return null;
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function runsText(xml: string): string {
  return [...xml.replace(/<(?:[\w.-]+:)?rPh\b[\s\S]*?<\/(?:[\w.-]+:)?rPh>/g, "")
    .matchAll(/<(?:[\w.-]+:)?t(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w.-]+:)?t>/g)]
    .map((t) => decode(t[1])).join("");
}

/** An Excel workbook's text: each sheet, in workbook order, as a "## <name>" section and a Markdown table. */
function refXlsxText(parts: Map<string, string>): string {
  const workbook = parts.get("xl/workbook.xml");
  if (workbook === undefined) throw new Error("it has no workbook part");
  const rels = new Map<string, string>();
  for (const m of (parts.get("xl/_rels/workbook.xml.rels") ?? "").matchAll(/<(?:[\w.-]+:)?Relationship\b([^>]*)>/g)) {
    const id = attr(m[1], "Id");
    const target = attr(m[1], "Target");
    if (id !== undefined && target !== undefined) {
      rels.set(id, target.startsWith("/") ? target.slice(1) : `xl/${target.replace(/^\.\//, "")}`);
    }
  }
  const shared = [...(parts.get("xl/sharedStrings.xml") ?? "").matchAll(/<(?:[\w.-]+:)?si\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?si>/g)]
    .map((si) => runsText(si[1]));
  const out: string[] = [];
  for (const m of workbook.matchAll(/<(?:[\w.-]+:)?sheet\b([^>]*?)\/?>/g)) {
    const name = attr(m[1], "name") ?? "Sheet";
    const path = rels.get(attr(m[1], "id") ?? "");
    const xml = path === undefined ? undefined : parts.get(path);
    if (xml === undefined) continue;
    const rows: string[][] = [];
    for (const r of xml.matchAll(/<(?:[\w.-]+:)?row\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:[\w.-]+:)?row>)/g)) {
      const cells: string[] = [];
      let next = 0;
      for (const c of (r[1] ?? "").matchAll(/<(?:[\w.-]+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[\w.-]+:)?c>)/g)) {
        const at = columnIndex(attr(c[1], "r") ?? "") ?? next;
        const body = c[2] ?? "";
        const type = attr(c[1], "t");
        const v = /<(?:[\w.-]+:)?v>([\s\S]*?)<\/(?:[\w.-]+:)?v>/.exec(body)?.[1];
        const value = type === "s" && v !== undefined
          ? (shared[Number(v)] ?? "")
          : type === "inlineStr"
          ? runsText(body)
          : type === "b" && v !== undefined
          ? (v.trim() === "1" ? "TRUE" : "FALSE")
          : decode(v ?? "");
        while (cells.length < at) cells.push("");
        cells[at] = value;
        next = at + 1;
      }
      while (cells.length > 0 && cells[cells.length - 1] === "") cells.pop();
      if (cells.length > 0) rows.push(cells);
    }
    out.push(`## ${name}`, "", ...table(rows), "");
  }
  return out.join("\n").trim();
}

// --- tests ---------------------------------------------------------------------

function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function pieces(rand: () => number, alphabet: string[], max: number): string {
  let out = "";
  for (let n = Math.floor(rand() * max); n > 0; n--) out += alphabet[Math.floor(rand() * alphabet.length)];
  return out;
}

const WORD_ALPHABET = [
  "<w:p>", "</w:p>", "<w:p/>", "<w:r>", "</w:r>", "<w:t>", "</w:t>", "<w:t/>", "<w:tab/>", "<w:br/>", "<w:tbl>",
  "</w:tbl>", "<w:tr>", "</w:tr>", "<w:tc>", "</w:tc>", "<mc:Fallback>", "</mc:Fallback>", "<Fallback x='1'>",
  "<mc:Fallback", "<a", "<", ">", "/>", "</", "<-", "<a-->", "<x:y:z>", "<w:t -->", "<!-- c -->", "<?xml v?>",
  "hi", " ", "&amp;", "&#x41;", "a/", "\n", "<w:p <w:t>", "<w:t\n>", "<br /cr>",
];
const SST_ALPHABET = [
  "<si>", "</si>", "<si/>", "<x:si>", "</x:si>", "<t>", "</t>", "<t xml:space='preserve'>", "<x:t>", "</x:t>",
  "<t/>", "<t />", "<tab>", "<rPh>", "</rPh>", "<x:rPh sb='0'>", "<rPh", "<si", "<t", "<", ">", "hi", "&lt;", " ", "<r>",
];
const SHEET_ALPHABET = [
  "<row>", "<row r=\"1\">", "</row>", "<row/>", "<row r=\"2\" />", "<x:row>", "</x:row>", "<c r=\"A1\" t=\"s\">",
  "<c r=\"B1\" t=\"inlineStr\">", "<c r=\"C1\" t=\"b\">", "<c r=\"D1\">", "<c>", "</c>", "<c r=\"E1\"/>", "<c/>",
  "<c:x>", "<x:c r=\"F2\">", "</x:c>", "<v>", "</v>", "<v>0</v>", "<v>1</v>", "<x:v>", "</x:v>", "<is>", "</is>",
  "<t>", "</t>", "ab", "<row", "<c", "<v", "<", ">", "/>", " ",
];
const REL_ALPHABET = [
  "<Relationship Id=\"rId1\" Target=\"worksheets/sheet1.xml\"/>", "<Relationship Id=\"rId2\" Target=\"/xl/s2.xml\">",
  "<x:Relationship Id=\"rId3\" Target=\"s3.xml\"", "<Relationship", "<", ">", "/>", " ", "Id=\"rId1\"", "<RelationshipX>",
];
const BOOK_ALPHABET = [
  "<sheets>", "<sheet name=\"S\" sheetId=\"1\" r:id=\"rId1\"/>", "<sheet name=\"T\" r:id=\"rId2\">", "<x:sheet name=\"U\" r:id=\"rId3\" />",
  "<sheet", "<sheetData>", "<", ">", "/>", " ",
];

function xlsxParts(rand: () => number): Map<string, string> {
  return new Map([
    ["xl/workbook.xml", pieces(rand, BOOK_ALPHABET, 12)],
    ["xl/_rels/workbook.xml.rels", pieces(rand, REL_ALPHABET, 12)],
    ["xl/sharedStrings.xml", pieces(rand, SST_ALPHABET, 30)],
    ["xl/worksheets/sheet1.xml", pieces(rand, SHEET_ALPHABET, 40)],
    ["xl/s2.xml", pieces(rand, SHEET_ALPHABET, 40)],
    ["xl/worksheets/s3.xml", pieces(rand, SHEET_ALPHABET, 40)],
  ]);
}

function fixtureParts(name: string, keep: (n: string) => boolean): Map<string, string> {
  return readParts(readFileSync(join(FIXTURES_DIR, "documents", name)), keep);
}

describe("the forward walk reads a part as the regular expressions did", () => {
  test("the fixture documents read the same", () => {
    const doc = fixtureParts("spec.docx", (n) => n === "word/document.xml");
    expect(docxText(doc)).toBe(refDocxText(doc));
    for (const name of ["mapping.xlsx", "mapping-streamed.xlsx"]) {
      const book = fixtureParts(name, (n) => n.startsWith("xl/"));
      expect(xlsxText(book)).toBe(refXlsxText(book));
    }
  });

  test("seeded random Word parts read the same", () => {
    const rand = seeded(4298);
    let nonEmpty = 0;
    for (let i = 0; i < 6000; i++) {
      const parts = new Map([["word/document.xml", pieces(rand, WORD_ALPHABET, 40)]]);
      const want = refDocxText(parts);
      expect(docxText(parts)).toBe(want);
      if (want !== "") nonEmpty++;
    }
    expect(nonEmpty).toBeGreaterThan(500);
  });

  test("seeded random Excel parts read the same", () => {
    const rand = seeded(42980);
    let nonEmpty = 0;
    for (let i = 0; i < 30000; i++) {
      const parts = xlsxParts(rand);
      const want = refXlsxText(parts);
      expect(xlsxText(parts)).toBe(want);
      if (want.includes("|")) nonEmpty++;
    }
    expect(nonEmpty).toBeGreaterThan(100);
  });
});

const K = 64_000;
const BOOK = "<workbook><sheets><sheet name=\"S\" r:id=\"rId1\"/></sheets></workbook>";
const RELS = "<Relationships><Relationship Id=\"rId1\" Target=\"worksheets/sheet1.xml\"/></Relationships>";
const SHEET = "<worksheet><sheetData><row r=\"1\"><c r=\"A1\" t=\"inlineStr\"><is><t>hi</t></is></c></row></sheetData></worksheet>";

function book(over: Record<string, string>): Map<string, string> {
  return new Map(Object.entries({
    "xl/workbook.xml": BOOK,
    "xl/_rels/workbook.xml.rels": RELS,
    "xl/sharedStrings.xml": "<sst><si><t>x</t></si></sst>",
    "xl/worksheets/sheet1.xml": SHEET,
    ...over,
  }));
}

function seconds(run: () => unknown): number {
  const t0 = performance.now();
  run();
  return (performance.now() - t0) / 1000;
}

describe("a part of 64,000 unclosed tags is read in under a second", () => {
  const word = (body: string) => () => docxText(new Map([["word/document.xml", `<w:document><w:body><w:p><w:r><w:t>hi</w:t></w:r></w:p>${body}`]]));
  const excel = (over: Record<string, string>) => () => xlsxText(book(over));
  const cases: [string, () => unknown][] = [
    ["docx: <a", word("<a".repeat(K))],
    ["docx: <mc:Fallback", word("<mc:Fallback>".repeat(K))],
    ["docx: <mc:Fallback with no >", word("<mc:Fallback".repeat(K))],
    ["xlsx: <Relationship", excel({ "xl/_rels/workbook.xml.rels": "<Relationship".repeat(K) })],
    ["xlsx: <sheet", excel({ "xl/workbook.xml": "<sheet".repeat(K) })],
    ["xlsx: <rPh>", excel({ "xl/sharedStrings.xml": `<sst><si>${"<rPh>".repeat(K)}</si></sst>` })],
    ["xlsx: <row>", excel({ "xl/worksheets/sheet1.xml": `<worksheet><sheetData>${"<row>".repeat(K)}` })],
    ["xlsx: <si>", excel({ "xl/sharedStrings.xml": `<sst>${"<si>".repeat(K)}` })],
    ["xlsx: <t>", excel({ "xl/sharedStrings.xml": `<sst><si>${"<t>".repeat(K)}</si></sst>` })],
    ["xlsx: <c> in an unclosed row", excel({ "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1">${"<c>".repeat(K)}` })],
    ["xlsx: <c> in a closed row", excel({ "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1">${"<c>".repeat(K)}</row></sheetData></worksheet>` })],
    ["xlsx: <v> in a cell", excel({ "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1"><c r="A1">${"<v>".repeat(K)}</c></row></sheetData></worksheet>` })],
    ["xlsx: <row .. with no >", excel({ "xl/worksheets/sheet1.xml": `<worksheet><sheetData>${"<row ".repeat(K)}` })],
  ];
  for (const [name, run] of cases) {
    test(name, () => {
      expect(seconds(run)).toBeLessThan(1);
    });
  }
});
