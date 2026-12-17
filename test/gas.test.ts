import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const code = readFileSync(new URL("../gas/Code.js", import.meta.url), "utf8");
const ctx: any = {};
vm.runInNewContext("const PROD_FORM_ID = 'PROD_F'; const PROD_SHEET_ID = 'PROD_S';\n" + code + `
this.f = {
  budgetRows, rewriteSumifs, switchSumifsToColA, shouldSync, columnFormula,
  isPlaceholder, normalizeChoice, diffChoices, collapseAliases,
  aggFormulas, ensureAggSheet, syncTarget, resolveItem, resolvePage, parseBlocks,
  periodicSync, sync, onBudgetChange, installSyncTrigger, onOpen, prepareRehearsal, rehearseSync, endRehearsal, cleanupProps,
  fixSums, autofillSheet, getJsonProp, setJsonProp, step1_createTestForm, populateFormChoices,
  addMiniBlock, fillItemRow, renameChoiceRows, renameHouseRows,
  migrate, step2_migrateCopy, migrateProduction, step5_prepare,
};
`, ctx);
const F = ctx.f;
const { budgetRows, rewriteSumifs, shouldSync, columnFormula } = F;

function letLambdaIds(formula: string) {
  const ids: string[] = [];
  for (let i = 0; i < formula.length; i++) {
    if (formula[i] === '"') {
      i++;
      while (i < formula.length) {
        if (formula[i] === '"') {
          if (formula[i + 1] === '"') i += 2;
          else break;
        } else i++;
      }
      continue;
    }
    const isLambda = formula.startsWith("LAMBDA(", i);
    const isLet = formula.startsWith("LET(", i);
    if (!isLambda && !isLet) continue;
    const open = i + (isLambda ? 6 : 3);
    const args: string[] = [];
    let depth = 1, cur = "", inStr = false;
    for (let j = open + 1; j < formula.length; j++) {
      const ch = formula[j];
      if (inStr) {
        cur += ch;
        if (ch === '"') {
          if (formula[j + 1] === '"') cur += formula[++j];
          else inStr = false;
        }
        continue;
      }
      if (ch === '"') { inStr = true; cur += ch; continue; }
      if (ch === "(") { depth++; cur += ch; continue; }
      if (ch === ")") {
        depth--;
        if (depth === 0) { args.push(cur); break; }
        cur += ch;
        continue;
      }
      if (ch === "," && depth === 1) { args.push(cur); cur = ""; continue; }
      cur += ch;
    }
    if (isLambda) ids.push(args[0].trim());
    else for (let k = 0; k < args.length - 1; k += 2) ids.push(args[k].trim());
  }
  return ids;
}

function assertLegalSheetIds(formula: string) {
  const ids = letLambdaIds(formula);
  assert.ok(ids.length > 0, "expected LET/LAMBDA identifiers in " + formula.slice(0, 120));
  for (const id of ids) {
    assert.ok(/^[A-Za-z_][A-Za-z0-9_]*$/.test(id), `not a simple identifier: ${id}`);
    assert.ok(!/^[A-Za-z]{1,3}\d+$/.test(id), `A1-like identifier: ${id}`);
    assert.ok(!/^[Rr]\d*([Cc]\d*)?$/.test(id), `R1C1-like identifier: ${id}`);
  }
}

// ---------- 既存テスト ----------

test("budgetRows: 集計式のある行だけ、A 列が空ならブロック見出しを予算名に", () => {
  const values = [
    ["", "26年度後期マイプロ_映画交流会", ""],
    ["", "予算項目", "予算額"],
    ["", "映画交流会", "¥1,000"],
    ["", "合計", "¥1,000"],
    ["", "クラブA", ""],
    ["", "予算項目", "予算額"],
    ["26年度後期クラブA", "活動支援金", "¥2,000"],
  ];
  const pc = "=SUMIFS('プロセスチェックシート'!C103:C103)";
  const formulas = [["", "", ""], ["", "", ""], ["", "", pc], ["", "", "=SUM(C3)"], ["", "", ""], ["", "", ""], ["", "", pc]];
  assert.deepEqual(JSON.parse(JSON.stringify(budgetRows(values, formulas))), [
    ["26年度後期マイプロ_映画交流会", "映画交流会"],
    ["26年度後期クラブA", "活動支援金"],
  ]);
});

test("rewriteSumifs: 名前列と項目列だけを集計用の列に差し替える", () => {
  const P = "'プロセスチェックシート'!";
  const f = `=SUMIFS(${P}C103:C103,${P}C22:C22,R[0]C1,${P}C26:C26,R[0]C2,${P}C88:C88,TRUE)`;
  assert.equal(rewriteSumifs(f, [20, 22, 35, 55], 112, 113),
    `=SUMIFS(${P}C103:C103,${P}C112:C112,R[0]C1,${P}C113:C113,R[0]C2,${P}C88:C88,TRUE)`);
  assert.equal(rewriteSumifs(`=SUMIFS(${P}C103:C103,${P}C55:C55,R[-2]C2,${P}C89:C89,TRUE)`, [55], 112, 113),
    `=SUMIFS(${P}C103:C103,${P}C112:C112,R[-2]C2,${P}C89:C89,TRUE)`);
  assert.equal(rewriteSumifs(`=SUMIFS(${P}C81:C81,${P}C11:C11,R[0]C1)`, [22], 112, 113), null);
});

test("shouldSync: 予算タブの編集と行・タブの変更だけ", () => {
  assert.equal(shouldSync("EDIT", "26年度後期委員会別予算"), true);
  assert.equal(shouldSync("EDIT", "26年度ハウス予算"), true);
  assert.equal(shouldSync("EDIT", "プロセスチェックシート"), false);
  assert.equal(shouldSync("FORMAT", "26年度後期クラブ別予算"), false);
  assert.equal(shouldSync("REMOVE_ROW", "どこでも"), true);
  assert.equal(shouldSync("OTHER", "どこでも"), true);
});

test("columnFormula: 同じ列で最も多い正しい式を手本にする", () => {
  const P = "'プロセスチェックシート'!";
  const ok = `=SUMIFS(${P}C103:C103,${P}C112:C112,R[0]C1,${P}C113:C113,R[0]C2,${P}C89:C89,TRUE)`;
  const bad = `=SUMIFS(${P}C81:C81,${P}C11:C11,R[0]C1,${P}C15:C15,R[0]C2,${P}C89:C89,TRUE)`;
  assert.equal(columnFormula(["", ok, "=SUM(F3)", ok, bad], 112), ok);
  assert.equal(columnFormula([ok, bad], 112), null);
  const other = ok.replace("R[0]C1", "R[-2]C2");
  assert.equal(columnFormula([ok, ok, other, other], 112), null);
});

// ---------- 純粋関数(新規) ----------

test("diffChoices: 追加・削除・その場の名前変更・並び替えでの誤検知なし", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(F.diffChoices(["A", "B"], ["A", "B", "C"]))), { renames: [], deletes: [], adds: ["C"] });
  assert.deepEqual(JSON.parse(JSON.stringify(F.diffChoices(["A", "B", "C"], ["A", "C"]))), { renames: [], deletes: ["B"], adds: [] });
  assert.deepEqual(JSON.parse(JSON.stringify(F.diffChoices(["A", "B", "C"], ["A", "B2", "C"]))), { renames: [["B", "B2"]], deletes: [], adds: [] });
  assert.deepEqual(JSON.parse(JSON.stringify(F.diffChoices(["A", "B", "C"], ["C", "A", "B"]))), { renames: [], deletes: [], adds: [] });
  // 並び替え + 末尾の項目の名前変更を同時に
  assert.deepEqual(JSON.parse(JSON.stringify(F.diffChoices(["A", "B", "C", "D"], ["B", "A", "C", "D2"]))),
    { renames: [["D", "D2"]], deletes: [], adds: [] });
});

test("normalizeChoice: 全角/半角の区切りと、｜ が無い場合の既定項目、プレースホルダ除外", () => {
  assert.equal(F.normalizeChoice("委員会予算", " 26年度後期委員会A | 活動支援金 "), "26年度後期委員会A｜活動支援金");
  assert.equal(F.normalizeChoice("委員会予算", "27年度前期新委員会"), "27年度前期新委員会｜活動支援金");
  assert.equal(F.normalizeChoice("マイプロジェクト予算", "27年度前期マイプロ_読書会"), "27年度前期マイプロ_読書会｜読書会");
  assert.equal(F.normalizeChoice("クラブ予算", "27年度前期club_ランニング"), "27年度前期club_ランニング｜ランニング");
  assert.equal(F.normalizeChoice("マイプロジェクト予算", "27年度前期マイプロ_"), "27年度前期マイプロ_｜27年度前期マイプロ_");
  for (const v of ["選択肢 3", "Option 2", "選択肢3", "option2"]) assert.equal(F.isPlaceholder(v), true, v);
  for (const v of ["活動支援金", "選択肢A"]) assert.equal(F.isPlaceholder(v), false, v);
});

test("collapseAliases: 推移的な改名をまとめ、恒等を消す(ハウス名・項目のワイルドカードも)", () => {
  const concrete = F.collapseAliases([
    { kind: "委員会予算", sinceRow: 10, fromB: "A", fromI: "x", toB: "B", toI: "x" },
    { kind: "委員会予算", sinceRow: 20, fromB: "B", fromI: "x", toB: "C", toI: "x" },
    { kind: "委員会予算", sinceRow: 5, fromB: "Z", fromI: "z", toB: "Z", toI: "z" },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(concrete)), [
    { kind: "委員会予算", sinceRow: 10, fromB: "A", fromI: "x", toB: "C", toI: "x" },
    { kind: "委員会予算", sinceRow: 20, fromB: "B", fromI: "x", toB: "C", toI: "x" },
  ]);
  const house = F.collapseAliases([
    { kind: "ハウス予算", sinceRow: 3, fromB: "H1", fromI: "*", toB: "H2", toI: "*" },
    { kind: "ハウス予算", sinceRow: 7, fromB: "H2", fromI: "*", toB: "H3", toI: "*" },
    { kind: "ハウス予算", sinceRow: 9, fromB: "*", fromI: "I1", toB: "*", toI: "I2" },
  ]);
  const asJson = JSON.stringify(house);
  assert.ok(house.some((a: any) => a.fromB === "H1" && a.toB === "H3" && a.fromI === "*" && a.toI === "*"));
  assert.ok(house.some((a: any) => a.fromB === "H2" && a.toB === "H3"));
  assert.ok(house.some((a: any) => a.fromB === "*" && a.fromI === "I1" && a.toI === "I2"));
  assert.ok(!asJson.includes('"toB":"H2"'));
});

test("ensureAggSheet: 動的な行数拡張・A4 の上限更新・sinceRow 付き別名を DH4/DI4 に反映", () => {
  const env = setupEnv();
  const resp = makeRespSheet();
  env.addSheet(resp);
  resp.maxRows = 5000;
  const pc = makePCSheet();
  pc.maxRows = 1000;
  env.addSheet(pc);
  const ss = new MockSpreadsheet("SS", [resp, pc]);
  const aliases = [
    { kind: "委員会予算", sinceRow: 123, fromB: "旧委", fromI: "旧項", toB: "新委", toI: "新項" },
    { kind: "ハウス予算", sinceRow: 50, fromB: "旧H", fromI: "*", toB: "新H", toI: "*" },
    { kind: "ハウス予算", sinceRow: 60, fromB: "*", fromI: "旧I", toB: "*", toI: "新I" },
  ];
  const targetRow = F.ensureAggSheet(ss, aliases);
  assert.equal(targetRow, 5000);
  assert.ok(pc.getMaxRows() >= 5001);
  assert.equal(pc.getRange("A4").getFormula(), "=ARRAYFORMULA('フォームの回答'!A3:G5000)");
  const dh = pc.getRange(4, 2).getFormula();
  const di = pc.getRange(4, 3).getFormula();
  assert.ok(dh.includes("'フォームの回答'!A3:G5000"), dh);
  assert.ok(di.includes("'フォームの回答'!A3:G5000"), di);
  assert.ok(dh.includes("ROW(row_v)>=123"), dh);
  assert.ok(dh.includes('b_raw="旧委"'), dh);
  assert.ok(dh.includes('i_raw="旧項"'), dh);
  assert.ok(dh.includes('"新委"'), dh);
  assert.ok(dh.includes('ROW(row_v)>=50'), dh);
  assert.ok(dh.includes('"新H"'), dh);
  assert.ok(di.includes('ROW(row_v)>=60'), di);
  assert.ok(di.includes('i_raw="旧I"'), di);
  assert.ok(di.includes('"新I"'), di);
  assertLegalSheetIds(dh);
  assertLegalSheetIds(di);
  const balanced = (x: string) => {
    let d = 0;
    for (const ch of x.replace(/"(?:[^"]|"")*"/g, '""')) { if (ch === "(") d++; else if (ch === ")") d--; if (d < 0) return false; }
    return d === 0;
  };
  assert.equal(balanced(dh), true, dh);
  assert.equal(balanced(di), true, di);
  // 変更が無ければ再実行しても式は同じ
  const dh2 = pc.getRange(4, 2).getFormula();
  F.ensureAggSheet(ss, aliases);
  assert.equal(pc.getRange(4, 2).getFormula(), dh2);
});

// ---------- テスト用の軽量 GAS モック ----------

const ItemType = { PAGE_BREAK: "PAGE_BREAK", MULTIPLE_CHOICE: "MULTIPLE_CHOICE", LIST: "LIST", TEXT: "TEXT", DATE: "DATE", FILE_UPLOAD: "FILE_UPLOAD", CHECKBOX: "CHECKBOX" };
const PageNavigationType = { GO_TO_PAGE: "GO_TO_PAGE", CONTINUE: "CONTINUE", SUBMIT: "SUBMIT", PREVIOUS: "PREVIOUS" };

function colLetter(n: number) {
  let s = "";
  while (n > 0) { n--; s = String.fromCharCode(65 + (n % 26)) + s; n = Math.floor(n / 26); }
  return s;
}
function cellEmpty(c: any) { return !c || ((c.v === "" || c.v == null) && !c.f); }

class MockSheet {
  name: string;
  id: string;
  hidden = false;
  maxRows: number;
  maxColumns: number;
  rows = new Map<number, Map<number, any>>();
  metas: any[] = [];
  filter: any = null;
  formUrl: string | null = null;
  writes = 0;
  constructor(name: string, opts: any = {}) {
    this.name = name;
    this.id = opts.id || `sheet-${name}`;
    this.maxRows = opts.maxRows || 1000;
    this.maxColumns = opts.maxColumns || 26;
  }
  getName() { return this.name; }
  getId() { return this.id; }
  isSheetHidden() { return this.hidden; }
  getMaxRows() { return this.maxRows; }
  getMaxColumns() { return this.maxColumns; }
  getFilter() { return this.filter; }
  getFormUrl() { return this.formUrl; }
  cell(r: number, c: number) {
    let row = this.rows.get(r);
    if (!row) { row = new Map(); this.rows.set(r, row); }
    let cl = row.get(c);
    if (!cl) { cl = { v: "", f: null }; row.set(c, cl); }
    return cl;
  }
  peek(r: number, c: number) { const row = this.rows.get(r); return row ? row.get(c) : undefined; }
  getLastRow() {
    let max = 0;
    for (const [r, cols] of this.rows) {
      for (const c of cols.values()) if (!cellEmpty(c)) { if (r > max) max = r; break; }
    }
    return max;
  }
  getLastColumn() {
    let max = 0;
    for (const cols of this.rows.values()) for (const [c, cl] of cols) if (!cellEmpty(cl) && c > max) max = c;
    return max;
  }
  getRange(...args: any[]) {
    let row: number, col: number, numRows: number, numCols: number;
    if (typeof args[0] === "string") {
      const a1 = args[0].trim();
      const rowRange = a1.match(/^(\d+):(\d+)$/);
      if (rowRange) {
        row = Number(rowRange[1]); col = 1; numRows = Number(rowRange[2]) - row + 1; numCols = this.maxColumns;
      } else {
        const m = a1.match(/^([A-Z]+)(\d+)$/);
        if (!m) throw new Error("bad A1: " + a1);
        col = colNum(m[1]); row = Number(m[2]); numRows = 1; numCols = 1;
      }
    } else if (args.length === 2) {
      row = args[0]; col = args[1]; numRows = 1; numCols = 1;
    } else {
      row = args[0]; col = args[1]; numRows = args[2]; numCols = args[3];
    }
    return new MockRange(this, row, col, numRows || 1, numCols || 1);
  }
  insertRowsAfter(after: number, count: number) {
    this.writes++;
    const next = new Map<number, Map<number, any>>();
    for (const [r, cols] of this.rows) next.set(r > after ? r + count : r, cols);
    this.rows = next;
    for (const m of this.metas) if (m.row > after) m.row += count;
    this.maxRows += count;
  }
  insertRowAfter(r: number) { this.insertRowsAfter(r, 1); }
  insertRowsBefore(before: number, count: number) { this.insertRowsAfter(before - 1, count); }
  deleteRows(start: number, count: number) {
    this.writes++;
    const end = start + count - 1;
    const next = new Map<number, Map<number, any>>();
    for (const [r, cols] of this.rows) {
      if (r >= start && r <= end) continue;
      next.set(r > end ? r - count : r, cols);
    }
    this.rows = next;
    this.metas = this.metas.filter(m => !(m.row >= start && m.row <= end));
    for (const m of this.metas) if (m.row > end) m.row -= count;
    this.maxRows -= count;
  }
  deleteRow(r: number) { this.deleteRows(r, 1); }
  insertColumnsAfter(after: number, count: number) {
    this.writes++;
    for (const cols of this.rows.values()) {
      const next = new Map<number, any>();
      for (const [c, cl] of cols) next.set(c > after ? c + count : c, cl);
      cols.clear();
      for (const [c, cl] of next) cols.set(c, cl);
    }
    this.maxColumns += count;
  }
  addRowMeta(row: number, key: string, value: string) {
    this.writes++;
    const rec = { key, value: String(value), row, sheet: this };
    this.metas.push(rec);
    return rec;
  }
  createDeveloperMetadataFinder() {
    let key: string | null = null;
    let type: string | null = null;
    const sheet = this;
    const finder: any = {
      withKey(k: string) { key = k; return finder; },
      withLocationType(t: string) { type = t; return finder; },
      find() {
        return sheet.metas.filter(m => (!key || m.key === key) && (!type || type === "ROW")).map(rec => ({
          getKey: () => rec.key,
          getValue: () => rec.value,
          setValue: (v: any) => { sheet.writes++; rec.value = String(v); },
          remove: () => { sheet.writes++; const i = sheet.metas.indexOf(rec); if (i >= 0) sheet.metas.splice(i, 1); },
          getLocation: () => ({ getLocationType: () => "ROW", getRow: () => ({ getRow: () => rec.row }) }),
        }));
      },
    };
    return finder;
  }
  getDataRange() { return this.getRange(1, 1, Math.max(this.getLastRow(), 1), Math.max(this.getLastColumn(), 1)); }
}

