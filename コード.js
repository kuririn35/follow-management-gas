/*******************************************************
 * フォロー管理（担当者別カレンダー登録・重複防止・マルチシート）
 * 【最適化版 2026-04 + Chatwork通知対応】
 *
 * 主な最適化:
 * - カレンダーオブジェクトのキャッシュ（getCalendarByIdを1回/カレンダー）
 * - 担当者マスタのキャッシュ（実行中1回のみ読込）
 * - 日次入替モードでは重複削除をスキップ（掃除済みで不要）
 * - 削除済みイベントをセッション内で記録し、同一イベント再処理を防止
 * - getEvents()の呼び出し回数を最小化（全体で1カレンダーあたり1回）
 *
 * 通知機能:
 * - エラー時のみメール & Chatwork通知
 * - Chatwork設定はスクリプトプロパティ管理（CHATWORK_API_TOKEN / CHATWORK_ROOM_ID）
 *******************************************************/

/**********************
 * 全体設定（デフォルト）
 **********************/
const CONFIG = {
  sheetName: '経過日',
  rangeA1: 'A2:H',

  scriptName: '経過日メール',

  notifyDays: 30,

  recipientEmail: 'info@souzoku-isan.net',
  calendarId: 'info.curia.design@gmail.com',

  followUpDays: 25,

  timezone: Session.getScriptTimeZone(),

  assigneeSheetName: '担当者',
  assigneeRangeA1: 'A2:B',

  unassignedLabel: '（未割当）',
  unassignedPolicy: 'default',

  descrTag: '（自動登録）最終連絡からのフォロー案件',

  rebuildSearchMonths: 3,
  dedupSearchMonths: 3,

  reportEmail: 'info.curia.design@gmail.com',
  reportOnErrorOnly: true,
};

const SOURCES = [
  {
    name: 'default',
    sheetName: '経過日',
    rangeA1: 'A2:H',
  },
  {
    name: 'noTax',
    sheetName: '経過日（税なし）',
    rangeA1: 'A2:H',
  },
];

/* =====================================================
 * 実行セッション（キャッシュ置き場）
 *  - 1回の実行中だけ保持。runXxx の先頭で初期化。
 * =================================================== */
let SESSION_ = null;

function initSession_() {
  SESSION_ = {
    calendarCache: new Map(), // calId -> CalendarApp.Calendar
    assigneeMap: null, // 担当者名 -> calId
    sweptCalendars: new Set(), // この実行で deleteManagedEventsInWindowAll_ 済みのcalId
    skipDedup: false, // 掃除済みなら重複削除をスキップ
  };
}

function endSession_() {
  SESSION_ = null;
}

// キャッシュ付きでカレンダー取得
function getCalendar_(calId) {
  if (!SESSION_) initSession_();
  const key = calId ? String(calId).trim() : '__default__';
  if (SESSION_.calendarCache.has(key)) return SESSION_.calendarCache.get(key);
  let cal = null;
  try {
    cal = calId ? CalendarApp.getCalendarById(String(calId).trim()) : CalendarApp.getDefaultCalendar();
  } catch (e) {
    Logger.log(`❌ カレンダー取得失敗: ${calId} / ${e.message}`);
    cal = null;
  }
  SESSION_.calendarCache.set(key, cal);
  return cal;
}

/* =====================================================
 * エントリポイント（単一シート）
 * =================================================== */
function runEmailNotifications() {
  initSession_();
  try {
    const rows = getTargetRows_();
    const emails = rows.map(buildEmailPayload_).filter(Boolean);
    const er = sendEmails_(emails);
    Logger.log(`📧 メール送信: ${er.sent}件`);
  } finally {
    endSession_();
  }
}

function runCalendarRegistrations() {
  initSession_();
  try {
    const rows = getAllRowsForCalendar_();
    const events = rows.map(buildCalendarPayload_).filter(Boolean);
    const res = createCalendarEvents_(events);
    Logger.log(`🗓 作成: ${res.created}件 / 重複削除: ${res.dedupRemoved}件`);
  } finally {
    endSession_();
  }
}

function runAll() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    Logger.log('他の実行中のためスキップ');
    return;
  }
  initSession_();
  try {
    deleteManagedEventsInWindowAll_();
    SESSION_.skipDedup = true; // 掃除済みなので重複削除は不要
    const events = getAllRowsForCalendar_().map(buildCalendarPayload_).filter(Boolean);
    createCalendarEvents_(events);
    const emails = getTargetRows_().map(buildEmailPayload_).filter(Boolean);
    sendEmails_(emails);
  } finally {
    endSession_();
    lock.releaseLock();
  }
}

