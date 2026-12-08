// ── v3.4: signed session tokens ──────────────────────────────
// Login returns a token signed with SESSION_SECRET. Protected actions verify it,
// so the role/user id can no longer be claimed by the browser.
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const _enc = new TextEncoder();
async function _wc() { return globalThis.crypto || (await import('node:crypto')).webcrypto; }
function _b64uEncode(bytes) { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function _b64uDecode(str) { str = str.replace(/-/g, '+').replace(/_/g, '/'); while (str.length % 4) str += '='; return Uint8Array.from(atob(str), c => c.charCodeAt(0)); }
async function _hmacKey(secret) { return (await _wc()).subtle.importKey('raw', _enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']); }
async function signSession(secret, user) {
  const body = _b64uEncode(_enc.encode(JSON.stringify({ uid: user.id, role: user.role, exp: Date.now() + SESSION_TTL_MS })));
  const sig = new Uint8Array(await (await _wc()).subtle.sign('HMAC', await _hmacKey(secret), _enc.encode(body)));
  return body + '.' + _b64uEncode(sig);
}
async function verifySession(secret, token) {
  if (!secret || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  try {
    const ok = await (await _wc()).subtle.verify('HMAC', await _hmacKey(secret), _b64uDecode(parts[1]), _enc.encode(parts[0]));
    if (!ok) return null;
    const p = JSON.parse(new TextDecoder().decode(_b64uDecode(parts[0])));
    if (!p || typeof p.exp !== 'number' || p.exp < Date.now()) return null;
    return p;
  } catch (e) { return null; }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { action, password, message, history, username, pin, userId } = req.body;

  const SB_URL = "https://sxwtqrxpqonyqkalcyuj.supabase.co";
  const SB_KEY = process.env.SUPABASE_KEY;
  if (!SB_KEY) return res.status(500).json({ error: 'Server misconfigured' });
  // v4.1: legacy JWT keys (eyJ...) go in apikey + Authorization; new sb_secret_/sb_publishable_ keys are NOT JWTs and go in apikey only
  const SB_AUTH = SB_KEY.startsWith('eyJ') ? { 'Authorization': `Bearer ${SB_KEY}` } : {};
  const SB_HEADERS = {
    'Content-Type': 'application/json',
    'apikey': SB_KEY,
    ...SB_AUTH
  };

  // ── v3.4: session gate ─────────────────────────────────────
  const SESSION_SECRET = process.env.SESSION_SECRET;
  const session = await verifySession(SESSION_SECRET, req.body.token);
  // returns null when allowed, or {status, error} when not
  const needSession = (roles) => {
    if (!SESSION_SECRET) return { status: 500, error: 'Server misconfigured: SESSION_SECRET is not set' };
    if (!session) return { status: 401, error: 'Login required — please log in again' };
    if (roles && !roles.includes(session.role)) return { status: 403, error: 'Not allowed for your role' };
    return null;
  };

  // ── Login ──────────────────────────────────────────────────
  if (action === 'login') {
    if (!username || !pin) return res.status(400).json({ ok: false, error: 'Missing credentials' });
    const r = await fetch(`${SB_URL}/rest/v1/users?username=eq.${encodeURIComponent(username.toLowerCase())}&active=eq.true&select=id,username,display_name,role,pin`, { headers: SB_HEADERS });
    const users = await r.json();
    if (!users.length) return res.status(401).json({ ok: false, error: 'User not found' });
    const user = users[0];
    if (user.pin !== pin) return res.status(401).json({ ok: false, error: 'Wrong PIN' });
    const token = SESSION_SECRET ? await signSession(SESSION_SECRET, user) : null;
    return res.status(200).json({ ok: true, user: { id: user.id, username: user.username, display_name: user.display_name, role: user.role }, token });
  }

  // ── Change PIN ─────────────────────────────────────────────
  if (action === 'change_pin') {
    const { userId, currentPin, newPin } = req.body;
    { const deny = needSession(); if (deny) return res.status(deny.status).json({ ok: false, error: deny.error }); }
    if (String(session.uid) !== String(userId)) return res.status(403).json({ ok: false, error: 'You can only change your own PIN' });
    if (!userId || !currentPin || !newPin) return res.status(400).json({ ok: false, error: 'Missing fields' });
    if (!/^\d{4}$/.test(String(newPin))) return res.status(400).json({ ok: false, error: 'PIN must be exactly 4 digits' });
    const r = await fetch(`${SB_URL}/rest/v1/users?id=eq.${encodeURIComponent(userId)}&select=pin`, { headers: SB_HEADERS });
    const users = await r.json();
    if (!Array.isArray(users) || !users.length || users[0].pin !== currentPin) return res.status(401).json({ ok: false, error: 'Current PIN incorrect' });
    // v4.1: verify the database really saved the new PIN (an empty result = blocked/no row, previously reported as success)
    const up = await fetch(`${SB_URL}/rest/v1/users?id=eq.${encodeURIComponent(userId)}`, { method: 'PATCH', headers: { ...SB_HEADERS, 'Prefer': 'return=representation' }, body: JSON.stringify({ pin: String(newPin) }) });
    if (!up.ok) return res.status(500).json({ ok: false, error: `Database rejected the PIN change (${up.status})` });
    const upRows = await up.json();
    if (!Array.isArray(upRows) || !upRows.length) return res.status(500).json({ ok: false, error: 'PIN was NOT saved — the database blocked the update (check SUPABASE_KEY is the service_role key / RLS on users)' });
    if (String(upRows[0].pin) !== String(newPin)) return res.status(500).json({ ok: false, error: 'PIN was NOT saved — the stored value did not change' });
    return res.status(200).json({ ok: true });
  }

  // ── Admin: reset another user's PIN ───────────────────────
  if (action === 'admin_reset_pin') {
    const { adminId, adminPin, targetUserId, newPin } = req.body;
    { const deny = needSession(['admin']); if (deny) return res.status(deny.status).json({ ok: false, error: deny.error }); }
    if (String(session.uid) !== String(adminId)) return res.status(403).json({ ok: false, error: 'Admin mismatch' });
    if (!adminId || !adminPin || !targetUserId || !newPin) return res.status(400).json({ ok: false, error: 'Missing fields' });
    const r = await fetch(`${SB_URL}/rest/v1/users?id=eq.${adminId}&select=pin,role`, { headers: SB_HEADERS });
    const admins = await r.json();
    if (!admins.length || admins[0].pin !== adminPin || admins[0].role !== 'admin') return res.status(401).json({ ok: false, error: 'Admin auth failed' });
    if (!/^\d{4}$/.test(String(newPin))) return res.status(400).json({ ok: false, error: 'PIN must be exactly 4 digits' });
    const up = await fetch(`${SB_URL}/rest/v1/users?id=eq.${encodeURIComponent(targetUserId)}`, { method: 'PATCH', headers: { ...SB_HEADERS, 'Prefer': 'return=representation' }, body: JSON.stringify({ pin: String(newPin) }) });
    if (!up.ok) return res.status(500).json({ ok: false, error: `Database rejected the PIN reset (${up.status})` });
    const upRows = await up.json();
    if (!Array.isArray(upRows) || !upRows.length) return res.status(500).json({ ok: false, error: 'PIN was NOT saved — the database blocked the update or the user was not found' });
    return res.status(200).json({ ok: true });
  }

  // ── Get users list ─────────────────────────────────────────
  if (action === 'get_users') {
    const r = await fetch(`${SB_URL}/rest/v1/users?select=id,username,display_name,role,active&order=id.asc`, { headers: SB_HEADERS });
    const users = await r.json();
    return res.status(200).json({ users });
  }

  // ── Get driver dispatches ──────────────────────────────────
  if (action === 'get_driver_dispatches') {
    const { driverId } = req.body;
    { const deny = needSession(); if (deny) return res.status(deny.status).json({ ok: false, error: deny.error }); }
    if (session.role !== 'admin' && String(session.uid) !== String(driverId)) return res.status(403).json({ ok: false, error: 'Not allowed' });
    if (!driverId) return res.status(400).json({ error: 'Missing driverId' });
    const today = new Date().toISOString().slice(0, 10);
    const r = await fetch(`${SB_URL}/rest/v1/dispatches?assigned_to=eq.${driverId}&created_at=gte.${today}T00:00:00Z&order=created_at.desc&select=*`, { headers: SB_HEADERS });
    const dispatches = await r.json();
    return res.status(200).json({ dispatches });
  }

  // ── Save dispatch record ───────────────────────────────────
  if (action === 'save_dispatch') {
    { const deny = needSession(['admin', 'dispatcher']); if (deny) return res.status(deny.status).json({ ok: false, error: deny.error }); }
    const { caseRef, dispatchType, ticketNum, serials, assignedTo, dispatchedBy } = req.body;
    const r = await fetch(`${SB_URL}/rest/v1/dispatches`, {
      method: 'POST',
      headers: { ...SB_HEADERS, 'Prefer': 'return=representation' },
      body: JSON.stringify({
        case_ref: caseRef,
        dispatch_type: dispatchType,
        ticket_num: ticketNum || null,
        serials: JSON.stringify(serials),
        assigned_to: assignedTo || null,
        dispatched_by: dispatchedBy,
        status: assignedTo ? 'pending' : 'delivered'
      })
    });
    const data = await r.json();
    return res.status(200).json({ ok: true, dispatch: data[0] });
  }

  // ── Update dispatch status (driver signs) ─────────────────
  if (action === 'sign_dispatch') {
    { const deny = needSession(); if (deny) return res.status(deny.status).json({ ok: false, error: deny.error }); }
    const { dispatchId, pdfUrl } = req.body;
    await fetch(`${SB_URL}/rest/v1/dispatches?id=eq.${dispatchId}`, {
      method: 'PATCH',
      headers: { ...SB_HEADERS, 'Prefer': 'return=minimal' },
      body: JSON.stringify({ status: 'signed', pdf_url: pdfUrl, signed_at: new Date().toISOString() })
    });
    return res.status(200).json({ ok: true });
  }

  // ── Upload PDF to storage & get signed URL ─────────────────
  if (action === 'upload_receipt') {
    { const deny = needSession(); if (deny) return res.status(deny.status).json({ ok: false, error: deny.error }); }
    const { fileName, pdfBase64 } = req.body;
    if (typeof fileName !== 'string' || !/^[A-Za-z0-9._\-\/]{1,200}$/.test(fileName) || fileName.includes('..')) return res.status(400).json({ error: 'Invalid fileName' });
    if (!fileName || !pdfBase64) return res.status(400).json({ error: 'Missing fields' });
    const pdfBuffer = Buffer.from(pdfBase64, 'base64');
    const uploadRes = await fetch(`${SB_URL}/storage/v1/object/almacen-recibos/${fileName}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/pdf', 'apikey': SB_KEY, ...SB_AUTH },
      body: pdfBuffer
    });
    if (!uploadRes.ok) return res.status(500).json({ error: 'Upload failed' });
    const signRes = await fetch(`${SB_URL}/storage/v1/object/sign/almacen-recibos/${fileName}`, {
      method: 'POST',
      headers: { ...SB_HEADERS },
      body: JSON.stringify({ expiresIn: 604800 })
    });
    const signData = await signRes.json();
    const signedUrl = `${SB_URL}/storage/v1${signData.signedURL}`;
    return res.status(200).json({ ok: true, url: signedUrl });
  }

  // ── Legacy auth (backward compat) ─────────────────────────
  if (action === 'auth') {
    const correct = process.env.EDIT_PASSWORD;
    if (!correct) return res.status(500).json({ error: 'Server not configured' });
    return password === correct
      ? res.status(200).json({ ok: true })
      : res.status(401).json({ ok: false, error: 'Wrong password' });
  }

  // ── Chat (AI) ──────────────────────────────────────────────
  if (action === 'chat') {
    const correct = process.env.EDIT_PASSWORD;
    const validLegacy = correct && password === correct;
    const validUser = session && ['admin', 'dispatcher'].includes(session.role); // v3.4: role comes from the signed token, not from the request body
    if (!validLegacy && !validUser) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) return res.status(500).json({ error: 'AI not configured' });

    // v4.1: a row can hold several units (bulk / no-serial items keep their count in `quantity`). Units = quantity, defaulting to 1 for serialized rows.
    const unitsOf = (row) => (row.quantity === null || row.quantity === undefined) ? 1 : (Number(row.quantity) || 0);

    async function tool_get_inventory({ sku_code, sku_name, status, location }) {
      const baseParams = new URLSearchParams();
      baseParams.append('select', 'serial,sku,sku_code,status,location,quantity');
      if (sku_code) baseParams.append('sku_code', `eq.${sku_code}`);
      if (sku_name) baseParams.append('sku', `ilike.*${sku_name}*`);
      if (status)   baseParams.append('status', `eq.${status}`);
      if (location) baseParams.append('location', `eq.${location}`);
      let allRows = [], offset = 0;
      while (true) {
        const p = new URLSearchParams(baseParams);
        p.append('limit', '1000'); p.append('offset', String(offset));
        const r = await fetch(`${SB_URL}/rest/v1/inventory?${p}`, { headers: SB_HEADERS });
        const rows = await r.json();
        if (!r.ok || !Array.isArray(rows)) return { ok: false, error: `inventory query failed (${r.status})` };
        allRows = allRows.concat(rows);
        if (rows.length < 1000) break;
        offset += 1000;
        if (offset > 10000) break;
      }
      const totalUnits = allRows.reduce((a, row) => a + unitsOf(row), 0);
      if (allRows.length > 50) {
        const byStatus = {}, byLocation = {};
        for (const row of allRows) {
          const u = unitsOf(row);
          byStatus[row.status] = (byStatus[row.status] || 0) + u;
          if (row.location) byLocation[row.location] = (byLocation[row.location] || 0) + u;
        }
        return { exact_total_in_database: totalUnits, rows_matched: allRows.length, by_status: byStatus, by_location: byLocation };
      }
      // small result: list the rows. A row with quantity > 1 is a bulk item (no serials) holding that many units.
      return { exact_total_in_database: totalUnits, rows_matched: allRows.length, rows: allRows };
    }

    // v3.3: guarded inventory update — only changes the row if guardQuery still holds; returns true if a row actually changed
    async function patchInventoryGuarded(serialExact, guardQuery, body) {
      const r = await fetch(`${SB_URL}/rest/v1/inventory?serial=eq.${encodeURIComponent(serialExact)}&${guardQuery}`, { method: 'PATCH', headers: { ...SB_HEADERS, 'Prefer': 'return=representation' }, body: JSON.stringify(body) });
      if (!r.ok) throw new Error(`inventory update failed (${r.status})`);
      const rows = await r.json();
      return Array.isArray(rows) && rows.length > 0;
    }

    async function tool_get_serial({ serial }) {
      const clean = String(serial || '').trim().toUpperCase();
      if (!clean || /[%*_\\]/.test(clean)) return null; // v3.3: wildcard characters are never valid in a serial
      const r = await fetch(`${SB_URL}/rest/v1/inventory?serial=ilike.${encodeURIComponent(clean)}&select=serial,sku,sku_code,status,location,ref,notes,updated_at`, { headers: SB_HEADERS });
      const rows = await r.json();
      return rows[0] || null;
    }

    async function tool_dispatch_unit({ serial, ref }) {
      const clean = serial.trim().toUpperCase();
      const now = new Date().toISOString();
      const item = await tool_get_serial({ serial: clean });
      if (!item) return { ok: false, error: `Serial ${clean} not found` };
      if (item.status !== 'in-stock') return { ok: false, error: `Serial ${clean} is ${item.status}, not in-stock. Use update_status to correct if needed.` };
      const changed = await patchInventoryGuarded(item.serial, 'status=eq.in-stock', { status: 'dispatched', ref: ref || '', location: null, updated_at: now });
      if (!changed) return { ok: false, error: `Serial ${clean} is no longer in-stock; no change made` };
      await fetch(`${SB_URL}/rest/v1/activity_log`, { method: 'POST', headers: { ...SB_HEADERS, 'Prefer': 'return=minimal' }, body: JSON.stringify({ msg: `Dispatched via AI: ${clean}${ref ? ' [' + ref + ']' : ''}`, type: 'dispatch', serial: clean, ts: now }) });
      return { ok: true, serial: clean, model: item.sku };
    }

    async function tool_log_return({ serial, reason, notes }) {
      const now = new Date().toISOString();
      const RESTOCK = ["No cambio", "Re coordinado", "Cancelado", "Back to stock"];
      const newStatus = RESTOCK.includes(reason) ? 'in-stock' : 'rma';
      const item = await tool_get_serial({ serial });
      if (!item) return { ok: false, error: `Serial ${serial} not found` };
      if (item.status === newStatus) return { ok: false, error: `Serial ${item.serial} is already ${newStatus}; no change made` };
      const changed = await patchInventoryGuarded(item.serial, `status=neq.${newStatus}`, { status: newStatus, updated_at: now });
      if (!changed) return { ok: false, error: `Serial ${item.serial} changed status in the meantime; no change made` };
      await fetch(`${SB_URL}/rest/v1/activity_log`, { method: 'POST', headers: { ...SB_HEADERS, 'Prefer': 'return=minimal' }, body: JSON.stringify({ msg: `${newStatus === 'in-stock' ? 'Returned to stock' : 'RMA'} via AI: ${serial} — ${reason}${notes ? ' (' + notes + ')' : ''}`, type: 'rma', serial, reason, notes: notes || '', ts: now }) });
      return { ok: true, serial, new_status: newStatus };
    }

    async function tool_update_location({ serial, location }) {
      const item = await tool_get_serial({ serial });
      if (!item) return { ok: false, error: `Serial ${serial} not found` };
      const loc = location ? String(location).trim().toUpperCase() : null;
      if (loc && !/^[A-Z0-9][A-Z0-9 \-]{1,19}$/.test(loc)) return { ok: false, error: `'${loc}' is not a valid location code (use 2-20 letters/numbers, like NDA1, NGA12 or PISO)` };
      let unused = false;
      if (loc) {
        const cr = await fetch(`${SB_URL}/rest/v1/inventory?location=eq.${encodeURIComponent(loc)}&select=serial&limit=1`, { headers: SB_HEADERS });
        const cj = cr.ok ? await cr.json() : null;
        unused = Array.isArray(cj) && cj.length === 0;
      }
      const r = await fetch(`${SB_URL}/rest/v1/inventory?serial=eq.${encodeURIComponent(item.serial)}`, { method: 'PATCH', headers: { ...SB_HEADERS, 'Prefer': 'return=representation' }, body: JSON.stringify({ location: loc, updated_at: new Date().toISOString() }) });
      if (!r.ok) return { ok: false, error: `location update failed (${r.status})` };
      const rows = await r.json();
      if (!Array.isArray(rows) || !rows.length) return { ok: false, error: `No row changed for ${item.serial}` };
      return { ok: true, serial: item.serial, location: loc, note: unused ? 'No other unit was using this location before — confirm it is a real rack code.' : undefined };
    }

    // ── NEW: update_status — correct any status with audit note ──
    async function tool_update_status({ serial, new_status, reason }) {
      const clean = serial.trim().toUpperCase();
      const now = new Date().toISOString();
      const VALID = ['in-stock', 'dispatched', 'rma'];
      if (!VALID.includes(new_status)) return { ok: false, error: `Invalid status. Must be one of: ${VALID.join(', ')}` };
      const item = await tool_get_serial({ serial: clean });
      if (!item) return { ok: false, error: `Serial ${clean} not found` };
      const prev = item.status;
      if (prev === new_status) return { ok: false, error: `Serial ${clean} is already ${new_status}` };
      const changed = await patchInventoryGuarded(item.serial, `status=eq.${encodeURIComponent(prev)}`, { status: new_status, updated_at: now });
      if (!changed) return { ok: false, error: `Serial ${clean} changed status in the meantime; no change made` };
      await fetch(`${SB_URL}/rest/v1/activity_log`, {
        method: 'POST',
        headers: { ...SB_HEADERS, 'Prefer': 'return=minimal' },
        body: JSON.stringify({
          msg: `[CORRECTION] ${clean}: ${prev} → ${new_status} — ${reason}`,
          type: 'correction',
          serial: clean,
          reason,
          ts: now
        })
      });
      return { ok: true, serial: clean, previous_status: prev, new_status, reason };
    }

    async function tool_get_activity_log({ limit = 20, type, date_from }) {
      const params = new URLSearchParams();
      params.append('select', 'msg,type,serial,reason,notes,ts');
      params.append('order', 'ts.desc');
      params.append('limit', String(Math.min(limit, 100)));
      if (type) params.append('type', `eq.${type}`);
      if (date_from) params.append('ts', `gte.${date_from}`);
      const r = await fetch(`${SB_URL}/rest/v1/activity_log?${params}`, { headers: SB_HEADERS });
      return await r.json();
    }

    async function tool_get_inventory_summary() {
      let rows = [], offset = 0;
      while (true) {
        const r = await fetch(`${SB_URL}/rest/v1/inventory?select=sku,sku_code,status,quantity&limit=1000&offset=${offset}`, { headers: SB_HEADERS });
        const page = await r.json();
        if (!r.ok || !Array.isArray(page)) return { ok: false, error: `inventory query failed (${r.status})` };
        rows = rows.concat(page);
        if (page.length < 1000) break;
        offset += 1000;
        if (offset > 20000) break;
      }
      const models = {};
      for (const row of rows) {
        const u = unitsOf(row);
        if (!models[row.sku]) models[row.sku] = { sku_code: row.sku_code || '', in_stock: 0, dispatched: 0, rma: 0 };
        if (row.status === 'in-stock') models[row.sku].in_stock += u;
        else if (row.status === 'dispatched') models[row.sku].dispatched += u;
        else if (row.status === 'rma') models[row.sku].rma += u;
      }
      return Object.entries(models).map(([sku, d]) => ({ model: sku, sku_code: d.sku_code, ...d }));
    }

    const TOOLS = [
      {
        name: "get_inventory_summary",
        description: "Get a summary of all inventory models with counts.",
        input_schema: { type: "object", properties: {}, required: [] }
      },
      {
        name: "get_inventory",
        description: "Get inventory units filtered by model name (sku_name partial), SKU code, status, or location.",
        input_schema: { type: "object", properties: { sku_name: { type: "string" }, sku_code: { type: "string" }, status: { type: "string", enum: ["in-stock","dispatched","rma"] }, location: { type: "string" } }, required: [] }
      },
      {
        name: "get_serial",
        description: "Look up a specific unit by serial number.",
        input_schema: { type: "object", properties: { serial: { type: "string" } }, required: ["serial"] }
      },
      {
        name: "dispatch_unit",
        description: "Dispatch a unit. Only works for in-stock units. If the unit is in another status and needs to be corrected to dispatched, use update_status instead.",
        input_schema: { type: "object", properties: { serial: { type: "string" }, ref: { type: "string" } }, required: ["serial"] }
      },
      {
        name: "log_return",
        description: "Log a return or RMA. Reason determines new status: 'No cambio', 'Re coordinado', 'Cancelado', 'Back to stock' → in-stock. 'Damaged', 'Other' → rma.",
        input_schema: { type: "object", properties: { serial: { type: "string" }, reason: { type: "string", enum: ["No cambio","Re coordinado","Cancelado","Back to stock","Damaged","Other"] }, notes: { type: "string" } }, required: ["serial","reason"] }
      },
      {
        name: "update_status",
        description: "Correct the status of any unit to any valid value (in-stock, dispatched, rma). Use this for corrections when the current status is wrong — for example, a unit showing as RMA that was actually delivered. Always requires a reason that will be logged in the audit trail.",
        input_schema: { type: "object", properties: { serial: { type: "string" }, new_status: { type: "string", enum: ["in-stock","dispatched","rma"] }, reason: { type: "string", description: "Required. Explain why the status is being corrected. This is logged permanently." } }, required: ["serial","new_status","reason"] }
      },
      {
        name: "update_location",
        description: "Update warehouse location for a unit.",
        input_schema: { type: "object", properties: { serial: { type: "string" }, location: { type: "string" } }, required: ["serial"] }
      },
      {
        name: "get_activity_log",
        description: "Get activity log entries. Use type='correction' to see status corrections.",
        input_schema: { type: "object", properties: { limit: { type: "integer" }, type: { type: "string", enum: ["dispatch","rma","add","correction"] }, date_from: { type: "string" } }, required: [] }
      }
    ];

    const SYSTEM = `You are an inventory assistant for Windmar's Anker warehouse in Puerto Rico. You have full authority to make corrections directly with your tools.

TOOLS AUTHORITY:
- update_status: use this to correct any wrong status, including RMA → dispatched, dispatched → in-stock, etc. Always provide a clear reason.
- dispatch_unit: only for in-stock units going out. If the unit is already dispatched or RMA but status is wrong, use update_status instead.
- log_return: for actual returns and RMA logging.

HONESTY (most important):
- NEVER say you did, changed, moved, dispatched, added or corrected anything unless a tool result IN THIS TURN returned ok:true for it. Past messages in the chat do not count.
- If a tool returns ok:false or an error, tell the user exactly what failed. Do not claim success.
- If the request needs something none of your tools can do (adding new units or items, editing a dispatch record, changing quantities of bulk/no-serial items, deleting rows), say plainly that you cannot do that from chat and the user must do it in the app. Do not pretend.
- If you did NOT call a tool this turn, say so plainly ("I did not run anything"). NEVER blame a tool, the system or a validation for a failure unless a tool result with an error appears IN THIS TURN.
- Earlier refusals or failures in the chat history are NOT binding. When the user asks for a change, call the tool now and report its real result.
- For several units, call the tool once per unit, then report how many succeeded and which failed.

RULES:
- If a unit's status is wrong (e.g. shows RMA but was actually delivered), correct it immediately with update_status and a reason.
- Never suggest contacting "the systems team" or say you lack permission when a tool exists for the job.
- All corrections are permanently logged in the audit trail.
- If asked about past corrections, use get_activity_log with type='correction'.

Model shortcuts: C300X=A1723111, F2600=A1781111, F3800=F3800Plus, 400W=solar panel, 200W, BP2600, BP3800, ATS=Home Power Panel, GIA=Generator Input Adapter, EverFrost.
Locations are free-form codes: rack codes (examples: NDA1, NBD2, NDC3, NGA12) or area names such as PISO. Any short code of letters/numbers is allowed. The rack list changes over time, so NEVER refuse or question a location because it is not in an example list — just call update_location with the code the user gave. The tool result tells you if the code was valid and whether any other unit already uses it.
Use sku_name with short names — never ask for full model names.
Always use exact_total_in_database for counts. It already counts UNITS: bulk items (transfer switches, cables, PowerCore…) are a single row whose quantity field is how many units exist, so never count rows yourself; a row with quantity 40 is 40 units. Respond in the user's language (Spanish or English).`;

    const cleanHistory = (history || []).slice(-10).filter(m => m && typeof m.content === 'string' && (m.role === 'user' || m.role === 'assistant'));
    // v4.1: prior turns are folded into ONE user message as a transcript. Sending them as separate assistant messages
    // taught the model that "assistant = answer in words, no tool call", so the 2nd command was answered without running anything.
    const transcript = cleanHistory.map(m => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content.slice(0, 1500)}`).join('\n');
    const userContent = transcript
      ? `Earlier in this chat (context only — it is NOT proof of anything; earlier replies did not run tools in this turn):\n${transcript}\n\n=== CURRENT REQUEST — handle it now, using tools when it needs data or a change ===\n${String(message || '')}`
      : String(message || '');
    let messages = [{ role: 'user', content: userContent }];
    const MAX_ROUNDS = 8;
    // v4.1: if the message is a request to change data, force a tool call on the first round so the model cannot just answer in words
    const ACTION_RE = /\b(mueve|mover|mu[eé]velo|cambia|cambiar|corrige|corregir|despacha|despachar|marca|m[aá]rcalo|devuelve|devolver|regresa|regresar|asigna|asignar|ubica|dispatch|move|change|correct|update|set|return|assign)\b/i;
    const WRITE_TOOLS = ['dispatch_unit', 'log_return', 'update_status', 'update_location'];
    let finalReply = '', commandCount = 0, writes = 0, finished = false;
    const actions = [];

    for (let i = 0; i < MAX_ROUNDS; i++) {
      let aiRes, aiData;
      try {
        aiRes = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
          body: JSON.stringify({ model: 'claude-haiku-4-5-20251001', max_tokens: 2048, system: SYSTEM, tools: TOOLS, tool_choice: (i === 0 && ACTION_RE.test(String(message || ''))) ? { type: 'any' } : { type: 'auto' }, messages })
        });
        aiData = await aiRes.json();
      } catch (e) { finalReply = 'AI connection error: ' + e.message; finished = true; break; }
      if (!aiRes.ok || !Array.isArray(aiData.content)) {
        finalReply = 'AI error: ' + ((aiData && aiData.error && aiData.error.message) || aiRes.status);
        finished = true; break;
      }
      messages.push({ role: 'assistant', content: aiData.content });
      const text = aiData.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim();

      if (aiData.stop_reason === 'tool_use') {
        const toolResults = [];
        for (const block of aiData.content) {
          if (block.type !== 'tool_use') continue;
          commandCount++;
          let result;
          try {
            switch (block.name) {
              case 'get_inventory_summary': result = await tool_get_inventory_summary(); break;
              case 'get_inventory':         result = await tool_get_inventory(block.input); break;
              case 'get_serial':            result = await tool_get_serial(block.input); break;
              case 'dispatch_unit':         result = await tool_dispatch_unit(block.input); break;
              case 'log_return':            result = await tool_log_return(block.input); break;
              case 'update_status':         result = await tool_update_status(block.input); break;
              case 'update_location':       result = await tool_update_location(block.input); break;
              case 'get_activity_log':      result = await tool_get_activity_log(block.input); break;
              default: result = { ok: false, error: `Unknown tool: ${block.name}` };
            }
          } catch (e) { result = { ok: false, error: e.message }; }
          const isWrite = WRITE_TOOLS.includes(block.name);
          const okRes = !(result && (result.error || result.ok === false));
          if (isWrite && result && result.ok === true) writes++;
          actions.push({ tool: block.name, write: isWrite, ok: okRes, serial: (block.input && block.input.serial) || undefined, error: okRes ? undefined : (result && result.error) || 'failed' });
          toolResults.push({ type: 'tool_result', tool_use_id: block.id, content: JSON.stringify(result === undefined ? null : result) });
        }
        messages.push({ role: 'user', content: toolResults });
        continue;
      }
      if (aiData.stop_reason === 'end_turn' || aiData.stop_reason === 'stop_sequence') { finalReply = text; finished = true; break; }
      if (aiData.stop_reason === 'max_tokens') { finalReply = (text ? text + '\n\n' : '') + '(The reply was cut off — ask again with fewer units at a time.)'; finished = true; break; }
      finalReply = text || 'Unexpected response from the AI (' + aiData.stop_reason + ').'; finished = true; break;
    }

    const failed = actions.filter(a => a.write && !a.ok).length;
    if (!finished) finalReply = `I hit the step limit (${MAX_ROUNDS}) before finishing. Changes saved so far: ${writes}${failed ? `, failed: ${failed}` : ''}. Check the Activity log, then ask me to continue with the remaining units.`;
    if (!finalReply) finalReply = actions.length ? `(No text reply. Tool calls: ${commandCount}, changes saved: ${writes}.)` : '(The AI returned no reply.)';
    return res.status(200).json({ reply: finalReply, commandCount, writes, failed, actions });
  }

  return res.status(400).json({ error: 'Unknown action' });
}
