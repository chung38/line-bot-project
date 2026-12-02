const { api, toast, escapeHtml } = window.AdminCommon;

let coItems = [], editingCo = null, parsedRows = [];

/* ─────────────────────────── 列表 ─────────────────────────── */

async function loadCompanies() {
  const d = await api('/admin/companies?fresh=1');
  coItems = d.items || [];
  renderCompanies();
}

function renderCompanies() {
  const kw = document.getElementById('coKeyword').value.trim().toLowerCase();
  const mode = document.getElementById('coFilter').value;

  const list = coItems.filter(x => {
    const hay = [x.code, x.short, x.fullName, x.owner].join(' ').toLowerCase();
    if (kw && !hay.includes(kw)) return false;
    if (mode === '__NOFULL__' && x.fullName) return false;
    if (mode === '__NOSHORT__' && x.short) return false;
    return true;
  });

  const missing = coItems.filter(x => !x.fullName).length;
  document.getElementById('coCount').textContent =
    `共 ${list.length} 筆` + (missing ? `（${missing} 筆缺全名）` : '');

  // data-label 是給窄螢幕用的：CSS 會把表格拆成一筆一張卡，
  // 欄位名從 thead 改由 td::before 顯示（六欄在手機上排不下）。
  document.getElementById('companyList').innerHTML = list.length ? `
    <table class="table rtable">
      <thead><tr>
        <th style="width:84px">代碼</th><th style="width:120px">簡稱</th><th>公司全名</th>
        <th style="width:92px">負責人</th><th style="width:124px">電話</th><th style="width:130px"></th>
      </tr></thead>
      <tbody>${list.map(x => `
        <tr>
          <td data-label="代碼">${escapeHtml(x.code || '—')}</td>
          <td data-label="簡稱">${x.short ? escapeHtml(x.short) : '<span class="muted">—</span>'}</td>
          <td data-label="公司全名">${x.fullName
                ? escapeHtml(x.fullName)
                : '<span style="color:#ef4444">⚠ 未填，通知書會印不出來</span>'}</td>
          <td data-label="負責人">${escapeHtml(x.owner || '—')}</td>
          <td data-label="電話">${escapeHtml(x.tel || '—')}</td>
          <td data-label=""><div class="btn-row">
            <button class="btn btn-secondary btn-sm" onclick="editCo('${escapeHtml(x.id)}')">✏️ 編輯</button>
            <button class="btn btn-danger btn-sm" onclick="deleteCo('${escapeHtml(x.id)}','${escapeHtml(x.short || x.fullName || x.id)}')">🗑 刪除</button>
          </div></td>
        </tr>`).join('')}</tbody>
    </table>`
    : '<div class="empty-state"><div class="empty-icon">🏢</div><div class="empty-title">沒有符合的客戶</div><div class="empty-desc">可以用上面的批次匯入，直接從 Excel 貼上整份名單</div></div>';
}

/* ─────────────────────────── 單筆編輯 ─────────────────────────── */

const FORM = { coCode:'code', coShort:'short', coFull:'fullName',
               coAddress:'address', coOwner:'owner', coTel:'tel', coFax:'fax' };

function clearCoForm() {
  editingCo = null;
  Object.keys(FORM).forEach(id => { document.getElementById(id).value = ''; });
  document.getElementById('coCode').disabled = false;
}