function runDailyRebuild() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    Logger.log('他の実行中のためスキップ');
    return;
  }
  initSession_();
  try {
    deleteManagedEventsInWindowAll_();
    SESSION_.skipDedup = true;
    const events = getAllRowsForCalendar_().map(buildCalendarPayload_).filter(Boolean);
    createCalendarEvents_(events);
  } finally {
    endSession_();
    lock.releaseLock();
  }
}

/* =====================================================
 * エントリポイント（マルチシート）
 * =================================================== */
function runAllMulti() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    Logger.log('他の実行中のためスキップ');
    return;
  }
  initSession_();
  try {
    deleteManagedEventsInWindowAll_();
    SESSION_.skipDedup = true;
    SOURCES.forEach((src) =>
      withConfig_(src, () => {
        const events = getAllRowsForCalendar_().map(buildCalendarPayload_).filter(Boolean);
        createCalendarEvents_(events);
      })
    );
    SOURCES.forEach((src) =>
      withConfig_(src, () => {
        const emails = getTargetRows_().map(buildEmailPayload_).filter(Boolean);
        sendEmails_(emails);
      })
    );
  } finally {
    endSession_();
    lock.releaseLock();
  }
}

function runDailyRebuildMulti() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    Logger.log('他の実行中のためスキップ');
    return;
  }
  initSession_();
  try {
    deleteManagedEventsInWindowAll_();
    SESSION_.skipDedup = true;
    SOURCES.forEach((src) =>
      withConfig_(src, () => {
        const events = getAllRowsForCalendar_().map(buildCalendarPayload_).filter(Boolean);
        createCalendarEvents_(events);
      })
    );
  } finally {
    endSession_();
    lock.releaseLock();
  }
}

function runEmailNotificationsMulti() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    Logger.log('他の実行中のためスキップ');
    return;
  }
  initSession_();
  try {
    SOURCES.forEach((src) =>
      withConfig_(src, () => {
        const emails = getTargetRows_().map(buildEmailPayload_).filter(Boolean);
        sendEmails_(emails);
      })
    );
  } finally {
    endSession_();
    lock.releaseLock();
  }
}

/* =====================================================
 * レポート付きエントリ
 * =================================================== */
function runAllMultiReport() {
  _runWithReport_('runAllMulti', () => {
    const swept = deleteManagedEventsInWindowAll_();
    SESSION_.skipDedup = true;
    const perSheet = [];
    let totals = { created: 0, dedupRemoved: swept, emails: 0 };
    let byAssignee = {};

    SOURCES.forEach((src) =>
      withConfig_(src, () => {
        const events = getAllRowsForCalendar_().map(buildCalendarPayload_).filter(Boolean);
        const res = createCalendarEvents_(events);
        totals.created += res.created;
        totals.dedupRemoved += res.dedupRemoved;
        _mergeAssigneeStat_(byAssignee, res.perAssignee);
        perSheet.push({
          sheetName: src.sheetName,
          eventsCreated: res.created,
          dedupRemoved: res.dedupRemoved,
          emailsSent: 0,
          note: `予定候補 ${events.length} 件`,
        });
      })
    );

    SOURCES.forEach((src, idx) =>
      withConfig_(src, () => {
        const emails = getTargetRows_().map(buildEmailPayload_).filter(Boolean);
        const er = sendEmails_(emails);
        totals.emails += er.sent;
        _mergeAssigneeStat_(byAssignee, er.perAssignee);
        perSheet[idx].emailsSent = er.sent;
      })
    );

    return { totals, perSheet, byAssignee, notes: [`期間内掃除: ${swept}件`] };
  });
}

function runDailyRebuildMultiReport() {
  _runWithReport_('カレンダーのみ（日次入替）', () => {
    const swept = deleteManagedEventsInWindowAll_();
    SESSION_.skipDedup = true;
    const perSheet = [];
    let totals = { created: 0, dedupRemoved: swept, emails: 0 };
    let byAssignee = {};

    SOURCES.forEach((src) =>
      withConfig_(src, () => {
        const events = getAllRowsForCalendar_().map(buildCalendarPayload_).filter(Boolean);
        const res = createCalendarEvents_(events);
        totals.created += res.created;
        totals.dedupRemoved += res.dedupRemoved;
        _mergeAssigneeStat_(byAssignee, res.perAssignee);
        perSheet.push({
          sheetName: src.sheetName,
          eventsCreated: res.created,
          dedupRemoved: res.dedupRemoved,
          emailsSent: 0,
          note: `予定候補 ${events.length} 件`,
        });
      })
    );

    return { totals, perSheet, byAssignee, notes: [`期間内掃除: ${swept}件`] };
  });
}

