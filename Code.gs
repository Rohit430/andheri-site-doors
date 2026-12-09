/**
 * Andheri Site (Doors) — Google Sheets Backend (Code.gs)
 *
 * Features:
 * 1. Fast reads via CacheService (~0.3-0.8s instead of 4-5s cold Sheet scans)
 *    - Chunked safely under 100KB UTF-8 limit + explicit old-cache invalidation
 * 2. 2-Stage Rotating Backup System (3 versions kept in Google Sheets):
 *    - AppState       -> Current ("New/edit")
 *    - Backup_Old     -> Previous version before latest edit ("Old")
 *    - Backup_Old_Old -> Version before Old ("Old Old")
 *    Rotation happens automatically BEFORE AppState is overwritten (and skips duplicate saves).
 * 3. Human-readable tables: DoorsLog, FloorsJodi (X01-X05 on Jodi floors), Subcontractors
 *
 * Setup: Extensions -> Apps Script -> Paste this -> Save -> Deploy -> Manage deployments -> Edit -> New version -> Deploy
 */

var CHUNK_SIZE = 45000;
var CACHE_KEY_PREFIX = 'andheri_state_v3_';
var CACHE_TTL_SEC = 21600; // 6 hours
var CACHE_CHUNK_CHARS = 30000; // Safe even for 100% 3-byte Hindi UTF-8 strings (< 90KB)
var PUSH_RELAY_URL = 'https://vish-push-relay.vish-contractors.workers.dev';
var PUSH_RELAY_SECRET = 'ww20NDHy_7HO7yi9sBeZT_h-1hKAhKCv';
var SITELEDGER_EXEC_URL = 'https://script.google.com/macros/s/AKfycbyaJ8GYSz9qPIpR4G_f0-h5ig6JfO4DdghQFkpuzGkgzaRd6pfd_fZbOvCUw8Y15Gx0/exec';
var NTFY_TOPIC = '';

