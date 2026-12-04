const { api, toast, escapeHtml } = window.AdminCommon;

let groupItems = [];
let blockedGroupItems = [];
let industries = [];
let editingGid = null;
let selectedGids = new Set();

function selectedLangs() {
  return [...document.querySelectorAll('input[name="langs"]:checked')].map(el => el.value);
}

function resetForm() {
  editingGid = null;
  document.getElementById("gid").value = "";
  document.getElementById("gid").disabled = false;
  document.getElementById("inviter").value = "";
  document.getElementById("industry").value = "";
  document.querySelectorAll('input[name="langs"]').forEach(el => el.checked = false);
}

function renderLanguageCheckboxes(supportedLangs) {
  const html = Object.entries(supportedLangs)
    .filter(([code]) => code !== "zh-TW")
    .map(([code, label]) => `
      <label class="checkbox-item">
        <input type="checkbox" name="langs" value="${code}" />
        <span>${escapeHtml(label)} (${code})</span>
      </label>
    `).join("");
  document.getElementById("langCheckboxes").innerHTML = html;
}

function renderIndustryOptions() {
  document.getElementById("industry").innerHTML =
    `<option value="">不指定</option>` +
    industries.map(name => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join("");
}
function renderIndustryFilterOptions() {
  const filter = document.getElementById("industryFilter");
  if (!filter) return;

  filter.innerHTML = `
    <option value="">全部行業別</option>
    <option value="__NONE__">未設定行業別</option>
    ${industries.map(name =>
      `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`
    ).join("")}
  `;
}
async function loadConstants() {
  const data = await api("/admin/constants");
  industries = data.industries || [];
renderLanguageCheckboxes(data.SUPPORTED_LANGS || {});
renderIndustryOptions();
renderIndustryFilterOptions();
}

async function loadGroups() {
  const data = await api("/admin/groups");
  groupItems = data.groups || [];

  const validGids = new Set(groupItems.map(x => x.gid));
  selectedGids = new Set([...selectedGids].filter(gid => validGids.has(gid)));

  renderGroups();
}

async function loadBlockedGroups() {
  try {
    const data = await api("/admin/groups-blocked");
    blockedGroupItems = data.items || [];
  } catch (e) {
    blockedGroupItems = [];
  }
  renderBlockedGroups();
}

function getFilteredGroups() {
  const keyword = document.getElementById("keywordInput").value.trim().toLowerCase();
  const langFilter = document.getElementById("langFilter").value;
  const industryFilter = document.getElementById("industryFilter").value;
  const subscriptionFilter = document.getElementById("subscriptionFilter").value;
  const usageFilter = document.getElementById("usageFilter").value;

  return groupItems.filter(item => {
    const searchable = [
      item.gid,
      item.groupName,
      item.inviter,
      item.inviterName,
      item.industry,
      item.memberCount != null ? String(item.memberCount) : "",
      ...(item.langs || []),
      item.subscription?.status,
      item.subscription?.plan,
    ].join(" ").toLowerCase();

    const matchKeyword = !keyword || searchable.includes(keyword);

    const langs = item.langs || [];
    const matchLang =
      !langFilter ||
      (langFilter === "__NONE__" ? langs.length === 0 : langs.includes(langFilter));

    const matchIndustry =
      !industryFilter ||
      (industryFilter === "__NONE__"
        ? !item.industry
        : item.industry === industryFilter);

    const status = item.subscription?.status || "";
    const matchSubscription =
      !subscriptionFilter ||
      (subscriptionFilter === "__NO_SUB__"
        ? !item.subscription
        : status === subscriptionFilter);

    const quotaState = item.usage?.quotaState || "";
    const matchUsage = !usageFilter || quotaState === usageFilter;

    const setupFilter = document.getElementById("setupFilter")?.value || "";
    const matchSetup =
      !setupFilter ||
      (setupFilter === "__PENDING__"
        ? item.setupState !== "READY"
        : item.setupState === setupFilter);

    return (
      matchKeyword &&
      matchLang &&
      matchIndustry &&
      matchSubscription &&
      matchUsage &&
      matchSetup
    );
  });
}
function updateSelectedSummary(filtered) {
  document.getElementById("selectedSummary").textContent =
    `已選取 ${selectedGids.size} 筆，目前列表 ${filtered.length} 筆`;
}

function toggleGroupSelection(gid, checked) {
  if (checked) selectedGids.add(gid);
  else selectedGids.delete(gid);
  updateSelectedSummary(getFilteredGroups());
}

/*
  setupState 由後端提供，用來看出群組卡在設定的哪一步：
    BLOCKED     在封鎖清單裡 —— 機器人雖然在群組內，但一句話都不會翻，
                群組成員只會收到「此群組先前已停用翻譯服務」
    JOINED      機器人已加入，但還沒有人操作過設定
    NO_LANGUAGE 有人開始設定卻沒選語言 —— 這種最危險，
                群組看起來已設定好，實際上完全不會翻譯
    READY       正常運作中
*/
const SETUP_STATE_LABEL = {
  BLOCKED:     { text: "已封鎖",   cls: "setup-blocked" },
  JOINED:      { text: "未設定",   cls: "setup-joined" },
  NO_LANGUAGE: { text: "缺語言",   cls: "setup-nolang" },
  READY:       { text: "運作中",   cls: "setup-ready" }
};

function setupBadge(item) {
  const s = SETUP_STATE_LABEL[item.setupState];
  if (!s) return "";
  return `<span class="setup-badge ${s.cls}">${s.text}</span>`;
}

function formatJoinedAt(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (isNaN(d)) return null;
  const days = Math.floor((Date.now() - d.getTime()) / 86400000);
  const date = d.toLocaleDateString("zh-TW");
  return days > 0 ? `${date}（${days} 天前）` : date;
}

function renderGroups() {
  const filtered = getFilteredGroups();

  const html = filtered.length
    ? filtered.map(item => `
      <div class="group-card" data-setup="${escapeHtml(item.setupState || "")}">
        <div class="group-card-head">
          <div>
            <label class="checkbox-item" style="display:inline-flex; margin-bottom:10px;">
              <input
                type="checkbox"
                ${selectedGids.has(item.gid) ? "checked" : ""}
                onchange="toggleGroupSelection('${escapeHtml(item.gid)}', this.checked)"
              />
              <span>選取此群組</span>
            </label>

            <div class="group-title">${escapeHtml(item.groupName || item.gid)} ${setupBadge(item)}</div>
            <div class="group-id">群組ID：${escapeHtml(item.gid)}</div>
          </div>
          <div class="group-actions">
            ${item.blocked ? `
            <button class="btn-unblock" onclick="restoreGroup('${escapeHtml(item.gid)}')">解除封鎖</button>` : ""}
            <button onclick="editGroup('${escapeHtml(item.gid)}')">編輯</button>
          </div>
        </div>

        ${item.blocked ? `
        <div class="group-alert">
          此群組在封鎖清單中，成員發言不會被翻譯，只會收到「此群組先前已停用翻譯服務」。
          解除封鎖後需重新設定語言。
        </div>` : ""}

        ${item.setupState !== "READY" && formatJoinedAt(item.joinedAt) ? `
        <div class="group-row">
          <span class="label">加入時間</span>
          <div>${escapeHtml(formatJoinedAt(item.joinedAt))}</div>
        </div>` : ""}

        <div class="group-row">
          <span class="label">群組人數</span>
          <div>${item.memberCount != null ? escapeHtml(String(item.memberCount)) : `<span class="muted">未知</span>`}</div>
        </div>

        <!--
          授權者空白有兩種完全不同的原因，不能都顯示「未設定」：

          一、還沒綁定。LINE 的 join 事件不會告訴機器人是誰邀請它的
              （官方 SDK 的 Group 型別註明 userId「只有訊息事件才有」），
              所以授權者只能等群組內有人執行 !綁定、!設定 或按設定選單時才記得到。
              （!綁定 只回一行文字不計額度，!設定 會送選單、按群組人數計費）
              顯示「未設定」會讓人以為是系統壞了，其實是還沒有人做設定。

          二、綁定了但查不到名字。多半是那個人已經退出群組，
              getGroupMemberDisplayName 就查不到了。這時授權ID 仍然有效，
              額度也還是算在他身上，跟第一種情況要分開看。
        -->
        <div class="group-row">
          <span class="label">授權者</span>
          <div>${
            item.inviterName
              ? escapeHtml(item.inviterName)
              : item.inviter
                ? `<span class="muted" title="授權ID 仍然有效，額度照算在這個人身上">查不到名稱（可能已退出群組）</span>`
                : `<span class="muted" title="LINE 不會告知是誰把機器人加入群組，只能等群組內有人執行 !綁定 時才記錄得到">尚未綁定 — 等群組內有人執行 !綁定</span>`
          }</div>
        </div>

        <div class="group-row">
          <span class="label">授權ID</span>
          <div>${item.inviter ? escapeHtml(item.inviter) : `<span class="muted">尚未綁定</span>`}</div>
        </div>

        <!--
          行程彙整只在「已綁定但沒設語言」的群組運作，所以這一列只在
          它真的生效時才出現 —— 翻譯群組看到一個永遠是 0 的欄位只是雜訊。
        -->
        ${item.scheduleActive ? `
        <div class="group-row">
          <span class="label">資料彙整</span>
          <div>
            <span class="tag">記錄 ${item.scheduleCount} 筆</span>
            ${item.scheduleCount
              ? `<button class="btn-link" onclick="viewSchedule('${escapeHtml(item.gid)}')">查看／刪除</button>`
              : `<span class="muted">　尚未記錄到任何日期</span>`}
          </div>
        </div>` : ""}

        <div class="group-row">
          <span class="label">語言</span>
          <div class="tag-wrap">
            ${(item.langs || []).length
              ? item.langs.map(code => `<span class="tag">${escapeHtml(code)}</span>`).join("")
              : `<span class="muted">未設定</span>`}
          </div>
        </div>

        <div class="group-row">
          <span class="label">行業別</span>
          <div>${item.industry ? escapeHtml(item.industry) : `<span class="muted">未設定</span>`}</div>
        </div>
<div class="group-row">
  <span class="label">訂閱</span>
  <div>
    ${
      item.subscription
        ? `
          <span class="badge ${
            item.subscription.status === "ACTIVE" ? "badge-green" :
            item.subscription.status === "TRIAL" ? "badge-blue" :
            item.subscription.status === "MANUAL_ACTIVE" ? "badge-purple" :
            item.subscription.status === "PAYMENT_FAILED" ? "badge-red" :
            "badge-gray"
          }">
            ${escapeHtml(item.subscription.status)}
          </span>
          <span class="muted">${escapeHtml(item.subscription.plan || "—")}</span>
        `
        : `<span class="muted">未綁定訂閱</span>`
    }
  </div>
</div>

<div class="group-row">
  <span class="label">本月用量</span>
  <div>
    ${
      !item.subscription
        ? `<span class="muted">—</span>`
        : item.subscription.monthlyQuota <= 0
          ? `<span class="badge badge-blue">${item.usage?.translationCount || 0} 次／無限制</span>`
          : `
            <span class="badge ${
              item.usage?.quotaState === "EXHAUSTED" ? "badge-red" :
              item.usage?.quotaState === "WARNING" ? "badge-yellow" :
              "badge-green"
            }">
              ${item.usage?.translationCount || 0} / ${item.subscription.monthlyQuota} 次
              （${item.usage?.usagePercent || 0}%）
            </span>
          `
    }
  </div>
</div>
        <div class="group-row">
          <span class="label">操作</span>
          <div class="inline-actions">
            <button onclick="sendMenuToGroup('${escapeHtml(item.gid)}')" class="btn-secondary">推送選單</button>
            <button onclick="deleteGroupSettings('${escapeHtml(item.gid)}')" class="btn-danger">刪除設定</button>
          </div>
        </div>
      </div>
    `).join("")
    : `<div class="empty">沒有符合條件的群組</div>`;

  document.getElementById("groupList").innerHTML = html;
  updateSelectedSummary(filtered);
}