function runEmailNotificationsMultiReport() {
  _runWithReport_('メールのみ', () => {
    const perSheet = [];
    let totals = { created: 0, dedupRemoved: 0, emails: 0 };
    let byAssignee = {};

    SOURCES.forEach((src) =>
      withConfig_(src, () => {
        const emails = getTargetRows_().map(buildEmailPayload_).filter(Boolean);
        const er = sendEmails_(emails);
        totals.emails += er.sent;
        _mergeAssigneeStat_(byAssignee, er.perAssignee);
        perSheet.push({
          sheetName: src.sheetName,
          eventsCreated: 0,
          dedupRemoved: 0,
          emailsSent: er.sent,
          note: `候補 ${emails.length} 通`,
        });
      })
    );

    return { totals, perSheet, byAssignee, notes: [] };
  });
}

function _runWithReport_(title, fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    Logger.log('他の実行中のためスキップ');
    return;
  }
  initSession_();

  const summary = {
    title,
    startedAt: new Date(),
    finishedAt: null,
    durationMs: 0,
    totalCreated: 0,
    totalRemoved: 0,
    totalEmails: 0,
    errorCount: 0,
    perSheet: [],
    errors: [],
    notes: [],
    byAssignee: {},
  };

  try {
    const r = fn();
    if (r) {
      summary.totalCreated = r.totals.created || 0;
      summary.totalRemoved = r.totals.dedupRemoved || 0;
      summary.totalEmails = r.totals.emails || 0;
      summary.perSheet = r.perSheet || [];
      summary.byAssignee = r.byAssignee || {};
      summary.notes = r.notes || [];
    }
  } catch (e) {
    summary.errorCount++;
    summary.errors.push(e.stack || e.message || String(e));
  } finally {
    summary.finishedAt = new Date();
    summary.durationMs = summary.finishedAt - summary.startedAt;
    // メールレポート（エラー時のみ or 常時）
    if (!CONFIG.reportOnErrorOnly || summary.errorCount > 0) {
      _sendRunReport_(summary);
    }
    // Chatwork通知（エラー時のみ）
    if (summary.errorCount > 0) {
      _sendChatworkNotification_(summary);
    }
    endSession_();
    lock.releaseLock();
  }
}

/* =====================================================
 * データ取得
 * =================================================== */
// 担当者マスタ：キャッシュ付き
function getAssigneeCalendarMap_() {
  if (SESSION_ && SESSION_.assigneeMap) return SESSION_.assigneeMap;

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(CONFIG.assigneeSheetName || '担当者');
  const map = new Map();
  if (!sheet) {
    Logger.log(`⚠️ 担当者シート '${CONFIG.assigneeSheetName}' が見つかりません。既定カレンダーを使用します。`);
  } else {
    const values = sheet.getRange(CONFIG.assigneeRangeA1 || 'A2:B').getValues();
    for (const [name, calId] of values) {
      if (!name || !calId) continue;
      map.set(String(name).trim(), String(calId).trim());
    }
  }
  if (SESSION_) SESSION_.assigneeMap = map;
  return map;
}

function readRowsCommon_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(CONFIG.sheetName);
  if (!sheet) {
    Logger.log(`❌ シート '${CONFIG.sheetName}' が見つかりません。`);
    return { rows: [] };
  }

  const values = sheet.getRange(CONFIG.rangeA1).getValues();
  const today = new Date();
  const assigneeMap = getAssigneeCalendarMap_();

  const rows = [];
  for (let i = 0; i < values.length; i++) {
    const [assigneeName, name, nameirai, phoneRaw, emailRaw, daysPassed, remarks, specialNumber] = values[i];
    if (!assigneeName && !name && !nameirai && !phoneRaw && !emailRaw && !daysPassed && !remarks && !specialNumber)
      continue;
    if (remarks === 'ｘ') continue;

    const phoneDate = toDate_(phoneRaw);
    const emailDate = toDate_(emailRaw);

    let latestDate = today,
      contact = '';
    if (phoneDate && emailDate) {
      latestDate = new Date(Math.max(phoneDate, emailDate));
      contact = '電話およびメール';
    } else if (phoneDate) {
      latestDate = phoneDate;
      contact = '電話';
    } else if (emailDate) {
      latestDate = emailDate;
      contact = 'メール';
    } else {
      latestDate = null;
      contact = '（記録なし）';
    }

    const assignee = (assigneeName || '').toString().trim();
    const calendarIdForAssignee = assigneeMap.get(assignee) || null;

    rows.push({
      rowNumber: i + 2,
      assignee,
      calendarIdForAssignee,
      name,
      nameirai,
      phoneDate,
      emailDate,
      daysPassed,
      remarks,
      specialNumber,
      contact,
      latestDate,
      shouldNotify: Number(daysPassed) >= Number(CONFIG.notifyDays),
    });
  }
  return { rows };
}

