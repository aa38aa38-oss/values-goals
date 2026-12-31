/**
 * 紀律健身房 → 「記帳」試算表 同步橋接
 *
 * 加在「健康26」那個 Apps Script 專案裡（和 程式碼.gs、Index.html 放一起）。
 * 只新增 doPost()，不影響原本健康26 網頁（doGet）。
 * 會用到 程式碼.gs 已經有的：saveFoodRecord()、findTargetRow()、columnToLetter()、callGeminiFast()
 *
 * 指令碼屬性需要：
 *   APP_TOKEN       自己編的暗號，遊戲設定頁填一樣的
 *   GEMINI_API_KEY  （健康26 原本就要用）
 */

// 版本號：遊戲會檢查這個數字，太舊就提醒要更新 Sync.gs
const SYNC_VER = 4; // 4：依年份寫到「健康27／記帳27」等分頁

function doPost(e) {
  let body = {};
  try { body = JSON.parse(e.postData.contents || '{}'); } catch (err) { return syncJson_({ ok: false, error: 'JSON 格式錯誤' }); }
  const want = PropertiesService.getScriptProperties().getProperty('APP_TOKEN');
  if (!want || body.token !== want) return syncJson_({ ok: false, error: '暗號 APP_TOKEN 不正確' });
  try {
    switch (body.action) {
      case 'ping': return syncJson_({ ok: true, message: 'pong', hasGemini: true, sheets: true, v: SYNC_VER });
      case 'syncFood': return syncJson_({ ok: true, results: syncFood_(body.items || []) });
      case 'syncExpense': return syncJson_({ ok: true, results: syncExpense_(body.items || []) });
      case 'locate': return syncJson_({ ok: true, link: locate_(body.kind, body.date) });
      case 'removeFood': return syncJson_({ ok: true, results: removeEntries_('food', body.items || []) });
      case 'removeExpense': return syncJson_({ ok: true, results: removeEntries_('expense', body.items || []) });
      case 'save': return syncJson_({ ok: true, saved: gameSave_(body.records || []) });
      case 'list': return syncJson_({ ok: true, records: gameList_() });
      case 'saveWorkouts': return syncJson_(Object.assign({ ok: true }, saveWorkouts_(body.sessions || [])));
      case 'ask': return syncJson_({ ok: true, answer: gameAsk_(body) });
      default: return syncJson_({ ok: false, error: '未知的 action' });
    }
  } catch (err) {
    return syncJson_({ ok: false, error: String(err && err.message || err) });
  }
}

// ---------- 避免重複登記：記住最近已寫入的項目 id ----------
function syncedIds_() {
  try { return JSON.parse(PropertiesService.getScriptProperties().getProperty('SYNCED_IDS') || '[]'); } catch (e) { return []; }
}
function rememberIds_(ids) {
  const all = syncedIds_().concat(ids);
  PropertiesService.getScriptProperties().setProperty('SYNCED_IDS', JSON.stringify(all.slice(-400)));
}

// ---------- 直接連到試算表某一格的網址（遊戲裡按一下就打開） ----------
function sheetLink_(sheet, a1) {
  const url = SpreadsheetApp.getActiveSpreadsheet().getUrl().replace(/\/edit.*$/, '');
  return url + '/edit#gid=' + sheet.getSheetId() + (a1 ? '&range=' + a1 : '');
}
// 飲食分頁看「那一筆的日期」是哪一年：2026-12-31 → 健康26、2027-01-01 → 健康27（之後每年新增「健康28」…就會自動接上）
function foodSheetName_(dateStr) { return '健康' + String(Number(String(dateStr).slice(0, 4)) % 100); }
function foodSheet_(dateStr) { return SpreadsheetApp.getActiveSpreadsheet().getSheetByName(foodSheetName_(dateStr)); }
// 找某天在哪一列，回傳那一列的連結（找不到就連到分頁本身）
function locate_(kind, dateStr) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = kind === 'food' ? foodSheet_(dateStr) : ss.getSheetByName(expenseSheetName_(dateStr));
  if (!sheet) return '';
  try {
    const found = findTargetRow(sheet, dateStr);
    if (found.targetRow > 0) return sheetLink_(sheet, 'A' + found.targetRow + ':' + columnToLetter(Math.min(sheet.getLastColumn(), 26)) + (found.targetRow + (kind === 'food' ? 0 : 1)));
  } catch (e) {}
  return sheetLink_(sheet, '');
}