function editCo(id) {
  const item = coItems.find(x => x.id === id);
  if (!item) return;
  editingCo = id;
  Object.entries(FORM).forEach(([el, key]) => { document.getElementById(el).value = item[key] || ''; });
  // 代碼就是文件 ID，改了會變成另一筆，所以編輯時鎖住
  document.getElementById('coCode').disabled = true;
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

async function handleCoSubmit(e) {
  e.preventDefault();
  const body = {};
  Object.entries(FORM).forEach(([el, key]) => { body[key] = document.getElementById(el).value.trim(); });
  if (!body.short && !body.fullName) return toast('簡稱和全名至少要填一個', true);

  try {
    if (editingCo) {
      await api(`/admin/companies/${encodeURIComponent(editingCo)}`, { method: 'PUT', body: JSON.stringify(body) });
      toast(`✅ 「${body.short || body.fullName}」已更新`);
    } else {
      await api('/admin/companies', { method: 'POST', body: JSON.stringify(body) });
      toast(`✅ 「${body.short || body.fullName}」已新增`);
    }
    clearCoForm();
    loadCompanies();
  } catch (err) {
    toast(`儲存失敗：${err.message}`, true);
  }
}

async function deleteCo(id, label) {
  if (!confirm(`確定要刪除「${label}」？\n刪掉之後，群組訊息提到這家公司就查不到全名了。`)) return;
  try {
    await api(`/admin/companies/${encodeURIComponent(id)}`, { method: 'DELETE' });
    toast('✅ 已刪除');
    if (editingCo === id) clearCoForm();
    loadCompanies();
  } catch (err) {
    toast(`刪除失敗：${err.message}`, true);
  }
}

/* ─────────────────────────── 批次匯入 ─────────────────────────── */

// 標題列可能的寫法 → 內部欄位名
const HEADERS = {
  code:     ['編號', '代碼', 'code'],
  short:    ['簡稱', '雇主簡稱', 'short'],
  fullName: ['雇主', '全名', '公司全名', '公司名稱', 'fullname', 'name'],
  address:  ['工作地址', '地址', 'address'],
  owner:    ['負責人', 'owner'],
  tel:      ['聯絡電話', '電話', 'tel', 'phone'],
  fax:      ['傳真電話', '傳真', 'fax']
};
const norm = s => String(s || '').normalize('NFKC').replace(/ /g, ' ').trim();

function splitCells(line) {
  // Excel 複製出來是 tab 分隔；逗號分隔的 CSV 也順便支援
  return (line.includes('\t') ? line.split('\t') : line.split(',')).map(norm);
}

/**
 * 標題列各欄對到哪個內部欄位；對不到的欄位回 null（例如「序」）。
 *
 * 用包含比對而不是完全相等，因為實際的表頭會長成「編號 /雇主簡稱」這樣，
 * 一格塞兩個意思。這種情況同時命中好幾個欄位，取「對到的字最長」的那個
 * （雇主簡稱 比 編號、雇主 都長 → 判成簡稱），後面的拆解邏輯會再把
 * 「CF 聚隆」拆成代碼和簡稱，所以這三者選到哪一個結果都一樣。
 */
function mapHeader(cells) {
  const map = cells.map(c => {
    const v = norm(c).toLowerCase();
    if (!v) return null;
    let best = null, bestLen = 0;
    for (const [key, names] of Object.entries(HEADERS)) {
      for (const n of names) {
        const nl = n.toLowerCase();
        if (v.includes(nl) && nl.length > bestLen) { best = key; bestLen = nl.length; }
      }
    }
    return best;
  });
  // 同一個欄位被對到兩次以上就是誤判，只留第一個
  const used = new Set();
  const dedup = map.map(k => (k && !used.has(k) ? (used.add(k), k) : null));
  // 至少要兩欄對得到才算標題列。只對到一欄多半是資料列剛好長得像，
  // 誤判的話那一列會被當表頭吃掉，整筆資料就不見了。
  return used.size >= 2 ? dedup : null;
}

function parseImport(text) {
  const lines = text.split(/\r?\n/).map(l => l.trimEnd()).filter(l => l.trim());
  if (!lines.length) return [];

  // 先試 JSON（有人可能直接貼 companies.json）
  const t = text.trim();
  if (t.startsWith('[') || t.startsWith('{')) {
    try {
      const j = JSON.parse(t);
      const arr = Array.isArray(j) ? j : Object.values(j);
      return arr.map(o => {
        const r = {};
        for (const [key, names] of Object.entries(HEADERS)) {
          for (const n of [key, ...names]) {
            if (o[n] !== undefined && norm(o[n])) { r[key] = norm(o[n]); break; }
          }
        }
        return r;
      }).filter(r => r.short || r.fullName);
    } catch { /* 不是合法 JSON 就當表格處理 */ }
  }

  let map = mapHeader(splitCells(lines[0]));
  const hasHeader = Boolean(map);
  const body = hasHeader ? lines.slice(1) : lines;

  if (!map) {
    // 沒有標題列就照最常見的順序猜。第一欄是不是「序」要看一眼再決定，
    // 寫死成有序號的話，少了那一欄會整排錯位。
    const first = splitCells(body[0] || '');
    const hasSeq = /^\d{1,4}$/.test(first[0] || '');
    map = ['code', 'fullName', 'address', 'owner', 'tel', 'fax'];
    if (hasSeq) map.unshift(null);
  }

  // 有標題列就相信它，只在代碼／簡稱欄試拆「CF 聚隆」；
  // 沒標題列才連全名欄一起試，因為那時候本來就是在猜。
  const splitFields = hasHeader ? ['code', 'short'] : ['code', 'short', 'fullName'];

  const out = [];
  for (const line of body) {
    const cells = splitCells(line);
    const row = {};
    cells.forEach((v, i) => { const k = map[i]; if (k && v) row[k] = v; });

    // 「CF 聚隆」這種代碼和簡稱擠同一格的拆開
    for (const field of splitFields) {
      const m = /^([A-Za-z0-9][\w-]{0,9})\s+(\S.*)$/.exec(row[field] || '');
      if (!m) continue;
      if (!row.code) row.code = m[1];
      row[field === 'code' ? 'short' : field] = m[2];
      if (field === 'code') row.code = m[1];
    }

    /*
      只有一欄名稱、而且沒有標題列時，才判斷那是簡稱還是全名。
      標題寫了「雇主」就是全名，不可以再自作聰明搬去簡稱 ——
      之前就是這條規則把「銘利鋁門窗工程行」「聯興電機機械廠」
      「宗利食品廠」當成簡稱，害這三家的全名變空白。
    */
    if (!hasHeader && row.fullName && !row.short
        && !LEGAL_SUFFIX.test(row.fullName) && row.fullName.length <= 5) {
      row.short = row.fullName; delete row.fullName;
    }
    if (row.short || row.fullName) out.push(row);
  }
  return out;
}

// 看起來像正式公司名的結尾。寧可判成全名也不要判成簡稱 ——
// 判錯成簡稱的話，通知書第一行就是空的。
const LEGAL_SUFFIX = /(公司|企業社|企業|實業|工程行|商行|工作室|社|廠|行|號|店)$/;

function renderPreview() {
  parsedRows = parseImport(document.getElementById('importText').value);
  const ok = parsedRows.length > 0;
  document.getElementById('importMergeBtn').disabled = !ok;
  document.getElementById('importReplaceBtn').disabled = !ok;

  if (!ok) {
    document.getElementById('importPreview').innerHTML =
      '<div class="empty-state"><div class="empty-icon">🤔</div><div class="empty-title">看不出有效資料</div><div class="empty-desc">每一列至少要有簡稱或全名</div></div>';
    return;
  }

  const existing = new Set(coItems.map(x => x.id));
  const sanitize = c => String(c || '').trim().replace(/[^\w-]/g, '_').slice(0, 60);
  let added = 0;
  const rows = parsedRows.map(r => {
    const id = sanitize(r.code) || sanitize(r.short);
    const isNew = !existing.has(id);
    if (isNew) added++;
    return `<tr>
      <td data-label="">${isNew ? '<span class="badge badge-green">新增</span>' : '<span class="badge badge-blue">更新</span>'}</td>
      <td data-label="代碼">${escapeHtml(r.code || '—')}</td>
      <td data-label="簡稱">${escapeHtml(r.short || '—')}</td>
      <td data-label="公司全名">${r.fullName ? escapeHtml(r.fullName) : '<span style="color:#ef4444">⚠ 缺全名</span>'}</td>
      <td data-label="負責人">${escapeHtml(r.owner || '—')}</td>
      <td data-label="電話">${escapeHtml(r.tel || '—')}</td>
    </tr>`;
  }).join('');

  const noFull = parsedRows.filter(r => !r.fullName).length;
  const noShort = parsedRows.filter(r => !r.short).length;
  document.getElementById('importPreview').innerHTML = `
    <p class="form-hint mb-16">
      解析出 <b>${parsedRows.length}</b> 筆：新增 ${added}、更新 ${parsedRows.length - added}
      ${noFull ? `<br><span style="color:#ef4444">⚠ ${noFull} 筆沒有公司全名，這些在通知書第一行會是空白</span>` : ''}
      ${noShort ? `<br><span style="color:#f59e0b">⚠ ${noShort} 筆沒有簡稱。機器人是拿群組訊息裡的寫法去比對，沒有簡稱時只能靠全名去猜，像「揚恩中山廠」這種分廠就會對不到。</span>` : ''}
    </p>
    <table class="table rtable"><thead><tr>
      <th style="width:68px"></th><th style="width:84px">代碼</th><th style="width:120px">簡稱</th>
      <th>公司全名</th><th style="width:92px">負責人</th><th style="width:124px">電話</th>
    </tr></thead><tbody>${rows}</tbody></table>`;
}

async function runImport(mode) {
  if (!parsedRows.length) return toast('請先按預覽', true);
  if (mode === 'replace') {
    const gone = coItems.length - parsedRows.length;
    if (!confirm(`整批取代會把「沒出現在這份清單裡」的客戶刪掉。\n\n目前 ${coItems.length} 筆，清單 ${parsedRows.length} 筆${gone > 0 ? `，可能刪掉約 ${gone} 筆` : ''}。\n\n確定要繼續？`)) return;
  }
  try {
    const d = await api('/admin/companies/import', {
      method: 'POST', body: JSON.stringify({ items: parsedRows, mode })
    });
    toast(`✅ 新增 ${d.added}、更新 ${d.updated}${d.skipped ? `、略過 ${d.skipped}` : ''}`);
    document.getElementById('importText').value = '';
    document.getElementById('importPreview').innerHTML = '';
    parsedRows = [];
    document.getElementById('importMergeBtn').disabled = true;
    document.getElementById('importReplaceBtn').disabled = true;
    loadCompanies();
  } catch (err) {
    toast(`匯入失敗：${err.message}`, true);
  }
}

/* ─────────────────────────── 綁定 ─────────────────────────── */

document.addEventListener('DOMContentLoaded', () => {
  loadCompanies();
  document.getElementById('companyForm').addEventListener('submit', handleCoSubmit);
  document.getElementById('resetCoBtn').addEventListener('click', clearCoForm);
  document.getElementById('deleteCoBtn').addEventListener('click', () => {
    if (!editingCo) return toast('請先從列表選一筆', true);
    const it = coItems.find(x => x.id === editingCo);
    deleteCo(editingCo, it?.short || it?.fullName || editingCo);
  });
  document.getElementById('coKeyword').addEventListener('input', renderCompanies);
  document.getElementById('coFilter').addEventListener('change', renderCompanies);

  const body = document.getElementById('importBody');
  document.getElementById('toggleImportBtn').addEventListener('click', e => {
    body.hidden = !body.hidden;
    e.target.textContent = body.hidden ? '展開' : '收合';
  });
  document.getElementById('previewBtn').addEventListener('click', renderPreview);
  document.getElementById('importMergeBtn').addEventListener('click', () => runImport('merge'));
  document.getElementById('importReplaceBtn').addEventListener('click', () => runImport('replace'));
});