function getTargetRows_() {
  const { rows } = readRowsCommon_();
  return rows.filter((r) => r.shouldNotify);
}

function getAllRowsForCalendar_() {
  const { rows } = readRowsCommon_();
  return rows;
}

/* =====================================================
 * ペイロード生成
 * =================================================== */
function buildEmailPayload_(row) {
  const assigneeRaw = (row.assignee || '').toString().trim();
  const isUnassigned = !assigneeRaw || assigneeRaw === CONFIG.unassignedLabel;
  const assigneeForSubject = isUnassigned ? '' : assigneeRaw;
  const assigneeForCount = isUnassigned ? CONFIG.unassignedLabel : assigneeRaw;

  const subjectHead = assigneeForSubject ? `【要確認　${assigneeForSubject}】` : '【要確認】';
  const subject = `${subjectHead}${row.name}様 ${row.daysPassed}日経過`;

  const lastDateStr =
    row.latestDate instanceof Date ? Utilities.formatDate(row.latestDate, CONFIG.timezone, 'yyyy年MM月dd日') : 'N/A';

  const body =
    `最終連絡日から${CONFIG.notifyDays}日を超えています。フォローをお願いします。\n\n` +
    `案件: ${row.name}様\n` +
    (isUnassigned ? '' : `担当: ${assigneeRaw}\n`) +
    `連絡方法: ${row.contact}\n` +
    `最終連絡日: ${lastDateStr}\n` +
    `経過日数: ${row.daysPassed}日\n\n` +
    'よろしくお願いいたします。';

  return {
    to: CONFIG.recipientEmail,
    subject,
    body,
    rowNumber: row.rowNumber,
    assignee: assigneeForCount,
  };
}

function buildCalendarPayload_(row) {
  if (!(row.latestDate instanceof Date)) return null;

  const followDate = addDaysSafe_(row.latestDate, CONFIG.followUpDays);
  if (!(followDate instanceof Date)) return null;

  const title = `【要連絡】${row.name}様 - 連絡から${row.daysPassed}日経過 [AF]`;

  const lastDateStr = Utilities.formatDate(row.latestDate, CONFIG.timezone, 'yyyy年MM月dd日');
  const followDateStr = Utilities.formatDate(followDate, CONFIG.timezone, 'yyyy年MM月dd日');

  return {
    title,
    date: followDate,
    description:
      `${CONFIG.descrTag}\n\n` +
      `担当: ${row.assignee || '（未設定）'}\n` +
      `名前: ${row.name}様\n` +
      `連絡方法: ${row.contact}\n` +
      `最終連絡日: ${lastDateStr}\n` +
      `フォロー予定日（${CONFIG.followUpDays}日後）: ${followDateStr}\n` +
      `経過日数: ${row.daysPassed}日\n` +
      `管理番号: ${row.specialNumber || ''}\n` +
      `出典: Googleスプレッドシート「${CONFIG.sheetName}」 行: ${row.rowNumber}`,
    location: `Googleスプレッドシート「${CONFIG.sheetName}」`,
    rowNumber: row.rowNumber,
    calendarId: row.calendarIdForAssignee,
    assignee: (row.assignee || CONFIG.unassignedLabel).toString().trim(),
  };
}

/* =====================================================
 * メンテナンス（掃除・判定）
 * =================================================== */
function isManagedTitle_(title) {
  const s = String(title || '').trim();
  const re = /^(?:\[[A-Z\-]+\]\s*)?【(?:要連絡|フォロー必要)】.+?様?(?:\s*-\s*連絡から\d+日経過)?(?:\s*\[[A-Z\-]+\])?$/;
  return re.test(s);
}

function isManagedByScript_(ev) {
  const title = (ev.getTitle() || '').trim();
  const descr = (ev.getDescription() || '').trim();
  if (CONFIG.descrTag && descr.includes(CONFIG.descrTag)) return true;
  return isManagedTitle_(title);
}