function colNum(s: string) {
  let n = 0;
  for (const ch of s) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}

class MockRange {
  sheet: MockSheet;
  row: number;
  col: number;
  numRows: number;
  numCols: number;
  constructor(sheet: MockSheet, row: number, col: number, numRows: number, numCols: number) {
    this.sheet = sheet; this.row = row; this.col = col; this.numRows = numRows; this.numCols = numCols;
  }
  getValues() {
    const out = [];
    for (let r = 0; r < this.numRows; r++) {
      const row = [];
      for (let c = 0; c < this.numCols; c++) {
        const cl = this.sheet.peek(this.row + r, this.col + c);
        row.push(cl && cl.v != null ? cl.v : "");
      }
      out.push(row);
    }
    return out;
  }
  getDisplayValues() {
    const out = [];
    for (let r = 0; r < this.numRows; r++) {
      const row = [];
      for (let c = 0; c < this.numCols; c++) {
        const cl = this.sheet.peek(this.row + r, this.col + c);
        row.push(cl ? String(cl.v == null ? "" : cl.v) : "");
      }
      out.push(row);
    }
    return out;
  }
  getFormulas() {
    const out = [];
    for (let r = 0; r < this.numRows; r++) {
      const row = [];
      for (let c = 0; c < this.numCols; c++) {
        const cl = this.sheet.peek(this.row + r, this.col + c);
        row.push(cl && cl.f ? cl.f : "");
      }
      out.push(row);
    }
    return out;
  }
  getFormulasR1C1() { return this.getFormulas(); }
  getFormula() { const cl = this.sheet.peek(this.row, this.col); return cl && cl.f ? cl.f : ""; }
  getValue() { const cl = this.sheet.peek(this.row, this.col); return cl && cl.v != null ? cl.v : ""; }
  setValue(v: any) { this.sheet.writes++; const cl = this.sheet.cell(this.row, this.col); cl.v = v; cl.f = null; }
  setValues(vals: any[][]) {
    this.sheet.writes++;
    for (let r = 0; r < this.numRows; r++) for (let c = 0; c < this.numCols; c++) {
      const cl = this.sheet.cell(this.row + r, this.col + c);
      cl.v = vals[r] && vals[r][c] != null ? vals[r][c] : "";
      cl.f = null;
    }
  }
  setFormula(f: string) { this.sheet.writes++; const cl = this.sheet.cell(this.row, this.col); cl.f = f; cl.v = ""; }
  setFormulaR1C1(f: string) {
    this.sheet.writes++;
    const fl = this.sheet.filter;
    if (fl && fl.blockWrites && fl.criteria && fl.criteria.size) { fl.ignored++; return; }
    const cl = this.sheet.cell(this.row, this.col); cl.f = f; cl.v = "";
  }
  clearContent() {
    this.sheet.writes++;
    for (let r = 0; r < this.numRows; r++) for (let c = 0; c < this.numCols; c++) {
      const cl = this.sheet.peek(this.row + r, this.col + c);
      if (cl) { cl.v = ""; cl.f = null; }
    }
  }
  copyTo(dest: MockRange) {
    this.sheet.writes++; dest.sheet.writes++;
    for (let r = 0; r < this.numRows; r++) for (let c = 0; c < this.numCols; c++) {
      const src = this.sheet.peek(this.row + r, this.col + c);
      const dst = dest.sheet.cell(dest.row + r, dest.col + c);
      dst.v = src && src.v != null ? src.v : "";
      dst.f = src && src.f ? src.f : null;
    }
  }
  addDeveloperMetadata(key: string, value: string) {
    for (let r = 0; r < this.numRows; r++) this.sheet.addRowMeta(this.row + r, key, value);
  }
  getA1Notation() { return `${colLetter(this.col)}${this.row}`; }
}

class MockSpreadsheet {
  id: string;
  sheets: MockSheet[];
  constructor(id: string, sheets: MockSheet[]) { this.id = id; this.sheets = sheets; }
  getId() { return this.id; }
  getSheets() { return this.sheets; }
  getSheetByName(n: string) { return this.sheets.find(s => s.name === n) || null; }
  getUrl() { return "https://example.test/sheet/" + this.id; }
}

class MockChoice {
  value: string;
  page: any;
  nav: string;
  constructor(value: string, page: any = null, nav?: string) {
    this.value = value; this.page = page; this.nav = nav || (page ? PageNavigationType.GO_TO_PAGE : PageNavigationType.CONTINUE);
  }
  getValue() { return this.value; }
  getPageNavigationType() { return this.nav; }
  getGotoPage() { return this.page; }
}

class MockPageBreakItem {
  item: MockItem;
  constructor(item: MockItem) { this.item = item; }
  get title() { return this.item.title; }
  set title(v: string) { this.item.title = v; }
  getId() { return this.item.getId(); }
  getTitle() { return this.item.getTitle(); }
  getType() { return this.item.getType(); }
  getIndex() { return this.item.getIndex(); }
  getGoToPage() { return this.item.getGoToPage(); }
  setGoToPage(p: any) { this.item.setGoToPage(p); return this; }
}

class MockItem {
  id: any;
  title: string;
  type: string;
  choices: MockChoice[];
  owner: MockForm | null = null;
  goTo: any = null;
  constructor(id: any, title: string, type: string, choices: MockChoice[] = []) {
    this.id = id; this.title = title; this.type = type; this.choices = choices;
  }
  getId() { return this.id; }
  getTitle() { return this.title; }
  getType() { return this.type; }
  getIndex() { return this.owner ? this.owner.items.indexOf(this) : 0; }
  asPageBreakItem() { return new MockPageBreakItem(this); }
  asMultipleChoiceItem() { return this; }
  asListItem() { return this; }
  getChoices() { return this.choices; }
  setChoices(arr: any[]) {
    const out: MockChoice[] = [];
    for (const c of arr) out.push(c instanceof MockChoice ? c : new MockChoice(String(c)));
    if (!out.length) throw new Error("setChoices: choices must not be empty");
    const navs = new Set(out.map(c => c.getPageNavigationType()));
    if ((this.type === ItemType.MULTIPLE_CHOICE || this.type === ItemType.LIST) && navs.size > 1 && navs.has(PageNavigationType.GO_TO_PAGE)) {
      throw new Error("setChoices: mixed navigation behavior: " + [...navs].join(","));
    }
    this.choices = out;
  }
  setChoiceValues(vals: string[]) { this.choices = vals.map(v => new MockChoice(String(v))); }
  setGoToPage(p: any) { this.goTo = p; }
  getGoToPage() { return this.goTo; }
  createChoice(value: string, page: any = null) { return new MockChoice(value, page || null, page ? PageNavigationType.GO_TO_PAGE : PageNavigationType.CONTINUE); }
}

class MockForm {
  id: string;
  items: MockItem[];
  constructor(id: string, items: MockItem[]) {
    this.id = id; this.items = items;
    this.items.forEach(it => { it.owner = this; });
  }
  getId() { return this.id; }
  getItems(type?: string) { return type ? this.items.filter(i => i.type === type) : this.items; }
  getItemById(id: any) { return this.items.find(i => String(i.id) === String(id)) || null; }
  getTitle() { return "テストフォーム"; }
  getPublishedUrl() { return "https://example.test/view"; }
  getEditUrl() { return "https://example.test/edit"; }
  removeDestination() {}
  setPublished(_v: boolean) {}
  setAcceptingResponses(_v: boolean) {}
  deleteItem(it: MockItem) { this.items = this.items.filter(x => x !== it); return this; }
}

class MockProps {
  store: Record<string, string> = {};
  check(k: string, v: string) {
    const bytes = Buffer.byteLength(v, "utf8");
    if (bytes > 9000) throw new Error(`ScriptProperty ${k} is ${bytes} bytes (>9000)`);
  }
  checkTotal(entries: [string, string][]) {
    const next: Record<string, string> = { ...this.store };
    for (const [k, v] of entries) next[k] = v;
    let total = 0;
    for (const [k, v] of Object.entries(next)) total += Buffer.byteLength(k, "utf8") + Buffer.byteLength(v, "utf8");
    if (total > 500000) throw new Error(`ScriptProperties total ${total} bytes (>500000)`);
  }
  getProperty(k: string) { return Object.prototype.hasOwnProperty.call(this.store, k) ? this.store[k] : null; }
  setProperty(k: string, v: any) {
    const s = String(v);
    this.check(k, s);
    this.checkTotal([[k, s]]);
    this.store[k] = s;
  }
  setProperties(obj: Record<string, any>) {
    const entries = Object.keys(obj).map(k => [k, String(obj[k])] as [string, string]);
    for (const [k, s] of entries) this.check(k, s);
    this.checkTotal(entries);
    for (const [k, s] of entries) this.store[k] = s;
  }
  getProperties() { return { ...this.store }; }
  getKeys() { return Object.keys(this.store); }
  deleteProperty(k: string) { delete this.store[k]; }
}

class MockFilter {
  criteria = new Map<number, any>();
  blockWrites = false;
  ignored = 0;
  removed = 0;
  restored = 0;
  getRange() { return { getColumn: () => 1, getLastColumn: () => 8 }; }
  getColumnFilterCriteria(c: number) { return this.criteria.get(c) || null; }
  removeColumnFilterCriteria(c: number) { this.removed++; this.criteria.delete(c); }
  setColumnFilterCriteria(c: number, cr: any) { this.restored++; this.criteria.set(c, cr); }
}

function setupEnv() {
  const env: any = {
    props: new MockProps(),
    forms: new Map<string, MockForm>(),
    spreadsheets: new Map<string, MockSpreadsheet>(),
    files: new Map<string, any>(),
    sheets: [] as MockSheet[],
  };
  env.propsStore = env.props.store;
  let uuidN = 0;
  env.addSheet = (sh: MockSheet) => { env.sheets.push(sh); return sh; };
  env.addForm = (form: MockForm) => { env.forms.set(form.id, form); return form; };
  env.addSpreadsheet = (ss: MockSpreadsheet) => { env.spreadsheets.set(ss.id, ss); return ss; };
  ctx.console = console;
  ctx.PropertiesService = { getScriptProperties: () => env.props };
  ctx.Utilities = {
    getUuid: () => `uuid-${++uuidN}`,
    base64Encode: (s: any) => String(s),
    computeDigest: () => "",
    DigestAlgorithm: { SHA_256: "SHA_256" },
    Charset: { UTF_8: "UTF_8" },
  };
  ctx.CacheService = { getScriptCache: () => ({ remove() {}, get() { return null; }, put() {} }) };
  ctx.SpreadsheetApp = {
    flush() {},
    DeveloperMetadataLocationType: { ROW: "ROW", COLUMN: "COLUMN", SHEET: "SHEET", SPREADSHEET: "SPREADSHEET" },
    openById: (id: string) => {
      if (!env.spreadsheets.has(id)) throw new Error("spreadsheet not found: " + id);
      return env.spreadsheets.get(id);
    },
    getUi() { throw new Error("no ui in test"); },
  };
  ctx.FormApp = {
    ItemType,
    PageNavigationType,
    openById: (id: string) => {
      if (!env.forms.has(id)) throw new Error("form not found: " + id);
      return env.forms.get(id);
    },
  };
  ctx.LockService = { getScriptLock: () => ({ tryLock: () => true, waitLock() {}, releaseLock() {} }) };
  return env;
}

function plain(x: any) { return JSON.parse(JSON.stringify(x)); }
function parse(s: string) { return JSON.parse(s); }
function put(sh: MockSheet, r: number, c: number, v: any) {
  const cl = sh.cell(r, c); cl.v = v; cl.f = null;
}
function putFormula(sh: MockSheet, r: number, c: number, f: string) {
  const cl = sh.cell(r, c); cl.v = ""; cl.f = f;
}
function putBoth(sh: MockSheet, r: number, c: number, v: any, f: string) {
  const cl = sh.cell(r, c); cl.v = v; cl.f = f;
}
function itemFormula(titleOffset: number, itemOffset: number, checkCol = "C88") {
  const P = "'プロセスチェックシート'!";
  return `=SUMIFS(${P}C103:C103,${P}C112:C112,R[${titleOffset}]C2,${P}C113:C113,R[${itemOffset}]C2,${P}${checkCol}:${checkCol},TRUE)`;
}
function singleFormula(checkCol = "C88") {
  const P = "'プロセスチェックシート'!";
  return `=SUMIFS(${P}C103:C103,${P}C112:C112,R[0]C1,${P}C113:C113,R[0]C2,${P}${checkCol}:${checkCol},TRUE)`;
}

const RESP_HEADERS = ["タイムスタンプ", "ハウス名", "ハウス予算項目", "予算選択", "委員会名選択", "クラブ名選択", "マイプロジェクト選択"];

function makeRespSheet() {
  const sh = new MockSheet("フォームの回答", { maxRows: 1000, maxColumns: 10 });
  RESP_HEADERS.forEach((h, i) => put(sh, 1, i + 1, h));
  return sh;
}
function makePCSheet() {
  const sh = new MockSheet("プロセスチェックシート", { maxRows: 1000, maxColumns: 10 });
  put(sh, 3, 1, "見出し");
  put(sh, 3, 2, "予算名(集計用)");
  put(sh, 3, 3, "予算項目(集計用)");
  putFormula(sh, 4, 1, "=ARRAYFORMULA('フォームの回答'!A3:G4600)");
  return sh;
}

function seedTitledBlocks(sh: MockSheet, blocks: any[], startRow = 1) {
  let r = startRow;
  for (const b of blocks) {
    const titleRow = r;
    put(sh, titleRow, 2, b.title);
    r++;
    put(sh, r, 2, "予算項目"); put(sh, r, 3, "予算額"); put(sh, r, 4, "経費申請額"); put(sh, r, 5, "残額");
    r++;
    const first = r;
    for (const it of b.items) {
      if (it.a) put(sh, r, 1, it.a);
      put(sh, r, 2, it.item);
      if (it.amount !== undefined) put(sh, r, 3, it.amount);
      if (!it.noFormula) {
        putFormula(sh, r, 4, itemFormula(titleRow - r, 0, "C88"));
        putFormula(sh, r, 5, itemFormula(titleRow - r, 0, "C89"));
      }
      r++;
    }
    if (b.total !== false) {
      put(sh, r, 2, "合計");
      putFormula(sh, r, 3, `=SUM(R[${first - r}]C[0]:R[-1]C[0])`);
      r++;
    }
    r++; // 空行の区切り
  }
  return r;
}

function seedSingleTable(sh: MockSheet, items: any[]) {
  let r = 1;
  put(sh, r, 1, "予算名"); put(sh, r, 2, "予算項目"); put(sh, r, 3, "予算額"); put(sh, r, 4, "経費申請額"); put(sh, r, 5, "残額");
  r++;
  const first = r;
  for (const it of items) {
    put(sh, r, 1, it.budget); put(sh, r, 2, it.item); put(sh, r, 3, it.amount ?? 100000);
    if (!it.noFormula) {
      putFormula(sh, r, 4, singleFormula("C88"));
      putFormula(sh, r, 5, singleFormula("C89"));
    }
    r++;
  }
  put(sh, r, 2, "合計");
  putFormula(sh, r, 3, `=SUM(R[${first - r}]C[0]:R[-1]C[0])`);
  return r;
}

function addChoice(form: MockForm, id: number, title: string, values: string[], gotoPage: any = null) {
  const it = new MockItem(id, title, ItemType.MULTIPLE_CHOICE, values.map(v => new MockChoice(v, gotoPage, gotoPage ? PageNavigationType.GO_TO_PAGE : PageNavigationType.CONTINUE)));
  it.owner = form;
  form.items.push(it);
  return it;
}

function setChoicesKeepingNav(it: MockItem, values: string[], detail: MockItem, last: boolean) {
  it.setChoices(values.map(v => new MockChoice(v, last ? detail : null, last ? PageNavigationType.GO_TO_PAGE : PageNavigationType.CONTINUE)));
}

// 標準的なテスト環境: フォーム 5 問 + 各予算タブ + 回答シート + 集計シート
function baseWorld() {
  const env = setupEnv();
  const detail = new MockItem("p0", "費用詳細入力", ItemType.PAGE_BREAK);
  const form = new MockForm("FORM1", [detail]);
  env.addForm(form);
  addChoice(form, 1, "ハウス名", ["ハウスA"], null);
  addChoice(form, 2, "ハウス予算項目", ["活動支援金", "備品"], detail);
  addChoice(form, 3, "委員会名選択", ["26年度後期委員会A｜活動支援金", "26年度後期委員会A｜事業費"], detail);
  addChoice(form, 4, "クラブ名選択", ["26年度後期クラブA｜活動支援金"], detail);
  addChoice(form, 5, "マイプロジェクト選択", ["26年度後期マイプロ_映画交流会｜映画交流会", "26年度後期マイプロ_音楽会｜音楽会"], detail);

  const resp = env.addSheet(makeRespSheet());
  const pc = env.addSheet(makePCSheet());
  const committee = env.addSheet(new MockSheet("26年度後期委員会別予算", { maxRows: 100, maxColumns: 10 }));
  seedSingleTable(committee, [
    { budget: "26年度後期委員会A", item: "活動支援金", amount: 100000 },
    { budget: "26年度後期委員会A", item: "事業費", amount: 200000 },
  ]);
  const club = env.addSheet(new MockSheet("26年度後期クラブ別予算", { maxRows: 100, maxColumns: 10 }));
  seedTitledBlocks(club, [{ title: "26年度後期クラブA", items: [{ item: "活動支援金", amount: 300000 }] }]);
  const mypro = env.addSheet(new MockSheet("26年度後期マイプロ別予算", { maxRows: 100, maxColumns: 10 }));
  seedTitledBlocks(mypro, [
    { title: "26年度後期マイプロ_映画交流会", items: [{ item: "映画交流会", amount: 400000 }] },
    { title: "26年度後期マイプロ_音楽会", items: [{ item: "音楽会", amount: 500000 }] },
  ]);
  const house = env.addSheet(new MockSheet("26年度ハウス予算", { maxRows: 100, maxColumns: 10 }));
  seedTitledBlocks(house, [{ title: "ハウスA", items: [{ item: "活動支援金", amount: 111000 }, { item: "備品", amount: 222000 }] }]);

  const ss = env.addSpreadsheet(new MockSpreadsheet("SHEET1", [resp, pc, committee, club, mypro, house]));
  env.vm = { form, ss, resp, pc, committee, club, mypro, house, detail };
  return env;
}