function doGet(e) {
  var action = (e && e.parameter && e.parameter.action) ? String(e.parameter.action) : '';
  if (action !== 'backups' && action !== 'getBackup') {
    var cachedJson = readCachedStateJson();
    if (cachedJson) {
      var parsedCached = parseJsonSafe(cachedJson);
      if (parsedCached) {
        return sendOutput(e, { status: 'ok', cached: true, state: parsedCached });
      }
    }
  }

  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(15000);
    var ss = SpreadsheetApp.getActiveSpreadsheet();

    if (action === 'backups') {
      return sendOutput(e, {
        status: 'ok',
        backups: {
          newEdit: readBackupMeta(ss, 'AppState', 'New / Edit'),
          old: readBackupMeta(ss, 'Backup_Old', 'Old'),
          oldOld: readBackupMeta(ss, 'Backup_Old_Old', 'Old Old')
        }
      });
    }

    if (action === 'getBackup') {
      var slot = (e && e.parameter && e.parameter.slot) ? String(e.parameter.slot) : '';
      var tabName = slot === 'oldOld' ? 'Backup_Old_Old' : (slot === 'old' ? 'Backup_Old' : 'AppState');
      var rawSlot = readTabJson(ss, tabName);
      if (!rawSlot) return sendOutput(e, { status: 'empty', state: null });
      var parsedSlot = parseJsonSafe(rawSlot);
      if (!parsedSlot) return sendOutput(e, { status: 'error', message: 'Corrupt JSON in ' + tabName });
      return sendOutput(e, { status: 'ok', slot: slot || 'newEdit', state: parsedSlot });
    }

    var cachedAfterLock = readCachedStateJson();
    if (cachedAfterLock) {
      var parsedAfter = parseJsonSafe(cachedAfterLock);
      if (parsedAfter) {
        return sendOutput(e, { status: 'ok', cached: true, state: parsedAfter });
      }
    }

    var rawJson = readTabJson(ss, 'AppState');
    if (!rawJson) {
      return sendOutput(e, { status: 'empty', state: null });
    }

    var parsedState = parseJsonSafe(rawJson);
    if (!parsedState) {
      return sendOutput(e, { status: 'error', message: 'Unable to parse AppState JSON' });
    }

    writeCachedStateJson(JSON.stringify(parsedState));
    return sendOutput(e, { status: 'ok', cached: false, state: parsedState });
  } catch (err) {
    return sendOutput(e, { status: 'error', message: err.toString() });
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

function doPost(e) {
  var payload = null;
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return sendOutput(e, { status: 'error', message: 'Empty POST body' });
    }
    payload = JSON.parse(e.postData.contents);
  } catch (parseErr) {
    return sendOutput(e, { status: 'error', message: 'Invalid JSON: ' + parseErr.toString() });
  }

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var pushInfo = null;
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(15000);

    if (payload && payload.action === 'subscribePush') {
      return sendOutput(e, saveAndheriPushSub(ss, payload));
    }

    if (payload && payload.action === 'testPush') {
      var props = PropertiesService.getScriptProperties();
      var secret = String(props.getProperty('PUSH_RELAY_SECRET') || PUSH_RELAY_SECRET || '').trim();
      if (secret && String(payload.secret || '') !== secret) {
        return sendOutput(e, { status: 'error', message: 'Unauthorized' });
      }
      if (payload.allKinds) {
        return sendOutput(e, { status: 'ok', results: sendAllAndheriSamples(ss) });
      }
      var res = dispatchAndheriPush(
        ss,
        payload.title || 'Andheri Doors Alerts Active',
        payload.body || 'Door progress and subcontractor payment alerts are ready.',
        'andheri-sample-' + Date.now()
      );
      return sendOutput(e, { status: 'ok', result: res });
    }

    // Handle direct server-side restore request
    if (payload && payload.action === 'restore') {
      if (payload.slot !== 'old' && payload.slot !== 'oldOld') {
        return sendOutput(e, { status: 'error', message: 'Invalid restore slot' });
      }
      var targetTab = payload.slot === 'oldOld' ? 'Backup_Old_Old' : 'Backup_Old';
      var restoreJson = readTabJson(ss, targetTab);
      if (!restoreJson) {
        return sendOutput(e, { status: 'error', message: 'Selected backup tab is empty: ' + targetTab });
      }
      var restoredState = parseJsonSafe(restoreJson);
      if (!restoredState) {
        return sendOutput(e, { status: 'error', message: 'Corrupt JSON in ' + targetTab });
      }
      var canonicalRestored = JSON.stringify(restoredState);
      commitWithTwoStageBackup(ss, restoredState, canonicalRestored);
      return sendOutput(e, { status: 'ok', restored: payload.slot, state: restoredState });
    }

    var state = (payload && payload.state) ? payload.state : payload;
    if (!state || !state.floors) {
      return sendOutput(e, { status: 'error', message: 'Missing Andheri floors state' });
    }
    var senderEp = (payload && payload.senderEndpoint) ? String(payload.senderEndpoint) : '';
    var jsonStr = JSON.stringify(state);
    pushInfo = commitWithTwoStageBackup(ss, state, jsonStr);
    if (pushInfo) pushInfo.senderEndpoint = senderEp;
  } catch (err) {
    return sendOutput(e, { status: 'error', message: err.toString() });
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }

  if (pushInfo) {
    try {
      // Only ping other subscribed Andheri devices on door updates (never self-echo payment back to payer)
      if (pushInfo.nDone !== pushInfo.pDone) {
        var totalDoorTarget = countDoorsFromState(state).total || 652;
        dispatchAndheriPush(ss, 'Doors Progress Updated', pushInfo.nDone + ' / ' + totalDoorTarget + ' doors complete.', 'andheri-doors', pushInfo.senderEndpoint);
      }
      if ((pushInfo.newPayments && pushInfo.newPayments.length > 0) || pushInfo.doneDelta !== 0) {
        notifySiteLedgerFromAndheri_(pushInfo);
      }
    } catch (_) {}
  }
  return sendOutput(e, { status: 'ok', updatedAt: new Date().toISOString() });
}

function parseJsonSafe(rawText) {
  if (!rawText) return null;
  try {
    return JSON.parse(rawText);
  } catch (_) {
    return null;
  }
}