function getAllManagedCalendarIds_() {
  const ids = new Set();
  if (CONFIG.calendarId) ids.add(String(CONFIG.calendarId).trim());
  const map = getAssigneeCalendarMap_();
  map.forEach((calId) => {
    if (calId) ids.add(String(calId).trim());
  });
  return Array.from(ids);
}

// 期間内掃除：全カレンダーの管理対象を一括削除
// 処理済みカレンダーIDを SESSION_.sweptCalendars に記録
function deleteManagedEventsInWindowAll_() {
  const months = Number(CONFIG.rebuildSearchMonths) || 12;
  const now = new Date();
  const start = new Date(now);
  start.setMonth(start.getMonth() - months);
  start.setHours(0, 0, 0, 0);
  const end = new Date(now);
  end.setMonth(end.getMonth() + months);
  end.setHours(23, 59, 59, 999);

  const ids = getAllManagedCalendarIds_();
  let total = 0;

  ids.forEach((id) => {
    const cal = getCalendar_(id);
    if (!cal) {
      Logger.log(`❌ カレンダー未取得: ${id}`);
      return;
    }

    let removed = 0;
    const events = cal.getEvents(start, end);
    events.forEach((ev) => {
      if (isManagedByScript_(ev)) {
        try {
          ev.deleteEvent();
          removed++;
        } catch (e) {
          Logger.log(`⚠️ 削除失敗 @${cal.getName()}: ${e.message}`);
        }
      }
    });
    Logger.log(`🧹 削除 @${cal.getName()}: ${removed}件`);
    total += removed;
    if (SESSION_) SESSION_.sweptCalendars.add(String(id).trim());
  });

  Logger.log(`🧹 合計削除: ${total}件 / カレンダー数: ${ids.length}`);
  return total;
}

/* =====================================================
 * 登録処理（最適化版）
 *  - skipDedup=true なら重複削除スキップ
 *  - そうでない場合も、カレンダー単位で既存イベントを1回だけ取得しメモリでインデックス化
 * =================================================== */
function coreKeyFromTitle_(title) {
  let s = String(title || '').trim();
  s = s.replace(/\s*\[[A-Z\-]+\]\s*$/, '').trim();
  const idx = s.indexOf(' - 連絡から');
  if (idx >= 0) s = s.slice(0, idx);
  return s.trim();
}

// カレンダーごとの既存イベントインデックス（title prefix -> [events]）
function buildExistingEventIndex_(cal, baseDate) {
  const months = Number(CONFIG.dedupSearchMonths) || 12;
  const start = new Date(baseDate || new Date());
  start.setMonth(start.getMonth() - months);
  start.setHours(0, 0, 0, 0);
  const end = new Date(baseDate || new Date());
  end.setMonth(end.getMonth() + months);
  end.setHours(23, 59, 59, 999);

  const index = { events: cal.getEvents(start, end) };
  return index;
}

function createCalendarEvents_(events) {
  if (!SESSION_) initSession_();
  const tz = CONFIG.timezone || Session.getScriptTimeZone();
  let created = 0;
  let dedupRemovedTotal = 0;
  const perAssignee = {};

  // カレンダー単位の既存イベントインデックスキャッシュ（重複削除に使う）
  // key: calId文字列 -> { events: Event[] }
  const existingIndexCache = new Map();

  events.forEach((e) => {
    try {
      const calId = e.calendarId || CONFIG.calendarId;
      const cal = getCalendar_(calId);
      if (!cal) {
        Logger.log(`❌ カレンダー未取得: ${calId}（行${e.rowNumber}）`);
        return;
      }

      const key = e.assignee || CONFIG.unassignedLabel;
      const cur = perAssignee[key] || { created: 0, dedupRemoved: 0, emails: 0 };

      const coreKey = coreKeyFromTitle_(e.title);

      // 重複削除：skipDedup なら完全スキップ（掃除済み前提）
      if (!SESSION_.skipDedup && coreKey) {
        const calKey = String(calId || '__default__').trim();
        let idx = existingIndexCache.get(calKey);
        if (!idx) {
          idx = buildExistingEventIndex_(cal, e.date);
          existingIndexCache.set(calKey, idx);
        }
        // インデックスからマッチするものを削除し、削除済みはインデックスからも除去
        const remaining = [];
        let removed = 0;
        idx.events.forEach((ev) => {
          const t = String(ev.getTitle() || '').trim();
          if (t.startsWith(coreKey)) {
            try {
              ev.deleteEvent();
              removed++;
            } catch (err) {
              Logger.log(`⚠️ 削除失敗: ${t} / ${err.message}`);
              remaining.push(ev);
            }
          } else {
            remaining.push(ev);
          }
        });
        idx.events = remaining;
        dedupRemovedTotal += removed;
        cur.dedupRemoved += removed;
        if (removed > 0) Logger.log(`🧹 重複削除: "${coreKey}" ×${removed} @${cal.getName()}`);
      }

      const evt = cal.createAllDayEvent(e.title, e.date, {
        description: e.description,
        location: e.location,
      });
      Logger.log(
        `✅ 作成: 行${e.rowNumber} / ${evt.getTitle()} / ${Utilities.formatDate(evt.getAllDayStartDate(), tz, 'yyyy-MM-dd')} @${cal.getName()}`
      );
      created++;
      cur.created += 1;

      perAssignee[key] = cur;
    } catch (err) {
      Logger.log(`❌ カレンダー登録エラー（行${e.rowNumber}）: ${err.message}`);
    }
  });

  return { created, dedupRemoved: dedupRemovedTotal, perAssignee };
}