function sync(env: any) {
  return F.syncTarget(env.vm.form, env.vm.ss, "");
}

function itemRows(sh: MockSheet) {
  const data = F.parseBlocks(sh);
  return data.blocks.flatMap((b: any) => b.items);
}

function singleTableHouseWorld() {
  const env = baseWorld();
  const { house, form, detail } = env.vm;
  house.rows = new Map(); house.metas = []; house.maxRows = 100; house.maxColumns = 10;
  seedSingleTable(house, [
    { budget: "ハウスA", item: "活動支援金", amount: 111000 },
    { budget: "ハウスA", item: "備品", amount: 222000 },
    { budget: "ハウスB", item: "活動支援金", amount: 333000 },
    { budget: "ハウスB", item: "備品", amount: 444000 },
  ]);
  const qName = form.items.find((i: any) => i.id === 1);
  const qItem = form.items.find((i: any) => i.id === 2);
  setChoicesKeepingNav(qName, ["ハウスA", "ハウスB"], detail, false);
  setChoicesKeepingNav(qItem, ["活動支援金", "備品"], detail, true);
  return { env, house, form, detail, qName, qItem };
}

function freshCopyMigrateWorld() {
  const env = setupEnv();
  const form = makeMigrateTestForm("COPY_FORM");
  env.addForm(form);
  const resp = env.addSheet(makeRespSheet());
  resp.formUrl = "https://example.test/copy-form";
  const pc = env.addSheet(new MockSheet("プロセスチェックシート", { maxRows: 1000, maxColumns: 10 }));
  putFormula(pc, 3, 1, "=ARRAYFORMULA('フォームの回答'!A3:G4600)");
  putFormula(pc, 4, 1, "=ARRAYFORMULA('フォームの回答'!A3:G4600)");
  const committee = env.addSheet(new MockSheet("26年度後期委員会別予算", { maxRows: 100, maxColumns: 10 }));
  seedSingleTable(committee, [
    { budget: "26年度後期委員会A", item: "活動支援金", amount: 100000 },
    { budget: "26年度後期委員会A", item: "事業費", amount: 200000 },
  ]);
  const club = env.addSheet(new MockSheet("26年度後期クラブ別予算", { maxRows: 100, maxColumns: 10 }));
  seedTitledBlocks(club, [{ title: "26年度後期クラブA", items: [{ item: "活動支援金", amount: 300000 }] }]);
  const mypro = env.addSheet(new MockSheet("26年度後期マイプロ別予算", { maxRows: 100, maxColumns: 10 }));
  seedTitledBlocks(mypro, [{ title: "26年度後期マイプロ_映画交流会", items: [{ item: "映画交流会", amount: 400000 }] }]);
  const house = env.addSheet(new MockSheet("26年度ハウス予算", { maxRows: 100, maxColumns: 10 }));
  seedTitledBlocks(house, [{ title: "ハウスA", items: [{ item: "活動支援金", amount: 111000 }] }]);
  const ss = env.addSpreadsheet(new MockSpreadsheet("COPY_S", [resp, pc, committee, club, mypro, house]));
  return { env, form, ss };
}

test("syncTarget bootstrap: 一致していれば値の変更 0 で frId を付け、2 回目は完全に無変更", () => {
  const env = baseWorld();
  const { committee, club, mypro, house, form } = env.vm;
  const beforeCommittee = JSON.stringify(committee.getRange(1, 1, committee.getLastRow(), committee.getLastColumn()).getValues());
  const beforeHouse = JSON.stringify(house.getRange(1, 1, house.getLastRow(), house.getLastColumn()).getValues());
  const first = sync(env);
  assert.deepEqual(JSON.parse(JSON.stringify(first)), []);
  assert.equal(JSON.stringify(committee.getRange(1, 1, committee.getLastRow(), committee.getLastColumn()).getValues()), beforeCommittee);
  assert.equal(JSON.stringify(house.getRange(1, 1, house.getLastRow(), house.getLastColumn()).getValues()), beforeHouse);
  // 4 区分の state と frId メタデータ
  for (let i = 0; i < 4; i++) assert.ok(env.propsStore[`SYNC_${i}`], `SYNC_${i}`);
  assert.equal(JSON.parse(env.propsStore.SYNC_0).rows.length, 2); // ハウス: 2 項目
  assert.equal(JSON.parse(env.propsStore.SYNC_1).rows.length, 2); // 委員会: 2 項目
  assert.equal(JSON.parse(env.propsStore.SYNC_2).rows.length, 1); // クラブ: 1 項目
  assert.equal(JSON.parse(env.propsStore.SYNC_3).rows.length, 2); // マイプロ: 2 項目
  assert.equal(JSON.parse(env.propsStore.SYNC_1).choices.length, 2);
  const metaIds = committee.metas.filter(m => m.key === "frId").map(m => m.value);
  assert.equal(metaIds.length, 2);
  assert.equal(new Set(metaIds).size, 2);
  assert.ok(env.propsStore.ITEM_IDS);
  assert.equal(JSON.parse(env.propsStore.ITEM_IDS).formId, form.getId());
  // 2 回目: 追加のメタデータや値変更なし
  const metaCountBefore = [committee, club, mypro, house].map(sh => sh.metas.length);
  const second = sync(env);
  assert.deepEqual(JSON.parse(JSON.stringify(second)), []);
  assert.deepEqual([committee, club, mypro, house].map(sh => sh.metas.length), metaCountBefore);
});


test("resolveItem / resolvePage: タイトルが変わっても保存した ID で引ける", () => {
  const env = baseWorld();
  const { form, detail } = env.vm;
  const before = F.resolveItem(form, "委員会名選択", "");
  assert.equal(before.getId(), 3);
  assert.equal(JSON.parse(env.propsStore.ITEM_IDS).ids["委員会名選択"], 3);
  before.title = "委員会名選択(改名)";
  const after = F.resolveItem(form, "委員会名選択", "");
  assert.equal(after, before);
  // セクションも ID で引ける(PageBreakItem には asPageBreakItem が無い)
  const d1 = F.resolvePage(form, "費用詳細入力", "");
  assert.equal(d1.getId(), "p0");
  assert.equal(d1.getTitle(), "費用詳細入力");
  assert.equal(typeof d1.asPageBreakItem, "undefined");
  env.vm.detail.title = "費用詳細入力(改名)";
  const d2 = F.resolvePage(form, "費用詳細入力", "");
  assert.equal(d2.getId(), "p0");
  assert.equal(d2.getTitle(), "費用詳細入力(改名)");
});

test("syncTarget: Sheet の手入力行に集計式を自動補完(R[-d]C2 の見出し参照ずれも修正)しフォームへ追加", () => {
  const env = baseWorld();
  const { mypro, form, resp } = env.vm;
  assert.deepEqual(JSON.parse(JSON.stringify(sync(env))), []);
  // マイプロ1つ目のブロック(見出し1行目・項目3行目)の下に手入力行を差し込む
  mypro.insertRowAfter(3); // 合計行は 4→5 行目へ
  put(mypro, 4, 2, "懇親会");
  put(mypro, 4, 3, 7777); // 予算額(定数)はそのまま残るべき
  const res = sync(env);
  assert.ok(res.some((x: string) => x.includes("懇親会")), JSON.stringify(res));
  const row = itemRows(mypro).find((it: any) => it.item === "懇親会");
  assert.ok(row && row.budget === "26年度後期マイプロ_映画交流会");
  // 数式列 D/E が補完され、見出し行(1行目)を指す R[-3]C2 になっている
  const df = mypro.peek(4, 4)?.f || "";
  const ef = mypro.peek(4, 5)?.f || "";
  assert.ok(df.includes("プロセスチェックシート"), df);
  assert.ok(df.includes("R[-3]C2"), df);
  assert.ok(ef.includes("R[-3]C2"), ef);
  // 予算額(C)は触らない
  assert.equal(mypro.peek(4, 3)?.v, 7777);
  // 合計行の SUM が最初〜最後の項目行(3〜4行目、合計5行目)に伸びる
  assert.equal(mypro.peek(5, 3)?.f, "=SUM(R[-2]C[0]:R[-1]C[0])");
  // フォームの選択肢に追加され、行末の質問は費用詳細入力へ飛ぶ
  const q = form.items.find((i: any) => i.title === "マイプロジェクト選択");
  assert.deepEqual(plain(q.choices.map((c: any) => c.getValue())), [
    "26年度後期マイプロ_映画交流会｜映画交流会",
    "26年度後期マイプロ_音楽会｜音楽会",
    "26年度後期マイプロ_映画交流会｜懇親会",
  ]);
  assert.equal(q.choices[2].getPageNavigationType(), PageNavigationType.GO_TO_PAGE);
  assert.equal(q.choices[2].getGotoPage().title, "費用詳細入力");
  // 状態にも新規行(sinceRow = 現在の回答最終行)が入る
  const st = JSON.parse(env.propsStore.SYNC_3);
  assert.equal(st.rows.length, 3);
  const nr = st.rows.find((r: any) => r[2] === "懇親会");
  assert.ok(nr && nr[3] === resp.getLastRow());
});

test("syncTarget: コピペ行の重複 frId を振り直し、単一行の重複メタデータを整理する", () => {
  const env = baseWorld();
  const { committee, form } = env.vm;
  sync(env);
  const savedRow = itemRows(committee).find((it: any) => it.item === "活動支援金");
  assert.ok(savedRow);
  const origMeta = committee.metas.find(m => m.key === "frId" && m.value !== "" && m.row === 2);
  assert.ok(origMeta);
  // 3 行目(事業費)に不正な重複メタデータを足す → 1 つに整理される
  committee.getRange("3:3").addDeveloperMetadata("frId", "junk-meta");
  const countBefore = committee.metas.filter(m => m.row === 3 && m.key === "frId").length;
  assert.equal(countBefore, 2);
  // 2 行目を 3 行目の下にコピペして別項目に書き換える(メタデータも同じ frId)
  committee.insertRowAfter(3); // 合計行 4→5
  for (let c = 1; c <= 5; c++) {
    const src = committee.peek(2, c);
    const dst = committee.cell(4, c);
    dst.v = src?.v ?? "";
    dst.f = src?.f ?? null;
  }
  put(committee, 4, 1, "26年度後期委員会A");
  put(committee, 4, 2, "交通費");
  committee.getRange("4:4").addDeveloperMetadata("frId", origMeta.value);
  const res = sync(env);
  assert.ok(res.length > 0);
  // 元の 2 行目は保存済みの [budget, item] に一致するので ID を保持
  const meta2 = committee.metas.find(m => m.key === "frId" && m.row === 2);
  const meta4 = committee.metas.find(m => m.key === "frId" && m.row === 4);
  assert.equal(meta2.value, origMeta.value);
  assert.notEqual(meta4.value, origMeta.value);
  // 3 行目の重複メタデータは 1 つに
  assert.equal(committee.metas.filter(m => m.row === 3 && m.key === "frId").length, 1);
  // フォームに交通費が追加され、状態は 3 行
  const q = form.items.find((i: any) => i.title === "委員会名選択");
  assert.ok(q.choices.some((c: any) => c.getValue() === "26年度後期委員会A｜交通費"));
  const st = JSON.parse(env.propsStore.SYNC_1);
  assert.equal(st.rows.length, 3);
  assert.equal(new Set(st.rows.map((r: any) => r[0])).size, 3);
});

test("syncTarget: Sheet の行名変更(予算名+項目名)をフォームと別名集計式に反映", () => {
  const env = baseWorld();
  const { committee, form, pc } = env.vm;
  sync(env);
  const metaCount = committee.metas.filter(m => m.key === "frId").length;
  assert.equal(metaCount, 2);
  assert.ok(committee.metas.filter(m => m.key === "frId").every(m => m.value.includes(":")));
  put(committee, 2, 1, "26年度前期委員会B");
  put(committee, 2, 2, "新項目");
  const res = sync(env);
  assert.ok(res.some((x: string) => x.includes("→")), JSON.stringify(res));
  assert.equal(committee.metas.filter(m => m.key === "frId").length, metaCount);
  const q = form.items.find((i: any) => i.title === "委員会名選択");
  assert.deepEqual(plain(q.choices.map((c: any) => c.getValue())), [
    "26年度前期委員会B｜新項目",
    "26年度後期委員会A｜事業費",
  ]);
  const aliases = JSON.parse(env.propsStore.ALIASES);
  assert.deepEqual(JSON.parse(JSON.stringify(aliases)), [{
    kind: "委員会予算", sinceRow: 0,
    fromB: "26年度後期委員会A", fromI: "活動支援金",
    toB: "26年度前期委員会B", toI: "新項目",
  }]);
  assert.ok(pc.getRange(4, 2).getFormula().includes("26年度後期委員会A"));
  assert.ok(pc.getRange(4, 2).getFormula().includes("26年度前期委員会B"));
  assert.ok(pc.getRange(4, 3).getFormula().includes("新項目"));
  const st = JSON.parse(env.propsStore.SYNC_1);
  assert.deepEqual(plain(st.rows.map((r: any) => [r[1], r[2]]).sort()), [["26年度前期委員会B", "新項目"], ["26年度後期委員会A", "事業費"]].sort());
  // 続けて同期してもメタデータは増えず、別名も重複しない
  assert.deepEqual(plain(sync(env)), []);
  assert.equal(committee.metas.filter(m => m.key === "frId").length, metaCount);
  assert.equal(JSON.parse(env.propsStore.ALIASES).length, 1);
});

test("syncTarget: Sheet の行削除をフォームへ反映し合計 SUM を直す", () => {
  const env = baseWorld();
  const { committee, form } = env.vm;
  sync(env);
  committee.deleteRow(3); // 事業費の行を削除
  const res = sync(env);
  assert.ok(res.some((x: string) => x.includes("-")), JSON.stringify(res));
  const q = form.items.find((i: any) => i.title === "委員会名選択");
  assert.deepEqual(plain(q.choices.map((c: any) => c.getValue())), ["26年度後期委員会A｜活動支援金"]);
  assert.deepEqual(plain(itemRows(committee).map((it: any) => it.item)), ["活動支援金"]);
  // 合計行は 3 行目、項目は 2 行目だけなので R[-1]C[0]:R[-1]C[0]
  assert.equal(committee.peek(3, 3)?.f, "=SUM(R[-1]C[0]:R[-1]C[0])");
  assert.equal(JSON.parse(env.propsStore.SYNC_1).rows.length, 1);
});

test("syncTarget: フォームの選択肢追加 → 単一表タブと既存ブロックへ行追加(予算額は空)", () => {
  const env = baseWorld();
  const { committee, mypro, form, detail } = env.vm;
  sync(env);
  const qCom = form.items.find((i: any) => i.id === 3);
  setChoicesKeepingNav(qCom, [...qCom.choices.map((c: any) => c.getValue()), "26年度後期委員会A｜交通費"], detail, true);
  sync(env);
  const rows = itemRows(committee).map((it: any) => [it.budget, it.item]);
  assert.deepEqual(plain(rows), [["26年度後期委員会A", "活動支援金"], ["26年度後期委員会A", "事業費"], ["26年度後期委員会A", "交通費"]]);
  // 追加行: A/B が入り、予算額(C)は空、集計式(D/E)が入り、合計が広がる
  assert.equal(committee.peek(4, 1)?.v, "26年度後期委員会A");
  assert.equal(committee.peek(4, 2)?.v, "交通費");
  assert.equal(committee.peek(4, 3)?.v ?? "", "");
  assert.ok((committee.peek(4, 4)?.f || "").includes("プロセスチェックシート"));
  assert.equal(committee.peek(5, 3)?.f, "=SUM(R[-3]C[0]:R[-1]C[0])");
  assert.equal(committee.metas.filter(m => m.row === 4 && m.key === "frId").length, 1);

  // 既存ブロック(マイプロ映画交流会)への項目追加
  const qMy = form.items.find((i: any) => i.id === 5);
  setChoicesKeepingNav(qMy, [...qMy.choices.map((c: any) => c.getValue()), "26年度後期マイプロ_映画交流会｜懇親会"], detail, true);
  sync(env);
  const mp = F.parseBlocks(mypro);
  const b1 = mp.blocks.find((b: any) => b.title === "26年度後期マイプロ_映画交流会");
  assert.deepEqual(plain(b1.items.map((it: any) => it.item)), ["映画交流会", "懇親会"]);
  const newItemRow = b1.items[1].row;
  assert.equal(mypro.peek(newItemRow, 1)?.v ?? "", "");
  assert.equal(mypro.peek(newItemRow, 2)?.v, "懇親会");
  assert.equal(mypro.peek(newItemRow, 3)?.v ?? "", "");
  const df = mypro.peek(newItemRow, 4)?.f || "";
  assert.ok(df.includes("R[-3]C2"), df);
  assert.equal(mypro.peek(b1.totalRow, 3)?.f, `=SUM(R[${b1.items[0].row - b1.totalRow}]C[0]:R[-1]C[0])`);
  assert.equal(JSON.parse(env.propsStore.SYNC_3).rows.length, 3);
});

