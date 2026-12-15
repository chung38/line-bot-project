import "dotenv/config";
import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import https from "node:https";
import axios from "axios";
import { load } from "cheerio";
import { LRUCache } from "lru-cache";
import admin from "firebase-admin";
import basicAuth from "express-basic-auth";
import rateLimit from "express-rate-limit";
import { Client, middleware } from "@line/bot-sdk";
import { francAll } from "franc";
import crypto from "node:crypto";
import fs from "node:fs";
import JSZip from "jszip";
import { createRequire } from "node:module";
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const requiredEnv = [
  "LINE_CHANNEL_ACCESS_TOKEN",
  "LINE_CHANNEL_SECRET",
  "OPENAI_API_KEY",
  "FIREBASE_CONFIG",
  "ADMIN_USER",
  "ADMIN_PASS"
];

const missingEnv = requiredEnv.filter(v => !process.env[v]);
if (missingEnv.length > 0) {
  console.error(`❌ 缺少環境變數: ${missingEnv.join(", ")}`);
  process.exit(1);
}

let db;
try {
  const firebaseConfig = JSON.parse(process.env.FIREBASE_CONFIG);
  if (firebaseConfig.private_key) {
    firebaseConfig.private_key = firebaseConfig.private_key.replace(/\\n/g, "\n");
  }
  admin.initializeApp({
    credential: admin.credential.cert(firebaseConfig)
  });
  db = admin.firestore();
  console.log("✅ Firebase 初始化成功");
} catch (e) {
  console.error("❌ Firebase 初始化失敗:", e);
  process.exit(1);
}

const app = express();
app.set("trust proxy", 1);

const lineConfig = {
  channelAccessToken: process.env.LINE_CHANNEL_ACCESS_TOKEN,
  channelSecret: process.env.LINE_CHANNEL_SECRET
};
const client = new Client(lineConfig);

/*
  不用 push。

  LINE 輕用量方案一個月 200 則免費，而 push 到群組是「群組裡每個人各算一則」——
  14 人的群組 push 一次就是 14 則。回覆（reply）不計費，所以整個機器人只用 reply。

  以前翻譯的 reply 失敗時（處理超過一分鐘、伺服器剛睡醒、語音轉錄比較久）會改用 push 補送，
  額度就是這樣被吃掉的。現在所有 push 都經過 linePush，預設一律擋下並記錄在 pushStats；
  真的需要時在 Render 設 ALLOW_PUSH=true。
*/
const ALLOW_PUSH = process.env.ALLOW_PUSH === "true";
const pushStats = { blocked: 0, sent: 0, since: Date.now(), recent: [] };

async function linePush(to, messages, reason = "") {
  const entry = { at: Date.now(), to, reason, blocked: !ALLOW_PUSH };
  pushStats.recent = [...pushStats.recent, entry].slice(-20);
  if (!ALLOW_PUSH) {
    pushStats.blocked++;
    console.warn(`🚫 擋下 push（ALLOW_PUSH 沒開，不扣額度）：${to} ${reason}`);
    const e = new Error("push 已停用（ALLOW_PUSH 沒開）");
    e.pushBlocked = true;
    throw e;
  }
  pushStats.sent++;
  console.warn(`📤 push（會扣 LINE 額度，群組是每人一則）：${to} ${reason}`);
  return client.pushMessage(to, messages);
}

const translationCache = new LRUCache({
  max: 2000,
  ttl: 24 * 60 * 60 * 1000
});

// 每則訊息都會查的資料，用短 TTL 快取，避免重複打 Firestore / LINE API
const subscriptionCache = new LRUCache({
  max: 500,
  ttl: 60 * 1000
});

const usageCache = new LRUCache({
  max: 500,
  ttl: 30 * 1000
});

const displayNameCache = new LRUCache({
  max: 2000,
  ttl: 6 * 60 * 60 * 1000
});

const groupSummaryCache = new LRUCache({
  max: 500,
  ttl: 10 * 60 * 1000
});

// 行業別主檔：後台會頻繁呼叫 loadIndustryMaster()，加上節流避免整個 collection 重讀
let industryMasterLoadedAt = 0;
const INDUSTRY_MASTER_TTL = 60 * 1000;

// 客戶公司主檔（簡稱 ↔ 全名）。通知書的「此致 ○○○」要印全名，
// 但群組訊息裡大家只打簡稱（聚隆、欽大），所以要靠這張表換。
// 名單會異動，放後台讓人自己改，不要寫死在程式裡。
let companyMasterLoadedAt = 0;
const COMPANY_MASTER_TTL = 60 * 1000;

// 逾時參數集中管理。單次 OpenAI 呼叫 × 2（主模型 + fallback）必須小於總逾時，
// 否則 fallback 還沒回來整批就已經被判逾時。
const OPENAI_TIMEOUT_MS = Number(process.env.OPENAI_TIMEOUT_MS || 20000);
const TRANSLATION_TOTAL_TIMEOUT_MS = Number(process.env.TRANSLATION_TIMEOUT_MS || 45000);

// mention 還原等細節記錄只在需要時開啟，正式環境不要洗版
const DEBUG_TRANSLATION = process.env.DEBUG_TRANSLATION === "1";

/*
  機器人被加入群組時的行為。

    menu   ：直接跳出語言選單（原本的行為）
    hint   ：只回一句話告知怎麼設定，不跳選單（預設）
    silent ：完全不回應

  改成 hint 是因為完全不回應的話，邀請者不會知道要輸入 !設定，
  機器人看起來就像壞掉的。silent 適合由你們自己在後台完成設定、
  不希望機器人在客戶群組裡發言的情況。
*/
const JOIN_MESSAGE_MODE = process.env.JOIN_MESSAGE_MODE || "hint";

/*
  譯文要不要加上「【某某】說：」這一行。

    auto   有引用區塊就省略，沒有才顯示（預設）
    always 一律顯示（回到加 quoteToken 之前的樣子）
    never  一律不顯示 —— 沒有引用的那幾則會看不出在翻誰的話
*/
const SPEAKER_LABEL_MODE = ["auto", "always", "never"]
  .includes(process.env.SPEAKER_LABEL_MODE)
  ? process.env.SPEAKER_LABEL_MODE
  : "auto";

/*
  純粹的 OK 類回應（ok / OK / Oke / okay…）要不要略過翻譯，預設開啟。

  OK 在中文、泰文、越南文、印尼文的日常對話裡都是直接照用的，翻譯沒有意義：
  浪費額度、多打幾次 OpenAI，而且機器人回一則「🇹🇼：好的 / 🇮🇩：OK」是純噪音。

  設 SKIP_ACK_MESSAGES=false 可以關掉，回到每則都翻的行為。
*/
const SKIP_ACK_MESSAGES = process.env.SKIP_ACK_MESSAGES !== "false";

/*
  行程彙整（給「已綁定但沒設翻譯語言」的群組用）。

  這些群組機器人本來不做事，改成安靜記錄訊息裡的人事行程日期，
  每週五下午和月底各回覆一份彙整。全部走 reply，不花 LINE 額度。
*/
const SCHEDULE_DIGEST_ENABLED = process.env.SCHEDULE_DIGEST_ENABLED !== "false";

// 觸發時間：星期幾（0=日、5=五）與台北時間幾點
const DIGEST_WEEKLY_DOW = Number(process.env.DIGEST_WEEKLY_DOW ?? 5);
const DIGEST_HOUR = Number(process.env.DIGEST_HOUR ?? 13);

// 幾天內算「近期」，在週五彙整裡獨立標記在最上面
const DIGEST_SOON_DAYS = Number(process.env.DIGEST_SOON_DAYS ?? 7);

// 該發的時間點過了這麼多天還沒送出，就放棄那一期（主要是月底那份）
const DIGEST_MAX_PENDING_DAYS = Number(process.env.DIGEST_MAX_PENDING_DAYS ?? 7);

/*
  開票期限過了、群組裡又沒看到開票，彙整要繼續提醒幾天（過了就不留）。
  沒開票，訂位會被航空公司取消 —— 這種不能跟一般過期的事項一樣安靜消失。
*/
const TICKET_OVERDUE_KEEP_DAYS = Number(process.env.TICKET_OVERDUE_KEEP_DAYS ?? 7);

/*
  reply 送不出去時要不要改用 push。預設關閉。

  push 是按群組人數計費的，輕用量方案一個月只有 200 則，
  一個 14 人群組的彙整就扣 14 則。等升級方案後再打開。
*/
const DIGEST_ALLOW_PUSH = process.env.DIGEST_ALLOW_PUSH === "true";

/*
  機器人被移出群組時，要不要把這個群組永久列入封鎖清單。

  預設 false。額度是算在邀請人的 userId 上，不是算在群組上，
  所以「踢掉機器人再邀回來」不會重置任何額度，封鎖在這裡防不到濫用；
  相反地，工廠群組改組或有人誤踢機器人時，客戶重邀後會直接被擋掉。
  只有後台管理員手動刪除才會寫入封鎖清單。

  要恢復「退群即永久封鎖」的舊行為：Render 環境變數設 LEAVE_BLOCKS_GROUP=true
*/
const LEAVE_BLOCKS_GROUP = process.env.LEAVE_BLOCKS_GROUP === "true";

/*
  max_completion_tokens 計算的是「推理 token + 可見輸出」的總和。

  實際 log 顯示：11 個字的訊息 out=538，其中約 500 個是推理；
  遇到較長或較雜的訊息時會把 1000 個 token 全部用在推理上，
  content 變成空字串 → 被判定為輸出不合格 → 再花一次 fallback 的錢。
  等於一次翻譯付了兩次費用，延遲也翻倍。

  兩個對策：關掉推理，並把上限拉高當保險。
*/
const OPENAI_MAX_COMPLETION_TOKENS = Number(
  process.env.OPENAI_MAX_COMPLETION_TOKENS || 2000
);

// 翻譯是照規則轉換，不需要模型自己想。設為 none 可省下大量輸出 token。
// 設成空字串就不送這個參數。
const OPENAI_REASONING_EFFORT =
  process.env.OPENAI_REASONING_EFFORT ?? "none";

/*
  翻譯用的模型，以及輸出不合格時的備援模型。

  做成環境變數是為了能「不改程式碼就換模型、出事就立刻換回來」——
  這是正式環境在跑的服務，換模型的品質風險只有真的跑過才知道。

  換模型時要注意 reasoning_effort：下面送出參數的地方用
  !/^gpt-4/ 判斷模型吃不吃這個參數（gpt-4* 系列收到會直接回 400）。
  新模型如果不是 gpt-4 開頭卻又不支援推理參數，就要一併調整那個判斷式。
*/
const TRANSLATE_MODEL = process.env.OPENAI_MODEL || "gpt-5.6-luna";
const FALLBACK_MODEL = process.env.OPENAI_FALLBACK_MODEL || "gpt-4.1-mini";

/*
  開機就把實際生效的模型印出來。

  這個專案出過一次「環境變數設了但程式沒在讀」的狀況：Render 上明明設了
  OPENAI_MODEL，程式卻寫死在 gpt-5.6-luna，兩邊看起來都正常，
  沒有任何地方會說出真相。換模型之後第一件事就是來 log 確認這一行。
*/
console.log(`🤖 翻譯模型：${TRANSLATE_MODEL}（備援 ${FALLBACK_MODEL}）` +
  `  reasoning_effort=${OPENAI_REASONING_EFFORT || "(不送)"}`);

/* ===================== 語音訊息翻譯 ===================== */

/*
  預設關閉。語音的單則成本遠高於文字（要下載音檔＋轉錄＋再翻譯 N 種語言），
  所以做成需要明確開啟的功能，出事時也能立刻關掉而不用重新部署程式碼。
*/
const VOICE_ENABLED = process.env.VOICE_TRANSLATION_ENABLED === "1";

// 音檔長度上限（秒）。LINE 的 webhook 會直接帶 duration，
// 可以在「下載音檔之前」就擋掉，完全不花任何流量與費用。
const VOICE_MAX_DURATION_SEC = Number(process.env.VOICE_MAX_DURATION_SEC || 60);

// 下載大小上限。防止異常大的檔案吃光記憶體（Render 實例記憶體有限）
const VOICE_MAX_BYTES = Number(process.env.VOICE_MAX_BYTES || 8 * 1024 * 1024);

const VOICE_DOWNLOAD_TIMEOUT_MS = Number(process.env.VOICE_DOWNLOAD_TIMEOUT_MS || 15000);
const VOICE_TRANSCRIBE_TIMEOUT_MS = Number(process.env.VOICE_TRANSCRIBE_TIMEOUT_MS || 60000);
const VOICE_MODEL = process.env.VOICE_MODEL || "whisper-1";

// 同時轉錄的上限。音檔會整個讀進記憶體，並行太多會直接把實例撐爆。
const VOICE_MAX_CONCURRENT = Number(process.env.VOICE_MAX_CONCURRENT || 2);
let voiceInFlight = 0;

// 每個群組每分鐘的語音則數上限，避免有人連續灌語音把額度燒光
const VOICE_PER_GROUP_PER_MIN = Number(process.env.VOICE_PER_GROUP_PER_MIN || 8);
const voiceRateCounter = new LRUCache({ max: 1000, ttl: 60 * 1000 });

/*
  LINE 在沒收到 200 時會重送 webhook，同一則語音可能被處理多次。
  文字重複處理只是浪費一點錢，語音重複轉錄則是成倍的成本，
  所以用 messageId 去重。
*/
const processedVoiceIds = new LRUCache({ max: 5000, ttl: 60 * 60 * 1000 });

/*
  LINE 在沒收到 200 時會重送 webhook，同一則語音可能被處理多次。
  文字重複處理只是浪費一點錢，語音重複轉錄則是成倍的成本，
  所以用 messageId 去重。
*/
/*
  Whisper 幻覺過濾。

  這是語音轉錄最惡名昭彰的失效模式：音檔是靜音、雜訊或聽不清楚時，
  模型不會回空字串，而是吐出訓練資料裡高頻出現的字幕結尾語，
  例如「謝謝觀看」「請不吝點贊 訂閱 轉發」「字幕由 Amara.org 社群提供」。

  工廠現場環境吵雜、常有誤觸錄音，這種輸出會很頻繁。
  一旦放行，就會被當成正常訊息翻成四種語言貼進群組 —— 既花錢又干擾。
*/
const WHISPER_HALLUCINATION_PATTERNS = [
  /謝謝(大家)?(觀看|收看|聆聽|收聽)/,
  /請不吝(點贊|點讚)/,
  /訂閱.{0,4}(轉發|分享|打賞)/,
  /字幕(由|志願者|志愿者|組|组)/i,
  /amara\.org/i,
  /明鏡與點點|明镜与点点/,
  /^(thank you|thanks)\s*(for|so much for)?\s*(watching|listening)/i,
  /subtitles? by/i,
  /please subscribe/i,
  /^\s*you\s*$/i,
  /^\s*(bye|okay|ok)\s*[.!]?\s*$/i,
  /^[.。、,，!！?？\s]*$/
];

function isLikelyWhisperHallucination(text = "") {
  const t = String(text).trim();
  if (!t) return true;

  // 過短的轉錄結果幾乎都是雜訊，翻譯出來也沒有意義
  const letters = t.replace(/[^\p{L}\p{N}]/gu, "");
  if (letters.length < 2) return true;

  if (WHISPER_HALLUCINATION_PATTERNS.some(re => re.test(t))) return true;

  /*
    同一個短句被重複輸出也是典型幻覺（「好的好的好的好的」）。
    中文沒有空白分隔，所以要分兩種方式檢查。
  */
  const compact = t.replace(/\s+/g, "");
  if (compact.length >= 8 && /^(.{1,6}?)\1{3,}$/u.test(compact)) return true;

  const parts = t.split(/[\s,，。.!！?？]+/).filter(Boolean);
  if (parts.length >= 6) {
    const unique = new Set(parts);
    if (unique.size / parts.length < 0.34) return true;
  }

  return false;
}

/*
  下載 LINE 的音檔內容。

  刻意不使用 SDK 的 getMessageContent，改用 axios 串流：
  可以邊下載邊累計位元組數，一超過上限就立刻中斷連線，
  而不是等整個檔案下載完才發現太大。音檔全程只在記憶體，不落地。
*/
async function downloadLineAudio(messageId) {
  const res = await axios.get(
    `https://api-data.line.me/v2/bot/message/${encodeURIComponent(messageId)}/content`,
    {
      headers: { Authorization: `Bearer ${process.env.LINE_CHANNEL_ACCESS_TOKEN}` },
      responseType: "stream",
      timeout: VOICE_DOWNLOAD_TIMEOUT_MS,
      maxContentLength: VOICE_MAX_BYTES,
      maxBodyLength: VOICE_MAX_BYTES
    }
  );

  return await new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;

    res.data.on("data", chunk => {
      total += chunk.length;
      if (total > VOICE_MAX_BYTES) {
        res.data.destroy();
        reject(new Error(`音檔超過上限 ${VOICE_MAX_BYTES} bytes`));
        return;
      }
      chunks.push(chunk);
    });

    res.data.on("end", () => resolve(Buffer.concat(chunks)));
    res.data.on("error", reject);
  });
}

async function transcribeAudio(buffer, messageId) {
  const form = new FormData();
  // LINE 語音訊息是 m4a，OpenAI 直接支援，不需要 ffmpeg 轉檔
  form.append("file", new Blob([buffer], { type: "audio/m4a" }), `${messageId}.m4a`);
  form.append("model", VOICE_MODEL);

  const res = await axios.post(
    "https://api.openai.com/v1/audio/transcriptions",
    form,
    {
      headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
      timeout: VOICE_TRANSCRIBE_TIMEOUT_MS,
      maxBodyLength: Infinity
    }
  );

  recordTokenUsage(res.data?.usage, VOICE_MODEL, "transcribe");

  return (res.data?.text || "").trim();
}

/*
  語音訊息主流程。

  順序刻意由「便宜」排到「昂貴」：
    功能開關 → 去重 → 長度 → 群組設定 → 限流 → 併發 → 額度 → 下載 → 轉錄
  任何一關擋下都不會產生下一階段的成本。
*/
async function handleAudioMessage(event, gid, uid, replyToken) {
  if (!VOICE_ENABLED) return null;

  const messageId = event.message?.id;
  if (!messageId) return null;

  // 去重要放在最前面：LINE 重送 webhook 時不能重複轉錄
  if (processedVoiceIds.has(messageId)) {
    console.log("🔁 重複的語音訊息，略過：", messageId);
    return null;
  }
  processedVoiceIds.set(messageId, true);

  // duration 由 webhook 直接提供，可在下載前就擋掉過長音檔
  const durationMs = Number(event.message?.duration || 0);
  if (durationMs > VOICE_MAX_DURATION_SEC * 1000) {
    console.log(`🎤 語音過長（${Math.round(durationMs / 1000)}秒），略過`);
    await safeReplyOrPush(
      replyToken,
      gid,
      i18n["zh-TW"].voiceTooLong.replace("{sec}", String(VOICE_MAX_DURATION_SEC))
    );
    return null;
  }

  // 沒設定語言的群組不需要轉錄
  const langSet = groupLang.get(gid);
  if (!langSet || langSet.size === 0) return null;

  // 每群組每分鐘上限
  const rateKey = `voice:${gid}`;
  const count = (voiceRateCounter.get(rateKey) || 0) + 1;
  voiceRateCounter.set(rateKey, count);
  if (count > VOICE_PER_GROUP_PER_MIN) {
    console.warn(`🚧 群組語音超過頻率上限：${gid}（${count}）`);
    return null;
  }

  // 併發上限，避免同時多個音檔在記憶體
  if (voiceInFlight >= VOICE_MAX_CONCURRENT) {
    console.warn("🚧 語音轉錄併發已滿，略過此則");
    return null;
  }

  // 額度要在下載與轉錄之前檢查，過期的訂閱不該產生任何成本
  const useResult = await canUseGroup(gid);
  if (!useResult.ok) {
    await noticeTranslationBlocked(gid, replyToken, useResult);
    return null;
  }

  voiceInFlight++;
  try {
    const buffer = await downloadLineAudio(messageId);
    const transcript = await transcribeAudio(buffer, messageId);

    if (DEBUG_TRANSLATION) {
      console.log("🎤 轉錄結果：", JSON.stringify(transcript));
    }

    if (isLikelyWhisperHallucination(transcript)) {
      console.log("🗑️ 轉錄結果疑似雜訊或幻覺，略過：", JSON.stringify(transcript));
      return null;
    }

    // 轉錄本身也是成本，單獨計一次
    await incrementMonthlyUsage(useResult.inviterUserId, 1, transcript.length);

    /*
      轉錄結果丟回文字管線，套用完全相同的過濾與翻譯邏輯。
      前綴讓群組看得出來這則是語音轉出來的，而不是有人打字。
    */
    return await dispatchTranslation({
      gid,
      uid,
      replyToken,
      message: { type: "text", text: transcript },
      prefix: `🎤 ${transcript}\n\n`,
      // 語音訊息的 quoteToken 一樣可用，譯文會掛在原語音下方
      quoteToken: event.message?.quoteToken || null,
      // 轉錄已經花掉一段時間，翻譯要在 reply 期限前收手
      eventTime: Number(event.timestamp) || Date.now()
    });
  } catch (e) {
    console.error("語音處理失敗：", e.message);
    return null;
  } finally {
    voiceInFlight--;
  }
}

/* ===================== 語音訊息翻譯 結束 ===================== */

const groupLang = new Map();
const groupInviter = new Map();
const groupIndustry = new Map();
// ✅ Step 1: 退群封鎖集合
const deletedGroups = new Set();
let industryMasterDocs = [];
let companyMasterDocs = [];
const SUBSCRIPTION_STATUS = {
  TRIAL: "TRIAL",
  ACTIVE: "ACTIVE",
  MANUAL_ACTIVE: "MANUAL_ACTIVE",
  INACTIVE: "INACTIVE",
  PAYMENT_FAILED: "PAYMENT_FAILED",
};

const MANUAL_OVERRIDE = {
  NONE: "NONE",
  FORCE_ACTIVE: "FORCE_ACTIVE",
  FORCE_INACTIVE: "FORCE_INACTIVE",
};
const SUPPORTED_LANGS = {
  en: "英文",
  th: "泰文",
  vi: "越南文",
  id: "印尼文",
  "zh-TW": "繁體中文"
};

const LANG_ICONS = {
  en: "🇬🇧",
  th: "🇹🇭",
  vi: "🇻🇳",
  id: "🇮🇩",
  "zh-TW": "🇹🇼"
};

const LANG_LABELS = {
  en: "🇬🇧",
  th: "🇹🇭",
  vi: "🇻🇳",
  id: "🇮🇩",
  "zh-TW": "🇹🇼"
};

const NAME_TO_CODE = {};
Object.entries(SUPPORTED_LANGS).forEach(([code, label]) => {
  NAME_TO_CODE[label] = code;
  NAME_TO_CODE[`${label}版`] = code;
});

const i18n = {
  "zh-TW": {
    menuTitle: "翻譯語言設定",
    industrySet: "🏭 行業別已設為：{industry}",
    industryCleared: "❌ 已清除行業別",
    langSelected: "✅ 已選擇語言：{langs}",
    langCanceled: "❌ 已取消所有語言",
    propagandaPushed: "✅ 已推播 {dateStr} 的文宣圖片",
    propagandaFailed: "❌ 推播失敗，請稍後再試",
    propagandaNotFound: "❌ 找不到符合日期或語言的文宣圖片",
    noLanguageSetting: "❌ 尚未設定欲接收語言，請先用 !設定 選擇語言",
    wrongFormat: "格式錯誤，請輸入 !文宣 YYYY-MM-DD",
    noPermission: "❌ 你沒有權限操作此群組設定",
    invalidIndustry: "❌ 無效的行業別",
    invalidUserId: "❌ userId 格式不正確",
    // 只回一行。後面兩行「語言可在後台設定／也可以輸入 !設定」是講給管理員聽的，
    // 群組裡的人看了只會想去按 !設定，反而把剛省下來的額度花掉。
    bindOk: "✅ 已綁定授權者：{name}",
    bindAlready: "ℹ️ 此群組已綁定授權者：{name}",
    groupBlocked:
      "⚠️ 此群組先前已停用翻譯服務，目前無法使用。\n" +
      "若需重新啟用，請聯繫管理員解除後再試。",
    voiceTooLong: "⚠️ 語音訊息超過 {sec} 秒，未進行翻譯。請分段錄製。",
    /*
      先引導到 !綁定 而不是 !設定。

      !設定 會 push 一張 Flex 選單，而 LINE 是按「收訊人數」計費的，
      14 人的群組跳一次選單就扣 14 則額度。!綁定 只回一行文字（reply 不計費），
      綁定完成後語言可以在後台設定，整個流程 0 則額度。
    */
    joinHint:
      "👋 翻譯機器人已加入。\n" +
      "請由邀請我進群的人輸入「!綁定」完成授權。"
  }
};

function getEnabledIndustryNames() {
  return industryMasterDocs
    .filter(x => x.enabled !== false)
    .sort((a, b) => (a.sortOrder || 9999) - (b.sortOrder || 9999))
    .map(x => x.name)
    .filter(Boolean);
}

function isValidIndustry(industry = "") {
  return getEnabledIndustryNames().includes(industry);
}

function hasChinese(txt = "") {
  return /[\u4e00-\u9fff]/.test(txt);
}

function isOnlyEmojiOrWhitespace(txt = "") {
  if (!txt) return true;

  // 只在「括號外還有其他內容」時才把括號註解剝掉。
  // 否則像「（今天休假）」這種整句包在括號裡的訊息會被誤判成純表情而整則跳過。
  const parenRemoved = txt.replace(/[（(][\u4e00-\u9fff\w\s]+[）)]/g, "").trim();
  const stripped = parenRemoved || txt.trim();
  if (!stripped) return true;

  let s = stripped.replace(/[\s.,!?，。？！、:：;；"'"'（）【】《》\[\]()]/g, "");
  s = s.replace(/[\uFE00-\uFE0F\u200D]/g, "");

  /*
    LINE 專屬表情符號有兩種送法：
      1. 新版：text 內是 $ 佔位符，另外帶 emojis 陣列 → 由 isSymbolOrNum 擋下
      2. 舊版：直接使用 Unicode 私有使用區（PUA）的字元

    PUA 字元不屬於 Extended_Pictographic，原本的判斷抓不到，
    整串就被當成一般文字送去翻譯，模型只能回「（表情符號）」這種無意義結果。
    這裡把 PUA 與膚色修飾符一併視為表情符號。
  */
  s = s.replace(/[\u{E000}-\u{F8FF}\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}]/gu, "");
  s = s.replace(/[\u{1F3FB}-\u{1F3FF}\u{1F1E6}-\u{1F1FF}]/gu, "");

  if (!s) return true;

  return /^\p{Extended_Pictographic}+$/u.test(s);
}

function isSymbolOrNum(txt = "") {
  return /^[\d\s.,!?，。？！、:：；"'"'（）【】《》+\-*/\\[\]{}|…%$#@~^`_=]+$/.test(txt);
}
function normalizeTextForLangDetect(text) {
  return String(text ?? "")
    .replace(/__MENTION_\d+__/g, "")
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}
// 檢查輸出是否符合目標語言的字元特徵
function isOutputValidForLang(out = "", targetLang = "") {
  const text = String(out).trim();
  if (!text) return false;

  // 只保留各語言的文字；排除電話、數字、數量、符號與標點
  const meaningful = text.replace(
    /[^\p{L}]/gu,
    ""
  );

  if (!meaningful) return false;

  const chineseLen = (meaningful.match(/[\u4e00-\u9fff]/g) || []).length;
  const thaiLen = (meaningful.match(/[\u0E00-\u0E7F]/g) || []).length;

  // 英文、印尼文、越南文都使用拉丁字母
  const latinLen = (
    meaningful.match(/[A-Za-zÀ-ÖØ-öø-ÿ\u0102-\u01B0\u1EA0-\u1EF9]/g) || []
  ).length;

  const totalLen = meaningful.length || 1;
  const chineseRatio = chineseLen / totalLen;

  // 只有中文明顯是整段主體，才視為外語翻譯失敗。
  // 因此允許保留少量中文的廠名、地名、客戶名或內部識別名稱。
  const isChineseDominant =
    chineseLen >= 4 &&
    chineseRatio >= 0.45;

  /*
    繁中。

    原本要求「輸出必須含中文」，但整則訊息只有一個外籍員工姓名時
    （例如泰文的「อนุพงษ์」），照規則正確的輸出是羅馬拼音 Anuphong，
    一個中文字都不會有 —— 正確翻譯反而拿不出檢查要求的證據，
    連同 fallback 一起被判失敗，群組收到「繁中翻譯異常」。

    所以改成只在有「照抄原文」的正面證據時才判失敗：
      殘留泰文字元        → 沒翻
      殘留越南文聲調字元  → 沒翻（繁中的姓名規則要求去掉聲調）
      整段拉丁文字又很長  → 把整句原文羅馬拼音化，不是翻譯
    短的純拉丁輸出視為姓名或代號，放行。
  */
  if (targetLang === "zh-TW") {
    if (chineseLen > 0) return true;
    if (thaiLen > 0) return false;

    const viTone = (meaningful.match(/[\u0102-\u01B0\u1EA0-\u1EF9]/g) || []).length;
    if (viTone > 0) return false;

    const wordCount = text.split(/\s+/).filter(Boolean).length;
    return meaningful.length <= 24 && wordCount <= 3;
  }

  /*
    拉丁字母系語言（en / vi / id）共用同一套字元，無法用字元範圍區分。

    這裡刻意採用「反證」而非「舉證」：
      ✗ 舊做法：要求輸出含有該語言的特徵詞，否則判定失敗。
        → 「tan ca」「Kode karyawan kita ya」這種完全正確的短句
          常常一個特徵詞都不含，結果正確翻譯被殺掉、變成錯誤訊息。
      ✓ 新做法：只有在偵測到「它是別的語言」的正面證據時才判定失敗。

    兩種誤判的代價不對等：
      漏抓一句錯語言 → 使用者看到一句看得懂但語言不對的訊息。
      誤殺一句正確翻譯 → 使用者看到「（翻譯異常）」，資訊完全喪失。
    所以一律偏向放行。
  */

  // 越南文專屬字元。印尼文與英文都不會出現，是很強的反證。
  const viDiacritics = (meaningful.match(/[\u0102-\u01B0\u1EA0-\u1EF9]/g) || []).length;

  // 英文功能詞。避開會與越南文無聲調拼法相撞的詞（on = ơn、the = thế），
  // 因此要求至少兩個才算數。
  const englishHits = (
    text.match(/\b(the|is|are|was|were|please|this|that|these|those|will|would|should|have|has|been|with|and|for|your|our|they|their|not|there|here|because|when|which|from|about|after|before|need|make|check|already|too|very|but|also)\b/gi) || []
  ).length;

  /*
    印尼文可以用更寬的英文詞表：in / of / to / at / on / it / as / by / be / an / we
    這些在印尼文裡都不是詞（印尼文用 di、ke、dari、dan、ini、itu、kami），
    也不會跟越南文無聲調拼法混淆，因此不會誤傷正確的印尼文譯文。
    這條是為了擋掉「目標印尼文卻回英文」且句中沒有 the / and / please 的情況。
  */
  const englishHitsForId = englishHits + (
    text.match(/\b(in|of|to|at|on|it|as|by|be|an|we|without|into|over|under|between|during|each|some|any|all|more|than|then|only|such|its|his|her|him|she|he)\b/gi) || []
  ).length;

  // 印尼文專屬功能詞（越南文不會出現這些）
  const idHits = (
    text.match(/\b(dan|yang|untuk|dengan|tidak|adalah|sudah|akan|bisa|dari|pada|harus|atau|juga|lagi|saja|karena|kalau)\b/gi) || []
  ).length;

  if (targetLang === "vi") {
    if (latinLen === 0 || isChineseDominant) return false;
    if (thaiLen > 0) return false;                       // 殘留泰文原文
    if (viDiacritics >= 1) return true;                  // 確定是越南文
    if (englishHits >= 2) return false;                  // 明顯是英文
    if (idHits >= 2) return false;                       // 明顯是印尼文
    return true;                                         // 沒有反證 → 放行
  }

  if (targetLang === "id") {
    if (latinLen === 0 || isChineseDominant) return false;
    if (thaiLen > 0) return false;

    /*
      正面證據必須先判定。

      原本「有越南文聲調字元就否決」排在印尼文證據之前，
      導致譯文只要保留一個越南文專有名詞就整段被擋 ——
      例如原文提到 Tết（越南新年），印尼文譯文必然會保留這個詞，
      結果正確的翻譯連同 fallback 一起被判失敗，群組收到「翻譯異常」。

      保留來源語言的專有名詞是 prompt 允許、也是正確的行為，
      所以先確認有沒有印尼文特徵詞；有就直接通過。
      門檻也從 1 個聲調字元提高到 2 個，容得下單一個外來專有名詞。
    */
    if (idHits >= 1) return true;
    if (viDiacritics >= 2) return false;
    if (englishHitsForId >= 2) return false;
    return true;
  }

  if (targetLang === "en") {
    if (latinLen === 0 || isChineseDominant) return false;
    if (thaiLen > 0) return false;
    // 同樣讓正面證據優先，避免保留越南文人名時被誤擋
    if (englishHits >= 2) return true;
    if (viDiacritics >= 3) return false;
    return true;
  }

  // 泰文：必須有泰文，且不可以中文為主
  if (targetLang === "th") {
    return thaiLen > 0 && !isChineseDominant;
  }

  return true;
}

function detectLang(text) {
  const cleaned = normalizeTextForLangDetect(text);
  if (!cleaned) return "en";

  const noNumCleaned = cleaned.replace(/[0-9]/g, "");
  const totalLen = noNumCleaned.length || 1;

  const chineseLen = (cleaned.match(/[\u4e00-\u9fff]/g) || []).length;
  const thaiLen = (cleaned.match(/[\u0E00-\u0E7F]/g) || []).length;
  /*
    越南文特徵字元。

    原本只涵蓋 U+0102–01B0（Ă ă … Ư ư）與 U+1EA0–1EF9（帶聲調），
    漏掉了 Latin-1 區的 â ê ô á à é è í ì ó ò ú ù ý ——
    結果「Vâng ạ」只算到 1 個特徵字，達不到門檻而被判成英文，
    越南文原文又被翻成越南文一次（「Ok ạ」甚至被改寫成「Được ạ」）。

    這組語言裡（中／泰／越／印尼／英）只有越南文使用變音符號，
    印尼文和英文都不用，所以出現變音符號就是很強的證據。
  */
  const viCharLen = (cleaned.match(/[\u00C0-\u00FF\u0100-\u01B0\u1EA0-\u1EF9]/g) || []).length;
  const latinLen = (cleaned.match(/[a-zA-Z]/g) || []).length;

  const chineseRatio = chineseLen / totalLen;
  const thaiRatio = thaiLen / totalLen;
  const foreignLen = thaiLen + viCharLen + latinLen;

  if (thaiRatio > 0.2 || thaiLen >= 4) return "th";

  // 越南文判斷：原本單一關鍵字命中就回傳 vi，但 da / ca / mai / toi / on / sang / nay
  // 在英文與印尼文句子中很常見，容易誤判。改成需要足夠證據才成立。
  const viStrongHits = (
    cleaned.match(/\b(anh|chi|em|oi|roi|duoc|khong|ko|lam|chieu|hom|vang|xin|cam|biet|viec|ngay|gio|nghi|tang)\b/gi) || []
  ).length;

  // on / sang / nay 本身就是常見英文單字，留在清單裡會把英文句子判成越南文，
  // 因此完全移除；其餘弱訊號字要湊滿兩個才成立。
  const viWeakHits = (
    cleaned.match(/\b(toi|mai|da|ca|hom|chieu)\b/gi) || []
  ).length;

  if (
    viCharLen >= 2 ||
    // 沒有中文夾雜時，單一個變音符號就足以判定（「Ok ạ」只有一個 ạ）
    (viCharLen >= 1 && chineseLen === 0) ||
    viStrongHits >= 1 ||
    viWeakHits >= 2
  ) {
    return "vi";
  }

  /*
    印尼文判斷。

    舊版只認日常口語詞（izin、sakit、cuti、gimana），工廠對話幾乎都撈不到，
    於是「Terlalu banyak sampah sehingga aliran air tersumbat」整句被判成英文，
    導致「跳過原文語言」失效 —— 印尼文訊息又被翻成印尼文回貼一次。

    這裡補三種證據，並且跟英文證據比大小才下判斷：
      1. 功能詞與工廠常用詞
      2. 構詞前綴 ter- / ber- / meng- / mem- / pen-（英文極少這樣構詞）
      3. 後綴 -nya / -kan / -lah / -pun
  */
  const idKeywordHits = (
    cleaned.match(/\b(ini|itu|dan|yang|untuk|dengan|tidak|nggak|gak|akan|ada|besok|pagi|kerja|malam|siang|sore|hari|jam|pulang|izin|sakit|iya|terima|kasih|makasih|selamat|cuti|lembur|sudah|udah|belum|belom|juga|tapi|sama|saya|aku|kamu|dia|kita|kami|anda|mereka|baru|lagi|sini|sana|mau|bisa|harus|boleh|tolong|silakan|silahkan|oke|okee|mungkin|gimana|begini|begitu|karena|kalau|atau|saja|masih|sangat|semua|setiap|sehingga|supaya|agar|lebih|kurang|banyak|sedikit|jangan|bukan|hanya|mohon|orang|pak|bapak|ibu|air|mesin|alat|barang|gudang|bagian|ruang|pintu|pipa|listrik|sampah|kotor|bersih|rusak|panas|dingin|mati|hidup|nyala|penuh|kosong|cepat|lambat|ganti|periksa|cek|masuk|keluar|selesai|sekarang|kemarin|coba|pakai|bawa|ambil|buang|perbaiki|kunci|minyak|oli|ya|kode|karyawan|nomor|nama|hasil|waktu|tempat|sedang|sendiri|punya|dapat|buat|lihat|tahu|kirim|terus|langsung|kembali|dulu|nanti|tadi|dari|pada|kalian|kena|tetap|pake|depan|belakang|segera|mobil|motor|panggil|jemput|antar|ingat|kamar|badan|suhu|minum|makan|tidur|obat|berobat|klinik|pabrik|masker|cuaca|musim|derajat|kipas|angin|hangat|libur|teman|uang|gaji|bos|atasan|yg|sdh|dgn|utk|tdk|blm|jgn|udh|aja|bgt|baik|siap|maaf|mandi|popok|susu|bubur|suap|kakek|nenek|opa|oma|duduk|bangun|jatuh|pelan|hati|cuci|sapu|kursi|roda|infus|perawat|dokter|rumah)\b/gi) || []
  ).length;

  // 印尼文構詞前綴。英文偶爾會撞到（terminal、mention、pending），
  // 所以下面用「印尼文證據必須多於英文證據」來把這類情況排除。
  const idMorphHits = (
    cleaned.match(/\b(ter|ber|meng|meny|mem|men|peng|pem|pen)[a-z]{4,}\b/gi) || []
  ).length;

  const idSuffixHits = (
    cleaned.match(/\b[a-z]{3,}(nya|kan|lah|pun)\b/gi) || []
  ).length;

  // 英文證據。印尼文不使用這些詞，因此不會誤傷正確的印尼文句子。
  const enHits = (
    cleaned.match(/\b(the|is|are|was|were|please|this|that|these|those|will|would|should|have|has|had|been|with|and|for|you|your|we|our|they|their|not|there|here|because|when|which|from|about|after|before|need|make|check|of|to|in|on|at|it|as|by|be|an|do|does|did|can|could|may|must|all|any|some|more|than|then|only|but|also|now|today|tomorrow|please|my|me|him|her|his|she|he)\b/gi) || []
  ).length;

  const idScore = idKeywordHits + idMorphHits + idSuffixHits;

  if (chineseLen >= 1 && foreignLen === 0) return "zh-TW";
  if (chineseRatio >= 0.45 && chineseLen >= 1) return "zh-TW";

  if (idScore >= 2 && idScore > enHits) {
    return "id";
  }

  if (latinLen === 0) return "en";
  if (chineseLen >= 1) return "zh-TW";

  /*
    短訊息放寬到「一個證據就夠」。

    群組裡最高頻的訊息就是「Sudah」「Baik」「Siap」「Ya」這種單詞回覆 ——
    而單詞訊息永遠湊不到兩個證據，等於這一類全部漏判成英文。
    漏判的後果不是少翻一次，是**印尼文又被翻成印尼文回貼一次**
    （目標語言沒有排除掉來源語言），群組裡會看到「🇮🇩：Sudah.」
    或「🇮🇩：（翻譯失敗或逾時）」—— 後面那個特別誤導，看起來像 OpenAI 掛了，
    其實是輸出驗證抓到「譯文跟原文一模一樣」。

    三個詞以內、而且完全沒有英文證據才放行。英文的單詞回覆
    （Yes、Thanks、Done、Noted）本來就不在印尼文詞表裡，不會互相誤傷。

    位置刻意放在中文判斷「之後」—— 這點與 BOT2 不同，是有意的。
    BOT2 放在前面，於是「收到 ya」這種中印混寫的短句會被判成印尼文，
    印尼文就被排除在目標語言外，印尼籍同仁反而收不到。
    走到這一行時已經確定整句沒有中文，不會有這個問題。
  */
  const wordCount = cleaned.split(/\s+/).filter(Boolean).length;
  if (idScore >= 1 && enHits === 0 && wordCount <= 3) return "id";

  /*
    走到這裡的訊息都是「純拉丁字母、關鍵字證據不足」—— 也就是
    印尼文和英文分不出來的那一塊，先前全部預設成 en，
    印尼文原文因此又被翻成印尼文回貼一次。

    這裡交給 franc 的三元組統計裁決。只用在這一步，是因為量測過：
    中文、泰文、越南文用字元範圍判斷本來就 100% 正確，
    而 franc 反而會把「沒事」「Ok ạ」這種短字串判錯。
    讓它只做 id / en 這一題，剛好補在現行方法最弱的地方。

    太短的字串三元組不可靠，維持原本的 en；
    franc 不確定（und）時也維持原本的 en，行為只會變好不會變壞。
  */
  const latinOnly = cleaned.replace(/[^A-Za-z\s]/g, " ").replace(/\s+/g, " ").trim();

  /*
    三道門檻，少一道都會出事（都是實測出來的）：

    1. idScore >= 1 ——「Keep your body temperature stable」一個印尼文詞都沒有，
       不該只因為三元組像印尼文就被判成印尼文。

    2. 長度 >= 12 —— 太短的字串三元組統計不可靠。

    3. 領先第二名 >= 0.3 —— 這道最關鍵。實測分數：
         「Keep your body temperature stable」 ind 1.000 / eng 0.993 → 幾乎平手，不可信
         「Mobil sdh di depan segera keluar」  ind 1.000 / eng 0.253 → 差距懸殊，可信
       只看「誰第一」會把前者judge成印尼文。

    only 裡要放 vie：不打聲調的越南文（「Xe di truoc nha may」）拉丁字母
    長相很像印尼文，不給 franc 越南文這個選項，它只能在 ind / eng 裡挑，
    必定挑成 ind。

    判錯的方向也要挑：誤判成 id 會「跳過印尼文」，印尼籍移工就收不到訊息；
    誤判成 en 只是多翻一次，沒人漏接。所以寧可保守退回 en。
  */
  if (idScore >= 1 && latinOnly.replace(/\s/g, "").length >= 12) {
    try {
      const ranked = francAll(latinOnly, { only: ["ind", "eng", "vie"], minLength: 10 });
      const [top, second] = ranked;
      if (top?.[0] === "ind" && top[1] - (second?.[1] ?? 0) >= 0.3) {
        return "id";
      }
    } catch (e) {
      // franc 失敗不該讓整則訊息處理中斷，退回原本的判斷
      console.error("franc 判斷失敗：", e.message);
    }
  }

  return "en";
}



function isPureChineseMessage(text = "") {
  const cleaned = normalizeTextForLangDetect(text);
  if (!cleaned) return false;

  const compact = cleaned.replace(/\s+/g, "");
  if (!compact) return false;

  const chineseLen = (compact.match(/[\u4e00-\u9fff]/g) || []).length;
  const thaiLen = (compact.match(/[\u0E00-\u0E7F]/g) || []).length;
  const viCharLen = (compact.match(/[\u0102-\u01B0\u1EA0-\u1EF9]/g) || []).length;
  const latinLen = (compact.match(/[a-zA-Z]/g) || []).length;
  const foreignLen = thaiLen + viCharLen + latinLen;
  const chineseRatio = chineseLen / (compact.length || 1);
  return chineseLen >= 1 && chineseRatio >= 0.6 && foreignLen === 0
;
}

function extractMentionsFromLineMessage(message) {
  const originalText = String(message?.text ?? "");
  const mentionees = message?.mention?.mentionees;

  if (!Array.isArray(mentionees) || mentionees.length === 0) {
    return {
      masked: originalText,
      segments: [],
      hasOfficialMentionData: false,
    };
  }

  const normalized = mentionees
    .map((m) => {
      const start = Number(m.index);
      const length = Number(m.length);
      const end = start + length;

      if (
        !Number.isInteger(start) ||
        !Number.isInteger(length) ||
        start < 0 ||
        length <= 0 ||
        end > originalText.length
      ) {
        return null;
      }

      return {
        ...m,
        start,
        end,
        mentionText: originalText.slice(start, end),
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.start - b.start);

  if (normalized.length === 0) {
    console.warn("Invalid LINE mention metadata:", JSON.stringify(mentionees));
    return {
      masked: originalText,
      segments: [],
      hasOfficialMentionData: false,
    };
  }

  let masked = originalText;
  const segments = normalized.map((m, i) => ({
    key: `__MENTION_${i}__`,
    text: m.mentionText,
    index: m.start,
  }));

  for (let i = normalized.length - 1; i >= 0; i--) {
    const m = normalized[i];
    const key = `__MENTION_${i}__`;
    masked = masked.slice(0, m.start) + key + masked.slice(m.end);
  }

  if (DEBUG_TRANSLATION) {
    console.log("RAW official mention:", JSON.stringify(message.mention));
    console.log("masked after official replace:", masked);
    console.log("segments:", JSON.stringify(segments));
  }

  return {
    masked,
    segments,
    hasOfficialMentionData: true,
  };
}
function restoreMentions(text, segments) {
  let restored = text;

  /*
    模型常常把相鄰佔位符之間的空格吃掉，
    「__MENTION_0__ __MENTION_1__」變成「__MENTION_0____MENTION_1__」，
    還原後三個名字會全部黏在一起（@803 아디 싹@สุริยะ...）。
    先把緊貼的佔位符補回一個空格。
  */
  restored = restored.replace(/(__MENTION_\d+__)(?=__MENTION_\d+__)/g, "$1 ");

  segments.forEach(seg => {
    // 佔位符是固定格式，用 split/join 比建 RegExp 快也更安全
    restored = restored.split(seg.key).join(seg.text);
  });

  return restored;
}

function isValidLineUserId(userId = "") {
  return /^U[\w-]{10,}$/.test(userId);
}
function getMonthKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  return `${y}${m}`;
}

function normalizeMonthKey(value) {
  const raw = String(value || "").trim();
  if (!raw) return getMonthKey();

  const compact = raw.replace(/-/g, "");
  if (/^\d{6}$/.test(compact)) return compact;

  return getMonthKey();
}

function toDateSafe(v) {
  if (!v) return null;
  if (typeof v.toDate === "function") return v.toDate();
  if (v instanceof Date) return v;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

const FALLBACK_SUBSCRIPTION_DEFAULTS = {
  trialDays: 14,
  trialMaxGroups: 2,
  trialMonthlyQuota: 300,

  paidPlan: "monthly",
  paidMonths: 1,
  paidMaxGroups: 5,
  paidMonthlyQuota: 3000,

  manualPlan: "custom",
  manualDays: 30,
  manualMaxGroups: 5,
  manualMonthlyQuota: 3000,
};

function toSafeInt(value, fallback, min = 0) {
  const num = Number(value);
  if (Number.isNaN(num)) return fallback;
  return Math.max(min, Math.floor(num));
}

function normalizeSubscriptionDefaults(raw = {}) {
  return {
    trialDays: toSafeInt(raw.trialDays, FALLBACK_SUBSCRIPTION_DEFAULTS.trialDays, 1),
    trialMaxGroups: toSafeInt(raw.trialMaxGroups, FALLBACK_SUBSCRIPTION_DEFAULTS.trialMaxGroups, 0),
    trialMonthlyQuota: toSafeInt(raw.trialMonthlyQuota, FALLBACK_SUBSCRIPTION_DEFAULTS.trialMonthlyQuota, 0),

    paidPlan: String(raw.paidPlan ?? FALLBACK_SUBSCRIPTION_DEFAULTS.paidPlan).trim() || "monthly",
    paidMonths: toSafeInt(raw.paidMonths, FALLBACK_SUBSCRIPTION_DEFAULTS.paidMonths, 1),
    paidMaxGroups: toSafeInt(raw.paidMaxGroups, FALLBACK_SUBSCRIPTION_DEFAULTS.paidMaxGroups, 0),
    paidMonthlyQuota: toSafeInt(raw.paidMonthlyQuota, FALLBACK_SUBSCRIPTION_DEFAULTS.paidMonthlyQuota, 0),

    manualPlan: String(raw.manualPlan ?? FALLBACK_SUBSCRIPTION_DEFAULTS.manualPlan).trim() || "custom",
    manualDays: toSafeInt(raw.manualDays, FALLBACK_SUBSCRIPTION_DEFAULTS.manualDays, 1),
    manualMaxGroups: toSafeInt(raw.manualMaxGroups, FALLBACK_SUBSCRIPTION_DEFAULTS.manualMaxGroups, 0),
    manualMonthlyQuota: toSafeInt(raw.manualMonthlyQuota, FALLBACK_SUBSCRIPTION_DEFAULTS.manualMonthlyQuota, 0),
  };
}

async function getSubscriptionDefaults() {
  const ref = db.collection("systemSettings").doc("subscriptionDefaults");
  const snap = await ref.get();

  const defaults = normalizeSubscriptionDefaults(snap.exists ? snap.data() : {});

  if (!snap.exists) {
    await ref.set(
      {
        ...defaults,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  }

  return defaults;
}

function normalizeSubscriptionStatus(value, fallback = SUBSCRIPTION_STATUS.INACTIVE) {
  const raw = String(value || "").trim().toUpperCase().replace(/[\s-]/g, "_");
  const map = {
    TRIAL: SUBSCRIPTION_STATUS.TRIAL,
    ACTIVE: SUBSCRIPTION_STATUS.ACTIVE,
    MANUALACTIVE: SUBSCRIPTION_STATUS.MANUAL_ACTIVE,
    MANUAL_ACTIVE: SUBSCRIPTION_STATUS.MANUAL_ACTIVE,
    INACTIVE: SUBSCRIPTION_STATUS.INACTIVE,
    PAYMENTFAILED: SUBSCRIPTION_STATUS.PAYMENT_FAILED,
    PAYMENT_FAILED: SUBSCRIPTION_STATUS.PAYMENT_FAILED,
  };
  return map[raw] || fallback;
}

function normalizeManualOverride(value, fallback = MANUAL_OVERRIDE.NONE) {
  const raw = String(value || "").trim().toUpperCase().replace(/[\s-]/g, "_");
  const map = {
    NONE: MANUAL_OVERRIDE.NONE,
    FORCEACTIVE: MANUAL_OVERRIDE.FORCE_ACTIVE,
    FORCE_ACTIVE: MANUAL_OVERRIDE.FORCE_ACTIVE,
    FORCEINACTIVE: MANUAL_OVERRIDE.FORCE_INACTIVE,
    FORCE_INACTIVE: MANUAL_OVERRIDE.FORCE_INACTIVE,
  };
  return map[raw] || fallback;
}

function normalizeManualAction(value) {
  const raw = String(value || "").trim().toLowerCase().replace(/[\s-]/g, "_");
  const map = {
    activate: "activate",
    deactivate: "deactivate",
    forceactive: "force_active",
    force_active: "force_active",
    forceinactive: "force_inactive",
    force_inactive: "force_inactive",
    clearoverride: "clear_override",
    clear_override: "clear_override",
  };
  return map[raw] || raw;
}

function parseOptionalDateInput(value, fallback = undefined) {
  if (value === undefined) return fallback;
  if (value === "" || value === null) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? fallback : d;
}

async function getSubscriptionByUserId(userId) {
  if (!userId) return null;
  const doc = await db.collection("userSubscriptions").doc(userId).get();
  return doc.exists ? doc.data() : null;
}

async function getMonthlyUsage(userId, monthKey = getMonthKey(), { useCache = false } = {}) {
  const normalizedMonthKey = normalizeMonthKey(monthKey);
  const id = `${userId}_${normalizedMonthKey}`;

  if (useCache && usageCache.has(id)) {
    return usageCache.get(id);
  }

  const doc = await db.collection("usageMonthly").doc(id).get();

  const data = doc.exists
    ? doc.data()
    : {
        userId,
        monthKey: normalizedMonthKey,
        translationCount: 0,
        charCount: 0,
      };

  if (useCache) usageCache.set(id, data);
  return data;
}

async function incrementMonthlyUsage(userId, translationCount = 1, charCount = 0) {
  if (!userId) return;
  const monthKey = getMonthKey();
  const ref = db.collection("usageMonthly").doc(`${userId}_${monthKey}`);

  // 寫入後讓快取失效，避免額度判斷讀到過期數字
  usageCache.delete(`${userId}_${monthKey}`);

  await ref.set(
    {
      userId,
      monthKey,
      translationCount: admin.firestore.FieldValue.increment(translationCount),
      charCount: admin.firestore.FieldValue.increment(charCount),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    },
    { merge: true }
  );

  usageCache.delete(`${userId}_${monthKey}`);
}

async function countGroupsByInviter(userId) {
  if (!userId) return 0;
  const snap = await db.collection("groupInviters").where("userId", "==", userId).get();
  return snap.size;
}

function invalidateSubscriptionCache(userId) {
  if (userId) subscriptionCache.delete(userId);
}

async function ensureSubscriptionDoc(userId, { useCache = false } = {}) {
  if (!userId) return null;

  if (useCache && subscriptionCache.has(userId)) {
    return subscriptionCache.get(userId);
  }

  const ref = db.collection("userSubscriptions").doc(userId);
  const doc = await ref.get();
  if (doc.exists) {
    if (useCache) subscriptionCache.set(userId, doc.data());
    return doc.data();
  }

  const defaults = await getSubscriptionDefaults();
  const now = new Date();
  const trialEnd = new Date(now);
  trialEnd.setDate(trialEnd.getDate() + defaults.trialDays);

  const initData = {
    userId,
    status: SUBSCRIPTION_STATUS.TRIAL,
    plan: "trial",
    trialEndsAt: trialEnd,
    currentPeriodEnd: null,
    maxGroups: defaults.trialMaxGroups,
    monthlyQuota: defaults.trialMonthlyQuota,
    usedQuota: 0,
    manualOverride: MANUAL_OVERRIDE.NONE,
    manualReason: "",
    lastPaymentStatus: "",
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  };

  await ref.set(initData, { merge: true });
  subscriptionCache.set(userId, initData);
  return initData;
}
async function getBoundGroupsByInviter(userId) {
  if (!userId) return [];
  const snap = await db
    .collection("groupInviters")
    .where("userId", "==", userId)
    .get();

  return snap.docs.map(doc => ({
    gid: doc.id,
    ...doc.data(),
  }));
}

async function canBindGroupToInviter(userId, gid) {
  const sub = await ensureSubscriptionDoc(userId);
  const maxGroups = Number(sub?.maxGroups || 0);

  if (maxGroups <= 0) {
    return { ok: true, sub };
  }

  const groups = await getBoundGroupsByInviter(userId);
  const alreadyBound = groups.some(x => x.gid === gid);

  if (alreadyBound) {
    return { ok: true, sub, alreadyBound: true };
  }

  if (groups.length >= maxGroups) {
    return {
      ok: false,
      code: "BIND_GROUP_LIMIT",
      sub,
      message: `此授權最多只能綁定 ${maxGroups} 個群組，請先移除舊群組或升級方案。`,
    };
  }

  return { ok: true, sub };
}

async function canUseGroup(gid) {
  const inviterUserId = groupInviter.get(gid);
  if (!gid || !inviterUserId) {
    return { ok: false, code: "NO_INVITER", message: "此群組尚未綁定授權者。" };
  }

  // 這個函式每則訊息都會跑，訂閱狀態與用量都走短 TTL 快取，
  // 避免每則訊息固定兩次 Firestore read。
  const sub = await ensureSubscriptionDoc(inviterUserId, { useCache: true });
  const now = new Date();

  if (sub.manualOverride === MANUAL_OVERRIDE.FORCE_INACTIVE) {
    return {
      ok: false,
      code: "FORCE_INACTIVE",
      inviterUserId,
      sub,
      message: "此授權已被後台手動停用。"
    };
  }

  if (sub.manualOverride === MANUAL_OVERRIDE.FORCE_ACTIVE) {
    return { ok: true, code: "FORCE_ACTIVE", inviterUserId, sub };
  }

  const usage = await getMonthlyUsage(inviterUserId, getMonthKey(), { useCache: true });

  if (sub.monthlyQuota > 0 && (usage.translationCount || 0) >= sub.monthlyQuota) {
    return {
      ok: false,
      code: "QUOTA_EXCEEDED",
      inviterUserId,
      sub,
      usage,
      message: `本月額度已用完（${sub.monthlyQuota}）。`,
    };
  }

  if (sub.status === SUBSCRIPTION_STATUS.TRIAL) {
    const trialEndsAt = toDateSafe(sub.trialEndsAt);
    if (trialEndsAt && trialEndsAt >= now) {
      return { ok: true, code: "TRIAL_OK", inviterUserId, sub, usage };
    }
    return {
      ok: false,
      code: "TRIAL_EXPIRED",
      inviterUserId,
      sub,
      usage,
      message: "試用已到期，請完成付款。"
    };
  }

  if (
    sub.status === SUBSCRIPTION_STATUS.ACTIVE ||
    sub.status === SUBSCRIPTION_STATUS.MANUAL_ACTIVE
  ) {
    const currentPeriodEnd = toDateSafe(sub.currentPeriodEnd);
    if (!currentPeriodEnd || currentPeriodEnd >= now) {
      return { ok: true, code: "ACTIVE_OK", inviterUserId, sub, usage };
    }
    return {
      ok: false,
      code: "SUB_EXPIRED",
      inviterUserId,
      sub,
      usage,
      message: "訂閱已到期。"
    };
  }

  if (sub.status === SUBSCRIPTION_STATUS.PAYMENT_FAILED) {
    return {
      ok: false,
      code: "PAYMENT_FAILED",
      inviterUserId,
      sub,
      usage,
      message: "付款失敗，已停用服務。"
    };
  }

  return {
    ok: false,
    code: "INACTIVE",
    inviterUserId,
    sub,
    usage,
    message: "尚未開通訂閱。"
  };
}


async function activatePaidSubscription(userId, options = {}) {
  const defaults = await getSubscriptionDefaults();

  const plan = String(options.plan ?? defaults.paidPlan).trim() || defaults.paidPlan;
  const months = toSafeInt(options.months, defaults.paidMonths, 1);
  const maxGroups = toSafeInt(options.maxGroups, defaults.paidMaxGroups, 0);
  const monthlyQuota = toSafeInt(options.monthlyQuota, defaults.paidMonthlyQuota, 0);

  const ref = db.collection("userSubscriptions").doc(userId);
  const snap = await ref.get();
  const current = snap.exists ? snap.data() : null;

  const now = new Date();
  const currentEnd = toDateSafe(current?.currentPeriodEnd);
  const baseDate = currentEnd && currentEnd > now ? currentEnd : now;

  const end = new Date(baseDate);
  end.setMonth(end.getMonth() + months);

  const payload = {
    userId,
    status: SUBSCRIPTION_STATUS.ACTIVE,
    plan,
    currentPeriodEnd: end,
    maxGroups,
    monthlyQuota,
    manualOverride: MANUAL_OVERRIDE.NONE,
    manualReason: "",
    lastPaymentStatus: "paid",
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  };

  if (!snap.exists) {
    payload.createdAt = admin.firestore.FieldValue.serverTimestamp();
  }

  await ref.set(payload, { merge: true });
  invalidateSubscriptionCache(userId);
}

async function markPaymentFailed(userId) {
  const ref = db.collection("userSubscriptions").doc(userId);
  const snap = await ref.get();
  const current = snap.exists ? snap.data() : null;

  const isManualProtected =
    current?.status === SUBSCRIPTION_STATUS.MANUAL_ACTIVE ||
    current?.manualOverride === MANUAL_OVERRIDE.FORCE_ACTIVE;

  if (isManualProtected) {
    await ref.set(
      {
        userId,
        lastPaymentStatus: "failed",
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    invalidateSubscriptionCache(userId);
    return;
  }

  await ref.set(
    {
      userId,
      status: SUBSCRIPTION_STATUS.PAYMENT_FAILED,
      lastPaymentStatus: "failed",
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
  invalidateSubscriptionCache(userId);
}


/*
  已加入但尚未完成設定的群組。

  sendMenu 不寫入任何資料，真正把群組登記進來的是 ensureInviterIfMissing，
  而那要等到有人按下語言按鈕或輸入 !設定 才會觸發。
  所以客戶把機器人加進群組卻沒人去設定時，後台完全看不到這個群組存在，
  也就無從得知該去追蹤。這裡在 join 當下就記一筆。
*/
const joinedGroups = new Map(); // gid -> { groupName, joinedAt }

async function loadJoinedGroups() {
  const snapshot = await db.collection("joinedGroups").get();
  snapshot.forEach(doc => joinedGroups.set(doc.id, doc.data()));
  console.log(`✅ 已載入 ${joinedGroups.size} 筆入群紀錄`);
}

async function recordGroupJoin(gid) {
  if (!gid) return;

  /*
    群組名稱要趁現在抓 —— 機器人此刻確定還在群組裡。
    抓不到不影響記錄，後台顯示 gid 即可。
  */
  let groupName = null;
  try {
    const summary = await getGroupSummaryCached(gid);
    groupName = summary?.groupName || null;
  } catch {
    // 忽略
  }

  const payload = { groupName, joinedAt: new Date().toISOString() };
  joinedGroups.set(gid, payload);

  try {
    await db.collection("joinedGroups").doc(gid).set(
      { ...payload, updatedAt: admin.firestore.FieldValue.serverTimestamp() },
      { merge: true }
    );
  } catch (e) {
    console.error("記錄入群失敗:", gid, e.message);
  }
}

function getAllKnownGroupIds() {
  return [...new Set([
    ...groupLang.keys(),
    ...groupInviter.keys(),
    ...groupIndustry.keys(),
    ...joinedGroups.keys()
  ])].sort();
}

function isAuthorizedOperator(gid, uid) {
  const inviter = groupInviter.get(gid);
  if (!inviter) return true;
  return inviter === uid;
}

// ✅ Step 3: ensureInviterIfMissing 加入封鎖檢查
async function ensureInviterIfMissing(gid, uid) {
  if (!gid || !uid) {
    return { ok: false, message: "缺少 gid 或 uid" };
  }

  // 機器人曾退出或被踢出的群組，不重建設定
  if (deletedGroups.has(gid)) {
    return {
      ok: false,
      code: "GROUP_DELETED",
      message: i18n["zh-TW"].groupBlocked
    };
  }

  let inviter = groupInviter.get(gid);
  if (inviter) {
    return { ok: true, inviter, alreadyBound: true };
  }

  const bindCheck = await canBindGroupToInviter(uid, gid);
  if (!bindCheck.ok) {
    return bindCheck;
  }

  groupInviter.set(gid, uid);
  await saveInviterForGroup(gid, {
    boundAt: admin.firestore.FieldValue.serverTimestamp(),
    createdBy: uid,
  });

  return { ok: true, inviter: uid };
}


async function getGroupMemberDisplayName(gid, uid) {
  if (!gid || !uid) return uid || "未知使用者";

  const cacheKey = `${gid}:${uid}`;
  const cached = displayNameCache.get(cacheKey);
  if (cached) return cached;

  try {
    const profile = await client.getGroupMemberProfile(gid, uid);
    const name = profile.displayName || uid;
    displayNameCache.set(cacheKey, name);
    return name;
  } catch {
    return uid;
  }
}

async function getGroupSummaryCached(gid) {
  if (!gid) return null;
  if (groupSummaryCache.has(gid)) return groupSummaryCache.get(gid);

  const result = { groupName: null, memberCount: null };

  try {
    const summary = await client.getGroupSummary(gid);
    result.groupName = summary?.groupName || null;
  } catch (e) {
    console.warn("取得群組名稱失敗:", gid, e.message);
  }

  try {
    const countRes = await client.getGroupMembersCount(gid);
    result.memberCount = countRes?.count ?? null;
  } catch (e) {
    console.warn("取得群組人數失敗:", gid, e.message);
  }

  groupSummaryCache.set(gid, result);
  return result;
}
async function getUserDisplayNameByUserId(userId) {
  if (!userId) return null;

  try {
    const snap = await db
      .collection("groupInviters")
      .where("userId", "==", userId)
      .limit(1)
      .get();

    if (snap.empty) return null;

    const gid = snap.docs[0].id;
    return await getGroupMemberDisplayName(gid, userId);
  } catch {
    return null;
  }
}

async function safeReply(replyToken, text) {
  if (!replyToken) {
    console.error("❌ 無 replyToken，略過回覆");
    return false;
  }

  try {
    await client.replyMessage(replyToken, {
      type: "text",
      text
    });
    return true;
  } catch (e) {
    console.error(
      "❌ LINE Reply 失敗，不改用 Push：",
      e.response?.data || e.message
    );
    return false;
  }
}
/*
  quoteToken 讓回覆在群組裡直接掛在原訊息下方，顯示引用區塊。

  它跟 replyToken 是兩回事：
    replyToken 很短命、一次性，決定「用 reply 還是 push 送」
    quoteToken 永不過期、可重複使用，決定「要不要顯示引用」

  這個差異很關鍵。翻譯是背景跑的，主模型加 fallback 可能花掉數十秒，
  replyToken 常常已經失效而改走 push —— 但 quoteToken 不受影響，
  push 出去的訊息一樣看得到引用，視覺關聯不會斷掉。

  限制：只有 text 與 sticker 訊息能帶 quoteToken，Flex 不支援。
*/
function buildTextMessage(text, quoteToken) {
  const msg = { type: "text", text };
  if (quoteToken) msg.quoteToken = quoteToken;
  return msg;
}

async function safeReplyOrPush(replyToken, gid, text, quoteToken = null) {
  if (replyToken) {
    try {
      await client.replyMessage(replyToken, buildTextMessage(text, quoteToken));
      return true;
    } catch (e) {
      console.error(
        ALLOW_PUSH ? "LINE Reply 失敗，改用 Push：" : "LINE Reply 失敗：",
        e.response?.data || e.message
      );
    }
  }

  if (!gid) {
    console.error("safeReplyOrPush 缺少 gid");
    return false;
  }
  if (!ALLOW_PUSH) {
    // 多半是處理超過一分鐘、reply token 過期了。不改用 push（會扣額度）
    console.warn("⏱️ reply 沒送出去，依設定不改用 push：", gid);
    return false;
  }

  try {
    await linePush(gid, buildTextMessage(text, quoteToken), "reply 失敗補送");
    return true;
  } catch (e) {
    console.error(
      "LINE Push 失敗：",
      e.response?.data || e.message
    );
    return false;
  }
}
// LINE 文字訊息上限 5000 字元，留一點安全邊界。
// 超過上限時整則 API 呼叫會失敗，翻譯就整個消失。
const LINE_TEXT_LIMIT = 4800;

function splitTextForLine(text, limit = LINE_TEXT_LIMIT) {
  if (text.length <= limit) return [text];

  const chunks = [];
  let buffer = "";

  for (const line of text.split("\n")) {
    // 單行本身就超長，硬切
    if (line.length > limit) {
      if (buffer) {
        chunks.push(buffer);
        buffer = "";
      }
      for (let i = 0; i < line.length; i += limit) {
        chunks.push(line.slice(i, i + limit));
      }
      continue;
    }

    if (buffer.length + line.length + 1 > limit) {
      chunks.push(buffer);
      buffer = line;
    } else {
      buffer = buffer ? `${buffer}\n${line}` : line;
    }
  }

  if (buffer) chunks.push(buffer);
  return chunks;
}

async function sendLongText(replyToken, gid, text, quoteToken = null) {
  const chunks = splitTextForLine(text);
  if (chunks.length === 1) return safeReplyOrPush(replyToken, gid, chunks[0], quoteToken);

  /*
    超長的分成好幾則，一次 reply 送完（一次最多 5 則）。
    以前第二則以後用 push 補，每一則都要扣「群組人數」那麼多的額度。
    只有第一則帶引用；每一則都掛一個相同的引用區塊會很吵。
  */
  const msgs = chunks.slice(0, 5).map((c, i) => buildTextMessage(c, i === 0 ? quoteToken : null));
  if (chunks.length > 5) {
    msgs[4] = buildTextMessage(`${chunks[4].slice(0, LINE_TEXT_LIMIT - 40)}\n\n（太長了，後面省略）`);
  }
  try {
    await client.replyMessage(replyToken, msgs);
    return true;
  } catch (e) {
    console.error("LINE Reply（多則）失敗：", e.response?.data || e.message);
    return false;
  }
}

async function loadLang() {
  const snapshot = await db.collection("groupLanguages").get();
  snapshot.forEach(doc => {
    const langs = Array.isArray(doc.data().langs) ? doc.data().langs : [];
    groupLang.set(doc.id, new Set(langs));
  });
}

async function loadInviter() {
  const snapshot = await db.collection("groupInviters").get();
  snapshot.forEach(doc => {
    const userId = doc.data().userId;
    if (userId) groupInviter.set(doc.id, userId);
  });
}

async function loadIndustry() {
  const snapshot = await db.collection("groupIndustries").get();
  snapshot.forEach(doc => {
    const industry = doc.data().industry;
    if (industry) groupIndustry.set(doc.id, industry);
  });
}

let industryContextMap = new Map(); // name → promptContext

async function loadIndustryMaster({ force = false } = {}) {
  // 後台多支 API 都會呼叫這支，沒有節流的話等於每次請求都重讀整個 collection
  if (!force && Date.now() - industryMasterLoadedAt < INDUSTRY_MASTER_TTL) {
    return;
  }

  const snapshot = await db.collection("systemIndustries").get();
  industryMasterLoadedAt = Date.now();
  industryMasterDocs = snapshot.docs.map(doc => ({
    id: doc.id,
    ...doc.data()
  }));
  // 同步更新 context map
  industryContextMap.clear();
  industryMasterDocs.forEach(doc => {
    if (doc.name && doc.promptContext) {
      industryContextMap.set(doc.name, doc.promptContext);
    }
  });
}

/* ───────────────────────── 客戶公司主檔 ───────────────────────── */

/** Firestore 文件 ID 只能用安全字元，代碼可能長得像 E09-1 */
function companyDocId(code) {
  return String(code || "").trim().replace(/[^\w-]/g, "_").slice(0, 60);
}

async function loadCompanyMaster({ force = false } = {}) {
  if (!force && Date.now() - companyMasterLoadedAt < COMPANY_MASTER_TTL) return;
  const snapshot = await db.collection("companies").get();
  companyMasterLoadedAt = Date.now();
  companyMasterDocs = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
}

/** 正規化：全形轉半形、去空白、英文大寫，讓「ＣＦ」「cf 」「CF」都對得起來 */
function normalizeCompanyKey(s) {
  return String(s || "").normalize("NFKC").replace(/\s+/g, "").toUpperCase();
}

/**
 * 從訊息裡抓到的公司字串（通常是簡稱）找出該筆客戶資料。
 *
 * 比對順序：簡稱 → 代碼 → 全名 → 包含。前三種是精準比對，
 * 只有都落空才做包含比對；包含比對命中多筆時不猜，回 ambiguous
 * 讓呼叫端去問人 —— 通知書上印錯公司比印不出來嚴重得多。
 * 例：「揚恩」會同時命中中山廠、大雅廠、901廠，這種就得問。
 */
function resolveCompany(input) {
  const key = normalizeCompanyKey(input);
  if (!key) return { item: null, ambiguous: [] };

  const enabled = companyMasterDocs.filter(x => x.enabled !== false);
  for (const field of ["short", "code", "fullName"]) {
    const hits = enabled.filter(x => normalizeCompanyKey(x[field]) === key);
    if (hits.length === 1) return { item: hits[0], ambiguous: [] };
    if (hits.length > 1) return { item: null, ambiguous: hits };
  }

  const loose = enabled.filter(x =>
    [x.short, x.code, x.fullName].some(v => {
      const n = normalizeCompanyKey(v);
      return n && (n.includes(key) || key.includes(n));
    })
  );
  if (loose.length === 1) return { item: loose[0], ambiguous: [] };
  return { item: null, ambiguous: loose };
}

/** 把後台表單／匯入進來的一筆資料整理成固定欄位，順便擋掉空白列 */
function normalizeCompanyInput(raw) {
  const pick = (...keys) => {
    for (const k of keys) {
      const v = raw?.[k];
      if (v !== undefined && v !== null && String(v).trim()) {
        return String(v).normalize("NFKC").replace(/ /g, " ").trim().slice(0, 120);
      }
    }
    return "";
  };
  const item = {
    code:     pick("code", "代碼", "編號"),
    short:    pick("short", "簡稱", "雇主簡稱", "雇主"),
    fullName: pick("fullName", "全名", "公司全名", "公司名稱"),
    address:  pick("address", "工作地址", "地址"),
    owner:    pick("owner", "負責人"),
    tel:      pick("tel", "聯絡電話", "電話"),
    fax:      pick("fax", "傳真電話", "傳真")
  };
  if (!item.code && !item.short && !item.fullName) return null;
  return item;
}

// ✅ Step 2: 載入已封鎖的群組 ID
async function loadDeletedGroups() {
  const snapshot = await db.collection("deletedGroups").get();
  snapshot.forEach(doc => deletedGroups.add(doc.id));
  console.log(`✅ 已載入 ${deletedGroups.size} 個封鎖群組`);
}

async function saveLangForGroup(gid) {
  const ref = db.collection("groupLanguages").doc(gid);
  const set = groupLang.get(gid) || new Set();
  if (set.size > 0) {
    await ref.set({ langs: [...set] }, { merge: true });
  } else {
    await ref.delete().catch(() => {});
  }
}

async function saveInviterForGroup(gid, extra = {}) {
  const ref = db.collection("groupInviters").doc(gid);
  const userId = groupInviter.get(gid);

  if (userId) {
    await ref.set(
      {
        userId,
        ...extra,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  } else {
    await ref.delete().catch(() => {});
  }
}

async function saveIndustryForGroup(gid) {
  const ref = db.collection("groupIndustries").doc(gid);
  const industry = groupIndustry.get(gid);
  if (industry) {
    await ref.set({ industry }, { merge: true });
  } else {
    await ref.delete().catch(() => {});
  }
}

// ✅ Step 3 (deleteGroupSettings): 退群時寫入 deletedGroups
/*
  清除群組設定。

  blocklist = true  → 同時寫入永久封鎖清單（後台手動刪除用）
  blocklist = false → 只清設定，之後重新邀入可以照常重新設定（退群用）

  為什麼退群預設不封鎖：
  額度是記在「邀請人的 userId」(usageMonthly/{userId}_{monthKey})，
  不是記在群組上；maxGroups 也是算邀請人名下的群組數。
  所以「踢掉機器人再邀回來」並不會重置任何額度 —— 封鎖清單在這裡
  防不到任何濫用，只會在工廠群組改組、有人誤踢機器人時，
  讓客戶重邀後收到「此群組先前已停用翻譯服務」而完全無法使用。
*/
async function deleteGroupSettings(gid, { blocklist = true, reason = "" } = {}) {
  /*
    群組名稱必須在「bot 還在群組裡」的此刻就記下來。
    一旦退群，就無法再向 LINE API 查詢群組資訊，
    事後補查一定失敗，後台封鎖清單就只剩一串看不懂的 gid。
  */
  let groupName = null;
  try {
    const summary = await getGroupSummaryCached(gid);
    groupName = summary?.groupName || null;
  } catch {
    // 已退群或 API 失敗都不該影響流程，名稱留空即可
  }
  if (!groupName) groupName = joinedGroups.get(gid)?.groupName || null;

  const inviterUserId = groupInviter.get(gid) || null;

  const writes = [
    db.collection("groupLanguages").doc(gid).delete(),
    db.collection("groupInviters").doc(gid).delete(),
    db.collection("groupIndustries").doc(gid).delete()
  ];

  if (blocklist) {
    writes.push(
      db.collection("deletedGroups").doc(gid).set({
        groupName,
        inviterUserId,
        reason: reason || null,
        deletedAt: admin.firestore.FieldValue.serverTimestamp()
      })
    );
  }

  await Promise.allSettled(writes);

  groupLang.delete(gid);
  groupInviter.delete(gid);
  groupIndustry.delete(gid);
  groupSummaryCache.delete(gid);

  /*
    行程記錄跟著一起清掉。

    機器人被移出群組之後還留著那個群組移工的班機、出境日期，是不該留的資料；
    而且重新邀入時會冒出一堆舊紀錄，看起來像沒清乾淨。

    代價是誤踢會連同累積的行程一起消失，而那些日期是重建不回來的。
    真的在意的話，把這段拿掉改成只在後台手動刪除 —— 但預設選「清乾淨」，
    因為留著別人家的移工行程資料，問題比較大。
  */
  groupSchedules.delete(gid);
  db.collection("groupSchedules").doc(gid).delete()
    .catch(e => console.error("清除行程記錄失敗:", gid, e.message));

  /*
    通知書連結一起作廢。理由比行程記錄更硬：那些連結是公開網址，
    內容有移工姓名、護照英文名、班機和雇主全名。機器人都已經不在群組了，
    連結還能點開等於把別人家的個資繼續掛在網路上。
  */
  purgeGroupNotices(gid)
    .catch(e => console.error("清除通知書連結失敗:", gid, e.message));

  if (blocklist) {
    deletedGroups.add(gid);
    joinedGroups.delete(gid);
    db.collection("joinedGroups").doc(gid).delete()
      .catch(e => console.error("清除入群紀錄失敗:", gid, e.message));
  }
  /*
    沒封鎖的情況保留 joinedGroups —— 後台還看得到這個群存在過，
    狀態會顯示「未設定」，重邀後也不必重新登記。
  */
}

async function addAdminLog(action, detail, actor = "admin", extra = {}) {
  try {
    await db.collection("adminLogs").add({
      action,
      detail,
      actor,
      extra,
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });
  } catch (e) {
    console.error("admin log 寫入失敗:", e.message);
  }
}
function buildTranslationPrompt(targetLang, industry, forceStrict = false) {
  const langLabel = SUPPORTED_LANGS[targetLang] || targetLang;

  const industryDoc = industry
    ? industryMasterDocs.find(x => x.name === industry)
    : null;

  const industryContext =
    industryDoc?.promptContext ||
    (industry
      ? `工作類型：${industry}。僅在原文明確涉及此領域時，使用常用、清楚的術語。`
      : "");

  /*
    人名規則。

    原本第 6 條只列公司名、廠區名、產品名，人名不在清單裡，
    措辭又是「可以原樣保留」——是允許而非規定，
    結果同一則加班名單，越南文保留漢字、印尼文轉成拼音，兩種做法。

    轉寫方式分兩派，這裡刻意依語言而不同：

    - 越南文用漢越音（Hán-Việt）。實測 Luna 本來就會這樣輸出
      （林勇助 → Lâm Dũng Trợ、李明通 → Lý Minh Thông），
      而且漢越音是「一個漢字固定對一個音節」的標準對照，
      李永遠是 Lý、明永遠是 Minh，天生穩定。
      加班名單靠名字認人，拼法飄動比念不準更危險，
      所以穩定性優先，也符合越南處理中文姓名的慣例。

    - 泰文、印尼文、英文沒有這種漢字讀音系統，
      只能依華語發音用該語言的文字轉寫。
  */
  // 公司名／廠區名的音譯範例。必須跟人名一樣分語言，
  // 否則泰文句子裡會夾著「Zhuang Xi」這種泰籍員工念不出來的拉丁拼寫。
  const orgExamples = {
    vi: "米多力 → Mễ Đa Lực、庒西 → Trang Tây、褒忠 → Bảo Trung",
    id: "米多力 → Mi Duo Li、庒西 → Cuang Si",
    th: "米多力 → หมี่ ตัว ลี่、庒西 → จวง ซี",
    en: "米多力 → Mi Duo Li、庒西 → Zhuang Xi"
  };

  const nameExamples = {
    vi: "林勇助 → Lâm Dũng Trợ、李明通 → Lý Minh Thông、阿凱 → A Khải、宜丸 → Nghi Hoàn",
    id: "阿安 → A An、阿凱 → A Khai、阿力 → A Li、宜丸 → I Wan",
    th: "阿安 → อา อาน、阿凱 → อา ไค、阿力 → อา ลี่、宜丸 → อี้ หวาน",
    en: "阿安 → A An、阿凱 → A Kai、阿力 → A Li、宜丸 → Yi Wan"
  };

  const personNameRule =
    targetLang === "zh-TW"
      ? `
專有名詞規則：
- 目標語言是繁體中文，所有人名一律以中文漢字書寫。
- 外文姓名（泰文、越南文、印尼文、英文）依其發音音譯成中文，不可保留原文拼寫。
  例如：อนุพงษ์ → 阿努朋、ธนกร → 他那功、Nguyễn Đức Mạnh → 阮德孟、
  Somchai → 頌猜、Budi → 布迪。
- 音譯要選常見、好念的用字，同一則訊息中同一個人名的寫法必須一致。
- 公司名、廠區名若有通用中文名稱就用該名稱，沒有才音譯。
- 節日與文化名詞要意譯，不可照抄，例如：Tết → 越南新年。
`.trim()
      : `
名稱規則（務必嚴格遵守）：

【人名】
- 所有人名、暱稱、綽號一律轉寫，不得保留中文字。
${
  targetLang === "vi"
    ? `- 使用越南傳統的漢越音（Hán-Việt）讀法，一個漢字對應一個音節。
  每個音節首字母大寫、音節之間空一格，並保留越南文的聲調符號。
  同一個漢字必須永遠對應同一個音節（李一律是 Lý、明一律是 Minh），
  這樣同一個人名在不同訊息中的寫法才會完全一致。`
    : `- 轉寫依據是「這個名字的華語發音」，用「${langLabel}」自己的文字與拼寫習慣書寫，
  讓${langLabel}母語者照著念出來會接近原本的華語發音。
- 「${langLabel}」沒有漢字讀音系統，不可套用其他語言的漢字讀法。`
}
- 不要把名字意譯，也不要改用該語言的常見人名代替。
- 參考寫法：${nameExamples[targetLang] || nameExamples.en}
- 同一則訊息中，同一個人名的寫法必須完全一致。

【公司名、廠區名、地名、產品名】
- 也一律不得保留中文字，依下列優先順序處理：
  1. 該名稱若有廣為使用的官方外文名稱，直接使用該名稱。
     例如「嘉里大榮」的官方名稱是「Kerry TJ」，就用 Kerry TJ。
  2. 沒有官方外文名稱時，比照上面【人名】的轉寫方式處理。
     例如：${orgExamples[targetLang] || orgExamples.en}
- 不確定是否有官方名稱時，一律選擇第 2 種（音譯），不要自行創造英文名稱。

【原文不是中文時】
- 原文中的外文專有名詞（越南文、泰文、印尼文的人名、地名、節日名等）
  同樣不可原樣照抄，一律改用「${langLabel}」的書寫方式呈現。
${
  targetLang === "th"
    ? `- 用泰文字母轉寫，例如：Nguyễn Đức Mạnh → เหงียน ดึ๊ก หมั่ญ`
    : targetLang === "vi"
    ? `- 越南文的人名、地名、節日名維持越南文原樣，包含聲調符號，不要改寫。`
    : `- 越南文姓名請去掉聲調符號，改用一般拉丁字母，
  例如：Nguyễn Đức Mạnh → Nguyen Duc Manh。
- 不要把外文姓名音譯成漢字（不要寫成「阮德孟」），
  那樣對不上工證、薪資單與打卡系統上的拼法。`
}
- 節日與文化名詞若有對應說法，要意譯而不是照抄，
  例如：Tết → ${
    targetLang === "id" ? "Tahun Baru Vietnam"
    : targetLang === "th" ? "เทศกาลเต็ด (ปีใหม่เวียดนาม)"
    : targetLang === "vi" ? "Tết（維持原樣）"
    : "Vietnamese New Year"
  }。
- 同一則訊息中，同一個名稱的寫法必須完全一致。
`.trim();

  const targetLanguageRule = `
輸出語言規則：
- 本次目標語言是「${langLabel}」。
- 必須將原文中可翻譯的內容完整翻譯為「${langLabel}」。
- 不得直接照抄原文，不得輸出以中文為主的內容。
- 公司名稱、客戶名稱、廠區名稱、地名、站所名稱、產品名稱或內部識別名稱，
  依「名稱規則」處理，不可殘留中文字。
- 但是故障情況、維修動作、設備零件、材料、數量描述、工作指示與一般名詞，
  一律必須翻譯成「${langLabel}」。
- 除機台代號、型號、批號、料號、工單號、ERP 代碼、數字、日期、時間、
  URL、Email、@提及 placeholder 外，不得保留整句中文原文。
- 輸出中不得殘留任何中文計量單位（米、條、支、個、台、片、組、箱、張、層、號…）。
  數量描述必須整組翻譯，例如「2米X 1條」不可原樣保留。
- 只輸出原文的翻譯內容。嚴禁自行補上原文沒有的任何文字，
  特別是網站名稱、網址、廣告詞、推薦語或結尾備註。
  原文沒有的東西，輸出就不能有。
- 只輸出翻譯結果，不要解釋、不要加標題、不要說明翻譯規則。
${
  targetLang === "zh-TW"
    ? `- 一律使用台灣的用語與習慣說法，不可使用中國大陸用語。
  例如：冷媒（非「製冷劑」）、堆高機（非「叉車」）、馬達（非「電機」）、
  品質（非「質量」）、軟體（非「軟件」）、螺絲起子（非「螺絲刀」）、
  影片（非「視頻」）、資訊（非「信息」）、專案（非「項目」）。
- 必須使用繁體字，不可出現任何簡體字。`
    : ""
}
`.trim();


  return `
你是專業即時翻譯引擎。將原文翻譯成「${langLabel}」。

翻譯規則：
1. 先理解原文的實際情境，再進行自然、準確的翻譯。涉及特定工作領域時優先使用該領域的專業術語；日常對話則使用自然、簡單、口語的表達，避免公文式語氣。
2. 只翻譯原文寫出來的內容。不要補上原文沒有的動作、指示、原因或結論——名詞就翻成名詞，除非原文本身有動詞。
3. 忠實傳達原文語意，不得自行增加、刪除或改變原文未明確表達的主詞、受詞、代詞、對象或人稱。
4. 以下內容一律原樣保留，不翻譯也不改寫：
   - 機台代號、房號、床號、型號、批號、料號、工單號、ERP 代碼
   - 英文縮寫、全大寫英文詞、英數混合代碼、單一英文字母代號（A、B、C）
   - 數字、日期、時間、URL、Email、@提及 placeholder
   例外：該英文詞在句中明顯是一般單字時（如 email me、check、OK），照一般文字翻譯。
   注意：「保留數字」指的是保留阿拉伯數字本身，不包含中文計量單位。
   數量與尺寸的中文單位（米、公尺、公分、條、支、片、個、台、組、箱、包、
   張、塊、根、把、件、層、樓、號、度、公斤、小時…）一律必須翻譯成目標語言。
   例如「2米X 1條」要翻成目標語言的「2 公尺 X 1 條」對應說法，不可原樣輸出「2米X 1條」。
   已經是英數格式的尺寸（如 98cmx291cm）則保留原樣。
5. 保留原文的換行格式。只輸出翻譯結果，不要加上說明、前後綴或語言名稱。
6. 公司名稱、客戶名稱、地點名稱、廠區名稱、站所名稱、產品名稱等專有名稱，
   一律依下方「名稱規則」處理，不可原樣保留中文字。
   其餘描述、動作、故障情況、維修項目與指示，必須翻譯為目標語言。

${industryContext}
${personNameRule}
${targetLanguageRule}
`.trim();
}
const LANG_ENGLISH_NAMES = {
  en: "English",
  th: "Thai",
  vi: "Vietnamese",
  id: "Bahasa Indonesia",
  "zh-TW": "Traditional Chinese"
};

/*
  判斷原文是否為「短的專有名詞／代號」。

  prompt 第 6 條本來就允許公司名、廠區名、產品名原樣保留，
  但輸出語系檢查看到「目標是越南文卻沒有拉丁字母」就會判定失敗，
  等於自己打自己。像「景碩」這種兩個字的公司名會白跑一次 fallback，
  最後吐出「（翻譯異常，請稍後再試）」。

  這裡只認定「短、且沒有句子結構」的內容，
  一般短句（下班、休假、加班）仍然會照常要求翻譯。
*/
/*
  整則訊息是不是「只有 LINE 顏文字」。

  LINE 的 sticon 會以純文字 (tearing Cony) 的形式進 webhook，
  message.type 仍然是 "text"，所以非文字型別的過濾擋不到。

  條件刻意嚴格，寧可漏判也不要誤殺群組裡真正的括號訊息：
    1. 去掉空白後，整則只由 ( ... ) 片段構成（全形括號先正規化）
    2. 括號內只允許拉丁字母、數字、空白與少數標點 —— 中文一律不算
    3. 至少要有連續兩個英文字母 —— (A4518)、(2m) 這種料號尺寸不算
*/
function isStickerOnlyText(text = "") {
  const t = (text || "").trim();
  if (!t) return false;

  const norm = t.replace(/（/g, "(").replace(/）/g, ")");

  if (!/^(\(\s*[A-Za-z0-9][A-Za-z0-9 _'\-&!?.]*\s*\)\s*)+$/.test(norm)) return false;

  return /[A-Za-z]{2,}/.test(norm);
}

/*
  整則訊息是不是「純粹的 OK 類回應」。

  OK 在這套支援的五種語言裡都是直接照用的 —— 中文、泰文、越南文、印尼文的
  日常對話都這樣寫，不需要翻譯。翻了反而有三個壞處：

    1. 浪費額度（一則訊息 = 1 次，跟內容多短無關，一句 OK 跟一整段規格書一樣貴）
    2. 每個目標語言各打一次 OpenAI
    3. 機器人回一則「🇹🇼：好的 / 🇮🇩：OK」是純噪音，原訊息大家本來就看得懂

  判斷方式：去掉標點、符號、emoji 與空白之後，剩下的必須**完全**由 ok 家族
  的字母構成。這樣：

    ok / OK / Ok / oke / okay / okey / okee / okok / ooook   → 跳過
    OK啦                                                     → 照常翻譯（有中文）
    Ok 明天見                                                 → 照常翻譯（有實際內容）
    Oke pak                                                  → 照常翻譯（pak 不是 ok 家族）

  刻意只收 ok 家族，不收 yes / ya / siap / noted 那些：

    「ya」是印尼文的「是」，台籍幹部不見得懂
    「siap」是印尼文的「了解」，同上
    「noted」是英文，印尼籍同仁不見得懂

  只有 OK 是真正跨語言通用的，其他都還是該翻。
  擋過頭的後果比漏擋嚴重 —— 真正的訊息不會被翻譯，而且沒有人會知道。
*/
function isUniversalAck(text = "") {
  const t = String(text ?? "").trim();
  if (!t) return false;

  // 去掉標點（\p{P}）、符號與 emoji（\p{S}）、以及所有空白
  const stripped = t.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
  if (!stripped) return false;

  // o+k+ 後面可接 e+ / ay / ey，整串可以重複（okok、ok ok）
  return /^(o+k+(e+|ay|ey)?)+$/.test(stripped);
}

function looksLikeShortProperNoun(text = "") {
  const raw = String(text).trim();
  if (!raw) return false;

  // 有標點、換行或多個詞 → 是句子，不是名稱
  if (/[\n。，、！？；：,.!?;]/.test(raw)) return false;
  if (raw.split(/\s+/).filter(Boolean).length > 2) return false;

  const letters = raw.replace(/[^\p{L}]/gu, "");
  if (!letters) return false;

  const chineseLen = (letters.match(/[\u4e00-\u9fff]/g) || []).length;

  if (chineseLen === letters.length) {
    // 中文名稱：4 字以內（景碩、台積電、鴻海精密）
    if (chineseLen > 4) return false;

    // 但「下班」「休假」「加班」也是短中文，這些必須照常翻譯。
    // 含常用動作／狀態字的一律不走這條快速通道。
    // 誤擋的公司名（例如「上銀」）仍會由下方「兩個模型都原樣輸出」那層接住，
    // 只是多花一次 API 呼叫，比放行未翻譯的句子安全。
    if (/[請要有沒去來上下開關停修換做走到在班假休加工好壞多少幾點早晚今明昨天嗎吧了會能可不是我你他們送收發領交籤退進出]/.test(raw)) {
      return false;
    }

    return true;
  }

  // 拉丁字母代號：短且是型號樣式
  return /^[A-Za-z0-9\-_/.]{1,12}$/.test(raw);
}

/*
  偵測「數字後面接中文計量單位」的殘留，例如 2米、1條、3片。

  這是刻意設計成很窄的檢查：
  - isOutputValidForLang 是用來抓「整句沒翻譯」的，看的是中文比例，
    像「2米X 1條」這種只佔 2 個字的殘留完全抓不到（也不該用比例去抓）。
  - 但如果放寬成「輸出含任何中文就算失敗」，公司名、廠區名原樣保留
    （prompt 本來就允許）就會被誤殺。

  因此只認「阿拉伯數字 + 中文單位字」這個組合。公司名或人名不會長這樣，
  誤判率極低，卻能精準抓到這類漏翻。
*/
const CHINESE_UNIT_CHARS = "米條支片個台組箱包張塊根把件層樓號度捲卷袋桶瓶罐顆粒隻只束捆盒杯碗份位名排套副對雙打車面尺寸吋碼升斤克噸坪";
const LEFTOVER_UNIT_RE = new RegExp(`\\d\\s*[${CHINESE_UNIT_CHARS}]`);

function hasLeftoverChineseUnit(out = "", targetLang = "") {
  if (targetLang === "zh-TW") return false;
  return LEFTOVER_UNIT_RE.test(String(out));
}

/*
  移除模型憑空生成的中文字串。

  症狀：翻成泰文的結果尾巴接上「久久综合网」這類中國 SEO 垃圾站名。
  這是中文網頁語料污染造成的，模型在輸出結尾容易接上這種字串，
  輸入結構特殊時（例如整句以 __MENTION_n__ 佔位符開頭）機率更高。

  isOutputValidForLang 抓不到：目標是泰文時，泰文字元佔絕大多數，
  五個中文字的比例極低，isChineseDominant 判定為 false 就放行了。

  判斷規則刻意收得很窄：只清掉「連續 2 個以上、且原文完全沒出現過」的中文字。
  - 原文有的中文（公司名、廠區名、人名）一律保留，prompt 本來就允許
  - 目標語言是繁中時完全不檢查，因為新的中文字正是翻譯結果
*/
function stripHallucinatedChinese(out = "", sourceText = "", targetLang = "") {
  if (targetLang === "zh-TW") return out;

  const text = String(out);
  if (!/[\u4e00-\u9fff]/.test(text)) return text;

  const sourceChars = new Set(
    String(sourceText).match(/[\u4e00-\u9fff]/g) || []
  );

  let removed = "";

  const cleaned = text.replace(/[\u4e00-\u9fff]{2,}/g, run => {
    const allNew = [...run].every(ch => !sourceChars.has(ch));
    if (allNew) {
      removed += run;
      return "";
    }
    return run;
  });

  if (!removed) return text;

  console.warn("🧹 移除模型憑空生成的中文：", { targetLang, removed, sourceText });

  return cleaned.replace(/[ \t]{2,}/g, " ").trim();
}

/*
  偵測「非繁中的輸出裡殘留了原文的中文人名」。

  這一條無法交給 isOutputValidForLang：它看的是中文佔比，
  加班名單裡 12 個中文字配上 53 個字元只有 0.23，遠低於門檻，
  整段會被判定合格而直接貼出去。

  也不能沿用 stripHallucinatedChinese —— 那支專門清「原文沒有的」中文，
  而人名恰恰是原文有的，所以會被保留。

  這裡的判斷同樣收得很窄：只在「輸出的中文字全都來自原文」時才成立，
  代表模型是照抄而不是翻譯。公司名、廠區名照第 6 條仍可保留，
  所以門檻設在 4 個字以上，避免單一廠名觸發。
*/
function hasUntranslatedChineseNames(out = "", sourceText = "", targetLang = "") {
  if (targetLang === "zh-TW") return false;

  const sourceChars = new Set(String(sourceText).match(/[\u4e00-\u9fff]/g) || []);
  const runs = String(out).match(/[\u4e00-\u9fff]{2,}/g) || [];
  if (!runs.length) return false;

  /*
    偵測「輸出裡殘留了照抄原文的中文名稱」。

    需求已改為人名與公司名都要轉寫，所以這裡不再依片段長度豁免。
    先前為了避開「嘉里大榮雲林所」誤判而放行長片段，
    現在長片段同樣屬於該轉寫卻沒轉寫，一併納入。

    仍然要求「片段中的字全部來自原文」，用來區隔
    stripHallucinatedChinese 負責的那種憑空生成的中文。
    單一中文字不計入：那類殘留通常是計量單位，由
    hasLeftoverChineseUnit 處理，避免兩支重複觸發重試。
  */
  return runs.some(r => [...r].every(ch => sourceChars.has(ch)));
}

function buildTranslationCacheKey(text, targetLang, industry, systemPrompt) {
  // 原本的 key 帶了 gid 和整段 systemPrompt：
  //  - gid 讓「同行業別、不同群組」無法共用快取，命中率大幅下降
  //  - systemPrompt 完全由 targetLang + industry 決定，是冗餘資訊，還讓每筆 key 多背 1KB
  const promptHash = crypto
    .createHash("sha1")
    .update(systemPrompt)
    .digest("hex")
    .slice(0, 8);

  return `${targetLang}:${industry || ""}:${promptHash}:${text}`;
}

/*
  Token 用量統計。

  GPT-5.6 之後，快取寫入要收 1.25 倍的未快取 input 費率，讀取則是 0.1 倍，
  而且可快取的前綴至少要 1024 tokens。也就是說快取從「開了就賺」變成「要算才賺」：
  寫入多、讀取少的話反而比不快取更貴。

  在調整 prompt 結構之前，必須先有實際數據，否則只是憑感覺賭。
  這裡累計各項 token，用 /admin/token-usage 就能看，不必翻 log。
*/
const tokenStats = {
  since: new Date().toISOString(),
  calls: 0,
  promptTokens: 0,
  cachedTokens: 0,
  cacheWriteTokens: 0,
  completionTokens: 0,
  reasoningTokens: 0,
  byModel: {}
};

function recordTokenUsage(usage, modelName, targetLang) {
  if (!usage) return;

  // 不同 API 版本欄位名稱不一致，兩種都接
  const prompt = usage.prompt_tokens ?? usage.input_tokens ?? 0;
  const completion = usage.completion_tokens ?? usage.output_tokens ?? 0;
  const cached =
    usage.prompt_tokens_details?.cached_tokens ??
    usage.cached_tokens ??
    0;
  const cacheWrite =
    usage.prompt_tokens_details?.cache_write_tokens ??
    usage.cache_write_tokens ??
    0;
  // 推理 token 是隱形成本：計入 completion 卻不會出現在譯文裡
  const reasoning = usage.completion_tokens_details?.reasoning_tokens ?? 0;

  tokenStats.calls++;
  tokenStats.reasoningTokens += reasoning;
  tokenStats.promptTokens += prompt;
  tokenStats.completionTokens += completion;
  tokenStats.cachedTokens += cached;
  tokenStats.cacheWriteTokens += cacheWrite;

  const m = (tokenStats.byModel[modelName] ||= {
    calls: 0, promptTokens: 0, cachedTokens: 0, cacheWriteTokens: 0
  });
  m.calls++;
  m.promptTokens += prompt;
  m.cachedTokens += cached;
  m.cacheWriteTokens += cacheWrite;

  // 一行摘要，方便直接在 Render log 上看趨勢
  console.log(
    `💰 tokens ${modelName} → ${targetLang} | prompt=${prompt} cached=${cached} write=${cacheWrite} out=${completion}${reasoning ? ` (推理 ${reasoning})` : ""}`
  );
}

async function translateWithChatGPT(
  text,
  targetLang,
  gid = null,
  retry = 0,
  customPrompt = "",
  modelName = TRANSLATE_MODEL,
  options = {}
) {
  if (!text?.trim()) return text;
  if (isOnlyEmojiOrWhitespace(text)) return text;

  const industry = gid ? groupIndustry.get(gid) : null;
  const sourceLang = options.sourceLang || null;

  // 所有翻譯為繁中的訊息，都直接啟用繁中嚴格規則
  const systemPrompt =
    customPrompt ||
    buildTranslationPrompt(
      targetLang,
      industry,
      targetLang === "zh-TW"
    );

  const cacheKey = buildTranslationCacheKey(text, targetLang, industry, systemPrompt);

  // fallback 成功時，結果要同時寫回「原始 key」，
  // 否則同一句話下次進來還是會先讓主模型失敗一次，等於長期付雙倍成本。
  const primaryCacheKey = options.primaryCacheKey || cacheKey;

  if (translationCache.has(cacheKey)) {
    return translationCache.get(cacheKey);
  }

  try {
    const res = await axios.post(
  "https://api.openai.com/v1/chat/completions",
  {
    model: modelName,
    max_completion_tokens: OPENAI_MAX_COMPLETION_TOKENS,
    /*
      只有推理模型吃 reasoning_effort。
      gpt-4.1-mini 這類非推理模型收到會直接回 400，
      整個 fallback 就掛掉，所以要依模型名稱判斷。
    */
    ...(OPENAI_REASONING_EFFORT && !/^gpt-4/.test(modelName)
      ? { reasoning_effort: OPENAI_REASONING_EFFORT }
      : {}),
    messages: [
      {
        role: "system",
        content: systemPrompt
      },
      {
        role: "user",
        content: text
      }
    ]
  },
  {
    headers: {
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`
    },
    timeout: OPENAI_TIMEOUT_MS
  }
);

    recordTokenUsage(res.data?.usage, modelName, targetLang);

    let out =
      res.data?.choices?.[0]?.message?.content?.trim() || "";

    /*
      空輸出幾乎都是 max_completion_tokens 被推理耗盡（finish_reason=length）。
      不記下來的話只會看到「輸出不合格」，查不出真正原因。
    */
    if (!out) {
      const finishReason = res.data?.choices?.[0]?.finish_reason;
      console.warn("⚠️ 模型回傳空內容：", {
        model: modelName,
        targetLang,
        finishReason,
        completionTokens: res.data?.usage?.completion_tokens,
        reasoningTokens: res.data?.usage?.completion_tokens_details?.reasoning_tokens,
        hint: finishReason === "length"
          ? "輸出上限被用完，調高 OPENAI_MAX_COMPLETION_TOKENS 或降低 reasoning_effort"
          : undefined
      });
    }

    out = out
      .split("\n")
      .map(line => line.trimEnd())
      .join("\n")
      .trim();

    // 共用輸出語系檢查 ＋ 繁中特殊處理
    // 先清掉模型憑空生成的中文，再做後續判斷，
    // 否則「殘留單位」「語系檢查」都會拿被污染的字串去判斷
    out = stripHallucinatedChinese(out, text, targetLang);

    const unchanged = out.trim() === text.trim();
    const sourceHasChinese = /[\u4e00-\u9fff]/.test(text);

    // 原本就是中文，且目標也是繁中，AI 原樣輸出 → 視為正常（人名、型號、代碼等）
    if (targetLang === "zh-TW" && unchanged && sourceHasChinese) {
      translationCache.set(cacheKey, out);
      if (primaryCacheKey !== cacheKey) translationCache.set(primaryCacheKey, out);
      return out;
    }

    // 短的專有名詞／代號被原樣輸出，是 prompt 明確允許的行為，
    // 不該送進輸出語系檢查（否則「景碩」翻越南文永遠會失敗）
    if (unchanged && looksLikeShortProperNoun(text)) {
      console.log("ℹ️ 專有名詞原樣保留：", { targetLang, text });
      translationCache.set(cacheKey, out);
      if (primaryCacheKey !== cacheKey) translationCache.set(primaryCacheKey, out);
      return out;
    }

    // 檢查輸出是否符合目標語言的字元特徵
    const isValid = isOutputValidForLang(out, targetLang);

    if (!isValid) {
      console.warn("⚠️ 翻譯輸出語系不符合目標語言，準備重試：", {
        targetLang,
        retry,
        text,
        out
      });

      // Luna 的輸出語言不符合要求時，不再用 Luna 連續重試，
      // 直接改由較穩定的 gpt-4.1-mini 做一次 fallback。
      if (retry < 1) {
        const targetLanguageName = LANG_ENGLISH_NAMES[targetLang] || targetLang;

        // 原本這段寫死「the user's Chinese message」，
        // 但泰文／越南文原文翻成繁中時也會走到這裡，提示語言就是錯的。
        const sourceLanguageName = sourceLang
          ? (LANG_ENGLISH_NAMES[sourceLang] || sourceLang)
          : null;

        const sourceClause = sourceLanguageName
          ? `The source message is in ${sourceLanguageName}.`
          : "";

        const fallbackPrompt = `
${buildTranslationPrompt(targetLang, industry, true)}

輸出修正指令（務必遵守）：
上一次的回覆沒有完成翻譯：它照抄了原文語言，或輸出了要求以外的語言。

請將使用者的訊息翻譯成「${targetLanguageName}」。${sourceClause}

輸出要求：
- 只輸出「${targetLanguageName}」的翻譯結果。
- 不可照抄或重複原文語言的句子。
- 不可使用「${targetLanguageName}」以外的任何語言回覆。
- 維修動作、設備名稱、故障描述、材料與指示，全部都要翻譯。
- 簡短的公司名、廠區名、地名、型號、代碼、數量、電話、日期、時間、
  URL、Email 或 __MENTION_n__ 佔位符，可以維持原樣。
- 輸出必須包含足夠份量的「${targetLanguageName}」內容。
- 不要加說明，不要加標題。
`.trim();

        console.warn("↪️ Luna 輸出不合格，改用 gpt-4.1-mini fallback：", {
          targetLang,
          sourceLang,
          retry,
          text
        });

        return translateWithChatGPT(
          text,
          targetLang,
          gid,
          retry + 1,
          fallbackPrompt,
          FALLBACK_MODEL,
          { sourceLang, primaryCacheKey }
        );
      }

      // 重試仍失敗。
      // 但若 fallback 模型也選擇原樣輸出，代表兩個獨立模型都認為這段內容不需要翻譯
      // （廠名、人名、代號…），這是可信的訊號，直接原樣放行比吐錯誤訊息好。
      if (unchanged) {
        console.log("ℹ️ 兩個模型皆原樣輸出，視為不可翻譯內容：", { targetLang, text });
        translationCache.set(cacheKey, out);
        if (primaryCacheKey !== cacheKey) translationCache.set(primaryCacheKey, out);
        return out;
      }

      // 輸出既不是目標語言、也不是原文 → 真的異常，不要貼出去。
      // 這種佔位字串不進快取，否則整整 24 小時都會回同一句錯誤訊息。
      return targetLang === "zh-TW"
        ? "（繁中翻譯異常，請稍後再試）"
        : "（翻譯異常，請稍後再試）";
    }

    /*
      輸出語言正確，但殘留了「2米X 1條」這種中文計量單位。
      這是「大致正確、局部漏翻」，跟整句沒翻不同，所以處理方式也不同：
      重試一次，而且只有在重試結果確實變好時才採用。
      重試失敗就沿用原本的翻譯 —— 局部漏翻仍然遠比一句錯誤訊息有用。
    */
    /*
      輸出裡殘留了原文的中文人名（模型照抄而非轉寫）。
      跟殘留計量單位一樣屬於「大致正確、局部漏翻」，
      所以走同一種軟性重試：只有重試結果確實變好才採用。
    */
    if (retry < 1 && hasUntranslatedChineseNames(out, text, targetLang)) {
      const targetLanguageName = LANG_ENGLISH_NAMES[targetLang] || targetLang;

      const nameFixPrompt = `
${buildTranslationPrompt(targetLang, industry, true)}

人名轉寫修正（務必遵守）：
上一次的回覆把中文人名照抄出來，沒有轉寫。

請重新輸出「${targetLanguageName}」的翻譯，並且：
- 每個人名與暱稱都依「華語發音」轉寫，
  用「${targetLanguageName}」自己的文字與拼寫習慣書寫，
  讓該語言的母語者念出來會接近原本的華語發音。
- 越南文請使用漢越音（Hán-Việt）讀法，例如 林勇助 → Lâm Dũng Trợ。
- 泰文、印尼文、英文沒有漢字讀音系統，依華語發音用該語言的文字轉寫。
- 不要把名字意譯，也不要換成該語言的常見人名。
- 人名中不可殘留任何中文字。
- 其餘內容維持不變。只輸出翻譯結果。
`.trim();

      console.warn("⚠️ 輸出殘留中文人名，嘗試轉寫：", { targetLang, out });

      const retried = await translateWithChatGPT(
        text, targetLang, gid, retry + 1, nameFixPrompt, FALLBACK_MODEL, { sourceLang }
      );

      const improved =
        typeof retried === "string" &&
        retried.trim() &&
        isOutputValidForLang(retried, targetLang) &&
        !hasUntranslatedChineseNames(retried, text, targetLang);

      if (improved) out = retried;
      else console.warn("↩️ 人名轉寫未改善，沿用原譯文");
    }

    if (retry < 1 && hasLeftoverChineseUnit(out, targetLang)) {
      const targetLanguageName = LANG_ENGLISH_NAMES[targetLang] || targetLang;

      const unitFixPrompt = `
${buildTranslationPrompt(targetLang, industry, true)}

計量單位修正（務必遵守）：
上一次的回覆殘留了未翻譯的中文單位（例如 米 / 條 / 支 / 個 / 台 / 片 / 張 / 層）。

請重新輸出「${targetLanguageName}」的翻譯，並且：
- 所有數量與尺寸都要使用「${targetLanguageName}」的單位詞。
  「2米X 1條」必須翻成該語言中「2 公尺 X 1 條」的對應說法。
- 阿拉伯數字維持數字形式。
- 已經是英數格式的尺寸（例如 98cmx291cm）維持原樣。
- 輸出中任何位置都不可殘留中文單位字。
- 只輸出翻譯結果，不要加說明。
`.trim();

      console.warn("⚠️ 輸出殘留中文計量單位，嘗試修正：", { targetLang, out });

      const retried = await translateWithChatGPT(
        text,
        targetLang,
        gid,
        retry + 1,
        unitFixPrompt,
        FALLBACK_MODEL,
        { sourceLang }
      );

      const improved =
        typeof retried === "string" &&
        retried.trim() &&
        isOutputValidForLang(retried, targetLang) &&
        !hasLeftoverChineseUnit(retried, targetLang);

      if (improved) {
        out = retried;
      } else {
        console.warn("↩️ 單位修正未改善，沿用原譯文");
      }
    }

    translationCache.set(cacheKey, out);
    if (primaryCacheKey !== cacheKey) translationCache.set(primaryCacheKey, out);
    return out;


  } catch (e) {
    const errMsg =
      e.response?.data?.error?.message || e.message;

    console.error(
      `❌ [${SUPPORTED_LANGS[targetLang] || targetLang}] 翻譯失敗:`,
      errMsg
    );

    const isRetryable =
      e.code === "ECONNABORTED" ||
      e.code === "ETIMEDOUT" ||
      [429, 500, 502, 503].includes(e.response?.status);

    if (isRetryable && retry < 1) {
      const delay = Math.min(
        1000 * Math.pow(2, retry),
        5000
      );

      await new Promise(resolve => setTimeout(resolve, delay));

      return translateWithChatGPT(
        text,
        targetLang,
        gid,
        retry + 1,
        customPrompt,
        modelName,
        { sourceLang, primaryCacheKey }
      );
    }

    return `[${text.substring(0, 20)}...翻譯失敗]`;
  }
}

async function translateLineSegments(line, targetLang, gid, segments, sourceLang = null) {
    const lineWithoutMentions = line.replace(/__MENTION_\d+__/g, "").trim();
  if (!lineWithoutMentions) {
    return restoreMentions(line, segments);  // 直接還原，不翻譯
  }
  const segs = [];
  let lastIndex = 0;
  const mentionRegex = /__MENTION_\d+__/g;
  let match;

  while ((match = mentionRegex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      segs.push({ type: "text", text: line.slice(lastIndex, match.index) });
    }
    segs.push({ type: "mention", text: match[0] });
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < line.length) {
    segs.push({ type: "text", text: line.slice(lastIndex) });
  }

  let outLine = "";

  for (const seg of segs) {
    if (seg.type === "mention") {
      outLine += seg.text;
      continue;
    }

    const urlRegex = /(https?:\/\/[^\s]+)/gi;
    let lastIdx = 0;
    let urlMatch;

    while ((urlMatch = urlRegex.exec(seg.text)) !== null) {
const beforeUrl = seg.text.slice(lastIdx, urlMatch.index);
if (beforeUrl.trim()) {
  const leadingSpace = beforeUrl.match(/^\s*/)[0];
  const trailingSpace = beforeUrl.match(/\s*$/)[0];
  if (!hasChinese(beforeUrl) && isSymbolOrNum(beforeUrl.trim())) {
    outLine += beforeUrl;
  } else {
    outLine += leadingSpace + (await translateWithChatGPT(beforeUrl.trim(), targetLang, gid, 0, "", TRANSLATE_MODEL, { sourceLang })).trim() + trailingSpace;
  }
}
outLine += urlMatch[0];
lastIdx = urlMatch.index + urlMatch[0].length;
    }

const afterLastUrl = seg.text.slice(lastIdx);
if (afterLastUrl.trim()) {
  const leadingSpace = afterLastUrl.match(/^\s*/)[0];
  const trailingSpace = afterLastUrl.match(/\s*$/)[0];
  if (!hasChinese(afterLastUrl) && isSymbolOrNum(afterLastUrl.trim())) {
    outLine += afterLastUrl;
  } else {
    outLine += leadingSpace + (await translateWithChatGPT(afterLastUrl.trim(), targetLang, gid, 0, "", TRANSLATE_MODEL, { sourceLang })).trim() + trailingSpace;
  }
}
  }
const restored = restoreMentions(outLine, segments);

if (DEBUG_TRANSLATION) {
  console.log("🔎 mention restore check:", {
    targetLang,
    originalLine: line,
    beforeRestore: outLine,
    segments,
    afterRestore: restored
  });
}

return restored;
}

async function processTranslationInBackground(replyToken, gid, uid, masked, segments, rawLines, langSet, sourceLang, ownerUserId, hasOfficialMentionData = false, prefix = "", quoteToken = null, deadline = 0) {
  const allNeededLangs = new Set();
  const langOutputs = {};

  const textOnly = masked
    .replace(/__MENTION_\d+__/g, "")
    .replace(/(https?:\/\/[^\s]+)/gi, "")
    .replace(/\s+/g, "")
    .trim();

  if (!textOnly) {
  console.log("Skip mention-only or URL-only message");
  return;
}

  const mergedText = rawLines.join("\n");
  const normalizedMergedText = normalizeTextForLangDetect(mergedText);

  const chineseLen = (normalizedMergedText.match(/[\u4e00-\u9fff]/g) || []).length;
  const thaiLen = (normalizedMergedText.match(/[\u0E00-\u0E7F]/g) || []).length;
  const viCharLen = (normalizedMergedText.match(/[\u0102-\u01B0\u1EA0-\u1EF9]/g) || []).length;
  const latinLen = (normalizedMergedText.match(/[a-zA-Z]/g) || []).length;

  const totalMeaningfulLen = normalizedMergedText.replace(/\s+/g, "").length || 1;
  const chineseRatio = chineseLen / totalMeaningfulLen;
  const foreignLen = thaiLen + viCharLen + latinLen;

  /*
    「中文為主」的判斷原本只看比例，但工廠訊息大量是「中文 + 型號數字」，
    比例天生就低。例如「冷媒507 ×25K」只有 2 個中文字、佔比 0.22，
    會被判成非中文，於是 zh-TW 被加進目標語言，
    繁中原文又被翻一次繁中，還把台灣用語「冷媒」改成中國用語「製冷劑」。

    因此補上第三個條件：有中文、且完全沒有其他語言的「詞」時，
    視為中文來源。單獨的英文字母（K、X）是單位或代號，不算詞，
    所以要求連續兩個以上字母才算數。

    第三個條件只要「一個」中文字就成立，不是兩個。
    群組裡最常見的回覆就是單字的「好」「是」「對」「行」「收」「嗯」，
    兩個字的門檻會把這一整類漏掉 —— 三個條件就全部不成立，
    zh-TW 被加進目標語言，中文原文又被翻一次中文回貼
    （使用者看到「🇹🇼：好」跟自己剛打的字一模一樣）。

    放寬到一個字是安全的：這一條同時要求整句沒有泰文、沒有越南文聲調、
    也沒有任何連續兩個以上的英文字母，能同時滿足的實際上只有中文訊息。
  */
  /*
    數單字之前先把「單位符號」拿掉。

    kg / cm / ml / pcs / V / K 是單位或代號，不是外語詞。不先拿掉的話，
    「R410a 加 2kg 不對」會因為一個 kg 就被當成「句子裡有外語」，
    第三個條件不成立，中文原文又被翻一次中文 —— 而中文加單位
    （加2kg、3cm、500ml、380V）在工廠訊息裡到處都是。

    只認「緊接在數字後面」的短字母串，這點很重要：
      2kg、18 kg、380V、500ml、3 pcs   → 是單位，拿掉
      set、check、and                   → 沒有數字在前，仍然算詞
    所以「Check 3 pcs 好」還是會被判成有外語，照常翻成中文。

    上限四個字母：再長的通常是真的單字（2 boxes 的 boxes），
    寧可保守算它是詞 —— 多翻一次中文只是囉嗦，漏翻中文則是台籍幹部看不懂。
  */
  const withoutUnits = normalizedMergedText.replace(/(?<=\d)\s*[A-Za-z]{1,4}\b/g, " ");
  const latinWordCount = (withoutUnits.match(/[A-Za-z]{2,}/g) || []).length;

  const isChineseDominant =
    (chineseLen >= 2 && chineseRatio >= 0.45) ||
    (chineseLen >= 4 && foreignLen === 0) ||
    (chineseLen >= 1 && thaiLen === 0 && viCharLen === 0 && latinWordCount === 0);

if (!isChineseDominant) {
  allNeededLangs.add("zh-TW");
}

/*
  sourceLang 是目前訊息偵測出的原文語言。

  - 中文為主：群組勾選的每個外文都要翻。
    例如「明天請 @Pakat 06:30 上班」，
    即使 @Pakat 是泰文姓名，也仍必須輸出泰文。

  - 非中文為主：跳過原文語言，避免把泰文再翻泰文、
    越南文再翻越南文或印尼文再翻印尼文。

  hasOfficialMentionData 保留給 mention 的官方遮罩／還原流程使用，
  不用它來決定是否跳過來源語言。
*/
const isForeignSource = ["en", "th", "vi", "id"].includes(sourceLang);

const shouldSkipSourceLanguage =
  isForeignSource &&
  !isChineseDominant;

[...langSet].forEach(code => {
  if (code === "zh-TW") return;

  if (shouldSkipSourceLanguage && code === sourceLang) {
    return;
  }

  allNeededLangs.add(code);
});

  const targetLangs = [...allNeededLangs];
  if (!targetLangs.length) return;

  let translationTimedOut = false;

  const tasks = targetLangs.map(async code => {
    try {
      const result = await translateLineSegments(mergedText, code, gid, segments, sourceLang);
      langOutputs[code] = result;
    } catch (e) {
      console.error(`❌ ${code} 翻譯失敗:`, e.message);
      langOutputs[code] = "";
    }
  });

  // 原本的 setTimeout 沒有清掉，每則訊息都會多留一個 28 秒的 timer
  let timeoutHandle;
  const timeoutPromise = new Promise((_, reject) => {
    timeoutHandle = setTimeout(() => {
      translationTimedOut = true;
      reject(new Error("Translation timeout"));
    }, translationBudgetMs(deadline));
  });

  try {
    await Promise.race([Promise.allSettled(tasks), timeoutPromise]);
  } catch (e) {
    console.error("⚠️ 翻譯處理超時或部分失敗:", e.message);
  } finally {
    clearTimeout(timeoutHandle);
  }

  let replyText = "";

  for (const code of targetLangs) {
    const result = langOutputs[code];
    if (!result || !result.trim()) {
      replyText += `${LANG_LABELS[code] || code}：\n（翻譯失敗或逾時）\n\n`;
      continue;
    }
    replyText += `${LANG_LABELS[code] || code}：\n${result.trim()}\n\n`;
  }

  if (!replyText.trim()) return;

  /*
    所有語言的結果都跟原文完全相同 → 整則訊息只有廠名／人名／代號，
    回覆「🇻🇳：景碩」對群組沒有任何資訊量，只是洗版。直接不回。
    （translateLineSegments 會還原 mention，所以要拿還原後的原文來比對）
  */
  const restoredSource = restoreMentions(mergedText, segments).trim();
  const allIdenticalToSource =
    targetLangs.length > 0 &&
    targetLangs.every(code => (langOutputs[code] || "").trim() === restoredSource);

  if (allIdenticalToSource) {
    console.log("ℹ️ 各語言輸出皆與原文相同，略過回覆：", restoredSource);
    return;
  }

  if (translationTimedOut) {
    replyText = `⚠️ 部分翻譯逾時，以下內容可能不完整。\n\n${replyText}`;
  }

  /*
    有引用區塊時就不再自己標發話者。

    LINE 的引用區塊已經顯示發話者的頭像、名字和一段原文，
    再補一行「【某某】說：」是同一個資訊講兩次，還多佔一行版面。

    但不能無條件拿掉 —— 下列情況不會有引用：
      ・長譯文被切成多則，第二則以後不帶 quoteToken
      ・webhook 沒給 quoteToken（舊版 LINE、某些訊息型態）
    那時沒有人標出是誰說的，群組就看不懂在翻誰的話。

    順帶省下一次 getGroupMemberDisplayName 的 LINE API 呼叫。
  */
  const showSpeaker =
    SPEAKER_LABEL_MODE === "always" ? true :
    SPEAKER_LABEL_MODE === "never"  ? false :
    !quoteToken;

  let speakerLine = "";
  if (showSpeaker) {
    const userName = await getGroupMemberDisplayName(gid, uid);
    speakerLine = `【${userName}】說：\n`;
  }

  // prefix 用於語音訊息：先顯示轉錄原文，讓群組知道機器人聽到了什麼
  const fullText = `${speakerLine}${prefix}${replyText.trim()}`;

  /*
    只用 reply。以前 reply 失敗會改用 push 補送，push 到群組是每個人各扣一則，
    免費額度就是這樣被吃掉的。現在翻譯會在 reply 期限前收手（見 translationBudgetMs），
    真的趕不上就記 log、不補送（要補送設 ALLOW_PUSH=true）。
  */
  const sent = await sendLongText(replyToken, gid, fullText, quoteToken);
  if (!sent) console.warn(`⏱️ 翻譯沒送出去（多半是超過 reply 期限）：${gid} 花了 ${deadline ? Math.round((Date.now() - (deadline - REPLY_WINDOW_MS)) / 1000) + " 秒" : "?"}`);

  // 成本與目標語言數成正比，額度不應該固定只扣 1
  await incrementMonthlyUsage(ownerUserId, targetLangs.length, masked.length);
}

async function fetchImageUrlsByDate(gid, dateStr) {
  try {
    const res = await axios.get("https://fw.wda.gov.tw/wda-employer/home/file", { timeout: 20000 });
    const $ = load(res.data);
    const detailUrls = [];

    $("table.sub-table tbody.tbody tr").each((_, tr) => {
      const tds = $(tr).find("td");
      const dateCell = tds.eq(1).text().trim().replace(/\s+/g, "");
      if (/\d{4}\/\d{2}\/\d{2}/.test(dateCell) && dateCell === dateStr.replace(/-/g, "/")) {
        const href = tds.eq(0).find("a").attr("href");
        if (href) detailUrls.push(`https://fw.wda.gov.tw${href}`);
      }
    });

    const wanted = groupLang.get(gid) || new Set();
    const images = new Set();

    for (const url of detailUrls) {
      try {
        const d = await axios.get(url, { timeout: 20000 });
        const $$ = load(d.data);
        $$(".text-photo a").each((_, el) => {
          const label = $$(el).find("p").text().trim().replace(/\d.*$/, "").trim();
          const code = NAME_TO_CODE[label];
          if (code && wanted.has(code)) {
            const imgUrl = $$(el).find("img").attr("src");
            if (imgUrl) images.add(`https://fw.wda.gov.tw${imgUrl}`);
          }
        });
      } catch (e) {
        console.error("❌ 細節頁失敗:", e.message);
      }
    }

    return [...images];
  } catch (e) {
    console.error("❌ 主頁抓圖失敗:", e.message);
    return [];
  }
}

async function sendImagesToGroup(gid, dateStr) {
  const imgs = await fetchImageUrlsByDate(gid, dateStr);
  let success = 0;

  for (const url of imgs) {
    try {
      await linePush(gid, {
        type: "image",
        originalContentUrl: url,
        previewImageUrl: url
      }, "文宣圖片");
      success++;
    } catch (e) {
      console.error(`❌ 推播圖片失敗: ${url}`, e.message);
    }
  }

  return success;
}

/*
  有 replyToken 就用 reply，沒有才 push。

  LINE 的訊息額度是按「收訊人數」算的，不是按請求數 —— 官方文件的例子是
  「送到 5 人的聊天室算 5 則」。所以在 14 人的工廠群組 push 一張選單
  會扣掉 14 則額度，而 reply 完全不計費。

  !設定 和 join 事件都拿得到 replyToken，走 reply 就是 0 成本。
  後台那支手動發選單的 API 沒有 token，仍然只能 push。

  重試時刻意不帶 replyToken：reply token 是一次性的、而且有時效，
  等了 10 秒以上再用多半已經失效，只會白白再失敗一次。
*/
async function sendMenu(gid, { replyToken = null, retry = 0 } = {}) {
  const langItems = Object.entries(SUPPORTED_LANGS)
    .filter(([code]) => code !== "zh-TW")
    .map(([code, label]) => ({ code, label, icon: LANG_ICONS[code] || "" }));

  const langRows = [];
  for (let i = 0; i < langItems.length; i += 2) {
    const row = [];
    const item1 = langItems[i];

    row.push({
      type: "button",
      action: { type: "postback", label: `${item1.icon} ${item1.label}`, data: `action=set_lang&code=${item1.code}` },
      style: "primary",
      color: "#1E293B",
      height: "sm",
      flex: 1,
      margin: "sm"
    });

    if (i + 1 < langItems.length) {
      const item2 = langItems[i + 1];
      row.push({
        type: "button",
        action: { type: "postback", label: `${item2.icon} ${item2.label}`, data: `action=set_lang&code=${item2.code}` },
        style: "primary",
        color: "#1E293B",
        height: "sm",
        flex: 1,
        margin: "sm"
      });
    } else {
      row.push({ type: "filler", flex: 1 });
    }

    langRows.push({ type: "box", layout: "horizontal", contents: row, margin: "md" });
  }

  const msg = {
    type: "flex",
    altText: "語言設定控制台",
    contents: {
      type: "bubble",
      size: "mega",
      body: {
        type: "box",
        layout: "vertical",
        backgroundColor: "#0F172A",
        paddingAll: "20px",
        contents: [
          {
            type: "box",
            layout: "horizontal",
            contents: [
              { type: "text", text: "⚙️ SYSTEM CONFIG", color: "#38BDF8", weight: "bold", size: "xs", flex: 1 },
              { type: "text", text: "v4.0", color: "#64748B", size: "xs", align: "end" }
            ],
            paddingBottom: "md"
          },
          { type: "separator", color: "#334155" },
          { type: "text", text: i18n["zh-TW"].menuTitle, weight: "bold", size: "xl", color: "#F8FAFC", margin: "md", align: "center" },
          { type: "text", text: "TARGET LANGUAGE SELECTOR", weight: "bold", size: "xxs", color: "#38BDF8", margin: "xs", align: "center" },
          { type: "box", layout: "vertical", margin: "lg", contents: langRows },
          { type: "separator", color: "#334155", margin: "xl" },
          { type: "text", text: "ADVANCED SETTINGS", color: "#64748B", size: "xxs", margin: "lg" },
          {
            type: "button",
            action: { type: "postback", label: "🏭 設定行業別", data: "action=show_industry_menu" },
            style: "primary",
            color: "#10B981",
            margin: "md",
            height: "sm"
          },
          {
            type: "button",
            action: { type: "postback", label: "❌ 清除語言設定", data: "action=set_lang&code=cancel" },
            style: "secondary",
            color: "#EF4444",
            margin: "sm",
            height: "sm"
          }
        ]
      }
    }
  };

  if (replyToken) {
    try {
      await client.replyMessage(replyToken, msg);
      return;
    } catch (e) {
      console.error(
        "sendMenu reply 失敗，改用 push（會計入額度）：",
        e.response?.data || e.message
      );
    }
  }

  try {
    await linePush(gid, msg, "選單");
  } catch (e) {
    console.error("sendMenu 失敗:", e.response?.data || e.message);
    if (e.response?.status === 429 && retry < 3) {
      await new Promise(r => setTimeout(r, (retry + 1) * 10000));
      return sendMenu(gid, { retry: retry + 1 });
    }
  }
}

function buildIndustryMenu() {
  const industries = getEnabledIndustryNames();
  const buttons = industries.map(ind => ({
    type: "button",
    action: { type: "postback", label: ind, data: `action=set_industry&industry=${encodeURIComponent(ind)}` },
    style: "primary",
    color: "#334155",
    height: "sm",
    margin: "xs"
  }));

  if (!buttons.length) {
    buttons.push({ type: "text", text: "目前尚未建立可用行業類別", color: "#CBD5E1", size: "sm", wrap: true });
  }

  return {
    type: "flex",
    altText: "行業模式選擇",
    contents: {
      type: "bubble",
      size: "mega",
      body: {
        type: "box",
        layout: "vertical",
        backgroundColor: "#0F172A",
        paddingAll: "20px",
        contents: [
          { type: "text", text: "INDUSTRY MODE", color: "#38BDF8", weight: "bold", size: "xs" },
          { type: "text", text: "選擇行業類別", weight: "bold", size: "xl", color: "#F8FAFC", margin: "sm" },
          { type: "separator", color: "#334155", margin: "md" },
          { type: "box", layout: "vertical", margin: "lg", contents: buttons },
          { type: "separator", color: "#334155", margin: "xl" },
          {
            type: "button",
            action: { type: "postback", label: "🚫 清除設定 / 不指定", data: "action=set_industry&industry=" },
            style: "secondary",
            color: "#EF4444",
            margin: "lg",
            height: "sm"
          }
        ]
      }
    }
  };
}

const webhookLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false
});

const adminLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false
});

const adminAuth = basicAuth({
  users: { [process.env.ADMIN_USER]: process.env.ADMIN_PASS },
  challenge: false,
  safe: true, // timing-safe 比較，避免帳密被時間差推敲
  unauthorizedResponse: () => ({ success: false, error: "未登入或帳號密碼錯誤" })
});

/*
  注意：public/ 是完全公開的靜態目錄。
  /admin 這組 API 有 basic auth 保護，但後台「頁面本身」（HTML/JS）沒有，
  任何人都能直接開啟並看到後台介面結構。

  設定 PROTECT_ADMIN_STATIC=1 可以把檔名含 admin 的靜態檔一併納入驗證。
  這裡使用 challenge: true，瀏覽器才會跳出輸入帳密的視窗。
  預設關閉，以免影響現有前端的載入方式。
*/
if (process.env.PROTECT_ADMIN_STATIC === "1") {
  const staticAdminAuth = basicAuth({
    users: { [process.env.ADMIN_USER]: process.env.ADMIN_PASS },
    challenge: true,
    safe: true
  });

  app.use((req, res, next) => {
    if (/admin/i.test(req.path)) return staticAdminAuth(req, res, next);
    return next();
  });
}

app.use(express.static(path.join(__dirname, "public")));

const adminRouter = express.Router();
adminRouter.use(adminLimiter);
adminRouter.use(adminAuth);
adminRouter.use(express.json({ limit: "1mb" }));

adminRouter.get("/constants", async (req, res) => {
  await loadIndustryMaster();
  res.json({ success: true, SUPPORTED_LANGS, industries: getEnabledIndustryNames() });
});

adminRouter.get("/dashboard", async (req, res) => {
  try {
    await loadIndustryMaster();

    const monthKey = getMonthKey();
    const now = new Date();
    const expiringThreshold = new Date(now);
    expiringThreshold.setDate(expiringThreshold.getDate() + 7);

    const allGids = getAllKnownGroupIds();
    const groupsWithIndustry = allGids.filter(gid => !!groupIndustry.get(gid)).length;
    const groupsWithLang = allGids.filter(
      gid => (groupLang.get(gid) || new Set()).size > 0
    ).length;

    const langUsage = {};
    Object.keys(SUPPORTED_LANGS).forEach(code => {
      langUsage[code] = 0;
    });
    allGids.forEach(gid => {
      (groupLang.get(gid) || new Set()).forEach(code => {
        langUsage[code] = (langUsage[code] || 0) + 1;
      });
    });

    const [logSnapshot, subscriptionSnapshot, usageSnapshot] = await Promise.all([
      db.collection("adminLogs").orderBy("createdAt", "desc").limit(20).get(),
      db.collection("userSubscriptions").get(),
      db.collection("usageMonthly").where("monthKey", "==", monthKey).get(),
    ]);

    const usageByUser = new Map();
    let monthlyTranslations = 0;
    let monthlyChars = 0;

    usageSnapshot.forEach(doc => {
      const usage = doc.data();
      const userId = usage.userId;
      const translationCount = Number(usage.translationCount || 0);
      const charCount = Number(usage.charCount || 0);

      if (userId) {
        usageByUser.set(userId, {
          translationCount,
          charCount,
          monthKey: usage.monthKey || monthKey,
        });
      }

      monthlyTranslations += translationCount;
      monthlyChars += charCount;
    });

    const subscriptionStatus = {
      trial: 0,
      active: 0,
      manualActive: 0,
      inactive: 0,
      paymentFailed: 0,
    };

    const quotaAlerts = {
      normal: 0,
      warning80: 0,
      exhausted: 0,
      unlimited: 0,
    };

    const expiringSoon = [];

    subscriptionSnapshot.forEach(doc => {
      const sub = doc.data();
      const userId = doc.id;
      const status = normalizeSubscriptionStatus(sub.status);
      const manualOverride = normalizeManualOverride(sub.manualOverride);
      const usage = usageByUser.get(userId) || {
        translationCount: 0,
        charCount: 0,
      };

      if (status === SUBSCRIPTION_STATUS.TRIAL) subscriptionStatus.trial++;
      else if (status === SUBSCRIPTION_STATUS.ACTIVE) subscriptionStatus.active++;
      else if (status === SUBSCRIPTION_STATUS.MANUAL_ACTIVE) subscriptionStatus.manualActive++;
      else if (status === SUBSCRIPTION_STATUS.PAYMENT_FAILED) subscriptionStatus.paymentFailed++;
      else subscriptionStatus.inactive++;

      const quota = Number(sub.monthlyQuota || 0);
      const used = Number(usage.translationCount || 0);

      if (quota <= 0) {
        quotaAlerts.unlimited++;
      } else if (used >= quota) {
        quotaAlerts.exhausted++;
      } else if (used / quota >= 0.8) {
        quotaAlerts.warning80++;
      } else {
        quotaAlerts.normal++;
      }

      const expiresAt = status === SUBSCRIPTION_STATUS.TRIAL
        ? toDateSafe(sub.trialEndsAt)
        : toDateSafe(sub.currentPeriodEnd);

      if (
        expiresAt &&
        expiresAt >= now &&
        expiresAt <= expiringThreshold &&
        status !== SUBSCRIPTION_STATUS.INACTIVE &&
        status !== SUBSCRIPTION_STATUS.PAYMENT_FAILED
      ) {
        expiringSoon.push({
          userId,
          status,
          plan: sub.plan || "",
          expiresAt,
          used,
          quota,
        });
      }
    });

    expiringSoon.sort((a, b) => a.expiresAt - b.expiresAt);

    const recentLogs = logSnapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data(),
    }));

    res.json({
      success: true,
      stats: {
        totalGroups: allGids.length,
        groupsWithLang,
        groupsWithIndustry,
        totalIndustries: industryMasterDocs.length,
        enabledIndustries: getEnabledIndustryNames().length,
        langUsage,

        monthKey,
        monthlyTranslations,
        monthlyChars,
        subscriptionStatus,
        quotaAlerts,
        expiringSoonCount: expiringSoon.length,
      },
      expiringSoon: expiringSoon.slice(0, 10),
      recentLogs,
    });
  } catch (e) {
    console.error("GET /admin/dashboard:", e.message);
    res.status(500).json({ success: false, error: e.message });
  }
});

adminRouter.get("/groups", async (req, res) => {
  try {
    const monthKey = getMonthKey();
    const allGids = getAllKnownGroupIds();

    const inviterIds = [
      ...new Set(
        allGids
          .map(gid => groupInviter.get(gid))
          .filter(Boolean)
      ),
    ];

    const [subscriptionDocs, usageDocs] = await Promise.all([
      Promise.all(
        inviterIds.map(async userId => [
          userId,
          await getSubscriptionByUserId(userId),
        ])
      ),
      Promise.all(
        inviterIds.map(async userId => [
          userId,
          await getMonthlyUsage(userId, monthKey),
        ])
      ),
    ]);

    const subscriptionByUser = new Map(subscriptionDocs);
    const usageByUser = new Map(usageDocs);

    const groups = await Promise.all(
      allGids.map(async gid => {
        const inviter = groupInviter.get(gid) || null;
        let inviterName = null;

        // 原本每個群組固定打 3 次 LINE API，群組一多就會非常慢且容易撞 rate limit
        const summary = await getGroupSummaryCached(gid);
        const groupName = summary?.groupName ?? null;
        const memberCount = summary?.memberCount ?? null;

        if (inviter) {
          inviterName = await getGroupMemberDisplayName(gid, inviter);
        }

        const rawSub = inviter ? subscriptionByUser.get(inviter) : null;
        const rawUsage = inviter
          ? usageByUser.get(inviter)
          : { translationCount: 0, charCount: 0, monthKey };

        const subscription = rawSub
          ? {
              status: normalizeSubscriptionStatus(rawSub.status),
              plan: rawSub.plan || "",
              monthlyQuota: Number(rawSub.monthlyQuota || 0),
              maxGroups: Number(rawSub.maxGroups || 0),
              trialEndsAt: rawSub.trialEndsAt || null,
              currentPeriodEnd: rawSub.currentPeriodEnd || null,
              manualOverride: normalizeManualOverride(rawSub.manualOverride),
            }
          : null;

        const usage = {
          translationCount: Number(rawUsage?.translationCount || 0),
          charCount: Number(rawUsage?.charCount || 0),
          monthKey: rawUsage?.monthKey || monthKey,
        };

        const quota = subscription?.monthlyQuota ?? 0;
        const used = usage.translationCount;
        const usagePercent = quota > 0
          ? Math.round((used / quota) * 100)
          : null;

        const langs = [...(groupLang.get(gid) || new Set())];
        const joinInfo = joinedGroups.get(gid) || null;

        /*
          setupState 讓後台一眼看出群組卡在哪一步：
            BLOCKED     在封鎖清單裡，成員發言完全不會被翻譯
            JOINED      機器人已加入，但還沒有人操作過設定
            NO_LANGUAGE 有人開始設定但沒選語言，翻譯不會運作
            READY       正常運作中

          BLOCKED 必須排在最前面判斷。被封鎖的群組就算還留著語言設定，
          實際上一句話都不會翻 —— 顯示「運作中」會害管理員判斷錯誤。
        */
        const isBlocked = deletedGroups.has(gid);
        const setupState = isBlocked
          ? "BLOCKED"
          : (langs.length > 0
              ? "READY"
              : (inviter ? "NO_LANGUAGE" : "JOINED"));

        return {
          gid,
          groupName: groupName || joinInfo?.groupName || null,
          memberCount,
          langs,
          setupState,
          blocked: isBlocked,
          // 行程彙整：後台才看得出這個群組是不是走這條路、記了幾筆
          scheduleActive: isScheduleGroup(gid),
          scheduleCount: groupSchedules.get(gid)?.items.size || 0,
          joinedAt: joinInfo?.joinedAt || null,
          industry: groupIndustry.get(gid) || null,
          inviter,
          inviterName,
          subscription,
          usage: {
            ...usage,
            usagePercent,
            quotaState: quota <= 0
              ? "UNLIMITED"
              : used >= quota
                ? "EXHAUSTED"
                : usagePercent >= 80
                  ? "WARNING"
                  : "NORMAL",
          },
        };
      })
    );

    res.json({ success: true, monthKey, groups });
  } catch (e) {
    console.error("GET /admin/groups:", e.message);
    res.status(500).json({ success: false, error: e.message });
  }
});
adminRouter.get("/groups/:gid", async (req, res) => {
  try {
    const { gid } = req.params;
    const inviter = groupInviter.get(gid) || null;

    let inviterName = null;

    const summary = await getGroupSummaryCached(gid);
    const groupName = summary?.groupName ?? null;
    const memberCount = summary?.memberCount ?? null;

    if (inviter) {
      inviterName = await getGroupMemberDisplayName(gid, inviter);
    }

    res.json({
      success: true,
      group: {
        gid,
        groupName,
        memberCount,
        langs: [...(groupLang.get(gid) || new Set())],
        industry: groupIndustry.get(gid) || null,
        inviter,
        inviterName
      }
    });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});


adminRouter.put("/groups/:gid/settings", async (req, res) => {
  try {
    const { gid } = req.params;
    const langs = Array.isArray(req.body.langs) ? req.body.langs.filter(code => SUPPORTED_LANGS[code]) : [];
    const industry = String(req.body.industry || "").trim();
    const inviter = String(req.body.inviter || "").trim();

    if (industry && !isValidIndustry(industry)) {
      return res.status(400).json({ success: false, error: i18n["zh-TW"].invalidIndustry });
    }
    if (inviter && !isValidLineUserId(inviter)) {
      return res.status(400).json({ success: false, error: i18n["zh-TW"].invalidUserId });
    }
    if (inviter) {
  const bindCheck = await canBindGroupToInviter(inviter, gid);
  if (!bindCheck.ok) {
    return res.status(400).json({
      success: false,
      error: bindCheck.message,
      code: bindCheck.code,
    });
  }
}

    groupLang.set(gid, new Set(langs));
    if (industry) groupIndustry.set(gid, industry); else groupIndustry.delete(gid);
    if (inviter) groupInviter.set(gid, inviter); else groupInviter.delete(gid);

    await Promise.all([
      saveLangForGroup(gid),
      saveIndustryForGroup(gid),
      saveInviterForGroup(gid)
    ]);

    await addAdminLog("UPSERT_GROUP_SETTINGS", `更新群組 ${gid} 設定`, req.auth.user, { gid, langs, industry, inviter });

    res.json({ success: true, group: { gid, langs, industry: industry || null, inviter: inviter || null } });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

/*
  行程記錄的後台維護。

  一定要能刪：抽取是 LLM 做的，會把航班時間看成日期、或是認錯公司，
  而彙整每週都會把錯的那筆再列一次。沒有刪除的方法，錯誤就永遠留著。
*/
adminRouter.get("/groups/:gid/schedule", (req, res) => {
  const { gid } = req.params;
  const st = groupSchedules.get(gid);
  const todayYMD = taipeiYMD();

  const items = [...(st?.items || new Map()).entries()]
    .map(([key, v]) => ({ key, ...v, expired: v.endDate < todayYMD }))
    .sort((a, b) => (a.startDate < b.startDate ? -1 : a.startDate > b.startDate ? 1 : 0));

  res.json({
    success: true,
    gid,
    mode: st?.mode || "auto",
    active: isScheduleGroup(gid),
    lastWeeklyKey: st?.lastWeeklyKey || null,
    lastMonthlyKey: st?.lastMonthlyKey || null,
    items
  });
});

adminRouter.delete("/groups/:gid/schedule/:key", async (req, res) => {
  try {
    const { gid, key } = req.params;
    const st = groupSchedules.get(gid);
    if (!st?.items.has(key)) {
      return res.status(404).json({ success: false, error: "找不到這筆記錄" });
    }
    st.items.delete(key);
    await persistSchedule(gid);
    await addAdminLog("DELETE_SCHEDULE_ITEM", `刪除群組 ${gid} 的行程 ${key}`, req.auth.user, { gid, key });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

adminRouter.put("/groups/:gid/schedule-mode", async (req, res) => {
  try {
    const { gid } = req.params;
    const mode = req.body?.mode;
    if (!["auto", "on", "off"].includes(mode)) {
      return res.status(400).json({ success: false, error: "mode 必須是 auto / on / off" });
    }
    getScheduleState(gid).mode = mode;
    await persistSchedule(gid);
    await addAdminLog("SET_SCHEDULE_MODE", `群組 ${gid} 資料彙整設為 ${mode}`, req.auth.user, { gid, mode });
    res.json({ success: true, mode, active: isScheduleGroup(gid) });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

adminRouter.delete("/groups/:gid/settings", async (req, res) => {
  try {
    const { gid } = req.params;

    /*
      預設維持原行為：後台手動刪除 = 永久封鎖。
      只清設定不封鎖請帶 ?blocklist=false（客戶要重新設定語言時用，
      不必再跑一次解除封鎖）。
    */
    const blocklist = req.query.blocklist !== "false";

    await deleteGroupSettings(gid, {
      blocklist,
      reason: `後台由 ${req.auth.user} 刪除`
    });

    await addAdminLog(
      "DELETE_GROUP_SETTINGS",
      `刪除群組 ${gid} 設定${blocklist ? "（並封鎖）" : "（未封鎖）"}`,
      req.auth.user,
      { gid, blocklist }
    );
    res.json({ success: true, gid, blocked: blocklist });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});
adminRouter.get("/token-usage", (req, res) => {
  const {
    promptTokens, cachedTokens, cacheWriteTokens, completionTokens, calls
  } = tokenStats;

  /*
    快取是否划算的判斷依據。
    寫入 1.25 倍、讀取 0.1 倍、未快取 1.0 倍，
    所以每寫一次要有大約 0.28 次以上的讀取才回本。
    比值明顯小於 1 就代表在付溢價卻收不到折扣，那時不如不要快取。
  */
  const readWriteRatio = cacheWriteTokens > 0
    ? Number((cachedTokens / cacheWriteTokens).toFixed(2))
    : null;

  const uncachedPrompt = Math.max(promptTokens - cachedTokens - cacheWriteTokens, 0);

  // 以未快取價為 1 的相對成本，方便直接比較「有沒有比不快取便宜」
  const relativeInputCost = promptTokens > 0
    ? Number(((uncachedPrompt + cacheWriteTokens * 1.25 + cachedTokens * 0.1) / promptTokens).toFixed(3))
    : null;

  res.json({
    success: true,
    since: tokenStats.since,
    calls,
    promptTokens,
    completionTokens,
    cachedTokens,
    cacheWriteTokens,
    reasoningTokens: tokenStats.reasoningTokens,
    reasoningRatio: completionTokens > 0
      ? Number((tokenStats.reasoningTokens / completionTokens).toFixed(2))
      : null,
    uncachedPrompt,
    readWriteRatio,
    relativeInputCost,
    hint: cacheWriteTokens === 0 && cachedTokens === 0
      ? "完全沒有快取活動，可能是 prompt 未達 1024 token 門檻"
      : (readWriteRatio !== null && readWriteRatio < 1
          ? "讀取少於寫入，目前在付快取溢價卻沒賺回來"
          : "快取讀取正常"),
    byModel: tokenStats.byModel
  });
});

adminRouter.get("/groups-blocked", async (req, res) => {
  try {
    const snapshot = await db.collection("deletedGroups")
      .orderBy("deletedAt", "desc")
      .get();

    const items = await Promise.all(
      snapshot.docs.map(async doc => {
        const data = doc.data();
        let groupName = data.groupName || null;

        /*
          舊的封鎖紀錄沒有存 groupName。
          bot 通常已經不在群組裡，查詢多半會失敗，但成本很低（有快取），
          萬一是「還在群組但被後台封鎖」的情況就能補到名稱。
          查不到就給 null，前端自行顯示 gid。
        */
        if (!groupName) {
          const summary = await getGroupSummaryCached(doc.id);
          groupName = summary?.groupName || null;
        }

        let inviterName = null;
        if (data.inviterUserId) {
          inviterName = await getGroupMemberDisplayName(doc.id, data.inviterUserId);
        }

        return {
          gid: doc.id,
          ...data,
          groupName,
          inviterName,
          // 前端可直接顯示這欄，不必自己判斷有沒有名稱
          displayName: groupName || `(未命名群組) ${doc.id.slice(0, 10)}…`
        };
      })
    );

    res.json({ success: true, items });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});
// ✅ 後台手動解除封鎖（讓群組可以重新綁定）
adminRouter.delete("/groups/:gid/blocked", async (req, res) => {
  try {
    const { gid } = req.params;

    // 先讀出名稱再刪，否則刪掉就查不到了，log 會只剩 gid
    let groupName = null;
    try {
      const doc = await db.collection("deletedGroups").doc(gid).get();
      groupName = doc.exists ? (doc.data().groupName || null) : null;
    } catch {
      // 讀不到不影響解除封鎖
    }

    await db.collection("deletedGroups").doc(gid).delete();
    deletedGroups.delete(gid);
    await addAdminLog(
      "UNBLOCK_GROUP",
      `解除封鎖群組 ${groupName ? `${groupName} (${gid})` : gid}`,
      req.auth.user,
      { gid, groupName }
    );
    res.json({ success: true, gid });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

adminRouter.post("/groups/:gid/send-menu", async (req, res) => {
  try {
    await sendMenu(req.params.gid);
    await addAdminLog("SEND_GROUP_MENU", `推送設定選單到群組 ${req.params.gid}`, req.auth.user, { gid: req.params.gid });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

adminRouter.get("/industries", async (req, res) => {
  try {
    await loadIndustryMaster();
    const items = industryMasterDocs.sort((a, b) => (a.sortOrder || 9999) - (b.sortOrder || 9999));
    res.json({ success: true, items });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

adminRouter.post("/industries", async (req, res) => {
  try {
    const name = String(req.body.name || "").trim();
    const sortOrder = Number(req.body.sortOrder || 9999);
    const enabled = req.body.enabled !== false;

    if (!name) return res.status(400).json({ success: false, error: "name 不可空白" });

    await loadIndustryMaster();
    if (industryMasterDocs.some(x => x.name === name)) {
      return res.status(400).json({ success: false, error: "行業名稱已存在" });
    }

    const ref = await db.collection("systemIndustries").add({
      name,
      sortOrder,
      enabled,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });

    await loadIndustryMaster({ force: true });
    await addAdminLog("CREATE_INDUSTRY", `新增行業 ${name}`, req.auth.user, { id: ref.id, name });
    res.json({ success: true, item: { id: ref.id, name, sortOrder, enabled } });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

adminRouter.put("/industries/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const name = String(req.body.name || "").trim();
    const sortOrder = Number(req.body.sortOrder ?? 9999);
    const enabled = req.body.enabled !== false;
    const promptContext = String(req.body.promptContext || "").trim();

    if (!name) return res.status(400).json({ success: false, error: "name 不可空白" });

    await loadIndustryMaster();
    const exists = industryMasterDocs.find(x => x.id === id);
    if (!exists) return res.status(404).json({ success: false, error: "找不到此行業" });

    const ref = db.collection("systemIndustries").doc(id);
    await ref.set(
      {
        name,
        sortOrder,
        enabled,
        promptContext,
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      },
      { merge: true }
    );

    await loadIndustryMaster({ force: true });
    await addAdminLog("UPDATE_INDUSTRY", `更新行業 ${id} → ${name}`, req.auth.user, { id, name, sortOrder, enabled, promptContext });

    res.json({ success: true, id, name, sortOrder, enabled, promptContext });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

adminRouter.delete("/industries/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const doc = await db.collection("systemIndustries").doc(id).get();
    const name = doc.exists ? doc.data().name : null;
    await db.collection("systemIndustries").doc(id).delete();
    await loadIndustryMaster({ force: true });
    await addAdminLog("DELETE_INDUSTRY", `刪除行業 ${name || id}`, req.auth.user, { id, name });
    res.json({ success: true, id });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

/* ───────────────────────── 客戶公司主檔 ───────────────────────── */

adminRouter.get("/companies", async (req, res) => {
  try {
    await loadCompanyMaster({ force: req.query.fresh === "1" });
    const items = [...companyMasterDocs].sort((a, b) =>
      String(a.code || "").localeCompare(String(b.code || ""), "en")
    );
    res.json({ success: true, items });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

adminRouter.post("/companies", async (req, res) => {
  try {
    const item = normalizeCompanyInput(req.body);
    if (!item) return res.status(400).json({ success: false, error: "代碼、簡稱、全名至少要填一個" });
    if (!item.short && !item.fullName) {
      return res.status(400).json({ success: false, error: "簡稱和全名至少要填一個" });
    }

    await loadCompanyMaster({ force: true });
    const id = companyDocId(item.code) || db.collection("companies").doc().id;
    if (companyMasterDocs.some(x => x.id === id)) {
      return res.status(400).json({ success: false, error: `代碼 ${item.code} 已存在，請直接編輯那一筆` });
    }

    await db.collection("companies").doc(id).set({
      ...item,
      enabled: true,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });

    await loadCompanyMaster({ force: true });
    await addAdminLog("CREATE_COMPANY", `新增客戶 ${item.short || item.fullName}`, req.auth.user, { id, ...item });
    res.json({ success: true, item: { id, ...item, enabled: true } });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

adminRouter.put("/companies/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const item = normalizeCompanyInput(req.body);
    if (!item) return res.status(400).json({ success: false, error: "代碼、簡稱、全名至少要填一個" });

    const ref = db.collection("companies").doc(id);
    if (!(await ref.get()).exists) {
      return res.status(404).json({ success: false, error: "找不到這筆客戶" });
    }

    await ref.set(
      { ...item, enabled: req.body.enabled !== false, updatedAt: admin.firestore.FieldValue.serverTimestamp() },
      { merge: true }
    );

    await loadCompanyMaster({ force: true });
    await addAdminLog("UPDATE_COMPANY", `更新客戶 ${item.short || item.fullName}`, req.auth.user, { id, ...item });
    res.json({ success: true, id, ...item });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

adminRouter.delete("/companies/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const doc = await db.collection("companies").doc(id).get();
    const label = doc.exists ? (doc.data().short || doc.data().fullName) : id;
    await db.collection("companies").doc(id).delete();
    await loadCompanyMaster({ force: true });
    await addAdminLog("DELETE_COMPANY", `刪除客戶 ${label}`, req.auth.user, { id, label });
    res.json({ success: true, id });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

/**
 * 批次匯入。mode=replace 會先清掉現有的，merge 則是有就更新、沒有就新增。
 * 用 batch 寫入，500 筆一批（Firestore 單批上限）。
 */
adminRouter.post("/companies/import", async (req, res) => {
  try {
    const rows = Array.isArray(req.body.items) ? req.body.items : [];
    const mode = req.body.mode === "replace" ? "replace" : "merge";
    if (!rows.length) return res.status(400).json({ success: false, error: "沒有可匯入的資料" });

    const items = [];
    const seen = new Set();
    let skipped = 0;
    for (const raw of rows) {
      const item = normalizeCompanyInput(raw);
      if (!item || (!item.short && !item.fullName)) { skipped++; continue; }
      const id = companyDocId(item.code) || companyDocId(item.short) || db.collection("companies").doc().id;
      if (seen.has(id)) { skipped++; continue; }   // 同一次匯入裡重複的代碼只取第一筆
      seen.add(id);
      items.push({ id, item });
    }
    if (!items.length) return res.status(400).json({ success: false, error: "每一列都缺簡稱和全名，沒有東西可匯入" });

    await loadCompanyMaster({ force: true });
    const existing = new Set(companyMasterDocs.map(x => x.id));

    if (mode === "replace") {
      const stale = companyMasterDocs.filter(x => !seen.has(x.id));
      for (let i = 0; i < stale.length; i += 500) {
        const batch = db.batch();
        stale.slice(i, i + 500).forEach(x => batch.delete(db.collection("companies").doc(x.id)));
        await batch.commit();
      }
    }

    for (let i = 0; i < items.length; i += 500) {
      const batch = db.batch();
      items.slice(i, i + 500).forEach(({ id, item }) => {
        const payload = {
          ...item,
          enabled: true,
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        };
        if (!existing.has(id)) payload.createdAt = admin.firestore.FieldValue.serverTimestamp();
        batch.set(db.collection("companies").doc(id), payload, { merge: true });
      });
      await batch.commit();
    }

    const added = items.filter(x => !existing.has(x.id)).length;
    const updated = items.length - added;
    await loadCompanyMaster({ force: true });
    await addAdminLog("IMPORT_COMPANIES",
      `匯入客戶主檔（${mode}）新增 ${added} 更新 ${updated} 略過 ${skipped}`,
      req.auth.user, { mode, added, updated, skipped });

    res.json({ success: true, added, updated, skipped, total: companyMasterDocs.length });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

adminRouter.get("/logs", async (req, res) => {
  try {
    const q = String(req.query.q || "").trim().toLowerCase();
    const action = String(req.query.action || "").trim();
    const snapshot = await db.collection("adminLogs").orderBy("createdAt", "desc").limit(200).get();
    let items = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));

    if (action) items = items.filter(x => x.action === action);
    if (q) {
      items = items.filter(x => [x.action, x.detail, x.actor, JSON.stringify(x.extra || {})].join(" ").toLowerCase().includes(q));
    }

    res.json({ success: true, items });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

adminRouter.get("/subscriptions", async (req, res) => {
  try {
    const snapshot = await db.collection("userSubscriptions").get();

    const items = await Promise.all(
      snapshot.docs.map(async (doc) => {
        const userId = doc.id;
        const displayName = await getUserDisplayNameByUserId(userId);
        const groupsCount = await countGroupsByInviter(userId);

        return {
          userId,
          displayName: displayName || "",
          groupsCount,
          ...doc.data(),
        };
      })
    );

    res.json({ success: true, items });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});


adminRouter.get("/subscription-defaults", async (req, res) => {
  try {
    const defaults = await getSubscriptionDefaults();
    res.json({ success: true, defaults });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

adminRouter.put("/subscription-defaults", async (req, res) => {
  try {
    const ref = db.collection("systemSettings").doc("subscriptionDefaults");
    const snap = await ref.get();

    const defaults = normalizeSubscriptionDefaults(req.body || {});
    const payload = {
      ...defaults,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    if (!snap.exists) {
      payload.createdAt = admin.firestore.FieldValue.serverTimestamp();
    }

    await ref.set(payload, { merge: true });

    await addAdminLog(
      "UPDATE_SUBSCRIPTION_DEFAULTS",
      "subscriptionDefaults",
      req.auth.user,
      defaults
    );

    res.json({ success: true, defaults });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

adminRouter.get("/subscriptions/:userId", async (req, res) => {
  try {
    const userId = req.params.userId;
    const sub = await getSubscriptionByUserId(userId);
    const usage = await getMonthlyUsage(userId);
    const groupsCount = await countGroupsByInviter(userId);
    const displayName = await getUserDisplayNameByUserId(userId);

    res.json({
      success: true,
      userId,
      displayName: displayName || "",
      subscription: sub
        ? {
            ...sub,
            userId,
            displayName: displayName || "",
          }
        : null,
      usage,
      groupsCount,
    });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ✅ 新增：刪除使用者授權資料
adminRouter.delete("/subscriptions/:userId", async (req, res) => {
  try {
    const { userId } = req.params;
    if (!userId) return res.status(400).json({ success: false, error: "缺少 userId" });

    await db.collection("userSubscriptions").doc(userId).delete();
    invalidateSubscriptionCache(userId);

    await addAdminLog(
      "DELETE_SUBSCRIPTION",
      `刪除使用者授權 ${userId}`,
      req.auth.user,
      { userId }
    );

    res.json({ success: true, userId });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});
// 設定授權
adminRouter.put("/subscriptions/:userId/config", async (req, res) => {
  try {
    const { userId } = req.params;
    if (!isValidLineUserId(userId)) {
      return res.status(400).json({ error: "userId 格式不正確" });
    }

    const {
      status,
      plan,
      lastPaymentStatus,
      trialEndsAt,
      currentPeriodEnd,
      maxGroups,
      monthlyQuota,
      manualOverride,
      manualReason,
    } = req.body;

    const payload = {
      userId,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    if (status !== undefined)           payload.status           = normalizeSubscriptionStatus(status);
    if (plan !== undefined)             payload.plan             = String(plan || "").trim();
    if (lastPaymentStatus !== undefined) payload.lastPaymentStatus = String(lastPaymentStatus || "").trim();
    if (maxGroups !== undefined)        payload.maxGroups        = toSafeInt(maxGroups, 0, 0);
    if (monthlyQuota !== undefined)     payload.monthlyQuota     = toSafeInt(monthlyQuota, 0, 0);
    if (manualOverride !== undefined)   payload.manualOverride   = normalizeManualOverride(manualOverride);
    if (manualReason !== undefined)     payload.manualReason     = String(manualReason || "").trim();

    const trialDate = parseOptionalDateInput(trialEndsAt);
    if (trialDate !== undefined)        payload.trialEndsAt      = trialDate;

    const periodDate = parseOptionalDateInput(currentPeriodEnd);
    if (periodDate !== undefined)       payload.currentPeriodEnd = periodDate;

    const ref = db.collection("userSubscriptions").doc(userId);
    const snap = await ref.get();
    if (!snap.exists) payload.createdAt = admin.firestore.FieldValue.serverTimestamp();

    await ref.set(payload, { merge: true });
    invalidateSubscriptionCache(userId);

    await addAdminLog("subscription_config", `設定授權 ${userId}`, "admin", payload);

    res.json({ ok: true });
  } catch (e) {
    console.error("PUT /subscriptions/:userId/config 錯誤:", e.message);
    res.status(500).json({ error: e.message });
  }
});
adminRouter.put("/subscriptions/:userId/manual", async (req, res) => {
  try {
    const userId = req.params.userId;
    const defaults = await getSubscriptionDefaults();

    const action = normalizeManualAction(req.body?.action);
    const plan = String(req.body?.plan ?? defaults.manualPlan).trim() || defaults.manualPlan;
    const days = toSafeInt(req.body?.days, defaults.manualDays, 1);
    const maxGroups = toSafeInt(req.body?.maxGroups, defaults.manualMaxGroups, 0);
    const monthlyQuota = toSafeInt(req.body?.monthlyQuota, defaults.manualMonthlyQuota, 0);
    const reason = String(req.body?.reason || "").trim();

    const ref = db.collection("userSubscriptions").doc(userId);
    const snap = await ref.get();
    const current = snap.exists ? snap.data() : null;

    if (action === "activate") {
      const now = new Date();
      const currentEnd = toDateSafe(current?.currentPeriodEnd);
      const baseDate = currentEnd && currentEnd > now ? currentEnd : now;

      const end = new Date(baseDate);
      end.setDate(end.getDate() + days);

      const payload = {
        userId,
        status: SUBSCRIPTION_STATUS.MANUAL_ACTIVE,
        plan,
        currentPeriodEnd: end,
        maxGroups,
        monthlyQuota,
        manualOverride: MANUAL_OVERRIDE.NONE,
        manualReason: reason || "admin manual activate",
        lastPaymentStatus: "manual",
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      };

      if (!snap.exists) {
        payload.createdAt = admin.firestore.FieldValue.serverTimestamp();
        payload.usedQuota = 0;
      }

      await ref.set(payload, { merge: true });
    } else if (action === "deactivate") {
      const payload = {
        userId,
        status: SUBSCRIPTION_STATUS.INACTIVE,
        manualOverride: MANUAL_OVERRIDE.NONE,
        manualReason: reason || "admin manual deactivate",
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      };

      if (!snap.exists) {
        payload.createdAt = admin.firestore.FieldValue.serverTimestamp();
      }

      await ref.set(payload, { merge: true });
    } else if (action === "force_active") {
      const payload = {
        userId,
        manualOverride: MANUAL_OVERRIDE.FORCE_ACTIVE,
        manualReason: reason || "admin force active",
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      };

      if (!snap.exists) {
        payload.createdAt = admin.firestore.FieldValue.serverTimestamp();
        payload.status = SUBSCRIPTION_STATUS.MANUAL_ACTIVE;
        payload.usedQuota = 0;
      }

      await ref.set(payload, { merge: true });
    } else if (action === "force_inactive") {
      const payload = {
        userId,
        manualOverride: MANUAL_OVERRIDE.FORCE_INACTIVE,
        manualReason: reason || "admin force inactive",
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      };

      if (!snap.exists) {
        payload.createdAt = admin.firestore.FieldValue.serverTimestamp();
      }

      await ref.set(payload, { merge: true });
    } else if (action === "clear_override") {
      await ref.set(
        {
          manualOverride: MANUAL_OVERRIDE.NONE,
          manualReason: "",
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    } else {
      return res.status(400).json({ success: false, error: `不支援的 action: ${action}` });
    }

    invalidateSubscriptionCache(userId);

    await addAdminLog("MANUAL_SUBSCRIPTION", `手動操作 ${userId} → ${action}`, req.auth.user, { userId, action, plan, days, maxGroups, monthlyQuota, reason });

    const updated = await getSubscriptionByUserId(userId);
    res.json({ success: true, userId, subscription: updated });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.use("/admin", adminRouter);
app.get("/ping", (req, res) => res.sendStatus(200));

/*
  行事曆訂閱：把各群組記下來的行程變成一份 .ics，手機／Google 日曆訂閱這個網址就會自動出現。

  網址帶一組密碼（環境變數 CALENDAR_TOKEN，至少 16 個字），沒設就整個關著。
  不放在群組指令裡給 —— 群組裡有工廠的人，這份是所有群組的資料。
    https://（網域）/cal/<CALENDAR_TOKEN>.ics　　　　所有群組
    https://（網域）/cal/<CALENDAR_TOKEN>.ics?g=大成　只要群組名稱有「大成」的

  每次被讀都用當下的記錄重新產生：改期、刪掉、開好票，下次日曆更新就跟著變。
  一律做成「整天」的事件，班機時間寫在標題 —— 抵達時間是當地時間，硬排成時段反而會錯。
*/
const CALENDAR_TOKEN = String(process.env.CALENDAR_TOKEN || "").trim();

function icsEscape(v) {
  return String(v ?? "").replace(/\\/g, "\\\\").replace(/;/g, "\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
}

/** .ics 一行最多 75 bytes，超過要折行（下一行開頭空一格）；中文一個字 3 bytes，不能從字中間切 */
function icsFold(line) {
  if (Buffer.byteLength(line) <= 75) return line;
  const out = [];
  let cur = "", len = 0;
  for (const ch of line) {
    const n = Buffer.byteLength(ch);
    if (len + n > (out.length ? 74 : 75)) { out.push(cur); cur = ""; len = 0; }
    cur += ch; len += n;
  }
  out.push(cur);
  return out.join("\r\n ");
}

const icsDate = ymd => String(ymd).replace(/-/g, "");
const icsNextDay = ymd => new Date(Date.parse(`${ymd}T00:00:00Z`) + 864e5).toISOString().slice(0, 10);
const icsStamp = ms => new Date(ms || Date.now()).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

/** 日曆上的標題：「出境 大成-福吉 CI761 09:05」「出境（未定）聚隆-黎文盛」「✅已開票 大成-福吉」 */
function calendarTitle(it) {
  if (it.category === "開票期限" && it.ticketedAt) return `✅已開票 ${formatSubject(it)}`;
  const what = it.category === "其他" ? (String(it.detail || "").slice(0, 20) || "其他") : it.category;
  const flight = [it.flightNo, it.depTime].filter(Boolean).join(" ");
  return `${what}${it.status === "planned" ? "（未定）" : ""} ${formatSubject(it)}${flight ? " " + flight : ""}`;
}

function buildScheduleIcs(groups) {
  const lines = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//changqing//line-bot schedule//ZH", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    "X-WR-CALNAME:長青行程", "X-WR-TIMEZONE:Asia/Taipei",
    // 請日曆程式每小時來拿一次（Google 日曆不一定照做，它大約幾個小時才更新一次）
    "REFRESH-INTERVAL;VALUE=DURATION:PT1H", "X-PUBLISHED-TTL:PT1H"
  ];
  const now = icsStamp();
  for (const g of groups) {
    for (const [key, it] of g.items) {
      if (!YMD_RE.test(it.startDate || "")) continue;
      const alternative = /或|、/.test(it.dateText || "");
      const last = it.endDate && it.endDate > it.startDate && !alternative ? it.endDate : it.startDate;
      const desc = [
        `群組：${g.name}`,
        it.detail ? `細節：${it.detail}` : "",
        [it.depTime, it.arrTime].filter(Boolean).length ? `時間：${[it.depTime, it.arrTime].filter(Boolean).join("-")}（抵達是當地時間）` : "",
        it.destination ? `目的地：${it.destination}` : "",
        alternative && it.endDate !== it.startDate ? `日期：${it.dateText}` : "",
        it.category === "開票期限" && !it.ticketedAt ? "還沒看到開票" : "",
        it.sourceText ? `原訊息：${String(it.sourceText).slice(0, 300)}` : ""
      ].filter(Boolean).join("\n");
      lines.push(
        "BEGIN:VEVENT",
        `UID:${crypto.createHash("sha1").update(`${g.gid}|${key}`).digest("hex").slice(0, 24)}@changqing-line-bot`,
        `DTSTAMP:${now}`,
        `LAST-MODIFIED:${icsStamp(it.updatedAt)}`,
        `DTSTART;VALUE=DATE:${icsDate(it.startDate)}`,
        `DTEND;VALUE=DATE:${icsDate(icsNextDay(last))}`,
        `SUMMARY:${icsEscape(calendarTitle(it))}`,
        `DESCRIPTION:${icsEscape(desc)}`,
        `CATEGORIES:${icsEscape(it.category)}`,
        "TRANSP:TRANSPARENT",
        "END:VEVENT"
      );
    }
  }
  lines.push("END:VCALENDAR");
  return lines.map(icsFold).join("\r\n") + "\r\n";
}

function tokenMatches(given, expected) {
  const a = Buffer.from(String(given || "")), b = Buffer.from(String(expected || ""));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

app.get("/cal/:file", async (req, res) => {
  const token = String(req.params.file || "").replace(/\.ics$/i, "");
  if (CALENDAR_TOKEN.length < 16 || !tokenMatches(token, CALENDAR_TOKEN)) return res.sendStatus(404);
  try {
    const filter = String(req.query.g || "").trim();
    const groups = [];
    for (const [gid, st] of groupSchedules) {
      if (!isScheduleGroup(gid) || !st.items?.size) continue;
      let name = joinedGroups.get(gid)?.groupName || "";
      if (!name) name = (await getGroupSummaryCached(gid).catch(() => null))?.groupName || "";
      name = name || `群組 ${gid.slice(-6)}`;
      if (filter && !name.includes(filter)) continue;
      groups.push({ gid, name, items: st.items });
    }
    res.set("Content-Type", "text/calendar; charset=utf-8");
    res.set("Cache-Control", "no-cache, no-store");
    res.send(buildScheduleIcs(groups));
    console.log(`📅 行事曆被讀取：${groups.length} 個群組${filter ? `（${filter}）` : ""}`);
  } catch (e) {
    console.error("📅 行事曆產生失敗:", e.message);
    res.sendStatus(500);
  }
});

/*
  通知書下載。刻意放在 /admin 之外 —— 工廠的人要點得開，不可能給他們後台密碼。
  網址用 9 bytes 亂數（約 10^21 種），猜不到；而且綁了到期時間，
  過了班機日期就自動失效，不會變成一個長期掛在網路上的個資頁面。

  檔案不存，是每次點擊才用當下的欄位值重新組出來的，
  所以日期有更新，舊連結點開也會是新內容。
*/
app.get("/n/:token", async (req, res) => {
  try {
    const token = String(req.params.token || "").slice(0, 64);
    const doc = await db.collection("noticeLinks").doc(token).get();
    if (!doc.exists) {
      return res.status(404).type("html").send(noticePage("找不到這份通知書", "連結可能已經重新產生過，請在群組重打一次 !通知書。"));
    }
    const d = doc.data();
    if (d.expiresAt && Date.now() > d.expiresAt) {
      return res.status(410).type("html").send(noticePage("連結已過期", "通知書的連結在班機日期過後就會失效。需要的話請在群組重打一次 !通知書。"));
    }

    const buf = await renderNotice(d.nat, d.kind, d.fields);
    if (!buf) {
      return res.status(500).type("html").send(noticePage("範本不存在", `伺服器上找不到 ${d.nat}-${d.kind}.docx，請確認 templates/notice/ 這個資料夾有上傳。`));
    }

    const label = `${d.fields.姓名 || "通知書"}-${NATION_LABEL[d.nat] || ""}${d.kind === "round" ? "來回" : "單程"}.docx`;
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    res.setHeader("Content-Disposition",
      `attachment; filename="notice.docx"; filename*=UTF-8''${encodeURIComponent(label)}`);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    res.send(buf);
  } catch (e) {
    console.error("通知書下載失敗:", e.message);
    res.status(500).type("html").send(noticePage("產生失敗", "請通知管理者查看伺服器紀錄。"));
  }
});

/** 下載頁的錯誤畫面。工廠的人會在手機上點，不要給他們看到 JSON */
function noticePage(title, desc) {
  const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<!DOCTYPE html><html lang="zh-Hant"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)}</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
background:#f1f5f9;font-family:system-ui,"Noto Sans TC",sans-serif;color:#0f172a;padding:24px}
.box{background:#fff;border-radius:14px;padding:32px 28px;max-width:420px;box-shadow:0 1px 3px #0001}
h1{font-size:1.15rem;margin:0 0 10px}p{margin:0;color:#64748b;line-height:1.7;font-size:.94rem}</style>
</head><body><div class="box"><h1>${esc(title)}</h1><p>${esc(desc)}</p></div></body></html>`;
}
app.post(
  "/webhook",
  webhookLimiter,
  middleware(lineConfig),
  async (req, res) => {
    res.sendStatus(200);
    const events = req.body.events || [];

    // 原本是序列 for await：一批多個事件時，後面事件的 replyToken
    // 會被前面的處理時間拖到過期。改成併發處理。
    await Promise.allSettled(
      events.map(event =>
        handleEvent(event).catch(e => {
          console.error("handleEvent error:", e);
        })
      )
    );
  }
);

/*
  文字翻譯派發。文字訊息與語音轉錄結果共用同一條管線，
  這樣兩者的過濾規則（表情符號、代號、語系偵測、額度）永遠一致，
  不會出現「文字擋掉了、語音卻放行」的落差。

  message 可以是真的 LINE 文字訊息，也可以是語音轉錄後合成的
  { type: "text", text: 轉錄結果 }。
*/
async function dispatchTranslation({ gid, uid, replyToken, message, prefix = "", quoteToken = null, eventTime = 0 }) {
  const langSet = groupLang.get(gid);
  if (!langSet || langSet.size === 0) return null;

  if (DEBUG_TRANSLATION && message?.mention) {
    console.log("RAW official mention:", JSON.stringify(message.mention));
  }

  const { masked, segments, hasOfficialMentionData } = extractMentionsFromLineMessage(message);
  const normalizedForDetect = normalizeTextForLangDetect(masked);

  if (!normalizedForDetect.trim()) return null;

  if (isOnlyEmojiOrWhitespace(normalizedForDetect)) {
    if (DEBUG_TRANSLATION) {
      // 印出碼位，方便確認是哪一種表情符號被擋下（PUA 會顯示成 U+Exxxx 之類）
      const codepoints = [...normalizedForDetect]
        .map(ch => "U+" + ch.codePointAt(0).toString(16).toUpperCase())
        .join(" ");
      console.log("🙂 表情符號訊息，略過翻譯：", codepoints);
    }
    return null;
  }

  if (isSymbolOrNum(normalizedForDetect)) return null;

  // 單一英文字母通常是尺寸、代號、表格欄位或設備標記；不翻譯、不回覆。
  if (
    /^[A-Za-z]$/.test(normalizedForDetect) ||
    (
      /^[A-Za-z0-9_-]{2,10}$/.test(normalizedForDetect) &&
      (
        /\d/.test(normalizedForDetect) ||
        normalizedForDetect === normalizedForDetect.toUpperCase()
      )
    )
  ) {
    return null;
  }

  const sourceLang = detectLang(normalizedForDetect);

  const useResult = await canUseGroup(gid);
  if (!useResult.ok) {
    await noticeTranslationBlocked(gid, replyToken, useResult);
    return null;
  }

  const rawLines = masked.split("\n");
  if (!rawLines.length) return null;

  processTranslationInBackground(
    replyToken, gid, uid, masked, segments, rawLines,
    langSet, sourceLang, useResult.inviterUserId, hasOfficialMentionData, prefix, quoteToken,
    eventTime ? eventTime + REPLY_WINDOW_MS : 0
  ).catch(e => console.error("背景翻譯失敗:", e));

  return null;
}

/*
  reply token 收到後大約一分鐘內要用掉，過了就送不出去（而我們不再改用 push）。
  所以翻譯要在期限前停手：寧可先回已經翻好的部分（「部分翻譯逾時」），也不要整則送不出去。
  deadline 是 LINE 事件時間＋55 秒；伺服器剛睡醒、語音轉錄花比較久時，留給翻譯的時間就自動變短。
*/
const REPLY_WINDOW_MS = Number(process.env.REPLY_WINDOW_MS || 55000);

function translationBudgetMs(deadline) {
  if (!deadline) return TRANSLATION_TOTAL_TIMEOUT_MS;
  return Math.max(5000, Math.min(TRANSLATION_TOTAL_TIMEOUT_MS, deadline - Date.now() - 3000));
}

/*
  翻譯沒有啟動（授權者的試用到期、額度用完、被停用、沒綁授權者）時，以前完全沒反應，
  群組只覺得機器人壞了。現在用 reply（不扣額度）講一次原因，同一個群組 12 小時內只講一次。
*/
const translationBlockedNoticeAt = new Map();

async function noticeTranslationBlocked(gid, replyToken, useResult) {
  console.warn(`🔒 翻譯沒有啟動：${gid} ${useResult.code} 授權者=${useResult.inviterUserId || "（無）"}`);
  const last = translationBlockedNoticeAt.get(gid) || 0;
  if (!replyToken || Date.now() - last < 12 * 3600e3) return;
  translationBlockedNoticeAt.set(gid, Date.now());
  const reason = useResult.message || "授權狀態不符";
  await safeReplyOrPush(replyToken, gid, `⚠️ 這個群組的翻譯暫停中：${reason}\n請管理員到後台「群組」查看授權者和方案。`);
}

/* ═══════════════════════════════════════════════════════════════
   行程彙整（第一階段）

   用途：群組裡「公司-姓名 + 日期 + 事項」這類人事行程訊息，
   機器人安靜地收起來，週五下午和月底各回覆一份彙整。

   為什麼這樣設計，有幾個決定值得記下來：

   ・只用 reply 不用 push。LINE 的額度是按「收訊人數」算的，
     14 人的群組 push 一次就扣 14 則，而輕用量一個月只有 200 則。
     reply 不計費，所以整套功能 0 則額度。

   ・不需要排程器。判斷掛在訊息進來的時候（「現在過了本週五 13:00 嗎？
     這週送過了嗎？」），Render 免費方案休眠也不影響 —— 沒人講話本來就不用送。

   ・抽取在訊息進來時就做，不是等到週五。這樣後台隨時看得到最新資料，
     週五只負責排版，而且哪次彙整掛掉資料也不會跟著不見。
     成本很低：regex 先篩掉沒有日期的訊息，剩下的才呼叫 LLM。

   ・目的是「日期久的容易忘記」。短天期的急件使用者當下就處理掉了，
     不是這個功能要解的問題 —— 所以不做即時提醒，週期性重複列出就夠了。
   ═══════════════════════════════════════════════════════════════ */

const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;

/*
  Render 跑在 UTC，但所有日期判斷都必須用台北時間 ——
  「週五下午」「月底」「今天過期了沒」用 UTC 算會整整差八小時，
  台灣時間週五早上八點之前都還會被當成週四。

  台灣沒有日光節約時間，固定 +8，所以直接位移再讀 UTC 欄位是正確的。
*/
function taipeiDate(date = new Date()) {
  return new Date(date.getTime() + TAIPEI_OFFSET_MS);
}

/** 台北時間的 YYYY-MM-DD */
function taipeiYMD(date = new Date()) {
  const t = taipeiDate(date);
  return [
    t.getUTCFullYear(),
    String(t.getUTCMonth() + 1).padStart(2, "0"),
    String(t.getUTCDate()).padStart(2, "0")
  ].join("-");
}

/** 台北時間的星期（0=日 … 5=五 … 6=六）與小時 */
function taipeiDowHour(date = new Date()) {
  const t = taipeiDate(date);
  return { dow: t.getUTCDay(), hour: t.getUTCHours() };
}

/** 年月鍵，判斷「這個月的月底彙整送過了沒」 */
function taipeiMonthKey(date = new Date()) {
  return taipeiYMD(date).slice(0, 7);
}

/*
  週鍵。刻意用「本週五的日期」當鍵，而不是 ISO 週數 ——
  ISO 週從週一起算，跨年那幾天的週數規則很繞，
  而我們只關心「這個週五送過了沒」，直接拿那天的日期最不會錯。
*/
function taipeiWeekKey(date = new Date()) {
  const t = taipeiDate(date);
  const diffToFriday = DIGEST_WEEKLY_DOW - t.getUTCDay();
  const friday = new Date(t.getTime() + diffToFriday * 86400000);
  return [
    friday.getUTCFullYear(),
    String(friday.getUTCMonth() + 1).padStart(2, "0"),
    String(friday.getUTCDate()).padStart(2, "0")
  ].join("-");
}

/** 該月有幾天 */
function daysInMonth(year, month1to12) {
  return new Date(Date.UTC(year, month1to12, 0)).getUTCDate();
}

/** 兩個 YYYY-MM-DD 相差幾天 */
function daysBetween(fromYMD, toYMD) {
  return Math.round((Date.parse(toYMD + "T00:00:00Z") - Date.parse(fromYMD + "T00:00:00Z")) / 86400000);
}

const WEEKDAY_ZH = ["日", "一", "二", "三", "四", "五", "六"];

/**
 * YYYY-MM-DD →「12/22（二）」，不同年則是「2027/1/5（二）」。
 *
 * 跨年的年份一定要標。彙整是「全部未過期」，清單常常橫跨年底，
 * 只寫月日的話「10/16、12/21、1/5、8/24、10/1」看起來像亂序，
 * 實際上是依日期排好的 —— 讀的人會以為程式壞了。
 */
function formatDisplayDate(ymd, currentYear = null) {
  const d = new Date(ymd + "T00:00:00Z");
  if (Number.isNaN(d.getTime())) return ymd;
  const year = d.getUTCFullYear();
  const prefix = currentYear && year !== currentYear ? `${year}/` : "";
  return `${prefix}${d.getUTCMonth() + 1}/${d.getUTCDate()}（${WEEKDAY_ZH[d.getUTCDay()]}）`;
}

/* ── 粗篩 ────────────────────────────────────────────────────
   這一關只回答「這則訊息裡有沒有疑似日期」，答錯一點沒關係 ——
   放行的會再交給 LLM 判斷，LLM 看得到上下文。

   真正要避開的是「長得像日期但絕對不是」的東西，因為它們在這些
   群組裡每天都在出現，放行等於每則訊息都要付 LLM 的錢：
     04 834 5369      電話
     0963-174900      電話
     0925-1210        航班時間（注意沒有斜線，這是跟 8/24-8/31 的差別）
     18100 / 19500    金額
     CI831 / VN579    航班號
*/
const DATE_PATTERNS = [
  /\b\d{1,2}\s*\/\s*\d{1,2}\b/,                  // 10/2、8/24-8/31
  /\d{4}\s*[-/]\s*\d{1,2}\s*[-/]\s*\d{1,2}/,      // 2026-10-28、2026/10/28
  /\d{2,3}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日/,    // 115年09月22日（民國）
  /\d{1,2}\s*月\s*\d{1,2}\s*日/,                  // 9月22日
  /(今天|今日|明天|明日|後天|大後天|下週|下周|下星期|這週|本週|下個月|這個月|月底|月初|月中|年底)/
];

function looksLikeScheduleMessage(text = "") {
  const t = String(text || "");
  if (!t.trim()) return false;
  return DATE_PATTERNS.some(re => re.test(t));
}

/* ── LLM 抽取 ─────────────────────────────────────────────── */

/*
  類型同時也是去重的一部分（鍵是 公司|姓名|類型），所以「同一個人會同時存在
  好幾筆」的東西必須是不同的類型，否則後來的會把先前的蓋掉。

  來回機票就是這樣踩到的：去程和回程都標成「班機」，結果回程覆蓋掉去程，
  一則訊息寫了兩張機票卻只剩一筆。來回票是常態不是特例，所以拆成 去程／回程。
*/
const SCHEDULE_CATEGORIES = [
  "承接", "驗證", "開票期限", "出境", "入境", "班機", "返鄉",
  "期滿", "轉出到期", "結算", "滿年資", "體檢", "居留證", "失聯", "其他"
];

/*
  這三類講的是同一件事 —— 一趟航班。

  同一個人、同一天、同屬這個家族的紀錄只能有一筆：一開始看不出方向被記成
  「班機」，後來的訊息補上方向變成「入境」，鍵不同就會變成同一班飛機列兩次。
  （實際發生過：裴文雄 2027/1/10 CI792 在彙整裡出現兩行。）
*/
const FLIGHT_CATEGORIES = new Set(["出境", "入境", "班機"]);

function buildScheduleExtractPrompt(todayYMD) {
  return `你是台灣人力仲介公司的行程記錄助理。從 LINE 群組訊息中抽出「未來要做的事」。

今天是 ${todayYMD}（台北時間）。

# 輸出格式
只輸出 JSON，不要任何說明文字、不要程式碼框：
{"items":[{"company":"","person":"","category":"","startDate":"YYYY-MM-DD","endDate":"YYYY-MM-DD","dateText":"","detail":"","destination":"","twAirport":"","flightNo":"","depTime":"","arrTime":"","fare":"","pickup":"","baggage":"","status":"confirmed"}]}

沒有任何可抽出的行程時輸出 {"items":[]}。

# 欄位說明
company   公司／工廠名稱，例如 聚隆、美傢、欽大、日大、善德。訊息沒提到就留空字串。
person    移工姓名，用訊息裡出現的寫法（中文姓名優先）。沒有就留空字串。
category  必須是以下其中之一：${SCHEDULE_CATEGORIES.join("、")}
          航班的方向一定要判斷出來：
            出境 = 離開台灣的班機（返鄉的去程，或單程的最終離境）
            入境 = 回台灣的班機（返鄉的回程）
          同一則訊息出現兩張機票時，較早的是「出境」、較晚的是「入境」，
          不要兩張都標成「班機」。真的看不出方向時才用「班機」。
startDate 開始日期。單一日期時與 endDate 相同。
endDate   結束日期。
dateText  給人看的原始日期寫法，保留訊息中的表達方式。
detail    事項描述，30 個字以內。
          航班一定要寫出「班機號 + 起降時間」，例如「CI791 0815-1035」。
          班機號和時間就在原訊息裡，不要省略 —— 這是實際要用到的資訊。

以下七欄只有航班（出境／入境／班機）才要填，其他類型一律留空字串。
這七欄是要印在正式通知書上的，訊息裡沒寫就留空，絕對不要自己猜或補。
destination 目的地城市，用中文，例如 曼谷、河內、胡志明、馬尼拉、泗水。
            訊息只寫國家（「回越南」）而沒寫城市時留空。
twAirport   台灣這端的機場，用中文：桃園、松山、台中、高雄、台南、花蓮。
            出境寫從哪裡起飛，入境寫降落在哪裡。
            「桃園-河內」→ 桃園；「高雄飛曼谷」→ 高雄；TPE → 桃園、KHH → 高雄、RMQ → 台中。
            訊息沒寫機場就留空 —— 不要因為桃園最常見就填桃園，通知書會印錯。
flightNo    班機代碼，例如 CI831、BR397、CX489/CX629（接駁兩段就照原樣寫）。
depTime     起飛時間，一律 HH:MM，例如 0915 要寫成 09:15。
arrTime     抵達時間，一律 HH:MM。只有一個時間時填 depTime、arrTime 留空。
fare        機票費（含接送）的金額，只要數字，例如「機票+接送:22600」→ 22600。
            去回程是同一筆費用，兩筆航班都填一樣的值。
pickup      接機／派車時間，格式 YYYY/MM/DD HH:MM-HH:MM。
            例「接機:01/25 15:00-16:00」→ 2027/01/25 15:00-16:00（年份用上面的日期規則推）。
            訊息沒寫就留空，不要自己從班機時間推算。
baggage     托運行李限重的公斤數，只要數字。
            「拖運20KG+手提7KG」→ 20（要托運那個，不是手提的 7）。
            「行李20公斤」→ 20。廉航和一般航空不一樣，訊息沒寫就留空，不要自己填常見值。

# 【最重要】這件事到哪個階段了？
仲介群組裡大量訊息是在跟工人商量，不是在宣布已經訂好的事。
分不出來的話，通知書會印出一張根本沒有人訂的機票。

status 只能是這三個其中之一：

"proposal"  只是提出一個選項，還沒成立。
  ・有「如果／假如／若／想搭／想改／要不要／可以選／建議／考慮」
  ・在講價差而不是在講安排：「要補機票差額 2300 元」「補差額大約 2500 元」
  ・在徵詢意見：「看工人有沒有問題／有沒有意見」「問一下他要不要」
  ・同一趟列出好幾家航空、各報一個價，讓工人挑：「CI-中華航空 16100元／TG-泰國航空 12500元」
  ・在問工人要選哪一個：「請選擇」「要哪一班」「選哪個」
  例：「如果黃文中想搭一般航空的早班機出境，1/8 BR397 0915-1135 桃園-河內
      要補機票差額2300元」→ proposal。
  例：「蘇替菈+替達拉 12/04 單程離境 CI-中華航空 16100元/1位 開票期限:12/2
      TG-泰國航空 12500元/1位 開票期限:12/3 請確認」→ proposal。
      兩家航空二選一，還沒選，出境和開票期限都不要記。

"planned"   這天確實要辦這件事，但還沒訂好、還沒開票。
  ・「預計訂班機／待訂／還沒訂／還沒開票／未開票／等開票／暫定」
  例：「聚隆杜友堅 1/12 出境 預計訂班機」→ planned。
      這是一件還沒做的事，要留著提醒，但不能拿來印通知書。

"confirmed" 已經成立。
  ・「訂了／已訂／改訂／確定／開好票／出票了／已安排」
  ・單純陳述安排又沒有條件句：「聚隆黎青松 8/24 返鄉」

「請確認」本身不代表還在商量。
只有一個行程、報了機票費和開票期限的，是旅行社已經訂好位、在等工人點頭和開票 ——
這就是群組平常發班機的格式（通知書上本來就有「最後開票日為○○前」這一格），照 confirmed 記，
開票期限另外記一筆（過了沒開票，訂位就被取消，一定要提醒）。
proposal 的關鍵是「有好幾個選項要挑」或「如果…就…」這種條件句，不是有沒有寫「請確認」。
  例：「大成-福吉 5/16~5/29重出 機票費:19500元 開票期限:116.04.27 早上10點前 請確認」
      → 三筆：出境 2027-05-16、入境 2027-05-29（detail「重出」），status confirmed；
        開票期限 2027-04-27，status confirmed。
      只有一個行程，沒有別的選項，所以不是 proposal。

「已開票／開好票了／出票了」這句話本身不是一件要記的事，不要另外輸出一筆
（程式會自己把那個人的開票期限標成已開票）。同一則有班機日期的，班機照常記、status confirmed。

同一則訊息可以同時有不同階段，要逐筆判，不要整則一起算：
  「黃文中改訂1/6廉航桃園午班機出境
    看工人有沒有意見，如果要搭一般航空早班機要補差額大約2500元台幣」
  → 只輸出一筆：出境 1/6，status confirmed。
    後面那個「一般航空早班機」是 proposal，連輸出都不要。

分不出 planned 還是 confirmed 時填 planned；
分不出 proposal 還是 planned 時填 proposal。
（只有一個行程、又沒有「如果」或其他選項時，不算分不出來 —— 那是 confirmed。）
寧可標得保守一點 —— 少記的人看群組還會自己補，記錯的直接印出去就收不回來。

# 日期規則
・民國年要換算：114年=2025、115年=2026、116年=2027。
・沒有年份時，取「從今天算起最近的未來日期」。
  例：今天是 2026-10-05，訊息寫 01/17 → 2027-01-17（不是 2026-01-17）。
・【最重要】行程的日期區間要拆成「出境」和「入境」兩筆，不要當成一筆區間。
  返鄉、重出、探親這類有去有回的，前面那個日期是離開台灣（出境），
  後面那個日期是回台灣（入境），兩個日期各自要去辦事情，必須分開列。
    「名倫吳氏友2/1-2/28返鄉」
      → 兩筆：出境 2/1（detail「返鄉」）、入境 2/28（detail「返鄉」）
    「善德申文俊海116/2/15～2/28重出班機」
      → 兩筆：出境 2027/2/15（detail「重出」）、入境 2027/2/28（detail「重出」）
  （116 是民國年 = 2027；～ 和 - 都是區間符號）
・只有「同一件事持續一段時間」才用 startDate／endDate 區間，
  例如請假 3/1-3/5。有去有回的行程一律拆兩筆。
・二擇一用區間表示：「12/22或12/23出境」→ start 12/22、end 12/23、dateText「12/22或12/23」。
・相對日期用今天換算成絕對日期，dateText 保留原文（「下週三」）。
・已經過去的日期不要輸出。

# 絕對不是日期的東西
・電話號碼：04 834 5369、0963-174900、(02) 4129000
・航班時間：0925-1210、1055-1525、18:00 19:50（沒有斜線，而且通常緊接在航班號後面）
・航班號：CI831、VN579、BR397、CX489
・金額：18100、19500、NT$19500
・地址門牌：510彰化縣員林市…33號
・行李重量：23KG、7KG
・罰款：140元

# 派車、接送訊息
車牌（RCF5160、ABC-1234）旁邊的名字是來接人的司機，後面的手機號碼是司機電話。
司機不是工人，絕對不要當成 person。車牌、司機、電話寫進 detail 給人看就好。
只講人數、沒寫名字的（「三位工人」「2名」）：輸出一筆，person 留空字串，
company 照填，detail 寫人數，接送時間填 pickup。
  例：「12/04離境 三位工人　12/4 大成 0100-0130接 RCF5160 吳R 0962022606」
      → 一筆：company 大成、person ""、出境 2026-12-04、
        detail「3位工人 01:00-01:30接 RCF5160 吳R 0962022606」、pickup「2026/12/04 01:00-01:30」。
        吳R 是司機，不是工人。

# 被 @ 的人
「@名字」是在叫群組裡的人（我們的同事、工廠窗口）幫忙處理，不是工人，絕對不要當成 person。
工人沒寫名字（「工人好像1/14期滿」「他」）就 person 留空字串。
  例：「@長青馬千惠 工人好像1/14期滿，幫忙看1月初哪天班機比較便宜」
      → 一筆：company ""、person ""、期滿 2027-01-14。馬千惠是被請去查班機的同事。

# 一則訊息可以有多筆
同一個人多個日期要拆成多筆，各自給 category。

# 範例
訊息「聚隆-那塔朋　機票+接送:18100　10/16 CI831 0925-1210　11/08 CI834 1055-1525　開票期限:10/12 1200」
→ 三筆：
    出境 10/16，detail「CI831 0925-1210」
    入境 11/08，detail「CI834 1055-1525」
    開票期限 10/12
  18100 是金額，不是日期。0925-1210 是航班時間，不是日期，但要寫進 detail。
  兩張機票一定要分成「出境」和「入境」。

訊息「聚隆黎青松 2026-12-24 滿12年，要出境　預計工作到12/18　12/21結算　12/22或12/23班機出境」
→ 四筆：滿年資 12/24、其他(工作到) 12/18、結算 12/21、出境 12/22–12/23。

訊息「名倫吳氏友2/1-2/28返鄉」
→ 兩筆：
    出境 2027-02-01，detail「返鄉」
    入境 2027-02-28，detail「返鄉」
  不可以輸出成一筆 startDate 2/1、endDate 2/28 的返鄉。

訊息「明天加班取消」
→ {"items":[]}　（有日期，但不是要記的人事行程）`;
}

/** 從模型回應裡挖出 JSON —— 模型偶爾會加上說明文字或程式碼框 */
/** 把模型回的東西剝成物件。拿不到就回 null。 */
function parseLlmJson(raw) {
  if (!raw) return null;
  let s = String(raw).trim();

  // 去掉 ```json ... ``` 外框
  s = s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();

  // 抓第一個 { 到最後一個 }
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start < 0 || end <= start) return null;

  try {
    return JSON.parse(s.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * 行程抽取專用：只取 items 陣列。
 *
 * 注意這支「一定回陣列」，所以不能拿去讀機票那種 {"isTicket":…} 的回傳 ——
 * 那會靜靜地回 []，看起來像模型沒認出東西，其實是解析層就丟掉了。
 * 要通用的解析請用 parseLlmJson。
 */
function parseScheduleJson(raw) {
  const parsed = parseLlmJson(raw);
  return Array.isArray(parsed?.items) ? parsed.items : [];
}

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * 把模型吐出來的東西整理成可信的記錄。
 * 模型會出錯，所以這裡逐欄檢查 —— 日期格式不對、分類不在清單裡、
 * 或者連公司帶姓名都空白的，一律丟掉而不是硬存進去。
 */
/*
  被 @ 的人是群組成員（我們的同事、工廠的窗口），不是工人。

  「@長青馬千惠 工人好像1/14期滿，幫忙看1月初哪天班機比較便宜」——
  這是請馬千惠去處理，工人沒寫名字；模型卻把馬千惠記成要期滿的人。
  被 @ 過的名字會記在這個群組底下（staffNames），之後沒有 @、直接打名字也認得。
*/

/** 訊息裡被 @ 的名字：LINE 給的 mention 位置優先，自己打的「@名字」也算 */
function mentionedNames(text, mentionees = []) {
  const t = String(text || "");
  const out = new Set();
  for (const m of mentionees || []) {
    if (!m || m.type === "all" || m.isSelf) continue;
    const seg = t.substr(Number(m.index) || 0, Number(m.length) || 0).replace(/^@/, "").trim();
    if (seg) out.add(seg);
  }
  for (const m of t.matchAll(/@([^\s@，,。:：、!！?？]+)/g)) out.add(m[1]);
  return [...out].filter(n => [...n].length >= 2).map(n => n.slice(0, 30));
}

/** 這個「人名」是群組成員：一樣、或是成員顯示名稱的一部分（「馬千惠」在「長青馬千惠」裡） */
function isStaffName(person, staff = []) {
  const p = String(person || "").replace(/\s+/g, "");
  if ([...p].length < 2) return false;
  return staff.some(n => {
    const s = String(n || "").replace(/\s+/g, "");
    return s === p || s.includes(p) || ([...s].length >= 2 && p.includes(s));
  });
}

/**
 * 這個「人名」其實是派車的司機。
 *
 * 「12/4 大成 0100-0130接 RCF5160 吳R 0962022606」—— 吳R 夾在車牌和手機號碼中間，
 * 是來接人的司機，被當成要出境的工人記了下來。
 *
 * 車牌只認現行的「三個英文＋四個數字」（RCF5160、ABC-1234）：
 * 兩個英文的會跟班機代碼撞（CI833、VJ1949），「CI833 阮文劉」不能把阮文劉當司機。
 * 名字後面接手機號碼也算，但同一則要有車牌 —— 有時候小姐會在工人名字後面附他的電話。
 */
function looksLikeDriver(person, sourceText) {
  if (!person || !sourceText) return false;
  const t = String(sourceText).replace(/\s+/g, " ");
  const p = person.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const PLATE = "[A-Z]{3}-?\\d{4}";
  const PHONE = "09\\d{2}-?\\d{3}-?\\d{3}";
  if (new RegExp(`(司機|駕駛)\\s*[:：]?\\s*${p}`).test(t)) return true;
  if (new RegExp(`(^|[^A-Z])(${PLATE})\\s*${p}`).test(t)) return true;
  return new RegExp(`(^|[^A-Z])(${PLATE})`).test(t) && new RegExp(`${p}\\s*(${PHONE})`).test(t);
}

function normalizeScheduleItem(item, todayYMD, sourceText, messageId, { staff = [] } = {}) {
  if (!item || typeof item !== "object") return null;

  const company = String(item.company || "").trim().slice(0, 40);
  // 模型把司機當成工人時，改成「只有公司」的一筆：那趟派車還是要記，只是不屬於司機
  const rawPerson = String(item.person || "").trim().slice(0, 40);
  const staffHit = isStaffName(rawPerson, staff);
  const person = looksLikeDriver(rawPerson, sourceText) || staffHit ? "" : rawPerson;
  if (rawPerson && !person) console.log(`🚐 「${rawPerson}」是${staffHit ? "群組成員" : "司機"}不是工人，不記成人名`);

  /*
    公司和姓名都沒有就無法當成「某個人的行程」，丟掉 ——
    例外是名字被拿掉的那種（「@馬千惠 工人好像1/14期滿」）：講的確實是某個工人的事，
    只是沒寫是誰，留著讓彙整列成「（沒寫名字）」，不然這件事就不見了。
  */
  if (!company && !person && !(rawPerson && staffHit)) return null;

  let startDate = String(item.startDate || "").trim();
  let endDate = String(item.endDate || "").trim();
  if (!YMD_RE.test(startDate)) return null;
  if (!YMD_RE.test(endDate)) endDate = startDate;
  if (endDate < startDate) [startDate, endDate] = [endDate, startDate];

  // 已經過期的不收（結束日在今天之前）
  if (endDate < todayYMD) return null;

  const category = SCHEDULE_CATEGORIES.includes(item.category)
    ? item.category
    : "其他";

  // 航班專用欄位。通知書要靠這幾欄，但只有航班類別才有意義，
  // 其他類別一律存空字串（Firestore 不收 undefined）。
  const isFlight = FLIGHT_CATEGORIES.has(category);
  const hhmm = v => {
    const m = /^(\d{1,2})\s*[:：]?\s*(\d{2})$/.exec(String(v || "").trim());
    if (!m) return "";
    const h = Number(m[1]), mi = Number(m[2]);
    if (h > 23 || mi > 59) return "";
    return `${String(h).padStart(2, "0")}:${m[2]}`;
  };

  return {
    company,
    person,
    category,
    startDate,
    endDate,
    dateText: String(item.dateText || "").trim().slice(0, 40) || formatDisplayDate(startDate),
    detail: String(item.detail || "").trim().slice(0, 80),
    destination: isFlight ? String(item.destination || "").trim().slice(0, 20) : "",
    // 統一成「桃園／高雄…」；模型回 TPE、Taipei、桃園機場都收，對不到就空著
    twAirport: isFlight ? canonicalTwAirport(item.twAirport) : "",
    flightNo: isFlight ? String(item.flightNo || "").trim().toUpperCase().slice(0, 24) : "",
    depTime: isFlight ? hhmm(item.depTime) : "",
    arrTime: isFlight ? hhmm(item.arrTime) : "",
    // 金額只留數字再自己加千分位，避免 LLM 回「NT$22,600 元」這種混著符號的字串
    fare: isFlight ? (String(item.fare || "").replace(/[^\d]/g, "").slice(0, 9)) : "",
    pickup: isFlight ? String(item.pickup || "").trim().slice(0, 32) : "",
    // 行李限重：廉航 20、一般航空多半 23，差一公斤就罰錢，不能用猜的
    baggage: isFlight ? (String(item.baggage || "").replace(/[^\d]/g, "").slice(0, 3)) : "",
    // 之前存的資料沒有這欄，當成已確定，不要回頭把舊紀錄全部標成未定
    status: item.status === "planned" ? "planned" : "confirmed",
    sourceText: String(sourceText || "").slice(0, 500),
    messageId: messageId || null,
    // 這筆是什麼時候「打」進來的。updatedAt 會因為後來補機票資料而變新，不能拿來判斷哪則訊息比較新
    recordedAt: Date.now(),
    updatedAt: Date.now()
  };
}

/** 去重的鍵：同一個人的同一類事項，新的蓋掉舊的 */
function scheduleItemKey(item) {
  /*
    沒寫人名的（「12/4 大成 三位工人離境」）同一家公司不同天都可能有，
    鍵要帶日期，不然 12/20 那批會把 12/4 那批蓋掉。
    有人名的維持原樣：同一個人同一類只留最新一筆，改期才會覆蓋舊的。
  */
  return item.person
    ? `${item.company}|${item.person}|${item.category}`
    : `${item.company}||${item.category}|${item.startDate}`;
}

/*
  舊版用過的類型名稱 → 現在的名稱。

  改名之後，已經存著舊名稱的紀錄會變成孤兒：FLIGHT_CATEGORIES 認不得「回程」，
  同一班飛機的「班機」和「回程」兩筆就合併不掉，彙整裡會一直並排出現。
  在載入時換掉，比永遠在各處同時支援新舊兩套名稱乾淨。
*/
const LEGACY_CATEGORY_RENAMES = { 去程: "出境", 回程: "入境" };

/*
  公司名寫法不同時，什麼時候算同一家？

  名字一模一樣、公司寫法「合得起來」→ 同一個人，自動併成一筆：
    ・一個是另一個的簡寫：大成／大成柳營／大成柳營肉廠
    ・打錯一個字：大城柳營土雞／大成柳營土雞、大成柳營肉品／大成柳營肉廠
  合不起來的就是兩家：
    ・差兩個字以上：大成柳營肉品／大成柳營土雞
    ・差的是編號或方位：台塑一廠／台塑二廠、揚恩A廠／揚恩B廠、XX南廠／XX北廠
    ・後台客戶資料認得兩邊、而且是不同的兩筆
  同名但公司合不起來 → 兩個不同的人，各記各的，也不提醒（善德的阿里／聚隆的阿里很正常）。

  只有一種分不出來：「大成柳營」同時合得上這個人的「大成柳營肉品」和「大成柳營土雞」，
  不知道要併去哪一家 —— 那就不併，彙整提醒人用 !公司 指定（見 findAmbiguousCompanies）。
  名字有一點不一樣的（西莉拉／西莉菈）不會併，交給 findSimilarNames 提醒。
*/

/** 寫法互相包含、或開頭兩個字一樣 —— 名字很像時要不要提醒用的，範圍比 companiesCompatible 寬 */
function companiesRelated(a, b) {
  const x = normalizeCompanyKey(a), y = normalizeCompanyKey(b);
  if (!x || !y || x === y) return false;
  if (x.includes(y) || y.includes(x)) return true;
  return [...x].slice(0, 2).join("") === [...y].slice(0, 2).join("") && [...x].length >= 2 && [...y].length >= 2;
}

// 這些字不一樣，通常就是不同廠，不能當打錯字
const PLANT_CODE_CHAR = /[0-9A-Za-z一二三四五六七八九十〇零壹貳參肆伍陸柒捌玖拾甲乙丙丁東西南北]/;

/** 兩個公司寫法講的是同一家（規則見上面） */
function companiesCompatible(a, b) {
  const x = normalizeCompanyKey(a), y = normalizeCompanyKey(b);
  if (!x || !y) return false;
  if (x === y) return true;

  const ra = resolveCompany(a).item, rb = resolveCompany(b).item;
  if (ra && rb) return ra.id === rb.id;

  const [s, l] = [...x].length <= [...y].length ? [[...x], [...y]] : [[...y], [...x]];
  if (s.length < 2) return false;
  if (l.join("").includes(s.join(""))) return true;

  // 打錯一個字：短的跟長的某一段只差一個字，而且差的不是編號（太短的不算，「聚隆廠／聚泰廠」是兩家）
  if (s.length < 4) return false;
  for (let i = 0; i + s.length <= l.length; i++) {
    let diff = 0, code = false;
    for (let j = 0; j < s.length && diff <= 1; j++) {
      if (s[j] === l[i + j]) continue;
      diff++;
      if (PLANT_CODE_CHAR.test(s[j]) || PLANT_CODE_CHAR.test(l[i + j])) code = true;
    }
    if (diff === 1 && !code) return true;
  }
  return false;
}

/**
 * 一個人名下出現的幾種公司寫法，分成「合得起來的一群一群」。
 * ambiguous：群裡有兩個彼此合不起來的（大成柳營肉品、大成柳營土雞被「大成柳營」串在一起）
 */
function groupCompanyNames(names) {
  const parent = new Map(names.map(n => [n, n]));
  const find = n => (parent.get(n) === n ? n : find(parent.get(n)));
  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) {
      if (companiesCompatible(names[i], names[j])) parent.set(find(names[i]), find(names[j]));
    }
  }
  const groups = new Map();
  for (const n of names) {
    const r = find(n);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(n);
  }
  return [...groups.values()].filter(g => g.length > 1).map(g => ({
    names: g,
    ambiguous: g.some((a, i) => g.some((b, j) => j > i && !companiesCompatible(a, b)))
  }));
}

/** 併起來之後用哪個寫法：最長的（寫到廠區、最具體）；一樣長（打錯一個字）就用記錄多的、再來是最近打的 */
function canonicalCompany(names, recs) {
  const len = n => [...n].length;
  const max = Math.max(...names.map(len));
  const cands = names.filter(n => len(n) === max);
  if (cands.length === 1) return cands[0];
  const score = n => {
    const mine = recs.filter(v => v.company === n);
    return [mine.length, Math.max(0, ...mine.map(v => v.updatedAt || 0))];
  };
  return cands.sort((a, b) => {
    const [ca, ta] = score(a), [cb, tb] = score(b);
    return cb - ca || tb - ta;
  })[0];
}

/** 同一天的同一件事：新記錄沒寫的欄位用舊記錄補（人打的新內容優先） */
function fillFromOlder(newer, older) {
  if (newer.startDate !== older.startDate) return newer;
  const out = { ...newer };
  for (const f of ["destination", "twAirport", "flightNo", "depTime", "arrTime", "fare", "pickup", "baggage"]) {
    if (!String(out[f] || "").trim() && older[f]) out[f] = older[f];
  }
  // 彙整顯示的是 detail：補到班機號就一起寫進去，不然彙整上看不到是哪一班
  if (!newer.flightNo && out.flightNo && !String(out.detail || "").includes(out.flightNo)) {
    const times = [out.depTime, out.arrTime].filter(Boolean).join("-");
    out.detail = `${out.detail || ""} ${out.flightNo}${times ? " " + times : ""}`.trim().slice(0, 80);
  }
  return out;
}

/**
 * 同一班被重講時，新訊息沒提到的欄位用舊的補。
 * 目的地、出發機場、行李、機票費、接送一定補；班機號和時間只在新訊息完全沒提班機時才補 ——
 * 新訊息寫了別的時間卻沒寫班機號，可能是改了班次，舊班機號就不能硬套上去。
 */
function keepUnmentioned(newer, older) {
  const out = { ...newer };
  for (const f of ["destination", "twAirport", "baggage", "fare", "pickup"]) {
    if (!String(out[f] || "").trim() && older[f]) out[f] = older[f];
  }
  if (!newer.flightNo && !newer.depTime && !newer.arrTime && older.flightNo) {
    out.flightNo = older.flightNo;
    out.depTime = older.depTime || "";
    out.arrTime = older.arrTime || "";
  }
  return out;
}

/**
 * 同一件事記成兩筆、要併成一筆時，留哪一筆的內容。
 * 同一天的：確定的贏過未定的 —— 「麻煩訂機票」（未定）之後才會有訂好的那筆，
 * 而未定那筆的 updatedAt 可能因為後來補機票資料而比較新，不能只看時間。
 * 不同天的：看時間，新的訊息才是最新的安排（改期）。回傳 [留下的, 拿來補欄位的]
 */
function pickSurvivor(a, b) {
  if (a.startDate === b.startDate && a.status !== b.status) return a.status === "planned" ? [b, a] : [a, b];
  return newerMessage(a, b) ? [a, b] : [b, a];
}

/**
 * a 是不是比 b 晚打進來的訊息。
 *
 * 不能看 updatedAt：貼機票時會把票上的目的地補進這個人的記錄，updatedAt 跟著變新 ——
 * 西莉拉就是這樣，舊的「12/22 離境（未定）」被補了一下，合併時反而蓋掉了後來訂好的 12/26。
 * 依序看：recordedAt（新記錄才有）→ LINE 訊息編號（越晚越大）→ 最後才用 updatedAt。
 */
function newerMessage(a, b) {
  if (a.recordedAt && b.recordedAt && a.recordedAt !== b.recordedAt) return a.recordedAt > b.recordedAt;
  const ma = String(a.messageId || ""), mb = String(b.messageId || "");
  if (/^\d{6,}$/.test(ma) && /^\d{6,}$/.test(mb) && ma !== mb) {
    return ma.length !== mb.length ? ma.length > mb.length : ma > mb;
  }
  return (a.updatedAt || 0) >= (b.updatedAt || 0);
}

/** 兩筆講同一件事：留下 pickSurvivor 選的那筆、空欄位用另一筆補，開票標記不能弄丟 */
function mergeTwoRecords(a, b, company) {
  const [keep, other] = pickSurvivor(a, b);
  const next = { ...fillFromOlder(keep, other), company };
  const t = [keep, other].find(x => x.category === "開票期限" && x.ticketedAt && x.startDate === next.startDate);
  if (t && !next.ticketedAt) { next.ticketedAt = t.ticketedAt; next.ticketedBy = t.ticketedBy || null; }
  return next;
}

/**
 * 把一個人記在 targets 這幾種寫法底下的記錄，全部改掛到 company，撞在一起的合併。
 * 鍵後面如果帶著日期（同一則訊息撞鍵時加的），改名時照樣帶著，免得不同天的兩筆被併掉。
 * 回傳 { moved, merged }
 */
function moveRecordsToCompany(items, person, targets, company) {
  let moved = 0, merged = 0;
  for (const [k, v] of [...items]) {
    if (v.person !== person || v.company === company || !targets.includes(v.company)) continue;
    items.delete(k);
    const suffix = k.startsWith(scheduleItemKey(v)) ? k.slice(scheduleItemKey(v).length) : "";
    let next = { ...v, company };
    const key = scheduleItemKey(next) + suffix;
    const hit = items.get(key);
    if (hit) { next = mergeTwoRecords(hit, next, company); merged++; }
    items.set(key, next);
    moved++;
  }
  return { moved, merged };
}

/**
 * 同一個人、公司寫法合得起來的記錄統一成一個寫法（同一件事記成兩筆的順便併掉）。
 * 新訊息進來、貼機票、開機載入時都會跑。分不出要併去哪一家的那群不動。回傳改了幾筆。
 */
function unifyPersonCompanies(items, person) {
  if (!person) return 0;
  const recs = [...items.values()].filter(v => v.person === person && v.company);
  const names = [...new Set(recs.map(v => v.company))];
  let changed = 0;
  if (names.length >= 2) {
    for (const g of groupCompanyNames(names)) {
      if (g.ambiguous) continue;
      const company = canonicalCompany(g.names, recs);
      const r = moveRecordsToCompany(items, person, g.names, company);
      if (r.moved) console.log(`🏭 ${person} 的公司寫法統一成「${company}」（${g.names.join("／")}），改 ${r.moved} 筆、併 ${r.merged} 筆`);
      changed += r.moved;
    }
  }

  /*
    沒寫公司的記錄（「西莉拉、農塔那…提早解約」）：這個人現在只對得到一家公司，就併過去。
    同一件事新的蓋舊的 —— 後來那則「更正：大成柳營肉廠 西莉拉… 12/24 結算 12/26 離境」
    會取代先前沒寫公司的 12/21 結算、12/22 離境，彙整上才不會新舊兩套日期並列。
    對得到兩家以上（兩個同名的人）就不猜，留著讓彙整提醒。
  */
  const left = [...new Set([...items.values()].filter(v => v.person === person && v.company).map(v => v.company))];
  if (left.length === 1 && [...items.values()].some(v => v.person === person && !v.company)) {
    const r = moveRecordsToCompany(items, person, [""], left[0]);
    if (r.moved) console.log(`🏭 ${person} 沒寫公司的 ${r.moved} 筆補上「${left[0]}」，併 ${r.merged} 筆`);
    changed += r.moved;
  }
  // 同一天的航班一筆寫「班機」、一筆寫「出境」，公司統一之後就是同一班
  if (changed) mergeExistingFlightDuplicates(items);
  return changed;
}

/**
 * 分不出是哪一家的：同一個人有「大成柳營肉品」和「大成柳營土雞」兩筆（兩家合不起來，各算一個人），
 * 又來一筆「大成柳營」—— 兩家都合得上。回傳 [{ person, vague:[大成柳營], options:[肉品, 土雞] }]
 */
function findAmbiguousCompanies(items) {
  const byPerson = new Map();
  for (const it of items.values()) {
    if (!it.person || !it.company) continue;
    if (!byPerson.has(it.person)) byPerson.set(it.person, new Set());
    byPerson.get(it.person).add(it.company);
  }
  const out = [];
  for (const [person, set] of byPerson) {
    for (const g of groupCompanyNames([...set])) {
      if (!g.ambiguous) continue;
      const n = g.names;
      const vague = n.filter(x => n.some(a => n.some(b => a !== x && b !== x && a !== b &&
        companiesCompatible(x, a) && companiesCompatible(x, b) && !companiesCompatible(a, b))));
      out.push({ person, vague, options: n.filter(x => !vague.includes(x)) });
    }
  }
  return out;
}

function ambiguousCompanyNote(list) {
  const first = list[0];
  return {
    tone: "amber", title: "分不出是哪一家公司",
    lines: [...list.slice(0, 6).map(a => `${a.person} 的「${a.vague.join("／")}」是 ${a.options.join("、")} 哪一家？`),
            ...(list.length > 6 ? [`⋯⋯ 還有 ${list.length - 6} 位`] : [])],
    hint: [`打「!公司 ${first.person} ${first.options[0] || "公司名"}」這樣指定`]
  };
}

/** 記錄裡完全沒有公司的人（「西莉拉、農塔那…提早解約」只寫名字），通知書會找不到公司全名 */
function findCompanyless(items) {
  return [...new Set([...items.values()].filter(v => v.person && !v.company).map(v => v.person))];
}

function companylessNote(people) {
  const who = people.slice(0, 8).join("、") + (people.length > 8 ? ` 等 ${people.length} 位` : "");
  return { tone: "amber", title: "沒寫公司", lines: [who],
    hint: [`打「!公司 ${people.slice(0, 8).join("、")} 公司名」補上`] };
}


/**
 * !公司 阿里 大成柳營肉品　／　!公司 西莉拉、農塔那 大成柳營肉廠
 *
 * 人說了算：這個人記在「合得起來的公司寫法」或沒寫公司底下的記錄，全部改成指定的公司，
 * 同一件事記了兩筆的合併（留哪筆見 pickSurvivor）。
 * 合不起來的不動 —— 那是另一家公司的同名的人（大成柳營土雞的阿里不會被搬去肉品廠）。
 */
async function handleCompanyCommand({ gid, replyToken, rest }) {
  const m = /^(\S+)\s+(\S+)$/.exec(String(rest || "").normalize("NFKC").trim());
  if (!m) return replyText(replyToken, "用法：!公司 名字 公司名\n例：!公司 阿里 大成柳營肉品");
  const people = m[1].split(/[、,+]/).map(s => s.trim()).filter(Boolean);
  const company = m[2];
  const st = getScheduleState(gid);
  await loadCompanyMaster().catch(() => {});

  let moved = 0, merged = 0;
  const unknown = [], kept = new Set();
  for (const person of people) {
    const mine = [...st.items.values()].filter(v => v.person === person);
    if (!mine.length) { unknown.push(person); continue; }
    const names = [...new Set(mine.map(v => v.company))];
    const targets = names.filter(n => n !== company && (!n || companiesCompatible(n, company)));
    names.filter(n => n && n !== company && !targets.includes(n)).forEach(n => kept.add(n));
    const r = moveRecordsToCompany(st.items, person, targets, company);
    moved += r.moved; merged += r.merged;
    await rememberWorker(gid, person, { company });
  }
  merged += mergeExistingFlightDuplicates(st.items);
  if (moved) await persistSchedule(gid);

  const found = people.filter(p => !unknown.includes(p));
  const lines = [];
  if (moved) lines.push(`✅ ${found.join("、")} 的記錄改成「${company}」` + (merged ? `，重複的 ${merged} 筆已合併` : ""));
  else if (found.length) lines.push(`${found.join("、")} 沒有要改的記錄`);
  if (kept.size) lines.push(`「${[...kept].join("、")}」跟「${company}」合不起來，當成另一位同名的人，沒有動`);
  if (unknown.length) lines.push(`找不到 ${unknown.join("、")} 的記錄`);
  console.log("🏭 !公司：", gid, people.join("、"), company, `改 ${moved} 筆、併 ${merged} 筆`);
  return replyText(replyToken, lines.join("\n"));
}

/**
 * 把「沒有公司」的孤兒記錄併回同一個人有公司的那筆。
 *
 * 成因：第一則寫「善德黃文中…」，改期時只寫「黃文中改訂1/6…」。
 * 鍵是 公司|姓名|類別，所以會變成 善德|黃文中|出境 和 |黃文中|出境 兩筆，
 * 彙整上同一個人出現兩個互相矛盾的日期，而沒有公司的那筆也產不出通知書。
 *
 * 新進來的訊息已經會自己補公司，但先前存壞的要在載入時收拾乾淨，
 * 不然它會一直賴到過期為止。保留比較新的那一筆內容，掛在有公司的鍵底下。
 */
function mergeCompanylessDuplicates(items) {
  const fixes = [];
  for (const [key, v] of items) {
    if (v.company || !v.person) continue;

    let host = null, hostKey = null;
    for (const [k2, v2] of items) {
      if (k2 === key) continue;
      if (v2.person === v.person && v2.category === v.category && v2.company) {
        host = v2; hostKey = k2; break;
      }
    }
    if (!host) continue;

    // 兩筆講同一件事，留後來那則訊息的內容（見 pickSurvivor），掛在有公司的那把鍵上。
    // 不能比 updatedAt：舊那筆被貼機票時碰過就會變新，西莉拉的 12/22 未定就這樣蓋掉了 12/26
    fixes.push({ dropKey: key, hostKey, value: mergeTwoRecords(host, v, host.company) });
  }

  for (const f of fixes) {
    items.delete(f.dropKey);
    items.set(f.hostKey, f.value);
    console.log(`🏭 合併沒寫公司的重複記錄：${f.dropKey} → ${f.hostKey}`);
  }
  return fixes.length;
}

function migrateLegacyCategories(items) {
  /*
    鍵本身也含類型（「善德|裴文雄|回程」），所以只改欄位不改鍵的話，
    下次同一筆寫進來會用新鍵「…|入境」，又變成兩筆。鍵要一起換。

    先收集再套用，不要邊走邊改 Map。
  */
  const pending = [];
  for (const [k, v] of items) {
    const next = LEGACY_CATEGORY_RENAMES[v?.category];
    if (next) pending.push([k, v, next]);
  }

  for (const [oldKey, v, next] of pending) {
    v.category = next;
    items.delete(oldKey);
    items.set(scheduleItemKey(v), v);
  }
  return pending.length;
}

/**
 * 已存資料裡的重複航班清一次。
 *
 * dropDuplicateFlights 只在有新航班寫入時才會觸發，所以在那之前就已經
 * 存進去的重複（例如同一班飛機先記成「班機」、後來又記成「入境」）
 * 會一直留著，每週都被列出來。載入時掃一次把它們併掉。
 *
 * 留哪一筆：有方向的（出境／入境）優先於方向不明的「班機」，
 * 都有方向時留比較晚更新的。
 */
function mergeExistingFlightDuplicates(items) {
  const groups = new Map();

  for (const [k, v] of items) {
    if (!FLIGHT_CATEGORIES.has(v?.category)) continue;
    const g = `${v.company}|${v.person}|${v.startDate}`;
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push([k, v]);
  }

  let removed = 0;
  for (const entries of groups.values()) {
    if (entries.length < 2) continue;

    entries.sort(([, a], [, b]) => {
      const aDir = a.category !== "班機" ? 1 : 0;
      const bDir = b.category !== "班機" ? 1 : 0;
      if (aDir !== bDir) return bDir - aDir;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });

    for (const [k] of entries.slice(1)) {
      items.delete(k);
      removed++;
    }
  }
  return removed;
}

/**
 * 存入新的航班前，清掉同一個人、同一天、同屬航班類的舊紀錄。
 *
 * 鍵帶著類型，所以「班機」和「入境」是兩個不同的鍵 —— 一班飛機先被記成
 * 沒有方向的「班機」，之後的訊息補上方向記成「入境」，就會在彙整裡列兩次。
 * 同一個人同一天不會有兩班不同方向的飛機，所以用日期判定是安全的。
 */
function dropDuplicateFlights(items, incoming) {
  if (!FLIGHT_CATEGORIES.has(incoming.category)) return 0;

  const incomingKey = scheduleItemKey(incoming);
  let removed = 0;

  for (const [k, v] of items) {
    if (k === incomingKey) continue;
    if (v.company === incoming.company &&
        v.person === incoming.person &&
        v.startDate === incoming.startDate &&
        FLIGHT_CATEGORIES.has(v.category)) {
      items.delete(k);
      removed++;
    }
  }
  return removed;
}

/* ── 儲存 ──────────────────────────────────────────────────
   一個群組一份文件（groupSchedules/{gid}），項目放在 items 這個 map 裡。
   這樣彙整時只要讀一次 Firestore，不必查詢整個集合。
   每筆約 200 bytes，累積一兩百筆也遠低於 Firestore 單一文件 1MB 的上限。
*/

/** Firestore 的 map 欄位鍵不能含 . / ~ * [ ]，公司名稱偶爾會有標點 */
function safeFieldKey(key) {
  return String(key).replace(/[./~*[\]]/g, "_");
}

/** 丟掉結束日已經在今天之前的項目。回傳 [留下的 Map, 丟掉幾筆] */
function pruneExpired(itemsObj, todayYMD) {
  const kept = new Map();
  let dropped = 0;
  for (const [k, v] of Object.entries(itemsObj || {})) {
    if (v?.endDate && (v.endDate >= todayYMD || isOverdueTicketing(v, todayYMD))) kept.set(k, v);
    else dropped++;
  }
  return [kept, dropped];
}

/** 開票期限已經過了、還沒看到開票，而且還在提醒期內（見 TICKET_OVERDUE_KEEP_DAYS） */
function isOverdueTicketing(v, todayYMD) {
  return v?.category === "開票期限" && !v.ticketedAt && Boolean(v.endDate) &&
    v.endDate < todayYMD && daysBetween(v.endDate, todayYMD) <= TICKET_OVERDUE_KEEP_DAYS;
}

/**
 * 彙整要列的，和另外放在最上面提醒的。
 *   ・開好票的開票期限：不列（已經不用做什麼了；通知書上的最後開票日照樣印得出來）
 *   ・過了期限還沒看到開票的：不混在日期清單裡，抽出來放最上面
 */
function splitForDigest(items, todayYMD) {
  const visible = new Map();
  const overdue = [];
  for (const [k, v] of items) {
    if (v.category === "開票期限" && v.ticketedAt) continue;
    if (isOverdueTicketing(v, todayYMD)) { overdue.push(v); continue; }
    if (v.endDate < todayYMD) continue;
    visible.set(k, v);
  }
  return { visible, overdue: overdue.sort(sortByStart) };
}

function overdueNote(overdue) {
  const name = overdue.find(v => v.person)?.person || "名字";
  return {
    tone: "red", title: "開票期限過了，還沒看到開票",
    lines: [...overdue.slice(0, 8).map(v => `${formatDisplayDate(v.startDate)}　${formatSubject(v)}`),
            ...(overdue.length > 8 ? [`⋯⋯ 還有 ${overdue.length - 8} 筆`] : [])],
    hint: [`開好了請打「${name} 已開票」`, "沒開的話，訂位可能已被取消"]
  };
}

/*
  彙整最上面的提醒。每一則是 { tone, title, lines, hint }，
  文字版和卡片版（Flex）共用同一份內容，只是畫法不同。
*/
function noteTextLines(note) {
  return ["", `${note.tone === "red" ? "🔴" : "⚠️"} ${note.title}`, ...note.lines, ...(note.hint || [])];
}

/** 把提醒插在文字彙整的標題下面（放最上面才不會被長度上限截掉） */
function withNotes(body, notes) {
  if (!body || !notes.length) return body;
  const lines = body.split("\n");
  return [lines[0], ...notes.flatMap(noteTextLines), ...lines.slice(1)].join("\n");
}


/* ── 彙整排版 ──────────────────────────────────────────── */

/** 「聚隆-黎青松」；缺一邊就只顯示另一邊 */
function formatSubject(item) {
  if (item.company && item.person) return `${item.company}-${item.person}`;
  return item.company || item.person || "（沒寫名字）";
}

/** 依開始日排序；同一天再依主體名稱，讓每次輸出的順序一致 */
function sortByStart(a, b) {
  if (a.startDate !== b.startDate) return a.startDate < b.startDate ? -1 : 1;
  return formatSubject(a).localeCompare(formatSubject(b), "zh-Hant");
}

/*
  一行放得下幾個全形字。

  從實機截圖反推出來的：「12/28（一）　善德-裴文雄　出境」是 15 個全形單位，
  在直式畫面被折斷；「2/7（日）　聚隆-鄧順　期滿」是 13，沒有被折。
  所以臨界值在 13～14 之間，取 13。

  但這個門檻不是「絕對不能超過」，而是「超過才把細節折到下一行」。
  折行會讓一筆資料拆成兩行，清單變得又長又碎 —— 使用者寧可整行擠一點、
  必要時自己把手機字體調小，也不要一筆被拆成兩行。所以門檻刻意放寬到 18，
  讓「聚隆-黎青松 出境 CI791 0815-1035」（16）這種完整的一行留得住。

  這個數字會隨手機和字級變動，所以做成環境變數 —— 換手機或改字體大小時
  不用改程式，調 DIGEST_LINE_WIDTH 就好。

  折行本身不是問題，問題是 LINE 折行後的續行會貼齊最左邊 ——
  「BR397 0915-1135」掉到下一行頂格，整個清單的欄位就斷掉。
  所以排版前先量寬度，自己決定在哪裡斷。
*/
const DIGEST_LINE_WIDTH = Number(process.env.DIGEST_LINE_WIDTH ?? 18);

// 通知書
const NOTICE_ENABLED = process.env.NOTICE_ENABLED !== "false";
const NOTICE_DEFAULT_BAGGAGE = Number(process.env.NOTICE_DEFAULT_BAGGAGE ?? 23);
// 連結有效期綁航班而不是綁天數：通知書的用途到搭機為止，過了自然失效。
const NOTICE_LINK_GRACE_DAYS = Number(process.env.NOTICE_LINK_GRACE_DAYS ?? 3);
// Render 的對外網址，例如 https://xxx.onrender.com（結尾不要斜線）
const NOTICE_BASE_URL = String(process.env.NOTICE_BASE_URL || "").replace(/\/+$/, "");
/*
  留白欄位填全形底線，不要用空白。

  空白只有在「範本那一格本來就設了底線、而且不在段落結尾」時才看得到線。
  像「機票費(含接送) NT$」那格剛好在段落最後，渲染器不會替行尾空白畫底線，
  印出來就是一片空，根本看不出那裡要填東西。
*/
/*
  手寫底線。用半形底線：全形「＿」在微軟正黑體裡每個字之間有空隙，
  Word 上會變成「_ _ _ _ _ _」斷斷續續的；半形的會連成一條線。
*/
const NOTICE_BLANK = "_".repeat(10);

/** 這一格算不算有填？留白用的底線和空白都不算 */
function isFilledField(v) {
  return String(v ?? "").replace(/[\s＿_]/g, "").length > 0;
}

// 機票圖辨識
const TICKET_OCR_ENABLED = process.env.TICKET_OCR_ENABLED !== "false";
const TICKET_MAX_BYTES = Number(process.env.TICKET_MAX_BYTES ?? 6 * 1024 * 1024);
const TICKET_DOWNLOAD_TIMEOUT_MS = Number(process.env.TICKET_DOWNLOAD_TIMEOUT_MS ?? 12000);
/*
  辨識給自己的逾時，不共用翻譯那個 20 秒 —— 一整頁機票截圖看起來比翻一句話慢得多。
  但 LINE 的 reply token 只有 60 秒，下載 12 秒 + 辨識 40 秒還留得下回覆的時間；
  再放寬就會變成「辨識成功了，但回不出去」，群組一樣什麼都看不到。
*/
const TICKET_TIMEOUT_MS = Number(process.env.TICKET_TIMEOUT_MS ?? 40000);
// 圖和說明文字是分開兩則訊息，要在這個時間內配對
const TICKET_PAIR_WINDOW_MS = Number(process.env.TICKET_PAIR_WINDOW_MS ?? 30 * 60 * 1000);
// 單一群組每天最多辨識幾張，避免有人狂貼圖把錢燒掉
const TICKET_DAILY_LIMIT = Number(process.env.TICKET_DAILY_LIMIT ?? 40);
const TICKET_MODEL = process.env.TICKET_MODEL || TRANSLATE_MODEL;

/*
  欄位之間用半形空格，不用全形。

  全形空格每個就是一個字寬，一行有三個欄位就先吃掉三個字 ——
  而那三個字正是讓「出境 CI791 0815-1035」留不住、被折到下一行的原因。
  半形空格夠分隔，省下來的寬度拿去放真正的內容。
*/
const FIELD_GAP = " ";

function displayWidth(text = "") {
  let n = 0;
  for (const ch of String(text)) {
    n += /[\u2E80-\u9FFF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6\u3000-\u303F]/.test(ch) ? 1 : 0.5;
  }
  return n;
}

const WD_SHORT = ["日", "一", "二", "三", "四", "五", "六"];

/** 「1/26（二）」，跨年才補年份 */
function formatDateHead(ymd, currentYear = null, withYear = false) {
  const d = new Date(ymd + "T00:00:00Z");
  if (Number.isNaN(d.getTime())) return ymd;
  const y = d.getUTCFullYear();
  const prefix = withYear || (currentYear && y !== currentYear) ? `${y}/` : "";
  return `${prefix}${d.getUTCMonth() + 1}/${d.getUTCDate()}（${WD_SHORT[d.getUTCDay()]}）`;
}

/**
 * 同一個人在同一天的多筆事項併成一筆。
 *
 * 杜友堅 1/11 同時有「結算」和「驗證」，原本是兩行，而兩行的前半
 * 「・聚隆-杜友堅」一字不差 —— 重複的部分佔掉大半行寬，真正的差異
 * （結算 / 驗證）反而被擠到看不見。併成「結算、驗證」一行。
 *
 * 細節不能一起併掉：併完只剩一行，但兩個事項可能各有各的細節，
 * 所以細節仍然各自列在續行，只有同時存在多個時才標上是哪一項的。
 */
/**
 * 好幾個人同一天同一件事併成一行：「大成柳營肉廠-西莉拉、農塔那 出境」。
 * 兩個工人一起離境時，最後工作日、開票期限、結算、出境原本各兩行，
 * 每行前半一模一樣 —— 彙整一長，真正要注意的事就被淹掉了。
 * 公司、事項、細節、日期區間全部一樣才併；有一點不同就分開列，免得看錯。
 */
function mergeSamePeopleSameEvent(entries) {
  const out = [];
  const byKey = new Map();
  for (const e of entries) {
    if (!e.person) { out.push(e); continue; }
    const k = JSON.stringify([e.company, e.label, e.details, e.span]);
    const hit = byKey.get(k);
    if (hit) { hit.people.push(e.person); continue; }
    const g = { ...e, people: [e.person] };
    byKey.set(k, g);
    out.push(g);
  }
  return out.map(e => e.people && e.people.length > 1
    ? { ...e, subject: e.company ? `${e.company}-${e.people.join("、")}` : e.people.join("、") }
    : e);
}

/** 卡片版要用原始的事項類型配顏色（標籤文字裡已經混了「（未定）」） */
function catsOf(list) {
  return list.map(it => ({ category: it.category, planned: it.status === "planned" }));
}

function mergeSameSubjectSameDay(group) {
  const bySubject = new Map();

  for (const it of group) {
    const k = formatSubject(it);
    if (!bySubject.has(k)) bySubject.set(k, []);
    bySubject.get(k).push(it);
  }

  return [...bySubject.entries()].map(([subject, list]) => {
    const categories = [];
    const details = [];

    for (const it of list) {
      // 還沒訂好的要看得出來，不然「出境」兩個字會讓人以為票已經開了
      const mark = it.status === "planned" ? "（未定）" : "";
      const cat = it.category && it.category !== "其他" ? `${it.category}${mark}` : "";
      if (cat && !categories.includes(cat)) categories.push(cat);

      const detail = it.detail && !it.detail.includes(it.category) ? it.detail : "";
      if (detail) details.push({ cat, detail });
    }

    // 「其他」沒有類型可顯示時，拿它的細節當主體後面的說明
    const who = { company: list[0].company || "", person: list[0].person || "" };
    if (!categories.length && details.length === 1) {
      return { subject, ...who, label: details[0].detail, details: [], span: spanOf(list), cats: catsOf(list) };
    }

    return {
      subject,
      ...who,
      label: categories.join("、"),
      details,
      span: spanOf(list),
      cats: catsOf(list)
    };
  });
}

/**
 * 有第二個日期的那一筆，連同它是哪一種。
 *
 * 兩個日期有兩種截然不同的意思，顯示方式不能一樣：
 *   區間　　「請假 3/1-3/5」　　→ 從頭到尾都是　→「至 3/5」
 *   二擇一　「12/22或12/23出境」→ 只會發生一天　→「或 12/23」
 * 用「至」去講二擇一，會變成「12/22 到 12/23 都在出境」，意思就錯了。
 *
 * 判斷依據是 dateText —— 提示詞要求保留原文的寫法，二擇一會帶著「或」。
 */
function spanOf(list) {
  const ranged = list.find(it => it.endDate && it.endDate !== it.startDate);
  if (!ranged) return null;
  return {
    endDate: ranged.endDate,
    alternative: /或|、/.test(ranged.dateText || "")
  };
}

/**
 * 把「主體」和幾段附加資訊組成行，塞不下的往下折並縮排。
 *
 * 附加資訊依序是「至 X（區間結束日）」和細節（班機號＋時間）。
 * 兩者都可能讓行超出寬度，處理方式一樣，所以寫在一起 ——
 * 之前把區間直接接在後面不判斷寬度，返鄉那行就超出去被 LINE 折斷了。
 */
function pushWrappedLine(out, base, extras) {
  let line = base;
  const overflow = [];

  for (const extra of extras) {
    if (!extra) continue;
    if (displayWidth(line + FIELD_GAP + extra) <= DIGEST_LINE_WIDTH && !overflow.length) {
      line += FIELD_GAP + extra;
    } else {
      overflow.push(extra);
    }
  }

  out.push(line);
  for (const extra of overflow) out.push(`　　${extra}`);
}

/**
 * 把一批項目依日期分段推進輸出。
 *
 *   ・日期一律自成一行，事項一律用「・」條列。格式固定，掃起來才整齊 ——
 *     單筆時把日期和事項擠在同一行會超出寬度，反而被 LINE 折斷。
 *   ・開啟 withMonthHeaders 時插入月份標題，行內的日期就只要 M/D
 *     （每行開頭都掛著「2027/」是最明顯的雜訊來源）
 *   ・細節（班機號＋時間）塞不進同一行時折到下一行並縮排，
 *     變成刻意的層次而不是被擠出來的斷行
 */
function pushDateGroups(out, items, thisYear, withMonthHeaders, showCategory = true) {
  const byDate = new Map();
  for (const it of items) {
    if (!byDate.has(it.startDate)) byDate.set(it.startDate, []);
    byDate.get(it.startDate).push(it);
  }

  let currentMonth = null;

  for (const [date, group] of byDate) {
    if (withMonthHeaders) {
      const [y, m] = date.split("-").map(Number);
      const label = `${y}年${m}月`;
      if (label !== currentMonth) {
        out.push("", `━━ ${label} ━━`);
        currentMonth = label;
      }
    }

    out.push(formatDateHead(date, withMonthHeaders ? null : thisYear, false));

    for (const entry of mergeSamePeopleSameEvent(mergeSameSubjectSameDay(group))) {
      // 結束日不帶年份 —— 上面的日期行已經寫了
      const span = entry.span
        ? `${entry.span.alternative ? "或" : "至"} ${formatDateHead(entry.span.endDate, null, false).replace(/（.）$/, "")}`
        : "";

      const label = showCategory && entry.label ? `${FIELD_GAP}${entry.label}` : "";
      const details = entry.details.map(d => {
        // 一筆裡有好幾個細節時要標出是哪一項的，否則看不出對應關係
        const prefix = entry.details.length > 1 && d.cat ? `${d.cat}：` : "";
        return `${prefix}${d.detail}`;
      });

      // 不加項目符號：日期行有「（三）」而事項行以公司名開頭，本來就分得出來，
      // 而黑點要佔掉一個字寬，正好是細節能不能留在同一行的差距
      pushWrappedLine(out, `${entry.subject}${label}`, [span, ...details]);
    }
  }
}

/**
 * 週五彙整：近期獨立成一段放最上面，其餘依月份分段。
 *
 * 分段的理由：內容是「全部未過期」，累積起來可能橫跨半年幾十筆，
 * 快到期的那筆混在中間就等於沒提醒到 —— 而「久了會忘記」正是這個功能的目的。
 */
function buildWeeklyDigest(items, todayYMD, soonDays) {
  const list = [...items.values()].sort(sortByStart);
  if (list.length === 0) return null;

  const thisYear = Number(todayYMD.slice(0, 4));
  const soon = [];
  const later = [];
  for (const it of list) {
    (daysBetween(todayYMD, it.startDate) <= soonDays ? soon : later).push(it);
  }

  const out = [`📋 資料彙整　共 ${list.length} 筆`];

  if (soon.length) {
    out.push("", `⚠️ ${soonDays} 天內`);
    // 近期全部落在同一兩週內，再插月份標題只是多餘的分隔
    pushDateGroups(out, soon, thisYear, false);
  }

  if (later.length) {
    pushDateGroups(out, later, thisYear, true);
  }

  return out.join("\n");
}

/**
 * 依「人」彙整：一個移工底下列出他全部的行程。
 *
 * 依日期排的清單適合問「接下來要做什麼」，但同一個移工的行程會散在各處 ——
 * 杜友堅的「工作到／結算／驗證／出境」橫跨四個日期，要往回翻才拼得起來。
 * 處理某一個人的事情時，這個檢視一眼就看得完。
 *
 * 主體已經在【】標題上，行內就只剩日期和事項，是三種檢視裡最窄的一種。
 */
function buildPersonDigest(items, todayYMD) {
  const list = [...items.values()];
  if (list.length === 0) return null;

  const bySubject = new Map();
  for (const it of list) {
    const k = formatSubject(it);
    if (!bySubject.has(k)) bySubject.set(k, []);
    bySubject.get(k).push(it);
  }

  // 依各人最早的一筆排序，快到期的人排前面
  const ordered = [...bySubject.entries()].sort((a, b) => {
    const ea = a[1].reduce((m, x) => (x.startDate < m ? x.startDate : m), "9999");
    const eb = b[1].reduce((m, x) => (x.startDate < m ? x.startDate : m), "9999");
    return ea < eb ? -1 : ea > eb ? 1 : a[0].localeCompare(b[0], "zh-Hant");
  });

  const lines = [`📋 依人彙整　共 ${list.length} 筆`];

  for (const [subject, group] of ordered) {
    lines.push("", `【${subject}】`);

    // 同一個人同一天的多筆併成一筆（結算＋驗證 → 結算、驗證）
    const byDate = new Map();
    for (const it of group.sort(sortByStart)) {
      if (!byDate.has(it.startDate)) byDate.set(it.startDate, []);
      byDate.get(it.startDate).push(it);
    }

    /*
      年份只在換年時印一次。同一個人的行程通常集中在相鄰幾個月，
      每行都掛「2027/」佔掉三個字寬，卻幾乎每行都一樣。
    */
    let lastYear = null;

    for (const [date, dayItems] of byDate) {
      const year = Number(date.slice(0, 4));
      const head = formatDateHead(date, null, false);
      const dateLabel = year !== lastYear ? `${year}/${head}` : head;
      lastYear = year;

      for (const entry of mergeSameSubjectSameDay(dayItems)) {
        const span = entry.span
          ? `${entry.span.alternative ? "或" : "至"} ${formatDateHead(entry.span.endDate, null, false).replace(/（.）$/, "")}`
          : "";
        const label = entry.label ? `${FIELD_GAP}${entry.label}` : "";
        const details = entry.details.map(d => {
          const prefix = entry.details.length > 1 && d.cat ? `${d.cat}：` : "";
          return `${prefix}${d.detail}`;
        });

        pushWrappedLine(lines, `${dateLabel}${label}`, [span, ...details]);
      }
    }
  }
  return lines.join("\n");
}

/**
 * 月底彙整：同一批資料，但依事項類型分組。
 *
 * 跟週五那份資料完全相同（都是「全部未過期」），差別只在排法。
 * 依日期排適合當行動清單，依分類排適合盤點「開票期限還有哪幾筆沒處理」。
 */
function buildMonthlyDigest(items, todayYMD, title = "📋 月底總覽") {
  const list = [...items.values()];
  if (list.length === 0) return null;
  const thisYear = Number(String(todayYMD || "").slice(0, 4)) || null;

  const byCategory = new Map();
  for (const it of list) {
    if (!byCategory.has(it.category)) byCategory.set(it.category, []);
    byCategory.get(it.category).push(it);
  }

  // 類型順序固定，讓每個月的報表長得一樣，好比對
  const ordered = SCHEDULE_CATEGORIES.filter(c => byCategory.has(c));
  for (const c of byCategory.keys()) if (!ordered.includes(c)) ordered.push(c);

  const lines = [`${title}　共 ${list.length} 筆`];
  for (const cat of ordered) {
    lines.push("", `【${cat}】`);
    /*
      分類底下仍然依日期分段。同一類裡同一天有好幾個人是常態
      （2/22 四個人期滿），日期印一次就好。
      這裡不再插月份標題 —— 已經有【類型】當標題，再加一層會太碎。
    */
    pushDateGroups(lines, byCategory.get(cat).sort(sortByStart), thisYear, false, false);
  }
  return lines.join("\n");
}

/* ── 觸發判斷 ──────────────────────────────────────────────
   不用排程器。每則訊息進來時問：「最近一次該發的時間點過了嗎？那次發了嗎？」

   這樣 Render 免費方案休眠也不影響 —— 沒人講話本來就不需要發，
   而有人講話時程式一定是醒著的。
*/

/** 最近一個已經過去的「週五 13:00」是哪一天 */
function lastPassedWeekly(now, dow0to6, hour0to23) {
  const t = taipeiDate(now);
  const dow = t.getUTCDay();
  const hour = t.getUTCHours();

  let back;
  if (dow === dow0to6) back = hour >= hour0to23 ? 0 : 7;
  else if (dow > dow0to6) back = dow - dow0to6;
  else back = dow + (7 - dow0to6);

  const target = new Date(t.getTime() - back * 86400000);
  return [
    target.getUTCFullYear(),
    String(target.getUTCMonth() + 1).padStart(2, "0"),
    String(target.getUTCDate()).padStart(2, "0")
  ].join("-");
}

/** 最近一個已經過去的「月底 13:00」，回傳 { key: "2026-12", ymd } */
function lastPassedMonthly(now, hour0to23) {
  const ymd = taipeiYMD(now);
  const [y, m, d] = ymd.split("-").map(Number);
  const { hour } = taipeiDowHour(now);
  const pad = n => String(n).padStart(2, "0");

  if (d === daysInMonth(y, m) && hour >= hour0to23) {
    return { key: `${y}-${pad(m)}`, ymd };
  }
  const py = m === 1 ? y - 1 : y;
  const pm = m === 1 ? 12 : m - 1;
  return { key: `${py}-${pad(pm)}`, ymd: `${py}-${pad(pm)}-${pad(daysInMonth(py, pm))}` };
}

/**
 * 這個群組現在該發哪一種彙整？回傳 "monthly" | "weekly" | null
 *
 * 月底優先：月底剛好是週五時只發一份，不要連發兩則洗版。
 *
 * maxPendingDays 只對月底那份有實際作用：月底過了二十天才有人講話時，
 * 補一份標題寫著「月底總覽」的東西很奇怪，不如跳過。
 *
 * 對週五那份幾乎不會觸發 —— 最近的週五永遠在七天以內。這是對的：
 * 彙整內容是「全部未過期」，沉寂三個月的群組甦醒時收到的仍然是當下正確的清單，
 * 不像「本週摘要」那種晚送就失真。
 */
function dueDigestKind(state, now, { weeklyDow, hour, maxPendingDays }) {
  const todayYMD = taipeiYMD(now);

  const monthly = lastPassedMonthly(now, hour);
  if (state.lastMonthlyKey !== monthly.key &&
      daysBetween(monthly.ymd, todayYMD) <= maxPendingDays) {
    return "monthly";
  }

  const weeklyYMD = lastPassedWeekly(now, weeklyDow, hour);
  if (state.lastWeeklyKey !== weeklyYMD &&
      daysBetween(weeklyYMD, todayYMD) <= maxPendingDays) {
    return "weekly";
  }

  return null;
}

/**
 * 過期但還沒標記的，要補標記成已發（但不送出）。
 * 不做的話，一個沉寂三個月的群組會在下次有人講話時收到一份過時的彙整。
 */
function overdueKeysToSkip(state, now, { weeklyDow, hour, maxPendingDays }) {
  const todayYMD = taipeiYMD(now);
  const skip = {};

  const monthly = lastPassedMonthly(now, hour);
  if (state.lastMonthlyKey !== monthly.key &&
      daysBetween(monthly.ymd, todayYMD) > maxPendingDays) {
    skip.lastMonthlyKey = monthly.key;
  }

  const weeklyYMD = lastPassedWeekly(now, weeklyDow, hour);
  if (state.lastWeeklyKey !== weeklyYMD &&
      daysBetween(weeklyYMD, todayYMD) > maxPendingDays) {
    skip.lastWeeklyKey = weeklyYMD;
  }

  return skip;
}

/* ── 與 Firestore／OpenAI／LINE 的接線 ──────────────────── */

/*
  記憶體快取，照 groupLang 那些的做法：開機載入一次，之後讀記憶體、寫兩邊。
  彙整時要讀整份清單，每次都查 Firestore 會拖慢訊息處理。
*/
const groupSchedules = new Map(); // gid → { items: Map, lastWeeklyKey, lastMonthlyKey, mode }

/**
 * 已經存著的記錄裡，人名其實是被 @ 的群組成員（那則訊息裡有「@長青馬千惠」）→ 把名字拿掉。
 * 沒有公司的就變成「（沒寫名字）」的一筆，跟新訊息的處理一樣。回傳改了幾筆
 */
function dropStaffAsWorker(items, staffNames = []) {
  let n = 0;
  for (const [k, v] of [...items]) {
    if (!v.person) continue;
    const staff = [...staffNames, ...mentionedNames(v.sourceText)];
    if (!isStaffName(v.person, staff)) continue;
    items.delete(k);
    const next = { ...v, person: "" };
    const key = scheduleItemKey(next);
    items.set(key, items.has(key) ? mergeTwoRecords(items.get(key), next, next.company) : next);
    console.log(`👥 「${v.person}」是群組成員不是工人，從記錄拿掉：${k}`);
    n++;
  }
  return n;
}

/**
 * 人名欄裡是「武庭尊居留證」這種（舊版把一般訊息當成機票說明留下的）：整筆不是真的，刪掉。
 * 名字後面接證件、薪資這類詞的，不會是任何人的名字。
 */
function dropNonNameRecords(items) {
  let n = 0;
  for (const [k, v] of [...items]) {
    if (!v.person || !/居留證|健保卡|護照|體檢|薪資|扣款|遺失|重辦|補辦/.test(v.person)) continue;
    items.delete(k);
    console.log(`🧹 人名不像名字，刪掉這筆：${k}`);
    n++;
  }
  return n;
}

async function loadGroupSchedules() {
  // 判斷兩個公司寫法是不是同一家時會查客戶資料
  await loadCompanyMaster().catch(e => console.error("客戶資料載入失敗:", e.message));
  const snapshot = await db.collection("groupSchedules").get();
  const now = new Date();

  /*
    沒有紀錄過的期別補成「最近一次該發的時間點」，而不是留 null。

    留 null 代表「從來沒發過」，補發機制會判定它待發而立刻送出 ——
    一個今天才建立的群組因此會馬上收到一份上個月底的彙整。
    在這裡補，既修好新群組，也修好已經存著 null 的舊資料。

    只補 null。本來就有值的不要動，否則每次重新部署都會把
    真正待發的那一期抹掉。
  */
  let mergedTotal = 0;
  let migratedTotal = 0;

  snapshot.forEach(doc => {
    const d = doc.data() || {};
    const items = new Map(Object.entries(d.items || {}));
    migratedTotal += migrateLegacyCategories(items);
    mergedTotal += mergeExistingFlightDuplicates(items);
    mergedTotal += mergeCompanylessDuplicates(items);
    // 先前存著的「大成／大成柳營肉廠」這種同一人兩種寫法，開機時統一一次
    for (const person of new Set([...items.values()].map(v => v.person).filter(Boolean))) {
      mergedTotal += unifyPersonCompanies(items, person);
    }
    const staffNames = Array.isArray(d.staffNames) ? d.staffNames : [];
    mergedTotal += dropStaffAsWorker(items, staffNames);
    mergedTotal += dropNonNameRecords(items);

    groupSchedules.set(doc.id, {
      items,
      lastWeeklyKey: d.lastWeeklyKey || lastPassedWeekly(now, DIGEST_WEEKLY_DOW, DIGEST_HOUR),
      lastMonthlyKey: d.lastMonthlyKey || lastPassedMonthly(now, DIGEST_HOUR).key,
      mode: d.mode || "auto",
      staffNames
    });
  });

  console.log(`✅ 已載入 ${groupSchedules.size} 個群組的行程記錄`);
  if (migratedTotal) {
    console.log(`♻️ 載入時更新了 ${migratedTotal} 筆舊的事項類型`);
  }
  if (mergedTotal) {
    console.log(`🔀 載入時合併了 ${mergedTotal} 筆重複航班`);
  }
}

function getScheduleState(gid) {
  if (!groupSchedules.has(gid)) {
    /*
      新群組的兩個「上次發送」一開始就設成「最近一次該發的時間點」，
      不是 null。

      設 null 的話，剛綁定的群組會被判定成「上一次的彙整還沒發」而立刻補送 ——
      12/1 綁定的群組馬上收到一份「月底行程總覽」，但它在 11 月底根本還不存在，
      而且一筆資料都還沒有。使用者看到的是「我貼一則訊息就回我一份彙整」。

      補發機制本身要留（週五傍晚沒人講話、週六才送出是正常的），
      只是不補發這個群組誕生之前的期別。
    */
    const now = new Date();
    groupSchedules.set(gid, {
      items: new Map(),
      lastWeeklyKey: lastPassedWeekly(now, DIGEST_WEEKLY_DOW, DIGEST_HOUR),
      lastMonthlyKey: lastPassedMonthly(now, DIGEST_HOUR).key,
      mode: "auto"
    });
  }
  return groupSchedules.get(gid);
}

async function persistSchedule(gid) {
  const st = getScheduleState(gid);
  const items = {};
  for (const [k, v] of st.items) items[safeFieldKey(k)] = v;
  try {
    await db.collection("groupSchedules").doc(gid).set({
      items,
      lastWeeklyKey: st.lastWeeklyKey,
      lastMonthlyKey: st.lastMonthlyKey,
      mode: st.mode,
      staffNames: st.staffNames || [],
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    });
  } catch (e) {
    console.error("行程記錄寫入失敗:", gid, e.message);
  }
}

/*
  這個群組要不要跑行程彙整。

  預設條件是「已綁定授權者、但沒有設定翻譯語言」—— 也就是機器人在這個群組
  本來就不做事。但不把條件寫死：哪天有人在這種群組設了語言，
  功能會無聲無息停掉，沒有人會知道為什麼。所以留一個明確的開關可以蓋過。
*/
function isScheduleGroup(gid) {
  if (!SCHEDULE_DIGEST_ENABLED) return false;
  const mode = groupSchedules.get(gid)?.mode || "auto";
  if (mode === "on") return true;
  if (mode === "off") return false;
  const hasInviter = Boolean(groupInviter.get(gid));
  const hasLangs = (groupLang.get(gid) || new Set()).size > 0;
  return hasInviter && !hasLangs;
}

/** 呼叫模型抽出行程項目。失敗一律回空陣列 —— 這個功能不該讓訊息處理中斷 */
async function extractScheduleItems(text, todayYMD, staff = []) {
  try {
    const res = await axios.post(
      "https://api.openai.com/v1/chat/completions",
      {
        model: TRANSLATE_MODEL,
        max_completion_tokens: OPENAI_MAX_COMPLETION_TOKENS,
        ...(OPENAI_REASONING_EFFORT && !/^gpt-4/.test(TRANSLATE_MODEL)
          ? { reasoning_effort: OPENAI_REASONING_EFFORT }
          : {}),
        messages: [
          { role: "system", content: buildScheduleExtractPrompt(todayYMD) },
          ...(staff.length ? [{ role: "system", content:
            `這個群組的成員（我們的同事、工廠窗口），不是工人，person 絕對不能填他們：${staff.join("、")}` }] : []),
          { role: "user", content: text }
        ]
      },
      {
        headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
        timeout: OPENAI_TIMEOUT_MS
      }
    );

    recordTokenUsage(res.data?.usage, TRANSLATE_MODEL, "schedule");
    return parseScheduleJson(res.data?.choices?.[0]?.message?.content);
  } catch (e) {
    console.error("行程抽取失敗:", e.response?.data?.error?.message || e.message);
    return [];
  }
}

/**
 * 收一則訊息。先用 regex 篩掉沒有日期的（多數訊息），剩下的才付錢給 LLM。
 *
 * 全程安靜，不回任何訊息 —— 使用者要的是「久了會忘記」的提醒，
 * 不是每則訊息都被機器人覆述一遍。
 */
async function recordScheduleFromMessage(gid, text, messageId, { mentionees = [] } = {}) {
  if (!looksLikeScheduleMessage(text)) return { changed: 0, people: [] };

  // 被 @ 的人記起來：這次的、以前在這個群組被 @ 過的，都不是工人
  const st0 = getScheduleState(gid);
  const mentioned = mentionedNames(text, mentionees);
  const known = st0.staffNames || [];
  const fresh = mentioned.filter(n => !known.includes(n));
  if (fresh.length) {
    st0.staffNames = [...known, ...fresh].slice(-50);
    console.log("👥 記下群組成員：", gid, fresh.join("、"));
  }
  const staff = st0.staffNames || [];

  const todayYMD = taipeiYMD();
  const raw = await extractScheduleItems(text, todayYMD, staff);
  if (!raw.length) {
    if (fresh.length) await persistSchedule(gid);
    return { changed: 0, people: [] };
  }

  // 判斷「同一家公司不同寫法」要查後台客戶資料（有快取，不會每則都讀）
  await loadCompanyMaster().catch(e => console.error("客戶資料載入失敗:", e.message));

  const st = getScheduleState(gid);
  let changed = 0;

  /*
    「新的蓋掉舊的」只對「後來的訊息更新先前的訊息」成立。

    同一則訊息裡冒出相同的鍵，意思完全不同 —— 那是兩件不同的事被分到同一類，
    不是更新。來回機票就這樣掉過一筆：去程和回程都被標成「班機」，
    回程把去程蓋掉，使用者貼了兩張票只看到一張。

    類型清單已經拆出 去程／回程，但模型仍可能標錯，所以這裡再擋一層：
    同一則訊息內撞鍵就把日期併進鍵裡，兩筆都留著。寧可多一筆讓人刪，
    也不要安靜地少一筆 —— 少掉的那筆沒有人會發現。
  */
  const seenInThisMessage = new Set();
  // 這則訊息記到哪些人，後面要拿來跟待配對的機票對上護照英文名
  const recorded = new Set();
  const skipped = [];

  for (const r of raw) {
    /*
      還在跟工人商量的不記。

      「如果想搭一般航空早班機，1/8 BR397…要補差額2300元」這種句子裡
      有完整的日期和班機號，看起來跟真的訂好一模一樣。記下去的話，
      它會以「同一人同方向」的身分蓋掉真正訂好的那班，
      然後通知書就印出一張沒有人訂的機票。
    */
    if (r?.status === "proposal" || r?.tentative === true) {
      skipped.push(`${r.company || ""}${r.person || ""}/${r.category}/${r.startDate}`);
      continue;
    }

    const item = normalizeScheduleItem(r, todayYMD, text, messageId, { staff });
    if (!item) continue;

    /*
      後續訊息常常省略公司：先打「善德黃文中…」，改期時只打「黃文中改訂1/6…」。

      去重的鍵是 公司|姓名|類別，公司空著就變成另一把鑰匙，
      結果是舊的那班沒有被蓋掉，同一個人出現兩筆互相矛盾的出境日期；
      而且沒有公司就查不到全名，通知書根本產不出來。
      所以補上這個人先前已經記過的公司。
    */
    if (!item.company && item.person) {
      let inherited = null;
      for (const v of st.items.values()) {
        if (v.person === item.person && v.company &&
            (!inherited || (v.updatedAt || 0) > (inherited.updatedAt || 0))) {
          inherited = v;
        }
      }
      if (inherited) {
        item.company = inherited.company;
        console.log(`🏭 「${item.person}」沒寫公司，沿用先前的「${item.company}」`);
      }
    }

    let key = scheduleItemKey(item);
    if (seenInThisMessage.has(key)) {
      key = `${key}|${item.startDate}`;
      console.warn("⚠️ 同一則訊息有重複的行程鍵，改以日期區分：", key);
    }
    seenInThisMessage.add(key);

    /*
      同一班（同一個人、同一天）被重講一次：新訊息沒提到的欄位要用舊的補，不能被洗掉。
      丁氏平就是這樣：機票圖先補了「河內、台中」，後來一則只寫「12/10 VJ1935 1335-1525」的訊息
      蓋過去，目的地和出發機場就不見了，打 !通知書 才說找不到目的地。
    */
    const sameDay = FLIGHT_CATEGORIES.has(item.category)
      ? [...st.items.values()].filter(v => v.company === item.company && v.person === item.person &&
          v.startDate === item.startDate && FLIGHT_CATEGORIES.has(v.category))
      : [];
    const prevSameKey = st.items.get(key);
    for (const old of sameDay) Object.assign(item, keepUnmentioned(item, old));
    // 改了日期（重訂）：班機資料跟著換，但目的地通常不變，沒寫就沿用
    if (prevSameKey && FLIGHT_CATEGORIES.has(item.category) && prevSameKey.startDate !== item.startDate &&
        !item.destination && prevSameKey.destination) {
      item.destination = prevSameKey.destination;
    }

    const merged = dropDuplicateFlights(st.items, item);
    if (merged) console.log(`🔀 同一班航班已合併 ${merged} 筆舊紀錄：`, key);

    /*
      同一個開票期限被重講一次（旅行社貼總表、有人轉貼舊訊息）不代表要重開票，
      已開票的標記留著；日期不一樣才是新的訂位，要重新等開票。
    */
    const prev = st.items.get(key);
    if (item.category === "開票期限" && prev?.ticketedAt && prev.startDate === item.startDate) {
      item.ticketedAt = prev.ticketedAt;
      item.ticketedBy = prev.ticketedBy || null;
    }

    st.items.set(key, item);
    if (item.person) recorded.add(item.person);
    changed++;
  }

  /*
    同一個人、公司寫法合得起來的（大成／大成柳營肉廠）統一成一個寫法，同一件事記成兩筆的併掉。
    整則記完才做：一則訊息裡可能同時有這個人好幾件事。規則見 companiesCompatible 上方說明。
  */
  for (const person of recorded) unifyPersonCompanies(st.items, person);
  // 還是沒有公司的人：當場提醒（打的人還在群組裡，最好補）
  const companyless = [...recorded].filter(p => [...st.items.values()].some(v => v.person === p && !v.company));

  if (skipped.length) {
    console.log(`💭 略過還在商量的 ${skipped.length} 筆：`, gid, skipped.join("、"));
  }
  if (changed) {
    console.log(`🗓️ 記錄行程 ${changed} 筆：`, gid,
      raw.filter(r => r?.status !== "proposal" && r?.tentative !== true)
         .map(r => `${r.company || ""}${r.person || ""}/${r.category}/${r.startDate}`).join("、"));
    await persistSchedule(gid);
  }
  return { changed, people: [...recorded], companyless };
}

/*
  LINE 單則文字上限 5000 字。超過時刻意「截斷 + 指到後台」而不是分段送，
  因為 sendLongText 第二則之後只能用 push，而 push 是按群組人數計費的。
*/
const DIGEST_MAX_CHARS = 4500;

function clampDigest(text, total) {
  if (text.length <= DIGEST_MAX_CHARS) return text;
  const cut = text.slice(0, DIGEST_MAX_CHARS);
  const lastBreak = cut.lastIndexOf("\n");
  return (lastBreak > 0 ? cut.slice(0, lastBreak) : cut) +
    `\n\n⋯⋯ 共 ${total} 筆，其餘請至後台查看`;
}

/**
 * 只用 reply 送出。送不出去就回 false，呼叫端不會標記成已發，下次有人講話再試。
 *
 * 不用 safeReplyOrPush：那支在 reply 失敗時會改用 push，而 push 按群組人數計費，
 * 輕用量一個月只有 200 則，一個 14 人群組的彙整就吃掉 14 則。
 */
async function sendDigestReply(replyToken, gid, body, before = []) {
  // body：一段文字，或已經組好的訊息（卡片）。before：同一次 reply 要先送的訊息（例如「已開票」的回覆）——
  // reply token 只能用一次，要一起送；一次最多 5 則
  const main = typeof body === "string" ? [buildTextMessage(body)] : body;
  const msgs = [...before.filter(Boolean).map(t => buildTextMessage(t)), ...main].slice(0, 5);
  try {
    await client.replyMessage(replyToken, msgs.length === 1 ? msgs[0] : msgs);
    return true;
  } catch (e) {
    console.error("彙整 reply 失敗:", gid, e.response?.data || e.message);
    // 卡片被 LINE 退回（400）時 reply token 還沒用掉：換文字版再送一次
    if (body?.fallbackText && e.response?.status === 400) {
      try {
        const alt = [...before.filter(Boolean), body.fallbackText].map(t => buildTextMessage(t)).slice(0, 5);
        await client.replyMessage(replyToken, alt.length === 1 ? alt[0] : alt);
        console.warn("📋 彙整卡片被退回，已改送文字版:", gid);
        return true;
      } catch (e2) {
        console.error("彙整文字版也送不出去:", gid, e2.response?.data || e2.message);
      }
    }
    if (DIGEST_ALLOW_PUSH) {
      try {
        await linePush(gid, msgs.length === 1 ? msgs[0] : msgs, "彙整");
        console.warn("⚠️ 彙整改用 push 送出，已計入 LINE 額度:", gid);
        return true;
      } catch (e2) {
        console.error("彙整 push 也失敗:", gid, e2.response?.data || e2.message);
      }
    }
    return false;
  }
}

/**
 * 彙整最上面的提醒，由上到下：開票期限過了沒開票 → 沒寫公司 → 名字很像 → 分不出是哪一家公司。
 */
async function digestNotes(gid, visible, overdue) {
  const notes = [];
  if (overdue.length) notes.push(overdueNote(overdue));
  const companyless = findCompanyless(visible);
  if (companyless.length) notes.push(companylessNote(companyless));
  const pairs = await findSimilarNames(gid, visible).catch(() => []);
  if (pairs.length) notes.push(similarNameNote(pairs));
  const ambiguous = findAmbiguousCompanies(visible);
  if (ambiguous.length) notes.push(ambiguousCompanyNote(ambiguous));
  return notes;
}

/* ── 彙整卡片（Flex Message）────────────────────────────────
   文字版在手機上很擠：一行只放得下十幾個字，日期、公司、名字、班機全擠在一起往下折，
   LINE 又會把日期和時間自動變成藍色底線連結。卡片版可以自己排：
     ・左邊一欄日期（今天用橘色標出來），右邊是那天的事
     ・名字一行粗體；事項用有顏色的小標籤（出境藍、入境綠、開票期限紅、未定橘）
     ・公司和班機細節放第二行灰字；沒寫公司的直接標「沒寫公司」
     ・提醒放在最上面的色塊
   LINE 規定一張卡片的 JSON 最多 30 KB，一次回覆最多 5 則，所以內容多時拆成好幾張往下接；
   五張還放不下（大約兩百筆以上）就退回文字版。
   文字版沒有拿掉：「!彙整 文字」可以拿到能複製的版本。
*/
const DIGEST_FLEX = process.env.DIGEST_FLEX !== "false";
const FLEX_BUBBLE_MAX_BYTES = 28000;   // LINE 上限 30 KB，留一點餘裕
// 卡片寬度：giga 在手機上會貼滿到螢幕右邊，太滿；mega 是 LINE 一般卡片的寬度，右邊留一點空
const FLEX_BUBBLE_SIZE = process.env.FLEX_BUBBLE_SIZE || "mega";

const FLEX_COLOR = {
  brand: "#1F5F4A", brandSub: "#CFE6DC", ink: "#1F2328", sub: "#6B7280", faint: "#9AA0A6",
  line: "#ECEDEF", today: "#C2410C"
};
const FLEX_TAG = {
  出境: ["#1D4ED8", "#E8EFFE"], 班機: ["#1D4ED8", "#E8EFFE"], 返鄉: ["#1D4ED8", "#E8EFFE"],
  入境: ["#047857", "#E3F5EC"],
  開票期限: ["#B91C1C", "#FDEAEA"], 失聯: ["#B91C1C", "#FDEAEA"],
  結算: ["#6D28D9", "#F0E9FE"],
  驗證: ["#0E7490", "#E0F3F6"], 承接: ["#0E7490", "#E0F3F6"],
  期滿: ["#9A3412", "#FDEEE3"], 轉出到期: ["#9A3412", "#FDEEE3"], 滿年資: ["#9A3412", "#FDEEE3"]
};
const FLEX_TAG_PLANNED = ["#B45309", "#FEF3C7"];
const FLEX_TAG_OTHER = ["#4B5563", "#F1F2F4"];
const FLEX_NOTE = { red: ["#B91C1C", "#FDECEC"], amber: ["#B45309", "#FEF6E4"], green: ["#047857", "#E6F4EC"] };
const FLEX_NOTE_ICON = { red: "🔴", amber: "⚠️", green: "✅" };

const fxText = (text, o = {}) => ({ type: "text", text: String(text || " "), ...o });
const fxBox = (layout, contents, o = {}) => ({ type: "box", layout, contents, ...o });
const fxSep = () => ({ type: "separator", color: FLEX_COLOR.line });

function flexTag(text, [fg, bg]) {
  // 外面再包一層：橫排裡的子元件會被撐成整行高，標籤底色就變成一長條
  return fxBox("vertical", [
    fxBox("vertical", [fxText(text, { size: "xxs", weight: "bold", color: fg, align: "center" })],
      { backgroundColor: bg, cornerRadius: "4px", paddingStart: "6px", paddingEnd: "6px", paddingTop: "2px", paddingBottom: "2px" })
  ], { flex: 0 });
}

/**
 * 這件事要掛哪些標籤：每個事項類型一個，各自的顏色；還沒訂好的那一個換成橘色「・未定」。
 * 「結算、驗證、出境（未定）」以前整串一個橘色標籤，看起來像三件都未定。
 */
function flexTagsOf(e, mode) {
  const cats = [];
  for (const c of e.cats || []) {
    if (!c.category || c.category === "其他") continue;
    const hit = cats.find(x => x.category === c.category);
    if (hit) hit.planned = hit.planned || c.planned; else cats.push({ ...c });
  }
  if (mode !== "all") return cats.some(c => c.planned) ? [["未定", FLEX_TAG_PLANNED]] : [];
  if (!cats.length) return e.label ? [[e.label, FLEX_TAG_OTHER]] : [];
  return cats.map(c => c.planned ? [`${c.category}・未定`, FLEX_TAG_PLANNED] : [c.category, FLEX_TAG[c.category] || FLEX_TAG_OTHER]);
}

/** 一件事：第一行名字＋標籤，第二行公司和細節 */
function flexEntry(e, { tags = "all", personView = false } = {}) {
  const title = personView
    ? (e.label || "（事項）").replace(/（未定）/g, "")
    : (e.people?.length > 1 ? e.people.join("、") : (e.person || e.company || "（沒寫名字）"));
  const tagList = flexTagsOf(e, personView ? "planned" : tags);

  const row = [fxText(title, { size: "sm", weight: "bold", color: FLEX_COLOR.ink, wrap: true, flex: 1 })];
  // 一個標籤放名字右邊；好幾個就在名字下面排一排，名字才不會被擠到只剩兩個字寬
  if (tagList.length === 1) row.push(flexTag(...tagList[0]));

  const span = e.span
    ? `${e.span.alternative ? "或" : "至"} ${formatDateHead(e.span.endDate, null, false).replace(/（.）$/, "")}`
    : "";
  const details = (e.details || []).map(d => (e.details.length > 1 && d.cat ? `${d.cat.replace(/（未定）/g, "")}：` : "") + d.detail);
  const spans = [];
  if (!personView) {
    if (e.person && e.company) spans.push({ type: "span", text: e.company });
    else if (e.person || !e.company) spans.push({ type: "span", text: "沒寫公司", color: FLEX_TAG_PLANNED[0], weight: "bold" });
  }
  for (const t of [span, ...details].filter(Boolean)) {
    spans.push({ type: "span", text: spans.length ? `・${t}` : t });
  }

  const box = [fxBox("horizontal", row, { spacing: "sm" })];
  if (tagList.length > 1) {
    box.push(fxBox("horizontal", [...tagList.map(t => flexTag(...t)), fxBox("vertical", [], { flex: 1 })], { spacing: "xs" }));
  }
  if (spans.length) box.push({ type: "text", text: " ", contents: spans, size: "xs", color: FLEX_COLOR.sub, wrap: true });
  return fxBox("vertical", box, { spacing: "xs" });
}

/** 一天：左邊日期欄，右邊那天的事 */
function flexDateGroup(date, entries, todayYMD, opts) {
  const d = new Date(date + "T00:00:00Z");
  const isToday = date === todayYMD;
  // 依日期的那份有月份標題（2027年1月），年份不用再印；分類、依人的那兩份沒有，跨年要印
  const otherYear = opts.showYear && d.getUTCFullYear() !== Number(String(todayYMD).slice(0, 4));
  const color = isToday ? FLEX_COLOR.today : FLEX_COLOR.ink;
  const left = fxBox("vertical", [
    fxText(`${d.getUTCMonth() + 1}/${d.getUTCDate()}`, { size: "sm", weight: "bold", color }),
    fxText(isToday ? "今天" : `週${WD_SHORT[d.getUTCDay()]}`, { size: "xxs", color: isToday ? FLEX_COLOR.today : FLEX_COLOR.faint }),
    ...(otherYear ? [fxText(String(d.getUTCFullYear()), { size: "xxs", color: FLEX_COLOR.faint })] : [])
  ], { width: "48px", flex: 0 });
  const right = fxBox("vertical", entries.map(e => flexEntry(e, opts)), { flex: 1, spacing: "md" });
  return fxBox("horizontal", [left, right], { spacing: "md", paddingTop: "md", paddingBottom: "md" });
}

function flexSectionTitle(title, accent) {
  return fxBox("vertical", [fxText(title, { size: "sm", weight: "bold", color: accent ? FLEX_COLOR.today : FLEX_COLOR.brand })],
    { paddingTop: "lg", paddingBottom: "xs" });
}

function flexNote(note) {
  const [fg, bg] = FLEX_NOTE[note.tone] || FLEX_NOTE.amber;
  return fxBox("vertical", [
    fxText(`${FLEX_NOTE_ICON[note.tone] || "⚠️"} ${note.title}`, { size: "xs", weight: "bold", color: fg, wrap: true }),
    ...note.lines.map(l => fxText(l, { size: "xs", color: FLEX_COLOR.ink, wrap: true })),
    ...(note.hint || []).map(l => fxText(l, { size: "xxs", color: FLEX_COLOR.sub, wrap: true }))
  ], { backgroundColor: bg, cornerRadius: "8px", paddingAll: "10px", spacing: "xs", margin: "md" });
}

/** 依日期分組，同一天裡同一個人／同一批人的事併好（跟文字版同一套規則） */
function dateGroupsOf(list) {
  const byDate = new Map();
  for (const it of [...list].sort(sortByStart)) {
    if (!byDate.has(it.startDate)) byDate.set(it.startDate, []);
    byDate.get(it.startDate).push(it);
  }
  return [...byDate].map(([date, group]) => ({ date, entries: mergeSamePeopleSameEvent(mergeSameSubjectSameDay(group)) }));
}

/**
 * 三種檢視共用的骨架：[{ title, accent, groups:[{date, entries}] }]
 *   date　 7 天內（橘色）＋之後依月份
 *   分類　 依事項類型
 *   人　　 依人（同一個人的事集中在一段）
 */
function digestSections(view, items, todayYMD) {
  // 先照日期排：月份段落是照第一次遇到的順序建的，沒排的話 3 月會排在 2 月前面
  const list = [...items.values()].sort(sortByStart);
  if (view === "分類") {
    const byCat = new Map();
    for (const it of list) {
      if (!byCat.has(it.category)) byCat.set(it.category, []);
      byCat.get(it.category).push(it);
    }
    const order = SCHEDULE_CATEGORIES.filter(c => byCat.has(c));
    for (const c of byCat.keys()) if (!order.includes(c)) order.push(c);
    return order.map(c => ({ title: c, groups: dateGroupsOf(byCat.get(c)) }));
  }
  if (view === "人") {
    const bySubject = new Map();
    for (const it of list) {
      const k = formatSubject(it);
      if (!bySubject.has(k)) bySubject.set(k, []);
      bySubject.get(k).push(it);
    }
    const first = g => g.reduce((m, x) => (x.startDate < m ? x.startDate : m), "9999");
    return [...bySubject].sort((a, b) => first(a[1]).localeCompare(first(b[1])) || a[0].localeCompare(b[0], "zh-Hant"))
      .map(([title, g]) => ({ title, groups: dateGroupsOf(g) }));
  }
  const soon = list.filter(it => daysBetween(todayYMD, it.startDate) <= DIGEST_SOON_DAYS);
  const later = list.filter(it => daysBetween(todayYMD, it.startDate) > DIGEST_SOON_DAYS);
  const sections = [];
  if (soon.length) sections.push({ title: `${DIGEST_SOON_DAYS} 天內`, accent: true, groups: dateGroupsOf(soon) });
  const byMonth = new Map();
  for (const it of later) {
    const [y, m] = it.startDate.split("-").map(Number);
    const k = `${y}年${m}月`;
    if (!byMonth.has(k)) byMonth.set(k, []);
    byMonth.get(k).push(it);
  }
  for (const [k, g] of byMonth) sections.push({ title: k, groups: dateGroupsOf(g) });
  return sections;
}

const FLEX_TITLES = { date: "資料彙整", 分類: "依分類彙整", 人: "依人彙整", monthly: "月底總覽" };

/**
 * 組成要回覆的卡片。放不進 slots 則（回覆最多 5 則，扣掉前面要先送的）就回 null，呼叫端改送文字版。
 */
function buildDigestFlex(view, items, notes, todayYMD, { slots = 5, title } = {}) {
  const total = items.size;
  const sections = digestSections(view === "monthly" ? "分類" : view, items, todayYMD);
  const opts = { tags: view === "分類" || view === "monthly" ? "planned" : "all", personView: view === "人", showYear: view !== "date" };
  const name = title || FLEX_TITLES[view] || "資料彙整";

  const header = (cont) => fxBox("vertical", [
    fxText(cont ? `${name}（續）` : name, { size: cont ? "md" : "lg", weight: "bold", color: "#FFFFFF" }),
    ...(cont ? [] : [fxText(`共 ${total} 筆・${formatDateHead(todayYMD)}`, { size: "xs", color: FLEX_COLOR.brandSub })])
  ], { backgroundColor: FLEX_COLOR.brand, paddingAll: cont ? "10px" : "14px", paddingStart: "16px" });

  const bubbles = [];
  let body = notes.map(flexNote);
  let cont = false;
  const size = () => Buffer.byteLength(JSON.stringify(body));
  const flush = () => {
    bubbles.push({ type: "bubble", size: FLEX_BUBBLE_SIZE, header: header(cont),
      body: fxBox("vertical", body.length ? body : [fxText("（沒有資料）", { size: "sm", color: FLEX_COLOR.sub })],
        { paddingAll: "12px", paddingTop: "4px" }) });
    body = []; cont = true;
  };

  for (const sec of sections) {
    let titled = false;
    sec.groups.forEach((g, i) => {
      const parts = [];
      if (!titled) parts.push(flexSectionTitle(sec.title, sec.accent), fxSep());
      else if (i > 0 || body.length) parts.push(fxSep());
      parts.push(flexDateGroup(g.date, g.entries, todayYMD, opts));
      const add = Buffer.byteLength(JSON.stringify(parts));
      if (body.length && size() + add > FLEX_BUBBLE_MAX_BYTES) {
        flush();
        // 換新卡片：段落標題再印一次，不然看不出這幾天屬於哪一段
        parts.splice(0, parts.length, flexSectionTitle(sec.title + (titled ? "（續）" : ""), sec.accent), fxSep(),
          flexDateGroup(g.date, g.entries, todayYMD, opts));
      }
      body.push(...parts);
      titled = true;
    });
  }
  if (body.length || !bubbles.length) flush();

  if (bubbles.length > slots) return null;
  if (bubbles.some(b => Buffer.byteLength(JSON.stringify(b)) > 30000)) return null;
  const soon = view === "date" ? sections.find(x => x.accent) : null;
  const soonCount = soon ? soon.groups.reduce((n, g) => n + g.entries.length, 0) : 0;
  const alt = `📋 ${name}　共 ${total} 筆` + (soonCount ? `（${DIGEST_SOON_DAYS} 天內 ${soonCount} 件）` : "") +
    (notes.length ? `　${notes.map(n => n.title).join("／")}` : "");
  return bubbles.map((b, i) => ({ type: "flex", altText: (i ? `${alt}（續 ${i + 1}）` : alt).slice(0, 400), contents: b }));
}

/** 文字版（「!彙整 文字」、或卡片放不下時） */
function buildDigestText(view, items, notes, todayYMD) {
  const total = items.size;
  const body =
    view === "monthly" ? buildMonthlyDigest(items, todayYMD) :
    view === "分類"     ? buildMonthlyDigest(items, todayYMD, "📋 依分類彙整") :
    view === "人"       ? buildPersonDigest(items, todayYMD) :
                          buildWeeklyDigest(items, todayYMD, DIGEST_SOON_DAYS);
  return clampDigest(withNotes(body || "📋 資料彙整　共 0 筆", notes), total);
}

/** 要回覆的訊息：預設卡片，放不下或指定文字版就回文字。沒東西可列回 null */
function buildDigestMessages(view, items, notes, todayYMD, { slots = 5, text = false } = {}) {
  if (!items.size && !notes.length) return null;
  if (DIGEST_FLEX && !text) {
    try {
      const flex = buildDigestFlex(view, items, notes, todayYMD, { slots });
      if (flex) {
        // LINE 不收卡片時（格式被退回）改送這份文字，見 sendDigestReply
        flex.fallbackText = buildDigestText(view, items, notes, todayYMD);
        return flex;
      }
      console.warn("📋 彙整卡片放不下，改送文字版");
    } catch (e) {
      console.error("📋 彙整卡片組不出來，改送文字版:", e.message);
    }
  }
  return [buildTextMessage(buildDigestText(view, items, notes, todayYMD))];
}

async function maybeSendDigest(gid, replyToken, before = []) {
  if (!replyToken) return false;

  const st = getScheduleState(gid);
  const now = new Date();
  const todayYMD = taipeiYMD(now);
  const cfg = {
    weeklyDow: DIGEST_WEEKLY_DOW,
    hour: DIGEST_HOUR,
    maxPendingDays: DIGEST_MAX_PENDING_DAYS
  };

  // 過期太久的直接標記成已發，避免下次又被判定成待發
  const skip = overdueKeysToSkip(st, now, cfg);
  if (Object.keys(skip).length) {
    Object.assign(st, skip);
    await persistSchedule(gid);
  }

  const kind = dueDigestKind(st, now, cfg);
  if (!kind) return false;

  // 先清掉過期項目，彙整內容才是當下正確的
  const [kept, dropped] = pruneExpired(Object.fromEntries(st.items), todayYMD);
  if (dropped) st.items = kept;

  const { visible, overdue } = splitForDigest(st.items, todayYMD);
  const total = visible.size;
  const notes = await digestNotes(gid, visible, overdue);
  const body = buildDigestMessages(kind === "monthly" ? "monthly" : "date", visible, notes, todayYMD,
    { slots: 5 - before.filter(Boolean).length });

  /*
    沒有任何項目時不送空彙整，但「這一期」仍然標記成已發，
    否則接下來每一則訊息都會重跑一次判斷。
  */
  if (!body) {
    if (kind === "monthly") st.lastMonthlyKey = lastPassedMonthly(now, DIGEST_HOUR).key;
    else st.lastWeeklyKey = lastPassedWeekly(now, DIGEST_WEEKLY_DOW, DIGEST_HOUR);
    await persistSchedule(gid);
    return false;
  }

  const ok = await sendDigestReply(replyToken, gid, body, before);
  if (!ok) return false;

  if (kind === "monthly") {
    st.lastMonthlyKey = lastPassedMonthly(now, DIGEST_HOUR).key;
    /*
      月底剛好撞到週五時，週五那份也一起標記成已發 ——
      兩份內容相同，只差排法，連發兩則是洗版。
    */
    const weeklyYMD = lastPassedWeekly(now, DIGEST_WEEKLY_DOW, DIGEST_HOUR);
    if (weeklyYMD === todayYMD) st.lastWeeklyKey = weeklyYMD;
  } else {
    st.lastWeeklyKey = lastPassedWeekly(now, DIGEST_WEEKLY_DOW, DIGEST_HOUR);
  }

  console.log(`📋 已送出${kind === "monthly" ? "月底" : "週五"}彙整：`, gid, `${total} 筆`);
  await persistSchedule(gid);
  return true;
}

/**
 * !彙整 —— 不等週五，當下就列出來。
 *
 * 刻意不更新 lastWeeklyKey / lastMonthlyKey：手動查看不應該把當期的
 * 自動彙整吃掉。禮拜三打了 !彙整，禮拜五那份還是要照常送出。
 *
 * 沒有任何記錄時也要回一句話。使用者是自己打指令來的，
 * 一片安靜會被當成機器人壞了 —— 這跟「別人亂按不要有反應」是兩回事。
 */
async function sendDigestOnDemand({ gid, replyToken, view = "date" }) {
  await waitForInFlight(gid);
  const st = getScheduleState(gid);
  const todayYMD = taipeiYMD();

  const [kept, dropped] = pruneExpired(Object.fromEntries(st.items), todayYMD);
  if (dropped) {
    st.items = kept;
    await persistSchedule(gid);
  }

  const { visible, overdue } = splitForDigest(st.items, todayYMD);
  const total = visible.size;
  if (!total && !overdue.length) {
    await sendDigestReply(replyToken, gid, "目前沒有記錄到任何行程。");
    return null;
  }

  const notes = await digestNotes(gid, visible, overdue);
  const body = buildDigestMessages(view === "文字" ? "date" : view, visible, notes, todayYMD, { text: view === "文字" });

  await sendDigestReply(replyToken, gid, body);
  console.log("📋 手動彙整：", gid, `${total} 筆`, view);
  return null;
}

/* ═══════════════════════ 返鄉／出境通知書 ═══════════════════════
 *
 * !通知書 黎青松 LE THANH TUNG
 *
 * 中文名和英文名由人打（護照英文名不可能從群組訊息裡抽出來），
 * 其餘欄位都從已記錄的行程撈。只回一個有效期連結，不發檔案也不發圖片：
 *   ・LINE 本來就不能傳檔案
 *   ・轉圖片要在伺服器裝 LibreOffice 和中文、泰文字型
 *
 * 泰國範本原本用 THAI6/THAI7 這種舊式字型：存的是英文鍵盤字母，靠字型畫成泰文，
 * 沒裝字型的手機和電腦就整段顯示 royd'ko-v'[ibKym。已經全部轉成 Unicode 泰文
 * （Leelawadee UI）。以後換範本，記得先確認泰文段落不是這種字型。
 * 連結是 reply 送出的，不佔推播額度。
 */

/**
 * 目的地城市 → [國籍（挑範本用）, 英文地名, 當地文字地名]
 *
 * 當地語言段落印的是第三欄，沒有才用英文。
 * 目前只有泰國有第三欄：原本的泰國範本這一格就是泰文地名（用 Angsana New 印的），
 * 夾在一整段泰文裡印「BANGKOK」，工人反而要多想一下。
 * 越南、菲律賓、印尼的段落本來就是拉丁字母，英文地名直接可讀。
 */
const DESTINATION_MAP = {
  // 泰國
  曼谷: ["th", "BANGKOK", "กรุงเทพฯ"], 清邁: ["th", "CHIANG MAI", "เชียงใหม่"], 清萊: ["th", "CHIANG RAI", "เชียงราย"],
  烏隆: ["th", "UDON THANI", "อุดรธานี"], 烏隆他尼: ["th", "UDON THANI", "อุดรธานี"],
  孔敬: ["th", "KHON KAEN", "ขอนแก่น"], 烏汶: ["th", "UBON RATCHATHANI", "อุบลราชธานี"],
  普吉: ["th", "PHUKET", "ภูเก็ต"], 合艾: ["th", "HAT YAI", "หาดใหญ่"],
  // 越南
  河內: ["vi", "HANOI"], 胡志明: ["vi", "HO CHI MINH"], 胡志明市: ["vi", "HO CHI MINH"],
  西貢: ["vi", "HO CHI MINH"], 峴港: ["vi", "DA NANG"], 岘港: ["vi", "DA NANG"],
  海防: ["vi", "HAI PHONG"], 榮市: ["vi", "VINH"], 芽莊: ["vi", "NHA TRANG"],
  清化: ["vi", "THANH HOA"],
  // 菲律賓
  馬尼拉: ["ph", "MANILA"], 宿霧: ["ph", "CEBU"], 克拉克: ["ph", "CLARK"],
  達沃: ["ph", "DAVAO"], 卡加延: ["ph", "CAGAYAN DE ORO"],
  // 印尼
  雅加達: ["id", "JAKARTA"], 泗水: ["id", "SURABAYA"], 棉蘭: ["id", "MEDAN"],
  三寶壟: ["id", "SEMARANG"], 日惹: ["id", "YOGYAKARTA"], 峇里: ["id", "DENPASAR"],
  登巴薩: ["id", "DENPASAR"], 萬隆: ["id", "BANDUNG"]
};
const NATION_LABEL = { th: "泰國", vi: "越南", ph: "菲律賓", id: "印尼" };

/** 把使用者或 LLM 給的城市字串對到國籍，容忍「回曼谷」「曼谷市」這種寫法 */
function lookupDestination(text) {
  const raw = String(text || "").normalize("NFKC").replace(/\s+/g, "");
  if (!raw) return null;
  if (DESTINATION_MAP[raw]) {
    const [nat, en, local = ""] = DESTINATION_MAP[raw];
    return { city: raw, nat, en, local };
  }
  // 長的優先，避免「胡志明市」先被「胡志明」以外的短詞搶走
  const keys = Object.keys(DESTINATION_MAP).sort((a, b) => b.length - a.length);
  for (const k of keys) {
    if (raw.includes(k)) {
      const [nat, en, local = ""] = DESTINATION_MAP[k];
      return { city: k, nat, en, local };
    }
  }
  return null;
}

/** 範本快取：檔案不會變，讀一次就好 */
const noticeTemplateCache = new Map();
function loadNoticeTemplate(nat, kind) {
  const key = `${nat}-${kind}`;
  if (noticeTemplateCache.has(key)) return noticeTemplateCache.get(key);
  const file = path.join(__dirname, "templates", "notice", `${key}.docx`);
  if (!fs.existsSync(file)) return null;
  const buf = fs.readFileSync(file);
  noticeTemplateCache.set(key, buf);
  return buf;
}

/* ═══════════════════════ 機票圖辨識 ═══════════════════════
 *
 * 小姐的習慣是「貼一張機票截圖，下一則打『聚隆阮文劉離境班機』」。
 * 機票上本來就有護照英文名和起降機場，所以讀得到圖的話，
 * 她們連城市和英文名都不用打 —— 那兩樣正是最容易漏的。
 *
 * 圖和說明是兩則不同的訊息，所以先把圖存成「待配對」，
 * 等說明文字進來再合併；順序顛倒（先打字後貼圖）也要能配對。
 */

/**
 * 比對地名前先把聲調拿掉、統一小寫。
 *
 * 越南文的機票寫 Hà Nội、Cao Hùng。原本是把「不是英文字母的字」直接刪掉，
 * Hà Nội 就變成「h ni」，什麼都對不到 —— 機票明明讀到了，
 * 通知書卻說找不到目的地。先分解再拿掉附加符號就會變回 ha noi；
 * đ 是獨立字母不是附加符號，要另外換。
 * 標點換成空白而不是刪掉，「Ha Noi (HAN)」才不會黏成 hanoihan。
 */
function foldPlace(name) {
  return String(name || "")
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/[đĐ]/g, "d")
    .toLowerCase()
    .replace(/[^a-z一-鿿฀-๿]+/g, " ")   // 保留英文、中文、泰文
    .trim();
}

/*
 * 三碼以內的機場代號要整個字對上才算。
 * 用「包含」的話 han（河內）會吃到 Thanh Hoa、sub（泗水）會吃到 Subang，
 * 城市就被換成另一個地方。
 */
function placeMatches(folded, key) {
  if (/^[a-z]{1,3}$/.test(key)) return new RegExp(`(^| )${key}( |$)`).test(folded);
  return folded.includes(key);
}

/** 台灣的機場名稱，用來判斷這段航程是離境還是入境 */
const TW_AIRPORTS = [
  "taipei", "taoyuan", "tpe", "tsa", "songshan", "松山", "桃園", "台北", "臺北",
  "kaohsiung", "khh", "高雄", "taichung", "rmq", "台中", "臺中",
  "tainan", "tnn", "台南", "臺南", "hualien", "花蓮", "taiwan", "台灣", "臺灣",
  // 越南文（Trip.com 等越文介面的行程單）：高雄、台北、桃園、台中、台南、台灣、松山、花蓮
  "cao hung", "dai bac", "dao vien", "dai trung", "dai nam", "dai loan", "tung son", "hoa lien",
  // 泰文：台北、桃園、高雄、台中、台灣
  "ไทเป", "เถาหยวน", "เกาสง", "ไถจง", "ไทจง", "ไต้หวัน"
];
function isTaiwanAirport(name) {
  const s = foldPlace(name);
  return Boolean(s) && TW_AIRPORTS.some(a => placeMatches(s, a));
}

/*
 * 台灣這端是哪個機場 —— 通知書上「由○○起飛」要印的。
 *
 * 原本範本寫死「由桃園起飛」，從高雄、台中出發的人通知書就是錯的。
 * 現在從機票的起降地或訊息裡的「高雄-河內」讀，讀不到就留白讓人手寫，
 * 不會因為桃園最常見就自己填上去。
 *
 * 「台北」直接當桃園：飛東南亞的國際線都在桃園，松山只有日韓中幾條線，
 * 機票上寫 Taipei 的（例如越捷的行程單）其實就是桃園 T1／T2。
 * 松山要排在台北前面比對，「Taipei Songshan」才不會被當成桃園。
 */
const TW_AIRPORT_ALIASES = [
  ["松山", ["songshan", "tsa", "松山", "tung son", "ซงซาน"]],
  ["桃園", ["taoyuan", "tao yuan", "dao yuan", "tpe", "桃園", "dao vien", "เถาหยวน", "taipei", "台北", "臺北", "dai bac", "ไทเป"]],
  ["台中", ["taichung", "rmq", "台中", "臺中", "dai trung", "ไถจง", "ไทจง"]],
  ["高雄", ["kaohsiung", "khh", "高雄", "cao hung", "เกาสง"]],
  ["台南", ["tainan", "tnn", "台南", "臺南", "dai nam", "ไถหนาน"]],
  ["花蓮", ["hualien", "hun", "花蓮", "hoa lien", "ฮัวเหลียน"]]
];
function canonicalTwAirport(name) {
  const s = foldPlace(name);
  if (!s) return "";
  for (const [key, aliases] of TW_AIRPORT_ALIASES) {
    if (aliases.some(a => placeMatches(s, a))) return key;
  }
  return "";
}

/** 通知書外文段落要印的機場名：泰文、越南文各用當地寫法，菲律賓、印尼用英文 */
const TW_AIRPORT_NAMES = {
  桃園: { th: "เถาหยวน", vi: "Đào Viên", en: "Taoyuan" },
  松山: { th: "ซงซาน", vi: "Tùng Sơn", en: "Songshan" },
  台中: { th: "ไถจง", vi: "Đài Trung", en: "Taichung" },
  高雄: { th: "เกาสง", vi: "Cao Hùng", en: "Kaohsiung" },
  台南: { th: "ไถหนาน", vi: "Đài Nam", en: "Tainan" },
  花蓮: { th: "ฮัวเหลียน", vi: "Hoa Liên", en: "Hualien" }
};
function twAirportLocalName(key, nat) {
  const n = TW_AIRPORT_NAMES[key];
  if (!n) return "";
  if (nat === "th") return n.th;
  if (nat === "vi") return n.vi;
  return n.en;           // 菲律賓、印尼都用英文（新版印尼文已改成一般大小寫，不必再全大寫）
}

/** 機場／城市寫法 → 通知書要的中文城市（對不到就原樣留著讓後面判斷） */
const AIRPORT_CITY = {
  "ha noi": "河內", hanoi: "河內", han: "河內", noi: "河內", "noi bai": "河內",
  "ho chi minh": "胡志明", saigon: "胡志明", sgn: "胡志明", "tan son nhat": "胡志明",
  "da nang": "峴港", danang: "峴港", dad: "峴港",
  "hai phong": "海防", haiphong: "海防", hph: "海防", "cat bi": "海防", vinh: "榮市",
  "thanh hoa": "清化", thd: "清化",
  bangkok: "曼谷", bkk: "曼谷", dmk: "曼谷", "don mueang": "曼谷", suvarnabhumi: "曼谷",
  "chiang mai": "清邁", cnx: "清邁", "udon thani": "烏隆", uth: "烏隆",
  "khon kaen": "孔敬", kkc: "孔敬", "ubon": "烏汶",
  // 泰文：曼谷、清邁、烏隆、孔敬、烏汶
  "กรุงเทพ": "曼谷", "เชียงใหม่": "清邁", "อุดร": "烏隆", "ขอนแก่น": "孔敬", "อุบล": "烏汶",
  manila: "馬尼拉", mnl: "馬尼拉", cebu: "宿霧", ceb: "宿霧",
  clark: "克拉克", crk: "克拉克", davao: "達沃",
  jakarta: "雅加達", cgk: "雅加達", surabaya: "泗水", sub: "泗水",
  medan: "棉蘭", kno: "棉蘭", semarang: "三寶壟", srg: "三寶壟",
  yogyakarta: "日惹", jog: "日惹", denpasar: "峇里", dps: "峇里"
};
// 長的先比：「noi bai」「ho chi minh」不要被短的先搶走
const AIRPORT_CITY_KEYS = Object.keys(AIRPORT_CITY).sort((a, b) => b.length - a.length);

function airportToCity(name) {
  const s = foldPlace(name);
  if (!s) return "";
  if (AIRPORT_CITY[s]) return AIRPORT_CITY[s];
  for (const k of AIRPORT_CITY_KEYS) if (placeMatches(s, k)) return AIRPORT_CITY[k];
  return lookupDestination(name)?.city || "";
}

/** 下載 LINE 圖片。跟音檔一樣邊下邊數，超過上限立刻斷線，不落地。 */
async function downloadLineImage(messageId) {
  const res = await axios.get(
    `https://api-data.line.me/v2/bot/message/${encodeURIComponent(messageId)}/content`,
    {
      headers: { Authorization: `Bearer ${process.env.LINE_CHANNEL_ACCESS_TOKEN}` },
      responseType: "stream",
      timeout: TICKET_DOWNLOAD_TIMEOUT_MS,
      maxContentLength: TICKET_MAX_BYTES,
      maxBodyLength: TICKET_MAX_BYTES
    }
  );
  return await new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    res.data.on("data", c => {
      total += c.length;
      if (total > TICKET_MAX_BYTES) { res.data.destroy(); reject(new Error(`檔案超過上限 ${TICKET_MAX_BYTES} bytes`)); return; }
      chunks.push(c);
    });
    res.data.on("end", () => resolve(Buffer.concat(chunks)));
    res.data.on("error", reject);
  });
}

const TICKET_PROMPT = `你在看一張機票相關的截圖：可能是行程單（電子機票、訂位確認、登機證），也可能是旅行社列出幾個航班讓人選的報價表。

只輸出 JSON，不要任何說明文字、不要程式碼框：
{"isTicket":true,"kind":"ticket","passengers":[{"en":"","zh":""}],"ticketNo":"","baggage":"","hold":false,"holdDeadline":"","flights":[{"date":"YYYY-MM-DD","flightNo":"","depTime":"HH:MM","arrTime":"HH:MM","from":"","to":""}]}

跟機票、航班都無關（例如一般照片、對話截圖、公告）就輸出 {"isTicket":false,"kind":"","passengers":[],"ticketNo":"","baggage":"","hold":false,"holdDeadline":"","flights":[]}。

kind       "ticket"  ＝ 已經訂好的行程。去程＋回程、或轉機的好幾段，都是同一趟行程的不同段。
                       還沒付款（HOLD）的訂位也算 ticket。
           "options" ＝ 列出幾個航班讓人挑一個：同一天、同方向有好幾班；
                       不同航空公司各報一個價（「中華 16100／泰航 12500」）；
                       寫著方案一／方案二、Option A／B、「請確認」「請選擇」。
           判斷不了就看方向：從台灣飛出去的有兩班以上，一定是 options（人不會同一趟出境兩次）。

ticketNo   電子機票號碼（Ticket No.／E-ticket No.／票號／Số vé），13 位數字，常寫成 297-2412345678 或 2972412345678。
           有好幾位旅客就填第一位的。這是「已經開票」的證據，只能照圖上抄。
           訂位代號（PNR、Booking code、Mã đặt chỗ，6 碼英數字，例如 K7XQ2M）不是票號；
           圖上沒有 13 碼的票號就留空字串。
baggage    托運行李限重的公斤數，只要數字，例如 20。
           圖上常寫成 Baggage 20kg、Hành lý 20kg、托運 20KG。
           那是托運的，不要抓手提（7kg）。看不到就留空字串。
hold       這張票還沒付款、隨時會被取消 → true；已經出票確認 → false。
           看訂位狀態那一欄：HOLD、未付款、Unpaid、Pending、
           「will be cancelled if no payment is made before…」都算 true。
           寫 Confirmed、已出票、Ticketed、Đã xác nhận 而且沒有付款期限的才是 false。
holdDeadline  hold 是 true 時，圖上寫的付款期限（過了沒付款就取消的那個時間），
           換成 "YYYY-MM-DD HH:MM"；圖上只有日期沒有時間就只寫 "YYYY-MM-DD"。
           例如「cancelled if no payment is made before 16:22 02/12/2026」→ "2026-12-02 16:22"。
           越南、歐洲的訂位系統數字日期是「日/月/年」，02/12/2026 是 12 月 2 日，不是 2 月 12 日。
           付款期限一定在第一段班機之前，通常離訂位日期（Booking Date）只有一兩天，
           拿這兩點判斷日和月哪個是哪個。hold 是 false 或圖上沒寫，就留空字串。

passengers 每位旅客一筆，有幾位就輸出幾筆，不要把好幾個名字擠在同一筆。
  en       護照英文姓名，照圖上原樣，例如 NGUYEN, VAN LUU、BUI, THI HONG、YOESO/SUTHIDA。
  zh       圖上如果在英文名旁邊寫了中文名（例如「YOESO/SUTHIDA (蘇替菈)」），填那個中文名；沒寫就留空字串。
flights    每一段航程一筆，照圖上由上到下的順序。kind 是 options 時，每個選項各一筆。
  date     出發日期，換成 YYYY-MM-DD。圖上寫 Dec 31, 2026 就是 2026-12-31。
           越南文「CN, 10 thg 1, 2027」是 2027-01-10（thg 1＝1 月，CN＝星期日）。
           手機 App 截圖常常只拍到一半：某一段的日期被切掉、往上滑掉了，那一段照樣輸出，
           date 留空字串，其他看得到的照抄。不要猜日期，也不要拿別段的日期來填。
  flightNo 班機代碼，例如 VJ1935、BR397、CI703。
  depTime  起飛時間，24 小時制 HH:MM。
  arrTime  抵達時間，24 小時制 HH:MM。
  from     出發地的英文城市名，例如 Kaohsiung、Taipei、Taichung、Hanoi、Ho Chi Minh、Bangkok、Manila、Jakarta。
           圖上是越南文（Cao Hùng、Hà Nội、Đài Bắc）、泰文或中文時，也一律換成英文城市名。
  to       目的地，同樣寫英文城市名。

注意：
・只抓航班，不要抓票價、稅金、訂位代號、會員資訊。
・同一張票有去程和回程就輸出兩筆，不要漏掉第二筆。
・看不清楚或圖上沒有的欄位留空字串，絕對不要自己猜或補。`;

/**
 * 把圖送去辨識。這是整個功能唯一的 LLM 呼叫。
 *
 * 回傳刻意分三種，不要全部混成 null：
 *   { ok:true,  ticket:{...} }  讀到機票
 *   { ok:true,  ticket:null  }  讀得動，但這張不是機票
 *   { ok:false, error:"..."  }  根本沒讀成（模型不支援看圖、金鑰錯、逾時…）
 * 之前三種都回 null，群組裡什麼都不會發生，
 * 結果是「還沒部署」「模型不會看圖」「這張不是機票」三件事從外面看一模一樣。
 */
async function extractTicketFromImage(buffer, mime = "image/jpeg") {
  return askTicketModel([
    // 給今天日期，模型才判斷得出 02/12 是哪一天（付款期限一定在今天前後）
    { type: "text", text: `今天是 ${taipeiYMD()}（台北時間）。` },
    { type: "image_url", image_url: { url: `data:${mime};base64,${buffer.toString("base64")}` } }
  ]);
}

/*
  機票 PDF（旅行社、航空公司寄的電子機票）。

  先把整個 PDF 直接給模型看（跟看圖一樣，表格版面也看得到）；
  模型不收 PDF 的話，再把 PDF 裡的文字抽出來給它讀。
  頁數太多的（合約、名冊…）不是機票，不送 —— 一份二十頁的檔案送去辨識只是在燒錢。
*/
const TICKET_PDF_MAX_PAGES = Number(process.env.TICKET_PDF_MAX_PAGES ?? 4);

/** 抽 PDF 的文字和頁數。pdfjs 載不到或檔案壞掉就回 null（呼叫端照樣可以直接把 PDF 給模型） */
async function readPdfText(buffer, maxPages = TICKET_PDF_MAX_PAGES) {
  try {
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    // 中文字型要靠 cmaps 才轉得回文字，不然抽出來是亂碼
    const base = path.dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json")) + "/";
    const doc = await pdfjs.getDocument({
      data: new Uint8Array(buffer), cMapUrl: base + "cmaps/", cMapPacked: true,
      standardFontDataUrl: base + "standard_fonts/", isEvalSupported: false, disableFontFace: true, verbosity: 0
    }).promise;
    const lines = [];
    for (let i = 1; i <= Math.min(doc.numPages, maxPages); i++) {
      const tc = await (await doc.getPage(i)).getTextContent();
      let line = [], lastY = null;
      for (const it of tc.items) {
        const y = Math.round(it.transform?.[5] ?? 0);
        if (lastY !== null && Math.abs(y - lastY) > 2) { lines.push(line.join(" ")); line = []; }
        if (it.str) line.push(it.str);
        lastY = y;
      }
      lines.push(line.join(" "));
    }
    const pages = doc.numPages;
    await doc.destroy();
    return { pages, text: lines.map(l => l.trim()).filter(Boolean).join("\n").slice(0, 8000) };
  } catch (e) {
    console.warn("📄 PDF 文字抽不出來:", e.message);
    return null;
  }
}

async function extractTicketFromPdf(buffer, fileName = "", parsed = null) {
  // 檔名常寫公司和名字，給模型參考；但「大成(婷瑜-福吉)」裡的婷瑜是承辦的人，不是旅客
  const hint = `今天是 ${taipeiYMD()}（台北時間）。這是群組裡傳的 PDF 檔，檔名「${fileName}」。` +
    `檔名常寫公司和名字（例如「大成(婷瑜-福吉)」：婷瑜是承辦的人，福吉才是工人），旅客姓名一律以檔案內容為準。`;
  const direct = await askTicketModel([
    { type: "text", text: hint },
    { type: "file", file: { filename: fileName || "ticket.pdf", file_data: `data:application/pdf;base64,${buffer.toString("base64")}` } }
  ]);
  if (direct.ok) return direct;

  const p = parsed || await readPdfText(buffer);
  if (!p?.text || p.text.length < 30) return direct;
  console.log("📄 模型不收 PDF，改送抽出來的文字");
  return askTicketModel([{ type: "text", text: `${hint}\n以下是 PDF 抽出來的文字（表格可能會亂掉）：\n${p.text}` }]);
}

/** 機票辨識唯一的 LLM 呼叫：圖、PDF、PDF 的文字都走這裡 */
async function askTicketModel(content) {
  try {
    const res = await axios.post(
      "https://api.openai.com/v1/chat/completions",
      {
        model: TICKET_MODEL,
        messages: [
          { role: "system", content: TICKET_PROMPT },
          { role: "user", content }
        ]
      },
      { headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` }, timeout: TICKET_TIMEOUT_MS }
    );
    recordTokenUsage(res.data?.usage, TICKET_MODEL, "ticket");
    const raw = res.data?.choices?.[0]?.message?.content;
    console.log(`🎫 辨識回傳（${TICKET_MODEL}）：`, String(raw || "").slice(0, 300));
    return { ok: true, ticket: normalizeTicket(parseLlmJson(raw)) };
  } catch (e) {
    const msg = e.response?.data?.error?.message || e.message;
    console.error(`🎫 機票辨識失敗（${TICKET_MODEL}）:`, msg);
    return { ok: false, error: msg };
  }
}

/** 把模型回的東西整理成固定形狀，順便擋掉亂填的欄位 */
function normalizeTicket(raw) {
  if (!raw || raw.isTicket === false) return null;
  const hhmm = v => {
    const m = /^(\d{1,2})\s*[:：]?\s*(\d{2})$/.exec(String(v || "").trim());
    if (!m) return "";
    const h = Number(m[1]);
    return h <= 23 && Number(m[2]) <= 59 ? `${String(h).padStart(2, "0")}:${m[2]}` : "";
  };
  let flights = (Array.isArray(raw.flights) ? raw.flights : [])
    .map(f => ({
      date: YMD_RE.test(String(f?.date || "").trim()) ? String(f.date).trim() : "",
      flightNo: String(f?.flightNo || "").trim().toUpperCase().slice(0, 24),
      depTime: hhmm(f?.depTime),
      arrTime: hhmm(f?.arrTime),
      from: String(f?.from || "").trim().slice(0, 40),
      to: String(f?.to || "").trim().slice(0, 40)
    }))
    .filter(f => f.flightNo);
  /*
    日期沒拍到的那幾段（App 截圖往上滑掉了）先另外放：配對到人之後，
    用那個人記錄裡的出境／入境日期補（見 resolveUndatedLegs）。全部都沒日期就不算讀到。
  */
  const undated = flights.filter(f => !f.date);
  flights = flights.filter(f => f.date).sort((a, b) => a.date.localeCompare(b.date));
  if (!flights.length) return null;
  const hold = raw.hold === true;

  // 舊格式（一個 passenger 字串）也收，模型偶爾不照新格式回
  const passengers = (Array.isArray(raw.passengers) ? raw.passengers
                      : raw.passenger ? [{ en: raw.passenger, zh: "" }] : [])
    .map(p => ({
      en: String(p?.en || "").trim().slice(0, 60),
      zh: String(p?.zh || "").normalize("NFKC").replace(/\s+/g, "").slice(0, 12)
    }))
    .filter(p => p.en)
    .slice(0, 9);

  /*
    有 13 碼票號、又不是還沒付款的，才算已經開票。
    只看模型說的 Ticketed 不夠 —— 訂位確認單也常印「Confirmed」，但那只是訂位。
  */
  const ticketNo = String(raw.ticketNo || "").replace(/[^\d]/g, "");
  const ticketed = !hold && ticketNo.length === 13;

  return {
    // 只有一位乘客時才填。好幾位黏成一串存成某人的護照名，通知書就印錯了
    passenger: passengers.length === 1 ? passengers[0].en : "",
    ticketed,
    passengers,
    kind: raw.kind === "options" || looksLikeFlightOptions(flights) ? "options" : "ticket",
    baggage: String(raw.baggage || "").replace(/[^\d]/g, "").slice(0, 3),
    hold,
    // 只有沒付款的票才有付款期限；Firestore 不收 undefined，沒有就存 null
    holdDeadline: hold ? normalizeHoldDeadline(raw.holdDeadline, flights[0].date, taipeiYMD()) : null,
    flights,
    undated
  };
}

const legIsOutbound = f => isTaiwanAirport(f.from) && !isTaiwanAirport(f.to);
const legIsInbound = f => !isTaiwanAirport(f.from) && isTaiwanAirport(f.to);

/**
 * 日期沒拍到的航段，用這個人記錄裡的日期補上。
 *
 * 「聚泰丁氏平 12/10-1/10 返鄉」記了出境 12/10、入境 1/10；App 截圖只拍到回程的日期，
 * 去程 VJ1935 的日期被切掉 —— 去程就是那筆出境，日期用 12/10。
 * 只在答案唯一時補：方向對（去程配出境、回程配入境）、去程不晚於回程、
 * 那天沒有別段班機。對不出來的照樣留著，不亂填。mine：這個人的記錄
 */
function resolveUndatedLegs(ticket, mine = [], todayYMD = taipeiYMD()) {
  if (!ticket?.undated?.length) return ticket;
  const flights = [...ticket.flights];
  const left = [];
  for (const leg of ticket.undated) {
    const out = legIsOutbound(leg), back = legIsInbound(leg);
    if (!out && !back) { left.push(leg); continue; }
    const cats = out ? ["出境", "班機"] : ["入境", "班機"];
    const dates = [...new Set(mine.filter(v => cats.includes(v.category)).map(v => v.startDate))].filter(d =>
      YMD_RE.test(d || "") && d >= todayYMD &&
      !flights.some(f => f.date === d) &&
      (out ? flights.filter(legIsInbound).every(f => f.date >= d) : flights.filter(legIsOutbound).every(f => f.date <= d)));
    if (dates.length === 1) flights.push({ ...leg, date: dates[0], dateFromRecord: true });
    else left.push(leg);
  }
  return { ...ticket, flights: flights.sort((a, b) => a.date.localeCompare(b.date)), undated: left };
}

/**
 * 訊息裡出現的台灣機場、國外城市。公司名先拿掉 —— 「台中精機」「高雄xx」不是機場。
 * 回傳 { tw:["台中"], dest:["河內"] }（各自去重）
 */
function placesInText(text, companies = []) {
  let t = String(text || "").normalize("NFKC");
  for (const c of companies.filter(Boolean).sort((a, b) => b.length - a.length)) t = t.split(c).join(" ");
  const lower = t.toLowerCase();
  const tw = new Set();
  for (const [key, aliases] of TW_AIRPORT_ALIASES) {
    for (const a of aliases) {
      const hit = /^[a-z ]+$/.test(a)
        ? (a.length <= 3 ? new RegExp(`(^|[^a-z])${a}([^a-z]|$)`).test(lower) : lower.includes(a))
        : t.includes(a);
      if (hit) { tw.add(key); break; }
    }
  }
  const dest = new Map();
  let rest = t;
  for (const k of Object.keys(DESTINATION_MAP).sort((a, b) => b.length - a.length)) {
    if (!rest.includes(k)) continue;
    const en = DESTINATION_MAP[k][1];
    if (!dest.has(en)) dest.set(en, k);
    rest = rest.split(k).join(" ");
  }
  return { tw: [...tw], dest: [...dest.values()] };
}

/**
 * 模型漏掉機場、城市時用訊息原文補。
 * 「聚泰丁氏平 12/10 VJ1935 13:35-15:25 台中→河內」—— 訊息裡只有一個台灣機場、一個國外城市，
 * 就補給：這則訊息剛記下的航班，以及訊息裡點名、班機號也寫到的既有航班（模型什麼都沒抽出來時也補得到）。
 * 只補空的欄位；出現兩個以上（好幾個人不同目的地）就不猜。回傳補了幾筆
 */
function fillPlacesFromText(items, text, messageId) {
  const companies = [...new Set([...items.values()].map(v => v.company))];
  const { tw, dest } = placesInText(text, companies);
  if (tw.length !== 1 && dest.length !== 1) return 0;
  const flat = String(text || "").normalize("NFKC").toUpperCase().replace(/\s+/g, "");
  let n = 0;
  for (const [k, v] of [...items]) {
    if (!FLIGHT_CATEGORIES.has(v.category)) continue;
    const fromThis = messageId && v.messageId === messageId;
    const named = v.person && flat.includes(v.person.toUpperCase()) && v.flightNo && flat.includes(v.flightNo.replace(/\s+/g, ""));
    if (!fromThis && !named) continue;
    const patch = {};
    if (!v.twAirport && tw.length === 1) patch.twAirport = tw[0];
    if (!v.destination && dest.length === 1) patch.destination = dest[0];
    if (Object.keys(patch).length) {
      items.set(k, { ...v, ...patch });
      console.log(`🛫 從訊息補上機場／城市：${formatSubject(v)} ${v.category} ${v.startDate}`, patch);
      n++;
    }
  }
  return n;
}

/** 這個群組裡某個人的記錄 */
function recordsOf(gid, person) {
  return [...getScheduleState(gid).items.values()].filter(v => v.person === person);
}

/**
 * 這張圖是不是「幾個航班讓人挑」，而不是已經訂好的行程。
 *
 * 不全靠模型判斷，再用方向檢查一次：一趟行程從台灣飛出去只會有一班
 * （轉機的第二段是從轉機地起飛，不算），飛回台灣也只會有一班。
 * 有兩班以上都從台灣起飛 —— 例如 12/4 的 CI833 和 TG633 都是台北飛曼谷 ——
 * 那就是選項。原本會被當成「出境＋入境」兩段，後面那班還把前面那班蓋掉。
 */
function looksLikeFlightOptions(flights) {
  const out = flights.filter(f => isTaiwanAirport(f.from) && !isTaiwanAirport(f.to)).length;
  const back = flights.filter(f => !isTaiwanAirport(f.from) && isTaiwanAirport(f.to)).length;
  return out > 1 || back > 1;
}

/**
 * 沒寫名字的派車（「12/4 大成 三位工人 0100-0130接」）記成只有公司的一筆。
 * 同一家公司、同一天、同方向的工人，通知書上的派車時間就用這筆。
 */
function groupPickup(items, rec) {
  if (!rec?.company) return "";
  for (const x of items.values()) {
    if (!x.person && x.pickup && x.company === rec.company &&
        x.category === rec.category && x.startDate === rec.startDate) return x.pickup;
  }
  return "";
}

/**
 * 這張票上哪一位是這個人的護照名。
 *
 * 一位乘客就是他。好幾位時靠票上印的中文名對（旅行社常寫成「YOESO/SUTHIDA (蘇替菈)」），
 * 對不到就回空字串 —— 寧可讓人自己打英文名，也不要猜錯印在通知書上。
 */
function passportFor(ticket, person) {
  const ps = ticket?.passengers?.length ? ticket.passengers
           : ticket?.passenger ? [{ en: ticket.passenger, zh: "" }] : [];
  if (ps.length === 1) return ps[0].en;
  const key = String(person || "").normalize("NFKC").replace(/\s+/g, "");
  return (key && ps.find(p => p.zh && p.zh === key)?.en) || "";
}

/**
 * 票上每位乘客都印了中文名、而且沒有一個像這個人 → 一定不是他的票。
 * 沒印中文名的票判斷不了，就不擋（交給日期、護照名那幾關）。
 *
 * 「像」而不是「一樣」：音譯名常換同音字，同一個人群組裡寫「蘇替拉」，
 * 旅行社的票上寫「蘇替菈」。逐字比對會把他擋在自己的票外面。
 * 這裡只用來排除「明顯不是」的人（黎文盛 對 蘇替菈／替達拉，一個字都不一樣），
 * 差一個字的不擋，交給後面的日期和護照名檢查；護照名本身還是要完全一樣才給。
 */
function zhNameSimilar(a, b) {
  return Boolean(a) && Boolean(b) && (a === b || zhNameClose(a, b));
}

/**
 * 兩個不一樣的中文名只差一個字：打錯、同音字（蘇替拉／蘇替菈）、多打或少打一個字。
 * 三個字以上才比 —— 兩個字的名字差一個字就是一半，「福吉／福利」不能算像。
 */
function zhNameClose(a, b) {
  const x = [...String(a || "")], y = [...String(b || "")];
  if (!x.length || !y.length || a === b) return false;
  if (Math.min(x.length, y.length) < 3 || Math.abs(x.length - y.length) > 1) return false;
  if (x.length === y.length) {
    let diff = 0;
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i] && ++diff > 1) return false;
    return true;
  }
  const [s, l] = x.length < y.length ? [x, y] : [y, x];
  let i = 0, j = 0, skipped = false;
  while (i < s.length && j < l.length) {
    if (s[i] === l[j]) { i++; j++; continue; }
    if (skipped) return false;
    skipped = true; j++;
  }
  return true;
}
function ticketExcludes(ticket, person) {
  const ps = ticket?.passengers || [];
  const key = String(person || "").normalize("NFKC").replace(/\s+/g, "");
  if (ps.length > 0 && ps.every(p => p.zh) && !ps.some(p => zhNameSimilar(p.zh, key))) return true;
  // 越南人的中文名第一個字是姓，護照上一定有對應的拼音：武庭尊是 VU／VO，不會是 NGUYEN, VAN QUY
  return ps.length > 0 && ps.every(p => vnSurnameMismatch(key, p.en));
}

/*
  越南姓氏：中文字 → 護照拼音。只用來「擋掉明顯不對的」，不拿來配對。
  泰國、印尼、菲律賓的中文名是音譯，第一個字不是姓（農塔那的「農」不是越南的農姓），
  所以只在護照上看得到越南姓氏時才比。
*/
const VN_SURNAMES = {
  阮: ["NGUYEN"], 陳: ["TRAN"], 黎: ["LE"], 范: ["PHAM"], 黃: ["HOANG", "HUYNH"], 潘: ["PHAN"],
  武: ["VU", "VO"], 禹: ["VU", "VO"], 鄧: ["DANG"], 裴: ["BUI"], 杜: ["DO"], 胡: ["HO"], 吳: ["NGO"],
  楊: ["DUONG"], 李: ["LY"], 丁: ["DINH"], 段: ["DOAN"], 何: ["HA"], 林: ["LAM"], 梅: ["MAI"],
  劉: ["LUU"], 譚: ["DAM"], 鄭: ["TRINH"], 張: ["TRUONG"], 郭: ["QUACH"], 謝: ["TA"], 高: ["CAO"],
  甘: ["CAM"], 農: ["NONG"], 王: ["VUONG"], 朱: ["CHU"], 周: ["CHU"], 宋: ["TONG"], 陶: ["DAO"],
  蘇: ["TO"], 盧: ["LU"], 呂: ["LU", "LUU"], 曹: ["TAO"], 魏: ["NGUY"], 孫: ["TON"], 韋: ["VI"],
  陸: ["LUC"], 蔡: ["THAI"], 葉: ["DIEP"], 符: ["PHU"], 金: ["KIM"], 文: ["VAN"], 馮: ["PHUNG"]
};
const VN_SURNAME_SET = new Set(Object.values(VN_SURNAMES).flat());

function vnSurnameMismatch(zhName, en) {
  const want = VN_SURNAMES[String(zhName || "").charAt(0)];
  const tokens = flatPassport(en).split(" ").filter(Boolean);
  // 護照上要先看得到越南姓氏才比（VAN、THI 是中間名，不算）
  const vnTokens = tokens.filter(t => VN_SURNAME_SET.has(t) && t !== "VAN");
  if (!want || !vnTokens.length) return false;
  return !tokens.some(t => want.includes(t));
}

/** 給人看的乘客清單：「YOESO/SUTHIDA、DUANGCHANG/THIDARAT」 */
function passengersText(ticket) {
  const ps = ticket?.passengers?.length ? ticket.passengers.map(p => p.en)
           : ticket?.passenger ? [ticket.passenger] : [];
  return ps.join("、");
}

/**
 * 付款期限 →  { date:"YYYY-MM-DD", time:"HH:MM" 或 "" }，不合理就回 null。
 *
 * 越南、歐洲的訂位系統把日期寫成 02/12/2026（日/月/年），
 * 提示詞講了，模型還是偶爾會讀成 2 月 12 日。
 * 合理的付款期限一定落在「一個月內」到「第一段班機」之間 ——
 * 不在範圍內就把月和日對調再試一次，還是不合理就不顯示。
 * 寧可不講，也不要在群組裡講錯一個會讓訂位被取消的時間。
 */
function normalizeHoldDeadline(v, firstFlightYMD, todayYMD) {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T]+(\d{1,2})\s*[:：]\s*(\d{2}))?/.exec(String(v || "").trim());
  if (!m) return null;
  const [, y, a, b, hh, mm] = m;
  const time = hh !== undefined && Number(hh) <= 23 && Number(mm) <= 59
    ? `${String(Number(hh)).padStart(2, "0")}:${mm}` : "";
  const plausible = (mo, d) => {
    if (mo < 1 || mo > 12 || d < 1 || d > daysInMonth(Number(y), mo)) return "";
    const ymd = `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    if (firstFlightYMD && ymd > firstFlightYMD) return "";
    if (daysBetween(ymd, todayYMD) > 31) return "";
    return ymd;
  };
  const date = plausible(Number(a), Number(b)) || plausible(Number(b), Number(a));
  return date ? { date, time } : null;
}

/** 「12/2 16:22 前沒付款就會取消。」；時間已經過了要另外講 */
function holdDeadlineLines(dl, now = Date.now()) {
  if (!dl?.date) return [];
  const [y, mo, d] = dl.date.split("-").map(Number);
  const lines = [`${mo}/${d}${dl.time ? " " + dl.time : ""} 前沒付款就會取消。`];
  /*
    貼的時候期限已經過了，最需要被看到 —— 位子可能已經沒了。
    有時間就比到分鐘（以台北時間算）；只有日期就比到那天結束。
  */
  const [hh, mi] = dl.time ? dl.time.split(":").map(Number) : [23, 59];
  const deadline = Date.UTC(y, mo - 1, d, hh, mi) - 8 * 3600 * 1000;
  if (now > deadline) lines.push("（這個時間已經過了，請確認訂位還在）");
  return lines;
}

/**
 * 從說明文字拆出公司和姓名。
 * 「聚隆阮文劉離境班機」→ { company:"聚隆", person:"阮文劉" }
 *
 * 公司用客戶主檔比對（最長的優先，才不會「聚隆」被「聚」搶走），
 * 剩下的中文取到關鍵字為止當姓名。
 */
/**
 * 從「聚隆阮文劉離境班機」這種黏在一起的字串前面切出公司。
 *
 * 不要自己比對 short 和 code —— 客戶主檔如果只匯了全名沒匯簡稱，
 * 那樣會整個對不到，而 resolveCompany 明明查得到（它有全名的後備比對）。
 * 這裡改成拿前綴去問 resolveCompany，取「問得到而且只有一家」的最長那個。
 *
 * 回傳使用者實際打的那段當公司，不是正式全名 —— 彙整顯示比較短，
 * 而且後面要用時 resolveCompany 一樣查得到。
 */
/**
 * 這段文字「本身」是不是一家公司的名字？
 *
 * 不能用 resolveCompany —— 它是雙向包含比對（給群組訊息裡夾雜公司名用的），
 * 所以「聚隆阮文劉」也會對到聚隆，切出來的公司就會把人名一起吃掉。
 * 切字需要的是嚴格比對：要嘛完全相同，要嘛公司名以這段開頭。
 */
function isCompanyName(text) {
  const key = normalizeCompanyKey(text);
  if (key.length < 2) return false;
  return companyMasterDocs.some(x => {
    if (x.enabled === false) return false;
    return [x.short, x.code, x.fullName].some(v => {
      const n = normalizeCompanyKey(v);
      return n && (n === key || n.startsWith(key));
    });
  });
}

function splitCompanyPrefix(raw) {
  for (let len = Math.min(8, raw.length - 1); len >= 2; len--) {
    const head = raw.slice(0, len);
    if (!/^[一-鿿A-Za-z0-9-]+$/.test(head)) continue;
    if (isCompanyName(head)) return { company: head, rest: raw.slice(len) };
  }
  return null;
}

/*
  機票說明長什麼樣：「善德阮文貴重出班機」「聚隆阮文劉離境班機」「大成-福吉」——
  一個短句，公司＋名字，頂多再加跟機票有關的字。

  「善德武庭尊居留證，健保卡遺失，請我們幫忙重辦，戶頭有錢請直接扣款，謝謝」不是：
  它也是公司開頭、沒有日期，舊版就把它當說明，還把「武庭尊居留證」當成人名，
  下一張阮文貴的機票就記到它身上去了。
*/
const CAPTION_TICKET_WORDS = /離境|入境|出境|返鄉|重出|班機|機票|機位|航班|回國|回台|回臺|來台|來臺|探親|單程|來回|行程|電子票/;
// 這些字不會是名字的一部分：名字後面接了證件、薪資這類詞，就是在講別的事
const NOT_NAME_WORDS = /居留證|健保卡|護照|體檢|薪資|薪水|扣款|遺失|重辦|補辦|宿舍|請假|加班|離職|轉出|轉入|承接|驗證|資料|通知|行程|班機|機票|離境|入境|出境|返鄉|重出/;

function parseTicketCaption(text) {
  const raw = String(text || "").normalize("NFKC").replace(/\s+/g, "");
  if (!raw || raw.length > 30) return null;
  // 有句讀、問號的是在講一件事，不是說明
  if (/[，,。.！!？?；;、]/.test(raw)) return null;

  const split = splitCompanyPrefix(raw);
  if (!split) return null;
  const company = split.company;
  const rest = split.rest.replace(/^[-－—:：的]+/, "");

  // 姓名取到關鍵字前面為止
  const m = /^[一-鿿]{2,6}/.exec(rest);
  if (!m) return null;
  const cut = NOT_NAME_WORDS.exec(m[0]);
  const person = (cut ? m[0].slice(0, cut.index) : m[0]).replace(/的$/, "");
  if (person.length < 2) return null;
  const tail = rest.slice(person.length);
  // 名字後面還有字，就要是跟機票有關的字；只有「公司＋名字」也算說明
  if (tail && !CAPTION_TICKET_WORDS.test(tail)) return null;
  return { company, person, keyword: /重出|返鄉|探親/.exec(rest)?.[0] || "" };
}

/* ── 待配對的機票 ──
 * 圖先到、說明後到（或反過來）都要能湊成一筆，所以兩邊都暫存一下。
 * 放 Firestore 是因為 Render 會睡，純記憶體一睡就全沒了。
 */
async function loadPendingTickets(gid) {
  const doc = await db.collection("pendingTickets").doc(gid).get();
  const now = Date.now();
  const d = doc.exists ? doc.data() : {};
  return {
    // 選項不是機票：部署前存進來的舊資料也一併擋掉
    tickets: (d.tickets || []).filter(t => now - t.at < TICKET_PAIR_WINDOW_MS &&
      t.kind !== "options" && !looksLikeFlightOptions(t.flights || [])),
    captions: (d.captions || []).filter(c => now - c.at < TICKET_PAIR_WINDOW_MS),
    count: d.countDay === taipeiYMD(new Date()) ? (d.count || 0) : 0
  };
}

async function savePendingTickets(gid, st) {
  await db.collection("pendingTickets").doc(gid).set({
    tickets: st.tickets.slice(-10),
    captions: st.captions.slice(-10),
    count: st.count,
    countDay: taipeiYMD(new Date()),
    updatedAt: Date.now()
  });
}

/**
 * 一張票 + 公司姓名 → 行程記錄。
 *
 * 出境還入境不靠順序猜，看航段的起降地：從台灣飛出去是出境，
 * 飛回台灣是入境。兩邊都看不出來才退回用日期先後。
 */
function ticketToScheduleItems(ticket, company, person, todayYMD, sourceText, messageId) {
  const out = [];
  ticket.flights.forEach((f, i) => {
    const fromTW = isTaiwanAirport(f.from), toTW = isTaiwanAirport(f.to);
    let category, destination, twAirport;
    if (fromTW && !toTW)      { category = "出境"; destination = airportToCity(f.to); twAirport = canonicalTwAirport(f.from); }
    else if (!fromTW && toTW) { category = "入境"; destination = airportToCity(f.from); twAirport = canonicalTwAirport(f.to); }
    else                      { category = i === 0 ? "出境" : "入境";
                                destination = airportToCity(f.to) || airportToCity(f.from);
                                twAirport = canonicalTwAirport(f.from) || canonicalTwAirport(f.to); }

    const item = normalizeScheduleItem({
      company, person, category,
      startDate: f.date, endDate: f.date,
      dateText: formatDisplayDate(f.date),
      detail: `${f.flightNo} ${[f.depTime, f.arrTime].filter(Boolean).join("-")}`.trim(),
      destination, twAirport, flightNo: f.flightNo, depTime: f.depTime, arrTime: f.arrTime,
      fare: "", pickup: "", baggage: ticket.baggage || ""
    }, todayYMD, sourceText, messageId);
    if (item) out.push(item);
  });
  return out;
}

/**
 * 把機票上的航班資料補進某個人已經記下的行程。
 *
 * 回傳 null ＝ 日期一段都對不上，不是這個人的票；
 * 回傳數字 ＝ 是他的票，補了幾筆（可能是 0 —— 訊息本來就寫齊了）。
 * 這兩種一定要分開：0 筆也代表票對上了，護照英文名還是要記、票還是要清掉。
 * 混成同一個 0 的話，訊息寫得越完整，護照名反而越記不到。
 *
 * 為什麼需要：「善德阮蔡懷 116/1/31～2/13 重出班機」自己就有日期，
 * 會被當成一般行程記成出境、入境兩筆 —— 但只有日期。目的地、班機號、
 * 起降時間都印在旁邊那張機票上，原本卻只從票上拿護照英文名，其餘整張丟掉，
 * 結果打 !通知書 時說找不到目的地。
 *
 * 規則：
 *   ・日期一樣的那一段：訊息沒寫的欄位用機票補，訊息有寫的不動（人打的優先）
 *   ・日期不一樣的那一段：只補目的地 —— 改期不會改變要回哪個國家，
 *     但班機號和時間是另一班飛機的，不能補
 *   ・訊息沒提到、機票上有的那一段：整筆加進去
 *   ・沒寫方向的「班機」，日期跟機票某一段一樣的，順便升格成出境／入境
 * 一段日期都對不上就整張不碰 —— 很可能根本不是這個人的票。
 */
function mergeTicketIntoPerson(items, { ticket, company, person, todayYMD, sourceText, messageId }) {
  const legs = ticketToScheduleItems(ticket, company, person, todayYMD, sourceText, messageId);
  const mine = () => [...items.entries()]
    .filter(([, v]) => v.person === person && FLIGHT_CATEGORIES.has(v.category));
  if (!legs.some(l => mine().some(([, v]) => v.startDate === l.startDate))) return null;

  let changed = 0;
  for (const leg of legs) {
    /*
      同一天的優先。這個人可能同時有兩筆出境（沒寫公司的舊 12/22、有公司的新 12/26，還沒合併），
      只找「第一筆出境」會補到舊的那筆 —— 班機號沒補上，舊那筆的 updatedAt 還變新。
    */
    const hit = mine().find(([, v]) => v.category === leg.category && v.startDate === leg.startDate)
             || mine().find(([, v]) => v.category === "班機" && v.startDate === leg.startDate)
             || mine().find(([, v]) => v.category === leg.category);
    if (!hit) {
      items.set(scheduleItemKey(leg), leg);
      changed++;
      continue;
    }

    const [key, cur] = hit;
    const next = { ...cur, category: leg.category };
    const fill = f => { if (!String(next[f] || "").trim() && leg[f]) next[f] = leg[f]; };
    fill("destination");
    if (cur.startDate === leg.startDate) {
      ["flightNo", "depTime", "arrTime", "twAirport", "baggage"].forEach(fill);
      // 彙整顯示的是 detail，補了班機號就一起寫進去，週五那份才看得到是哪一班
      if (!cur.flightNo && next.flightNo && !String(next.detail || "").includes(next.flightNo)) {
        next.detail = `${next.detail || ""} ${leg.detail}`.trim().slice(0, 80);
      }
    }

    const { updatedAt: _a, ...a } = cur, { updatedAt: _b, ...b } = next;
    if (JSON.stringify(a) === JSON.stringify(b)) continue;
    next.updatedAt = Date.now();
    const newKey = scheduleItemKey(next);
    if (newKey !== key) items.delete(key);
    items.set(newKey, next);
    changed++;
  }
  return changed;
}

/** 護照名比對用：「BUI, THI HONG」和「bui thi hong」要算同一個 */
function flatPassport(s) {
  return String(s || "").toUpperCase().replace(/[^A-Z ]/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * 這個人已經記過護照名、而且跟票上的不一樣 → 不是他的票。
 *
 * 工廠常常一批人搭同一班飛機，光看日期分不出來。
 * 沒有這一關，第二個人的票會被補到第一個人身上，連英文名都被蓋掉。
 */
async function passportConflicts(gid, person, passenger) {
  if (!passenger) return false;
  const known = await knownPassport(gid, person);
  return Boolean(known) && flatPassport(known) !== flatPassport(passenger);
}

/** 這個人記過的護照英文名，沒有就空字串 */
async function knownPassport(gid, person) {
  const doc = await db.collection("workerNames")
    .doc(`${safeFieldKey(gid)}__${safeFieldKey(person)}`).get().catch(() => null);
  return doc?.exists ? doc.data().englishName || "" : "";
}

/**
 * 同一天、中文名很像的兩個人 —— 可能是同一個人被打成兩種寫法。
 *
 * 中文名常打錯，英文名比較準，所以拿英文名把關：
 *   ・兩邊都記過英文名、而且不一樣 → 就是兩個人（阮文劉／阮文和），不提醒
 *   ・兩邊英文名一樣 → 幾乎確定是同一人，提醒裡直接講
 *   ・其他（至少一邊沒有英文名）→ 提醒去確認
 * 兩邊公司名完全無關的不提醒；寫法相關的（大成／大成柳營肉廠）、其中一邊沒寫公司的照樣比。
 *
 * onlyPerson：只找跟這個人有關的（!通知書 用）。回傳 [{ date, a, b, same }]
 */
async function findSimilarNames(gid, items, { onlyPerson = "" } = {}) {
  const byDate = new Map();
  for (const it of items.values()) {
    if (!it.person) continue;
    if (!byDate.has(it.startDate)) byDate.set(it.startDate, new Map());
    const day = byDate.get(it.startDate);
    if (!day.has(it.person)) day.set(it.person, it);
  }
  const cache = new Map();
  const passport = async p => {
    if (!cache.has(p)) cache.set(p, await knownPassport(gid, p));
    return cache.get(p);
  };

  const found = [];
  for (const [date, day] of [...byDate].sort()) {
    const people = [...day.values()];
    for (let i = 0; i < people.length; i++) {
      for (let j = i + 1; j < people.length; j++) {
        const a = people[i], b = people[j];
        if (onlyPerson && a.person !== onlyPerson && b.person !== onlyPerson) continue;
        if (!zhNameClose(a.person, b.person)) continue;
        // 公司完全無關才跳過；「大成／大成柳營肉廠」這種可能是同一家，照樣提醒
        if (a.company && b.company && a.company !== b.company && !companiesRelated(a.company, b.company)) continue;
        const [ea, eb] = [await passport(a.person), await passport(b.person)];
        if (ea && eb && flatPassport(ea) !== flatPassport(eb)) continue;
        found.push({ date, a: a.person, b: b.person, same: Boolean(ea && eb) });
      }
    }
  }
  return found;
}

/** 彙整標題下面插一段提醒（三種檢視都適用；放最上面才不會被長度上限截掉） */
function similarNameNote(pairs) {
  return {
    tone: "amber", title: "名字很像，請確認是不是同一人",
    lines: [...pairs.slice(0, 6).map(p => `${formatDisplayDate(p.date)}　${p.a}／${p.b}${p.same ? "（英文名一樣，應該是同一人）" : ""}`),
            ...(pairs.length > 6 ? [`⋯⋯ 還有 ${pairs.length - 6} 組`] : [])]
  };
}

function withSimilarNameNotes(body, pairs) {
  return pairs.length ? withNotes(body, [similarNameNote(pairs)]) : body;
}


/**
 * 併完之後的收尾：存檔、記住護照英文名和公司、把這張票從待配對清掉。
 * 三個入口（說明後到、說明先到、打 !通知書 時）共用。
 */
async function settleMergedTicket(gid, { ticket, person, company }) {
  // 電子機票（有票號）＝已開票：這個人的開票期限不用再提醒
  if (ticket.ticketed) markTicketed(getScheduleState(gid).items, v => v.person === person, null);
  unifyPersonCompanies(getScheduleState(gid).items, person);
  await persistSchedule(gid);
  await rememberWorker(gid, person, { englishName: passportFor(ticket, person), company });
  const pend = await loadPendingTickets(gid);
  const sig = JSON.stringify(ticket.flights);
  const i = pend.tickets.findIndex(t => JSON.stringify(t.flights) === sig);
  if (i >= 0) {
    claimTicket(pend.tickets, i, person);
    await savePendingTickets(gid, pend);
  }
}

/**
 * 先打說明、後貼機票的順序（上次黃文中就是這樣）。
 *
 * 貼圖時沒有等著的說明可以配，但三十分鐘內剛記下某個人的航班、
 * 日期又跟票上一樣 —— 那多半就是這個人的票。
 * 只有一個人符合才綁；同一天有兩個人要飛就不猜，留給 !通知書 時用英文名分辨。
 */
/**
 * 這張票要配給候選人裡的哪幾位。
 *
 * 只有一個候選人：就是他（原本的規則，日期、護照名另外把關）。
 * 好幾個候選人：一則訊息記了兩個人（「大成-西莉拉+農塔那 12/26 單程離境」）、
 * 又來一張兩人團票 —— 票上每位乘客都印了中文名時，照中文名一一對；
 * 沒印中文名就分不出誰是誰，不配。
 */
function ticketPeopleFor(ticket, candidates) {
  const uniq = [...new Set(candidates.filter(Boolean))];
  if (uniq.length === 1) return uniq;
  const ps = ticket?.passengers || [];
  if (!ps.length || !ps.every(p => p.zh)) return [];
  return uniq.filter(c => ps.some(p => zhNameSimilar(p.zh, c)));
}

/** 把票併給一個人（各入口共用）：排除、護照衝突檢查都過了才併。回傳併了幾筆或 null */
async function mergeTicketForPerson(gid, ticket, person, messageId) {
  // 日期沒拍到的航段，先用這個人的記錄補日期
  ticket = resolveUndatedLegs(ticket, recordsOf(gid, person));
  if (ticketExcludes(ticket, person) || (ticket.claimed || []).includes(person)) return null;
  if (await passportConflicts(gid, person, passportFor(ticket, person))) return null;
  const st = await getScheduleState(gid);
  const company = [...st.items.values()].find(x => x.person === person && x.company)?.company || "";
  const n = mergeTicketIntoPerson(st.items, {
    ticket, company, person, todayYMD: taipeiYMD(),
    sourceText: `${company}${person}　機票圖：${passengersText(ticket) || "（無英文名）"}`, messageId
  });
  if (n === null) return null;
  await settleMergedTicket(gid, { ticket, person, company });
  console.log(`🎫 機票併給：${gid} ${company}-${person} ${n} 筆`);
  return n;
}

async function attachTicketToRecentRecord(gid, ticket, messageId) {
  const st = await getScheduleState(gid);
  const since = Date.now() - TICKET_PAIR_WINDOW_MS;
  const dates = new Set(ticket.flights.map(f => f.date));
  const recent = [...st.items.values()].filter(x =>
    FLIGHT_CATEGORIES.has(x.category) && (x.updatedAt || 0) >= since && dates.has(x.startDate));
  const targets = ticketPeopleFor(ticket, recent.map(x => x.person));
  if (!targets.length) return null;

  const done = [];
  for (const person of targets) {
    if ((await mergeTicketForPerson(gid, ticket, person, messageId)) !== null) done.push(person);
  }
  return done.length ? { people: done } : null;
}

/** 22600 → 22,600。通知書上的金額加千分位比較好讀，也比較不會看錯位數 */
function formatFare(v) {
  const n = String(v || "").replace(/[^\d]/g, "");
  return n ? Number(n).toLocaleString("en-US") : "";
}

/** YYYY-MM-DD → 通知書要的各種日期寫法 */
function noticeDateParts(ymd) {
  const [y, m, d] = String(ymd).split("-");
  return {
    minguo: `${Number(y) - 1911}年${m}月${d}日`,
    year: y,
    month: m,     // 補零：英文段落的 {{年}}/{{月}}/{{日}} 要印成 2026/12/25
    day: d
  };
}

/**
 * 把一個人的行程湊成通知書欄位。
 *
 * 單程還是來回不用另外問 —— 第一階段已經在分「出境」和「入境」，
 * 兩邊都有就是來回，只有出境就是單程。
 */
function buildNoticeFields({ items, person, englishName, destHint }) {
  const mine = [...items.values()].filter(x => x.person === person);
  const out = mine.find(x => x.category === "出境") || mine.find(x => x.category === "班機");
  const back = mine.find(x => x.category === "入境");
  if (!out) return { error: "noFlight" };

  // 還沒開票的不能印通知書 —— 那張紙是要發給工廠和工人的
  const unsure = [out, back].filter(x => x && x.status === "planned");
  if (unsure.length) return { error: "notConfirmed", unsure, out, back };

  const kind = back ? "round" : "single";

  // 目的地：指令指定的優先，其次出境那筆記到的，再其次回程那筆
  const dest = lookupDestination(destHint)
            || lookupDestination(out.destination)
            || lookupDestination(back?.destination);
  if (!dest) return { error: "noDestination", kind, out, back };

  const company = resolveCompany(out.company || back?.company || "");
  if (!company.item && company.ambiguous.length) {
    return { error: "ambiguousCompany", ambiguous: company.ambiguous, kind };
  }

  const g = noticeDateParts(out.startDate);
  const fields = {
    公司名: company.item?.fullName || "",
    人數: "1",
    姓名: person,
    英文名: englishName,
    班機日期民國: g.minguo,
    班機日期年: g.year, 班機日期月: g.month, 班機日期日: g.day,
    班機代碼: out.flightNo || "",
    班機起飛時間: out.depTime || "",
    班機抵達時間: out.arrTime || "",
    目的地: dest.city,
    /*
      出發機場：從機票或訊息讀到的台灣端機場。讀不到就留白讓人手寫 ——
      原本範本寫死「由桃園起飛」，從高雄、台中出發的人就印錯了。
    */
    出發機場: out.twAirport || NOTICE_BLANK,
    出發機場原文: twAirportLocalName(out.twAirport, dest.nat) || NOTICE_BLANK,
    目的地原文: dest.local || dest.en,
    /*
      這兩欄訊息裡有就用，沒有就留白讓人印出來手寫。

      留白填的是全形空格不是空字串 —— 空字串會變成
      「本公司將於左右派專車」，連個可以寫字的空隙都沒有。
    */
    接機時間: (out.pickup || back?.pickup || groupPickup(items, out) || "").trim() || NOTICE_BLANK,
    機票費含接送: formatFare(out.fare || back?.fare) || NOTICE_BLANK,
    // 訊息有寫就用寫的，沒寫才退回預設值
    行李限重: String(out.baggage || back?.baggage || NOTICE_DEFAULT_BAGGAGE),
    開票期限: ""
  };

  if (kind === "round") {
    const r = noticeDateParts(back.startDate);
    Object.assign(fields, {
      回程班機日期民國: r.minguo,
      回程班機日期年: r.year, 回程班機日期月: r.month, 回程班機日期日: r.day,
      回程班機代碼: back.flightNo || "",
      回程班機起飛時間: back.depTime || "",
      回程班機抵達時間: back.arrTime || ""
    });
  }

  // 開票期限是既有的分類，群組講過就會有一筆。
  // 沒講到也要留白 —— 空字串會讓那一行縮成「最後開票日為Thời hạn mở vé trước」，
  // 中文和越南文黏在一起，看起來像檔案壞掉。
  const ticket = mine.find(x => x.category === "開票期限");
  fields.開票期限 = ticket ? formatDisplayDate(ticket.startDate) : NOTICE_BLANK;

  // 留白的那兩欄是講好的，不算缺漏；其餘空的要提醒
  const optional = new Set(["接機時間", "機票費含接送"]);
  // 出發機場原文是跟著出發機場算出來的，缺了只要講一次
  const derived = new Set(["出發機場原文"]);
  const missing = Object.entries(fields)
    .filter(([k, v]) => !isFilledField(v) && !optional.has(k) && !derived.has(k))
    .map(([k]) => k);

  return { fields, kind, nat: dest.nat, company: company.item, out, back, missing };
}

/** 把 {{欄位}} 換成值，產出 docx */
async function renderNotice(nat, kind, fields) {
  const tpl = loadNoticeTemplate(nat, kind);
  if (!tpl) return null;
  const zip = await JSZip.loadAsync(tpl);
  const entry = zip.file("word/document.xml");
  if (!entry) return null;
  let xml = await entry.async("string");
  /*
    範本有、存下來的資料沒有的欄位，印手寫底線而不是空白。
    連結存的是產生當下的欄位；之後範本加了新欄位（例如出發機場），
    舊連結點開會變成「由起飛」「→ 曼谷」這種缺一塊的句子。
  */
  xml = xml.replace(/\{\{([^}]+)\}\}/g, (_, name) => xmlEscape(fields[name.trim()] ?? NOTICE_BLANK));
  zip.file("word/document.xml", xml);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

/** 值要進 XML，&<> 一定要跳脫，不然公司名有 & 整份檔案就開不起來 */
function xmlEscape(s) {
  return String(s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * 記住這個工人的護照英文名和所屬公司。
 *
 * 行程記錄會隨日期過期，這份不會 —— 講過一次之後就不該再問第二次。
 * 只覆蓋有值的欄位，免得後來一次沒帶公司就把先前記的洗掉。
 */
async function rememberWorker(gid, person, { englishName = "", company = "" }) {
  if (!person || (!englishName && !company)) return;
  const payload = { gid, person, updatedAt: Date.now() };
  if (englishName) payload.englishName = String(englishName).toUpperCase();
  if (company) payload.company = company;
  await db.collection("workerNames")
    .doc(`${safeFieldKey(gid)}__${safeFieldKey(person)}`)
    .set(payload, { merge: true })
    .catch(e => console.error("記住工人資料失敗:", e.message));
}

/** 刪掉某個群組所有的通知書連結與索引 */
async function purgeGroupNotices(gid) {
  let removed = 0;
  for (const col of ["noticeLinks", "noticeIndex"]) {
    const snap = await db.collection(col).where("gid", "==", gid).get();
    for (let i = 0; i < snap.docs.length; i += 500) {
      const batch = db.batch();
      snap.docs.slice(i, i + 500).forEach(d => batch.delete(d.ref));
      await batch.commit();
    }
    removed += snap.size;
  }
  if (removed) console.log(`🧹 已作廢 ${gid} 的 ${removed} 筆通知書連結`);
  return removed;
}

/** 單純回一段文字。失敗就算了，絕對不改用 push —— push 要錢。 */
async function replyText(replyToken, text) {
  try {
    await client.replyMessage(replyToken, buildTextMessage(text));
  } catch (e) {
    // 最常見的是 reply token 過期（辨識跑太久）。那時候群組裡完全看不到東西，
    // 所以 log 要寫清楚是「算好了但送不出去」，不然會以為功能根本沒跑。
    console.error("⚠️ reply 失敗（內容已算出但送不出去）:",
      e.response?.data || e.message, "｜要回的內容:", String(text).slice(0, 120));
  }
  return null;
}

/**
 * 拆 !通知書 後面的參數。
 *
 * 不依賴順序：中文的當姓名、英文的當護照名、對得到城市表的當目的地。
 * 小姐打錯順序（先打英文名）也還是認得出來。
 */
function parseNoticeArgs(rest) {
  /*
    中文和英文黏在一起（「黃文中HOANG VAN TRUNG」）、或中間是看不見的字元時，
    原本整段被當成一個中文詞，姓名就變成「黃文中 HOANG」，回「找不到班機記錄」。
    先在中英文交界補空白，看不見的字元也當空白。
  */
  const cleaned = String(rest || "").normalize("NFKC")
    .replace(/[\u200B-\u200D\u2060\uFEFF]/g, " ")
    .replace(/([一-鿿])(?=[A-Za-z])/g, "$1 ")
    .replace(/([A-Za-z])(?=[一-鿿])/g, "$1 ");
  const tokens = cleaned.trim().split(/[\s,，、]+/).filter(Boolean);
  const cjk = [], latin = [];
  for (const t of tokens) {
    (/[一-鿿]/.test(t) ? cjk : latin).push(t);
  }

  /*
    也認公司，而且認得出黏在一起的寫法（「聚泰裴氏紅」）。
    有公司就能當場把還沒對到人的機票接起來，不用先去打一遍說明文字。
    比對走 splitCompanyPrefix，跟機票說明那邊同一套，
    這樣客戶主檔只有全名沒有簡稱時也認得出來。
  */
  let company = "", city = "", name = "";
  for (let tok of cjk) {
    if (!company) {
      // 整個詞就是公司名（「!通知書 聚泰 裴氏紅」這種分開打的）
      if (isCompanyName(tok) && !lookupDestination(tok)) { company = tok; continue; }
      const split = splitCompanyPrefix(tok);
      if (split) { company = split.company; tok = split.rest; }
    }
    if (!city && lookupDestination(tok)) city = tok;
    else if (!name) name = tok;
  }
  const englishName = latin.join(" ").toUpperCase();
  // 只有一個中文詞而它剛好是城市名、又沒打英文名時，那應該是姓名不是城市
  //（有打英文名的話，「!通知書 HOANG VAN TRUNG 河內」的河內是城市，人用英文名去找）
  if (!name && city && !englishName) { name = city; city = ""; }
  return { name, englishName, city, company };
}

/**
 * 用護照英文名找這個群組裡記過的人（機票圖記下來的英文名）。只對到一個才算。
 * 「!通知書 HOANG VAN TRUNG 河內」沒打中文名、或中文名打錯字時，靠這個找到黃文中。
 */
async function personByPassport(gid, items, englishName) {
  const want = flatPassport(englishName);
  if (!want) return "";
  const persons = [...new Set([...items.values()].filter(v => v.person && FLIGHT_CATEGORIES.has(v.category)).map(v => v.person))];
  const hits = [];
  for (const p of persons) {
    if (flatPassport(await knownPassport(gid, p)) === want) hits.push(p);
  }
  return hits.length === 1 ? hits[0] : "";
}

/** 台北時間某天的 23:59:59，用來算連結到期 */
function endOfTaipeiDay(ymd, plusDays = 0) {
  const [y, m, d] = ymd.split("-").map(Number);
  return Date.UTC(y, m - 1, d + plusDays, 23, 59, 59) - 8 * 3600 * 1000;
}

/**
 * !通知書 —— 產生通知書並回一個有效期連結。
 *
 * 同一個人重複打：欄位值沒變就回同一個連結（使用者要求「有輸出就不用
 * 再輸出第二次，除非日期有更新」）；變了就換新的，舊連結同時失效。
 */
/**
 * 送一張卡片；LINE 不收（格式被退回）時 reply token 還沒用掉，改送文字版。
 * card 是 null（組不出來）就直接送文字。
 */
async function replyCard(replyToken, card, text) {
  if (!card || !DIGEST_FLEX) return replyText(replyToken, text);
  try {
    await client.replyMessage(replyToken, card);
  } catch (e) {
    console.error("⚠️ 卡片 reply 失敗，改送文字:", e.response?.data || e.message);
    await replyText(replyToken, text);
  }
  return null;
}

/** 卡片裡一段航班：左邊日期欄（不是今年就加民國年），右邊班機號＋出境／入境標籤，下一行路線和時間 */
function flexLegRow(ymd, cat, flightNo, dep, arr, from, to, todayYMD = taipeiYMD(), note = "") {
  let left;
  if (YMD_RE.test(ymd || "")) {
    const d = new Date(ymd + "T00:00:00Z");
    const otherYear = d.getUTCFullYear() !== Number(String(todayYMD).slice(0, 4));
    left = fxBox("vertical", [
      fxText(`${d.getUTCMonth() + 1}/${d.getUTCDate()}`, { size: "sm", weight: "bold", color: FLEX_COLOR.ink }),
      fxText(`週${WD_SHORT[d.getUTCDay()]}`, { size: "xxs", color: FLEX_COLOR.faint }),
      ...(otherYear ? [fxText(`${d.getUTCFullYear() - 1911}年`, { size: "xxs", color: FLEX_COLOR.faint })] : [])
    ], { width: "48px", flex: 0 });
  } else {
    // 截圖沒拍到日期的那段
    left = fxBox("vertical", [fxText("日期？", { size: "sm", weight: "bold", color: FLEX_TAG_PLANNED[0] })], { width: "48px", flex: 0 });
  }
  const route = [from, to].filter(Boolean).join(" → ");
  const time = [dep, arr].filter(Boolean).join("-") || "（無時間）";
  const head = [fxText(flightNo || "（無班機號）", { size: "sm", weight: "bold", color: FLEX_COLOR.ink, flex: 1, wrap: true })];
  if (cat) head.push(flexTag(cat, FLEX_TAG[cat] || FLEX_TAG_OTHER));
  const right = fxBox("vertical", [
    fxBox("horizontal", head, { spacing: "sm" }),
    fxText([route, time, note].filter(Boolean).join("・"), { size: "xs", color: FLEX_COLOR.sub, wrap: true })
  ], { flex: 1, spacing: "xs" });
  return fxBox("horizontal", [left, right], { spacing: "md", paddingTop: "md", paddingBottom: "md" });
}

/** 機場／城市顯示成中文：台灣的機場用「台中／桃園」，國外的用城市名，查不到就照原文 */
function placeLabel(x) {
  if (!x) return "";
  if (isTaiwanAirport(x)) return canonicalTwAirport(x) || x;
  return airportToCity(x) || x;
}

/**
 * 貼機票圖的回覆卡片（跟彙整、通知書同一套樣式）。
 * options：報價／比價表，還沒選定 —— 標題講清楚「先不記錄」。
 */
function buildTicketFlex(t, { options = false, altText = "", pairedTo = [] } = {}) {
  const legs = [...t.flights, ...(options ? [] : t.undated || [])].map(f => {
    const cat = legIsOutbound(f) ? "出境" : legIsInbound(f) ? "入境" : "";
    return flexLegRow(f.date, cat, f.flightNo, f.depTime, f.arrTime, placeLabel(f.from), placeLabel(f.to),
      undefined, f.dateFromRecord ? "日期照記錄" : "");
  });
  const body = [];
  if (!options) {
    const pax = (t.passengers || []).length ? t.passengers : (t.passenger ? [{ en: t.passenger, zh: "" }] : []);
    for (const p of pax) {
      body.push(fxText(`${p.en || p.zh}${p.en && p.zh ? `（${p.zh}）` : ""}`, { size: "md", weight: "bold", color: FLEX_COLOR.ink, wrap: true }));
    }
    if (!pax.length) body.push(fxText("（沒讀到旅客姓名）", { size: "sm", color: FLEX_COLOR.sub }));
    if (pairedTo.length) body.push(fxText(`→ 記到 ${pairedTo.join("、")}`, { size: "xs", weight: "bold", color: FLEX_COLOR.brand, wrap: true }));
    body.push(fxBox("vertical", [], { margin: "sm" }));
  }
  legs.forEach((row, i) => { if (i || body.length) body.push(fxSep()); body.push(row); });
  if (!options && t.baggage) {
    body.push(fxSep(), fxBox("horizontal", [
      fxText("托運行李", { size: "xs", color: FLEX_COLOR.sub, flex: 0 }),
      fxText(`${t.baggage} 公斤`, { size: "xs", color: FLEX_COLOR.ink, weight: "bold", align: "end", flex: 1 })
    ], { paddingTop: "md" }));
  }
  if (!options && t.undated?.length) {
    body.push(flexNote({ tone: "amber", title: `${t.undated.map(f => f.flightNo).join("、")} 沒拍到日期，沒記下來`,
      lines: ["補一張有日期的截圖，或打班機訊息"] }));
  }
  if (options) {
    body.push(flexNote({ tone: "amber", title: "還沒選定，先不記錄", lines: ["選好、開票之後再貼機票或打班機訊息就會記"] }));
  } else if (t.hold) {
    body.push(flexNote({ tone: "red", title: "還沒付款（HOLD）", lines: ["確認出票前先別發通知書", ...holdDeadlineLines(t.holdDeadline)] }));
  } else if (t.ticketed) {
    body.push(flexNote({ tone: "green", title: "有電子機票號碼，算已開票", lines: [] }));
  }

  const sub = options ? `${t.flights.length} 個選項` :
    `${(t.passengers || []).length > 1 ? `${t.passengers.length} 位旅客・` : ""}${t.flights.length + (t.undated?.length || 0)} 段航班`;
  return {
    type: "flex", altText: altText.slice(0, 1500),
    contents: {
      type: "bubble", size: FLEX_BUBBLE_SIZE,
      header: fxBox("vertical", [
        fxText(options ? "航班選項" : "讀到機票", { size: "lg", weight: "bold", color: "#FFFFFF" }),
        fxText(sub, { size: "xs", color: FLEX_COLOR.brandSub })
      ], { backgroundColor: FLEX_COLOR.brand, paddingAll: "14px", paddingStart: "16px" }),
      body: fxBox("vertical", body, { paddingAll: "16px", paddingTop: "12px" })
    }
  };
}

/**
 * !通知書 的回覆卡片，跟彙整同一套樣式：
 *   綠色標題（國家・單程／來回）→ 姓名、英文名、公司 → 一段一段的班機（左邊日期欄、班機號＋出境／入境標籤）
 *   → 開票期限、接機、機票費 → 要注意的事（橘色框）→ 「打開通知書」按鈕。
 * 連結不是 http(s) 開頭（沒設 NOTICE_BASE_URL）就回 null，呼叫端改回文字 —— 按鈕的網址不合法，整則會被 LINE 退回。
 */
function buildNoticeFlex({ nat, kind, f, out, back, name, englishName, notes, url, expiry, reused, altText }) {
  if (!/^https?:\/\//.test(url || "")) return null;
  // 通知書上印的是民國年，日期欄一律帶年份（傳一個不可能的「今天」讓它每次都印）
  const leg = (...a) => flexLegRow(...a, "0000-01-01");
  const twOut = isFilledField(f.出發機場) ? f.出發機場 : "";
  const twBack = back?.twAirport || twOut;

  const body = [
    fxText(name, { size: "lg", weight: "bold", color: FLEX_COLOR.ink, wrap: true }),
    ...(englishName ? [fxText(englishName, { size: "xs", color: FLEX_COLOR.ink, wrap: true })] : []),
    fxText(f.公司名 || "（沒有公司全名）", { size: "xs", color: FLEX_COLOR.sub, wrap: true }),
    fxBox("vertical", [], { margin: "md" }),
    fxSep(),
    leg(out.startDate, "出境", f.班機代碼, f.班機起飛時間, f.班機抵達時間, twOut, f.目的地)
  ];
  if (kind === "round" && back) {
    body.push(fxSep(), leg(back.startDate, "入境", f.回程班機代碼, f.回程班機起飛時間, f.回程班機抵達時間, f.目的地, twBack));
  }
  const info = [
    ["開票期限", f.開票期限], ["接機", f.接機時間], ["機票+接送", isFilledField(f.機票費含接送) ? `NT$${f.機票費含接送.trim()}` : ""]
  ].filter(([, v]) => isFilledField(v));
  if (info.length) {
    body.push(fxSep(), fxBox("vertical", info.map(([k, v]) => fxBox("horizontal", [
      fxText(k, { size: "xs", color: FLEX_COLOR.sub, flex: 0 }),
      fxText(String(v).trim(), { size: "xs", color: FLEX_COLOR.ink, weight: "bold", align: "end", wrap: true, flex: 1 })
    ], { spacing: "md" })), { spacing: "sm", paddingTop: "md" }));
  }
  body.push(...notes.map(flexNote));

  return {
    type: "flex", altText: altText.slice(0, 1500),
    contents: {
      type: "bubble", size: FLEX_BUBBLE_SIZE,
      header: fxBox("vertical", [
        fxText("通知書", { size: "lg", weight: "bold", color: "#FFFFFF" }),
        fxText(`${NATION_LABEL[nat]}・${kind === "round" ? "來回" : "單程"}`, { size: "xs", color: FLEX_COLOR.brandSub })
      ], { backgroundColor: FLEX_COLOR.brand, paddingAll: "14px", paddingStart: "16px" }),
      body: fxBox("vertical", body, { paddingAll: "16px", paddingTop: "14px" }),
      footer: fxBox("vertical", [
        { type: "button", style: "primary", color: FLEX_COLOR.brand, height: "sm",
          action: { type: "uri", label: "打開通知書", uri: url } },
        fxText(`${reused ? "內容跟上次一樣，沿用同一個連結・" : ""}連結 ${expiry} 前有效`,
          { size: "xxs", color: FLEX_COLOR.faint, align: "center", wrap: true })
      ], { spacing: "sm", paddingAll: "12px", paddingTop: "0px" })
    }
  };
}

async function handleNoticeCommand({ gid, replyToken, rest }) {
  await waitForInFlight(gid);
  await loadCompanyMaster();   // parseNoticeArgs 要靠客戶主檔才認得出公司
  const args = parseNoticeArgs(rest);
  let { name } = args;
  const { englishName: typed, city, company: typedCompany } = args;

  /*
    中文名沒打、或打的名字記錄裡沒有班機，但英文名對得到記錄裡的某個人 → 就是他。
    （中文名有打錯字的可能，護照英文名是機票上抄下來的，比較準）
  */
  let typedName = "";
  if (typed) {
    const st0 = getScheduleState(gid);
    const hasRecord = name && [...st0.items.values()].some(x => x.person === name && FLIGHT_CATEGORIES.has(x.category));
    if (!hasRecord) {
      const found = await personByPassport(gid, st0.items, typed);
      if (found && found !== name) {
        if (name) typedName = name;
        console.log(`📄 !通知書 用英文名找到人：${typed} → ${found}${name ? `（打的是 ${name}）` : ""}`);
        name = found;
      }
    }
  }
  if (!name) {
    return replyText(replyToken,
      "格式：!通知書 中文姓名 護照英文名\n例：!通知書 黎青松 LE THANH TUNG\n" +
      "（如果之前貼過機票圖，英文名可以不用打）");
  }

  /*
    英文名優先用指令打的；沒打就找機票圖存下來的。
    機票上本來就印著護照英文名，讀得到就沒必要再叫人打一次。
  */
  const saved = await db.collection("workerNames")
    .doc(`${safeFieldKey(gid)}__${safeFieldKey(name)}`).get()
    .catch(() => null);
  const onTicket = saved?.exists ? (saved.data().englishName || "") : "";
  const rememberedCompany = saved?.exists ? (saved.data().company || "") : "";

  let englishName = typed || onTicket;

  /*
    打了就用打的 —— 機票也可能被辨識錯，人工輸入優先。
    但兩邊不一樣時要講一聲：打錯一個字母會直接印在發給工廠和工人的文件上。
    比對前先把標點和大小寫正規化，不然機票的「BUI, THI HONG」和手打的
    「BUI THI HONG」每次都會誤報。
  */
  const nameMismatch = typed && onTicket && flatPassport(typed) !== flatPassport(onTicket) ? onTicket : "";
  /*
    還有一張沒對到人的機票時，就地接起來，不要叫人再去打一遍說明文字。

    缺的只有「這張票是誰的」，而指令裡已經有中文姓名了；
    公司如果也打了（「!通知書 聚泰裴氏紅」）就直接成立，
    沒打才回問 —— 之前是不管三七二十一都叫人重打一次，很冤枉。
  */
  const st = await getScheduleState(gid);
  const hasFlight = [...st.items.values()].some(
    x => x.person === name && FLIGHT_CATEGORIES.has(x.category));

  if (!hasFlight) {
    const pend = await loadPendingTickets(gid).catch(() => null);
    const waiting = pend?.tickets?.length ? pend.tickets[pend.tickets.length - 1] : null;
    if (waiting) {
      const company = typedCompany ||
        [...st.items.values()].find(x => x.person === name && x.company)?.company ||
        rememberedCompany || "";
      if (!company) {
        return replyText(replyToken,
          `有一張還沒對到人的機票${passengersText(waiting) ? `（${passengersText(waiting)}）` : ""}。\n` +
          `請補上公司，例如：\n　!通知書 ○○${name}\n` +
          `（或照原本的方式，先打一則「○○${name}離境班機」）`);
      }
      const paired = await tryPairTicket(gid, { caption: { company, person: name }, messageId: null });
      if (paired) {
        if (!englishName && passportFor(waiting, name)) englishName = passportFor(waiting, name).toUpperCase();
        console.log(`🎫 !通知書 就地配對：${gid} ${company}-${name}`);
      }
    }
  } else {
    /*
      有班機記錄，但缺目的地或班機資料，而三十分鐘內貼過一張日期對得上的機票 ——
      當場補進來，不要叫人重打說明。

      前面那兩個入口（說明後到、說明先到）在「同一天有好幾個人飛」時會刻意不猜，
      這裡有人指名道姓了，再加上英文名可以比對，就分得出是哪一張。
    */
    const mine = [...st.items.values()].filter(x => x.person === name && FLIGHT_CATEGORIES.has(x.category));
    if (mine.some(x => !x.destination || !x.flightNo || !x.depTime || !x.twAirport)) {
      const pend = await loadPendingTickets(gid).catch(() => null);
      const dates = new Set(mine.map(x => x.startDate));
      const want = flatPassport(englishName);
      const cands = (pend?.tickets || []).filter(t =>
        t.flights?.some(f => dates.has(f.date)) &&
        !ticketExcludes(t, name) && !(t.claimed || []).includes(name) &&
        (!want || !(t.passengers || []).length || t.passengers.some(p => flatPassport(p.en) === want)));
      if (cands.length === 1) {
        const ticket = cands[0];
        const company = mine.find(x => x.company)?.company || typedCompany || rememberedCompany || "";
        const n = mergeTicketIntoPerson(st.items, {
          ticket, company, person: name, todayYMD: taipeiYMD(),
          sourceText: `${company}${name}　機票圖：${passengersText(ticket) || "（無英文名）"}`, messageId: null
        });
        if (n !== null) {
          await settleMergedTicket(gid, { ticket, person: name, company });
          if (!englishName && passportFor(ticket, name)) englishName = passportFor(ticket, name).toUpperCase();
          console.log(`🎫 !通知書 補上機票資料：${gid} ${company}-${name} ${n} 筆`);
        }
      }
    }
  }

  if (!englishName) {
    return replyText(replyToken,
      `找不到「${name}」的護照英文名，請補在後面：\n!通知書 ${name} NGUYEN VAN A\n` +
      `（或在群組貼一次機票圖，之後就會自動帶入）`);
  }

  const r = buildNoticeFields({ items: st.items, person: name, englishName, destHint: city });

  if (r.error === "noFlight") {
    return replyText(replyToken,
      `找不到「${name}」的班機記錄。\n` +
      `請先在群組貼出班機訊息或機票圖，或確認姓名寫法和當初貼的一樣。`);
  }
  if (r.error === "notConfirmed") {
    return replyText(replyToken,
      `「${name}」的班機還沒確定（${r.unsure.map(x => `${x.category} ${x.dateText}`).join("、")}）。\n` +
      `開好票之後在群組講一聲，例如「${name} 已開票」，再產通知書。`);
  }
  if (r.error === "noDestination") {
    return replyText(replyToken,
      `找不到「${name}」的目的地，沒辦法判斷要用哪一國的通知書。\n` +
      `請補上城市：\n!通知書 ${name} ${englishName} 河內`);
  }
  if (r.error === "ambiguousCompany") {
    return replyText(replyToken,
      `公司對到 ${r.ambiguous.length} 家，不確定是哪一間：\n` +
      r.ambiguous.slice(0, 5).map(x => `・${x.short}（${x.fullName}）`).join("\n") +
      `\n請到後台把簡稱改成分得出來的寫法。`);
  }
  if (!r.fields.公司名) {
    return replyText(replyToken,
      `查不到「${r.out.company || "（訊息沒寫公司）"}」的公司全名。\n` +
      `請先到後台「客戶主檔」把這家補上，通知書第一行要印全名。`);
  }

  const hash = crypto.createHash("sha1")
    .update(JSON.stringify([r.nat, r.kind, r.fields])).digest("hex").slice(0, 16);
  const idxId = `${safeFieldKey(gid)}__${safeFieldKey(name)}`;
  const idxRef = db.collection("noticeIndex").doc(idxId);
  const prev = await idxRef.get();

  let token = prev.exists && prev.data().hash === hash ? prev.data().token : null;
  const reused = Boolean(token);
  const expiresAt = endOfTaipeiDay(r.out.startDate, NOTICE_LINK_GRACE_DAYS);

  if (!token) {
    token = crypto.randomBytes(9).toString("base64url");
    await db.collection("noticeLinks").doc(token).set({
      gid, person: name, nat: r.nat, kind: r.kind,
      fields: r.fields, hash, expiresAt, createdAt: Date.now()
    });
    // 舊連結立刻失效，免得有人拿到內容已過時的那一份
    if (prev.exists && prev.data().token) {
      await db.collection("noticeLinks").doc(prev.data().token).delete().catch(() => {});
    }
    await idxRef.set({ gid, person: name, token, hash, updatedAt: Date.now() });
  }

  const f = r.fields;
  const lines = [
    `📄 ${NATION_LABEL[r.nat]}・${r.kind === "round" ? "來回" : "單程"}`,
    f.公司名,
    `${name}　${englishName}`,
    "",
    `出境 ${f.班機日期民國}　${f.班機代碼}`,
    `　　 ${isFilledField(f.出發機場) ? f.出發機場 + " " : ""}${[f.班機起飛時間, f.班機抵達時間].filter(Boolean).join("-") || "（無時間）"} → ${f.目的地}`
  ];
  if (r.kind === "round") {
    lines.push(
      `入境 ${f.回程班機日期民國}　${f.回程班機代碼}`,
      `　　 ${[f.回程班機起飛時間, f.回程班機抵達時間].filter(Boolean).join("-") || "（無時間）"}`
    );
  }
  if (isFilledField(f.開票期限)) lines.push(`開票期限 ${f.開票期限}`);
  if (nameMismatch) lines.push(`⚠️ 機票上是「${nameMismatch}」，這份用你打的`);
  if (typedName) lines.push(`⚠️ 你打的是「${typedName}」，記錄上是「${name}」（護照英文名一樣）`);
  if (isFilledField(f.接機時間)) lines.push(`接機 ${f.接機時間.trim()}`);
  if (isFilledField(f.機票費含接送)) lines.push(`機票+接送 NT$${f.機票費含接送.trim()}`);

  // 這兩欄沒抓到不擋，但要講清楚紙本上會是空的
  const blank = ["接機時間", "機票費含接送"].filter(k => !isFilledField(f[k]));
  lines.push("");
  if (blank.length) lines.push(`${blank.join("、")}留白，請列印後手寫。`);
  if (r.missing.length) lines.push(`⚠ 抓不到：${r.missing.join("、")}`);

  // 列印前最後一道關：同一天有個名字很像的人，可能是同一個工人打成兩種寫法
  const similar = (await findSimilarNames(gid, st.items, { onlyPerson: name }).catch(() => []))
    .filter(p => p.date === r.out.startDate);
  for (const p of similar) {
    const other = p.a === name ? p.b : p.a;
    lines.push(p.same
      ? `⚠ 同一天還有「${other}」，英文名一樣，應該是同一人，記錄可能重複了`
      : `⚠ 同一天還有「${other}」，名字很像，確認不是同一人再發`);
  }

  const url = `${NOTICE_BASE_URL || ""}/n/${token}`;
  const expiry = formatDisplayDate(taipeiYMD(new Date(expiresAt + 8 * 3600 * 1000)));
  lines.push("", reused ? "（內容與上次相同，沿用同一個連結）" : "", url, `連結 ${expiry} 前有效`);
  const text = lines.filter(x => x !== undefined).join("\n").replace(/\n{3,}/g, "\n\n");

  console.log(`📄 通知書：${gid} ${name} ${r.nat}-${r.kind}${reused ? "（沿用）" : ""}`);

  // 卡片版：要注意的事集中在一個橘色框（跟彙整一樣）；文字版留著當通知預覽，也是組不出卡片時的備案
  const warn = [];
  if (typedName) warn.push(`你打的是「${typedName}」，記錄上是「${name}」（護照英文名一樣），這份用記錄上的`);
  if (r.missing.length) warn.push(`抓不到：${r.missing.join("、")}`);
  if (nameMismatch) warn.push(`機票上是「${nameMismatch}」，這份用你打的`);
  for (const p of similar) {
    const other = p.a === name ? p.b : p.a;
    warn.push(p.same ? `同一天還有「${other}」，英文名一樣，應該是同一人，記錄可能重複了`
                     : `同一天還有「${other}」，名字很像，確認不是同一人再發`);
  }
  if (blank.length) warn.push(`${blank.join("、")}會留白，請列印後手寫`);
  const notes = warn.length ? [{ tone: "amber", title: "請注意", lines: warn }] : [];
  let card = null;
  try {
    card = buildNoticeFlex({ nat: r.nat, kind: r.kind, f, out: r.out, back: r.back, name, englishName,
      notes, url, expiry, reused, altText: text });
  } catch (e) {
    console.error("📄 通知書卡片組不出來，改送文字:", e.message);
  }
  return replyCard(replyToken, card, text);
}

/**
 * 把一張票和一段說明湊成行程記錄，寫進去並回報。
 * 回傳已經寫進去的筆數；湊不成就回 0。
 */
async function commitTicket(gid, ticket, caption, messageId) {
  ticket = resolveUndatedLegs(ticket, recordsOf(gid, caption.person));
  const todayYMD = taipeiYMD(new Date());
  const src = `${caption.company}${caption.person}　機票圖：${passengersText(ticket) || "（無英文名）"}`;
  const items = ticketToScheduleItems(ticket, caption.company, caption.person, todayYMD, src, messageId);
  if (!items.length) return null;

  const st = await getScheduleState(gid);
  for (const it of items) st.items.set(scheduleItemKey(it), it);
  // 電子機票（有票號）＝已開票：這個人的開票期限不用再提醒
  if (ticket.ticketed) markTicketed(st.items, v => v.person === caption.person, messageId);
  unifyPersonCompanies(st.items, caption.person);
  await persistSchedule(gid, st);

  /*
    護照英文名和公司都記起來。

    行程記錄會過期，過期之後「裴氏紅是聚泰的」這件事就沒人知道了，
    下次又要重問一次 —— 可是人早就講過了。這份是永久的。
  */
  await rememberWorker(gid, caption.person, {
    englishName: passportFor(ticket, caption.person),
    company: caption.company || ""
  });
  console.log(`🎫 機票配對成功：${gid} ${caption.company}-${caption.person} ${items.length} 筆`);
  return { items, caption, ticket };
}

/** 有新的票或新的說明進來時，試著跟另一半配對 */
/**
 * 一張票配給了某人之後，還要不要留著。
 *
 * 一個人的票配完就清掉。好幾位乘客的團票（兩個工人訂在同一張）要留著，
 * 等其他人的說明進來再配 —— 不然第一個人配走之後，第二個人就配不到了。
 * 已經配過的人記在 claimed，同一個人不會配兩次。
 */
function claimTicket(tickets, idx, person) {
  const t = tickets[idx];
  const claimed = [...new Set([...(t.claimed || []), person].filter(Boolean))];
  if ((t.passengers || []).length > claimed.length) tickets[idx] = { ...t, claimed };
  else tickets.splice(idx, 1);
}

async function tryPairTicket(gid, { ticket, caption, messageId, bumpCount = false }) {
  const st = await loadPendingTickets(gid);
  let done = null;
  // 辨識用掉的額度在這裡一起算，跟配對共用同一次讀寫，才不會互相覆蓋
  if (bumpCount) st.count += 1;

  if (ticket) {
    const idx = st.captions.findIndex(c => !c.used && !ticketExcludes(ticket, c.person));
    if (idx >= 0) {
      done = await commitTicket(gid, ticket, st.captions[idx], messageId);
      if (done) {
        const person = st.captions[idx].person;
        st.captions.splice(idx, 1);
        // 團票：其他乘客還沒配，票留著等他們的說明
        if ((ticket.passengers || []).length > 1) {
          st.tickets.push({ ...ticket, claimed: [person], at: Date.now() });
        }
      }
    }
    if (!done) st.tickets.push({ ...ticket, at: Date.now() });
  }

  if (caption) {
    const idx = st.tickets.findIndex(t => !t.used && !(t.claimed || []).includes(caption.person) &&
      !ticketExcludes(t, caption.person));
    if (idx >= 0) {
      done = await commitTicket(gid, st.tickets[idx], caption, messageId);
      if (done) claimTicket(st.tickets, idx, caption.person);
    }
    if (!done) st.captions.push({ ...caption, at: Date.now() });
  }

  await savePendingTickets(gid, st);
  return done;
}

/** 群組貼了一張圖：下載、辨識、存起來等說明文字 */
async function handleTicketImage(args) {
  return trackInFlight(args.gid, handleTicketImageInner(args));
}

async function handleTicketImageInner({ gid, replyToken, messageId, pdfName = "" }) {
  if (!TICKET_OCR_ENABLED || !isScheduleGroup(gid)) return null;

  // 只拿來看今天的額度。這份狀態不能留著用 —— 下面的辨識要跑十幾秒，
  // 期間說明文字可能已經進來並寫進資料庫了。
  if ((await loadPendingTickets(gid)).count >= TICKET_DAILY_LIMIT) {
    console.warn(`🎫 ${gid} 今天已達辨識上限，略過`);
    return null;
  }

  let out;
  try {
    const buf = await downloadLineImage(messageId);
    if (pdfName) {
      // 先在本機看頁數：好幾頁的是合約、名冊之類，不是機票，安靜略過不花辨識費
      const parsed = await readPdfText(buf);
      if (parsed && parsed.pages > TICKET_PDF_MAX_PAGES) {
        console.log(`📄 ${pdfName} 有 ${parsed.pages} 頁，不像機票，略過`);
        return null;
      }
      out = await extractTicketFromPdf(buf, pdfName, parsed);
    } else {
      out = await extractTicketFromImage(buf);
    }
  } catch (e) {
    console.error("機票圖處理失敗:", gid, e.message);
    return replyText(replyToken, `⚠️ 機票${pdfName ? " PDF" : "圖"}讀不到：${e.message}`);
  }

  /*
    額度和配對一起做，而且要在辨識「之後」才重新讀狀態。

    原本是辨識前讀、辨識後存，中間那十幾秒如果使用者把說明文字打進來，
    存檔會用舊的那份把說明整個洗掉 —— 然後就找不到人可以配對，
    明明圖和說明都送了，機器人卻只回「讀到機票」。
  */
  /*
    航班選項（報價表、比價）不是機票：工人還沒選，不能存起來等配對。
    原本會被當成待配對的票，下一則「○○蘇替菈離境班機」一來，
    兩個選項就被記成這個人的「出境＋入境」—— 他根本還沒決定搭哪班。
    額度照算（辨識已經花了），但票不進待配對。
  */
  const isOptions = out.ok && out.ticket?.kind === "options";
  const usable = out.ok && out.ticket && !isOptions ? out.ticket : null;

  // 記到誰身上（人名，顯示在回覆裡）。PDF 的檔名就是說明，先用檔名找人
  let paired = [];
  if (usable && pdfName) {
    paired = await attachTicketByFileName(gid, usable, pdfName, messageId)
      .catch(e => { console.error("用檔名配對機票失敗:", gid, e.message); return []; });
  }
  // 檔名對到了就不再放進待配對（不然下一則說明會再配一次）；額度照算
  const done = await tryPairTicket(gid, {
    ticket: paired.length ? null : usable, messageId, bumpCount: true
  });
  if (done?.caption?.person) paired = [done.caption.person];

  // 沒有等著的說明可配：看看是不是剛剛才打過說明的那個人（先打字、後貼圖）
  if (!paired.length && !done && usable) {
    const r = await attachTicketToRecentRecord(gid, usable, messageId)
      .catch(e => { console.error("機票補進行程失敗:", gid, e.message); return null; });
    if (r?.people) paired = r.people;
  }
  const pairedTo = paired.map(p => subjectOfPerson(gid, p));

  // 真的壞掉要講。安靜失敗的話，根本分不出是壞了還是還沒部署
  if (!out.ok) {
    return replyText(replyToken,
      `⚠️ 機票辨識失敗\n${String(out.error).slice(0, 120)}\n（模型 ${TICKET_MODEL}）`);
  }
  // 讀得動但不是機票：安靜略過，一般照片不該在群組裡被念
  if (!out.ticket) return null;
  /*
    配對成功與否都只回這一則。

    成功時原本會再回一次「已記錄」，但內容跟這則幾乎一樣，
    群組裡等於同一張票被念兩遍。辨識結果才是真正要給人看的 ——
    那是最可能出錯、而且只有人能發現錯的東西。
  */
  // 日期沒拍到的那段：對到人了就照他的記錄補上日期再顯示（記錄那邊已經補好了）
  const t = paired.length && !isOptions ? resolveUndatedLegs(out.ticket, recordsOf(gid, paired[0])) : out.ticket;
  if (isOptions) {
    // 列出讀到的選項，讓人核對有沒有讀錯；但講清楚沒記，免得以為已經訂好了
    const opts = t.flights.map(f =>
      `・${formatDisplayDate(f.date)}　${f.flightNo}　${[f.depTime, f.arrTime].filter(Boolean).join("-")}`.trimEnd());
    const text = [`📋 這是航班選項，還沒選定，先不記錄`, ...opts,
       `選好、開票之後再貼機票或打班機訊息就會記。`].join("\n");
    return replyCard(replyToken, ticketCardOrNull(t, { options: true, altText: text }), text);
  }
  const legLine = f =>
    `${f.date ? formatDisplayDate(f.date) : "日期？"}　${f.flightNo}` +
    `${[f.depTime, f.arrTime].filter(Boolean).join("-") ? "　" + [f.depTime, f.arrTime].filter(Boolean).join("-") : ""}` +
    `${f.from || f.to ? `　${f.from} → ${f.to}` : ""}` + (f.dateFromRecord ? "（日期照記錄）" : "");
  const legs = [...t.flights, ...(t.undated || [])].map(legLine);
  // 只回讀到什麼就好。小姐本來就會接著打公司和姓名，不用每張票都提醒一次。
  const text = [`🎫 讀到機票${passengersText(t) ? `　${passengersText(t)}` : ""}`, ...legs,
     ...(pairedTo.length ? [`→ 記到 ${pairedTo.join("、")}`] : []),
     ...(t.undated?.length ? [`⚠️ ${t.undated.map(f => f.flightNo).join("、")} 沒拍到日期，沒記下來；補一張有日期的截圖，或打班機訊息`] : []),
     ...(t.hold
       ? ["⚠️ 這張還沒付款（HOLD），確認出票前先別發通知書", ...holdDeadlineLines(t.holdDeadline)]
       : []),
     // 有票號就是已開票；對到人之後，那個人的開票期限就不再提醒
     ...(t.ticketed ? ["✅ 有電子機票號碼，算已開票"] : [])].join("\n");
  // 卡片跟彙整、通知書同一套樣式；文字版當通知預覽，也是 LINE 不收卡片時的備案
  return replyCard(replyToken, ticketCardOrNull(t, { altText: text, pairedTo }), text);
}

/** 「大成-福吉」：這個人記錄裡的公司＋名字 */
function subjectOfPerson(gid, person) {
  const company = [...getScheduleState(gid).items.values()].find(v => v.person === person && v.company)?.company || "";
  return formatSubject({ company, person });
}

/**
 * PDF 檔名當說明用：「2979013382815_大成(婷瑜-福吉)機票116.0516…23KG.pdf」
 * 找檔名裡出現、而且記錄裡有的人（福吉），日期對得上就把機票補進去。
 * 被 @ 過的群組成員（婷瑜這種承辦的人）不算。回傳記到的人名
 */
async function attachTicketByFileName(gid, ticket, fileName, messageId) {
  const st = getScheduleState(gid);
  const name = String(fileName || "").replace(/\.pdf$/i, "");
  const staff = st.staffNames || [];
  const found = (await peopleMentioned(gid, st.items, name)).filter(p => !isStaffName(p, staff));
  const targets = ticketPeopleFor(ticket, found);
  const done = [];
  for (const person of targets) {
    if ((await mergeTicketForPerson(gid, ticket, person, messageId)) !== null) done.push(person);
  }
  if (done.length) console.log(`📄 用檔名把機票記到：${gid} ${done.join("、")}（${fileName}）`);
  return done;
}

function ticketCardOrNull(t, opts) {
  try {
    return buildTicketFlex(t, opts);
  } catch (e) {
    console.error("🎫 機票卡片組不出來，改送文字:", e.message);
    return null;
  }
}


/* ── 開票 ─────────────────────────────────────────────────
   旅行社報「機票費＋開票期限」之後，要等工廠點頭才開票。過了期限沒開票，
   航空公司會把訂位取消 —— 所以開票期限要提醒，開好了就不要再提醒。

   怎麼知道開好了（任一種）：
     1. 群組裡講：「西莉拉 已開票」「西莉拉、農塔那開好票了」「票開好了」
        ——名字要對得上記過的人；或直接「回覆」旅行社那則報價訊息打「已開票」
     2. 貼電子機票：圖上有 13 碼的票號（297-2412345678 這種）才算，
        只有訂位代號、或還沒付款（HOLD）的不算
   開好了之後：那個人的開票期限不再列進彙整，還沒確定的航班改成確定。
   說錯了打「西莉拉 還沒開票」改回來。

   期限過了還沒看到上面任一種，彙整最上面會用紅點列出來（見 overdueNote）。
*/

/**
 * 一句話是在說「開好票了」、「還沒開票」，還是都不是。
 * 「開票」這兩個字在群組裡大多是別的意思，所以先把那些用法拿掉再看：
 *   開票期限／開票日／最後開票日／開票前…　　講期限
 *   請開票／可以開票了／確認開票／要開票了…　　叫人去開，還沒開
 *   開票了嗎／有沒有開票／是否已開票　　　　　　在問
 */
function ticketingSignal(clause) {
  // 「發票開好了」「支票開了」講的不是機票
  const s = String(clause || "").normalize("NFKC").replace(/\s+/g, "")
    .replace(/發票|支票|本票|匯票|收據|車票|門票|彩票|股票|投票|選票/g, "");
  if (!/[開出]/.test(s) || !/票/.test(s)) return null;
  if (/嗎|[?？]|有沒有|是否|了沒/.test(s)) return null;

  const noDeadline = s.replace(/(最後)?[開出]票(期限|日期?|時間|前|後|時|費)/g, "");
  if (/(還沒有?|尚未|沒有?|未)[開出]好?機?票/.test(noDeadline)) return "undo";
  // 「已經（幫她）開票」：前面有「已」就不會是叫人去開
  if (/(已經?|都)(幫忙?|幫[她他妳你我們]{1,2})?[開出]好?機?票/.test(noDeadline)) return "done";

  const noRequest = noDeadline.replace(
    /(不|別|先別|等|待|準備|要|會|再|請|麻煩|幫忙|幫我|可以|確認|同意|能|需要?|記得)先?[開出]好?機?票了?/g, "");
  if (/[開出]好機?票|票(已經?|都)?[開出](好|了)|[開出]票(了|完成|完畢|好了|成功)|完成[開出]票/.test(noRequest)) {
    return "done";
  }
  return null;
}

/** 整則訊息拆成幾句，各自判斷（「西莉拉已開票，農塔那還沒開票」兩句意思相反） */
function ticketingClauses(text) {
  return String(text || "").split(/[，,。；;！!\n]+/)
    .map(c => c.trim()).filter(Boolean)
    .map(c => ({ text: c, signal: ticketingSignal(c) }));
}

/**
 * 訊息裡講到的是記錄裡的哪幾個人。
 *   ・中文名：記錄裡的名字整個出現在訊息裡（長的先比，「阮文劉」不會同時算到「文劉」）
 *   ・護照英文名：全名都出現，或出現的那個字只有這個人有（NGUYEN 這種大姓不算數）
 */
async function peopleMentioned(gid, items, text) {
  const t = String(text || "").normalize("NFKC");
  const persons = [...new Set([...items.values()].map(v => v.person).filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  const found = [];
  for (const p of persons) {
    if (t.includes(p) && !found.some(f => f.includes(p))) found.push(p);
  }

  const words = new Set(flatPassport(t).split(" ").filter(w => w.length >= 3));
  if (words.size) {
    const passports = [];
    for (const p of persons) {
      const en = flatPassport(await knownPassport(gid, p));
      if (en) passports.push([p, en.split(" ").filter(Boolean)]);
    }
    const owners = new Map();
    for (const [p, toks] of passports) for (const w of toks) {
      if (!owners.has(w)) owners.set(w, new Set());
      owners.get(w).add(p);
    }
    for (const [p, toks] of passports) {
      if (found.includes(p)) continue;
      const all = toks.every(w => words.has(w));
      const unique = toks.some(w => w.length >= 4 && words.has(w) && owners.get(w).size === 1);
      if (all || unique) found.push(p);
    }
  }
  return found;
}

/** 標成已開票：開票期限不再提醒、還沒確定的航班改成確定。match(v) 決定哪幾筆 */
function markTicketed(items, match, messageId, todayYMD = taipeiYMD()) {
  const res = { deadlines: [], upgraded: [] };
  for (const [k, v] of [...items]) {
    if (!match(v)) continue;
    if (v.category === "開票期限" && !v.ticketedAt) {
      items.set(k, { ...v, ticketedAt: Date.now(), ticketedBy: messageId || null });
      res.deadlines.push(v);
    } else if (FLIGHT_CATEGORIES.has(v.category) && v.status === "planned" && v.endDate >= todayYMD) {
      items.set(k, { ...v, status: "confirmed", updatedAt: Date.now() });
      res.upgraded.push(v);
    }
  }
  return res;
}

/** 改回還沒開票（說錯、或旅行社說還沒開） */
function unmarkTicketed(items, match) {
  const undone = [];
  for (const [k, v] of [...items]) {
    if (!match(v) || v.category !== "開票期限" || !v.ticketedAt) continue;
    const { ticketedAt: _a, ticketedBy: _b, ...rest } = v;
    items.set(k, rest);
    undone.push(v);
  }
  return undone;
}

function ticketedAck(res) {
  const changed = [...res.deadlines, ...res.upgraded];
  const who = [...new Set(changed.map(formatSubject))];
  const many = who.length > 1;
  const lines = [`✅ ${who.join("、")} 已開票`];
  for (const v of res.deadlines) {
    lines.push(`・${many ? formatSubject(v) + " " : ""}開票期限 ${formatDisplayDate(v.startDate)} 不再提醒`);
  }
  for (const v of res.upgraded) {
    lines.push(`・${many ? formatSubject(v) + " " : ""}${v.category} ${formatDisplayDate(v.startDate)} 改成已確定`);
  }
  const name = changed.find(v => v.person)?.person;
  if (res.deadlines.length && name) lines.push(`（說錯了打「${name} 還沒開票」）`);
  return [...new Set(lines)].join("\n");
}

/**
 * 訊息有講開票的話，標記並回傳要回覆的那句話；沒講到開票就回 null。
 * recorded：這則訊息剛好也記到的人（「西莉拉 已開票 12/26 TG633」這種帶日期的）
 */
async function handleTicketingMessage(gid, { text, quotedMessageId, messageId, recorded = [] }) {
  const clauses = ticketingClauses(text);
  const kinds = new Set(clauses.map(c => c.signal).filter(Boolean));
  if (!kinds.size) return null;

  const st = getScheduleState(gid);
  const todayYMD = taipeiYMD();
  /*
    整則只有一種意思：名字可能跟「已開票」不在同一行（名字一行、已開票一行），整則一起找。
    兩種意思都有：一句一句配，那句講到誰就是誰。
  */
  const groups = kinds.size === 1
    ? [{ signal: [...kinds][0], text, quoted: quotedMessageId || null }]
    : clauses.filter(c => c.signal).map(c => ({ signal: c.signal, text: c.text, quoted: null }));

  const done = { deadlines: [], upgraded: [] };
  const undone = [];
  let unresolved = false;
  for (const g of groups) {
    const people = new Set(await peopleMentioned(gid, st.items, g.text));
    if (g.signal === "done" && kinds.size === 1) recorded.forEach(p => people.add(p));
    // 回覆某則訊息打「已開票」：那則訊息記下的每一筆都算（也包括沒寫名字的「大成 三位工人」）
    const match = v => people.has(v.person) || Boolean(g.quoted && v.messageId === g.quoted);
    if (!people.size && !g.quoted) { unresolved = unresolved || g.signal === "done"; continue; }
    if (g.signal === "done") {
      const r = markTicketed(st.items, match, messageId, todayYMD);
      done.deadlines.push(...r.deadlines);
      done.upgraded.push(...r.upgraded);
    } else {
      undone.push(...unmarkTicketed(st.items, match));
    }
  }

  const lines = [];
  if (done.deadlines.length || done.upgraded.length) lines.push(ticketedAck(done));
  if (undone.length) {
    lines.push(`↩️ ${[...new Set(undone.map(formatSubject))].join("、")} 改回還沒開票，` +
      `開票期限 ${[...new Set(undone.map(v => formatDisplayDate(v.startDate)))].join("、")} 會繼續提醒`);
  }
  if (lines.length) {
    await persistSchedule(gid);
    console.log("🎟️ 開票狀態更新：", gid, lines.join("｜"));
    return lines.join("\n\n");
  }

  /*
    講了「已開票」卻看不出是誰 —— 有在等開票的才問，免得每句閒聊都被接話。
    不猜：只有一筆在等也不自動算，可能講的是機器人根本沒記到的那張。
  */
  if (unresolved) {
    const waiting = [...st.items.values()]
      .filter(v => v.category === "開票期限" && !v.ticketedAt &&
        (v.endDate >= todayYMD || isOverdueTicketing(v, todayYMD)))
      .sort(sortByStart);
    if (waiting.length) {
      const list = waiting.slice(0, 6).map(v => `${formatSubject(v)} ${formatDisplayDate(v.startDate)}`);
      return [`收到「已開票」，但看不出是哪一位`,
        `等開票的有：${list.join("、")}${waiting.length > 6 ? "⋯⋯" : ""}`,
        `請打「名字 已開票」，或回覆旅行社那則訊息打「已開票」`].join("\n");
    }
  }
  return null;
}

/**
 * 行程群組的訊息入口。
 *
 * 順序是「先記錄、後彙整」—— 這樣使用者在週五下午貼的那則，
 * 本身就會出現在同一次送出的彙整裡，不必等下週。
 */
/*
  正在處理中的訊息（行程抽取、機票辨識要跑好幾秒到十幾秒）。
  「要補 聚泰丁氏平 12/10 … 台中→河內」後面馬上接「!通知書」，通知書會先讀到還沒更新的記錄 ——
  所以 !通知書、!彙整 先等同一個群組裡還在跑的處理做完（最多等 25 秒，reply token 60 秒內有效）。
*/
const groupInFlight = new Map();   // gid → Set<Promise>

function trackInFlight(gid, promise) {
  if (!groupInFlight.has(gid)) groupInFlight.set(gid, new Set());
  const set = groupInFlight.get(gid);
  set.add(promise);
  promise.finally(() => { set.delete(promise); if (!set.size) groupInFlight.delete(gid); }).catch(() => {});
  return promise;
}

async function waitForInFlight(gid, ms = 25000) {
  const set = groupInFlight.get(gid);
  if (!set?.size) return;
  const started = Date.now();
  await Promise.race([Promise.allSettled([...set]), new Promise(r => setTimeout(r, ms))]);
  console.log(`⏳ 等同群組的訊息處理完：${gid} ${Date.now() - started}ms`);
}

async function handleScheduleMessage(args) {
  return trackInFlight(args.gid, handleScheduleMessageInner(args));
}

async function handleScheduleMessageInner({ gid, replyToken, text, messageId, quotedMessageId = null, mentionees = [] }) {
  /*
    「聚隆阮文劉離境班機」這種說明文字本身沒有日期，
    一般的行程抽取會直接忽略它。但它可能是前一張機票圖的說明，
    所以先試著配對；配到了就回一則，不再往下跑彙整
    （reply token 只能用一次）。
  */
  if (TICKET_OCR_ENABLED && !DATE_PATTERNS.some(re => re.test(text))) {
    try {
      await loadCompanyMaster();
      const caption = parseTicketCaption(text);
      // 配對成功不出聲：貼圖那則已經把讀到的內容回報過了
      if (caption) await tryPairTicket(gid, { caption, messageId });
    } catch (e) {
      console.error("機票說明配對失敗:", gid, e.message);
    }
  }

  let rec = { changed: 0, people: [], companyless: [] };
  try {
    rec = await recordScheduleFromMessage(gid, text, messageId, { mentionees });
    // 模型漏掉的機場、城市用原文補（模型什麼都沒抽出來時，也補得到訊息裡點名的那班）
    if (fillPlacesFromText(getScheduleState(gid).items, text, messageId)) await persistSchedule(gid);

    /*
      帶日期的說明（「善德阮蔡懷 116/1/31～2/13 重出班機」）走的是上面這條，
      不會進機票配對。但前面可能正好有一張還沒認領的機票圖。

      原本只從那張票拿護照英文名，其餘整張丟掉 —— 可是訊息裡只有日期，
      目的地、班機號、起降時間都在票上，丟掉之後通知書就說找不到目的地。
      現在整張併進來（規則見 mergeTicketIntoPerson）。

      只在「這則訊息剛好記到一個人」且「只有一張待配對的票」時才併，
      而且日期要對得上、護照名不能跟這個人已知的衝突，才不會把別人的票安到他身上。
      對不上就把票留著，可能是下一則說明的。
    */
    if (TICKET_OCR_ENABLED && rec.people.length >= 1) {
      const pend = await loadPendingTickets(gid);
      const ticket = pend.tickets.length === 1 ? pend.tickets[0] : null;
      if (ticket && ticket.kind !== "options") {
        // 一則記了好幾個人時，照票上印的中文名一一配（見 ticketPeopleFor）
        for (const person of ticketPeopleFor(ticket, rec.people)) {
          await mergeTicketForPerson(gid, ticket, person, messageId);
        }
      }
    }
  } catch (e) {
    console.error("行程記錄失敗:", gid, e.message);
  }

  /*
    「西莉拉 已開票」沒有日期，上面的行程抽取不會看它，所以另外判斷（規則見 ticketingSignal）。
    放在記錄之後：帶日期的「西莉拉 已開票 12/26 TG633」要先把班機記下來，再一起標成已開票。
  */
  let ack = null;
  try {
    ack = await handleTicketingMessage(gid, { text, quotedMessageId, messageId, recorded: rec.people });
  } catch (e) {
    console.error("開票狀態更新失敗:", gid, e.message);
  }

  /*
    只寫名字、沒寫公司（而且之前也沒記過這個人的公司）：當場提醒。
    打的人還在群組裡，這時候補最省事；之後的訊息有寫公司也會自動補上。
  */
  const companyless = rec.companyless || [];
  const missing = companyless.length
    ? `⚠️ ${companyless.join("、")} 沒寫公司\n是哪一家？打「!公司 ${companyless.join("、")} 公司名」`
    : null;
  const before = [ack, missing].filter(Boolean);

  // reply token 只能用一次：剛好要發彙整，就跟彙整一起送；不然單獨回
  let sent = false;
  try {
    sent = await maybeSendDigest(gid, replyToken, before);
  } catch (e) {
    console.error("行程彙整失敗:", gid, e.message);
  }
  if (before.length && !sent) await replyText(replyToken, before.join("\n\n"));
  return null;
}

/*
  !額度 —— 用 LINE 官方的數字看這個月的訊息額度被誰用掉。
  push、群發才扣額度；reply 不扣。分種類列出來，就看得出是機器人 push 還是後台群發。
  只給設定群組的人看（群組授權者；一對一聊天要是某個群組的授權者），工廠的人看不到。
*/
const INSIGHT_TYPES = [
  ["apiPush", "機器人 push", true], ["apiMulticast", "機器人 multicast", true],
  ["apiBroadcast", "機器人群發", true], ["apiNarrowcast", "機器人指定群發", true],
  ["broadcast", "後台群發訊息", true], ["targeting", "後台指定對象群發", true],
  ["apiReply", "機器人 reply（不扣額度）", false], ["autoResponse", "自動回應", false],
  ["welcomeResponse", "加好友歡迎訊息", false], ["chat", "後台一對一聊天", false]
];

async function lineQuotaReport() {
  const H = { headers: { Authorization: `Bearer ${process.env.LINE_CHANNEL_ACCESS_TOKEN}` }, timeout: 10000 };
  const [quota, used] = await Promise.all([
    axios.get("https://api.line.me/v2/bot/message/quota", H).then(r => r.data).catch(() => null),
    axios.get("https://api.line.me/v2/bot/message/quota/consumption", H).then(r => r.data).catch(() => null)
  ]);
  const [y, m, d] = taipeiYMD().split("-").map(Number);
  const days = [];
  for (let i = 1; i < d; i++) days.push(`${y}${String(m).padStart(2, "0")}${String(i).padStart(2, "0")}`);
  const stats = await Promise.all(days.map(ds =>
    axios.get(`https://api.line.me/v2/bot/insight/message/delivery?date=${ds}`, H)
      .then(r => [ds, r.data]).catch(() => [ds, null])));

  const lines = ["📊 LINE 免費訊息（這個月，LINE 官方數字）"];
  lines.push(Number.isFinite(used?.totalUsage) && quota?.type
    ? `已用 ${used.totalUsage} / ${quota.type === "limited" ? quota.value : "不限"}（push、群發才扣，reply 不扣）`
    : "（讀不到額度，可能是權限或網路問題）");

  const total = {}, byDay = {};
  for (const [ds, st] of stats) {
    if (!st || st.status !== "ready") continue;
    for (const [k] of INSIGHT_TYPES) {
      const n = Number(st[k] || 0);
      total[k] = (total[k] || 0) + n;
      if (n && (k === "apiPush" || k === "broadcast" || k === "targeting")) {
        (byDay[k] ||= []).push(`${Number(ds.slice(4, 6))}/${Number(ds.slice(6))} ${n}`);
      }
    }
  }
  lines.push("", `依種類（${m}/1 到昨天）`);
  for (const [k, label] of INSIGHT_TYPES) {
    if (!total[k]) continue;
    lines.push(`・${label}：${total[k]}`);
    if (byDay[k]) lines.push(`　${byDay[k].slice(-10).join("、")}`);
  }
  if (!Object.values(total).some(Boolean)) lines.push("（LINE 還沒給資料，隔天才會有）");

  lines.push("", `這次開機後（${formatDisplayDate(taipeiYMD(new Date(pushStats.since + 8 * 3600e3)))} 起）`,
    `擋下的 push：${pushStats.blocked} 次${ALLOW_PUSH ? "" : "（ALLOW_PUSH 沒開，push 一律不送）"}`);
  const last = pushStats.recent[pushStats.recent.length - 1];
  if (last) {
    const t = new Date(last.at + 8 * 3600e3).toISOString().slice(5, 16).replace("T", " ").replace("-", "/");
    lines.push(`最近一次：${t} ${last.reason || ""}${last.blocked ? "（擋下）" : "（送出）"}`);
  }
  return lines.join("\n");
}

async function handleEvent(event) {
  const gid = event.source?.groupId || null;
  const uid = event.source?.userId || null;
  const replyToken = event.replyToken || null;

  if (event.type === "message" && event.message?.type === "text" && event.message.text.trim() === "!額度") {
    const allowed = gid ? isAuthorizedOperator(gid, uid) : [...groupInviter.values()].includes(uid);
    if (!allowed) return null;
    const report = await lineQuotaReport().catch(e => `讀不到額度：${e.message}`);
    await safeReplyOrPush(replyToken, gid, report);
    return null;
  }

  if (event.type === "leave" && gid) {
    /*
      退群只清設定，預設不寫入永久封鎖清單。
      要恢復舊行為（退群即永久封鎖）在 Render 設 LEAVE_BLOCKS_GROUP=true。
    */
    await deleteGroupSettings(gid, {
      blocklist: LEAVE_BLOCKS_GROUP,
      reason: "bot 被移出群組"
    });
    console.log(
      LEAVE_BLOCKS_GROUP ? "🚫 退群並封鎖：" : "👋 退群，已清除設定（未封鎖）：",
      gid
    );
    return null;
  }

  if (event.type === "join" && gid) {
    /*
      登記一定要在封鎖檢查之前。

      原本的順序是「先檢查封鎖、被封鎖就 return」，結果是：
      被封鎖的群組永遠不會進 joinedGroups，也就不會出現在
      getAllKnownGroupIds()，後台群組列表完全搜不到這個群，
      管理員收到客戶抱怨時找不到群組可以解除封鎖 —— 偏偏這正是
      最需要在後台看到它的時候。

      趁現在登記還有一個好處：機器人此刻確定在群組裡，
      recordGroupJoin 抓得到群組名稱，後台才搜得到名字
      （舊的封鎖紀錄沒有群組名，只能靠 deletedAt 認人）。
    */
    await recordGroupJoin(gid);

    /*
      封鎖檢查要在 sendMenu 之前。
      否則選單照常送出、但使用者按下任何按鈕都會被
      ensureInviterIfMissing 擋掉，看起來像機器人壞了，
      而不是知道這個群組已被停用。
    */
    if (deletedGroups.has(gid)) {
      console.log("🚫 已封鎖的群組嘗試重新加入：", gid, joinedGroups.get(gid)?.groupName || "(名稱不詳)");
      await safeReplyOrPush(replyToken, gid, i18n["zh-TW"].groupBlocked);
      return null;
    }

    if (JOIN_MESSAGE_MODE === "menu") {
      await sendMenu(gid, { replyToken });
    } else if (JOIN_MESSAGE_MODE === "hint") {
      await safeReplyOrPush(replyToken, gid, i18n["zh-TW"].joinHint);
    }
    // silent：不做任何事

    return null;
  }

  if (event.type === "postback" && gid && uid) {
    const data = new URLSearchParams(event.postback?.data || "");
    const action = data.get("action");

    if (action === "set_lang") {
      const ensureRes = await ensureInviterIfMissing(gid, uid);
      if (!ensureRes.ok) {
        await safeReplyOrPush(replyToken, gid, ensureRes.message);
        return null;
      }

      if (!isAuthorizedOperator(gid, uid)) {
        /*
          非授權者按按鈕時保持靜默。

          先前會回「你沒有權限操作此群組設定」，但選單是全群組看得到的，
          好奇按一下的人不少，訊息就一直在群組裡洗版。
          按了沒反應本身就足以表達「這不是給你用的」。
        */
        console.log("🔒 非授權者操作，已略過：", { gid, uid });
        return null;
      }

      const code = data.get("code");

      if (code === "cancel") {
        groupLang.set(gid, new Set());
        await saveLangForGroup(gid);
        await safeReplyOrPush(replyToken, gid, i18n["zh-TW"].langCanceled);
        return null;
      }

      if (!SUPPORTED_LANGS[code]) return null;

      const set = groupLang.get(gid) || new Set();
      if (set.has(code)) {
        set.delete(code);
      } else {
        set.add(code);
      }
      groupLang.set(gid, set);
      await saveLangForGroup(gid);

      const selectedLabels = [...set].map(c => SUPPORTED_LANGS[c]).join("、");
      const msg = set.size > 0
        ? i18n["zh-TW"].langSelected.replace("{langs}", selectedLabels)
        : i18n["zh-TW"].langCanceled;

      await safeReplyOrPush(replyToken, gid, msg);
      return null;
    }

    if (action === "show_industry_menu") {
      const ensureRes = await ensureInviterIfMissing(gid, uid);
      if (!ensureRes.ok) {
        await safeReplyOrPush(replyToken, gid, ensureRes.message);
        return null;
      }

      if (!isAuthorizedOperator(gid, uid)) {
        /*
          非授權者按按鈕時保持靜默。

          先前會回「你沒有權限操作此群組設定」，但選單是全群組看得到的，
          好奇按一下的人不少，訊息就一直在群組裡洗版。
          按了沒反應本身就足以表達「這不是給你用的」。
        */
        console.log("🔒 非授權者操作，已略過：", { gid, uid });
        return null;
      }

      await loadIndustryMaster();
      await client.replyMessage(replyToken, buildIndustryMenu());
      return null;
    }

    if (action === "set_industry") {
      const ensureRes = await ensureInviterIfMissing(gid, uid);
      if (!ensureRes.ok) {
        await safeReplyOrPush(replyToken, gid, ensureRes.message);
        return null;
      }

      if (!isAuthorizedOperator(gid, uid)) {
        /*
          非授權者按按鈕時保持靜默。

          先前會回「你沒有權限操作此群組設定」，但選單是全群組看得到的，
          好奇按一下的人不少，訊息就一直在群組裡洗版。
          按了沒反應本身就足以表達「這不是給你用的」。
        */
        console.log("🔒 非授權者操作，已略過：", { gid, uid });
        return null;
      }

      const industry = decodeURIComponent(data.get("industry") || "").trim();

      if (!industry) {
        groupIndustry.delete(gid);
        await saveIndustryForGroup(gid);
        await safeReplyOrPush(replyToken, gid, i18n["zh-TW"].industryCleared);
        return null;
      }

      await loadIndustryMaster();
      if (!isValidIndustry(industry)) {
        await safeReplyOrPush(replyToken, gid, i18n["zh-TW"].invalidIndustry);
        return null;
      }

      groupIndustry.set(gid, industry);
      await saveIndustryForGroup(gid);
      await safeReplyOrPush(replyToken, gid, i18n["zh-TW"].industrySet.replace("{industry}", industry));
      return null;
    }
  }

  // 語音訊息：轉錄後走同一條翻譯管線
  if (
    event.type === "message" &&
    event.message?.type === "audio" &&
    gid && uid
  ) {
    return handleAudioMessage(event, gid, uid, replyToken);
  }

  /*
    圖片：只有行程群組才處理，而且只拿來讀機票。
    翻譯群組貼圖一律照舊忽略 —— 那邊圖量大，而且跟行程無關，
    每張都送去辨識只是在燒錢。
  */
  if (
    event.type === "message" &&
    event.message?.type === "image" &&
    gid && isScheduleGroup(gid)
  ) {
    return handleTicketImage({ gid, replyToken, messageId: event.message.id });
  }

  // PDF 檔（電子機票常用 PDF 傳）：跟機票圖同一套，檔名拿來找是誰的票
  if (
    event.type === "message" &&
    event.message?.type === "file" &&
    /\.pdf$/i.test(event.message.fileName || "") &&
    gid && isScheduleGroup(gid)
  ) {
    if (Number(event.message.fileSize || 0) > TICKET_MAX_BYTES) {
      console.log(`📄 ${event.message.fileName} 太大（${event.message.fileSize} bytes），略過`);
      return null;
    }
    return handleTicketImage({ gid, replyToken, messageId: event.message.id, pdfName: event.message.fileName });
  }

  /*
    其餘非文字訊息一律忽略。
    貼圖、圖片、影片、檔案、位置 —— 這些型別本來就不會走到
    下面的文字處理，但明寫出來比較不會讓人誤以為漏掉了，
    也方便日後要針對某個型別做事時知道該加在哪。
  */
  if (
    event.type === "message" &&
    event.message?.type &&
    event.message.type !== "text"
  ) {
    return null;
  }

  if (event.type === "message" && event.message?.type === "text" && gid && uid) {
    const rawText = event.message.text || "";

    /*
      !綁定 —— 只把群組綁到授權者身上，不發選單。

      !設定 會送一張 Flex 選單，而 LINE 是按收訊人數計費的，
      14 人的群組跳一次選單就扣 14 則額度。但多數時候真正需要的只是「綁定」：
      額度要算到正確的訂閱者身上、群組要出現在後台，語言在後台設定就好。

      這支指令只回一行文字，而且走 replyToken —— 官方文件明載 reply 不計費，
      所以整個綁定流程是 0 則額度。

      不做 isAuthorizedOperator 檢查：這支指令存在的目的就是「還沒有人綁定時
      讓第一個人綁上去」，檢查授權者等於永遠不可能綁定。真正的限制在
      ensureInviterIfMissing 裡（封鎖群組、maxGroups 上限都會擋）。
    */
    if (rawText.trim() === "!綁定") {
      const ensureRes = await ensureInviterIfMissing(gid, uid);

      if (!ensureRes.ok) {
        await safeReplyOrPush(replyToken, gid, ensureRes.message);
        return null;
      }

      const boundTo = ensureRes.inviter;
      const name = (await getGroupMemberDisplayName(gid, boundTo)) || boundTo;
      const template = ensureRes.alreadyBound
        ? i18n["zh-TW"].bindAlready
        : i18n["zh-TW"].bindOk;

      console.log(
        ensureRes.alreadyBound ? "🔗 查詢綁定：" : "🔗 完成綁定：",
        { gid, inviter: boundTo }
      );
      await safeReplyOrPush(replyToken, gid, template.replace("{name}", name));
      return null;
    }

    if (rawText.trim() === "!設定") {
      const ensureRes = await ensureInviterIfMissing(gid, uid);
      if (!ensureRes.ok) {
        await safeReplyOrPush(replyToken, gid, ensureRes.message);
        return null;
      }

      if (!isAuthorizedOperator(gid, uid)) {
        /*
          非授權者按按鈕時保持靜默。

          先前會回「你沒有權限操作此群組設定」，但選單是全群組看得到的，
          好奇按一下的人不少，訊息就一直在群組裡洗版。
          按了沒反應本身就足以表達「這不是給你用的」。
        */
        console.log("🔒 非授權者操作，已略過：", { gid, uid });
        return null;
      }

      await sendMenu(gid, { replyToken });
      return null;
    }

    const propagandaMatch = rawText.trim().match(/^!文宣\s+(\d{4}-\d{2}-\d{2})$/);
    if (propagandaMatch) {
      const dateStr = propagandaMatch[1];
      const langSet = groupLang.get(gid) || new Set();

      if (langSet.size === 0) {
        await safeReplyOrPush(replyToken, gid, i18n["zh-TW"].noLanguageSetting);
        return null;
      }

      /*
        不先回「請稍候」—— reply token 只能用一次，要留給圖片。
        以前圖片一張一張用 push 送，每張都扣「群組人數」那麼多的額度。
        現在抓好之後一次 reply：一則說明＋最多 4 張圖（一次 reply 最多 5 則）。
      */
      const imgs = await fetchImageUrlsByDate(gid, dateStr);
      if (!imgs.length) {
        await safeReplyOrPush(replyToken, gid, i18n["zh-TW"].propagandaNotFound);
        return null;
      }
      const shown = imgs.slice(0, 4);
      const head = `📢 ${dateStr} 的文宣圖片` + (imgs.length > shown.length ? `（共 ${imgs.length} 張，這裡先放 ${shown.length} 張）` : "");
      try {
        await client.replyMessage(replyToken, [
          { type: "text", text: head },
          ...shown.map(url => ({ type: "image", originalContentUrl: url, previewImageUrl: url }))
        ]);
      } catch (e) {
        console.error("文宣圖片 reply 失敗（不改用 push）:", e.response?.data || e.message);
      }
      return null;
    }

    /*
      !彙整 —— 手動提早列出行程（卡片）。!彙整 分類／!彙整 人 換排法，!彙整 文字 拿可以複製的文字版。

      只在行程群組有效，其他群組保持安靜（跟其他指令在錯的場合一樣），
      而且必須排在下面那行「! 開頭就 return」之前 —— 排在後面的話
      指令會被那行吃掉，永遠進不到這裡。
    */
    const digestCmd = rawText.trim().match(/^!彙整\s*(分類|人|文字)?$/);
    if (digestCmd) {
      if (!isScheduleGroup(gid)) return null;
      return sendDigestOnDemand({
        gid,
        replyToken,
        view: digestCmd[1] || "date"
      });
    }

    /*
      !通知書 黎青松 LE THANH TUNG

      和 !彙整 一樣，必須排在下面那行「! 開頭就 return」之前。
    */
    const noticeCmd = rawText.trim().match(/^!通知書\s*(.*)$/s);
    if (noticeCmd) {
      if (!NOTICE_ENABLED || !isScheduleGroup(gid)) return null;
      return handleNoticeCommand({ gid, replyToken, rest: noticeCmd[1] });
    }

    // !公司 西莉拉 大成柳營肉廠 —— 同一個人記在不同公司寫法底下時，人來決定是哪一家（見 handleCompanyCommand）
    const companyCmd = rawText.trim().match(/^!公司\s*(.*)$/s);
    if (companyCmd) {
      if (!isScheduleGroup(gid)) return null;
      return handleCompanyCommand({ gid, replyToken, rest: companyCmd[1] });
    }

    if (rawText.trim().startsWith("!")) return null;

    /*
      LINE 的顏文字（sticon）不是以 sticker 型別送出，而是變成純文字
      「(tearing Cony)」這種英文名稱，所以上面的 type !== "text" 擋不到，
      會被當成一般訊息翻譯，群組就收到「🇹🇼：（撕裂的康妮）」。

      判斷條件刻意收得很窄 —— 整則訊息必須「只由括號片段構成」，
      而且括號裡只能是拉丁字母／數字，還要有連續兩個以上的英文字母。
      工廠群組常見的括號訊息因此都不受影響：
        （急件）          括號內是中文           → 照常翻譯
        (直接收費)         同上                  → 照常翻譯
        (A4518)、(2m)     沒有連續兩個英文字母    → 照常翻譯
        「...0963-174900 (直接收費)」整句有其他內容 → 照常翻譯

      混在句子裡的顏文字（「(tearing Cony) 明天加班取消」）不剔除，
      只是照原樣送去翻 —— 動手改掉使用者原文的風險比留著高。
    */
    if (isStickerOnlyText(rawText)) {
      console.log("🙂 顏文字訊息，略過翻譯：", rawText.trim());
      return null;
    }

    /*
      純粹的 OK 類回應不翻譯（判定規則見 isUniversalAck 的說明）。

      跟顏文字一樣擋在這裡 —— 在 dispatchTranslation 之前，
      所以不會呼叫 OpenAI、也不會扣額度。
      設 SKIP_ACK_MESSAGES=false 可以關掉，回到每則都翻的行為。

      語音訊息的逐字稿刻意不在此範圍：走到那裡轉寫費用已經花掉了，
      而且逐字稿本身就是使用者要看的東西。
    */
    if (SKIP_ACK_MESSAGES && isUniversalAck(rawText)) {
      console.log("👌 OK 類回應，略過翻譯：", rawText.trim());
      return null;
    }

    /*
      行程彙整群組（已綁定、但沒設翻譯語言）走另一條路。

      放在 dispatchTranslation 之前就 return，但兩者其實互斥 ——
      dispatchTranslation 開頭本來就會因為沒有語言設定而直接 return null。
      寫成明確的分流是為了讓人一眼看出這類群組走的是哪一條。
    */
    if (isScheduleGroup(gid)) {
      return handleScheduleMessage({
        gid,
        replyToken,
        text: rawText,
        messageId: event.message.id,
        // 用 LINE 的「回覆」引用某則訊息時才有；拿來對「回覆旅行社報價打已開票」
        quotedMessageId: event.message.quotedMessageId || null,
        // 被 @ 的人是群組成員，不能被當成工人記下來（見 mentionedNames）
        mentionees: event.message.mention?.mentionees || []
      });
    }

    return dispatchTranslation({
      gid, uid, replyToken,
      message: event.message,
      // webhook 的 message 物件直接帶 quoteToken，不需額外呼叫 API
      quoteToken: event.message.quoteToken || null,
      eventTime: Number(event.timestamp) || Date.now()
    });
  }

  return null;
}
// === PING 伺服器 ===
// PING_URL 未設定時原本每 10 分鐘就會丟一次例外，這裡直接跳過
if (process.env.PING_URL) {
  setInterval(() => {
    try {
      https.get(process.env.PING_URL, r => console.log("📡 PING", r.statusCode))
        .on("error", e => console.error("PING 失敗:", e.message));
    } catch (e) {
      console.error("PING 失敗:", e.message);
    }
  }, 10 * 60 * 1000).unref();
} else {
  console.warn("⚠️ 未設定 PING_URL，略過保活 ping");
}

process.on("unhandledRejection", reason => {
  console.error("❌ unhandledRejection:", reason);
});

process.on("uncaughtException", err => {
  console.error("❌ uncaughtException:", err);
});
// ✅ Step 4: 啟動時載入封鎖群組清單
Promise.all([
  loadLang(),
  loadInviter(),
  loadIndustry(),
  loadIndustryMaster(),
  loadJoinedGroups(),
  loadDeletedGroups(),
  loadGroupSchedules()
]).then(() => {
  const PORT = process.env.PORT || 3000;
  const server = app.listen(PORT, () => {
    console.log(`✅ Server running on port ${PORT}`);
  });

  const shutdown = signal => {
    console.log(`🛑 收到 ${signal}，準備關閉...`);
    server.close(() => {
      console.log("✅ HTTP server 已關閉");
      process.exit(0);
    });
    // 逾時仍未關閉就強制結束，避免卡住部署流程
    setTimeout(() => process.exit(1), 10000).unref();
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}).catch(e => {
  console.error("❌ 初始化失敗:", e);
  process.exit(1);
});
