// 予算タブ ⇔ フォームの選択肢を双方向同期し、AI 向けにフォームの構成(manifest)を返す。
// 本番 ID は config.js(git 管理外)の PROD_FORM_ID / PROD_SHEET_ID。

const SEP = '｜'; // 委員会・クラブ・マイプロの選択肢は「予算名｜予算項目」
const RESP_TAB = 'フォームの回答';
const PC_TAB = 'プロセスチェックシート';
const AMOUNT_COL = 103; // プロセスチェックシート CY 列 = 精算金額(int)
const CHECK_COLS = [88, 89]; // CJ = 承認, CK = 払い戻し
const KINDS = {
  // 予算選択の値: 答えるセクション、名前の質問、(ハウスのみ)項目の質問、予算タブ名
  'ハウス予算': { section: 'ハウス選択', name: 'ハウス名', item: 'ハウス予算項目', tab: /ハウス予算$/ },
  '委員会予算': { section: '委員会選択', name: '委員会名選択', tab: /委員会別予算$/ },
  'クラブ予算': { section: 'クラブ名選択', name: 'クラブ名選択', tab: /クラブ別予算$/ },
  'マイプロジェクト予算': { section: 'マイプロジェクト選択', name: 'マイプロジェクト選択', tab: /マイプロ別予算$/ },
};
const KEEP_SECTIONS = ['振込口座登録', '予算選択', ...Object.values(KINDS).map(k => k.section), '費用詳細入力', 'レシート写真・領収書写真/PDFのアップロード'];

// ---------- 純粋関数(test/gas.test.ts で検証) ----------

// 予算タブの行から [予算名, 予算項目] を取り出す。集計式(プロセスチェックシート参照)がある行だけが予算項目。
// A 列が空の行はブロック見出し(「予算項目」行の 1 つ上の B 列)を予算名にする。
function budgetRows(values, formulas) {
  const out = [];
  const s = v => String(v == null ? '' : v).trim();
  let title = '';
  values.forEach((r, i) => {
    if (values[i + 1] && s(values[i + 1][1]) === '予算項目') title = s(r[1]);
    const item = s(r[1]);
    if (item && (formulas[i] || []).some(f => String(f || '').includes(PC_TAB))) {
      out.push([s(r[0]) || title, item]);
    }
  });
  return out;
}

// 予算タブの SUMIFS(R1C1)の照合列を、名前列 → 集計用予算名列、項目列 → 集計用項目列に差し替える。
// 金額列が AMOUNT_COL でない式や、名前列で照合していない式は既に壊れているので触らない(null)。
function rewriteSumifs(f, nameCols, nameCol, itemCol) {
  const re = /'プロセスチェックシート'!C(\d+):C\1/g;
  const cols = [...f.matchAll(re)].map(m => +m[1]);
  if (!/SUMIFS/i.test(f) || cols[0] !== AMOUNT_COL || !nameCols.includes(cols[1])) return null;
  let k = 0;
  return f.replace(re, (m, c) => {
    const i = k++;
    if (i === 1) return `'${PC_TAB}'!C${nameCol}:C${nameCol}`;
    if (i === 2 && !CHECK_COLS.includes(+c)) return `'${PC_TAB}'!C${itemCol}:C${itemCol}`;
    return m;
  });
}

// 予算タブの SUMIFS で見出し行(B列)を指している予算名の条件を、同じ行の A 列参照へ切り替える
function switchSumifsToColA(f) {
  if (!f || !/SUMIFS/i.test(f) || !String(f).includes(PC_TAB)) return f;
  return String(f).replace(/('プロセスチェックシート'!C\d+:C\d+\s*,\s*'プロセスチェックシート'!C\d+:C\d+\s*,\s*)R\[-\d+\]C2/, '$1R[0]C1');
}

// 同じ列の R1C1 式から手本を選ぶ(精算金額 CY と集計用予算名列を参照する式のうち最多。2 件未満や同数なら null)
function columnFormula(formulas, nameCol) {
  const n = {};
  formulas.filter(f => f.includes(`C${AMOUNT_COL}:C${AMOUNT_COL}`) && f.includes(`C${nameCol}:C${nameCol}`)).forEach(f => { n[f] = (n[f] || 0) + 1; });
  const top = Object.entries(n).sort((x, y) => y[1] - x[1]);
  if (!top.length || top[0][1] < 2 || (top[1] && top[1][1] === top[0][1])) return null;
  return top[0][0];
}

// onChange のうち sync が要るもの: 予算タブのセル編集と、行の挿入・削除・タブの非表示など。書式変更と他のタブの編集(承認など)は飛ばす
function shouldSync(changeType, sheetName) {
  if (changeType === 'FORMAT') return false;
  if (changeType !== 'EDIT') return true;
  return Object.values(KINDS).some(k => k.tab.test(sheetName));
}

// ---------- フォーム ----------

function findItem(form, title) {
  const hit = form.getItems().filter(it => it.getType() !== FormApp.ItemType.PAGE_BREAK && it.getTitle().trim() === title);
  if (hit.length !== 1) throw new Error(`質問「${title}」が ${hit.length} 件`);
  return hit[0];
}

function choiceItem(it) {
  return it.getType() === FormApp.ItemType.LIST ? it.asListItem() : it.asMultipleChoiceItem();
}

function findPage(form, title) {
  const hit = form.getItems(FormApp.ItemType.PAGE_BREAK).map(it => it.asPageBreakItem()).filter(p => p.getTitle().trim() === title);
  if (hit.length !== 1) throw new Error(`セクション「${title}」が ${hit.length} 件`);
  return hit[0];
}

// 質問・セクションはタイトル変更に耐えるよう ID で引く。ID は ScriptProperties に保存し、無ければタイトルで探して保存する
function resolveItem(form, key, prefix = '') {
  const pr = props();
  const raw = pr.getProperty(prefix + 'ITEM_IDS');
  let saved = raw ? JSON.parse(raw) : { formId: '', ids: {} };
  const same = saved.formId === form.getId();
  let it = null;
  if (same && saved.ids[key] != null) {
    try { it = form.getItemById(saved.ids[key]); } catch (_) { it = null; }
    if (it && it.getType() === FormApp.ItemType.PAGE_BREAK) it = null;
  }
  if (!it) it = findItem(form, key);
  if (!same) saved = { formId: form.getId(), ids: {} };
  if (saved.ids[key] !== it.getId()) {
    saved.ids[key] = it.getId();
    pr.setProperty(prefix + 'ITEM_IDS', JSON.stringify(saved));
  }
  return it;
}

function resolvePage(form, key, prefix = '') {
  const pr = props();
  const raw = pr.getProperty(prefix + 'ITEM_IDS');
  let saved = raw ? JSON.parse(raw) : { formId: '', ids: {} };
  const same = saved.formId === form.getId();
  let it = null;
  if (same && saved.ids[key] != null) {
    try { it = form.getItemById(saved.ids[key]); } catch (_) { it = null; }
    if (it && it.getType() !== FormApp.ItemType.PAGE_BREAK) it = null;
  }
  if (!it) it = findPage(form, key);
  if (!same) saved = { formId: form.getId(), ids: {} };
  if (saved.ids[key] !== it.getId()) {
    saved.ids[key] = it.getId();
    pr.setProperty(prefix + 'ITEM_IDS', JSON.stringify(saved));
  }
  return typeof it.asPageBreakItem === 'function' ? it.asPageBreakItem() : it;
}

// 旧構成(予算ごとのセクション約70個)を、区分ごとに 1 セクションの構成に作り替える。
function migrateForm(form) {
  guardProd(form.getId());
  const T = FormApp.ItemType;
  const pages = {};
  const del = [];
  let section = null;
  for (const it of form.getItems()) {
    if (it.getType() === T.PAGE_BREAK) {
      section = it.getTitle().trim();
      if (KEEP_SECTIONS.includes(section) && !pages[section]) pages[section] = it.asPageBreakItem();
      else del.push(it);
    } else if (section !== null && !KEEP_SECTIONS.includes(section) && it.getTitle().trim() !== KINDS['ハウス予算'].item) {
      del.push(it);
    }
  }
  const missing = KEEP_SECTIONS.filter(s => !pages[s]);
  if (missing.length) throw new Error('セクションが見つからない: ' + missing.join(', '));
  const kindQ = choiceItem(findItem(form, '予算選択'));
  findItem(form, KINDS['ハウス予算'].item); // 無ければここで止める

  for (const k of Object.values(KINDS)) { // 削除するセクションを指す移動先を先に外す
    const q = choiceItem(findItem(form, k.name));
    q.setChoiceValues(q.getChoices().map(c => c.getValue()));
  }
  const deleted = del.map(it => it.getTitle());
  del.forEach(it => form.deleteItem(it));

  const order = KEEP_SECTIONS.map(s => pages[s].getIndex());
  if (order.some((x, i) => i && x < order[i - 1])) throw new Error('セクションの並びが想定と違う');
  // PageBreakItem の goTo は「直前のセクションを終えたとき」の移動先
  const detail = pages['費用詳細入力'];
  const names = Object.values(KINDS).map(k => pages[k.section]);
  names[0].setGoToPage(FormApp.PageNavigationType.CONTINUE);
  names.slice(1).forEach(p => p.setGoToPage(detail));
  detail.setGoToPage(FormApp.PageNavigationType.CONTINUE);
  kindQ.setChoices(kindQ.getChoices().map(c => {
    const k = KINDS[c.getValue()];
    if (!k) throw new Error('予算選択の想定外の選択肢: ' + c.getValue());
    return kindQ.createChoice(c.getValue(), pages[k.section]);
  }));
  return deleted;
}

// ---------- 選択肢・予算タブの同期 ----------

const EMPTY_CHOICE = '（該当予算なし）';

function isPlaceholder(v) {
  const s = String(v == null ? '' : v).trim();
  return s === EMPTY_CHOICE || /^(選択肢|Option)\s*\d+$/i.test(s);
}

function normalizeChoice(kind, raw) {
  const v = String(raw == null ? '' : raw).trim().replace(/\s*\|\s*/g, SEP);
  if (v.includes(SEP)) return v;
  let item;
  if (kind === '委員会予算') item = '活動支援金';
  else {
    const s = v.replace(/^\d+年度(?:前期|後期)?(?:マイプロ_|club_)?/, '');
    item = s || v;
  }
  return v + SEP + item;
}

function splitLabel(label) {
  const s = String(label == null ? '' : label);
  const i = s.indexOf(SEP);
  return i < 0 ? [s, ''] : [s.slice(0, i), s.slice(i + 1)];
}

let rowIdSeq = 0;
function newRowId() {
  rowIdSeq = (rowIdSeq + 1) % 1296;
  return Date.now().toString(36).slice(-6) + rowIdSeq.toString(36).padStart(3, '0') + Math.random().toString(36).slice(2, 5);
}

function encodeFrId(id, sinceRow) { return `${id}:${Number(sinceRow) || 0}`; }

function decodeFrId(v) {
  const s = String(v == null ? '' : v).trim();
  const i = s.indexOf(':');
  if (i < 0) return { id: s, sinceRow: null };
  return { id: s.slice(0, i), sinceRow: Number(s.slice(i + 1)) || 0 };
}

function utf8Len(ch) {
  const cp = ch.codePointAt(0);
  return cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
}

function splitUtf8(s, maxBytes) {
  const out = [];
  let cur = '', bytes = 0;
  for (const ch of s) {
    const b = utf8Len(ch);
    if (bytes + b > maxBytes && cur) { out.push(cur); cur = ''; bytes = 0; }
    cur += ch;
    bytes += b;
  }
  if (cur || !out.length) out.push(cur);
  return out;
}

function propKeys(p) {
  if (typeof p.getKeys === 'function') return p.getKeys();
  if (typeof p.getProperties === 'function') return Object.keys(p.getProperties());
  return [];
}

function chunkKeys(p, key) {
  return propKeys(p).filter(k => k.startsWith(key + '_') && /^\d+$/.test(k.slice(key.length + 1)));
}

function getJsonProp(p, key) {
  const base = p.getProperty(key);
  if (base == null) return null;
  let s = base;
  for (let i = 1; ; i++) {
    const c = p.getProperty(`${key}_${i}`);
    if (c == null) break;
    s += c;
  }
  return JSON.parse(s);
}

function setJsonProp(p, key, value) {
  const chunks = splitUtf8(JSON.stringify(value), 7000);
  // 読み取り側が base を最後に読むので、追加チャンクを先に書き、最後に古い余剰チャンクを消す
  for (let i = 1; i < chunks.length; i++) p.setProperty(`${key}_${i}`, chunks[i]);
  p.setProperty(key, chunks[0]);
  chunkKeys(p, key).forEach(k => {
    const i = Number(k.slice(key.length + 1));
    if (i >= chunks.length) p.deleteProperty(k);
  });
}

function deletePropWithChunks(p, key) {
  p.deleteProperty(key);
  chunkKeys(p, key).forEach(k => p.deleteProperty(k));
}

function applyFormChoices(q, values, last, detail) {
  const raw = q.getChoices();
  const placeholders = [];
  for (const c of raw) {
    if (c.getValue() === EMPTY_CHOICE) continue;
    if (isPlaceholder(c.getValue())) placeholders.push(c);
  }
  const to = c => (c.getPageNavigationType() === FormApp.PageNavigationType.GO_TO_PAGE && c.getGotoPage()) ? c.getGotoPage().getTitle() : null;
  const want = last ? detail.getTitle() : null;
  const targetReal = (values.length || placeholders.length) ? values : [EMPTY_CHOICE];
  const currentTarget = raw.filter(c => c.getValue() === EMPTY_CHOICE || !isPlaceholder(c.getValue()));
  if (JSON.stringify(currentTarget.map(c => [c.getValue(), to(c)])) === JSON.stringify(targetReal.map(v => [v, want]))
    && placeholders.every(c => to(c) === want)) return false;
  const choices = targetReal.map(v => last ? q.createChoice(v, detail) : q.createChoice(v));
  for (const c of placeholders) choices.push(last ? q.createChoice(c.getValue(), detail) : q.createChoice(c.getValue()));
  q.setChoices(choices);
  return true;
}