test("syncTarget: フォームの選択肢追加 → 複数ブロックのマイプロに新しいミニブロックを作る", () => {
  const env = baseWorld();
  const { mypro, form, detail } = env.vm;
  sync(env);
  const q = form.items.find((i: any) => i.id === 5);
  setChoicesKeepingNav(q, [...q.choices.map((c: any) => c.getValue()), "26年度後期マイプロ_読書会｜読書会"], detail, true);
  sync(env);
  const data = F.parseBlocks(mypro);
  assert.equal(data.blocks.length, 3);
  const b = data.blocks[2];
  assert.equal(b.title, "26年度後期マイプロ_読書会");
  assert.equal(b.items.length, 1);
  assert.equal(b.items[0].item, "読書会");
  const r = b.items[0].row;
  assert.equal(mypro.peek(r, 1)?.v ?? "", "");
  assert.equal(mypro.peek(r, 2)?.v, "読書会");
  assert.equal(mypro.peek(r, 3)?.v ?? "", "");
  const df = mypro.peek(r, 4)?.f || "";
  assert.ok(df.includes("R[-2]C2"), df);
  assert.equal(mypro.peek(b.totalRow, 3)?.f, "=SUM(R[-1]C[0]:R[-1]C[0])");
  assert.equal(mypro.metas.filter(m => m.key === "frId" && m.row === r).length, 1);
  assert.equal(JSON.parse(env.propsStore.SYNC_3).rows.length, 3);
});

test("syncTarget: フォームの項目名変更で予算額と数式を保つ / 項目削除(行・最終項目のブロックごと)", () => {
  const env = baseWorld();
  const { committee, mypro, form, detail } = env.vm;
  sync(env);
  // 名前変更: 委員会の活動支援金 → 運営費
  const beforeFormulaD = committee.peek(2, 4)?.f;
  const beforeAmount = committee.peek(2, 3)?.v;
  const qCom = form.items.find((i: any) => i.id === 3);
  setChoicesKeepingNav(qCom, ["26年度後期委員会A｜運営費", "26年度後期委員会A｜事業費"], detail, true);
  sync(env);
  assert.equal(committee.peek(2, 2)?.v, "運営費");
  assert.equal(committee.peek(2, 3)?.v, beforeAmount);
  assert.equal(committee.peek(2, 4)?.f, beforeFormulaD);
  // 項目削除: 事業費を削除 → 行が消え SUM が直る
  setChoicesKeepingNav(qCom, ["26年度後期委員会A｜運営費"], detail, true);
  sync(env);
  assert.deepEqual(plain(itemRows(committee).map((it: any) => it.item)), ["運営費"]);
  assert.equal(committee.peek(3, 3)?.f, "=SUM(R[-1]C[0]:R[-1]C[0])");
  // 最終項目の削除: マイプロ映画交流会の1項目ブロックごと消える
  const qMy = form.items.find((i: any) => i.id === 5);
  setChoicesKeepingNav(qMy, ["26年度後期マイプロ_音楽会｜音楽会"], detail, true);
  sync(env);
  const data = F.parseBlocks(mypro);
  assert.equal(data.blocks.length, 1);
  assert.equal(data.blocks[0].title, "26年度後期マイプロ_音楽会");
  const st = JSON.parse(env.propsStore.SYNC_3);
  assert.deepEqual(plain(st.rows.map((r: any) => [r[1], r[2]])), [["26年度後期マイプロ_音楽会", "音楽会"]]);
});

test("syncTarget: フォームの選択肢並び替えでは予算額・数式・シート値を一切失わない", () => {
  const env = baseWorld();
  const { committee, mypro, house, form, detail } = env.vm;
  sync(env);
  const snap = (sh: MockSheet) => JSON.stringify(sh.getRange(1, 1, sh.getLastRow(), sh.getLastColumn()).getValues());
  const before = { committee: snap(committee), mypro: snap(mypro), house: snap(house) };
  const qCom = form.items.find((i: any) => i.id === 3);
  setChoicesKeepingNav(qCom, ["26年度後期委員会A｜事業費", "26年度後期委員会A｜活動支援金"], detail, true);
  const qMy = form.items.find((i: any) => i.id === 5);
  setChoicesKeepingNav(qMy, ["26年度後期マイプロ_音楽会｜音楽会", "26年度後期マイプロ_映画交流会｜映画交流会"], detail, true);
  const res = sync(env);
  assert.deepEqual(JSON.parse(JSON.stringify(res)), []);
  assert.equal(snap(committee), before.committee);
  assert.equal(snap(mypro), before.mypro);
  assert.equal(snap(house), before.house);
  assert.equal(JSON.parse(env.propsStore.SYNC_1).choices[0], "26年度後期委員会A｜事業費");
  assert.equal(JSON.parse(env.propsStore.SYNC_3).choices[0], "26年度後期マイプロ_音楽会｜音楽会");
});

test("syncTarget: ハウス予算 — 追加・改名・項目の全ブロック追加/改名/削除・ハウス削除", () => {
  const env = baseWorld();
  const { house, form, detail } = env.vm;
  sync(env);
  const qName = form.items.find((i: any) => i.id === 1);
  const qItem = form.items.find((i: any) => i.id === 2);
  assert.deepEqual(parse(env.propsStore.SYNC_0).choices, { names: ["ハウスA"], items: ["活動支援金", "備品"] });

  // ハウス追加: 既存ブロックを項目行ごとコピー
  setChoicesKeepingNav(qName, ["ハウスA", "ハウスB"], detail, false);
  sync(env);
  let data = F.parseBlocks(house);
  assert.deepEqual(plain(data.blocks.map((b: any) => b.title)), ["ハウスA", "ハウスB"]);
  const bB = data.blocks[1];
  assert.deepEqual(plain(bB.items.map((it: any) => it.item)), ["活動支援金", "備品"]);
  for (const it of bB.items) {
    const rr = it.row;
    assert.equal(house.peek(rr, 1)?.v ?? "", "");
    assert.equal(house.peek(rr, 3)?.v ?? "", "");
    assert.ok((house.peek(rr, 4)?.f || "").includes("R[-"));
    assert.equal(house.metas.filter(m => m.key === "frId" && m.row === rr).length, 1);
  }

  // ハウス改名: 見出しを書き換え、予算額は保持
  setChoicesKeepingNav(qName, ["ハウスX", "ハウスB"], detail, false);
  sync(env);
  data = F.parseBlocks(house);
  assert.deepEqual(plain(data.blocks.map((b: any) => b.title)), ["ハウスX", "ハウスB"]);
  assert.equal(house.peek(3, 3)?.v, 111000); // 元ハウスAの活動支援金の予算額
  assert.equal(house.peek(4, 3)?.v, 222000);

  // 項目改名: 全ブロックの活動支援金 → 運営費、予算額保持
  setChoicesKeepingNav(qItem, ["運営費", "備品"], detail, true);
  sync(env);
  data = F.parseBlocks(house);
  for (const b of data.blocks) assert.deepEqual(plain(b.items.map((it: any) => it.item)), ["運営費", "備品"]);
  assert.equal(house.peek(3, 3)?.v, 111000);
  let aliases = JSON.parse(env.propsStore.ALIASES);
  assert.ok(aliases.some((a: any) => a.kind === "ハウス予算" && a.fromB === "ハウスA" && a.toB === "ハウスX" && a.fromI === "*"));
  assert.ok(aliases.some((a: any) => a.kind === "ハウス予算" && a.fromI === "活動支援金" && a.toI === "運営費" && a.fromB === "*"));
  const pc = env.vm.pc;
  assert.ok(pc.getRange(4, 2).getFormula().includes("ハウスA"));
  assert.ok(pc.getRange(4, 2).getFormula().includes("ROW(row_v)>="));
  assert.ok(pc.getRange(4, 3).getFormula().includes("活動支援金"));

  // 項目追加: 全ブロックに交通費の行が入る
  setChoicesKeepingNav(qItem, ["運営費", "備品", "交通費"], detail, true);
  sync(env);
  data = F.parseBlocks(house);
  assert.equal(data.blocks.length, 2);
  for (const b of data.blocks) {
    assert.deepEqual(plain(b.items.map((it: any) => it.item)), ["運営費", "備品", "交通費"]);
    const newRow = b.items[2].row;
    assert.equal(house.peek(newRow, 1)?.v ?? "", "");
    assert.equal(house.peek(newRow, 3)?.v ?? "", "");
    assert.ok((house.peek(newRow, 4)?.f || "").includes("プロセスチェックシート"));
    assert.equal(house.metas.filter(m => m.key === "frId" && m.row === newRow).length, 1);
  }

  // 項目削除: 全ブロックから備品の行が消え、合計 SUM が直る
  setChoicesKeepingNav(qItem, ["運営費", "交通費"], detail, true);
  sync(env);
  data = F.parseBlocks(house);
  for (const b of data.blocks) {
    assert.deepEqual(plain(b.items.map((it: any) => it.item)), ["運営費", "交通費"]);
    assert.equal(b.items.length, 2);
    assert.equal(house.peek(b.totalRow, 3)?.f, `=SUM(R[${b.items[0].row - b.totalRow}]C[0]:R[-1]C[0])`);
  }
  // ハウス削除: ハウスBのブロックごと消える
  setChoicesKeepingNav(qName, ["ハウスX"], detail, false);
  sync(env);
  data = F.parseBlocks(house);
  assert.deepEqual(plain(data.blocks.map((b: any) => b.title)), ["ハウスX"]);
  assert.deepEqual(plain(data.blocks[0].items.map((it: any) => it.item)), ["運営費", "交通費"]);
  assert.equal(JSON.parse(env.propsStore.SYNC_0).rows.length, 2);
});

test("syncTarget: ハウス予算の Sheet 側変更(見出し改名・項目行追加)をフォームへ反映", () => {
  const env = baseWorld();
  const { house, form } = env.vm;
  sync(env);
  put(house, 1, 2, "ハウスZ");
  const res1 = sync(env);
  assert.ok(res1.some((x: string) => x.includes("ハウスZ")), JSON.stringify(res1));
  const qName = form.items.find((i: any) => i.id === 1);
  assert.deepEqual(plain(qName.choices.map((c: any) => c.getValue())), ["ハウスZ"]);
  assert.ok(JSON.parse(env.propsStore.ALIASES).some((a: any) => a.fromB === "ハウスA" && a.toB === "ハウスZ"));

  // 既存ブロックに手入力行(数式なし)を追加 → 自動補完され項目がフォームに追加
  house.insertRowAfter(4);
  put(house, 5, 2, "予備費");
  put(house, 5, 3, 3333);
  sync(env);
  const qItem = form.items.find((i: any) => i.id === 2);
  assert.deepEqual(plain(qItem.choices.map((c: any) => c.getValue())), ["活動支援金", "備品", "予備費"]);
  const df = house.peek(5, 4)?.f || "";
  assert.ok(df.includes("R[-4]C2"), df); // 見出し行 1 行目を指す
  assert.equal(house.peek(5, 3)?.v, 3333);
  assert.equal(house.peek(6, 3)?.f, "=SUM(R[-3]C[0]:R[-1]C[0])");
});

test("syncTarget: 予算選択のプレースホルダ(選択肢 N / Option N)は同期せず消さない", () => {
  const env = baseWorld();
  const qCom = env.vm.form.items.find((i: any) => i.id === 3);
  qCom.choices.push(new MockChoice("選択肢 3"));
  sync(env);
  const ph1 = qCom.choices.find((c: any) => c.getValue() === "選択肢 3");
  assert.ok(ph1);
  assert.equal(ph1.getPageNavigationType(), PageNavigationType.GO_TO_PAGE);
  assert.equal(ph1.getGotoPage().title, "費用詳細入力");
  assert.ok(qCom.choices.every((c: any) => c.getPageNavigationType() === PageNavigationType.GO_TO_PAGE));
  assert.ok(!itemRows(env.vm.committee).some((it: any) => it.item.includes("選択肢")));
  assert.ok(!JSON.parse(env.propsStore.SYNC_1).choices.includes("選択肢 3"));
  // フォーム側を書き換える必要が生じてもプレースホルダは残る
  const detail = env.vm.detail;
  setChoicesKeepingNav(qCom, [...qCom.choices.filter((c: any) => !F.isPlaceholder(c.getValue())).map((c: any) => c.getValue()), "26年度後期委員会A｜交通費", "Option 2"], detail, true);
  sync(env);
  const ph2 = qCom.choices.find((c: any) => c.getValue() === "Option 2");
  assert.ok(ph2);
  assert.equal(ph2.getPageNavigationType(), PageNavigationType.GO_TO_PAGE);
  assert.equal(ph2.getGotoPage(), detail);
  assert.ok(qCom.choices.every((c: any) => c.getPageNavigationType() === PageNavigationType.GO_TO_PAGE));
  assert.ok(qCom.choices.some((c: any) => c.getValue() === "26年度後期委員会A｜交通費"));
});

test("periodicSync: 選択肢が変わっていなければ SpreadsheetApp を開かず、変わっていれば更新時刻で待つ/同期する", () => {
  const env = baseWorld();
  env.props.setProperties({ FORM_ID: "FORM1", SHEET_ID: "SHEET1" });
  sync(env);
  let opened = 0, driveOpened = 0;
  const origOpen = ctx.SpreadsheetApp.openById;
  ctx.SpreadsheetApp.openById = (id: string) => { opened++; return origOpen(id); };
  ctx.DriveApp = { getFileById: () => { driveOpened++; return { getLastUpdated: () => new Date(0) }; } };
  F.periodicSync();
  assert.equal(opened, 0);
  assert.equal(driveOpened, 0);

  // フォームの選択肢を変えた直後(<90 秒)は同期しない
  const q = env.vm.form.items.find((i: any) => i.id === 3);
  setChoicesKeepingNav(q, [...q.choices.map((c: any) => c.getValue()), "26年度後期委員会A｜交通費"], env.vm.detail, true);
  ctx.DriveApp = { getFileById: () => ({ getLastUpdated: () => new Date(Date.now() - 1000) }) };
  F.periodicSync();
  assert.equal(opened, 0);
  assert.equal(itemRows(env.vm.committee).length, 2);

  // 更新から 90 秒以上経っていれば本同期
  ctx.DriveApp = { getFileById: () => ({ getLastUpdated: () => new Date(Date.now() - 100000) }) };
  F.periodicSync();
  assert.ok(opened > 0);
  assert.equal(itemRows(env.vm.committee).length, 3);
  ctx.SpreadsheetApp.openById = origOpen;
});

test("installSyncTrigger: 本番用トリガーを張り直し、リハーサル用トリガーは残す / onOpen", () => {
  const env = baseWorld();
  env.props.setProperties({ FORM_ID: "FORM1", SHEET_ID: "SHEET1", REHEARSAL_SHEET_ID: "REH_S" });
  const triggers: any[] = [
    { id: "t1", handler: "onBudgetChange", sourceId: "SHEET1", getHandlerFunction() { return this.handler; }, getTriggerSourceId() { return this.sourceId; } },
    { id: "t2", handler: "refreshCanvas", sourceId: null, getHandlerFunction() { return this.handler; }, getTriggerSourceId() { return this.sourceId; } },
    { id: "t3", handler: "onBudgetChange", sourceId: "REH_S", getHandlerFunction() { return this.handler; }, getTriggerSourceId() { return this.sourceId; } },
    { id: "t4", handler: "periodicSync", sourceId: null, getHandlerFunction() { return this.handler; }, getTriggerSourceId() { return this.sourceId; } },
  ];
  const deleted: string[] = [], created: any[] = [];
  ctx.ScriptApp = {
    getProjectTriggers: () => triggers.slice(),
    deleteTrigger: (t: any) => { deleted.push(t.id); },
    newTrigger: (handler: string) => {
      const rec: any = { handler };
      const builder: any = {
        forSpreadsheet(ss: any) { rec.ss = ss.getId(); return builder; },
        timeBased() { rec.time = true; return builder; },
        onChange() { rec.onChange = true; return builder; },
        everyMinutes(n: number) { rec.minutes = n; return builder; },
        create() { created.push(rec); return rec; },
      };
      return builder;
    },
  };
  F.installSyncTrigger();
  assert.deepEqual(plain(deleted), ["t1", "t2", "t4"]); // リハーサル t3 は残す
  assert.ok(created.some(c => c.handler === "onBudgetChange" && c.ss === "SHEET1" && c.onChange));
  assert.ok(created.some(c => c.handler === "periodicSync" && c.time && c.minutes === 5));
  assert.ok(env.propsStore.LAST_SYNC);

  let menu: any = null;
  ctx.SpreadsheetApp.getUi = () => ({
    createMenu: (title: string) => {
      const rec: any = { title, items: [] };
      const m: any = {
        addItem(label: string, fn: string) { rec.items.push([label, fn]); return m; },
        addToUi() { menu = rec; },
      };
      return m;
    },
  });
  F.onOpen();
  assert.equal(menu.title, "経費フォーム連携");
  assert.deepEqual(plain(menu.items), [["いま同期する", "sync"], ["自動同期を再設定", "installSyncTrigger"]]);
});

test("endRehearsal: コピー元シートのトリガーだけ削除し、本番トリガーは消さない", () => {
  const env = baseWorld();
  env.props.setProperties({
    REHEARSAL_SHEET_ID: "REH_S", REHEARSAL_FORM_ID: "REH_F",
    REHEARSAL_SYNC_0: "{}", REHEARSAL_ITEM_IDS: "{}", REHEARSAL_ALIASES: "[]",
    FORM_ID: "FORM1", SHEET_ID: "SHEET1",
  });
  const triggers: any[] = [
    { id: "prod", handler: "onBudgetChange", sourceId: "SHEET1", getHandlerFunction() { return this.handler; }, getTriggerSourceId() { return this.sourceId; } },
    { id: "reh", handler: "onBudgetChange", sourceId: "REH_S", getHandlerFunction() { return this.handler; }, getTriggerSourceId() { return this.sourceId; } },
    { id: "time", handler: "periodicSync", sourceId: null, getHandlerFunction() { return this.handler; }, getTriggerSourceId() { return this.sourceId; } },
  ];
  const deleted: string[] = [];
  ctx.ScriptApp = {
    getProjectTriggers: () => triggers.slice(),
    deleteTrigger: (t: any) => { deleted.push(t.id); },
  };
  const trashed: string[] = [];
  ctx.DriveApp = {
    getFileById: (id: string) => ({
      getName: () => "file-" + id,
      setTrashed: (v: boolean) => { if (v) trashed.push(id); },
    }),
  };
  F.endRehearsal();
  assert.deepEqual(plain(deleted), ["reh"]);
  assert.deepEqual(plain(trashed).sort(), ["REH_F", "REH_S"]);
  assert.equal(env.propsStore.REHEARSAL_SHEET_ID, undefined);
  assert.equal(env.propsStore.REHEARSAL_FORM_ID, undefined);
  for (const k of Object.keys(env.propsStore)) assert.ok(!k.startsWith("REHEARSAL_"), k);
  assert.equal(env.propsStore.FORM_ID, "FORM1");
});