function commitWithTwoStageBackup(ss, state, newJsonStr) {
  var currentRaw = readTabJson(ss, 'AppState');
  var currentParsed = parseJsonSafe(currentRaw);

  // Rotate backups BEFORE modifying AppState, only if valid & data changed
  if (currentRaw && currentParsed && currentRaw !== newJsonStr) {
    var oldRaw = readTabJson(ss, 'Backup_Old');
    var oldParsed = parseJsonSafe(oldRaw);
    if (oldRaw && oldParsed) {
      writeTabJson(ss, 'Backup_Old_Old', oldRaw, buildSummaryLabel('Old Old', oldRaw, oldParsed));
    }
    writeTabJson(ss, 'Backup_Old', currentRaw, buildSummaryLabel('Old', currentRaw, currentParsed));
  }

  var nowLabel = buildSummaryLabel('New / Edit', newJsonStr, state);
  writeTabJson(ss, 'AppState', newJsonStr, nowLabel);
  writeCachedStateJson(newJsonStr);

  // Sync human-readable sheets
  syncReadableTabs(ss, state);
  if (currentRaw && currentParsed && currentRaw !== newJsonStr) {
    var pDone = countDoorsFromState(currentParsed).done;
    var nDone = countDoorsFromState(state).done;
    var prevPays = Array.isArray(currentParsed.payments) ? currentParsed.payments : [];
    var nextPays = Array.isArray(state.payments) ? state.payments : [];
    var seenPayIds = {};
    prevPays.forEach(function(p) { if (p && p.id) seenPayIds[String(p.id)] = true; });
    var subNameMap = {};
    (Array.isArray(state.subcontractors) ? state.subcontractors : []).forEach(function(s) {
      if (s && s.id) subNameMap[String(s.id)] = s.name || s.id;
    });
    var newPayments = [];
    nextPays.forEach(function(p) {
      if (p && p.id && !seenPayIds[String(p.id)]) {
        newPayments.push({
          id: String(p.id),
          subcontractorId: String(p.subcontractorId || ''),
          subName: subNameMap[String(p.subcontractorId || '')] || 'Subcontractor',
          amount: Number(p.amount) || 0,
          date: String(p.date || ''),
          mode: String(p.mode || ''),
          note: String(p.note || '')
        });
      }
    });
    return {
      pDone: pDone,
      nDone: nDone,
      doneDelta: nDone - pDone,
      pPay: prevPays.length,
      nPay: nextPays.length,
      newPayments: newPayments
    };
  }
  return null;
}

function readTabJson(ss, sheetName) {
  var sheet = ss.getSheetByName(sheetName);
  if (!sheet || sheet.getLastRow() === 0) return '';
  var values = sheet.getRange(1, 1, sheet.getLastRow(), 1).getValues();
  return values.map(function(row) { return row[0] || ''; }).join('');
}

function readTabSummary(ss, sheetName) {
  var sheet = ss.getSheetByName(sheetName);
  if (!sheet || sheet.getLastRow() === 0) return '';
  return String(sheet.getRange(1, 2).getValue() || '');
}

function readBackupMeta(ss, sheetName, label) {
  var raw = readTabJson(ss, sheetName);
  if (!raw) return { exists: false, label: label, summary: 'Empty', done: 0, total: 0 };
  var summary = readTabSummary(ss, sheetName);
  var parsed = parseJsonSafe(raw);
  if (!parsed) return { exists: true, label: label, summary: summary || 'Corrupt JSON', done: 0, total: 0 };
  var counts = countDoorsFromState(parsed);
  return {
    exists: true,
    label: label,
    summary: summary || 'Saved',
    done: counts.done,
    total: counts.total
  };
}

function writeTabJson(ss, sheetName, jsonStr, summaryText) {
  var sheet = ss.getSheetByName(sheetName);
  if (!sheet) sheet = ss.insertSheet(sheetName);
  sheet.clearContents();
  var chunks = [];
  for (var i = 0; i < jsonStr.length; i += CHUNK_SIZE) {
    chunks.push([jsonStr.slice(i, i + CHUNK_SIZE)]);
  }
  if (chunks.length > 0) {
    sheet.getRange(1, 1, chunks.length, 1).setValues(chunks);
  }
  if (summaryText) {
    sheet.getRange(1, 2).setValue(summaryText);
  }
}

function buildSummaryLabel(tag, jsonStr, stateObj) {
  try {
    var st = stateObj || parseJsonSafe(jsonStr);
    var c = st ? countDoorsFromState(st) : { total: 0, done: 0 };
    var ts = Utilities.formatDate(new Date(), 'Asia/Kolkata', 'yyyy-MM-dd HH:mm:ss') + ' IST';
    return tag + ' | ' + ts + ' | ' + c.done + '/' + c.total + ' Done';
  } catch (e) {
    return tag + ' | ' + new Date().toISOString();
  }
}