function renderBlockedGroups() {
  const el = document.getElementById("blockedGroupList");
  if (!el) return;

  const html = blockedGroupItems.length
    ? blockedGroupItems.map(item => {
        const deletedAt = item.deletedAt?._seconds
          ? new Date(item.deletedAt._seconds * 1000).toLocaleString("zh-TW")
          : "未知";
        return `
          <div class="group-card" style="border-left: 3px solid #ef4444;">
            <div class="group-card-head">
              <div>
                <div class="group-title" style="color:#ef4444;">⛔ 已封鎖</div>
                <div class="group-id">群組ID：${escapeHtml(item.gid)}</div>
              </div>
              <div class="group-actions">
                <button onclick="restoreGroup('${escapeHtml(item.gid)}')" class="btn-primary">♻️ 恢復群組</button>
              </div>
            </div>
            <div class="group-row">
              <span class="label">刪除時間</span>
              <div>${escapeHtml(deletedAt)}</div>
            </div>
          </div>
        `;
      }).join("")
    : `<div class="empty">目前沒有被刪除的群組</div>`;

  el.innerHTML = html;
}

function fillForm(item) {
  editingGid = item.gid;
  document.getElementById("gid").value = item.gid;
  document.getElementById("gid").disabled = true;
  document.getElementById("inviter").value = item.inviter || "";
  document.getElementById("industry").value = item.industry || "";
  document.querySelectorAll('input[name="langs"]').forEach(el => {
    el.checked = (item.langs || []).includes(el.value);
  });
  window.scrollTo({ top: 0, behavior: "smooth" });
}