// 3 点差分のフォーム側: 残っている項目は並び替えても未変更。LCS の隙間で同数なら名前変更、違えば削除+追加
function diffChoices(base, curr) {
  const currSet = new Set(curr);
  const kept = new Set(base.filter(v => currSet.has(v)));
  const a = base.filter(v => kept.has(v));
  const b = curr.filter(v => kept.has(v));
  const n = a.length, m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  }
  const anchors = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { anchors.push(a[i]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
    else j++;
  }
  const renames = [], deletes = [], adds = [];
  let pb = -1, pc = -1;
  for (const anch of [...anchors, null]) {
    const nb = anch === null ? base.length : base.indexOf(anch);
    const nc = anch === null ? curr.length : curr.indexOf(anch);
    const oldGap = base.slice(pb + 1, nb).filter(v => !kept.has(v));
    const newGap = curr.slice(pc + 1, nc).filter(v => !kept.has(v));
    if (oldGap.length === newGap.length) {
      for (let k = 0; k < oldGap.length; k++) renames.push([oldGap[k], newGap[k]]);
    } else {
      deletes.push(...oldGap);
      adds.push(...newGap);
    }
    pb = nb; pc = nc;
  }
  // 名前変更と並び替えが同時に起きると LCS の隙間が削除+追加に割れるので、残りを名前変更へ戻す
  if (deletes.length && adds.length) {
    let remD = deletes.slice(), remA = adds.slice();
    const pair = (d, a) => {
      renames.push([d, a]);
      remD = remD.filter(v => v !== d);
      remA = remA.filter(v => v !== a);
    };
    const groups = (vals, keyFn) => {
      const m = new Map();
      for (const v of vals) {
        const key = keyFn(v);
        if (key == null) continue;
        if (!m.has(key)) m.set(key, []);
        m.get(key).push(v);
      }
      return m;
    };
    const pairUnique = (dKey, aKey) => {
      const dMap = groups(remD, dKey), aMap = groups(remA, aKey);
      for (const [key, ds] of dMap) {
        const as = aMap.get(key);
        if (!as || ds.length !== 1 || as.length !== 1) continue;
        if (remD.includes(ds[0]) && remA.includes(as[0])) pair(ds[0], as[0]);
      }
    };
    const labelParts = v => {
      if (!String(v).includes(SEP)) return ['', ''];
      return splitLabel(v);
    };
    pairUnique(v => labelParts(v)[1] ? labelParts(v)[0] : null, v => labelParts(v)[1] ? labelParts(v)[0] : null);
    pairUnique(v => labelParts(v)[1] || null, v => labelParts(v)[1] || null);
    if (remD.length && remD.length === remA.length) {
      const pairs = remD.map((d, k) => [d, remA[k]]);
      for (const [d, a] of pairs) pair(d, a);
    }
    return { renames, deletes: remD, adds: remA };
  }
  return { renames, deletes, adds };
}

// R1C1 式のうち、手本の行から見てブロック見出し行を指す相対参照を、貼り付け先の見出し行へ付け替える
function adjustFormula(f, srcRow, srcTitleRow, dstRow, dstTitleRow) {
  if (!f || !srcTitleRow || !dstTitleRow) return f;
  return f.replace(/R\[(-?\d+)\]/g, (m, d) => (srcRow + Number(d) === srcTitleRow ? `R[${dstTitleRow - dstRow}]` : m));
}