// ---------- 修改已登記的項目：先把舊的那一筆從格子裡扣掉（名稱拿掉、數字相減），再由遊戲重新登記 ----------
function letterToColumn_(s) { let n = 0; String(s).toUpperCase().replace(/[^A-Z]/g, '').split('').forEach(ch => { n = n * 26 + ch.charCodeAt(0) - 64; }); return n; }
function removeEntries_(kind, items) {
  const lock = LockService.getScriptLock(); lock.waitLock(30000);
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet(), results = [];
    const sep = kind === 'food' ? '+' : '、', rows = kind === 'food' ? 3 : 2;
    items.forEach(it => {
      try {
        const sheet = kind === 'food' ? foodSheet_(it.date) : ss.getSheetByName(expenseSheetName_(it.date));
        if (!sheet) throw new Error('找不到分頁「' + (kind === 'food' ? foodSheetName_(it.date) : expenseSheetName_(it.date)) + '」');
        const found = findTargetRow(sheet, it.date);
        if (found.targetRow === -1) throw new Error('找不到日期 ' + found.formattedTarget);
        const row = found.targetRow;
        const m = String(it.where || '').split('!').pop().match(/^([A-Z]+)\d+/); // 'I10:I12' 或 '26H2!G100' → 欄位字母
        let cols = m ? [letterToColumn_(m[1])] : [];
        const more = kind === 'food' ? Array.from({ length: 18 }, (_, i) => i + 5) : expenseColumns_(sheet, it.cat);
        more.forEach(c => { if (cols.indexOf(c) < 0) cols.push(c); });
        const name = String(it.name || '').trim(); let done = false;
        for (const c of cols) {
          const v = sheet.getRange(row, c, rows, 1).getValues().map(r => r[0]);
          const names = String(v[0] || '').split(sep).map(x => x.trim()).filter(Boolean);
          const idx = names.indexOf(name); if (idx < 0) continue;
          names.splice(idx, 1);
          let out;
          if (kind === 'food') {
            const cal = Math.max(0, (Number(v[1]) || 0) - (Number(it.kcal) || 0)), pro = Math.max(0, Math.round(((Number(v[2]) || 0) - (Number(it.protein) || 0)) * 100) / 100);
            out = names.length ? [[names.join(sep)], [cal], [pro]] : [[''], [''], ['']];
          } else {
            const amt = Math.max(0, (Number(v[1]) || 0) - (Number(it.amount) || 0));
            out = names.length ? [[names.join(sep)], [amt]] : [[''], ['']];
          }
          sheet.getRange(row, c, rows, 1).setValues(out); done = true; break;
        }
        results.push({ key: it.key, ok: true, found: done }); // 找不到舊資料（例如已手動改過）也當作完成
      } catch (e) { results.push({ key: it.key, ok: false, error: String(e.message || e) }); }
    });
    SpreadsheetApp.flush();
    return results;
  } finally { lock.releaseLock(); }
}

// ---------- 1. 飲食 → 「健康26／健康27…」 ----------
// 2026 年：用健康26 原本的 saveFoodRecord。2027 年起：saveFood_ 直接寫到那一年的分頁，欄位位置和健康26 一樣。
// 每個餐別依序找空格，都滿了就用「+」接在最後一格、熱量和蛋白質相加
const FOOD_COLS = { breakfast: [5], brunch: [6], lunch: [9], afternoon: [10, 11], snack_afternoon: [12], dinner: [15, 16], snack_evening: [18, 22] };
function foodSlot_(it) {
  if (FOOD_COLS[it.slot]) return it.slot;
  const t = String(it.time || '12:00').split(':').map(Number), h = (t[0] || 0) + (t[1] || 0) / 60;
  if (it.snack) return h < 17.5 ? 'snack_afternoon' : 'snack_evening';
  return h >= 5 && h < 9.5 ? 'breakfast' : h >= 9.5 && h < 11.5 ? 'brunch' : h >= 11.5 && h < 13.5 ? 'lunch' : h >= 13.5 && h < 17.5 ? 'afternoon' : 'dinner';
}
function saveFood_(it) {
  const name = foodSheetName_(it.date), sheet = foodSheet_(it.date);
  if (!sheet) throw new Error('找不到分頁「' + name + '」');
  const found = findTargetRow(sheet, it.date);
  if (!(found.targetRow > 0)) throw new Error('「' + name + '」A 欄找不到日期 ' + found.formattedTarget + '，請先把日期拉好');
  const row = found.targetRow, cols = FOOD_COLS[foodSlot_(it)];
  const read = c => sheet.getRange(row, c, 3, 1).getValues().map(r => r[0]);
  let col = cols[cols.length - 1], old = null;
  for (const c of cols) { const v = read(c); if (v.every(x => String(x).trim() === '')) { col = c; old = ['', 0, 0]; break; } }
  if (!old) old = read(col);
  const label = String(it.name || '').trim(), oldName = String(old[0] || '').trim();
  sheet.getRange(row, col, 3, 1).setValues([
    [oldName ? oldName + '+' + label : label],
    [(Number(old[1]) || 0) + (Number(it.kcal) || 0)],
    [Math.round(((Number(old[2]) || 0) + (Number(it.protein) || 0)) * 100) / 100],
  ]);
  const L = columnToLetter(col);
  return { savedRange: name + '!' + L + row + ':' + L + (row + 2) };
}