/* =====================================================
 * メール送信
 * =================================================== */
function sendEmails_(payloads) {
  let sent = 0;
  const perAssignee = {};

  payloads.forEach((p) => {
    try {
      MailApp.sendEmail(p.to, p.subject, p.body);
      sent++;
      const key = p.assignee || CONFIG.unassignedLabel;
      const cur = perAssignee[key] || { created: 0, dedupRemoved: 0, emails: 0 };
      cur.emails += 1;
      perAssignee[key] = cur;
    } catch (err) {
      Logger.log(`メール送信エラー（行${p.rowNumber}）: ${err.message}`);
    }
  });

  return { sent, perAssignee };
}

/* =====================================================
 * 共通ヘルパー
 * =================================================== */
function toDate_(value) {
  if (value instanceof Date) return value;
  if (typeof value === 'number') {
    const d = new Date((value - 25569) * 86400 * 1000);
    return isNaN(d.getTime()) ? null : d;
  }
  if (typeof value === 'string') {
    const s = value.trim();
    if (!s) return null;
    const jp = s.match(/^(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日$/);
    if (jp) {
      const y = +jp[1],
        m = +jp[2] - 1,
        d = +jp[3];
      const dt = new Date(y, m, d);
      return isNaN(dt.getTime()) ? null : dt;
    }
    const slash = s.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})$/);
    if (slash) {
      const y = +slash[1],
        m = +slash[2] - 1,
        d = +slash[3];
      const dt = new Date(y, m, d);
      return isNaN(dt.getTime()) ? null : dt;
    }
    const dt = new Date(s);
    return isNaN(dt.getTime()) ? null : dt;
  }
  return null;
}

function addDaysSafe_(date, days) {
  if (!(date instanceof Date)) return null;
  const t = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  t.setDate(t.getDate() + Number(days || 0));
  t.setHours(0, 0, 0, 0);
  return t;
}

function withConfig_(src, fn) {
  const backup = {
    sheetName: CONFIG.sheetName,
    rangeA1: CONFIG.rangeA1,
    recipientEmail: CONFIG.recipientEmail,
    calendarId: CONFIG.calendarId,
    notifyDays: CONFIG.notifyDays,
    followUpDays: CONFIG.followUpDays,
  };
  try {
    CONFIG.sheetName = src.sheetName ?? CONFIG.sheetName;
    CONFIG.rangeA1 = src.rangeA1 ?? CONFIG.rangeA1;
    CONFIG.recipientEmail = src.recipientEmail ?? CONFIG.recipientEmail;
    CONFIG.calendarId = src.calendarId ?? CONFIG.calendarId;
    CONFIG.notifyDays = src.notifyDays ?? CONFIG.notifyDays;
    CONFIG.followUpDays = src.followUpDays ?? CONFIG.followUpDays;
    return fn();
  } finally {
    Object.assign(CONFIG, backup);
  }
}

function _mergeAssigneeStat_(base, inc) {
  if (!inc) return;
  Object.keys(inc).forEach((k) => {
    const b = base[k] || { created: 0, dedupRemoved: 0, emails: 0 };
    b.created += inc[k].created || 0;
    b.dedupRemoved += inc[k].dedupRemoved || 0;
    b.emails += inc[k].emails || 0;
    base[k] = b;
  });
}

