const { supabase, toId } = require('./utils/supabaseClient');

(async () => {
    // 1. Fee record structure — installment fields + status values
    const { data: fees } = await supabase.from('fees').select('*').limit(3);
    for (const f of fees || []) {
        console.log('FEE keys:', Object.keys(f).join(', '));
        console.log('  status=', f.status, 'feeStatus=', f.feeStatus, 'installments:');
        for (const ins of f.installments || []) console.log('   ', JSON.stringify(ins));
        console.log('---');
    }

    // 2. Every student certificate: stored duration vs verified challan count
    const { data: certs } = await supabase
        .from('certificates')
        .select('_id, user, course, skills, duration, passoutDate, issuedAt, template, type')
        .order('issuedAt', { ascending: false });

    console.log('\n=== CERTIFICATES ===');
    for (const c of certs || []) {
        const cid = toId(c.course);
        const uid = toId(c.user);
        if (!cid) continue; // teacher cert
        const { data: u } = await supabase.from('users').select('name, rollNo, role').eq('_id', uid).limit(1);
        if (u?.[0]?.role === 'teacher') continue;
        const { data: course } = await supabase.from('courses').select('title').eq('_id', cid).limit(1);
        const { data: feeRows } = await supabase.from('fees').select('installments, status').eq('user', uid).eq('course', cid).limit(1);
        const ins = feeRows?.[0]?.installments || [];
        const verified = ins.filter((i) => String(i.status || '').toLowerCase() === 'verified');
        console.log(`${u?.[0]?.name} (${u?.[0]?.rollNo}) | ${course?.[0]?.title}`);
        console.log(`   stored duration: ${JSON.stringify(c.duration)} | installments=${ins.length} verified=${verified.length} | passout=${c.passoutDate || c.issuedAt}`);
        if (ins.length) console.log(`   statuses: ${ins.map((i) => `${i.status}@${i.dueDate || i.date || '?'}`).join(', ')}`);
    }
})();