function syncFood_(items) {
  const lock = LockService.getScriptLock(); lock.waitLock(30000);
  try {
    const done = syncedIds_(), newIds = [], results = [];
    items.forEach(it => {
      if (!it || !it.id) return;
      if (done.indexOf(it.id) >= 0) { results.push({ id: it.id, ok: true, dup: true, link: locate_('food', it.date) }); return; }
      try {
        const r = Number(String(it.date).slice(0, 4)) >= 2027 ? saveFood_(it) : saveFoodRecord({
          dateStr: it.date, timeStr: it.time || '12:00', slotMode: it.slot || 'auto',
          isSnack: !!it.snack, foodName: it.name, calories: it.kcal, protein: it.protein,
        });
        newIds.push(it.id);
        let link = '';
        try {
          const sr = String(r && r.savedRange || '');
          if (sr.indexOf('!') > 0) { const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(sr.split('!')[0].replace(/'/g, '')); if (sh) link = sheetLink_(sh, sr.split('!')[1]); }
          else if (sr) link = sheetLink_(foodSheet_(it.date), sr);
        } catch (e) {}
        results.push({ id: it.id, ok: true, where: r.savedRange, link: link || locate_('food', it.date) });
      } catch (e) { results.push({ id: it.id, ok: false, error: String(e.message || e) }); }
    });
    if (newIds.length) rememberIds_(newIds);
    return results;
  } finally { lock.releaseLock(); }
}

// ---------- 2. 記帳 → 「記帳27」（2027 年起一年一頁）或「26H2」（2026 年以前半年一頁）：每天兩列（上：項目名稱、下：金額），依第 1 列標題找欄位 ----------
const EXPENSE_DEFAULT_COL = { '早交通': 3, '早餐': 4, '午餐': 5, '晚交通': 6, '晚餐': 7, '運動': 8, '買菜': 9, '電話費': 10, '交際娛樂': 11, '媽媽費': 12, '其他': 13 };

function expenseSheetName_(dateStr) {
  const p = dateStr.split('-').map(Number);
  if (p[0] >= 2027) return '記帳' + String(p[0] % 100); // 2027-01-01 → 記帳27
  return String(p[0] % 100) + 'H' + (p[1] <= 6 ? 1 : 2); // 2026-11-18 → 26H2
}

function expenseColumns_(sheet, cat) {
  const headers = sheet.getRange(1, 1, 1, Math.min(40, sheet.getLastColumn())).getDisplayValues()[0];
  const cols = [];
  headers.forEach((h, i) => { if (String(h).replace(/\s/g, '').indexOf(cat) >= 0) cols.push(i + 1); });
  if (!cols.length && EXPENSE_DEFAULT_COL[cat]) cols.push(EXPENSE_DEFAULT_COL[cat]);
  if (cat === '其他' && cols.length === 1) for (let c = cols[0] + 1; c <= cols[0] + 5; c++) cols.push(c); // M～R
  return cols;
}

function syncExpense_(items) {
  const lock = LockService.getScriptLock(); lock.waitLock(30000);
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const done = syncedIds_(), newIds = [], results = [];
    items.forEach(it => {
      if (!it || !it.id) return;
      if (done.indexOf(it.id) >= 0) { results.push({ id: it.id, ok: true, dup: true, link: locate_('expense', it.date) }); return; }
      try {
        const name = expenseSheetName_(it.date);
        const sheet = ss.getSheetByName(name);
        if (!sheet) throw new Error('找不到分頁「' + name + '」');
        const found = findTargetRow(sheet, it.date);
        if (found.targetRow === -1) throw new Error('「' + name + '」A 欄找不到日期 ' + found.formattedTarget + '，請先把日期拉好');
        const row = found.targetRow;
        const cols = expenseColumns_(sheet, it.cat);
        if (!cols.length) throw new Error('「' + name + '」第 1 列找不到「' + it.cat + '」欄');
        const vals = sheet.getRange(row, 1, 2, Math.max.apply(null, cols)).getValues();
        let col = cols[cols.length - 1], append = true;
        for (const c of cols) {
          if (String(vals[0][c - 1] || '').trim() === '' && (vals[1][c - 1] === '' || vals[1][c - 1] === null)) { col = c; append = false; break; }
        }
        const amt = Number(it.amount) || 0, label = String(it.name || it.cat).trim();
        if (!append) sheet.getRange(row, col, 2, 1).setValues([[label], [amt]]);
        else {
          const oldName = String(vals[0][col - 1] || '').trim();
          sheet.getRange(row, col, 2, 1).setValues([[oldName ? oldName + '、' + label : label], [(Number(vals[1][col - 1]) || 0) + amt]]);
        }
        newIds.push(it.id);
        results.push({ id: it.id, ok: true, where: name + '!' + columnToLetter(col) + row, link: sheetLink_(sheet, columnToLetter(col) + row + ':' + columnToLetter(col) + (row + 1)) });
      } catch (e) { results.push({ id: it.id, ok: false, error: String(e.message || e) }); }
    });
    SpreadsheetApp.flush();
    if (newIds.length) rememberIds_(newIds);
    return results;
  } finally { lock.releaseLock(); }
}

// ---------- 遊戲的運動／體重備份（「遊戲紀錄」分頁） ----------
const GAME_SHEET = '遊戲紀錄';
const GAME_HEADERS = ['date', 'updatedAt', 'points', 'weight', 'fat', 'waist', 'exType', 'exMin', 'steps', 'water', 'noSugar', 'note', 'json'];
function gameSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(GAME_SHEET);
  if (!sh) { sh = ss.insertSheet(GAME_SHEET); sh.appendRow(GAME_HEADERS); sh.setFrozenRows(1); }
  return sh;
}
function gameSave_(records) {
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const sh = gameSheet_(), last = sh.getLastRow();
    const dates = last > 1 ? sh.getRange(2, 1, last - 1, 1).getDisplayValues().map(r => r[0]) : [];
    let n = 0;
    records.forEach(item => {
      if (!item || !/^\d{4}-\d{2}-\d{2}$/.test(item.date)) return;
      const r = item.record || {};
      const row = [item.date, item.updatedAt || new Date().toISOString(), item.points ?? '', r.weight ?? '', r.fat ?? '', r.waist ?? '',
        r.exType ?? '', r.exMin ?? '', r.steps ?? '', r.water ?? '', r.noSugar ? 'Y' : '', r.note ?? '', JSON.stringify(r)];
      const idx = dates.indexOf(item.date);
      if (idx >= 0) sh.getRange(idx + 2, 1, 1, row.length).setValues([row]); else { sh.appendRow(row); dates.push(item.date); }
      n++;
    });
    sh.getRange(2, 1, Math.max(1, sh.getLastRow() - 1), 1).setNumberFormat('@');
    return n;
  } finally { lock.releaseLock(); }
}
function gameList_() {
  const sh = gameSheet_(), last = sh.getLastRow();
  if (last < 2) return [];
  return sh.getRange(2, 1, last - 1, GAME_HEADERS.length).getDisplayValues().map(v => {
    let record = {}; try { record = JSON.parse(v[GAME_HEADERS.length - 1] || '{}'); } catch (e) {}
    return { date: v[0], updatedAt: v[1], points: v[2], record };
  }).filter(x => /^\d{4}-\d{2}-\d{2}$/.test(x.date));
}

