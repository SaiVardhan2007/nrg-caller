/**
 * NRG Caller — Form Import bridge (standalone, unrelated to sheets-bridge).
 * Paste into a NEW, empty Apps Script project (script.google.com -> New
 * project) — NOT bound to any specific spreadsheet, since it must be able to
 * open ANY sheet by ID that the deploying Google account can view.
 * See docs/FORM_IMPORT_SETUP.md.
 */

function getSecret_() {
  return PropertiesService.getScriptProperties().getProperty('FORM_IMPORT_SECRET');
}

function doGet(e) {
  try {
    const action = e.parameter.action;
    if (action !== 'get_rows' && action !== 'list_tabs') {
      return json_({ ok: false, error: 'Unknown action' });
    }

    const expected = getSecret_();
    if (!expected || e.parameter.secret !== expected) {
      return json_({ ok: false, error: 'Unauthorized' });
    }

    const sheetId = e.parameter.sheet_id;
    if (!sheetId) return json_({ ok: false, error: 'sheet_id is required' });

    const ss = SpreadsheetApp.openById(sheetId);

    // list_tabs: every tab's name + gid (the number after "#gid=" in a sheet
    // URL), in the order they appear in the spreadsheet. The app uses it to
    // fill the Tab dropdown when connecting a form.
    if (action === 'list_tabs') {
      const tabs = ss.getSheets().map(function (sh, i) {
        return { name: sh.getName(), gid: String(sh.getSheetId()), index: i };
      });
      return json_({ ok: true, tabs: tabs });
    }

    // tab (name) wins; gid (the number after "#gid=" in a sheet URL) is
    // accepted too; otherwise the first tab.
    let sheet;
    if (e.parameter.tab) {
      sheet = ss.getSheetByName(e.parameter.tab);
    } else if (e.parameter.gid) {
      sheet = ss.getSheets().filter(function (sh) { return String(sh.getSheetId()) === String(e.parameter.gid); })[0];
    } else {
      sheet = ss.getSheets()[0];
    }
    if (!sheet) return json_({ ok: false, error: 'Tab not found' });

    const lastRow = sheet.getLastRow();
    const lastCol = sheet.getLastColumn();
    if (lastRow < 1 || lastCol < 1) return json_({ ok: true, headers: [], rows: [] });

    // getValues() returns Date objects for Timestamp-formatted cells; these
    // serialize through JSON.stringify as ISO strings automatically, which
    // the client parses back with new Date(...) for the date-filter step.
    const values = sheet.getRange(1, 1, lastRow, lastCol).getValues();
    const headers = values[0].map(String);
    const rows = values.slice(1);

    return json_({ ok: true, headers: headers, rows: rows });
  } catch (err) {
    return json_({ ok: false, error: String(err) });
  }
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