test("cleanupProps: 検証用・リハーサル用プロパティを消す", () => {
  const env = setupEnv();
  env.props.setProperties({
    TOKEN: "secret", FORM_ID: "FORM1", SHEET_ID: "SHEET1",
    LAST_LOG: "x", REHEARSAL_SHEET_ID: "R", REHEARSAL_FORM_ID: "F",
    REHEARSAL_SYNC_0: "{}", REHEARSAL_SYNC_1: "{}", REHEARSAL_SYNC_2: "{}", REHEARSAL_SYNC_3: "{}",
    REHEARSAL_SYNC_0_1: "{}", REHEARSAL_ALIASES_1: "[]", TESTS_1: "x",
    REHEARSAL_ITEM_IDS: "{}", REHEARSAL_ALIASES: "[]",
    COPY_SHEET_ID: "C", COPY_FORM_ID: "CF", COPY_SYNC_0: "{}", COPY_SYNC_0_1: "{}", COPY_ALIASES: "[]", COPY_ALIASES_1: "[]", COPY_ITEM_IDS: "{}",
  });
  ctx.console = { log() {} };
  F.cleanupProps();
  for (const k of Object.keys(env.propsStore)) assert.ok(!k.startsWith("REHEARSAL_") && !k.startsWith("COPY_") && k !== "LAST_LOG", k);
  assert.equal(env.propsStore.FORM_ID, "FORM1");
  assert.equal(env.propsStore.TOKEN, "secret");
  assert.equal(env.propsStore.TESTS_1, undefined);
});

test("aggFormulas: LET/LAMBDA の変数名にセル参照形式を一切使わない", () => {
  const env = setupEnv();
  const resp = env.addSheet(makeRespSheet());
  const ss = new MockSpreadsheet("SS", [resp]);
  const f = F.aggFormulas(ss, 112, 4600, [
    { kind: "委員会予算", sinceRow: 10, fromB: "旧委", fromI: "旧項", toB: "新委", toI: "新項" },
    { kind: "ハウス予算", sinceRow: 20, fromB: "旧H", fromI: "*", toB: "新H", toI: "*" },
    { kind: "ハウス予算", sinceRow: 30, fromB: "*", fromI: "旧I", toB: "*", toI: "新I" },
  ]);
  assertLegalSheetIds(f.name);
  assertLegalSheetIds(f.item);
  for (const bad of ["b1", "i1", "b0", "i0", "r", "c1", "R1C1"]) {
    assert.ok(!letLambdaIds(f.name).includes(bad), bad);
    assert.ok(!letLambdaIds(f.item).includes(bad), bad);
  }
  const pc = env.addSheet(makePCSheet());
  const ss2 = new MockSpreadsheet("SS2", [resp, pc]);
  F.ensureAggSheet(ss2, [{ kind: "委員会予算", sinceRow: 3, fromB: "A", fromI: "x", toB: "B", toI: "x" }]);
  assertLegalSheetIds(pc.getRange(4, 2).getFormula());
  assertLegalSheetIds(pc.getRange(4, 3).getFormula());
});

test("syncTarget: 複数項目ブロックで1項目の予算名だけ改名—見出しを触らず該当行のA列とSUMIFSを切り替える", () => {
  const env = baseWorld();
  const { mypro, form, detail } = env.vm;
  mypro.insertRowAfter(3);
  put(mypro, 4, 2, "備品");
  put(mypro, 4, 3, 5555);
  sync(env);
  let data = F.parseBlocks(mypro);
  const block1 = data.blocks.find((b: any) => b.title === "26年度後期マイプロ_映画交流会");
  assert.equal(block1.items.length, 2);
  const oldTitle = "26年度後期マイプロ_映画交流会";
  const newTitle = "26年度後期マイプロ_新会";
  const q = form.items.find((i: any) => i.id === 5);
  const vals = q.choices.map((c: any) => c.getValue());
  setChoicesKeepingNav(q, vals.map((v: string) => v === `${oldTitle}｜映画交流会` ? `${newTitle}｜映画交流会` : v), detail, true);
  sync(env);
  data = F.parseBlocks(mypro);
  const moved = data.blocks.find((b: any) => b.title === oldTitle);
  assert.equal(mypro.peek(1, 2)?.v, oldTitle);
  const row1 = moved.items.find((it: any) => it.item === "映画交流会");
  const row2 = moved.items.find((it: any) => it.item === "備品");
  assert.equal(row1.budget, newTitle);
  assert.equal(row1.aRaw, newTitle);
  assert.equal(row2.budget, oldTitle);
  assert.equal(row2.aRaw, "");
  const f1 = mypro.peek(row1.row, 4)?.f || "";
  const f2 = mypro.peek(row2.row, 4)?.f || "";
  assert.ok(f1.includes("R[0]C1"), f1);
  assert.ok(!f1.includes("R[-2]C2"), f1);
  assert.ok(f2.includes("R[-3]C2"), f2);
  assert.equal(mypro.peek(row1.row, 3)?.v, 400000);
  assert.equal(mypro.peek(row2.row, 3)?.v, 5555);
  // 1項目だけのブロックは見出し行 B を書き換える
  const oldB2 = "26年度後期マイプロ_音楽会";
  const newB2 = "26年度後期マイプロ_新音楽会";
  const vals2 = q.choices.map((c: any) => c.getValue());
  setChoicesKeepingNav(q, vals2.map((v: string) => v === `${oldB2}｜音楽会` ? `${newB2}｜音楽会` : v), detail, true);
  sync(env);
  const b2 = F.parseBlocks(mypro).blocks.find((b: any) => b.title === newB2);
  assert.ok(b2);
  assert.equal(b2.items.length, 1);
  assert.equal(b2.items[0].budget, newB2);
  assert.equal(b2.items[0].aRaw, "");
});

test("syncTarget: 単一表のハウスタブ(見出し行なし・A列にハウス名)の改名と削除", () => {
  const env = baseWorld();
  const { house, form, detail } = env.vm;
  house.rows = new Map(); house.metas = []; house.maxRows = 100;
  seedSingleTable(house, [
    { budget: "ハウスA", item: "活動支援金", amount: 111000 },
    { budget: "ハウスA", item: "備品", amount: 222000 },
    { budget: "ハウスB", item: "活動支援金", amount: 333000 },
    { budget: "ハウスB", item: "備品", amount: 444000 },
  ]);
  const qName = form.items.find((i: any) => i.id === 1);
  const qItem = form.items.find((i: any) => i.id === 2);
  setChoicesKeepingNav(qName, ["ハウスA", "ハウスB"], detail, false);
  setChoicesKeepingNav(qItem, ["活動支援金", "備品"], detail, true);
  let data = F.parseBlocks(house);
  assert.equal(data.blocks.length, 1);
  assert.equal(data.blocks[0].titleRow, 0);
  assert.equal(data.blocks[0].items.length, 4);
  sync(env);
  setChoicesKeepingNav(qName, ["ハウスX", "ハウスB"], detail, false);
  sync(env);
  assert.equal(house.peek(2, 1)?.v, "ハウスX");
  assert.equal(house.peek(3, 1)?.v, "ハウスX");
  assert.equal(house.peek(4, 1)?.v, "ハウスB");
  assert.equal(house.peek(5, 1)?.v, "ハウスB");
  assert.equal(house.peek(2, 2)?.v, "活動支援金");
  assert.equal(house.peek(2, 3)?.v, 111000);
  assert.ok((house.peek(2, 4)?.f || "").includes("R[0]C1"));
  assert.equal(house.peek(6, 3)?.f, "=SUM(R[-4]C[0]:R[-1]C[0])");
  setChoicesKeepingNav(qName, ["ハウスB"], detail, false);
  sync(env);
  data = F.parseBlocks(house);
  assert.equal(data.blocks.length, 1);
  assert.deepEqual(plain(data.blocks[0].items.map((it: any) => [it.budget, it.item])), [["ハウスB", "活動支援金"], ["ハウスB", "備品"]]);
  assert.equal(house.peek(1, 2)?.v, "予算項目");
  assert.equal(house.peek(2, 1)?.v, "ハウスB");
  assert.equal(house.peek(3, 1)?.v, "ハウスB");
  assert.equal(house.peek(4, 3)?.f, "=SUM(R[-2]C[0]:R[-1]C[0])");
});

test("syncTarget: 予算タブの最後の1項目行を削除した後、2 回同期しても復活せず、テンプレートから再追加できる", () => {
  const env = baseWorld();
  const { form, detail, mypro } = env.vm;
  const extra = env.addSheet(new MockSheet("27年度前期マイプロ別予算", { maxRows: 100, maxColumns: 10 }));
  env.vm.mypro2 = extra;
  seedTitledBlocks(extra, [{ title: "27年度前期マイプロ_単独", items: [{ item: "単独", amount: 1000 }] }]);
  env.vm.ss.sheets.push(extra);
  sync(env);
  const q = form.items.find((i: any) => i.id === 5);
  const label = "27年度前期マイプロ_単独｜単独";
  const vals = q.choices.map((c: any) => c.getValue());
  assert.ok(vals.includes(label));
  setChoicesKeepingNav(q, vals.filter((v: string) => v !== label), detail, true);
  const res1 = sync(env);
  assert.ok(res1.some((x: string) => x.includes("-")), JSON.stringify(res1));
  assert.equal(plain(q.choices.map((c: any) => c.getValue())).includes(label), false);
  // 最後の項目行は物理行を残し、A/B と予算額を消して SUMIFS だけ残す
  assert.equal(itemRows(extra).length, 0);
  assert.equal(extra.peek(3, 1)?.v ?? "", "");
  assert.equal(extra.peek(3, 2)?.v ?? "", "");
  assert.equal(extra.peek(3, 3)?.v ?? "", "");
  assert.ok((extra.peek(3, 4)?.f || "").includes("プロセスチェックシート"));
  assert.ok((extra.peek(3, 5)?.f || "").includes("プロセスチェックシート"));
  assert.equal(extra.metas.filter(m => m.key === "frId" && m.row === 3).length, 0);
  assert.equal(extra.peek(1, 2)?.v ?? "", "");
  // 2 回目の同期でも復活しない
  const res2 = sync(env);
  assert.ok(!res2.some((x: string) => x.includes("単独")), JSON.stringify(res2));
  assert.equal(plain(q.choices.map((c: any) => c.getValue())).includes(label), false);
  assert.equal(itemRows(extra).length, 0);
  assert.ok(itemRows(mypro).length > 0);
  assert.ok((extra.peek(3, 4)?.f || "").includes("プロセスチェックシート"));
  // テンプレート行を再利用して新しい項目を追加: 行が増えず SUMIFS が R[0]C1 で復元される
  const added = "27年度前期マイプロ_単独｜新項目";
  setChoicesKeepingNav(q, [...plain(q.choices.map((c: any) => c.getValue())), added], detail, true);
  const res3 = sync(env);
  assert.ok(res3.some((x: string) => x.includes("新項目")), JSON.stringify(res3));
  const rows = itemRows(extra);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].item, "新項目");
  assert.equal(rows[0].budget, "27年度前期マイプロ_単独");
  assert.equal(extra.peek(3, 1)?.v, "27年度前期マイプロ_単独");
  assert.equal(extra.peek(3, 2)?.v, "新項目");
  assert.equal(extra.peek(4, 2)?.v, "合計");
  const f4 = extra.peek(3, 4)?.f || "";
  const f5 = extra.peek(3, 5)?.f || "";
  assert.ok(f4.includes("プロセスチェックシート") && f4.includes("R[0]C1"), f4);
  assert.ok(f5.includes("プロセスチェックシート") && f5.includes("R[0]C1"), f5);
  assert.ok(!/R\[-\d+\]C2/.test(f4), f4);
  assert.equal(extra.peek(4, 3)?.f, "=SUM(R[-1]C[0]:R[-1]C[0])");
  assert.equal(extra.metas.filter(m => m.key === "frId" && m.row === 3).length, 1);
});

test("syncTarget: フィルタ付き予算タブでも数式書き込みが無視されない", () => {
  const env = baseWorld();
  const { committee, form, detail } = env.vm;
  sync(env);
  const filter = new MockFilter();
  filter.criteria.set(4, { hiddenValues: [] });
  filter.blockWrites = true;
  committee.filter = filter;
  putFormula(committee, 4, 3, "=SUM(R[-9]C[0]:R[-1]C[0])");
  committee.insertRowAfter(3);
  put(committee, 4, 1, "26年度後期委員会A");
  put(committee, 4, 2, "交通費");
  put(committee, 4, 3, 5000);
  sync(env);
  assert.ok((committee.peek(4, 4)?.f || "").includes("プロセスチェックシート"));
  assert.equal(committee.peek(5, 3)?.f, "=SUM(R[-3]C[0]:R[-1]C[0])");
  const q = form.items.find((i: any) => i.id === 3);
  setChoicesKeepingNav(q, [...q.choices.map((c: any) => c.getValue()), "26年度後期委員会A｜広告費"], detail, true);
  sync(env);
  const row = itemRows(committee).find((it: any) => it.item === "広告費");
  assert.ok(row);
  assert.ok((committee.peek(row.row, 4)?.f || "").includes("プロセスチェックシート"));
  assert.equal(filter.ignored, 0);
  assert.ok(filter.removed > 0);
  assert.equal(filter.restored, filter.removed);
  assert.ok(filter.criteria.has(4));
});

test("syncTarget: タブの非表示→再表示を挟んでも元の sinceRow が別名に残る", () => {
  const env = baseWorld();
  const { mypro, form, detail, resp } = env.vm;
  const extra = env.addSheet(new MockSheet("26年度前期マイプロ別予算", { maxRows: 100, maxColumns: 10 }));
  seedTitledBlocks(extra, [{ title: "26年度前期マイプロ_別会", items: [{ item: "別会", amount: 1000 }] }]);
  env.vm.ss.sheets.push(extra);
  put(resp, 2, 1, "回答1");
  sync(env);
  const q = form.items.find((i: any) => i.id === 5);
  setChoicesKeepingNav(q, [...q.choices.map((c: any) => c.getValue()), "26年度後期マイプロ_映画交流会｜新項目"], detail, true);
  sync(env);
  const newLabel = "26年度後期マイプロ_映画交流会｜新項目";
  let st = JSON.parse(env.propsStore.SYNC_3);
  const newRow = st.rows.find((r: any) => r[2] === "新項目");
  assert.equal(newRow[3], 2);
  const meta = mypro.metas.find(m => m.key === "frId" && m.value.startsWith(newRow[0] + ":"));
  assert.ok(meta, JSON.stringify(mypro.metas.map(m => [m.key, m.value, m.row])));
  assert.equal(meta.value, `${newRow[0]}:2`);
  put(resp, 3, 1, "回答2");
  mypro.hidden = true;
  sync(env);
  assert.ok(!JSON.parse(env.propsStore.SYNC_3).rows.some((r: any) => r[2] === "新項目"));
  mypro.hidden = false;
  sync(env);
  st = JSON.parse(env.propsStore.SYNC_3);
  const restored = st.rows.find((r: any) => r[2] === "新項目");
  assert.ok(restored);
  assert.equal(restored[3], 2);
  const vals = q.choices.map((c: any) => c.getValue());
  const renamed = "26年度後期マイプロ_映画交流会｜改名項目";
  setChoicesKeepingNav(q, vals.map((v: string) => v === newLabel ? renamed : v), detail, true);
  sync(env);
  const aliases = JSON.parse(env.propsStore.ALIASES);
  const alias = aliases.find((a: any) => a.kind === "マイプロジェクト予算" && a.fromI === "新項目" && a.toI === "改名項目");
  assert.ok(alias, JSON.stringify(aliases));
  assert.equal(alias.sinceRow, 2);
});

test("syncTarget: 区分の予算タブが全て非表示なら例外にせず同期をスキップする", () => {
  const env = baseWorld();
  sync(env);
  const before = JSON.stringify(env.propsStore.SYNC_1);
  env.vm.committee.hidden = true;
  assert.deepEqual(plain(sync(env)), []);
  assert.equal(JSON.stringify(env.propsStore.SYNC_1), before);
  env.vm.committee.hidden = false;
  assert.deepEqual(plain(sync(env)), []);
});

test("syncTarget: 150件超の長い日本語マイプロ項目と別名が 9KB 制限内にチャンク保存される", () => {
  const env = baseWorld();
  const { mypro, form, detail } = env.vm;
  mypro.rows = new Map(); mypro.metas = []; mypro.maxRows = 1000;
  const longBudget = "26年度後期マイプロ_" + "長い予算名".repeat(10);
  const items = Array.from({ length: 155 }, (_, i) => ({ item: `長い項目名${i}_` + "あ".repeat(30), amount: 1000 + i }));
  seedTitledBlocks(mypro, [{ title: longBudget, items }]);
  const q = form.items.find((i: any) => i.id === 5);
  const labels = items.map(it => `${longBudget}｜${it.item}`);
  setChoicesKeepingNav(q, labels, detail, true);
  assert.deepEqual(plain(sync(env)), []);
  const chunkKeys = Object.keys(env.propsStore).filter(k => /^SYNC_3_\d+$/.test(k));
  assert.ok(chunkKeys.length > 0, Object.keys(env.propsStore).join(","));
  const state = F.getJsonProp(env.props, "SYNC_3");
  assert.equal(state.rows.length, 155);
  assert.equal(state.choices.length, 155);
  for (const [k, v] of Object.entries(env.propsStore)) {
    assert.ok(Buffer.byteLength(String(v), "utf8") <= 9000, k);
  }
  const newLabels = items.map((_, i) => `${longBudget}｜改名${i}_` + "い".repeat(30));
  setChoicesKeepingNav(q, newLabels, detail, true);
  sync(env);
  assert.ok(Object.keys(env.propsStore).some(k => /^ALIASES_\d+$/.test(k)), Object.keys(env.propsStore).join(","));
  const aliases = F.getJsonProp(env.props, "ALIASES");
  assert.equal(aliases.length, 155);
  assert.equal(aliases[0].kind, "マイプロジェクト予算");
  assert.ok(aliases.some((a: any) => a.fromI === items[0].item && a.toI.startsWith("改名0_")));
  for (const [k, v] of Object.entries(env.propsStore)) {
    assert.ok(Buffer.byteLength(String(v), "utf8") <= 9000, k);
  }
  assert.deepEqual(plain(sync(env)), []);
});