// ---------- 重訓計畫（「重訓紀錄」分頁，一組一列） ----------
// key：A–D 課表，X＝自選組合
// sessions: [{ date, key, title, min, removed, sets: [{ exercise, set, w, r, sec, done }] }]（計時動作只填 sec 秒數）
// 同一天同一課表會先刪掉舊的列再寫入（和遊戲裡「重存覆蓋」一樣）；removed=true 只刪不寫
const WK_SHEET = '重訓紀錄';
const WK_HEADERS = ['日期', '課表', '課表名稱', '動作', '第幾組', '重量kg', '次數', '完成', '訓練分鐘', '更新時間', '秒數'];
function wkSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(WK_SHEET);
  if (!sh) { sh = ss.insertSheet(WK_SHEET); sh.appendRow(WK_HEADERS); sh.setFrozenRows(1); }
  // 舊分頁少了新欄位（例如「秒數」）就補上標題
  sh.getRange(1, 1, 1, WK_HEADERS.length).setValues([WK_HEADERS]).setFontWeight('bold');
  return sh;
}
function saveWorkouts_(sessions) {
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const sh = wkSheet_(), done = [];
    sessions.forEach(x => {
      if (!x || !/^\d{4}-\d{2}-\d{2}$/.test(x.date) || !/^[A-DX]$/.test(x.key)) return;
      const last = sh.getLastRow();
      if (last > 1) {
        const v = sh.getRange(2, 1, last - 1, 2).getDisplayValues();
        for (let i = v.length - 1; i >= 0; i--) if (v[i][0] === x.date && v[i][1] === x.key) sh.deleteRow(i + 2);
      }
      if (!x.removed) {
        const now = new Date().toISOString();
        const rows = (x.sets || []).map(st => [x.date, x.key, String(x.title || ''), String(st.exercise || ''), st.set || '', st.w === '' || st.w == null ? '' : Number(st.w) || st.w, st.r === '' || st.r == null ? '' : Number(st.r) || st.r, st.done ? '✓' : '', x.min || '', now, st.sec === '' || st.sec == null ? '' : Number(st.sec) || st.sec]);
        if (rows.length) {
          // 插在日期＋課表的正確位置（舊到新），不用整張排序
          const last2 = sh.getLastRow(), me = x.date + x.key;
          let at = last2 + 1;
          if (last2 > 1) { const v = sh.getRange(2, 1, last2 - 1, 2).getDisplayValues(); const i = v.findIndex(r => r[0] + r[1] > me); if (i >= 0) { at = i + 2; sh.insertRowsBefore(at, rows.length); } }
          sh.getRange(at, 1, rows.length, 1).setNumberFormat('@');
          sh.getRange(at, 1, rows.length, WK_HEADERS.length).setValues(rows);
        }
      }
      done.push(x.date + '|' + x.key);
    });
    return { done: done, link: sheetLink_(sh, 'A1'), v: SYNC_VER };
  } finally { lock.releaseLock(); }
}