// 予算タブをブロック(見出し行 + '予算項目' 行 + 項目行 + 合計行)に分ける
function parseBlocks(sh) {
  const lastRow = sh.getLastRow();
  const nCols = Math.max(sh.getLastColumn(), 1);
  const out = { sh, lastRow, nCols, values: [], formulas: [], r1c1: [], blocks: [] };
  if (lastRow < 1) return out;
  const rg = sh.getRange(1, 1, lastRow, nCols);
  out.values = rg.getDisplayValues();
  out.formulas = rg.getFormulas();
  out.r1c1 = rg.getFormulasR1C1();
  const cell = (r, c) => String(((out.values[r] || [])[c] == null ? '' : out.values[r][c])).trim();
  const covered = new Set();
  for (let i = 0; i < lastRow; i++) {
    if (cell(i, 1) !== '予算項目') continue;
    const headerRow = i + 1;
    const titleRow = headerRow - 1;
    const title = titleRow >= 1 ? cell(titleRow - 1, 1) : '';
    const block = { headerRow, titleRow, title, items: [], templates: [], totalRow: 0, firstItemRow: headerRow + 1, lastItemRow: headerRow };
    for (let r = i + 1; r < lastRow; r++) {
      const b = cell(r, 1);
      const rowNum = r + 1;
      const fr = out.formulas[r] || [];
      const nextIsHeader = r + 1 < lastRow && cell(r + 1, 1) === '予算項目';
      if (b === '合計' || b === '小計' || fr.some(f => /^\s*=\s*SUM\s*\(/i.test(f || ''))) { block.totalRow = rowNum; break; }
      if (nextIsHeader) break;
      if (b && (cell(r, 0) || title)) {
        block.items.push({ row: rowNum, budget: cell(r, 0) || title, aRaw: cell(r, 0), aFormula: String(fr[0] || ''), item: b, hasPc: fr.some(f => (f || '').includes(PC_TAB)) });
      } else if (!b && (cell(r, 0) || fr.some(f => f))) {
        block.templates.push({ row: rowNum, aRaw: cell(r, 0), hasPc: fr.some(f => (f || '').includes(PC_TAB)) });
      }
    }
    if (block.items.length) {
      block.firstItemRow = block.items[0].row;
      block.lastItemRow = block.items[block.items.length - 1].row;
    }
    const from = block.titleRow || block.headerRow;
    const to = block.totalRow || block.lastItemRow;
    for (let x = from; x <= to; x++) if (x > 0) covered.add(x);
    for (const t of block.templates) covered.add(t.row);
    out.blocks.push(block);
  }
  // 見出し行(B列)が空のミニブロック: タイトル行・空の見出し行・PC 集計式のある項目行が並ぶ
  for (let r = 0; r < lastRow; r++) {
    const rowNum = r + 1;
    if (covered.has(rowNum)) continue;
    const b = cell(r, 1);
    if (!b || b === '合計' || b === '小計' || b === '予算項目') continue;
    const fr = out.formulas[r] || [];
    if (!fr.some(f => (f || '').includes(PC_TAB))) continue;
    const titleAbove = r >= 2 && cell(r - 2, 1) !== '' && !/^(合計|小計|予算項目)$/.test(cell(r - 2, 1));
    if (cell(r, 0) === '' && !titleAbove) continue;
    let headerRow, titleRow, title;
    if (r >= 2 && !covered.has(r) && !covered.has(r - 1) && cell(r - 1, 1) === '' && titleAbove) {
      headerRow = r;
      titleRow = r - 1;
      title = cell(r - 2, 1);
    } else {
      if (cell(r, 0) === '') continue;
      headerRow = r;
      titleRow = 0;
      title = '';
    }
    const block = { headerRow, titleRow, title, items: [], templates: [], totalRow: 0, firstItemRow: rowNum, lastItemRow: rowNum };
    for (let rr = r; rr < lastRow; rr++) {
      const num = rr + 1;
      if (covered.has(num)) break;
      const bb = cell(rr, 1);
      const frr = out.formulas[rr] || [];
      if (bb === '予算項目') break;
      if (bb === '合計' || bb === '小計' || frr.some(f => /^\s*=\s*SUM\s*\(/i.test(f || ''))) {
        block.totalRow = num;
        covered.add(num);
        break;
      }
      if (!bb) {
        if (frr.some(f => (f || '').includes(PC_TAB))) {
          block.templates.push({ row: num, aRaw: cell(rr, 0), hasPc: true });
          covered.add(num);
          continue;
        }
        break;
      }
      if (!cell(rr, 0) && !block.title && !title) break;
      block.items.push({
        row: num, budget: cell(rr, 0) || block.title, aRaw: cell(rr, 0),
        aFormula: String(frr[0] || ''), item: bb, hasPc: frr.some(f => (f || '').includes(PC_TAB)),
      });
      covered.add(num);
    }
    if (block.titleRow > 0) covered.add(block.titleRow);
    covered.add(block.headerRow);
    if (block.items.length) {
      block.firstItemRow = block.items[0].row;
      block.lastItemRow = block.items[block.items.length - 1].row;
      out.blocks.push(block);
    }
  }
  out.blocks.sort((a, b) => a.headerRow - b.headerRow);
  return out;
}

function pickTemplate(data, targetBlock) {
  const hasPc = it => it.hasPc;
  const hasF = it => (data.formulas[it.row - 1] || []).some(f => f);
  const pool = b => [...b.items, ...(b.templates || [])];
  if (targetBlock) {
    const it = pool(targetBlock).find(hasPc);
    if (it) return { item: it, block: targetBlock };
  }
  for (const b of data.blocks) {
    if (b === targetBlock) continue;
    const it = pool(b).find(hasPc);
    if (it) return { item: it, block: b };
  }
  if (targetBlock) {
    const it = pool(targetBlock).find(hasF);
    if (it) return { item: it, block: targetBlock };
  }
  for (const b of data.blocks) {
    if (b === targetBlock) continue;
    const it = pool(b).find(hasF);
    if (it) return { item: it, block: b };
  }
  return null;
}

// 合計行の =SUM(...) をブロックの最初〜最後の項目行に揃える
function fixSums(sh) {
  unfiltered(sh, () => {
    const data = parseBlocks(sh);
    for (const block of data.blocks) {
      if (!block.totalRow || !block.items.length) continue;
      const first = block.items[0].row, last = block.items[block.items.length - 1].row, total = block.totalRow;
      const fr = data.formulas[total - 1] || [], rr = data.r1c1[total - 1] || [];
      for (let c = 0; c < data.nCols; c++) {
        if (!/^\s*=\s*SUM\s*\(/i.test(fr[c] || '')) continue;
        const want = `=SUM(R[${first - total}]C[0]:R[${last - total}]C[0])`;
        const cur = (rr[c] || '').replace(/\s+/g, '').toUpperCase();
        const single = first === last ? `=SUM(R[${first - total}]C[0])`.replace(/\s+/g, '').toUpperCase() : null;
        if (cur !== want.replace(/\s+/g, '').toUpperCase() && cur !== single) {
          sh.getRange(total, c + 1).setFormulaR1C1(want);
        }
      }
    }
  });
}

// 手入力で集計式が無い項目行に、同じタブの手本行から数式列だけ補う(予算額などの定数は触らない)
function autofillSheet(sh, data) {
  if (!data) data = parseBlocks(sh);
  const writes = [];
  for (const block of data.blocks) {
    // A 列で予算名を上書きした既存行は、見出し行参照の SUMIFS を A 列参照へ直す
    for (const it of block.items) {
      if (!it.hasPc || it.aRaw === '') continue;
      const rr = data.r1c1[it.row - 1] || [];
      for (let c = 2; c < data.nCols; c++) {
        const f = rr[c];
        const g = switchSumifsToColA(f);
        if (g === f) continue;
        if (it.aRaw === block.title) {
          const m = String(f || '').match(/'プロセスチェックシート'!C\d+:C\d+\s*,\s*'プロセスチェックシート'!C\d+:C\d+\s*,\s*R\[(-\d+)\]C2/);
          if (m && it.row + Number(m[1]) === block.titleRow) continue;
        }
        writes.push({ row: it.row, col: c + 1, f: g });
      }
    }
    if (!block.items.some(it => !it.hasPc)) continue;
    const tpl = pickTemplate(data, block);
    if (!tpl) continue;
    const srcRow = tpl.item.row;
    const fr = data.formulas[srcRow - 1] || [], rr = data.r1c1[srcRow - 1] || [];
    for (const it of block.items) {
      if (it.hasPc) continue;
      for (let c = 2; c < data.nCols; c++) {
        if (!fr[c] || !rr[c]) continue;
        let f = adjustFormula(rr[c], srcRow, tpl.block.titleRow, it.row, block.titleRow);
        if (it.aRaw !== '') f = switchSumifsToColA(f);
        writes.push({ row: it.row, col: c + 1, f });
      }
    }
  }
  if (!writes.length) return false;
  unfiltered(sh, () => {
    for (const w of writes) sh.getRange(w.row, w.col).setFormulaR1C1(w.f);
    fixSums(sh);
  });
  return true;
}

function fillItemRow(sh, data, srcItem, srcBlock, targetRow, dstTitleRow, budget, item, colAUsed) {
  const srcRow = srcItem.row;
  const fr = data.formulas[srcRow - 1] || [], rr = data.r1c1[srcRow - 1] || [];
  const srcFA = fr[0] || '';
  const srcR1A = (data.r1c1[srcRow - 1] || [])[0] || '';
  const usesColA = colAUsed || !!srcFA || !!srcItem.aRaw || rr.some(f => f && /R\[0\]C1\b/.test(f));
  for (let c = 2; c < data.nCols; c++) {
    if (fr[c] && rr[c]) {
      let f = adjustFormula(rr[c], srcRow, srcBlock.titleRow, targetRow, dstTitleRow);
      if (colAUsed) f = switchSumifsToColA(f);
      sh.getRange(targetRow, c + 1).setFormulaR1C1(f);
    } else sh.getRange(targetRow, c + 1).clearContent();
  }
  if (!colAUsed && dstTitleRow > 0 && srcFA && srcR1A) {
    sh.getRange(targetRow, 1).setFormulaR1C1(adjustFormula(srcR1A, srcRow, srcBlock.titleRow, targetRow, dstTitleRow));
    sh.getRange(targetRow, 2).setValue(item);
  } else {
    sh.getRange(targetRow, 1, 1, 2).setValues([[usesColA ? budget : '', item]]);
  }
}

function termPrefix(s) {
  const m = String(s == null ? '' : s).match(/^\d+年度(?:前期|後期)?/);
  return m ? m[0] : '';
}

// 追加先の予算タブ: 同じ期の項目があるタブを優先し、無ければ最後の表示中タブ
function pickTabForAdd(ss, k, budget, item) {
  const tabs = budgetTabs(ss).filter(sh => k.tab.test(sh.getName()));
  if (!tabs.length) throw new Error(`予算タブが無い: ${k.tab}`);
  const term = termPrefix(budget) || termPrefix(item);
  if (term) {
    const byItems = tabs.find(sh => parseBlocks(sh).blocks.some(b => termPrefix(b.title) === term || b.items.some(it => termPrefix(it.budget) === term || termPrefix(it.item) === term)));
    if (byItems) return byItems;
    const byName = tabs.find(sh => termPrefix(sh.getName()) === term);
    if (byName) return byName;
  }
  return tabs[tabs.length - 1];
}

function addMiniBlock(sh, budget, item, keepAll, data, sinceRow = 0) {
  data = data || parseBlocks(sh);
  return unfiltered(sh, () => {
    const hasTplPc = b => b.items.some(it => it.hasPc) || (b.templates || []).some(t => t.hasPc);
    const blockEnd = b => Math.max(b.totalRow || 0, b.lastItemRow || 0, ...(b.templates || []).map(t => t.row)) || b.headerRow;
    // 全項目が消えて空テンプレートだけ残ったタブなら、行を増やさずそのブロックを再利用する
    const fillItem = item || (keepAll ? '活動支援金' : '');
    const emptyReuse = data.blocks.find(b => b.titleRow > 0 && b.title === '' && b.items.length === 0 && (b.templates || []).some(t => t.hasPc));
    if (emptyReuse && !data.blocks.some(b => b.items.length > 0)) {
      sh.getRange(emptyReuse.titleRow, 2).setValue(budget);
      const tr = (emptyReuse.templates || []).find(t => t.hasPc) || emptyReuse.templates[0];
      const created = [];
      if (tr && fillItem) {
        const fRow = data.r1c1[tr.row - 1] || [];
        const hasTitleRef = fRow.some(f => /R\[-\d+\]C2/.test(f || ''));
        fillItemRow(sh, data, tr, emptyReuse, tr.row, emptyReuse.titleRow, budget, fillItem, !hasTitleRef);
        const id = newRowId();
        sh.getRange(`${tr.row}:${tr.row}`).addDeveloperMetadata('frId', encodeFrId(id, sinceRow));
        created.push({ id, budget, item: fillItem, sinceRow });
      }
      fixSums(sh);
      return created;
    }
    const cands = data.blocks.filter(b => b.titleRow > 0 && (b.items.length > 0 || (b.templates || []).length > 0));
    const tpl = cands.find(hasTplPc) || cands.find(b => b.items.length > 0) || cands[0];
    if (!tpl) throw new Error(`手本の予算ブロックが無い: ${sh.getName()}`);
    const titleRow = tpl.titleRow;
    const srcEnd = blockEnd(tpl);
    const srcCount = srcEnd - titleRow + 1;
    const lastBlockEnd = Math.max(...data.blocks.map(blockEnd));
    const destTitle = lastBlockEnd + 2;
    const keep = Math.min(tpl.items.length, keepAll ? tpl.items.length : 1);
    sh.insertRowsAfter(lastBlockEnd, srcCount + 1);
    sh.getRange(titleRow, 1, srcCount, data.nCols).copyTo(sh.getRange(destTitle, 1, srcCount, data.nCols));
    const extra = tpl.items.length - keep;
    if (extra > 0) sh.deleteRows(destTitle + (tpl.items[keep].row - titleRow), extra);
    sh.getRange(destTitle, 2).setValue(budget);
    const created = [];
    if (tpl.items.length) {
      for (let j = 0; j < keep; j++) {
        const srcItem = tpl.items[j];
        const targetRow = destTitle + (srcItem.row - titleRow);
        const itVal = keepAll ? srcItem.item : item;
        fillItemRow(sh, data, srcItem, tpl, targetRow, destTitle, budget, itVal, false);
        const id = newRowId();
        sh.getRange(`${targetRow}:${targetRow}`).addDeveloperMetadata('frId', encodeFrId(id, sinceRow));
        created.push({ id, budget, item: itVal, sinceRow });
      }
    } else if ((tpl.templates || []).length && fillItem) {
      const tr = tpl.templates.find(t => t.row > tpl.headerRow) || tpl.templates[0];
      const targetRow = destTitle + (tr.row - titleRow);
      fillItemRow(sh, data, tr, tpl, targetRow, destTitle, budget, fillItem, false);
      const id = newRowId();
      sh.getRange(`${targetRow}:${targetRow}`).addDeveloperMetadata('frId', encodeFrId(id, sinceRow));
      created.push({ id, budget, item: fillItem, sinceRow });
    }
    fixSums(sh);
    return created;
  });
}

function addItemToTab(sh, kind, budget, item, sinceRow = 0) {
  const data = parseBlocks(sh);
  let block = data.blocks.find(b => b.title === budget || b.items.some(it => it.budget === budget));
  if (!block && data.blocks.length === 1) block = data.blocks[0];
  if (!block) return addMiniBlock(sh, budget, item, kind === 'ハウス予算', data, sinceRow);
  return unfiltered(sh, () => {
    const tpl = pickTemplate(data, block);
    const insertAfter = block.items.length ? block.lastItemRow : block.headerRow;
    const templates = block.templates || [];
    let reuse = templates.find(tr => tr.aRaw && tr.aRaw === budget) || null;
    if (!reuse) reuse = templates.find(tr => tr.row === insertAfter + 1 && !tr.aRaw) || null;
    if (!reuse && !block.items.length) reuse = templates.find(tr => !tr.aRaw) || null;
    const targetRow = reuse ? reuse.row : insertAfter + 1;
    const colAUsed = block.items.some(it => it.aRaw) || block.title !== budget || !!(reuse && reuse.aRaw);
    if (!reuse) {
      sh.insertRowAfter(insertAfter);
      if (tpl) {
        const srcRowNow = tpl.item.row + (tpl.item.row > insertAfter ? 1 : 0);
        sh.getRange(srcRowNow, 1, 1, data.nCols).copyTo(sh.getRange(targetRow, 1, 1, data.nCols));
      }
    }
    if (tpl) fillItemRow(sh, data, tpl.item, tpl.block, targetRow, block.titleRow, budget, item, colAUsed);
    else sh.getRange(targetRow, 1, 1, 2).setValues([[colAUsed ? budget : '', item]]);
    const id = newRowId();
    sh.getRange(`${targetRow}:${targetRow}`).addDeveloperMetadata('frId', encodeFrId(id, sinceRow));
    fixSums(sh);
    return [{ id, budget, item, sinceRow }];
  });
}

function addChoiceRow(ss, kind, k, budget, item, sinceRow = 0) {
  const sh = pickTabForAdd(ss, k, budget, item);
  return addItemToTab(sh, kind, budget, item, sinceRow);
}

function addHouseItemRows(ss, k, item, sinceRow = 0) {
  const created = [];
  for (const sh of budgetTabs(ss)) {
    if (!k.tab.test(sh.getName())) continue;
    const blocks = parseBlocks(sh).blocks;
    const existing = new Set(blocks.flatMap(b => b.items.filter(it => it.item === item).map(it => it.budget)));
    const houses = [...new Set(blocks.flatMap(b => [b.title, ...b.items.map(it => it.budget), ...(b.templates || []).map(t => t.aRaw)]).filter(Boolean))];
    for (const h of houses) if (!existing.has(h)) created.push(...addItemToTab(sh, 'ハウス予算', h, item, sinceRow));
  }
  return created;
}

function addHouseBlock(ss, k, house, sinceRow = 0, fallbackItems = []) {
  const sh = pickTabForAdd(ss, k, house, '');
  const data = parseBlocks(sh);
  const items = [...new Set([...data.blocks.flatMap(b => b.items.map(it => it.item)), ...fallbackItems].filter(Boolean))];
  if (!items.length) items.push('活動支援金');
  if (data.blocks.some(b => b.titleRow > 0)) {
    const created = addMiniBlock(sh, house, items[0], true, data, sinceRow);
    const have = new Set(created.map(c => c.item));
    for (const it of items) if (!have.has(it)) created.push(...addItemToTab(sh, 'ハウス予算', house, it, sinceRow));
    return created;
  }
  const created = [];
  for (const it of items) created.push(...addItemToTab(sh, 'ハウス予算', house, it, sinceRow));
  return created;
}

function setRowBudget(sh, data, block, it, budget) {
  sh.getRange(it.row, 1).setValue(budget);
  if (!block.titleRow) return;
  const rr = data.r1c1[it.row - 1] || [];
  for (let c = 0; c < data.nCols; c++) {
    const f = rr[c];
    const g = switchSumifsToColA(f);
    if (g !== f) sh.getRange(it.row, c + 1).setFormulaR1C1(g);
  }
}

function renameChoiceRows(ss, k, oldBudget, oldItem, newBudget, newItem) {
  for (const sh of budgetTabs(ss)) {
    if (!k.tab.test(sh.getName())) continue;
    const data = parseBlocks(sh);
    unfiltered(sh, () => {
      for (const block of data.blocks) {
        const hits = block.items.filter(it => it.budget === oldBudget && it.item === oldItem);
        if (!hits.length) continue;
        if (newBudget !== oldBudget) {
          const others = block.items.some(it => it.budget !== oldBudget);
          const whole = block.titleRow > 0 && block.title === oldBudget && !others && hits.length === block.items.length;
          if (whole) {
            sh.getRange(block.titleRow, 2).setValue(newBudget);
            for (const it of hits) {
              if (it.aFormula) continue;
              if (it.aRaw !== '') sh.getRange(it.row, 1).setValue(newBudget);
            }
          } else for (const it of hits) setRowBudget(sh, data, block, it, newBudget);
        }
        if (newItem !== oldItem) for (const it of hits) sh.getRange(it.row, 2).setValue(newItem);
      }
    });
  }
}

function renameHouseRows(ss, k, oldHouse, newHouse) {
  for (const sh of budgetTabs(ss)) {
    if (!k.tab.test(sh.getName())) continue;
    const data = parseBlocks(sh);
    unfiltered(sh, () => {
      for (const block of data.blocks) {
        for (const t of (block.templates || [])) if (t.aRaw === oldHouse) sh.getRange(t.row, 1).setValue(newHouse);
        const hits = block.items.filter(it => it.budget === oldHouse);
        if (!hits.length) {
          if (block.titleRow > 0 && block.title === oldHouse) sh.getRange(block.titleRow, 2).setValue(newHouse);
          continue;
        }
        const others = block.items.some(it => it.budget !== oldHouse);
        if (block.titleRow > 0 && block.title === oldHouse && !others) {
          sh.getRange(block.titleRow, 2).setValue(newHouse);
          for (const it of hits) {
            if (it.aFormula) continue;
            if (it.aRaw !== '') sh.getRange(it.row, 1).setValue(newHouse);
          }
        } else {
          for (const it of hits) setRowBudget(sh, data, block, it, newHouse);
        }
      }
    });
  }
}

function renameHouseItemRows(ss, k, oldItem, newItem) {
  for (const sh of budgetTabs(ss)) {
    if (!k.tab.test(sh.getName())) continue;
    const data = parseBlocks(sh);
    for (const block of data.blocks) for (const it of block.items) {
      if (it.item === oldItem) sh.getRange(it.row, 2).setValue(newItem);
    }
  }
}

function deleteBlockAt(sh, block) {
  const start = block.titleRow > 0 ? block.titleRow : block.headerRow;
  const end = Math.max(block.totalRow || 0, block.lastItemRow || 0, ...(block.templates || []).map(t => t.row)) || block.headerRow;
  sh.deleteRows(start, end - start + 1);
  if (sh.getLastRow() >= start) {
    const vals = sh.getRange(start, 1, 1, Math.max(sh.getLastColumn(), 1)).getDisplayValues()[0];
    if (vals.every(v => String(v).trim() === '')) sh.deleteRow(start);
  }
}

function countItems(data) {
  return data.blocks.reduce((n, b) => n + b.items.length, 0);
}

function removeFrIdMeta(sh, row) {
  const metas = sh.createDeveloperMetadataFinder().withKey('frId').withLocationType(SpreadsheetApp.DeveloperMetadataLocationType.ROW).find();
  for (const m of metas) {
    const loc = m.getLocation && m.getLocation();
    const rr = loc && loc.getRow ? loc.getRow() : null;
    const rn = rr ? (typeof rr.getRow === 'function' ? rr.getRow() : Number(rr)) : 0;
    if (rn !== row) continue;
    try { m.remove(); } catch (_) {}
  }
}

// 最後の項目行を数式だけ残して空のテンプレート行にする(A 列のハウス名などは keepColA で残せる)
function clearTemplateRow(sh, row, keepColA) {
  const nCols = Math.max(sh.getLastColumn(), 1);
  const fr = sh.getRange(row, 1, 1, nCols).getFormulas()[0] || [];
  for (let c = 0; c < nCols; c++) {
    if (keepColA && c === 0) continue;
    if (!fr[c]) sh.getRange(row, c + 1).clearContent();
  }
  removeFrIdMeta(sh, row);
}

function deleteChoiceRows(ss, k, budget, item) {
  for (const sh of budgetTabs(ss)) {
    if (!k.tab.test(sh.getName())) continue;
    for (;;) {
      const data = parseBlocks(sh);
      if (!data.blocks.length) break;
      let hit = null;
      for (const b of data.blocks) {
        const it = b.items.find(x => x.budget === budget && x.item === item);
        if (it) { hit = { b, it }; break; }
      }
      if (!hit) { fixSums(sh); break; }
      const total = countItems(data);
      if (total <= 1) {
        clearTemplateRow(sh, hit.it.row, false);
        if (hit.b.titleRow > 0) sh.getRange(hit.b.titleRow, 2).clearContent();
        fixSums(sh);
        break;
      }
      if (data.blocks.length > 1 && hit.b.items.length <= 1) deleteBlockAt(sh, hit.b);
      else { sh.deleteRow(hit.it.row); fixSums(sh); }
    }
  }
}

function deleteHouseItems(ss, k, item) {
  for (const sh of budgetTabs(ss)) {
    if (!k.tab.test(sh.getName())) continue;
    const data = parseBlocks(sh);
    if (!data.blocks.length) continue;
    const preserve = [], remove = [];
    for (const b of data.blocks) {
      const hits = b.items.filter(it => it.item === item);
      if (!hits.length) continue;
      if (b.titleRow > 0) {
        const remaining = b.items.filter(it => it.item !== item);
        if (!remaining.length) {
          preserve.push(hits[0].row);
          for (const it of hits.slice(1)) remove.push(it.row);
        } else for (const it of hits) remove.push(it.row);
      } else {
        const byBudget = new Map();
        for (const it of hits) {
          if (!byBudget.has(it.budget)) byBudget.set(it.budget, []);
          byBudget.get(it.budget).push(it);
        }
        for (const [budget, list] of byBudget) {
          const remaining = b.items.filter(it => it.budget === budget && it.item !== item);
          if (!remaining.length) {
            preserve.push(list[0].row);
            for (const it of list.slice(1)) remove.push(it.row);
          } else for (const it of list) remove.push(it.row);
        }
      }
    }
    for (const r of preserve) clearTemplateRow(sh, r, true);
    for (const r of remove.sort((a, b) => b - a)) sh.deleteRow(r);
    if (preserve.length || remove.length) fixSums(sh);
  }
}

function deleteHouseBlocks(ss, k, house) {
  for (const sh of budgetTabs(ss)) {
    if (!k.tab.test(sh.getName())) continue;
    for (;;) {
      const data = parseBlocks(sh);
      const block = data.blocks.find(b =>
        b.items.some(it => it.budget === house)
        || (b.titleRow > 0 && b.title === house)
        || (b.templates || []).some(t => t.aRaw === house));
      if (!block) break;
      const rows = block.items.filter(it => it.budget === house);
      const total = countItems(data);
      if (rows.length) {
        if (rows.length === block.items.length && data.blocks.length > 1 && total > block.items.length) {
          deleteBlockAt(sh, block);
          continue;
        }
        if (total <= rows.length) {
          const keepRow = rows[0].row;
          for (const it of rows.slice(1).sort((a, b) => b.row - a.row)) sh.deleteRow(it.row);
          clearTemplateRow(sh, keepRow, false);
          if (block.titleRow > 0) sh.getRange(block.titleRow, 2).clearContent();
          fixSums(sh);
          continue;
        }
        for (const it of rows.slice().sort((a, b) => b.row - a.row)) sh.deleteRow(it.row);
        fixSums(sh);
        continue;
      }
      if (block.titleRow > 0 && block.title === house) {
        const hasOtherHouses = block.items.length > 0 || (block.templates || []).some(t => t.aRaw && t.aRaw !== house);
        if (!hasOtherHouses && data.blocks.length > 1) { deleteBlockAt(sh, block); continue; }
        sh.getRange(block.titleRow, 2).clearContent();
        continue;
      }
      const marker = (block.templates || []).find(t => t.aRaw === house);
      if (!marker) break;
      const hasOtherRows = data.blocks.some(b => b !== block && (b.items.length > 0 || (b.templates || []).length > 0))
        || block.items.length > 0
        || (block.templates || []).some(t => t.row !== marker.row);
      if (hasOtherRows) sh.deleteRow(marker.row);
      else clearTemplateRow(sh, marker.row, false);
      fixSums(sh);
    }
  }
}

// 予算タブの行メタデータ(frId)を読み、行内の重複を整理し、コピペで重複した ID を振り直し、未追跡の項目行に ID を付ける
function collectRowsForKind(ss, k, savedById, defaultSinceRow = 0, savedRows = null) {
  const tabs = budgetTabs(ss).filter(sh => k.tab.test(sh.getName()));
  const parsed = tabs.map(sh => {
    let data = parseBlocks(sh);
    if (autofillSheet(sh, data)) data = parseBlocks(sh);
    return { sh, data };
  });
  const flat = [];
  for (const { sh, data } of parsed) {
    for (const block of data.blocks) for (const it of block.items) flat.push({ sh, it });
  }
  // シート側の [予算名, 予算項目] の並びが保存済みと完全一致なら、重い DeveloperMetadata の個別読み取りを省略できる
  if (savedRows && savedRows.length === flat.length
    && flat.every((x, i) => x.it.budget === savedRows[i][1] && x.it.item === savedRows[i][2])) {
    return flat.map((x, i) => ({
      sh: x.sh, row: x.it.row, budget: x.it.budget, item: x.it.item, aRaw: x.it.aRaw,
      meta: null, id: savedRows[i][0], sinceRow: savedRows[i][3] == null ? 0 : savedRows[i][3],
    }));
  }
  const rows = [];
  for (const { sh, data } of parsed) {
    const metas = sh.createDeveloperMetadataFinder().withKey('frId').withLocationType(SpreadsheetApp.DeveloperMetadataLocationType.ROW).find();
    const byRow = new Map();
    for (const m of metas) {
      const loc = m.getLocation && m.getLocation();
      if (!loc) continue;
      const rr = loc.getRow ? loc.getRow() : null;
      const rowNum = rr ? (typeof rr.getRow === 'function' ? rr.getRow() : Number(rr)) : 0;
      if (!rowNum) continue;
      const val = String(m.getValue() == null ? '' : m.getValue()).trim();
      if (!val) continue;
      const parsed = decodeFrId(val);
      if (!parsed.id) continue;
      if (!byRow.has(rowNum)) byRow.set(rowNum, []);
      byRow.get(rowNum).push({ m, val: parsed.id, sinceRow: parsed.sinceRow });
    }
    const itemByRow = new Map();
    for (const block of data.blocks) for (const it of block.items) itemByRow.set(it.row, it);
    const chosenByRow = new Map();
    for (const [rowNum, list] of byRow) {
      const it = itemByRow.get(rowNum);
      let chosen = (it && list.find(x => savedById.has(x.val) && savedById.get(x.val).budget === it.budget && savedById.get(x.val).item === it.item)) || list[0] || null;
      for (const x of list) if (x !== chosen) { try { x.m.remove(); } catch (_) {} }
      if (chosen) chosenByRow.set(rowNum, chosen);
    }
    for (const block of data.blocks) for (const it of block.items) {
      const chosen = chosenByRow.get(it.row) || null;
      rows.push({ sh, row: it.row, budget: it.budget, item: it.item, aRaw: it.aRaw, meta: chosen ? chosen.m : null, id: chosen ? chosen.val : '', sinceRow: chosen ? chosen.sinceRow : null });
    }
  }
  const byId = new Map();
  for (const r of rows) {
    if (!r.id) continue;
    if (!byId.has(r.id)) byId.set(r.id, []);
    byId.get(r.id).push(r);
  }
  for (const [id, list] of byId) {
    if (list.length < 2) continue;
    const saved = savedById.get(id);
    let keeper = saved ? list.find(r => r.budget === saved.budget && r.item === saved.item) : null;
    if (!keeper) keeper = list[0];
    for (const r of list) {
      if (r === keeper) continue;
      const nid = newRowId();
      const sr = r.sinceRow == null ? defaultSinceRow : r.sinceRow;
      r.meta.setValue(encodeFrId(nid, sr));
      r.id = nid;
      r.sinceRow = sr;
    }
  }
  for (const r of rows) {
    if (!r.id) {
      r.id = newRowId();
      r.sinceRow = defaultSinceRow;
      r.sh.getRange(`${r.row}:${r.row}`).addDeveloperMetadata('frId', encodeFrId(r.id, r.sinceRow));
    } else if (r.sinceRow == null) {
      const saved = savedById.get(r.id);
      r.sinceRow = saved && saved.sinceRow != null ? saved.sinceRow : defaultSinceRow;
      if (r.meta) r.meta.setValue(encodeFrId(r.id, r.sinceRow));
    }
  }
  return rows;
}

function mergeOutcome(base, sheetRenames, sheetDeletes, formDiff) {
  const fRen = new Map(formDiff.renames);
  const fDel = new Set(formDiff.deletes);
  const out = new Map();
  for (const b of base) {
    const sCh = sheetRenames.has(b) || sheetDeletes.has(b);
    const sVal = sheetRenames.has(b) ? sheetRenames.get(b) : (sheetDeletes.has(b) ? null : b);
    const fCh = fRen.has(b) || fDel.has(b);
    const fVal = fRen.has(b) ? fRen.get(b) : (fDel.has(b) ? null : b);
    out.set(b, sCh ? sVal : (fCh ? fVal : b));
  }
  return out;
}

function mergeChoiceOrder(curForm, base, outcome, formDiff, sheetAdds) {
  const baseSet = new Set(base);
  const rev = new Map(formDiff.renames.map(([a, b]) => [b, a]));
  const final = [], used = new Set();
  const push = v => { if (v && !used.has(v)) { used.add(v); final.push(v); } };
  for (const v of curForm) {
    const key = baseSet.has(v) ? v : (rev.has(v) ? rev.get(v) : null);
    if (key !== null) push(outcome.get(key));
    else push(v);
  }
  for (const b of base) push(outcome.get(b));
  for (const a of sheetAdds) push(a);
  return final;
}

function deriveSetOps(baseSet, curSet, curOrder, trans) {
  const renames = new Map();
  for (const [oldV, set] of trans) {
    if (!curSet.has(oldV) && set.size === 1) {
      const nv = [...set][0];
      if (!baseSet.has(nv)) renames.set(oldV, nv);
    }
  }
  const renamedTo = new Set(renames.values());
  return {
    renames,
    deletes: new Set([...baseSet].filter(v => !curSet.has(v) && !renames.has(v))),
    adds: curOrder.filter(v => !baseSet.has(v) && !renamedTo.has(v)),
  };
}

function addTrans(map, from, to) {
  if (!map.has(from)) map.set(from, new Set());
  map.get(from).add(to);
}

// ハウス予算: 項目行が 0 件になっても残したハウス見出し/マーカー行も現在のハウス名として拾う
function extraHouseNames(ss, k, curRows) {
  const seen = new Set(curRows.map(r => r.budget).filter(Boolean));
  const out = [];
  const add = v => { if (v && !seen.has(v)) { seen.add(v); out.push(v); } };
  for (const sh of budgetTabs(ss)) {
    if (!k.tab.test(sh.getName())) continue;
    for (const b of parseBlocks(sh).blocks) {
      if (b.titleRow > 0) add(b.title);
      else for (const it of b.items) add(it.budget);
      for (const t of (b.templates || [])) add(t.aRaw);
    }
  }
  return out;
}

// 互換のため残す(旧呼び出しは二方向同期の bootstrap として動く)
function syncChoices(form, ss) { return syncTarget(form, ss, ''); }

function syncTarget(form, ss, prefix = '') {
  const pr = props();
  const detail = resolvePage(form, '費用詳細入力', prefix);
  const resp = ss.getSheetByName(RESP_TAB);
  const currentRespLastRow = resp ? resp.getLastRow() : 0;
  const kinds = Object.entries(KINDS);
  const changes = [];
  const newAliases = [];
  for (let idx = 0; idx < kinds.length; idx++) {
    const [kind, k] = kinds[idx];
    if (!budgetTabs(ss).some(sh => k.tab.test(sh.getName()))) continue;
    const key = `${prefix}SYNC_${idx}`;
    const saved = getJsonProp(pr, key);
    const savedRows = saved ? saved.rows || [] : [];
    const savedById = new Map(savedRows.map(r => [r[0], { id: r[0], budget: r[1], item: r[2], sinceRow: r[3] }]));
    const curRows = collectRowsForKind(ss, k, savedById, saved ? currentRespLastRow : 0, saved ? savedRows : null);

    const nameQ = choiceItem(resolveItem(form, k.name, prefix));
    const rawNameVals = nameQ.getChoices().map(c => c.getValue());
    const curFormNames = rawNameVals.filter(v => !isPlaceholder(v)).map(v => kind === 'ハウス予算' ? String(v).trim() : normalizeChoice(kind, v));
    let itemQ = null, rawItemVals = [], curFormItems = [];
    if (k.item) {
      itemQ = choiceItem(resolveItem(form, k.item, prefix));
      rawItemVals = itemQ.getChoices().map(c => c.getValue());
      curFormItems = rawItemVals.filter(v => !isPlaceholder(v)).map(v => String(v).trim());
    }

    if (kind !== 'ハウス予算') {
      if (!saved) {
        const finalChoices = [];
        const seen = new Set();
        for (const v of curFormNames) if (!seen.has(v)) { seen.add(v); finalChoices.push(v); }
        for (const r of curRows) { const l = r.budget + SEP + r.item; if (!seen.has(l)) { seen.add(l); finalChoices.push(l); } }
        const present = new Set(curRows.map(r => r.budget + SEP + r.item));
        const created = [];
        for (const l of finalChoices) {
          if (present.has(l)) continue;
          const [b, i] = splitLabel(l);
          created.push(...addChoiceRow(ss, kind, k, b, i, currentRespLastRow));
          changes.push(`${k.name}: + ${l}`);
        }
        if (applyFormChoices(nameQ, finalChoices, true, detail)) changes.push(`${k.name}: フォーム更新`);
        const stateRows = curRows.map(r => [r.id, r.budget, r.item, r.sinceRow == null ? 0 : r.sinceRow]);
        for (const c of created) stateRows.push([c.id, c.budget, c.item, c.sinceRow == null ? currentRespLastRow : c.sinceRow]);
        setJsonProp(pr, key, { rows: stateRows, choices: finalChoices });
        continue;
      }

      const baseChoices = saved.choices || [];
      const oldLabels = new Set(), labelSince = new Map();
      for (const l of baseChoices) oldLabels.add(l);
      for (const [id, b, i, s] of savedRows) {
        const l = b + SEP + i;
        oldLabels.add(l);
        if (!labelSince.has(l) || (s ?? 0) < labelSince.get(l)) labelSince.set(l, s ?? 0);
      }
      const curLabelSet = new Set(), curOrder = [];
      const curById = new Map();
      for (const r of curRows) {
        const l = r.budget + SEP + r.item;
        curLabelSet.add(l);
        if (!curOrder.includes(l)) curOrder.push(l);
        curById.set(r.id, r);
      }
      const trans = new Map();
      for (const [id, b, i] of savedRows) {
        const cr = curById.get(id);
        if (!cr) continue;
        const oldL = b + SEP + i, newL = cr.budget + SEP + cr.item;
        if (oldL !== newL) addTrans(trans, oldL, newL);
      }
      const sheetRenames = new Map();
      for (const [oldL, set] of trans) {
        if (!curLabelSet.has(oldL) && set.size === 1) {
          const nv = [...set][0];
          if (!oldLabels.has(nv)) sheetRenames.set(oldL, nv);
        }
      }
      const renamedTo = new Set(sheetRenames.values());
      const sheetDeletes = new Set([...oldLabels].filter(l => !curLabelSet.has(l) && !sheetRenames.has(l)));
      const sheetAdds = curOrder.filter(l => !oldLabels.has(l) && !renamedTo.has(l));
      if (sheetDeletes.size) {
        for (const sh of budgetTabs(ss)) if (k.tab.test(sh.getName())) fixSums(sh);
      }
      for (const [oldL, newL] of sheetRenames) changes.push(`${k.name}: ~ ${oldL} → ${newL}`);
      for (const l of sheetDeletes) changes.push(`${k.name}: - ${l}`);
      for (const l of sheetAdds) changes.push(`${k.name}: + ${l}`);
      const fDiff = diffChoices(baseChoices, curFormNames);
      const outcome = mergeOutcome(baseChoices, sheetRenames, sheetDeletes, fDiff);
      const finalChoices = mergeChoiceOrder(curFormNames, baseChoices, outcome, fDiff, sheetAdds);

      const finalSet = new Set(finalChoices);
      // 既存シート行を最終状態へ(名前変更はセルだけ書き換えて数式・予算額を保つ)
      const labelsToRename = new Map();
      const labelsToDelete = new Set();
      for (const l of curOrder) {
        if (finalSet.has(l)) continue;
        const out = outcome.get(l);
        if (out && finalSet.has(out)) labelsToRename.set(l, out);
        else labelsToDelete.add(l);
      }
      for (const [oldL, newL] of labelsToRename) {
        const [ob, oi] = splitLabel(oldL), [nb, ni] = splitLabel(newL);
        renameChoiceRows(ss, k, ob, oi, nb, ni);
        for (const r of curRows) if (r.budget === ob && r.item === oi) { r.budget = nb; r.item = ni; }
        changes.push(`${k.name}: ~ ${oldL} → ${newL}`);
      }
      for (const oldL of labelsToDelete) {
        const [ob, oi] = splitLabel(oldL);
        deleteChoiceRows(ss, k, ob, oi);
        const keep = [];
        for (const r of curRows) { if (r.budget === ob && r.item === oi) continue; keep.push(r); }
        curRows.length = 0; curRows.push(...keep);
        changes.push(`${k.name}: - ${oldL}`);
      }
      const present = new Set(curRows.map(r => r.budget + SEP + r.item));
      for (const l of finalChoices) {
        if (present.has(l)) continue;
        const [b, i] = splitLabel(l);
        const created = addChoiceRow(ss, kind, k, b, i, currentRespLastRow);
        for (const c of created) { curRows.push({ id: c.id, budget: c.budget, item: c.item, sinceRow: c.sinceRow == null ? currentRespLastRow : c.sinceRow }); present.add(c.budget + SEP + c.item); }
        changes.push(`${k.name}: + ${l}`);
      }
      for (const l of baseChoices) {
        const out = outcome.get(l);
        if (!out || out === l) continue;
        const [ob, oi] = splitLabel(l), [nb, ni] = splitLabel(out);
        newAliases.push({ kind, sinceRow: labelSince.has(l) ? labelSince.get(l) : 0, fromB: ob, fromI: oi, toB: nb, toI: ni });
      }
      if (applyFormChoices(nameQ, finalChoices, true, detail)) changes.push(`${k.name}: フォーム更新`);
      const stateRows = curRows.map(r => [r.id, r.budget, r.item, r.sinceRow == null ? (savedById.has(r.id) ? savedById.get(r.id).sinceRow : currentRespLastRow) : r.sinceRow]);
      setJsonProp(pr, key, { rows: stateRows, choices: finalChoices });
      continue;
    }

    // ハウス予算: ハウス名(ブロック見出し)とハウス予算項目(全ブロック共通の項目行)に分けて同期
    const uniq = a => [...new Set(a)];
    if (!saved) {
      const finalNames = [], finalItems = [];
      const nameSeen = new Set(), itemSeen = new Set();
      for (const v of curFormNames) if (!nameSeen.has(v)) { nameSeen.add(v); finalNames.push(v); }
      for (const v of curFormItems) if (!itemSeen.has(v)) { itemSeen.add(v); finalItems.push(v); }
      const sheetNames = uniq([...curRows.map(r => r.budget), ...extraHouseNames(ss, k, curRows)]), sheetItems = uniq(curRows.map(r => r.item));
      for (const h of sheetNames) if (!nameSeen.has(h)) { nameSeen.add(h); finalNames.push(h); }
      for (const it of sheetItems) if (!itemSeen.has(it)) { itemSeen.add(it); finalItems.push(it); }
      const sheetItemSet = new Set(sheetItems), sheetNameSet = new Set(sheetNames);
      const created = [];
      for (const it of finalItems) {
        if (sheetItemSet.has(it)) continue;
        const c = addHouseItemRows(ss, k, it, currentRespLastRow);
        created.push(...c);
        if (c.length) changes.push(`${k.item}: + ${it}`);
      }
      for (const h of finalNames) {
        if (sheetNameSet.has(h)) continue;
        const c = addHouseBlock(ss, k, h, currentRespLastRow, finalItems);
        created.push(...c);
        if (c.length) changes.push(`${k.name}: + ${h}`);
      }
      if (applyFormChoices(nameQ, finalNames, false, detail)) changes.push(`${k.name}: フォーム更新`);
      if (applyFormChoices(itemQ, finalItems, true, detail)) changes.push(`${k.item}: フォーム更新`);
      const stateRows = curRows.map(r => [r.id, r.budget, r.item, r.sinceRow == null ? 0 : r.sinceRow]);
      for (const c of created) stateRows.push([c.id, c.budget, c.item, c.sinceRow == null ? currentRespLastRow : c.sinceRow]);
      setJsonProp(pr, key, { rows: stateRows, choices: { names: finalNames, items: finalItems } });
      continue;
    }

    const baseNames = (saved.choices && saved.choices.names) || [];
    const baseItems = (saved.choices && saved.choices.items) || [];
    const baseNameSet = new Set(baseNames), baseItemSet = new Set(baseItems);
    const sinceByName = new Map(), sinceByItem = new Map();
    for (const [id, h, it, s] of savedRows) {
      baseNameSet.add(h); baseItemSet.add(it);
      if (!sinceByName.has(h) || (s ?? 0) < sinceByName.get(h)) sinceByName.set(h, s ?? 0);
      if (!sinceByItem.has(it) || (s ?? 0) < sinceByItem.get(it)) sinceByItem.set(it, s ?? 0);
    }
    const curNameOrder = uniq([...curRows.map(r => r.budget), ...extraHouseNames(ss, k, curRows)]);
    const curNameSet = new Set(curNameOrder), curItemSet = new Set(curRows.map(r => r.item));
    const curItemOrder = uniq(curRows.map(r => r.item));
    const curById = new Map(curRows.map(r => [r.id, r]));
    const houseTrans = new Map(), itemTrans = new Map();
    for (const [id, h, it] of savedRows) {
      const cr = curById.get(id);
      if (!cr) continue;
      if (cr.budget !== h) addTrans(houseTrans, h, cr.budget);
      if (cr.item !== it) addTrans(itemTrans, it, cr.item);
    }
    const sheetNameOps = deriveSetOps(baseNameSet, curNameSet, curNameOrder, houseTrans);
    const sheetItemOps = deriveSetOps(baseItemSet, curItemSet, curItemOrder, itemTrans);
    const fNameDiff = diffChoices(baseNames, curFormNames);
    const fItemDiff = diffChoices(baseItems, curFormItems);
    const nameOutcome = mergeOutcome(baseNames, sheetNameOps.renames, sheetNameOps.deletes, fNameDiff);
    const itemOutcome = mergeOutcome(baseItems, sheetItemOps.renames, sheetItemOps.deletes, fItemDiff);
    const finalNames = mergeChoiceOrder(curFormNames, baseNames, nameOutcome, fNameDiff, sheetNameOps.adds);
    const finalItems = mergeChoiceOrder(curFormItems, baseItems, itemOutcome, fItemDiff, sheetItemOps.adds);
    const finalNameSet = new Set(finalNames), finalItemSet = new Set(finalItems);

    // シート: 名前変更
    for (const h of baseNames) {
      const nh = nameOutcome.get(h);
      if (!nh || nh === h) continue;
      renameHouseRows(ss, k, h, nh);
      for (const r of curRows) if (r.budget === h) r.budget = nh;
      changes.push(`${k.name}: ~ ${h} → ${nh}`);
    }
    for (const it of baseItems) {
      const ni = itemOutcome.get(it);
      if (!ni || ni === it) continue;
      renameHouseItemRows(ss, k, it, ni);
      for (const r of curRows) if (r.item === it) r.item = ni;
      changes.push(`${k.item}: ~ ${it} → ${ni}`);
    }
    // シート: 削除(ハウス→項目の順)
    for (const h of baseNames) {
      if (nameOutcome.get(h) !== null) continue;
      deleteHouseBlocks(ss, k, h);
      const keep = curRows.filter(r => r.budget !== h);
      curRows.length = 0; curRows.push(...keep);
      changes.push(`${k.name}: - ${h}`);
    }
    for (const it of baseItems) {
      if (itemOutcome.get(it) !== null) continue;
      deleteHouseItems(ss, k, it);
      const keep = curRows.filter(r => r.item !== it);
      curRows.length = 0; curRows.push(...keep);
      changes.push(`${k.item}: - ${it}`);
    }
    // シート: 追加(項目→ハウスの順)
    for (const it of finalItems) {
      if (!finalItemSet.has(it) || curRows.some(r => r.item === it)) continue;
      const created = addHouseItemRows(ss, k, it, currentRespLastRow);
      for (const c of created) curRows.push({ id: c.id, budget: c.budget, item: c.item, sinceRow: c.sinceRow == null ? currentRespLastRow : c.sinceRow });
      if (created.length) changes.push(`${k.item}: + ${it}`);
    }
    const liveHouseNames = new Set([...curRows.map(r => r.budget), ...extraHouseNames(ss, k, curRows)]);
    for (const h of finalNames) {
      if (!finalNameSet.has(h) || liveHouseNames.has(h)) continue;
      const created = addHouseBlock(ss, k, h, currentRespLastRow, finalItems);
      for (const c of created) curRows.push({ id: c.id, budget: c.budget, item: c.item, sinceRow: c.sinceRow == null ? currentRespLastRow : c.sinceRow });
      liveHouseNames.add(h);
      if (created.length) changes.push(`${k.name}: + ${h}`);
    }
    for (const h of baseNames) {
      const nh = nameOutcome.get(h);
      if (nh && nh !== h) newAliases.push({ kind, sinceRow: sinceByName.get(h) ?? 0, fromB: h, fromI: '*', toB: nh, toI: '*' });
    }
    for (const it of baseItems) {
      const ni = itemOutcome.get(it);
      if (ni && ni !== it) newAliases.push({ kind, sinceRow: sinceByItem.get(it) ?? 0, fromB: '*', fromI: it, toB: '*', toI: ni });
    }
    if (applyFormChoices(nameQ, finalNames, false, detail)) changes.push(`${k.name}: フォーム更新`);
    if (applyFormChoices(itemQ, finalItems, true, detail)) changes.push(`${k.item}: フォーム更新`);
    const stateRows = curRows.map(r => [r.id, r.budget, r.item, r.sinceRow == null ? (savedById.has(r.id) ? savedById.get(r.id).sinceRow : currentRespLastRow) : r.sinceRow]);
    setJsonProp(pr, key, { rows: stateRows, choices: { names: finalNames, items: finalItems } });
  }

  const oldAliases = getJsonProp(pr, prefix + 'ALIASES') || [];
  const aliases = collapseAliases([...oldAliases, ...newAliases]);
  setJsonProp(pr, prefix + 'ALIASES', aliases);
  ensureAggSheet(ss, aliases);
  try { CacheService.getScriptCache().remove('manifest'); } catch (_) {}
  return changes;
}

function composeAlias(a, b) {
  if (a.kind !== b.kind) return null;
  const match = (from, to) => (from === '*' ? true : (to !== '*' && to === from));
  if (!match(b.fromB, a.toB) || !match(b.fromI, a.toI)) return null;
  return {
    kind: a.kind,
    sinceRow: a.sinceRow,
    fromB: a.fromB, fromI: a.fromI,
    toB: b.fromB === '*' ? a.toB : b.toB,
    toI: b.fromI === '*' ? a.toI : b.toI,
  };
}

function collapseAliases(aliases) {
  let out = [];
  const seen = new Set();
  for (const a of aliases) {
    const x = { kind: a.kind, sinceRow: Number(a.sinceRow) || 0, fromB: a.fromB, fromI: a.fromI, toB: a.toB, toI: a.toI };
    if (x.fromB === x.toB && x.fromI === x.toI) continue;
    const k = JSON.stringify([x.kind, x.sinceRow, x.fromB, x.fromI, x.toB, x.toI]);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(x);
  }
  for (let iter = 0; iter < 100; iter++) {
    let changed = false;
    outer:
    for (let i = 0; i < out.length; i++) {
      for (let j = 0; j < out.length; j++) {
        if (i === j) continue;
        const c = composeAlias(out[i], out[j]);
        if (!c || (c.toB === out[i].toB && c.toI === out[i].toI)) continue;
        if (c.fromB === c.toB && c.fromI === c.toI) out.splice(i, 1);
        else out[i] = c;
        changed = true;
        break outer;
      }
    }
    if (!changed) break;
  }
  const seen2 = new Set();
  return out.filter(a => {
    if (a.fromB === a.toB && a.fromI === a.toI) return false;
    const k = JSON.stringify([a.kind, a.sinceRow, a.fromB, a.fromI, a.toB, a.toI]);
    if (seen2.has(k)) return false;
    seen2.add(k);
    return true;
  });
}

// ---------- 回答シート ----------

// 予算名・予算項目を新旧の回答で同じ形に揃える列をプロセスチェックシートに足し、予算タブの集計式をそこへ向ける。
function migrateSheet(ss) {
  guardProd(ss.getId());
  const pc = ss.getSheetByName(PC_TAB);
  const resp = ss.getSheetByName(RESP_TAB);
  const nameCol = pc.getLastColumn() + 1;
  const itemCol = nameCol + 1;
  if (pc.getMaxColumns() < itemCol) pc.insertColumnsAfter(pc.getMaxColumns(), itemCol - pc.getMaxColumns());
  const targetRow = Math.max(4600, resp.getMaxRows(), resp.getLastRow() + 500);
  if (pc.getMaxRows() < targetRow + 1) pc.insertRowsAfter(pc.getMaxRows(), targetRow + 1 - pc.getMaxRows());
  if (pc.getRange(3, nameCol).getValue() !== '') throw new Error('集計用の列が空いていない');
  if (pc.getRange(3, 1, 1, pc.getLastColumn()).getValues()[0].includes('予算名(集計用)')) throw new Error('移行済み(集計用の列がある)');
  const nameCols = unfiltered(pc, () => writeAggFormulas(ss, nameCol, { targetRow }));
  const skipped = [];
  let changed = 0;
  for (const sh of budgetTabs(ss)) {
    unfiltered(sh, () => {
      sh.getDataRange().getFormulasR1C1().forEach((row, i) => row.forEach((f, j) => {
        if (!f.includes(PC_TAB)) return;
        const g = rewriteSumifs(f, nameCols, nameCol, itemCol);
        if (g === null) skipped.push(`${sh.getName()}!${sh.getRange(i + 1, j + 1).getA1Notation()}: ${f}`);
        else if (g !== f) { sh.getRange(i + 1, j + 1).setFormulaR1C1(g); changed++; }
      }));
    });
  }
  return { nameCol, itemCol, changed, skipped };
}

function lit(s) { return '"' + String(s).replace(/"/g, '""') + '"'; }

function aliasExpr(field, aliases, kVar, bVar, iVar) {
  const base = field === 'B' ? bVar : iVar;
  let expr = base;
  const sorted = [...aliases].sort((a, b) => (Number(b.sinceRow) || 0) - (Number(a.sinceRow) || 0));
  for (const a of sorted) {
    const to = field === 'B' ? a.toB : a.toI;
    if (to == null || to === '*') continue;
    const conds = [`ROW(row_v)>=${Number(a.sinceRow) || 0}`];
    if (a.kind) conds.push(`${kVar}=${lit(a.kind)}`);
    if (a.fromB && a.fromB !== '*') conds.push(`${bVar}=${lit(a.fromB)}`);
    if (a.fromI && a.fromI !== '*') conds.push(`${iVar}=${lit(a.fromI)}`);
    expr = `IF(AND(${conds.join(',')}),${lit(to)},${expr})`;
  }
  return expr;
}

// 集計用 2 列(nameCol, nameCol+1)の式。新旧の回答を同じ予算名・項目に揃え、過去の回答も別名で読み替える
function aggFormulas(ss, nameCol, targetRow, aliases = []) {
  const resp = ss.getSheetByName(RESP_TAB);
  const head = resp.getRange(1, 1, 1, resp.getLastColumn()).getValues()[0].map(s => String(s).trim());
  const col = t => { const i = head.indexOf(t); if (i < 0) throw new Error('回答列が無い: ' + t); return i + 1; };
  const [kind, house, houseItem, iin, club, mypro] = ['予算選択', 'ハウス名', 'ハウス予算項目', '委員会名選択', 'クラブ名選択', 'マイプロジェクト選択'].map(col);
  const last = resp.getRange(1, resp.getLastColumn()).getA1Notation().replace(/\d+/, '');
  const R = `'${RESP_TAB}'!A3:${last}${targetRow}`;
  const sel = `INDEX(row_v,1,${iin})&INDEX(row_v,1,${club})&INDEX(row_v,1,${mypro})`;
  // プロセスチェックシートの 4 行目 = 回答の 3 行目(A4 の IMPORTRANGE と同じずれ)
  const bRaw = `IF(kind_v="","",IF(kind_v="ハウス予算",INDEX(row_v,1,${house}),IFERROR(REGEXEXTRACT(sel_v,"^[^｜|]*"),"")))`;
  const iRaw = `IF(kind_v="","",IF(kind_v="ハウス予算",INDEX(row_v,1,${houseItem}),IF(REGEXMATCH(sel_v,"[｜|]"),REGEXEXTRACT(sel_v,"[｜|](.*)$"),IFERROR(TEXTJOIN("",TRUE,FILTER(row_v,(col_v>${iin})*(col_v<>${club})*(col_v<>${mypro}))),""))))`;
  const pre = `BYROW(${R},LAMBDA(row_v,LET(kind_v,INDEX(row_v,1,${kind}),sel_v,${sel},col_v,SEQUENCE(1,COLUMNS(row_v)),b_raw,${bRaw},i_raw,${iRaw}`;
  return {
    name: `=${pre},b_out,${aliasExpr('B', aliases, 'kind_v', 'b_raw', 'i_raw')},b_out)))`,
    item: `=${pre},i_out,${aliasExpr('I', aliases, 'kind_v', 'b_raw', 'i_raw')},i_out)))`,
    cols: [house, iin, club, mypro],
  };
}

// 集計用 2 列を書く(移行用)。返り値は旧回答の予算名列
function writeAggFormulas(ss, nameCol, opt = {}) {
  guardProd(ss.getId());
  const resp = ss.getSheetByName(RESP_TAB);
  const pc = ss.getSheetByName(PC_TAB);
  const targetRow = opt.targetRow || Math.max(4600, resp.getMaxRows(), resp.getLastRow() + 500);
  const f = aggFormulas(ss, nameCol, targetRow, opt.aliases || []);
  pc.getRange(3, nameCol, 1, 2).setValues([['予算名(集計用)', '予算項目(集計用)']]);
  pc.getRange(4, nameCol).setFormula(f.name);
  pc.getRange(4, nameCol + 1).setFormula(f.item);
  return f.cols;
}

// 回答が増えても集計用の列が届くよう行数を伸ばし、A4 の回答範囲と集計用の 2 式を必要時だけ更新する
function ensureAggSheet(ss, aliases = []) {
  const resp = ss.getSheetByName(RESP_TAB);
  const pc = ss.getSheetByName(PC_TAB);
  const targetRow = Math.max(4600, resp.getMaxRows(), resp.getLastRow() + 500);
  if (pc.getMaxRows() < targetRow + 1) pc.insertRowsAfter(pc.getMaxRows(), targetRow + 1 - pc.getMaxRows());
  unfiltered(pc, () => {
    const a4 = pc.getRange('A4');
    const f4 = a4.getFormula();
    if (f4) {
      let capChanged = false;
      const nf = f4.replace(/(![A-Z]+\d+:[A-Z]+)(\d+)/gi, (m, p, n) => {
        if (Number(n) < targetRow) { capChanged = true; return p + targetRow; }
        return m;
      });
      if (capChanged) a4.setFormula(nf);
    }
    const headers = pc.getRange(3, 1, 1, pc.getLastColumn()).getValues()[0].map(v => String(v).trim());
    const nameCol = headers.indexOf('予算名(集計用)') + 1;
    if (!nameCol) throw new Error('予算名(集計用) の列が無い');
    const f = aggFormulas(ss, nameCol, targetRow, aliases);
    const nr = pc.getRange(4, nameCol), ir = pc.getRange(4, nameCol + 1);
    if (nr.getFormula() !== f.name) nr.setFormula(f.name);
    if (ir.getFormula() !== f.item) ir.setFormula(f.item);
  });
  return targetRow;
}

// 金額列(CY)以外を合計している既存の式(コピーミス)を、同じ列のほかの行と同じ式に直す。migrateSheet の後に呼ぶ
function repairBroken(ss, nameCol) {
  guardProd(ss.getId());
  const out = [];
  for (const sh of budgetTabs(ss)) {
    unfiltered(sh, () => {
      const fs = sh.getDataRange().getFormulasR1C1();
      fs.forEach((row, i) => row.forEach((f, j) => {
        if (!f.includes(PC_TAB) || f.includes(`C${nameCol}:C${nameCol}`)) return; // 書き換え済みの式は正しい
        const g = columnFormula(fs.map(r => r[j]), nameCol);
        const a1 = `${sh.getName()}!${sh.getRange(i + 1, j + 1).getA1Notation()}`;
        if (g) { sh.getRange(i + 1, j + 1).setFormulaR1C1(g); out.push(`${a1}: ${f} → ${g}`); }
        else out.push(`${a1}: 直せない(同じ列に手本の式が無い) ${f}`);
      }));
    });
  }
  return out;
}

function budgetTabs(ss) {
  return ss.getSheets().filter(sh => !sh.isSheetHidden() && Object.values(KINDS).some(k => k.tab.test(sh.getName())));
}

function snapshot(ss) {
  SpreadsheetApp.flush();
  return Object.fromEntries(budgetTabs(ss).map(sh => [sh.getName(), sh.getDataRange().getDisplayValues()]));
}

function diff(a, b) {
  const out = [];
  for (const name in a) a[name].forEach((row, i) => row.forEach((v, j) => {
    const w = (b[name] && b[name][i] || [])[j];
    if (v !== w) out.push(`${name}!R${i + 1}C${j + 1}: ${v} → ${w}`);
  }));
  return out;
}

// ---------- manifest(AI 向け) ----------

function entryId(form, it) {
  const T = FormApp.ItemType;
  const t = it.getType();
  let r;
  if (t === T.TEXT) r = it.asTextItem().createResponse('1');
  else if (t === T.PARAGRAPH_TEXT) r = it.asParagraphTextItem().createResponse('1');
  else if (t === T.DATE) r = it.asDateItem().createResponse(new Date());
  else if (t === T.MULTIPLE_CHOICE || t === T.LIST) { const q = choiceItem(it); r = q.createResponse(q.getChoices()[0].getValue()); }
  else if (t === T.CHECKBOX) { const q = it.asCheckboxItem(); r = q.createResponse([q.getChoices()[0].getValue()]); }
  else return null;
  return form.createResponse().withItemResponse(r).toPrefilledUrl().match(/entry\.(\d+)/)[1];
}

function navTo(type, page) {
  const N = FormApp.PageNavigationType;
  if (type === N.GO_TO_PAGE && page) return page.getTitle();
  if (type === N.SUBMIT) return '送信';
  return null;
}

function toMarkdown(form) {
  const T = FormApp.ItemType;
  const kinds = { TEXT: '記述', PARAGRAPH_TEXT: '記述', DATE: '日付 YYYY-MM-DD', MULTIPLE_CHOICE: '単一選択', LIST: 'プルダウン', CHECKBOX: '複数選択(同じ entry を繰り返す)' };
  const lines = [`# ${form.getTitle()}`, '', `prefill URL: \`${form.getPublishedUrl()}?usp=pp_url\` に \`&entry.<ID>=<値>\` を足す(値は URL エンコード)。`, '', '## (1ページ目)'];
  for (const it of form.getItems()) {
    const t = it.getType();
    const title = it.getTitle().replace(/\s+/g, ' ').trim();
    if (t === T.PAGE_BREAK) {
      const pb = it.asPageBreakItem();
      const to = navTo(pb.getPageNavigationType(), pb.getGoToPage());
      if (to) lines.push(`(このセクションを終えたら → ${to})`);
      lines.push('', `## ${title}`);
      continue;
    }
    if (t === T.FILE_UPLOAD) { lines.push(`- ${title} 必須・ファイル(prefill 不可・ブラウザで添付)`); continue; }
    if (!kinds[t]) continue; // 見出し・画像など
    const q = it[{ TEXT: 'asTextItem', PARAGRAPH_TEXT: 'asParagraphTextItem', DATE: 'asDateItem', MULTIPLE_CHOICE: 'asMultipleChoiceItem', LIST: 'asListItem', CHECKBOX: 'asCheckboxItem' }[t]]();
    const id = entryId(form, it);
    lines.push(`- ${title} \`entry.${id}\` ${q.isRequired() ? '必須' : '任意'}・${kinds[t]}`);
    if (it.getHelpText()) lines.push(`  - 説明: ${it.getHelpText().replace(/\s+/g, ' ')}`);
    if (!q.getChoices) continue;
    for (const c of q.getChoices()) {
      const to = t === T.CHECKBOX ? null : navTo(c.getPageNavigationType(), c.getGotoPage());
      lines.push(`  - ${c.getValue()}${to ? ` → ${to}` : ''}`);
    }
    if (q.hasOtherOption && q.hasOtherOption()) lines.push(`  - その他(自由記述: \`entry.${id}=__other_option__&entry.${id}.other_option_response=<値>\`)`);
  }
  return lines.join('\n') + '\n';
}

function doGet(e) {
  const p = PropertiesService.getScriptProperties().getProperties();
  if (!p.TOKEN || e.parameter.token !== p.TOKEN) return ContentService.createTextOutput('forbidden');
  const cache = CacheService.getScriptCache();
  let md = cache.get('manifest');
  if (!md) { md = toMarkdown(FormApp.openById(p.FORM_ID)); cache.put('manifest', md, 300); }
  return ContentService.createTextOutput(md);
}

// ---------- エディタから実行する手順 ----------

function log(s) { console.log(s); }

function props() { return PropertiesService.getScriptProperties(); }

// 同期本体(本番)
function sync() {
  const p = props().getProperties();
  const changes = syncTarget(FormApp.openById(p.FORM_ID), SpreadsheetApp.openById(p.SHEET_ID), '');
  props().setProperty('LAST_SYNC', `${new Date().toISOString()} 変更${changes.length}件`); // 自動同期が動いているかの確認用
  refreshCanvas();
  log(JSON.stringify(changes));
}

// 5 分ごと: フォームの選択肢が保存状態のままならスプレッドシートを開かずキャンバスだけ更新する
function periodicSync() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return;
  try {
    const pr = props();
    const p = pr.getProperties();
    const form = FormApp.openById(p.FORM_ID);
    const kinds = Object.entries(KINDS);
    let changed = false;
    for (let idx = 0; idx < kinds.length && !changed; idx++) {
      const [kind, k] = kinds[idx];
      const saved = getJsonProp(pr, `SYNC_${idx}`);
      if (!saved) { changed = true; break; }
      let rawDiff = false;
      const rawNameVals = choiceItem(resolveItem(form, k.name, '')).getChoices().map(c => c.getValue())
        .filter(v => !isPlaceholder(v));
      const nameVals = rawNameVals.map(v => {
        const n = kind === 'ハウス予算' ? String(v).trim() : normalizeChoice(kind, v);
        if (String(v) !== n) rawDiff = true;
        return n;
      });
      let now;
      if (k.item) {
        const rawItemVals = choiceItem(resolveItem(form, k.item, '')).getChoices().map(c => c.getValue())
          .filter(v => !isPlaceholder(v));
        const itemVals = rawItemVals.map(v => {
          const n = String(v).trim();
          if (String(v) !== n) rawDiff = true;
          return n;
        });
        now = { names: nameVals, items: itemVals };
      } else now = nameVals;
      if (rawDiff || JSON.stringify(saved.choices) !== JSON.stringify(now)) changed = true;
    }
    if (!changed) { refreshCanvas(form); return; }
    const updated = DriveApp.getFileById(p.FORM_ID).getLastUpdated().getTime();
    if (Date.now() - updated < 90000) return; // フォームを編集中は触らない
    sync();
  } finally {
    lock.releaseLock();
  }
}

// 予算タブを編集したら自動で sync する(migrateProduction が installSyncTrigger で設定)
function onBudgetChange(e) {
  if (e && e.changeType === 'FORMAT') return;
  const shName = e && e.source && e.source.getActiveSheet ? e.source.getActiveSheet().getName() : '';
  if (e && e.changeType === 'INSERT_ROW' && shName === RESP_TAB) return;
  if (!shouldSync(e && e.changeType, shName)) return;
  const lock = LockService.getScriptLock();
  lock.waitLock(30000); // 続けて編集されても 1 本ずつ。後の実行が最新の予算タブを読む
  try { sync(); } finally { lock.releaseLock(); }
}

function installSyncTrigger() {
  const pr = props();
  let p = pr.getProperties();
  if (!p.FORM_ID) { pr.setProperty('FORM_ID', PROD_FORM_ID); p = pr.getProperties(); }
  if (!p.SHEET_ID) { pr.setProperty('SHEET_ID', PROD_SHEET_ID); p = pr.getProperties(); }
  const ss = SpreadsheetApp.openById(p.SHEET_ID);
  ScriptApp.getProjectTriggers().filter(t => {
    if (!['onBudgetChange', 'refreshCanvas', 'periodicSync'].includes(t.getHandlerFunction())) return false;
    if (p.REHEARSAL_SHEET_ID && t.getTriggerSourceId && t.getTriggerSourceId() === p.REHEARSAL_SHEET_ID) return false;
    return true;
  }).forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('onBudgetChange').forSpreadsheet(ss).onChange().create();
  ScriptApp.newTrigger('periodicSync').timeBased().everyMinutes(5).create();
  sync();
}

function onOpen() {
  try {
    SpreadsheetApp.getUi().createMenu('経費フォーム連携')
      .addItem('いま同期する', 'sync')
      .addItem('自動同期を再設定', 'installSyncTrigger')
      .addToUi();
  } catch (_) { /* UI の無い実行では何もしない */ }
}

// フォームの構成(manifest)を Slack キャンバスに書き出す。AI はこれを読む。内容が変わったときだけ書く
function refreshCanvas(form) {
  if (typeof SLACK_TOKEN === 'undefined' || typeof CANVAS_ID === 'undefined') return;
  // 手順(gas/procedure.html。リポジトリで管理)とフォームの構成を 1 枚にまとめる
  const md = HtmlService.createHtmlOutputFromFile('procedure').getContent().trim() + '\n\n---\n\n# フォームの構成\n\n'
    + toMarkdown(form || FormApp.openById(props().getProperty('FORM_ID')));
  const hash = Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, md, Utilities.Charset.UTF_8));
  if (props().getProperty('CANVAS_HASH') === hash) return;
  const r = UrlFetchApp.fetch('https://slack.com/api/canvases.edit', {
    method: 'post', contentType: 'application/json; charset=utf-8', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + SLACK_TOKEN },
    payload: JSON.stringify({ canvas_id: CANVAS_ID, changes: [{ operation: 'replace', document_content: { type: 'markdown', markdown: md } }] }),
  });
  const j = JSON.parse(r.getContentText());
  if (!j.ok) throw new Error('Slack キャンバスの更新に失敗: ' + j.error);
  props().setProperty('CANVAS_HASH', hash);
  log('canvas updated');
}

// 本番シートは読むだけ: 予算タブの項目から質問の選択肢を作る(シート書き込み・メタデータ・集計シート更新なし)
function populateFormChoices(form, ss) {
  const detail = findPage(form, '費用詳細入力');
  const changes = [];
  const uniq = a => [...new Set(a)];
  for (const [kind, k] of Object.entries(KINDS)) {
    const nameQ = choiceItem(findItem(form, k.name));
    const curNames = nameQ.getChoices().map(c => c.getValue()).filter(v => !isPlaceholder(v));
    const rows = [];
    for (const sh of budgetTabs(ss)) {
      if (!k.tab.test(sh.getName())) continue;
      const rg = sh.getDataRange();
      for (const [b, i] of budgetRows(rg.getDisplayValues(), rg.getFormulas())) rows.push([b, i]);
    }
    if (kind !== 'ハウス予算') {
      const seen = new Set();
      const finalChoices = [];
      for (const v of curNames.map(v => normalizeChoice(kind, v))) if (!seen.has(v)) { seen.add(v); finalChoices.push(v); }
      for (const [b, i] of rows) { const l = b + SEP + i; if (!seen.has(l)) { seen.add(l); finalChoices.push(l); } }
      if (applyFormChoices(nameQ, finalChoices, true, detail)) changes.push(`${k.name}: フォーム更新`);
    } else {
      const itemQ = choiceItem(findItem(form, k.item));
      const curItems = itemQ.getChoices().map(c => c.getValue()).filter(v => !isPlaceholder(v)).map(v => String(v).trim());
      const finalNames = uniq([...curNames.map(v => String(v).trim()), ...rows.map(r => String(r[0]).trim())]);
      const finalItems = uniq([...curItems, ...rows.map(r => String(r[1]).trim())]);
      if (applyFormChoices(nameQ, finalNames, false, detail)) changes.push(`${k.name}: フォーム更新`);
      if (applyFormChoices(itemQ, finalItems, true, detail)) changes.push(`${k.item}: フォーム更新`);
    }
  }
  return changes;
}

// 手順1: 本番フォームのコピーを新構成にし、選択肢を本番の予算タブから入れる(本番は読むだけ)。回答先は無し。
function step1_createTestForm() {
  const file = DriveApp.getFileById(PROD_FORM_ID).makeCopy('[TEST] 経費申請フォーム(新構成)', DriveApp.getRootFolder());
  const form = FormApp.openById(file.getId());
  try { form.removeDestination(); } catch (_) { /* 回答先なし */ }
  form.setPublished(true); // コピーは未公開・受付停止で作られる
  form.setAcceptingResponses(true);
  const deleted = migrateForm(form);
  const choiceChanges = populateFormChoices(form, SpreadsheetApp.openById(PROD_SHEET_ID));
  const p = props();
  if (!p.getProperty('TOKEN')) p.setProperty('TOKEN', Utilities.getUuid());
  const set = { TEST_FORM_ID: form.getId() };
  if (!p.getProperty('FORM_ID')) set.FORM_ID = form.getId();
  if (!p.getProperty('SHEET_ID')) set.SHEET_ID = PROD_SHEET_ID;
  p.setProperties(set);
  log(JSON.stringify({ edit: form.getEditUrl(), view: form.getPublishedUrl(), deleted: deleted.length, choiceChanges }, null, 1));
}

// 移行の本体(step2 のコピーと本番で共通)。既存の集計値と承認・払い戻しの行が変わらないことも返す
function migrate(form, ss) {
  const pc = ss.getSheetByName(PC_TAB);
  if (pc.getRange(3, 1, 1, pc.getLastColumn()).getValues()[0].includes('予算名(集計用)')) throw new Error('移行済み(集計用の列がある)');
  const before = snapshot(ss), align = alignState(ss);
  const deleted = migrateForm(form);
  const sheet = migrateSheet(ss);
  syncTarget(form, ss, ss.getId() === PROD_SHEET_ID ? '' : 'COPY_');
  const migrated = snapshot(ss);
  const changes = diff(before, migrated); // 移行そのものでは値が変わらないこと
  const repaired = repairBroken(ss, sheet.nameCol);
  const repairChanges = diff(migrated, snapshot(ss)); // コピーミスの修正で変わる値(そのセルと合計・消化率)
  const now = alignState(ss);
  const alignMoved = align.filter((r, i) => JSON.stringify(r) !== JSON.stringify(now[i])).length;
  return { deleted: deleted.length, ...sheet, changedValues: changes.length, changes: changes.slice(0, 50), alignMoved, repaired, repairChanges: repairChanges.slice(0, 40) };
}

// 本番移行(docs/migration.md)。スクリプトプロパティ ALLOW_PROD=yes のときだけ動き、終わったら消す。
// REHEARSAL_SHEET_ID / REHEARSAL_FORM_ID があればリハーサル用コピーが対象(prepareRehearsal が設定、endRehearsal が消す)
function migrateProduction() {
  const p = props().getProperties();
  if (p.ALLOW_PROD !== 'yes') throw new Error('スクリプト プロパティ ALLOW_PROD=yes を設定してから実行する');
  const rehearsal = !!(p.REHEARSAL_SHEET_ID || p.REHEARSAL_FORM_ID);
  if (rehearsal && (p.REHEARSAL_SHEET_ID === PROD_SHEET_ID || p.REHEARSAL_FORM_ID === PROD_FORM_ID || !p.REHEARSAL_SHEET_ID || !p.REHEARSAL_FORM_ID)) {
    throw new Error('リハーサル対象に本番 ID は指定できない');
  }
  const formId = rehearsal ? p.REHEARSAL_FORM_ID : PROD_FORM_ID, sheetId = rehearsal ? p.REHEARSAL_SHEET_ID : PROD_SHEET_ID;
  log(rehearsal ? '対象: リハーサル用コピー' : '対象: 本番');
  const form = FormApp.openById(formId);
  form.setAcceptingResponses(false); // 途中の構成で回答が来ないように
  try {
    const res = migrate(form, SpreadsheetApp.openById(sheetId));
    if (!rehearsal) {
      props().setProperties({ FORM_ID: formId, SHEET_ID: sheetId });
      installSyncTrigger();
    }
    CacheService.getScriptCache().remove('manifest');
    log(JSON.stringify(res, null, 1));
  } finally {
    props().deleteProperty('ALLOW_PROD');
    form.setAcceptingResponses(true);
  }
}

// リハーサル: 本番シートのコピー(移行済み、付いているフォームも複製される)で二方向同期を試す
function prepareRehearsal() {
  const copy = SpreadsheetApp.openById(DriveApp.getFileById(PROD_SHEET_ID).makeCopy(`${DEL} [リハーサル] 予実管理シート`, DriveApp.getRootFolder()).getId());
  const resp = copy.getSheetByName(RESP_TAB);
  const url = resp.getFormUrl();
  if (!url || url.includes(PROD_FORM_ID)) throw new Error('コピーにフォームの複製が付いていない: ' + url);
  const form = FormApp.openByUrl(url);
  if (resp.getLastRow() > 1) resp.getRange(2, 4, resp.getLastRow() - 1, 4).clearContent(); // 口座情報(D:G)は消す
  const forms = copy.getSheets().map(s => s.getFormUrl()).filter(Boolean).map(u => FormApp.openByUrl(u).getId());
  form.setPublished(true);
  stripUpload(form); // 共有ドライブにできるフォームのコピーは、アップロード質問があると受付停止になる
  unfiltered(copy.getSheetByName(PC_TAB), () => localizeImports(copy));
  const pr = props();
  for (const k of Object.keys(pr.getProperties())) {
    if (k.startsWith('REHEARSAL_')) pr.deleteProperty(k);
  }
  pr.setProperties({ REHEARSAL_SHEET_ID: copy.getId(), REHEARSAL_FORM_ID: form.getId() });
  rehearseSync();
  const marked = [...new Set([...forms, ...(typeof LEFTOVER_IDS === 'undefined' ? [] : LEFTOVER_IDS)])].map(markForDeletion);
  log(JSON.stringify({ sheet: copy.getUrl(), form: form.getEditUrl(), view: form.getPublishedUrl(), marked }, null, 1));
}

function rehearseSync() {
  const p = props().getProperties();
  const res = syncTarget(FormApp.openById(p.REHEARSAL_FORM_ID), SpreadsheetApp.openById(p.REHEARSAL_SHEET_ID), 'REHEARSAL_');
  log(JSON.stringify(res));
  return res;
}

// リハーサルの片付け: コピー元シートのトリガーだけ外し、コピーをゴミ箱へ
function endRehearsal() {
  const p = props().getProperties();
  for (const id of [p.REHEARSAL_SHEET_ID, p.REHEARSAL_FORM_ID].filter(Boolean)) {
    if (id === PROD_FORM_ID || id === PROD_SHEET_ID) throw new Error('本番');
  }
  ScriptApp.getProjectTriggers()
    .filter(t => p.REHEARSAL_SHEET_ID && t.getTriggerSourceId && t.getTriggerSourceId() === p.REHEARSAL_SHEET_ID)
    .forEach(t => ScriptApp.deleteTrigger(t));
  const out = [];
  for (const id of [p.REHEARSAL_SHEET_ID, p.REHEARSAL_FORM_ID].filter(Boolean)) {
    try { const f = DriveApp.getFileById(id); f.setTrashed(true); out.push(`${f.getName()}: ゴミ箱へ`); } catch (e) { out.push(`${id}: ${e.message}(削除依頼で消す)`); }
  }
  const pr = props();
  for (const k of Object.keys(pr.getProperties())) {
    if (k.startsWith('REHEARSAL_')) pr.deleteProperty(k);
  }
  log(out.join('\n'));
}

// 消す権限が無いファイルは名前の頭に [削除依頼] を付け、場所を返す
const DEL = '[削除依頼]';
function markForDeletion(id) {
  if (id === PROD_FORM_ID || id === PROD_SHEET_ID) throw new Error('本番');
  const f = DriveApp.getFileById(id);
  try { if (!f.getName().startsWith(DEL)) f.setName(`${DEL} ${f.getName()}`); } catch (e) { return `${id}: ${e.message}`; }
  const ps = f.getParents(), parent = ps.hasNext() ? ps.next() : null;
  return `${f.getName()} | ${f.getUrl()} | ${parent ? `${parent.getName()} ${parent.getUrl()}` : '-'}`;
}

// プロジェクトの設定画面でプロパティを保存できないとき用: ALLOW_PROD=yes をスクリプトから設定する
function allowProd() {
  props().setProperty('ALLOW_PROD', 'yes');
  log('ALLOW_PROD=yes');
}

// 検証で残ったプロパティ(長いログなど。設定画面の保存を妨げる)を消し、残りの名前と長さを出す
function cleanupProps() {
  const pr = props();
  Object.keys(pr.getProperties()).filter(k => k.startsWith('COPY_') || k.startsWith('REHEARSAL_'))
    .forEach(k => deletePropWithChunks(pr, k));
  ['LAST_LOG', 'DEV_LOG', 'DEV_PREV', 'TESTS', 'TESTS2', 'ALIGN_BASE', 'TEST_FORM_ID']
    .forEach(k => deletePropWithChunks(pr, k));
  const p = pr.getProperties();
  log(Object.keys(p).map(k => `${k}: ${k === 'TOKEN' ? '(非表示)' : String(p[k]).length + '文字'}`).join('\n'));
}

function guardProd(id) {
  if ((id === PROD_FORM_ID || id === PROD_SHEET_ID) && props().getProperty('ALLOW_PROD') !== 'yes') throw new Error('本番は ALLOW_PROD=yes のときだけ移行する');
}

// 手順2: 本番シートのコピー(リンクされたフォームも複製される)で移行し、既存の集計値が変わらないことを確かめる。
function step2_migrateCopy() {
  const copy = SpreadsheetApp.openById(DriveApp.getFileById(PROD_SHEET_ID).makeCopy('[TEST] 予実管理シート(移行検証)', DriveApp.getRootFolder()).getId());
  const url = copy.getSheetByName(RESP_TAB).getFormUrl();
  if (!url || url.includes(PROD_FORM_ID)) throw new Error('コピーにフォームの複製が付いていない: ' + url);
  const form = FormApp.openByUrl(url);
  const resp = copy.getSheetByName(RESP_TAB);
  if (resp.getLastRow() > 1) resp.getRange(2, 4, resp.getLastRow() - 1, 4).clearContent(); // 検証に不要な口座情報(D:G)は消す
  // シートの複製で、リンクされた他のフォーム(2022年下期)も複製される。後で消すために控える
  const others = copy.getSheets().map(s => s.getFormUrl()).filter(u => u && u !== url).map(u => FormApp.openByUrl(u).getId());
  props().setProperties({ COPY_SHEET_ID: copy.getId(), COPY_FORM_ID: form.getId(), COPY_OTHER_FORMS: others.join(',') });
  form.setPublished(true);
  stripUpload(form); // 共有ドライブにできたコピーは、アップロード質問があると回答を受け付けない
  unfiltered(copy.getSheetByName(PC_TAB), () => localizeImports(copy));

  log(JSON.stringify({ sheet: copy.getUrl(), form: form.getEditUrl(), ...migrate(form, copy) }, null, 1));
}

// 手順3: 区分ごとに 1 件ずつ、送信前の集計額とテスト回答の prefill URL を作る(ブラウザで送信 → step4)。
function step3_submitTests() {
  const p = props().getProperties();
  const form = FormApp.openById(p.COPY_FORM_ID);
  const ss = SpreadsheetApp.openById(p.COPY_SHEET_ID);
  const answer = (title, v) => {
    const it = findItem(form, title);
    const T = FormApp.ItemType;
    if (it.getType() === T.TEXT) return it.asTextItem().createResponse(String(v));
    if (it.getType() === T.DATE) return it.asDateItem().createResponse(v);
    return choiceItem(it).createResponse(v);
  };
  const first = title => choiceItem(findItem(form, title)).getChoices()[0].getValue();
  const noReceipt = choiceItem(findItem(form, 'レシート写真の必要性')).getChoices()
    .find(c => c.getPageNavigationType() === FormApp.PageNavigationType.SUBMIT).getValue();
  const tests = [];
  Object.entries(KINDS).forEach(([kind, k], n) => {
    const name = first(k.name);
    const [budget, item] = k.item ? [name, first(k.item)] : name.split(SEP);
    const amount = 90001 + n;
    const before = appliedAmount(ss, kind, budget, item); // 送信前に取る
    const r = form.createResponse();
    const qa = [['返金銀行口座登録', first('返金銀行口座登録')], ['予算選択', kind], [k.name, name], ...(k.item ? [[k.item, item]] : []),
      ['氏名(苗字+名前)', 'テスト'], ['購入日付', new Date()], ['勘定科目', first('勘定科目')], ['消費税率', first('消費税率')],
      ['購入先', 'テスト'], ['購入物品名', 'テスト'], ['購入目的', 'テスト'],
      ['経費精算金額(数字のみ入力)(一部金額の精算はできません！！)', amount], ['レシート写真の必要性', noReceipt]];
    // どの回答が弾かれたか分かるように 1 つずつ足す
    for (const [t, v] of qa) { try { r.withItemResponse(answer(t, v)); } catch (e) { throw new Error(`${kind} / ${t}: ${e.message}`); } }
    // FormResponse.submit() はシートのコピーに付いたフォームでは失敗する。Skill と同じく prefill URL をブラウザで送信する
    tests.push({ kind, budget, item, amount, before, url: r.toPrefilledUrl() });
  });
  props().setProperty('TESTS', JSON.stringify(tests));
  log(JSON.stringify(tests, null, 1));
}

function step4_verifyTests() {
  const p = props().getProperties();
  const ss = SpreadsheetApp.openById(p.COPY_SHEET_ID);
  SpreadsheetApp.flush();
  const res = JSON.parse(p.TESTS).map(t => {
    const after = appliedAmount(ss, t.kind, t.budget, t.item);
    return { ...t, after, ok: after - t.before === t.amount };
  });
  log(JSON.stringify(res, null, 1));
}

// 予算タブで予算名・項目が一致する行の「経費申請額」(行内で最初の集計式のセル)
function appliedAmount(ss, kind, budget, item) {
  for (const sh of budgetTabs(ss).filter(s => KINDS[kind].tab.test(s.getName()))) {
    const rg = sh.getRange(1, 1, sh.getLastRow(), Math.min(sh.getLastColumn(), 9));
    const v = rg.getDisplayValues(), f = rg.getFormulas(), raw = rg.getValues();
    let title = '';
    for (let i = 0; i < v.length; i++) {
      if (v[i + 1] && v[i + 1][1] === '予算項目') title = v[i][1];
      const j = f[i].findIndex(x => x.includes(PC_TAB));
      if (j >= 0 && (v[i][0] || title) === budget && v[i][1] === item) return Number(raw[i][j]);
    }
  }
  throw new Error(`予算タブに行が無い: ${budget} / ${item}`);
}

// 検証で作ったファイルをゴミ箱へ(本番 ID は触らない)。テストで添付した画像と、テストフォームの回答フォルダも
function cleanup() {
  const p = props().getProperties();
  const ids = [p.TEST_FORM_ID, p.COPY_FORM_ID, p.COPY_SHEET_ID, ...(p.COPY_OTHER_FORMS || '').split(',')].filter(Boolean);
  const files = [], folders = [];
  for (const it = DriveApp.searchFiles("title = 'test-receipt.png' and 'me' in owners"); it.hasNext();) files.push(it.next());
  for (const it = DriveApp.searchFolders("title contains '[TEST] 経費申請フォーム' and 'me' in owners"); it.hasNext();) folders.push(it.next());
  const out = [];
  for (const id of ids) {
    if (id === PROD_FORM_ID || id === PROD_SHEET_ID) throw new Error('本番');
    try { const f = DriveApp.getFileById(id); f.setTrashed(true); out.push(`${f.getName()}: trashed`); } catch (e) { out.push(`${id}: ${e.message}`); }
  }
  for (const f of [...files, ...folders]) { try { f.setTrashed(true); out.push(`${f.getName()}: trashed`); } catch (e) { out.push(`${f.getName()}: ${e.message}`); } }
  props().deleteProperty('TESTS'); props().deleteProperty('TESTS2'); props().deleteProperty('ALIGN_BASE');
  log(out.join('\n'));
}

// Skill に渡す URL と、いま返す manifest をログに出す
function info() {
  const p = props().getProperties();
  log(`manifest URL: ${ScriptApp.getService().getUrl()}?token=${p.TOKEN}`);
  log(toMarkdown(FormApp.openById(p.FORM_ID)));
}

// コピーの IMPORTRANGE は本番シートを読むので、同じ範囲の直接参照に置き換える(置き換え済みは飛ばす)
function localizeImports(copy) {
  if (copy.getId() === PROD_SHEET_ID) throw new Error('本番シートは触らない');
  const pc = copy.getSheetByName(PC_TAB);
  for (const a1 of ['A3', 'A4']) {
    const r = pc.getRange(a1);
    if (r.getFormula().startsWith(`=ARRAYFORMULA('${RESP_TAB}'!`)) continue;
    const m = r.getFormula().match(/IMPORTRANGE\("[^"]*","([^"]+)"\)/);
    if (!m) throw new Error(`${PC_TAB}!${a1} が想定外: ${r.getFormula()}`);
    r.setFormula(`=ARRAYFORMULA('${RESP_TAB}'!${m[1].split('!')[1]})`);
  }
}

// フィルタで隠れた行への setFormula はエラーなしで無視される(値は入る)。条件を一時的に外して書き、元に戻す
function unfiltered(sh, fn) {
  const fl = sh.getFilter();
  if (!fl) return fn();
  const r = fl.getRange(), saved = [];
  for (let c = r.getColumn(); c <= r.getLastColumn(); c++) {
    const cr = fl.getColumnFilterCriteria(c);
    if (cr) { saved.push([c, cr]); fl.removeColumnFilterCriteria(c); }
  }
  try { return fn(); } finally { saved.forEach(([c, cr]) => fl.setColumnFilterCriteria(c, cr)); }
}

// 共有ドライブのフォームはファイルアップロード質問があると回答を受け付けない(submit() も Invalid data updating form)。
// コピーのフォームからだけ外す。添付の経路はアップロード質問付きのテストフォーム(マイドライブ)で確かめる
function stripUpload(form) {
  if (form.getId() === PROD_FORM_ID) throw new Error('本番');
  form.getItems(FormApp.ItemType.FILE_UPLOAD).forEach(it => form.deleteItem(it));
  form.setAcceptingResponses(true);
}

// 手順5: 期の途中の選択肢追加(委員会タブに 1 行足して sync)と、口座未登録の分岐。送信はブラウザで prefill URL から行う。
function step5_prepare() {
  const p = props().getProperties();
  if (p.COPY_SHEET_ID === PROD_SHEET_ID || p.COPY_FORM_ID === PROD_FORM_ID) throw new Error('本番');
  const form = FormApp.openById(p.COPY_FORM_ID);
  const ss = SpreadsheetApp.openById(p.COPY_SHEET_ID);
  const NEW = ['26年度後期テスト追加委員会', '活動支援金'];
  const sh = budgetTabs(ss).find(s => KINDS['委員会予算'].tab.test(s.getName()));
  const rg = sh.getRange(1, 1, sh.getLastRow(), sh.getLastColumn());
  const v = rg.getDisplayValues(), f = rg.getFormulas();
  if (!v.some(r => r[0] === NEW[0])) {
    const i = v.findIndex((r, k) => r[0] && r[1] && f[k].some(x => x.includes(PC_TAB))); // 最初の委員会の行
    sh.insertRowAfter(i + 1);
    sh.getRange(i + 1, 1, 1, sh.getLastColumn()).copyTo(sh.getRange(i + 2, 1, 1, sh.getLastColumn()));
    sh.getRange(i + 2, 1, 1, 2).setValues([NEW]);
  }
  const changes = syncTarget(form, ss, ss.getId() === PROD_SHEET_ID ? '' : 'COPY_');
  const label = NEW.join(SEP);
  const inManifest = toMarkdown(form).includes(label);
  const first = t => choiceItem(findItem(form, t)).getChoices()[0].getValue();
  const resp = (t, val) => {
    const it = findItem(form, t), T = FormApp.ItemType;
    if (it.getType() === T.TEXT) return it.asTextItem().createResponse(String(val));
    if (it.getType() === T.DATE) return it.asDateItem().createResponse(val);
    return choiceItem(it).createResponse(val);
  };
  const noReceipt = choiceItem(findItem(form, 'レシート写真の必要性')).getChoices()
    .find(c => c.getPageNavigationType() === FormApp.PageNavigationType.SUBMIT).getValue();
  const acct = choiceItem(findItem(form, '返金銀行口座登録')).getChoices().map(c => c.getValue());
  const cases = [
    { name: 'midterm', account: acct[0], budget: NEW[0], item: NEW[1], amount: 90005 },
    { name: 'newAccount', account: acct.find(a => a.includes('ない')), budget: '26年度後期College Incubator Capital', item: '活動支援金', amount: 90006 },
  ];
  const tests = cases.map(c => {
    const qa = [['返金銀行口座登録', c.account], ['予算選択', '委員会予算'], ['委員会名選択', c.budget + SEP + c.item],
      ['氏名(苗字+名前)', 'テスト'], ['購入日付', new Date()], ['勘定科目', first('勘定科目')], ['消費税率', first('消費税率')],
      ['購入先', 'テスト'], ['購入物品名', 'テスト'], ['購入目的', 'テスト'],
      ['経費精算金額(数字のみ入力)(一部金額の精算はできません！！)', c.amount], ['レシート写真の必要性', noReceipt]];
    if (c.name === 'newAccount') qa.push(['銀行名', 'テスト銀行'], ['支店名', 'テスト支店'], ['口座番号(半角)', '0000000'], ['口座名義(カタカナ)', 'テスト']);
    const r = form.createResponse();
    qa.forEach(([t, val]) => r.withItemResponse(resp(t, val)));
    return { kind: '委員会予算', budget: c.budget, item: c.item, amount: c.amount, name: c.name, before: appliedAmount(ss, '委員会予算', c.budget, c.item), url: r.toPrefilledUrl() };
  });
  props().setProperty('TESTS2', JSON.stringify(tests));
  props().setProperty('ALIGN_BASE', JSON.stringify(alignState(ss)));
  log(JSON.stringify({ changes, inManifest, tests }, null, 1));
}

// 承認(CJ)・払い戻し(CK)が同じ回答の行に付いたままか: プロセスチェックシートの行ごとの [タイムスタンプ, CJ, CK]
function alignState(ss) {
  const pc = ss.getSheetByName(PC_TAB);
  const n = pc.getLastRow() - 3;
  const a = pc.getRange(4, 1, n, 1).getValues(), c = pc.getRange(4, CHECK_COLS[0], n, 2).getValues();
  return a.map((r, i) => [r[0] instanceof Date ? r[0].getTime() : String(r[0]), String(c[i][0]), String(c[i][1])]).filter(r => r[0] !== '');
}

// 手順6: step5 の送信結果・口座の分岐・行ずれ・テストフォームへの添付を確かめる(個人情報は出さない: 件数と真偽のみ)
function step6_verify() {
  const p = props().getProperties();
  const ss = SpreadsheetApp.openById(p.COPY_SHEET_ID);
  SpreadsheetApp.flush();
  const tests = JSON.parse(p.TESTS2).map(t => {
    const after = appliedAmount(ss, t.kind, t.budget, t.item);
    return { name: t.name, before: t.before, after, ok: after - t.before === t.amount };
  });
  // 口座未登録の回答には口座 4 項目(D:G)が入り、登録済みの回答には入らない
  const resp = ss.getSheetByName(RESP_TAB);
  const head = resp.getRange(1, 1, 1, resp.getLastColumn()).getValues()[0].map(x => String(x).trim());
  const amtCol = head.findIndex(h => h.startsWith('経費精算金額')) + 1;
  const last = resp.getRange(Math.max(2, resp.getLastRow() - 9), 1, Math.min(10, resp.getLastRow() - 1), resp.getLastColumn()).getValues();
  const acct = amount => { const r = last.find(x => Number(x[amtCol - 1]) === amount); return r ? r.slice(3, 7).every(x => x !== '') : 'row not found'; };
  // 行ずれ: step5 時点の行と今の行を比べる(新しい回答は末尾に足されるだけのはず)
  const base = JSON.parse(p.ALIGN_BASE), now = alignState(ss);
  const moved = base.filter((r, i) => JSON.stringify(r) !== JSON.stringify(now[i])).length;
  // 本番とも比べる(コピー作成時点までの行。本番で後から承認された分は差として出る)
  const prod = alignState(SpreadsheetApp.openById(PROD_SHEET_ID));
  const tsMismatch = base.filter((r, i) => !prod[i] || r[0] !== prod[i][0]).length;
  const checkDiff = base.filter((r, i) => prod[i] && r[0] === prod[i][0] && (r[1] !== prod[i][1] || r[2] !== prod[i][2])).length;
  const newRows = now.slice(base.length).map(r => [r[1], r[2]]);
  // テストフォームへの添付付き送信
  const tf = FormApp.openById(p.TEST_FORM_ID);
  const up = tf.getItems(FormApp.ItemType.FILE_UPLOAD)[0];
  const tr = tf.getResponses();
  const lastUp = tr.length ? tr[tr.length - 1].getResponseForItem(up) : null;
  log(JSON.stringify({
    tests, accountFilled: { newAccount: acct(90006), registered: acct(90005) },
    align: { rows: base.length, nowRows: now.length, movedSinceStep5: moved, timestampMismatchVsProd: tsMismatch, checkDiffVsProd: checkDiff, newRowsChecks: newRows },
    upload: { testFormResponses: tr.length, lastHasFile: !!(lastUp && lastUp.getResponse() && lastUp.getResponse().length) },
  }, null, 1));
}