test("syncTarget: 旧形式 frId(id のみ)を読み、シート変更時に state の sinceRow を保持して新形式へ移行する", () => {
  const env = baseWorld();
  const { committee } = env.vm;
  sync(env);
  const st = JSON.parse(env.propsStore.SYNC_1);
  const first = st.rows.find((r: any) => r[2] === "活動支援金");
  for (const m of committee.metas.filter(m => m.key === "frId")) m.value = m.value.split(":")[0];
  st.rows = st.rows.map((r: any) => [r[0], r[1], r[2], r[2] === "活動支援金" ? 7 : 0]);
  env.props.setProperty("SYNC_1", JSON.stringify(st));
  // 未変更なら高速経路で metadata 読み取りを省略しつつ state を保つ
  assert.deepEqual(plain(sync(env)), []);
  assert.equal(JSON.parse(env.propsStore.SYNC_1).rows.find((r: any) => r[2] === "活動支援金")[3], 7);
  // シート側で項目名を変えると metadata を読み、旧形式 id のみの frId を id:sinceRow へ移行する
  put(committee, 2, 2, "活動支援金改");
  sync(env);
  const meta = committee.metas.find(m => m.key === "frId" && m.value.startsWith(first[0] + ":"));
  assert.ok(meta);
  assert.equal(meta.value, `${first[0]}:7`);
  assert.equal(JSON.parse(env.propsStore.SYNC_1).rows.find((r: any) => r[2] === "活動支援金改")[3], 7);
  assert.equal(committee.metas.filter(m => m.key === "frId" && m.row === 2).length, 1);
});

test("endRehearsal: REHEARSAL_* が本番 ID ならトリガー削除・掃除の前に即エラー", () => {
  const env = baseWorld();
  env.props.setProperties({
    REHEARSAL_SHEET_ID: "PROD_S", REHEARSAL_FORM_ID: "REH_F", REHEARSAL_SYNC_0: "{}",
    FORM_ID: "FORM1", SHEET_ID: "SHEET1",
  });
  let triggerLookup = 0;
  const deleted: string[] = [];
  ctx.ScriptApp = {
    getProjectTriggers: () => { triggerLookup++; return []; },
    deleteTrigger: (t: any) => { deleted.push(t.id); },
  };
  assert.throws(() => F.endRehearsal(), /本番/);
  assert.equal(triggerLookup, 0);
  assert.deepEqual(deleted, []);
  assert.equal(env.propsStore.REHEARSAL_SHEET_ID, "PROD_S");
  assert.equal(env.propsStore.REHEARSAL_SYNC_0, "{}");
  env.props.setProperties({ REHEARSAL_SHEET_ID: "REH_S", REHEARSAL_FORM_ID: "PROD_F" });
  assert.throws(() => F.endRehearsal(), /本番/);
  assert.equal(triggerLookup, 0);
  assert.equal(env.propsStore.REHEARSAL_SHEET_ID, "REH_S");
});

function sheetSnap(sh: MockSheet) {
  return JSON.stringify({
    rows: [...sh.rows.entries()].map(([r, cols]) => [r, [...cols.entries()].map(([c, cl]) => [c, cl.v, cl.f])]),
    metas: sh.metas.map(m => [m.key, m.value, m.row]),
    maxRows: sh.maxRows, maxColumns: sh.maxColumns, hidden: sh.hidden,
  });
}

function makeMigrateTestForm(id: string) {
  const form = new MockForm(id, []);
  const add = (it: MockItem) => { it.owner = form; form.items.push(it); return it; };
  const page = (title: string) => add(new MockItem("p-" + title, title, ItemType.PAGE_BREAK));
  const choice = (itId: number, title: string, vals: string[]) => add(new MockItem(itId, title, ItemType.MULTIPLE_CHOICE, vals.map(v => new MockChoice(v))));
  page("振込口座登録");
  page("予算選択"); choice(1, "予算選択", ["ハウス予算", "委員会予算", "クラブ予算", "マイプロジェクト予算"]);
  page("ハウス選択"); choice(2, "ハウス名", ["選択肢 1"]); choice(3, "ハウス予算項目", ["選択肢 1"]);
  page("委員会選択"); choice(4, "委員会名選択", ["選択肢 1"]);
  page("クラブ名選択"); choice(5, "クラブ名選択", ["選択肢 1"]);
  page("マイプロジェクト選択"); choice(6, "マイプロジェクト選択", ["選択肢 1"]);
  page("費用詳細入力");
  page("レシート写真・領収書写真/PDFのアップロード");
  return form;
}

function cloneSheet(sh: MockSheet, opts: any = {}) {
  const c = new MockSheet(sh.name, { maxRows: sh.maxRows, maxColumns: sh.maxColumns });
  c.hidden = sh.hidden;
  c.formUrl = opts.formUrl !== undefined ? opts.formUrl : sh.formUrl;
  c.filter = sh.filter;
  for (const [r, cols] of sh.rows) {
    const row = new Map();
    for (const [col, cl] of cols) row.set(col, { v: cl.v, f: cl.f });
    c.rows.set(r, row);
  }
  c.metas = sh.metas.map(m => ({ key: m.key, value: m.value, row: m.row, sheet: c }));
  return c;
}

function cloneForm(form: MockForm, id: string) {
  const items = form.items.map((it, idx) => new MockItem("reh-" + idx, it.title, it.type, it.choices.map(c => new MockChoice(c.value, c.page, c.nav))));
  const f = new MockForm(id, items);
  const byTitle = new Map(items.map(it => [it.title, it]));
  for (const it of items) for (const c of it.choices) if (c.page && byTitle.has(c.page.getTitle())) c.page = byTitle.get(c.page.getTitle());
  return f;
}

test("step1_createTestForm: 本番シートへの書き込み・メタデータ変更・SYNC更新を行わない", () => {
  const env = baseWorld();
  const prodSS = env.vm.ss;
  prodSS.id = "PROD_S";
  env.spreadsheets.set("PROD_S", prodSS);
  const testForm = makeMigrateTestForm("TEST_F");
  env.addForm(testForm);
  ctx.DriveApp = {
    getFileById: (id: string) => {
      assert.equal(id, "PROD_F");
      return { makeCopy: (_name: string, _folder: any) => ({ getId: () => "TEST_F" }) };
    },
    getRootFolder: () => ({}),
  };
  env.props.setProperties({ SYNC_0: "keep", ALIASES: "keep-aliases" });
  const sheets = prodSS.getSheets();
  const before = sheets.map(sheetSnap);
  const writesBefore = sheets.map(s => s.writes);
  const metasBefore = sheets.map(s => JSON.stringify(s.metas.map(m => [m.key, m.value, m.row])));
  ctx.console = { log() {} };
  F.step1_createTestForm();
  assert.deepEqual(prodSS.getSheets().map(sheetSnap), before);
  assert.deepEqual(prodSS.getSheets().map(s => s.writes), writesBefore);
  assert.deepEqual(prodSS.getSheets().map(s => JSON.stringify(s.metas.map(m => [m.key, m.value, m.row]))), metasBefore);
  assert.equal(env.propsStore.SYNC_0, "keep");
  assert.equal(env.propsStore.ALIASES, "keep-aliases");
  assert.equal(env.propsStore.SYNC_1, undefined);
  assert.equal(env.propsStore.FORM_ID, "TEST_F");
  assert.equal(env.propsStore.SHEET_ID, "PROD_S");
  assert.equal(env.propsStore.TEST_FORM_ID, "TEST_F");
  const vals = (title: string) => testForm.items.find(i => i.title === title && i.type !== ItemType.PAGE_BREAK)!.choices.map(c => c.getValue());
  assert.ok(vals("委員会名選択").includes("26年度後期委員会A｜活動支援金"));
  assert.ok(vals("委員会名選択").includes("26年度後期委員会A｜事業費"));
  assert.ok(vals("委員会名選択").includes("選択肢 1"));
  assert.deepEqual(plain(vals("ハウス名").filter(v => !F.isPlaceholder(v))), ["ハウスA"]);
  assert.ok(vals("ハウス予算項目").includes("活動支援金"));
  assert.ok(vals("ハウス予算項目").includes("備品"));
  assert.ok(vals("クラブ名選択").includes("26年度後期クラブA｜活動支援金"));
  assert.ok(vals("マイプロジェクト選択").includes("26年度後期マイプロ_映画交流会｜映画交流会"));
  const ph = testForm.items.find(i => i.title === "委員会名選択")!.choices.find(c => c.getValue() === "選択肢 1");
  assert.ok(ph);
  assert.equal(ph!.getPageNavigationType(), PageNavigationType.GO_TO_PAGE);
  assert.equal(ph!.getGotoPage()!.title, "費用詳細入力");
});

test("prepareRehearsal + rehearseSync: 本番の FORM_ID/SHEET_ID/SYNC_*/トリガーを触らずリハーサルだけ同期する", () => {
  const env = baseWorld();
  const { form, ss } = env.vm;
  env.props.setProperties({ FORM_ID: "FORM1", SHEET_ID: "SHEET1" });
  sync(env);
  const liveProps = JSON.parse(JSON.stringify(env.propsStore));
  const liveSheetsSnap = ss.getSheets().map(sheetSnap);
  const liveWritten = ss.getSheets().map(s => s.writes);
  const formSnap = () => JSON.stringify(form.items.map((it: any) => [it.id.toString(), it.title, it.choices.map((c: any) => [c.getValue(), c.getPageNavigationType(), c.getGotoPage() ? c.getGotoPage().getTitle() : null])]));
  const liveFormSnap = formSnap();
  const triggers = [{ id: "prod", handler: "onBudgetChange", sourceId: "SHEET1" }];
  const deleted: string[] = [];
  ctx.ScriptApp = {
    getProjectTriggers: () => triggers.slice(),
    deleteTrigger: (t: any) => { deleted.push(t.id); },
  };
  const rehURL = "https://example.test/rehearsal-form";
  const rehSheets = ss.getSheets().map(s => cloneSheet(s, s.name === "フォームの回答" ? { formUrl: rehURL } : {}));
  const rehPC = rehSheets.find(s => s.name === "プロセスチェックシート")!;
  putFormula(rehPC, 3, 1, "=ARRAYFORMULA('フォームの回答'!A3:G4600)");
  env.addSpreadsheet(new MockSpreadsheet("REH_S", rehSheets));
  const rehForm = cloneForm(form, "REH_F");
  env.addForm(rehForm);
  const origOpenByUrl = ctx.FormApp.openByUrl;
  ctx.FormApp.openByUrl = (url: string) => {
    if (url === rehURL) return rehForm;
    throw new Error("unexpected url: " + url);
  };
  const copiedNames: string[] = [];
  ctx.DriveApp = {
    getRootFolder: () => ({}),
    getFileById: (id: string) => ({
      makeCopy: (name: string) => { copiedNames.push(id + ":" + name); return { getId: () => "REH_S" }; },
      getName: () => "file-" + id,
      setName: (_n: string) => {},
      getUrl: () => "https://example.test/file/" + id,
      getParents: () => ({ hasNext: () => false, next: () => null }),
      setTrashed: (_v: boolean) => {},
    }),
  };
  ctx.console = { log() {} };
  try {
    F.prepareRehearsal();
    assert.equal(env.propsStore.REHEARSAL_SHEET_ID, "REH_S");
    assert.equal(env.propsStore.REHEARSAL_FORM_ID, "REH_F");
    for (let i = 0; i < 4; i++) assert.ok(env.propsStore[`REHEARSAL_SYNC_${i}`], `REHEARSAL_SYNC_${i}`);
    const liveNow = Object.fromEntries(Object.entries(env.propsStore).filter(([k]) => !k.startsWith("REHEARSAL_")));
    assert.deepEqual(plain(liveNow), plain(liveProps));
    for (let i = 0; i < 4; i++) assert.deepEqual(plain(JSON.parse(env.propsStore[`SYNC_${i}`])), plain(JSON.parse(liveProps[`SYNC_${i}`])));
    assert.deepEqual(ss.getSheets().map(sheetSnap), liveSheetsSnap);
    assert.deepEqual(ss.getSheets().map(s => s.writes), liveWritten);
    assert.equal(formSnap(), liveFormSnap);
    assert.deepEqual(plain(deleted), []);
    assert.deepEqual(plain(triggers), [{ id: "prod", handler: "onBudgetChange", sourceId: "SHEET1" }]);
    assert.ok(copiedNames.some(x => x.startsWith("PROD_S:")));
    const res2 = F.rehearseSync();
    assert.ok(Array.isArray(res2));
    const liveNow2 = Object.fromEntries(Object.entries(env.propsStore).filter(([k]) => !k.startsWith("REHEARSAL_")));
    assert.deepEqual(plain(liveNow2), plain(liveProps));
    assert.deepEqual(ss.getSheets().map(sheetSnap), liveSheetsSnap);
    assert.deepEqual(plain(deleted), []);
  } finally {
    ctx.FormApp.openByUrl = origOpenByUrl;
  }
});

test("syncTarget: 単一ブロックの見出しタブにフォームから予算追加—A列上書きと SUMIFS の R[0]C1 を保つ", () => {
  const env = baseWorld();
  const { club, form, detail } = env.vm;
  sync(env);
  const q = form.items.find((i: any) => i.id === 4);
  setChoicesKeepingNav(q, [...q.choices.map((c: any) => c.getValue()), "26年度後期クラブB｜活動支援金"], detail, true);
  const res = sync(env);
  assert.ok(res.some((x: string) => x.includes("26年度後期クラブB")), JSON.stringify(res));
  const row = itemRows(club).find((it: any) => it.budget === "26年度後期クラブB");
  assert.ok(row, JSON.stringify(itemRows(club)));
  assert.equal(row.aRaw, "26年度後期クラブB");
  assert.equal(row.item, "活動支援金");
  assert.equal(club.peek(row.row, 1)?.v, "26年度後期クラブB");
  assert.equal(club.peek(row.row, 2)?.v, "活動支援金");
  const df = club.peek(row.row, 4)?.f || "";
  const ef = club.peek(row.row, 5)?.f || "";
  assert.ok(df.includes("R[0]C1"), df);
  assert.ok(!/R\[-\d+\]C2/.test(df), df);
  assert.ok(ef.includes("R[0]C1"), ef);
  assert.ok(!/R\[-\d+\]C2/.test(ef), ef);
  assert.ok(df.includes("C103:C103"), df);
  assert.ok(df.includes("R[0]C2"), df);
  assert.ok(df.includes("C88:C88"), df);
  assert.ok(ef.includes("C103:C103"), ef);
  assert.ok(ef.includes("R[0]C2"), ef);
  assert.ok(ef.includes("C89:C89"), ef);
});

test("syncTarget: 見出しブロック内でコピー/編集して A 列に予算名を入れると SUMIFS が R[0]C1 に切り替わる", () => {
  const env = baseWorld();
  const { mypro, form } = env.vm;
  sync(env);
  mypro.insertRowAfter(3);
  for (let c = 1; c <= 5; c++) {
    const src = mypro.peek(3, c);
    const dst = mypro.cell(4, c);
    dst.v = src?.v ?? "";
    dst.f = src?.f ?? null;
  }
  assert.ok((mypro.peek(4, 4)?.f || "").includes("R[-2]C2"));
  put(mypro, 4, 1, "26年度後期マイプロ_映画交流会");
  put(mypro, 4, 2, "懇親会");
  const res = sync(env);
  assert.ok(res.some((x: string) => x.includes("懇親会")), JSON.stringify(res));
  const row = itemRows(mypro).find((it: any) => it.item === "懇親会");
  assert.ok(row);
  assert.equal(row.budget, "26年度後期マイプロ_映画交流会");
  const df = mypro.peek(4, 4)?.f || "";
  const ef = mypro.peek(4, 5)?.f || "";
  assert.ok(df.includes("R[0]C1"), df);
  assert.ok(!/R\[-\d+\]C2/.test(df), df);
  assert.ok(ef.includes("R[0]C1"), ef);
  assert.ok(!/R\[-\d+\]C2/.test(ef), ef);
  assert.ok((mypro.peek(3, 4)?.f || "").includes("R[-2]C2"));
  const q = form.items.find((i: any) => i.id === 5);
  assert.ok(q.choices.some((c: any) => c.getValue() === "26年度後期マイプロ_映画交流会｜懇親会"));
});

test("syncTarget: 見出しブロック内の手入力行(A列で予算名を上書き)に R[0]C1 の SUMIFS を補完する", () => {
  const env = baseWorld();
  const { mypro, form } = env.vm;
  sync(env);
  mypro.insertRowAfter(3);
  put(mypro, 4, 1, "26年度後期マイプロ_別会");
  put(mypro, 4, 2, "懇親会");
  put(mypro, 4, 3, 7777);
  const res = sync(env);
  assert.ok(res.some((x: string) => x.includes("懇親会")), JSON.stringify(res));
  const row = itemRows(mypro).find((it: any) => it.item === "懇親会");
  assert.ok(row);
  assert.equal(row.budget, "26年度後期マイプロ_別会");
  assert.equal(mypro.peek(4, 3)?.v, 7777);
  const df = mypro.peek(4, 4)?.f || "";
  const ef = mypro.peek(4, 5)?.f || "";
  assert.ok(df.includes("プロセスチェックシート") && df.includes("R[0]C1"), df);
  assert.ok(ef.includes("プロセスチェックシート") && ef.includes("R[0]C1"), ef);
  assert.ok(!/R\[-\d+\]C2/.test(df), df);
  const q = form.items.find((i: any) => i.id === 5);
  assert.ok(q.choices.some((c: any) => c.getValue() === "26年度後期マイプロ_別会｜懇親会"));
});