function countDoorsFromState(state) {
  var total = 0, done = 0;
  if (!state || !state.floors) return { total: 0, done: 0 };
  for (var f = 1; f <= 22; f++) {
    var fl = state.floors[f];
    if (!fl || !fl.flats) continue;
    var isJodi = Boolean(fl.isJodi);
    for (var n = 1; n <= 6; n++) {
      if (isJodi && n === 4) {
        var f4d = fl.flats[4] ? fl.flats[4].doors : [];
        if (f4d[1]) { total++; if (isDoorDone(f4d[1])) done++; }
        if (f4d[2]) { total++; if (isDoorDone(f4d[2])) done++; }
        if (f4d[3]) { total++; if (isDoorDone(f4d[3])) done++; }
        continue;
      }
      var doors = fl.flats[n] ? fl.flats[n].doors : [];
      for (var i = 0; i < doors.length; i++) {
        total++;
        if (isDoorDone(doors[i])) done++;
      }
    }
  }
  return { total: total, done: done };
}

function isDoorDone(d) {
  if (!d) return false;
  if (d.steps && d.steps.door) return Boolean(d.steps.door.done);
  return typeof d.done === 'boolean' ? d.done : Boolean(d.hung && d.handle && d.lock && d.stopper);
}

function clearCachedStateJson(cache) {
  try {
    var prevCount = Number(cache.get(CACHE_KEY_PREFIX + 'count') || 0);
    var keys = [CACHE_KEY_PREFIX + 'count'];
    var limit = Math.max(prevCount, 8);
    for (var i = 0; i < limit; i++) keys.push(CACHE_KEY_PREFIX + i);
    cache.removeAll(keys);
  } catch (_) {}
}

function readCachedStateJson() {
  try {
    var cache = CacheService.getScriptCache();
    var countStr = cache.get(CACHE_KEY_PREFIX + 'count');
    if (!countStr) return '';
    var count = Number(countStr);
    if (!count || count < 1) return '';
    var keys = [];
    for (var i = 0; i < count; i++) keys.push(CACHE_KEY_PREFIX + i);
    var map = cache.getAll(keys);
    var out = '';
    for (var j = 0; j < count; j++) {
      if (!map[keys[j]]) return '';
      out += map[keys[j]];
    }
    return out;
  } catch (e) {
    return '';
  }
}

function writeCachedStateJson(jsonStr) {
  var cache = CacheService.getScriptCache();
  clearCachedStateJson(cache);
  try {
    var count = Math.ceil(jsonStr.length / CACHE_CHUNK_CHARS);
    var entries = {};
    entries[CACHE_KEY_PREFIX + 'count'] = String(count);
    for (var i = 0; i < count; i++) {
      entries[CACHE_KEY_PREFIX + i] = jsonStr.slice(i * CACHE_CHUNK_CHARS, (i + 1) * CACHE_CHUNK_CHARS);
    }
    cache.putAll(entries, CACHE_TTL_SEC);
  } catch (_) {
    clearCachedStateJson(cache);
  }
}