async function saveGroupSettings(e) {
  e.preventDefault();
  const gid = document.getElementById("gid").value.trim();
  const inviter = document.getElementById("inviter").value.trim();
  const industry = document.getElementById("industry").value;
  const langs = selectedLangs();

  if (!gid) return toast("群組 ID 不可空白", true);

  try {
    await api(`/admin/groups/${encodeURIComponent(gid)}/settings`, {
      method: "PUT",
      body: JSON.stringify({ langs, industry, inviter })
    });
    toast("群組設定已儲存");
    resetForm();
    await loadGroups();
  } catch (e) {
    toast(`儲存失敗：${e.message}`, true);
  }
}

async function deleteGroupSettings(gid) {
  if (!confirm(`確定刪除 ${gid} 的整組設定？刪除後群組會進入封鎖清單，可從下方「已刪除群組」恢復。`)) return;

  try {
    await api(`/admin/groups/${encodeURIComponent(gid)}/settings`, {
      method: "DELETE"
    });
    selectedGids.delete(gid);
    toast("已刪除群組設定");
    if (editingGid === gid) resetForm();
    await loadGroups();
    await loadBlockedGroups();
  } catch (e) {
    toast(`刪除失敗：${e.message}`, true);
  }
}

async function restoreGroup(gid) {
  if (!confirm(`確定要恢復群組 ${gid} 嗎？\n這會解除封鎖，讓群組可重新綁定，但不會還原原本設定。`)) return;

  try {
    await api(`/admin/groups/${encodeURIComponent(gid)}/blocked`, {
      method: "DELETE"
    });
    toast("✅ 已解除封鎖，群組可重新綁定");
    // 封鎖中的群組現在也會出現在上方列表，兩邊都要重新載入
    await Promise.all([loadGroups(), loadBlockedGroups()]);
  } catch (e) {
    toast(`恢復失敗：${e.message}`, true);
  }
}