// ---------- 問教練（沿用健康26 的 callGeminiFast） ----------
function gameAsk_(body) {
  const coach = body.coachName || '教練';
  const system = '你是「' + coach + '」，紀律健身房的減脂教練兼營養師。元氣、熱血、有點嚴格但關心學員。一律繁體中文，自然段落、不畫表格，150 字內，給具體建議。涉及疾病或極端節食時提醒諮詢醫師。';
  const contents = [];
  (body.history || []).slice(-8).forEach(h => { if (h && h.text) contents.push({ role: h.role === 'coach' ? 'model' : 'user', parts: [{ text: String(h.text).slice(0, 2000) }] }); });
  contents.push({ role: 'user', parts: [{ text: (body.context ? '【學員資料】\n' + String(body.context).slice(0, 8000) + '\n\n' : '') + '【學員的問題】\n' + String(body.question || '').slice(0, 1000) }] });
  return String(callGeminiFast({ system_instruction: { parts: [{ text: system }] }, contents: contents }, false) || '').trim();
}

function syncJson_(obj) { return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON); }

/** 在編輯器選這個函式按「執行」，會在今天的記帳分頁（26H2／記帳27）早餐欄試寫一筆 1 元（測試完記得手動刪掉）。 */
function testExpense() {
  const tz = Session.getScriptTimeZone();
  Logger.log(JSON.stringify(syncExpense_([{ id: 'test-' + Date.now(), date: Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd'), cat: '早餐', name: '測試', amount: 1 }])));
}