function _fmtDate_(d) {
  return Utilities.formatDate(d, CONFIG.timezone || Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm:ss');
}
function _escape_(s) {
  return String(s || '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  );
}

function _sendRunReport_(summary) {
  try {
    const started = _fmtDate_(summary.startedAt);
    const ended = _fmtDate_(summary.finishedAt);
    const durSec = Math.round(summary.durationMs / 1000);

    const rowsHtml = summary.perSheet
      .map(
        (s) => `
      <tr>
        <td>${_escape_(s.sheetName)}</td>
        <td style="text-align:right">${s.eventsCreated}</td>
        <td style="text-align:right">${s.dedupRemoved}</td>
        <td style="text-align:right">${s.emailsSent}</td>
        <td>${_escape_(s.note || '')}</td>
      </tr>`
      )
      .join('');

    const assignees = Object.keys(summary.byAssignee || {}).sort((a, b) => a.localeCompare(b, 'ja'));
    const byAssHtml = assignees
      .map((name) => {
        const st = summary.byAssignee[name] || {};
        return `<tr>
        <td>${_escape_(name)}</td>
        <td style="text-align:right">${st.created || 0}</td>
        <td style="text-align:right">${st.dedupRemoved || 0}</td>
        <td style="text-align:right">${st.emails || 0}</td>
      </tr>`;
      })
      .join('');

    const html = `
      <div style="font-family:system-ui,Arial,sans-serif">
        <h2>フォロー処理レポート${summary.title ? ' - ' + _escape_(summary.title) : ''}</h2>
        <p>
          <b>開始:</b> ${started}<br>
          <b>終了:</b> ${ended}<br>
          <b>所要:</b> ${durSec} 秒<br>
          <b>全体:</b> 作成 ${summary.totalCreated} / 削除 ${summary.totalRemoved} / メール ${summary.totalEmails} / エラー ${summary.errorCount}
        </p>

        <h3>シート別 集計</h3>
        <table border="1" cellspacing="0" cellpadding="6" style="border-collapse:collapse;min-width:520px">
          <thead style="background:#f6f6f6">
            <tr><th>シート</th><th>作成</th><th>重複削除</th><th>メール</th><th>メモ</th></tr>
          </thead>
          <tbody>${rowsHtml || '<tr><td colspan="5">(対象なし)</td></tr>'}</tbody>
        </table>

        <h3 style="margin-top:16px">担当者別 内訳</h3>
        <table border="1" cellspacing="0" cellpadding="6" style="border-collapse:collapse;min-width:520px">
          <thead style="background:#f6f6f6">
            <tr><th>担当</th><th>作成</th><th>重複削除</th><th>メール</th></tr>
          </thead>
          <tbody>${byAssHtml || '<tr><td colspan="4">(対象なし)</td></tr>'}</tbody>
        </table>

        ${
          summary.errors && summary.errors.length
            ? `
          <h3 style="margin-top:16px;color:#b00020">エラー詳細</h3>
          <ul>${summary.errors.map((e) => `<li>${_escape_(e)}</li>`).join('')}</ul>
        `
            : ''
        }

        ${
          summary.notes && summary.notes.length
            ? `
          <h3 style="margin-top:16px">注記</h3>
          <ul>${summary.notes.map((n) => `<li>${_escape_(n)}</li>`).join('')}</ul>
        `
            : ''
        }
      </div>
    `;

    MailApp.sendEmail({
      to: CONFIG.reportEmail,
      subject: `フォロー処理レポート${summary.title ? ' - ' + summary.title : ''} / ${started}`,
      htmlBody: html,
    });
  } catch (e) {
    Logger.log('❌ レポート送信失敗: ' + e.message);
  }
}

/* =====================================================
 * Chatwork通知（エラー時のみ）
 *   事前設定:
 *     スクリプトプロパティに以下2件を登録
 *       - CHATWORK_API_TOKEN : ChatworkのAPIトークン
 *       - CHATWORK_ROOM_ID   : 通知先ルームID（URL末尾の数字）
 * =================================================== */
function _sendChatworkNotification_(summary) {
  try {
    const props = PropertiesService.getScriptProperties();
    const token = props.getProperty('CHATWORK_API_TOKEN');
    const roomId = props.getProperty('CHATWORK_ROOM_ID');

    if (!token || !roomId) {
      Logger.log('⚠️ Chatwork設定なし（CHATWORK_API_TOKEN / CHATWORK_ROOM_ID）。スキップします。');
      return;
    }

    const started = _fmtDate_(summary.startedAt);
    const durSec = Math.round(summary.durationMs / 1000);

    // エラー詳細は最初の1件を最大500文字抜粋（Chatworkで見やすく）
    const firstError =
      summary.errors && summary.errors.length ? String(summary.errors[0]).substring(0, 500) : '（詳細なし）';

    const body =
      `[info][title]🚨 [${CONFIG.scriptName || 'GAS'}] フォロー処理エラー発生${summary.title ? ' - ' + summary.title : ''}[/title]` +
      `実行開始: ${started}\n` +
      `所要時間: ${durSec} 秒\n` +
      `エラー件数: ${summary.errorCount}\n` +
      `作成: ${summary.totalCreated} / 削除: ${summary.totalRemoved} / メール: ${summary.totalEmails}\n\n` +
      `【エラー詳細】\n${firstError}` +
      `[/info]`;

    const url = `https://api.chatwork.com/v2/rooms/${roomId}/messages`;
    const options = {
      method: 'post',
      headers: { 'X-ChatWorkToken': token },
      payload: {
        body: body,
        self_unread: '1', // 送信者自身にも未読マークを付ける
      },
      muteHttpExceptions: true,
    };

    const res = UrlFetchApp.fetch(url, options);
    const code = res.getResponseCode();
    if (code >= 200 && code < 300) {
      Logger.log(`✅ Chatwork通知送信: room=${roomId}`);
    } else {
      Logger.log(`⚠️ Chatwork通知失敗 (code=${code}): ${res.getContentText()}`);
    }
  } catch (e) {
    Logger.log('❌ Chatwork通知エラー: ' + e.message);
  }
}

// Chatwork通知テスト用（手動実行で動作確認可能）
function testChatworkNotification() {
  const dummySummary = {
    title: 'テスト通知',
    startedAt: new Date(),
    finishedAt: new Date(),
    durationMs: 1234,
    totalCreated: 5,
    totalRemoved: 3,
    totalEmails: 2,
    errorCount: 1,
    errors: ['これはテスト用のダミーエラーです。\nエラースタックトレースのサンプル行1\nサンプル行2'],
  };
  _sendChatworkNotification_(dummySummary);
  Logger.log('✅ テスト通知送信処理完了。Chatworkとログを確認してください。');
}

/* =====================================================
 * 補助ユーティリティ
 * =================================================== */
function setupAssigneeDropdown() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(CONFIG.sheetName);
  const master = ss.getSheetByName(CONFIG.assigneeSheetName || '担当者');
  if (!sheet) return Logger.log('❌ 経過日シートが見つかりません');
  if (!master) return Logger.log('❌ 担当者シートが見つかりません');

  const values = master.getRange(CONFIG.assigneeRangeA1 || 'A2:B').getValues();
  const namesSet = new Set();
  values.forEach(([name]) => {
    if (name) namesSet.add(String(name).trim());
  });

  const list = [CONFIG.unassignedLabel, ...Array.from(namesSet)];
  const rule = SpreadsheetApp.newDataValidation().requireValueInList(list, true).setAllowInvalid(false).build();

  const startRow = 2;
  const numRows = sheet.getMaxRows() - startRow + 1;
  sheet.getRange(startRow, 1, numRows, 1).setDataValidation(rule);

  Logger.log(`✅ 担当者プルダウンを設定（候補 ${list.length} 件）`);
}

// 初回整理用：年単位で分割スキャン（全期間一括は重すぎるため）
function purgeAllManagedEventsEverAllCalendars() {
  initSession_();
  try {
    const ids = getAllManagedCalendarIds_();
    const startYear = 2015; // 現実的な開始年に調整（2000は不要）
    const endYear = new Date().getFullYear() + 5; // 今年+5年まで
    let total = 0;

    ids.forEach((id) => {
      const cal = getCalendar_(id);
      if (!cal) {
        Logger.log(`❌ カレンダー未取得: ${id}`);
        return;
      }

      let removedThisCal = 0;
      for (let y = startYear; y <= endYear; y++) {
        const start = new Date(y, 0, 1, 0, 0, 0, 0);
        const end = new Date(y + 1, 0, 1, 0, 0, 0, 0);
        cal.getEvents(start, end).forEach((ev) => {
          if (isManagedByScript_(ev)) {
            try {
              ev.deleteEvent();
              removedThisCal++;
            } catch (e) {
              Logger.log(`⚠️ 削除失敗 @${cal.getName()}: ${e.message}`);
            }
          }
        });
      }
      Logger.log(`🧹 全期間削除 @${cal.getName()}: ${removedThisCal}件`);
      total += removedThisCal;
    });

    Logger.log(`✅ 合計削除: ${total}件 / カレンダー数: ${ids.length}`);
  } finally {
    endSession_();
  }
}
