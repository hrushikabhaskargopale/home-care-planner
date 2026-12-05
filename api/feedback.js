module.exports = async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.method !== 'POST') return res.status(405).json({ ok: false });
  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) { b = {}; } }
  b = b && typeof b === 'object' ? b : {};
  const item = String(b.item || '').slice(0, 80);
  const verdict = ['useful', 'not_needed', 'new_yes', 'new_a_bit', 'new_no'].includes(b.verdict) ? b.verdict : null;
  if (!verdict) return res.status(400).json({ ok: false });
  console.log(JSON.stringify({ event: 'feedback', item, verdict }));
  return res.status(200).json({ ok: true });
};