test("syncTarget: 単一表ハウスタブにフォームから新しいハウスを追加すると全既存項目の行が入る", () => {
  const { env, house, detail, qName } = singleTableHouseWorld();
  sync(env);
  setChoicesKeepingNav(qName, ["ハウスA", "ハウスB", "ハウスC"], detail, false);
  const res = sync(env);
  assert.ok(res.some((x: string) => x.includes("ハウスC")), JSON.stringify(res));
  const rows = itemRows(house).filter((it: any) => it.budget === "ハウスC");
  assert.deepEqual(plain(rows.map((it: any) => it.item)).sort(), ["備品", "活動支援金"].sort());
  for (const it of rows) {
    assert.equal(house.peek(it.row, 1)?.v, "ハウスC");
    assert.equal(house.peek(it.row, 3)?.v ?? "", "");
    const df = house.peek(it.row, 4)?.f || "";
    const ef = house.peek(it.row, 5)?.f || "";
    assert.ok(df.includes("R[0]C1"), df);
    assert.ok(!/R\[-\d+\]C2/.test(df), df);
    assert.ok(ef.includes("R[0]C1"), ef);
    assert.equal(house.metas.filter(m => m.key === "frId" && m.row === it.row).length, 1);
  }
  assert.equal(house.peek(2, 3)?.v, 111000);
  assert.ok(itemRows(house).some((it: any) => it.budget === "ハウスA" && it.item === "活動支援金"));
});

test("syncTarget: 単一表ハウスタブにフォームから新しい項目を追加すると全ハウスに行が入る", () => {
  const { env, house, detail, qItem } = singleTableHouseWorld();
  sync(env);
  setChoicesKeepingNav(qItem, ["活動支援金", "備品", "交通費"], detail, true);
  const res = sync(env);
  assert.ok(res.some((x: string) => x.includes("交通費")), JSON.stringify(res));
  const rows = itemRows(house).filter((it: any) => it.item === "交通費");
  assert.deepEqual(plain(rows.map((it: any) => it.budget)).sort(), ["ハウスA", "ハウスB"].sort());
  for (const it of rows) {
    assert.equal(house.peek(it.row, 1)?.v, it.budget);
    assert.equal(house.peek(it.row, 2)?.v, "交通費");
    const df = house.peek(it.row, 4)?.f || "";
    assert.ok(df.includes("R[0]C1"), df);
    assert.ok(!/R\[-\d+\]C2/.test(df), df);
  }
});

test("syncTarget: 項目の改名と並び替えを同じ編集で行っても予算額・SUMIFS・別名が保たれる", () => {
  const env = baseWorld();
  const { committee, form, detail, pc } = env.vm;
  sync(env);
  const beforeAmount = committee.peek(2, 3)?.v;
  const beforeD = committee.peek(2, 4)?.f;
  const beforeE = committee.peek(2, 5)?.f;
  const q = form.items.find((i: any) => i.id === 3);
  setChoicesKeepingNav(q, ["26年度後期委員会A｜事業費", "26年度後期委員会A｜運営費"], detail, true);
  const res = sync(env);
  assert.ok(res.some((x: string) => x.includes("運営費")), JSON.stringify(res));
  assert.deepEqual(plain(q.choices.map((c: any) => c.getValue())), ["26年度後期委員会A｜事業費", "26年度後期委員会A｜運営費"]);
  const rows = itemRows(committee);
  assert.equal(rows.length, 2);
  const moved = rows.find((it: any) => it.item === "運営費");
  assert.ok(moved);
  assert.equal(committee.peek(moved.row, 3)?.v, beforeAmount);
  assert.equal(committee.peek(moved.row, 4)?.f, beforeD);
  assert.equal(committee.peek(moved.row, 5)?.f, beforeE);
  assert.ok(!rows.some((it: any) => it.item === "活動支援金"));
  const aliases = JSON.parse(env.propsStore.ALIASES);
  assert.ok(aliases.some((a: any) => a.kind === "委員会予算" && a.fromB === "26年度後期委員会A" && a.fromI === "活動支援金" && a.toB === "26年度後期委員会A" && a.toI === "運営費"), JSON.stringify(aliases));
  assert.ok(pc.getRange(4, 2).getFormula().includes("活動支援金"));
  assert.ok(pc.getRange(4, 3).getFormula().includes("運営費"));
  const st = JSON.parse(env.propsStore.SYNC_1);
  assert.deepEqual(plain(st.rows.map((r: any) => [r[1], r[2]]).sort()), [["26年度後期委員会A", "事業費"], ["26年度後期委員会A", "運営費"]].sort());
});

test("diffChoices: 改名と並び替えが同時でも同一予算/項目の組を rename にする", () => {
  assert.deepEqual(plain(F.diffChoices(["B｜旧", "A｜x"], ["A｜x", "B｜新"])), { renames: [["B｜旧", "B｜新"]], deletes: [], adds: [] });
  assert.deepEqual(plain(F.diffChoices(["旧｜I", "A｜x"], ["A｜x", "新｜I"])), { renames: [["旧｜I", "新｜I"]], deletes: [], adds: [] });
});

test("syncTarget: ハウス項目削除で 1 項目だけのハウスブロックが空になってもハウスは消えない", () => {
  const env = baseWorld();
  const { house, form, detail } = env.vm;
  house.rows = new Map(); house.metas = []; house.maxRows = 100; house.maxColumns = 10;
  seedTitledBlocks(house, [
    { title: "ハウスA", items: [{ item: "活動支援金", amount: 111000 }] },
    { title: "ハウスB", items: [{ item: "活動支援金", amount: 222000 }, { item: "備品", amount: 333000 }] },
  ]);
  const qName = form.items.find((i: any) => i.id === 1);
  const qItem = form.items.find((i: any) => i.id === 2);
  setChoicesKeepingNav(qName, ["ハウスA", "ハウスB"], detail, false);
  setChoicesKeepingNav(qItem, ["活動支援金", "備品"], detail, true);
  sync(env);
  setChoicesKeepingNav(qItem, ["備品"], detail, true);
  sync(env);
  const res2 = sync(env);
  assert.deepEqual(plain(qName.choices.map((c: any) => c.getValue())), ["ハウスA", "ハウスB"]);
  assert.ok(!res2.some((x: string) => x.includes("ハウスA") && x.includes("-")), JSON.stringify(res2));
  let blocks = F.parseBlocks(house).blocks;
  assert.deepEqual(plain(blocks.map((b: any) => b.title)), ["ハウスA", "ハウスB"]);
  assert.equal(blocks[0].items.length, 0);
  assert.deepEqual(plain(blocks[1].items.map((it: any) => it.item)), ["備品"]);
  assert.ok(!itemRows(house).some((it: any) => it.item === "活動支援金"));
  assert.ok(blocks[0].templates.some((t: any) => t.hasPc));
  setChoicesKeepingNav(qItem, ["備品", "交通費"], detail, true);
  const res3 = sync(env);
  assert.ok(res3.some((x: string) => x.includes("交通費")), JSON.stringify(res3));
  blocks = F.parseBlocks(house).blocks;
  assert.deepEqual(plain(blocks.map((b: any) => b.items.map((it: any) => it.item))), [["交通費"], ["備品", "交通費"]]);
  const f = house.peek(blocks[0].items[0].row, 4)?.f || "";
  assert.ok(f.includes("プロセスチェックシート") && (f.includes("R[-2]C2") || f.includes("R[0]C1")), f);
});

test("periodicSync: 選択肢の区切りが半角 | や前後空白に変わっても検知して同期・正規化する", () => {
  const env = baseWorld();
  env.props.setProperties({ FORM_ID: "FORM1", SHEET_ID: "SHEET1" });
  sync(env);
  const q = env.vm.form.items.find((i: any) => i.id === 3);
  setChoicesKeepingNav(q, [" 26年度後期委員会A|活動支援金 ", "26年度後期委員会A｜事業費"], env.vm.detail, true);
  let opened = 0;
  const origOpen = ctx.SpreadsheetApp.openById;
  ctx.SpreadsheetApp.openById = (id: string) => { opened++; return origOpen(id); };
  ctx.DriveApp = { getFileById: () => ({ getLastUpdated: () => new Date(Date.now() - 100000) }) };
  try {
    F.periodicSync();
    assert.ok(opened > 0);
    assert.deepEqual(plain(q.choices.map((c: any) => c.getValue())), ["26年度後期委員会A｜活動支援金", "26年度後期委員会A｜事業費"]);
    assert.equal(itemRows(env.vm.committee).length, 2);
  } finally {
    ctx.SpreadsheetApp.openById = origOpen;
  }
});

test("aggFormulas: 回答の区切りが半角 | でも集計できる正規表現 [｜|] を使う", () => {
  const env = setupEnv();
  const resp = env.addSheet(makeRespSheet());
  const ss = new MockSpreadsheet("SS", [resp]);
  const f = F.aggFormulas(ss, 112, 4600, []);
  assert.ok(f.name.includes('REGEXEXTRACT(sel_v,"^[^｜|]*")'), f.name);
  assert.ok(f.item.includes('REGEXMATCH(sel_v,"[｜|]")'), f.item);
  assert.ok(f.item.includes('REGEXEXTRACT(sel_v,"[｜|](.*)$")'), f.item);
  assertLegalSheetIds(f.name);
  assertLegalSheetIds(f.item);
});

test("setJsonProp: 追加チャンク→base→不要チャンク削除の順で書き、余剰チャンクを消す", () => {
  const ops: [string, string][] = [];
  const store: Record<string, string> = {};
  const p = {
    getProperty(k: string) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; },
    setProperty(k: string, v: any) { ops.push(["set", k]); store[k] = String(v); },
    deleteProperty(k: string) { ops.push(["del", k]); delete store[k]; },
    getKeys() { return Object.keys(store); },
  };
  F.setJsonProp(p, "K", "x".repeat(14000));
  assert.ok(store.K_1);
  const setBase = ops.findIndex(([op, k]) => op === "set" && k === "K");
  const setChunk = ops.findIndex(([op, k]) => op === "set" && k === "K_1");
  assert.ok(setChunk >= 0 && setChunk < setBase, JSON.stringify(ops));
  ops.length = 0;
  F.setJsonProp(p, "K", "short");
  assert.equal(store.K_1, undefined);
  const baseIdx = ops.findIndex(([op, k]) => op === "set" && k === "K");
  const delIdx = ops.findIndex(([op, k]) => op === "del" && k === "K_1");
  assert.ok(baseIdx >= 0 && delIdx > baseIdx, JSON.stringify(ops));
  assert.equal(F.getJsonProp(p, "K"), "short");
});

test("migrate: コピーシートでは COPY_ prefix を使い本番 SYNC_*/ALIASES/ITEM_IDS を変更しない", () => {
  const env = setupEnv();
  const form = makeMigrateTestForm("COPY_FORM");
  env.addForm(form);
  const resp = env.addSheet(makeRespSheet());
  const pc = env.addSheet(new MockSheet("プロセスチェックシート", { maxRows: 1000, maxColumns: 10 }));
  put(pc, 3, 1, "見出し");
  putFormula(pc, 4, 1, "=ARRAYFORMULA('フォームの回答'!A3:G4600)");
  const committee = env.addSheet(new MockSheet("26年度後期委員会別予算", { maxRows: 100, maxColumns: 10 }));
  seedSingleTable(committee, [
    { budget: "26年度後期委員会A", item: "活動支援金", amount: 100000 },
    { budget: "26年度後期委員会A", item: "事業費", amount: 200000 },
  ]);
  const club = env.addSheet(new MockSheet("26年度後期クラブ別予算", { maxRows: 100, maxColumns: 10 }));
  seedTitledBlocks(club, [{ title: "26年度後期クラブA", items: [{ item: "活動支援金", amount: 300000 }] }]);
  const mypro = env.addSheet(new MockSheet("26年度後期マイプロ別予算", { maxRows: 100, maxColumns: 10 }));
  seedTitledBlocks(mypro, [{ title: "26年度後期マイプロ_映画交流会", items: [{ item: "映画交流会", amount: 400000 }] }]);
  const house = env.addSheet(new MockSheet("26年度ハウス予算", { maxRows: 100, maxColumns: 10 }));
  seedTitledBlocks(house, [{ title: "ハウスA", items: [{ item: "活動支援金", amount: 111000 }] }]);
  const ss = env.addSpreadsheet(new MockSpreadsheet("COPY_S", [resp, pc, committee, club, mypro, house]));
  ctx.console = { log() {} };
  env.props.setProperties({
    FORM_ID: "PROD_F", SHEET_ID: "PROD_S",
    SYNC_0: "prod-sync-0", SYNC_1: "prod-sync-1", SYNC_2: "prod-sync-2", SYNC_3: "prod-sync-3",
    ALIASES: "prod-aliases", ITEM_IDS: "prod-item-ids",
  });
  const before = { ...env.propsStore };
  const res = F.migrate(form, ss);
  assert.ok(res);
  for (const k of ["SYNC_0", "SYNC_1", "SYNC_2", "SYNC_3", "ALIASES", "ITEM_IDS", "FORM_ID", "SHEET_ID"]) {
    assert.equal(env.propsStore[k], before[k], k);
  }
  for (let i = 0; i < 4; i++) assert.ok(env.propsStore[`COPY_SYNC_${i}`], `COPY_SYNC_${i}`);
  assert.ok(env.propsStore.COPY_ALIASES);
  assert.ok(env.propsStore.COPY_ITEM_IDS);
  const q = form.items.find((i: any) => i.title === "委員会名選択");
  assert.ok(q.choices.some((c: any) => c.getValue() === "26年度後期委員会A｜活動支援金"));
  assert.ok(Object.keys(env.propsStore).every(k => !k.startsWith("SYNC_") || before[k] === env.propsStore[k]));
});

test("step2_migrateCopy: コピー移行は COPY_* だけを更新し本番プロパティを触らない", () => {
  const { env, form, ss } = freshCopyMigrateWorld();
  ctx.console = { log() {} };
  env.props.setProperties({
    FORM_ID: "PROD_F", SHEET_ID: "PROD_S",
    SYNC_0: "prod-sync-0", SYNC_1: "prod-sync-1", SYNC_2: "prod-sync-2", SYNC_3: "prod-sync-3",
    ALIASES: "prod-aliases", ITEM_IDS: "prod-item-ids",
  });
  const before = { ...env.propsStore };
  const origOpenByUrl = ctx.FormApp.openByUrl;
  const origDriveApp = ctx.DriveApp;
  ctx.FormApp.openByUrl = (url: string) => {
    if (url === "https://example.test/copy-form") return form;
    throw new Error("unexpected form url: " + url);
  };
  ctx.DriveApp = {
    getRootFolder: () => ({}),
    getFileById: (id: string) => {
      assert.equal(id, "PROD_S");
      return { makeCopy: (_name: string, _folder: any) => ({ getId: () => "COPY_S" }) };
    },
  };
  try {
    F.step2_migrateCopy();
    for (const k of ["FORM_ID", "SHEET_ID", "SYNC_0", "SYNC_1", "SYNC_2", "SYNC_3", "ALIASES", "ITEM_IDS"]) {
      assert.equal(env.propsStore[k], before[k], k);
    }
    assert.equal(env.propsStore.COPY_SHEET_ID, "COPY_S");
    assert.equal(env.propsStore.COPY_FORM_ID, "COPY_FORM");
    for (let i = 0; i < 4; i++) assert.ok(env.propsStore[`COPY_SYNC_${i}`], `COPY_SYNC_${i}`);
    assert.ok(env.propsStore.COPY_ALIASES);
    assert.ok(env.propsStore.COPY_ITEM_IDS);
    const q = form.items.find((i: any) => i.title === "委員会名選択");
    assert.ok(q.choices.some((c: any) => c.getValue() === "26年度後期委員会A｜活動支援金"));
  } finally {
    ctx.FormApp.openByUrl = origOpenByUrl;
    ctx.DriveApp = origDriveApp;
  }
});

test("migrateProduction: リハーサル時は FORM_ID/SHEET_ID を上書きせず同期トリガーも触らない", () => {
  const { env, form } = freshCopyMigrateWorld();
  ctx.console = { log() {} };
  env.props.setProperties({
    ALLOW_PROD: "yes", REHEARSAL_SHEET_ID: "COPY_S", REHEARSAL_FORM_ID: "COPY_FORM",
    FORM_ID: "PROD_F", SHEET_ID: "PROD_S",
    SYNC_0: "prod-sync-0", SYNC_1: "prod-sync-1", SYNC_2: "prod-sync-2", SYNC_3: "prod-sync-3",
    ALIASES: "prod-aliases", ITEM_IDS: "prod-item-ids",
  });
  const before = { ...env.propsStore };
  let triggerLookups = 0;
  ctx.ScriptApp = {
    getProjectTriggers: () => { triggerLookups++; return []; },
    deleteTrigger: () => { triggerLookups++; },
  };
  F.migrateProduction();
  assert.equal(env.propsStore.ALLOW_PROD, undefined);
  assert.equal(triggerLookups, 0);
  for (const k of ["FORM_ID", "SHEET_ID", "SYNC_0", "SYNC_1", "SYNC_2", "SYNC_3", "ALIASES", "ITEM_IDS"]) {
    assert.equal(env.propsStore[k], before[k], k);
  }
  assert.ok(env.propsStore.COPY_SYNC_0);
  assert.ok(form.items.find((i: any) => i.title === "委員会名選択").choices.some((c: any) => c.getValue() === "26年度後期委員会A｜活動支援金"));
});

test("step1_createTestForm: FORM_ID が既に本番を指していれば上書きしない", () => {
  const env = baseWorld();
  const prodSS = env.vm.ss;
  prodSS.id = "PROD_S";
  env.spreadsheets.set("PROD_S", prodSS);
  const testForm = makeMigrateTestForm("TEST_F");
  env.addForm(testForm);
  ctx.console = { log() {} };
  const origDriveApp = ctx.DriveApp;
  ctx.DriveApp = {
    getRootFolder: () => ({}),
    getFileById: (id: string) => {
      assert.equal(id, "PROD_F");
      return { makeCopy: (_name: string, _folder: any) => ({ getId: () => "TEST_F" }) };
    },
  };
  env.props.setProperties({ FORM_ID: "PROD_F", SHEET_ID: "PROD_S" });
  try {
    F.step1_createTestForm();
    assert.equal(env.propsStore.FORM_ID, "PROD_F");
    assert.equal(env.propsStore.SHEET_ID, "PROD_S");
    assert.equal(env.propsStore.TEST_FORM_ID, "TEST_F");
  } finally {
    ctx.DriveApp = origDriveApp;
  }
});