async function sendMenuToGroup(gid) {
  try {
    await api(`/admin/groups/${encodeURIComponent(gid)}/send-menu`, {
      method: "POST",
      body: JSON.stringify({})
    });
    toast("已推送設定選單");
  } catch (e) {
    toast(`推送失敗：${e.message}`, true);
  }
}

function selectAllFilteredGroups() {
  getFilteredGroups().forEach(item => selectedGids.add(item.gid));
  renderGroups();
}

function clearSelectedGroups() {
  selectedGids.clear();
  renderGroups();
}

async function batchDeleteSelectedGroups() {
  const gids = [...selectedGids];

  if (!gids.length) return toast("請先勾選要刪除的群組", true);
  if (!confirm(`確定批次刪除 ${gids.length} 個群組設定？`)) return;

  let success = 0;
  let failed = 0;

  for (const gid of gids) {
    try {
      await api(`/admin/groups/${encodeURIComponent(gid)}/settings`, {
        method: "DELETE"
      });
      selectedGids.delete(gid);
      if (editingGid === gid) resetForm();
      success++;
    } catch (e) {
      console.error(`批次刪除失敗 ${gid}:`, e);
      failed++;
    }
  }

  await loadGroups();
  await loadBlockedGroups();

  if (failed === 0) {
    toast(`批次刪除完成，共 ${success} 筆`);
  } else {
    toast(`批次刪除完成，成功 ${success} 筆，失敗 ${failed} 筆`, true);
  }
}

window.editGroup = gid => {
  const item = groupItems.find(x => x.gid === gid);
  if (item) fillForm(item);
};