function syncReadableTabs(ss, state) {
  var subMap = {};
  var subCounts = {};
  var subs = Array.isArray(state.subcontractors) ? state.subcontractors : [];
  subs.forEach(function(s) {
    subMap[s.id] = s.name;
    subCounts[s.id] = 0;
  });

  var doorsRows = [['Floor', 'Flat', 'Door', 'Type', 'Door Fixing', 'Door Frame', 'Handle', 'Lock', 'Magnet', 'Subcontractor', 'Date']];
  var jodiRows = [['Floor', 'Is Jodi (3+4)', 'Total Doors', 'Completed', 'Remaining']];

  if (state.floors) {
    var floorNums = Object.keys(state.floors).map(Number).sort(function(a, b) { return a - b; });
    floorNums.forEach(function(f) {
      var floorObj = state.floors[f];
      if (!floorObj || !floorObj.flats) return;
      var isJodi = Boolean(floorObj.isJodi);
      var floorTotal = 0;
      var floorDone = 0;

      var processFlat = function(flatLabel, doors, customLabels) {
        if (!Array.isArray(doors)) return;
        doors.forEach(function(d, idx) {
          var steps = (d && d.steps && typeof d.steps === 'object') ? d.steps : {};
          var done = isDoorDone(d);
          var doorSubId = (steps.door && steps.door.subId) || (d && d.subcontractorId) || '';
          var doorDate = (steps.door && steps.door.date) || (d && d.date) || '';
          floorTotal++;
          if (done) {
            floorDone++;
            if (doorSubId && subCounts[doorSubId] !== undefined) {
              subCounts[doorSubId]++;
            }
          }
          var stepLabel = function(k, defVal) {
            return (steps[k] && typeof steps[k].done === 'boolean') ? (steps[k].done ? 'Done' : 'Pending') : defVal;
          };
          doorsRows.push([
            f,
            flatLabel,
            customLabels ? customLabels[idx] : d.label,
            d.type || '',
            done ? 'Done' : 'Pending',
            stepLabel('frame', 'Pending'),
            stepLabel('handle', done ? 'Done' : 'Pending'),
            stepLabel('lock', done ? 'Done' : 'Pending'),
            stepLabel('magnet', done ? 'Done' : 'Pending'),
            doorSubId ? (subMap[doorSubId] || doorSubId) : '',
            doorDate
          ]);
        });
      };

      [1, 2].forEach(function(n) { processFlat(String(f * 100 + n), floorObj.flats[n] ? floorObj.flats[n].doors : []); });

      if (isJodi) {
        var f3 = floorObj.flats[3] ? floorObj.flats[3].doors : [];
        var f4 = floorObj.flats[4] ? floorObj.flats[4].doors : [];
        var jodiDoors = [f3[0], f3[1], f4[1], f3[2], f3[3], f4[2], f4[3]].filter(Boolean);
        var jodiLabels = ['Main Door', 'Bedroom 1', 'Bedroom 2', 'Bathroom 1', 'Bathroom 2', 'Bathroom 3', 'Bathroom 4'];
        processFlat((f * 100 + 3) + ' (Jodi)', jodiDoors, jodiLabels);
      } else {
        [3, 4].forEach(function(n) { processFlat(String(f * 100 + n), floorObj.flats[n] ? floorObj.flats[n].doors : []); });
      }

      [5, 6].forEach(function(n) {
        var displayNum = isJodi ? (f * 100 + n - 1) : (f * 100 + n);
        processFlat(String(displayNum), floorObj.flats[n] ? floorObj.flats[n].doors : []);
      });
      jodiRows.push([f, isJodi ? 'Yes' : 'No', floorTotal, floorDone, floorTotal - floorDone]);
    });
  }

  var subRows = [['ID', 'Name', 'Phone', 'Note', 'Completed Doors']];
  subs.forEach(function(s) {
    subRows.push([s.id, s.name, s.phone || '', s.note || '', subCounts[s.id] || 0]);
  });

  writeTable(ss, 'DoorsLog', doorsRows);
  writeTable(ss, 'FloorsJodi', jodiRows);
  writeTable(ss, 'Subcontractors', subRows);
}

function writeTable(ss, sheetName, rows) {
  var sheet = ss.getSheetByName(sheetName);
  if (!sheet) sheet = ss.insertSheet(sheetName);
  sheet.clearContents();
  if (rows.length > 0) {
    sheet.getRange(1, 1, rows.length, rows[0].length).setValues(rows);
    sheet.getRange(1, 1, 1, rows[0].length).setFontWeight('bold');
    sheet.setFrozenRows(1);
  }
}