test("syncTarget: 単一表ハウスの 1 項目だけのハウスも項目削除で消えず、テンプレート行を再利用できる", () => {
  const env = baseWorld();
  const { house, form, detail } = env.vm;
  house.rows = new Map(); house.metas = []; house.maxRows = 100; house.maxColumns = 10;
  seedSingleTable(house, [
    { budget: "ハウスA", item: "活動支援金", amount: 111000 },
    { budget: "ハウスB", item: "活動支援金", amount: 222000 },
    { budget: "ハウスB", item: "備品", amount: 333000 },
  ]);
  const qName = form.items.find((i: any) => i.id === 1);
  const qItem = form.items.find((i: any) => i.id === 2);
  setChoicesKeepingNav(qName, ["ハウスA", "ハウスB"], detail, false);
  setChoicesKeepingNav(qItem, ["活動支援金", "備品"], detail, true);
  sync(env);
  setChoicesKeepingNav(qItem, ["備品"], detail, true);
  sync(env);
  let data = F.parseBlocks(house);
  assert.ok(data.blocks.some((b: any) => b.templates.some((t: any) => t.aRaw === "ハウスA")));
  const res2 = sync(env);
  assert.deepEqual(plain(qName.choices.map((c: any) => c.getValue())), ["ハウスA", "ハウスB"]);
  assert.ok(!res2.some((x: string) => x.includes("ハウスA") && x.includes("-")), JSON.stringify(res2));
  assert.equal(itemRows(house).filter((it: any) => it.budget === "ハウスA").length, 0);
  setChoicesKeepingNav(qItem, ["備品", "交通費"], detail, true);
  const res3 = sync(env);
  assert.ok(res3.some((x: string) => x.includes("交通費")), JSON.stringify(res3));
  data = F.parseBlocks(house);
  const rowsA = itemRows(house).filter((it: any) => it.budget === "ハウスA");
  assert.equal(rowsA.length, 1);
  assert.equal(rowsA[0].item, "交通費");
  assert.equal(rowsA[0].aRaw, "ハウスA");
  assert.ok((house.peek(rowsA[0].row, 4)?.f || "").includes("プロセスチェックシート"));
  assert.equal(itemRows(house).filter((it: any) => it.budget === "ハウスB").length, 2);
});

test("Round-3 P2 fixes: switchSumifsToColA・複数タブ/混在ハウス・シート全行削除・リハーサル本番ガード", () => {
  // P2-4: only budget-name criterion R[-d]C2 becomes R[0]C1; later R[-d]C2 criteria remain intact
  const P = "'プロセスチェックシート'!";
  assert.equal(
    F.switchSumifsToColA(`=SUMIFS(${P}C103:C103,${P}C112:C112,R[-2]C2,${P}C113:C113,R[0]C2,${P}C88:C88,R[-3]C2)`),
    `=SUMIFS(${P}C103:C103,${P}C112:C112,R[0]C1,${P}C113:C113,R[0]C2,${P}C88:C88,R[-3]C2)`,
  );

  // P2-5: migrateProduction rejects production ID in REHEARSAL_*
  {
    const env = baseWorld();
    env.props.setProperties({ ALLOW_PROD: "yes", REHEARSAL_SHEET_ID: "PROD_S", REHEARSAL_FORM_ID: "REH_F" });
    assert.throws(() => F.migrateProduction(), /本番 ID/);
  }

  // P2-1 & P2-2: multiple house tabs + A-column override inside titled block + deleting outer titled house preserves A-override house
  {
    const env = baseWorld();
    const { house, form, detail } = env.vm;
    const house2 = env.addSheet(new MockSheet("27年度ハウス予算", { maxRows: 100, maxColumns: 10 }));
    seedTitledBlocks(house2, [{ title: "27年度ハウスC", items: [{ item: "後期ハウスコーヒーチャット", amount: 50000 }, { item: "ハウスイベント①", amount: 50000 }] }]);
    env.vm.ss.sheets.push(house2);
    // Add an A-column override house inside ハウスA's titled block on house tab 1
    house.insertRowAfter(3);
    put(house, 4, 1, "26年度ハウスX");
    put(house, 4, 2, "後期ハウスコーヒーチャット");
    put(house, 4, 3, 77000);
    const qName = form.items.find((i: any) => i.id === 1);
    const qItem = form.items.find((i: any) => i.id === 2);
    setChoicesKeepingNav(qName, ["26年度ハウスA", "26年度ハウスB", "26年度ハウスX", "27年度ハウスC"], detail, false);
    sync(env);
    // Form adds new item 交通費 -> reaches house tab 1 (including A-override ハウスX) AND house tab 2 (27年度ハウスC)
    setChoicesKeepingNav(qItem, [...qItem.choices.map((c: any) => c.getValue()), "交通費"], detail, true);
    sync(env);
    assert.ok(itemRows(house).some((it: any) => it.budget === "26年度ハウスX" && it.item === "交通費"));
    assert.ok(itemRows(house2).some((it: any) => it.budget === "27年度ハウスC" && it.item === "交通費"));
    // Form deletes 26年度ハウスA -> 26年度ハウスX row inside that block is preserved across syncs
    setChoicesKeepingNav(qName, ["26年度ハウスB", "26年度ハウスX", "27年度ハウスC"], detail, false);
    sync(env);
    sync(env);
    assert.ok(itemRows(house).some((it: any) => it.budget === "26年度ハウスX" && it.item === "後期ハウスコーヒーチャット"));
    assert.ok(plain(qName.choices.map((c: any) => c.getValue())).includes("26年度ハウスX"));
  }

  // P2-3: deleting all item rows directly from a sheet does NOT resurrect a formula-less row; sets placeholder and recovers when a row is added back
  {
    const env = baseWorld();
    const { mypro, form } = env.vm;
    sync(env);
    for (const it of itemRows(mypro).slice().reverse()) mypro.deleteRow(it.row);
    sync(env);
    assert.equal(itemRows(mypro).length, 0);
    const qMy = form.items.find((i: any) => i.id === 5);
    assert.deepEqual(plain(qMy.choices.map((c: any) => c.getValue())), ["（該当予算なし）"]);
    assert.deepEqual(plain(sync(env)), []);
    assert.equal(itemRows(mypro).length, 0);
  }
});

test("parseBlocks: 見出し行が空のミニブロックも budgetRows と一致して解析する", () => {
  const sh = new MockSheet("26年度後期マイプロ別予算", { maxRows: 100, maxColumns: 6 });
  const title1 = "26年度後期マイプロ_生け花";
  const title2 = "26年度後期マイプロ_書道";
  // 本番の見出し行 B が空のミニブロック: タイトル行・空の見出し行・A が数式の項目行・合計行
  put(sh, 1, 2, title1);
  putBoth(sh, 3, 1, title1, "=B1");
  put(sh, 3, 2, "生け花");
  put(sh, 3, 3, 1000);
  putFormula(sh, 3, 4, itemFormula(-2, 0, "C88"));
  putFormula(sh, 3, 5, itemFormula(-2, 0, "C89"));
  put(sh, 4, 2, "合計");
  putFormula(sh, 4, 3, "=SUM(R[-1]C[0])");
  // 通常の「予算項目」見出しブロック(並び順の確認用)
  put(sh, 6, 2, title2);
  put(sh, 7, 2, "予算項目");
  put(sh, 7, 3, "予算額");
  put(sh, 8, 2, "書道");
  put(sh, 8, 3, 2000);
  putFormula(sh, 8, 4, itemFormula(-2, 0, "C88"));
  putFormula(sh, 8, 5, itemFormula(-2, 0, "C89"));
  put(sh, 9, 2, "合計");
  putFormula(sh, 9, 3, "=SUM(R[-1]C[0])");

  const data = F.parseBlocks(sh);
  assert.equal(data.blocks.length, 2);
  assert.equal(data.blocks[0].title, title1);
  assert.equal(data.blocks[0].titleRow, 1);
  assert.equal(data.blocks[0].headerRow, 2);
  assert.equal(data.blocks[0].firstItemRow, 3);
  assert.equal(data.blocks[0].lastItemRow, 3);
  assert.equal(data.blocks[0].totalRow, 4);
  assert.equal(data.blocks[0].items.length, 1);
  assert.equal(data.blocks[0].items[0].budget, title1);
  assert.equal(data.blocks[0].items[0].item, "生け花");
  assert.equal(data.blocks[0].items[0].aFormula, "=B1");
  assert.equal(data.blocks[0].items[0].hasPc, true);
  assert.equal(data.blocks[1].title, title2);
  assert.equal(data.blocks[1].headerRow, 7);
  assert.equal(data.blocks[1].items[0].aFormula, "");
  const rg = sh.getRange(1, 1, data.lastRow, data.nCols);
  assert.deepEqual(
    plain(data.blocks.flatMap((b: any) => b.items.map((it: any) => [it.budget, it.item]))),
    plain(budgetRows(rg.getDisplayValues(), rg.getFormulas())),
  );
});

test("addMiniBlock: 手本が R[0]C1 と A 列 =B1 の数式を使う見出しブロックなら A 列の数式を保つ", () => {
  const sh = new MockSheet("26年度後期クラブ別予算", { maxRows: 100, maxColumns: 6 });
  const oldTitle = "26年度後期クラブA";
  put(sh, 1, 2, oldTitle);
  put(sh, 2, 2, "予算項目"); put(sh, 2, 3, "予算額"); put(sh, 2, 4, "経費申請額"); put(sh, 2, 5, "残額");
  putBoth(sh, 3, 1, oldTitle, "=B1");
  put(sh, 3, 2, "活動支援金");
  put(sh, 3, 3, 300000);
  putFormula(sh, 3, 4, singleFormula("C88"));
  putFormula(sh, 3, 5, singleFormula("C89"));
  put(sh, 4, 2, "合計");
  putFormula(sh, 4, 3, "=SUM(R[-1]C[0])");

  const created = F.addMiniBlock(sh, "26年度後期クラブB", "交通費", false, F.parseBlocks(sh));
  assert.equal(created.length, 1);
  assert.equal(created[0].budget, "26年度後期クラブB");
  assert.equal(created[0].item, "交通費");
  const data = F.parseBlocks(sh);
  const block = data.blocks.find((b: any) => b.title === "26年度後期クラブB");
  assert.ok(block);
  assert.equal(block.titleRow, 6);
  assert.equal(block.headerRow, 7);
  const row = block.items[0].row;
  assert.equal(block.items[0].budget, "26年度後期クラブB");
  assert.equal(block.items[0].item, "交通費");
  assert.equal(sh.peek(row, 1)?.f, "=B1");
  assert.equal(sh.peek(row, 2)?.v, "交通費");
  const df = sh.peek(row, 4)?.f || "";
  const ef = sh.peek(row, 5)?.f || "";
  assert.ok(df.includes("R[0]C1"), df);
  assert.ok(ef.includes("R[0]C1"), ef);
  assert.equal(sh.peek(3, 1)?.f, "=B1");
});

test("addMiniBlock: 手本の A 列が予算名の文字列で R[0]C1 を使うなら新しい見出しの予算名を A 列に入れる", () => {
  const sh = new MockSheet("26年度後期クラブ別予算", { maxRows: 100, maxColumns: 6 });
  const oldTitle = "26年度後期クラブA";
  put(sh, 1, 2, oldTitle);
  put(sh, 2, 2, "予算項目"); put(sh, 2, 3, "予算額"); put(sh, 2, 4, "経費申請額"); put(sh, 2, 5, "残額");
  put(sh, 3, 1, oldTitle);
  put(sh, 3, 2, "活動支援金");
  put(sh, 3, 3, 300000);
  putFormula(sh, 3, 4, singleFormula("C88"));
  putFormula(sh, 3, 5, singleFormula("C89"));
  put(sh, 4, 2, "合計");
  putFormula(sh, 4, 3, "=SUM(R[-1]C[0])");

  const created = F.addMiniBlock(sh, "26年度後期クラブB", "交通費", false, F.parseBlocks(sh));
  assert.equal(created.length, 1);
  const data = F.parseBlocks(sh);
  const block = data.blocks.find((b: any) => b.title === "26年度後期クラブB");
  assert.ok(block);
  const row = block.items[0].row;
  assert.equal(sh.peek(row, 1)?.v, "26年度後期クラブB");
  assert.equal(sh.peek(row, 1)?.f, null);
  assert.equal(sh.peek(row, 2)?.v, "交通費");
  assert.ok((sh.peek(row, 4)?.f || "").includes("R[0]C1"));
  assert.equal(block.items[0].aFormula, "");
});

test("renameChoiceRows / renameHouseRows: 実レイアウトの見出しブロックで見出し B を更新し A 列の数式/文字列を保つ", () => {
  const makeBlockSheet = (name: string, title: string, item: string, aMode: "formula" | "literal") => {
    const sh = new MockSheet(name, { maxRows: 50, maxColumns: 6 });
    put(sh, 1, 2, title);
    put(sh, 2, 2, "予算項目"); put(sh, 2, 3, "予算額"); put(sh, 2, 4, "経費申請額"); put(sh, 2, 5, "残額");
    if (aMode === "formula") putBoth(sh, 3, 1, title, "=B1");
    else put(sh, 3, 1, title);
    put(sh, 3, 2, item);
    putFormula(sh, 3, 4, singleFormula("C88"));
    putFormula(sh, 3, 5, singleFormula("C89"));
    put(sh, 4, 2, "合計");
    putFormula(sh, 4, 3, "=SUM(R[-1]C[0])");
    return sh;
  };

  const clubFormula = makeBlockSheet("26年度後期クラブ別予算", "26年度後期クラブA", "活動支援金", "formula");
  F.renameChoiceRows(new MockSpreadsheet("S1", [clubFormula]), { tab: /クラブ別予算$/ }, "26年度後期クラブA", "活動支援金", "26年度後期クラブB", "活動支援金");
  assert.equal(clubFormula.peek(1, 2)?.v, "26年度後期クラブB");
  assert.equal(clubFormula.peek(3, 1)?.f, "=B1");
  assert.equal(clubFormula.peek(3, 2)?.v, "活動支援金");

  const clubLiteral = makeBlockSheet("26年度後期クラブ別予算", "26年度後期クラブA", "活動支援金", "literal");
  F.renameChoiceRows(new MockSpreadsheet("S2", [clubLiteral]), { tab: /クラブ別予算$/ }, "26年度後期クラブA", "活動支援金", "26年度後期クラブB", "活動支援金");
  assert.equal(clubLiteral.peek(1, 2)?.v, "26年度後期クラブB");
  assert.equal(clubLiteral.peek(3, 1)?.v, "26年度後期クラブB");
  assert.equal(clubLiteral.peek(3, 2)?.v, "活動支援金");

  const houseFormula = makeBlockSheet("26年度ハウス予算", "ハウスA", "活動支援金", "formula");
  F.renameHouseRows(new MockSpreadsheet("S3", [houseFormula]), { tab: /ハウス予算$/ }, "ハウスA", "ハウスZ");
  assert.equal(houseFormula.peek(1, 2)?.v, "ハウスZ");
  assert.equal(houseFormula.peek(3, 1)?.f, "=B1");
  assert.equal(houseFormula.peek(3, 2)?.v, "活動支援金");

  const houseLiteral = makeBlockSheet("26年度ハウス予算", "ハウスA", "活動支援金", "literal");
  F.renameHouseRows(new MockSpreadsheet("S4", [houseLiteral]), { tab: /ハウス予算$/ }, "ハウスA", "ハウスZ");
  assert.equal(houseLiteral.peek(1, 2)?.v, "ハウスZ");
  assert.equal(houseLiteral.peek(3, 1)?.v, "ハウスZ");
  assert.equal(houseLiteral.peek(3, 2)?.v, "活動支援金");
});

test("autofillSheet: きれいなシートでは何も書かず false、A 列を本当に上書きした行だけ R[0]C1 に切り替える", () => {
  const sh = new MockSheet("26年度後期クラブ別予算", { maxRows: 50, maxColumns: 6 });
  const title = "26年度後期クラブA";
  put(sh, 1, 2, title);
  put(sh, 2, 2, "予算項目"); put(sh, 2, 3, "予算額"); put(sh, 2, 4, "経費申請額"); put(sh, 2, 5, "残額");
  putBoth(sh, 3, 1, title, "=B1");
  put(sh, 3, 2, "活動支援金");
  put(sh, 3, 3, 300000);
  putFormula(sh, 3, 4, itemFormula(-2, 0, "C88"));
  putFormula(sh, 3, 5, itemFormula(-2, 0, "C89"));
  put(sh, 4, 2, "合計");
  putFormula(sh, 4, 3, "=SUM(C3)");
  const filter = new MockFilter();
  filter.criteria.set(4, { hiddenValues: [] });
  sh.filter = filter;

  const data = F.parseBlocks(sh);
  assert.equal(F.autofillSheet(sh, data), false);
  assert.equal(sh.writes, 0);
  assert.equal(filter.removed, 0);
  assert.equal(sh.peek(3, 4)?.f, itemFormula(-2, 0, "C88"));
  assert.equal(sh.peek(4, 3)?.f, "=SUM(C3)");

  put(sh, 3, 1, "26年度後期クラブB");
  assert.equal(F.autofillSheet(sh), true);
  assert.ok(sh.writes > 0);
  const df = sh.peek(3, 4)?.f || "";
  const ef = sh.peek(3, 5)?.f || "";
  assert.ok(df.includes("R[0]C1") && !/R\[-\d+\]C2/.test(df), df);
  assert.ok(ef.includes("R[0]C1") && !/R\[-\d+\]C2/.test(ef), ef);
  assert.equal(filter.removed, 1);
  assert.equal(filter.restored, 1);
});

test("fixSums: 1 項目ブロックの単一セル SUM は書き換えない", () => {
  const sh = new MockSheet("26年度後期クラブ別予算", { maxRows: 50, maxColumns: 6 });
  put(sh, 1, 2, "26年度後期クラブA");
  put(sh, 2, 2, "予算項目");
  put(sh, 3, 2, "活動支援金");
  putFormula(sh, 3, 4, singleFormula("C88"));
  put(sh, 4, 2, "合計");
  putFormula(sh, 4, 3, "=SUM(R[-1]C[0])");
  F.fixSums(sh);
  assert.equal(sh.writes, 0);
  assert.equal(sh.peek(4, 3)?.f, "=SUM(R[-1]C[0])");
});

