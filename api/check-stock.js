// Cron endpoint — checks low stock and emails alert via Resend
// Triggered by Vercel Cron once a day (see vercel.json)
// v4.1: counts UNITS (sum of quantity), so bulk / no-serial items (one row with quantity N) are measured correctly

export default async function handler(req, res) {
  const SB_URL = "https://sxwtqrxpqonyqkalcyuj.supabase.co";
  const SB_KEY = process.env.SUPABASE_KEY;
  const RESEND_KEY = process.env.RESEND_API_KEY;

  if (!SB_KEY || !RESEND_KEY) {
    return res.status(500).json({ error: 'Server misconfigured — missing keys' });
  }

  // legacy JWT keys (eyJ...) need Authorization; new sb_secret_ keys go in apikey only
  const SB_HEADERS = {
    'Content-Type': 'application/json',
    'apikey': SB_KEY,
    ...(SB_KEY.startsWith('eyJ') ? { 'Authorization': `Bearer ${SB_KEY}` } : {})
  };

  try {
    // Fetch full inventory, 1000 rows per page (works whatever max-rows Supabase is set to)
    let allRows = [], offset = 0;
    while (true) {
      const r = await fetch(`${SB_URL}/rest/v1/inventory?select=sku,sku_code,status,quantity&order=id.asc&limit=1000&offset=${offset}`, { headers: SB_HEADERS });
      const rows = await r.json();
      if (!r.ok || !Array.isArray(rows)) return res.status(500).json({ error: 'Inventory query failed', status: r.status });
      allRows = allRows.concat(rows);
      if (rows.length < 1000) break;
      offset += 1000;
      if (offset > 50000) break;
    }

    // Group by model, in units (a bulk row holds `quantity` units; serialized rows count 1)
    const models = {};
    for (const row of allRows) {
      const u = (row.quantity === null || row.quantity === undefined) ? 1 : (Number(row.quantity) || 0);
      if (!models[row.sku]) models[row.sku] = { skuCode: row.sku_code || '', total: 0, inStock: 0 };
      models[row.sku].total += u;
      if (row.status === 'in-stock') models[row.sku].inStock += u;
    }

    // Apply rule: Total >= 25 AND inStock <= 20
    const lowStock = Object.entries(models)
      .filter(([sku, d]) => d.total >= 25 && d.inStock <= 20)
      .map(([sku, d]) => ({ sku, skuCode: d.skuCode, total: d.total, inStock: d.inStock }));

    if (lowStock.length === 0) {
      return res.status(200).json({ ok: true, message: 'No low stock alerts', checked: Object.keys(models).length });
    }

    // Build email
    const rowsHtml = lowStock.map(m => `
      <tr>
        <td style="padding:8px 12px;border-bottom:1px solid #e0e0e0;">${m.sku}</td>
        <td style="padding:8px 12px;border-bottom:1px solid #e0e0e0;font-family:monospace;color:#666;">${m.skuCode}</td>
        <td style="padding:8px 12px;border-bottom:1px solid #e0e0e0;text-align:center;">${m.total}</td>
        <td style="padding:8px 12px;border-bottom:1px solid #e0e0e0;text-align:center;color:#d9534f;font-weight:bold;">${m.inStock}</td>
      </tr>`).join('');

    const html = `
      <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;">
        <h2 style="color:#1a1a1a;">⚠️ Alerta de Stock Bajo — Anker Warehouse</h2>
        <p style="color:#555;">Los siguientes modelos están en o por debajo del umbral de stock (20 unidades in-stock, con historial de 25+ unidades):</p>
        <table style="width:100%;border-collapse:collapse;margin-top:12px;">
          <thead>
            <tr style="background:#1a1a1a;color:#fff;">
              <th style="padding:8px 12px;text-align:left;">Modelo</th>
              <th style="padding:8px 12px;text-align:left;">SKU</th>
              <th style="padding:8px 12px;text-align:center;">Total</th>
              <th style="padding:8px 12px;text-align:center;">In Stock</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
        <p style="color:#999;font-size:12px;margin-top:16px;">Anker Inventory App — Chequeo automático diario</p>
      </div>`;

    const emailRes = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${RESEND_KEY}`
      },
      body: JSON.stringify({
        from: 'onboarding@resend.dev',
        to: 'sergio.romero@windmarhome.com',
        subject: `⚠️ Stock bajo — ${lowStock.length} modelo(s) requieren atención`,
        html
      })
    });

    const emailData = await emailRes.json();

    return res.status(200).json({ ok: true, alerted: lowStock, emailResult: emailData });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