/*
  行程記錄的檢視與刪除。

  刪除一定要能做：抽取是 LLM 判斷的，遲早會把航班時間看成日期、
  或認錯公司。而彙整每週都會把同一筆錯的再列一次 ——
  沒有刪除的辦法，一個錯誤就會每週準時出現在客戶群組裡。
*/
async function viewSchedule(gid) {
  let data;
  try {
    data = await api(`/admin/groups/${encodeURIComponent(gid)}/schedule`);
  } catch (e) {
    return toast(`讀取失敗：${e.message}`, true);
  }

  const items = data.items || [];
  if (!items.length) return toast("這個群組還沒有任何行程記錄");

  const panel = document.getElementById("schedulePanel");
  const body = document.getElementById("scheduleBody");

  document.getElementById("scheduleTitle").textContent =
    `行程記錄　${data.items.length} 筆`;

  body.innerHTML = items.map(it => `
    <div class="schedule-item">
      <div>
        <div class="schedule-date">${escapeHtml(it.dateText || it.startDate)}</div>
        <div class="schedule-subject">
          <span class="tag">${escapeHtml(it.category)}</span>
          ${escapeHtml([it.company, it.person].filter(Boolean).join("-") || "（未標示）")}
          ${it.status === "planned" ? "（未定）" : ""}
          ${it.category === "開票期限" ? (it.ticketedAt ? "✅已開票" : it.expired ? "🔴過了還沒開票" : "") : ""}
          ${it.detail ? `　${escapeHtml(it.detail)}` : ""}
        </div>
        ${it.sourceText ? `<div class="schedule-source">${escapeHtml(it.sourceText)}</div>` : ""}
      </div>
      <button class="btn-unblock"
        onclick="deleteScheduleItem('${escapeHtml(gid)}', '${escapeHtml(it.key)}')">刪除</button>
    </div>`).join("");

  panel.dataset.gid = gid;
  panel.hidden = false;
  panel.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

async function deleteScheduleItem(gid, key) {
  if (!confirm("確定要刪除這筆行程記錄嗎？\n刪除後不會再出現在每週彙整裡。")) return;
  try {
    await api(`/admin/groups/${encodeURIComponent(gid)}/schedule/${encodeURIComponent(key)}`,
      { method: "DELETE" });
    toast("✅ 已刪除");
    await Promise.all([viewSchedule(gid), loadGroups()]);
  } catch (e) {
    toast(`刪除失敗：${e.message}`, true);
  }
}

window.viewSchedule = viewSchedule;
window.deleteScheduleItem = deleteScheduleItem;
window.closeSchedulePanel = () => {
  document.getElementById("schedulePanel").hidden = true;
};

window.deleteGroupSettings = deleteGroupSettings;
window.restoreGroup = restoreGroup;
window.sendMenuToGroup = sendMenuToGroup;
window.toggleGroupSelection = toggleGroupSelection;

document.addEventListener("DOMContentLoaded", async () => {
  document.getElementById("groupForm").addEventListener("submit", saveGroupSettings);

  document.getElementById("deleteBtn").addEventListener("click", async () => {
    const gid = document.getElementById("gid").value.trim();
    if (!gid) return toast("請先輸入或選擇群組 ID", true);
    await deleteGroupSettings(gid);
  });

  document.getElementById("sendMenuBtn").addEventListener("click", async () => {
    const gid = document.getElementById("gid").value.trim();
    if (!gid) return toast("請先輸入或選擇群組 ID", true);
    await sendMenuToGroup(gid);
  });

  document.getElementById("resetBtn").addEventListener("click", resetForm);
  document.getElementById("keywordInput").addEventListener("input", renderGroups);
  ["langFilter", "industryFilter", "subscriptionFilter", "usageFilter"]
  .forEach(id => {
    document.getElementById(id).addEventListener("change", renderGroups);
  });
  document.getElementById("selectAllBtn").addEventListener("click", selectAllFilteredGroups);
  document.getElementById("clearSelectedBtn").addEventListener("click", clearSelectedGroups);
  document.getElementById("batchDeleteBtn").addEventListener("click", batchDeleteSelectedGroups);

  try {
    await loadConstants();
    await loadGroups();
    await loadBlockedGroups();
  } catch (e) {
    toast(`初始化失敗：${e.message}`, true);
  }
});
