const { supabase, toId } = require('./utils/supabaseClient');

const isOfferLetter = (row) =>
    row.template === 'internship-offer-letter'
    || (typeof row.certificateLink === 'string' && /\/offer[-_]?letter/i.test(row.certificateLink));

const monthsText = (n) => `${n} Month${n > 1 ? 's' : ''}`;
const countVerified = (list) => (Array.isArray(list) ? list.filter((i) => i && i.status === 'verified').length : 0);

(async () => {
    const { data: certs, error } = await supabase
        .from('certificates')
        .select('_id, user, course, duration, template, certificateLink')
        .not('course', 'is', null);
    if (error) { console.log('ERR', error.message); return; }

    const userIds = [...new Set(certs.map((c) => toId(c.user)).filter(Boolean))];
    const { data: feeRows } = await supabase.from('fees').select('user, course, installments').in('user', userIds);
    const { data: enrollRows } = await supabase.from('enrollments').select('user, course, installments').in('user', userIds);

    const verifiedByKey = new Map();
    const bump = (key, list) => {
        const n = countVerified(list);
        if (n > 0) verifiedByKey.set(key, Math.max(verifiedByKey.get(key) || 0, n));
    };
    for (const f of feeRows || []) bump(`${toId(f.user)}:${toId(f.course)}`, f.installments);
    for (const e of enrollRows || []) bump(`${toId(e.user)}:${toId(e.course)}`, e.installments);

    let updated = 0;
    let skippedOffer = 0;
    let skippedNoVerified = 0;
    let alreadyOk = 0;

    for (const c of certs) {
        if (isOfferLetter(c)) { skippedOffer += 1; continue; }
        const verified = verifiedByKey.get(`${toId(c.user)}:${toId(c.course)}`) || 0;
        if (verified <= 0) { skippedNoVerified += 1; continue; }
        const want = monthsText(verified);
        if (String(c.duration || '').trim() === want) { alreadyOk += 1; continue; }
        const { error: updErr } = await supabase
            .from('certificates')
            .update({ duration: want, updatedAt: new Date().toISOString() })
            .eq('_id', c._id);
        if (updErr) { console.log(`FAIL ${c._id}: ${updErr.message}`); continue; }
        updated += 1;
        console.log(`updated: ${c._id} | ${JSON.stringify(c.duration)} -> "${want}"`);
    }

    console.log(`\nDone. updated=${updated} alreadyOk=${alreadyOk} offerLettersSkipped=${skippedOffer} noVerifiedChallansSkipped=${skippedNoVerified}`);
})();