function sendOutput(e, obj) {
  var json = JSON.stringify(obj);
  if (e && e.parameter && e.parameter.callback) {
    return ContentService
      .createTextOutput(e.parameter.callback + '(' + json + ')')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService
    .createTextOutput(json)
    .setMimeType(ContentService.MimeType.JSON);
}

function saveAndheriPushSub(ss, body) {
  if (!body || !body.subscription || !body.subscription.endpoint) {
    return { status: 'error', message: 'Missing push subscription' };
  }
  var sheet = ss.getSheetByName('PushSubs');
  if (!sheet) {
    sheet = ss.insertSheet('PushSubs');
    sheet.getRange(1, 1, 1, 5).setValues([['Endpoint', 'Role', 'WorkerId', 'SubscriptionJSON', 'UpdatedAt']]);
    sheet.setFrozenRows(1);
  }
  var ep = String(body.subscription.endpoint);
  var subJson = JSON.stringify(body.subscription);
  var nowStr = new Date().toISOString();
  var lastRow = sheet.getLastRow();
  if (lastRow > 1) {
    var rows = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
    for (var i = 0; i < rows.length; i++) {
      if (String(rows[i][0]) === ep) {
        sheet.getRange(i + 2, 1, 1, 5).setValues([[ep, 'owner', 'andheri', subJson, nowStr]]);
        return { status: 'ok', updated: true };
      }
    }
  }
  sheet.appendRow([ep, 'owner', 'andheri', subJson, nowStr]);
  return { status: 'ok', saved: true };
}

function dispatchAndheriPush(ss, title, body, tag, excludeEndpoint) {
  var props = PropertiesService.getScriptProperties();
  var relayUrl = String(props.getProperty('PUSH_RELAY_URL') || PUSH_RELAY_URL || '').trim();
  var relaySecret = String(props.getProperty('PUSH_RELAY_SECRET') || PUSH_RELAY_SECRET || '').trim();
  var ntfyTopic = String(props.getProperty('NTFY_TOPIC') || NTFY_TOPIC || '').trim();
  if (ntfyTopic) {
    try {
      UrlFetchApp.fetch('https://ntfy.sh/' + encodeURIComponent(ntfyTopic), {
        method: 'post',
        payload: String(body || ''),
        headers: { 'Title': String(title || 'Andheri Site (Doors)'), 'Tags': 'door' },
        muteHttpExceptions: true
      });
    } catch (_) {}
  }
  if (!relayUrl) return { ok: false, error: 'Missing PUSH_RELAY_URL', totalSubs: 0 };
  var sheet = ss.getSheetByName('PushSubs');
  if (!sheet || sheet.getLastRow() <= 1) return { ok: true, totalSubs: 0, sent: 0 };
  var rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, 4).getValues();
  var subs = [];
  rows.forEach(function(r) {
    if (!r[3]) return;
    if (excludeEndpoint && String(r[0] || '') === String(excludeEndpoint)) return;
    try { subs.push(JSON.parse(r[3])); } catch (_) {}
  });
  if (subs.length === 0) return { ok: true, totalSubs: 0, sent: 0 };
  try {
    var resp = UrlFetchApp.fetch(relayUrl, {
      method: 'post',
      contentType: 'application/json',
      headers: relaySecret ? { 'X-Relay-Secret': relaySecret } : {},
      payload: JSON.stringify({
        subscriptions: subs,
        payload: { title: title, body: body, tag: tag || 'andheri-push', url: 'https://rohit430.github.io/andheri-site-doors/' }
      }),
      muteHttpExceptions: true
    });
    var code = resp.getResponseCode();
    var text = resp.getContentText();
    var parsed = null;
    try { parsed = JSON.parse(text); } catch (_) {}
    return { ok: code >= 200 && code < 300, totalSubs: subs.length, relayStatus: code, relay: parsed || text };
  } catch (err) {
    return { ok: false, totalSubs: subs.length, error: String(err) };
  }
}

function notifySiteLedgerFromAndheri_(pushInfo) {
  try {
    var props = PropertiesService.getScriptProperties();
    var slUrl = String(props.getProperty('SITELEDGER_EXEC_URL') || SITELEDGER_EXEC_URL || '').trim();
    var secret = String(props.getProperty('PUSH_RELAY_SECRET') || PUSH_RELAY_SECRET || '').trim();
    if (!slUrl) return;
    UrlFetchApp.fetch(slUrl, {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify({
        action: 'andheriEvent',
        secret: secret,
        newPayments: pushInfo.newPayments || [],
        doneDelta: Number(pushInfo.doneDelta) || 0,
        nDone: Number(pushInfo.nDone) || 0
      }),
      muteHttpExceptions: true
    });
  } catch (_) {}
}

function sendAllAndheriSamples(ss) {
  var ts = Date.now();
  return [
    dispatchAndheriPush(ss, 'Doors Progress Updated', '215 of 652 doors marked complete across 22 floors.', 'andheri-sample-doors-' + ts),
    dispatchAndheriPush(ss, 'Subcontractor Payment: ₹15,000', 'Payout recorded in Andheri Doors ledger.', 'andheri-sample-pay-' + ts),
    dispatchAndheriPush(ss, 'In-House Attendance Synced', 'Karigar wages & bhada updated from Hajiri.', 'andheri-sample-hj-' + ts)
  ];
}

function resetAuth() {
  ScriptApp.invalidateAuth();
}

function sendSampleNotification() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var res = sendAllAndheriSamples(ss);
  Logger.log(JSON.stringify(res));
  return res;
}
