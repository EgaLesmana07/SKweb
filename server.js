require('dotenv').config();
const express = require('express');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');

const app = express();
const PORT = process.env.PORT || 3000;

// MENGHUBUNGKAN KE DATABASE SUPABASE
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_KEY;

if (!supabaseUrl || !supabaseKey) {
  console.error("❌ ERROR: SUPABASE_URL atau SUPABASE_KEY tidak ditemukan di file .env");
  process.exit(1);
}

const supabase = createClient(supabaseUrl, supabaseKey);
console.log('✅ Terhubung sukses ke Cloud Database Supabase!');

// HELPER PENENTU TABEL DATABASE (LCM / ASSY)
function getDbSuffix(req) {
  const rawDb = (req.query?.db || req.body?.db || req.headers['x-db'] || 'lcm').toString().trim().toLowerCase();
  return rawDb === 'assy' ? 'assy' : 'lcm';
}

function getTable(baseName, req) {
  const cleanBase = baseName.replace(/_(lcm|assy)$/i, '');
  return `${cleanBase}_${getDbSuffix(req)}`;
}

// HELPER PENCATAT LOG AKTIVITAS (SEMUA ROLE TERMASUK SUPERADMIN)
async function recordActivityLog(req, { aksi, aktivitas, fallbackNama }) {
  try {
    const nama = String(
      req.headers['x-user-name'] ||
      req.body?.approvedBy ||
      req.body?.picker ||
      fallbackNama ||
      'System'
    ).trim();

    const divisi = String(
      req.headers['x-divisi'] ||
      getDbSuffix(req).toUpperCase()
    ).trim();

    const pic = String(
      req.headers['x-pic'] ||
      'All Brand'
    ).trim();

    const role = String(
      req.headers['x-role'] ||
      'System'
    ).trim();

    const now = new Date();
    const tanggal = now.toLocaleDateString('id-ID', {
      timeZone: 'Asia/Jakarta',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric'
    });

    const jam = now.toLocaleTimeString('id-ID', {
      timeZone: 'Asia/Jakarta',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    }).replace(/\./g, ':') + ' WIB';

    const basePayload = {
      nama,
      divisi,
      pic,
      role,
      aksi: String(aksi || '').toUpperCase(),
      aktivitas: String(aktivitas || '-'),
      tanggal,
      jam
    };

    // Percobaan 1: Insert lengkap dengan created_at
    let { error } = await supabase
      .from('data_log_aktivitas')
      .insert([{ ...basePayload, created_at: now.toISOString() }]);

    // Fallback otomatis jika kolom created_at belum ada di tabel Supabase
    if (error && error.message && error.message.includes('created_at')) {
      const retry1 = await supabase
        .from('data_log_aktivitas')
        .insert([basePayload]);
      error = retry1.error;
    }

    // Fallback otomatis jika kolom role belum ada di tabel Supabase
    if (error && error.message && error.message.includes('role')) {
      const { role: _ignoredRole, ...payloadWithoutRole } = basePayload;
      const retry2 = await supabase
        .from('data_log_aktivitas')
        .insert([payloadWithoutRole]);
      error = retry2.error;
    }

    if (error) {
      console.error('❌ Gagal mencatat log aktivitas ke Supabase:', error.message);
    }
  } catch (err) {
    console.error('❌ Exception saat mencatat log aktivitas:', err.message);
  }
}

// HELPER PENENTU HAK AKSES PIC BRAND (HSE / TSB / TCL / IFPD)
function getAllowedPrefixes(req) {
  const roleUpper = String(req.headers['x-role'] || req.query?.role || '').trim().replace(/\s+/g, '').toUpperCase();
  if (roleUpper === 'SUPERADMIN') return null;

  const picRaw = String(req.headers['x-pic'] || req.query?.pic || '').trim().toUpperCase();
  if (!picRaw || picRaw === 'ALL BRAND' || picRaw === 'ALLBRAND') return null;

  const tokens = picRaw.split(/[,;/]+/).map(t => t.trim()).filter(Boolean);
  const prefixes = [];
  tokens.forEach(t => {
    if (t === 'HSE' || t === 'HISENSE') prefixes.push('HSE');
    else if (t === 'TSB' || t === 'TOSHIBA') prefixes.push('TSB');
    else if (t === 'TCL') prefixes.push('TCL');
    else if (t === 'IFPD') prefixes.push('IFPD');
    else prefixes.push(t);
  });
  return prefixes.length > 0 ? prefixes : null;
}

function matchesAllowedLocation(lokasiStr, prefixes) {
  if (!prefixes || prefixes.length === 0) return true;
  if (!lokasiStr) return false;
  const tokens = String(lokasiStr).split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
  return tokens.some(tok => prefixes.some(pref => tok.startsWith(pref)));
}

function applyLocationPicFilter(query, prefixes) {
  if (!prefixes || prefixes.length === 0) return query;
  const orConditions = [];
  prefixes.forEach(p => {
    orConditions.push(`lokasi.ilike.${p}%`);
    orConditions.push(`lokasi.ilike.% ${p}%`);
    orConditions.push(`lokasi.ilike.%,${p}%`);
  });
  return query.or(orConditions.join(','));
}

// Pengaturan batas payload JSON diperbesar hingga 10mb untuk memfasilitasi import data massal
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(express.static(__dirname));

// Route Utama (Landing Page)
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// ==========================================
// --- API OTENTIKASI & MANAJEMEN USER ---
// ==========================================

// API LOGIN USER (VALIDASI DIVISI & DATABASE LCM / ASSY)
app.post('/api/login', async (req, res) => {
  const { username, password, db } = req.body;
  const targetDb = (db || req.headers['x-db'] || 'lcm').toString().trim().toUpperCase() === 'ASSY' ? 'ASSY' : 'LCM';

  try {
    const { data, error } = await supabase
      .from('data_users')
      .select('*')
      .eq('username', username)
      .eq('password', password)
      .maybeSingle();

    if (error) throw error;

    if (!data) {
      return res.json({ success: false, message: 'Username atau Password salah!' });
    }

    const roleUpper = String(data.role || '').trim().replace(/\s+/g, '').toUpperCase();
    const divisiRaw = String(data.divisi || '').trim();
    const divisiUpper = divisiRaw.replace(/\s+/g, '').toUpperCase();

    // Validasi akses divisi (SuperAdmin dan All Divisi bebas masuk ke LCM maupun ASSY)
    if (roleUpper !== 'SUPERADMIN' && divisiUpper !== 'ALLDIVISI') {
      if (divisiUpper !== targetDb) {
        return res.json({
          success: false,
          message: `Anda tidak memiliki akses di database ${targetDb}!`
        });
      }
    }

    res.json({
      success: true,
      role: data.role,
      fullName: data.fullName,
      username: data.username,
      divisi: data.divisi || '',
      pic: data.pic || ''
    });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Terjadi kesalahan sistem saat login', error: err.message });
  }
});

// API REGISTER PENGGUNA BARU (SUPERADMIN ONLY)
app.post('/api/register', async (req, res) => {
  const { username, password, role, fullName, divisi, pic } = req.body;
  
  if (!username || !password || !role || !fullName) {
      return res.status(400).json({ success: false, message: 'Semua kolom wajib diisi!' });
  }

  try {
    const { data: existingUser, error: checkError } = await supabase
      .from('data_users')
      .select('username')
      .eq('username', username)
      .maybeSingle();

    if (checkError) throw checkError;

    if (existingUser) {
      return res.status(400).json({ success: false, message: 'Username sudah digunakan, silakan pilih yang lain!' });
    }

    const { error: insertError } = await supabase
      .from('data_users')
      .insert([{
        username,
        password,
        role,
        fullName,
        divisi: divisi || 'All Divisi',
        pic: pic || 'All Brand'
      }]);

    if (insertError) throw insertError;

    await recordActivityLog(req, {
      aksi: 'INPUT',
      aktivitas: `Menambah akun pengguna baru: ${fullName} (@${username}) - Role: ${role}, Divisi: ${divisi || 'All Divisi'}, PIC: ${pic || 'All Brand'}`
    });

    res.json({ success: true, message: 'Akun berhasil didaftarkan!' });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal membuat akun', error: err.message });
  }
});

// API MEMPERBARUI INFORMASI USER
app.put('/api/users/:rowNum', async (req, res) => {
  const rowNum = req.params.rowNum;
  const { username, password, role, fullName, divisi, pic } = req.body;

  if (!username || !password || !role || !fullName) {
    return res.status(400).json({ success: false, message: 'Semua kolom wajib diisi!' });
  }

  try {
    const { data: existingUser, error: checkError } = await supabase
      .from('data_users')
      .select('id')
      .eq('username', username)
      .neq('id', rowNum)
      .maybeSingle();

    if (checkError) throw checkError;

    if (existingUser) {
      return res.status(400).json({ success: false, message: 'Username sudah digunakan oleh akun lain!' });
    }

    const { error: updateError } = await supabase
      .from('data_users')
      .update({
        username,
        password,
        role,
        fullName,
        ...(divisi !== undefined && { divisi }),
        ...(pic !== undefined && { pic })
      })
      .eq('id', rowNum);

    if (updateError) throw updateError;

    await recordActivityLog(req, {
      aksi: 'EDIT',
      aktivitas: `Mengubah data akun pengguna: ${fullName} (@${username}) - Role: ${role}, Divisi: ${divisi || '-'}, PIC: ${pic || '-'}`
    });

    res.json({ success: true, message: 'Data pengguna berhasil diperbarui!' });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal memperbarui data pengguna', error: err.message });
  }
});

// API MENGHAPUS USER
app.delete('/api/users/:rowNum', async (req, res) => {
  try {
    const { data: targetUser } = await supabase
      .from('data_users')
      .select('fullName, username, role')
      .eq('id', req.params.rowNum)
      .maybeSingle();

    const { error } = await supabase
      .from('data_users')
      .delete()
      .eq('id', req.params.rowNum);

    if (error) throw error;

    await recordActivityLog(req, {
      aksi: 'DELETE',
      aktivitas: `Menghapus akun pengguna: ${targetUser ? `${targetUser.fullName} (@${targetUser.username} - ${targetUser.role})` : `ID ${req.params.rowNum}`}`
    });

    res.json({ success: true, message: 'Akun pengguna berhasil dihapus!' });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal menghapus pengguna', error: err.message });
  }
});

// API MENDAPATKAN SEMUA DAFTAR USER
app.get('/api/users', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('data_users')
      .select('id, username, password, role, fullName, divisi, pic')
      .order('id', { ascending: false });

    if (error) throw error;
    
    const formattedData = data.map(u => ({ ...u, rowNum: u.id }));
    res.json({ success: true, data: formattedData });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal mengambil data pengguna', error: err.message });
  }
});

// ==========================================
// --- API LOG AKTIVITAS (SUPERADMIN ONLY) ---
// ==========================================

app.get('/api/log-aktivitas', async (req, res) => {
  const roleUpper = String(req.headers['x-role'] || req.query?.role || '').trim().replace(/\s+/g, '').toUpperCase();
  if (roleUpper !== 'SUPERADMIN') {
    return res.status(403).json({ success: false, message: 'Akses ditolak. Menu khusus SuperAdmin.' });
  }

  const search = req.query.search ? req.query.search.trim().toLowerCase() : '';
  const aksiFilter = req.query.aksi ? req.query.aksi.trim().toUpperCase() : 'ALL';
  const page = parseInt(req.query.page) || 1;
  const pageSize = parseInt(req.query.pageSize) || 50;
  const offset = (page - 1) * pageSize;

  try {
    let query = supabase.from('data_log_aktivitas').select('*', { count: 'exact' });

    if (aksiFilter && aksiFilter !== 'ALL') {
      query = query.eq('aksi', aksiFilter);
    }

    if (search) {
      query = query.or(
        `nama.ilike.%${search}%,divisi.ilike.%${search}%,pic.ilike.%${search}%,role.ilike.%${search}%,aksi.ilike.%${search}%,aktivitas.ilike.%${search}%,tanggal.ilike.%${search}%,jam.ilike.%${search}%`
      );
    }

    const { data, count, error } = await query
      .range(offset, offset + pageSize - 1)
      .order('id', { ascending: false });

    if (error) {
      if (error.code === '42P01' || (error.message && (error.message.includes('does not exist') || error.message.includes('schema cache')))) {
        return res.json({
          success: true,
          data: [],
          totalPages: 0,
          currentPage: 1,
          totalItems: 0,
          totalInput: 0,
          totalEdit: 0,
          totalDelete: 0,
          tableMissing: true
        });
      }
      throw error;
    }

    const { count: totalInput } = await supabase
      .from('data_log_aktivitas')
      .select('*', { count: 'exact', head: true })
      .eq('aksi', 'INPUT');

    const { count: totalEdit } = await supabase
      .from('data_log_aktivitas')
      .select('*', { count: 'exact', head: true })
      .eq('aksi', 'EDIT');

    const { count: totalDelete } = await supabase
      .from('data_log_aktivitas')
      .select('*', { count: 'exact', head: true })
      .eq('aksi', 'DELETE');

    res.json({
      success: true,
      data: data || [],
      totalPages: Math.ceil((count || 0) / pageSize),
      currentPage: page,
      totalItems: count || 0,
      totalInput: totalInput || 0,
      totalEdit: totalEdit || 0,
      totalDelete: totalDelete || 0,
      tableMissing: false
    });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal mengambil log aktivitas', error: err.message });
  }
});

// ==========================================
// --- API AUTOCOMPLETE & DATABASE MASTER ---
// ==========================================

// API AUTOCOMPLETE (Mengambil Master Data dan Kalkulasi Pending)
app.get('/api/autocomplete', async (req, res) => {
  const masterTable = getTable('data_master', req);
  const pendingTable = getTable('data_sc_pending', req);
  let allData = [];
  let pageNum = 0;
  const limitVal = 1000;

  try {
    while (true) {
      const { data: chunk, error } = await supabase
        .from(masterTable)
        .select('id, lokasi, model, pn, description, yp, ys')
        .range(pageNum * limitVal, (pageNum + 1) * limitVal - 1);

      if (error) throw error;
      if (!chunk || chunk.length === 0) break;
      
      allData = allData.concat(chunk);
      if (chunk.length < limitVal) break;
      pageNum++;
    }

    const { data: pendingData, error: pendingError } = await supabase
        .from(pendingTable)
        .select('pn, lokasi, yp, ys');
    
    if (pendingError) throw pendingError;

    const pendingMap = {};
    if (pendingData) {
        pendingData.forEach(p => {
            const key = `${p.pn}_${p.lokasi}`;
            if (!pendingMap[key]) pendingMap[key] = { yp: 0, ys: 0 };
            pendingMap[key].yp += (parseInt(p.yp) || 0);
            pendingMap[key].ys += (parseInt(p.ys) || 0);
        });
    }

    const result = allData.map(item => {
        const key = `${item.pn}_${item.lokasi}`;
        const p = pendingMap[key] || { yp: 0, ys: 0 };
        return {
            ...item,
            pending_yp: p.yp,
            pending_ys: p.ys,
            available_yp: Math.max(0, (parseInt(item.yp) || 0) - p.yp),
            available_ys: Math.max(0, (parseInt(item.ys) || 0) - p.ys)
        };
    });

    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal mengambil data autocomplete', error: err.message });
  }
});

// API READ DATABASE MASTER
app.get('/api/database', async (req, res) => {
  const masterTable = getTable('data_master', req);
  const search = req.query.search ? req.query.search.toLowerCase() : "";
  const page = parseInt(req.query.page) || 1;
  const pageSize = parseInt(req.query.pageSize) || 50;
  const offset = (page - 1) * pageSize;

  try {
    let query = supabase.from(masterTable).select('*', { count: 'exact' });

    if (search) {
      query = query.or(`lokasi.ilike.%${search}%,model.ilike.%${search}%,pn.ilike.%${search}%,description.ilike.%${search}%`);
    }

    const { data, count, error } = await query
      .range(offset, offset + pageSize - 1)
      .order('id', { ascending: false });

    if (error) throw error;

    let allModels = [];
    let pageNum = 0;
    const limitVal = 1000;
    while (true) {
      const { data: chunk, error: chunkErr } = await supabase
        .from(masterTable)
        .select('model, lokasi')
        .range(pageNum * limitVal, (pageNum + 1) * limitVal - 1);
      
      if (chunkErr) throw chunkErr;
      if (!chunk || chunk.length === 0) break;
      
      allModels = allModels.concat(chunk.map(item => item.model));
      if (chunk.length < limitVal) break;
      pageNum++;
    }
    const uniqueModels = new Set(allModels.filter(Boolean)).size;

    const formattedData = data.map(d => ({ ...d, rowNum: d.id }));
    res.json({ 
      success: true, 
      data: formattedData, 
      totalPages: Math.ceil(count / pageSize), 
      currentPage: page, 
      totalItems: count, 
      uniqueModels 
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// API BATCH IMPORT DATABASE MASTER
app.post('/api/database/batch', async (req, res) => {
  const masterTable = getTable('data_master', req);
  const dbLabel = getDbSuffix(req).toUpperCase();
  const { items } = req.body;
  if (!items || items.length === 0) {
    return res.status(400).json({ success: false, message: 'Data CSV kosong atau tidak valid!' });
  }

  try {
    const recordsToInsert = [];
    const recordsToUpdate = [];

    for (const item of items) {
      const lokasi = item.lokasi || '';
      const model = item.model || '';
      const pn = item.pn || '';
      const pn1 = item.pn1 || '';
      const description = item.description || '';
      const ypVal = parseInt(item.yp) || 0;
      const ysVal = parseInt(item.ys) || 0;
      const totalVal = ypVal + ysVal;

      if (!pn) continue;

      const { data: existingItem, error: checkError } = await supabase
        .from(masterTable)
        .select('id, yp, ys')
        .eq('pn', pn)
        .eq('lokasi', lokasi)
        .maybeSingle();

      if (checkError) throw checkError;

      if (existingItem) {
        recordsToUpdate.push({
          id: existingItem.id,
          lokasi,
          model,
          pn,
          pn1,
          description,
          yp: ypVal,
          ys: ysVal,
          total: totalVal
        });
      } else {
        recordsToInsert.push({
          lokasi,
          model,
          pn,
          pn1,
          description,
          yp: ypVal,
          ys: ysVal,
          total: totalVal
        });
      }
    }

    if (recordsToInsert.length > 0) {
      const { error: insertError } = await supabase
        .from(masterTable)
        .insert(recordsToInsert);
      
      if (insertError) throw insertError;
    }

    if (recordsToUpdate.length > 0) {
      for (const record of recordsToUpdate) {
        const { error: updateError } = await supabase
          .from(masterTable)
          .update({
            model: record.model,
            pn1: record.pn1,
            description: record.description,
            yp: record.yp,
            ys: record.ys,
            total: record.total
          })
          .eq('id', record.id);

        if (updateError) throw updateError;
      }
    }

    await recordActivityLog(req, {
      aksi: 'INPUT',
      aktivitas: `[${dbLabel}] Import batch CSV Database Master (${recordsToInsert.length} data baru, ${recordsToUpdate.length} data diperbarui)`
    });

    res.json({ 
      success: true, 
      message: 'Batch Import Database Master berhasil!', 
      count: recordsToInsert.length + recordsToUpdate.length,
      inserted: recordsToInsert.length,
      updated: recordsToUpdate.length
    });

  } catch (error) {
    res.status(500).json({ success: false, message: 'Gagal mengimpor database master', error: error.message });
  }
});

// API TAMBAH DATA DATABASE MASTER
app.post('/api/database', async (req, res) => {
  const masterTable = getTable('data_master', req);
  const dbLabel = getDbSuffix(req).toUpperCase();
  const { lokasi, model, pn, pn1, description, yp, ys } = req.body;
  const ypVal = parseInt(yp) || 0;
  const ysVal = parseInt(ys) || 0;

  try {
    // CEK DUPLIKASI DATA SEBELUM INSERT
    const { data: existingItem, error: checkError } = await supabase
      .from(masterTable)
      .select('id')
      .eq('pn', pn)
      .eq('lokasi', lokasi)
      .maybeSingle();

    if (checkError) throw checkError;
    if (existingItem) {
      return res.status(400).json({ success: false, message: `Data dengan PN '${pn}' di lokasi '${lokasi}' sudah terdaftar!` });
    }

    const { data, error } = await supabase
      .from(masterTable)
      .insert([{ lokasi, model, pn, pn1, description, yp: ypVal, ys: ysVal, total: ypVal + ysVal }])
      .select('id')
      .single();

    if (error) throw error;

    await recordActivityLog(req, {
      aksi: 'INPUT',
      aktivitas: `[${dbLabel}] Menambah data master baru - PN: ${pn}, Model: ${model || '-'}, Lokasi: ${lokasi || '-'}`
    });

    res.json({ success: true, rowNum: data.id });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal menambah data master', error: err.message });
  }
});

// API MEMPERBARUI SATU DATA MASTER
app.put('/api/database/:rowNum', async (req, res) => {
  const masterTable = getTable('data_master', req);
  const dbLabel = getDbSuffix(req).toUpperCase();
  const { lokasi, model, pn, pn1, description, yp, ys } = req.body;
  const ypVal = parseInt(yp) || 0;
  const ysVal = parseInt(ys) || 0;

  try {
    // CEK DUPLIKASI DATA (Kecuali baris ini sendiri)
    const { data: existingItem, error: checkError } = await supabase
      .from(masterTable)
      .select('id')
      .eq('pn', pn)
      .eq('lokasi', lokasi)
      .neq('id', req.params.rowNum)
      .maybeSingle();

    if (checkError) throw checkError;
    if (existingItem) {
      return res.status(400).json({ success: false, message: `Gagal Update. Data dengan PN '${pn}' di lokasi '${lokasi}' sudah digunakan oleh item lain!` });
    }

    const { error } = await supabase
      .from(masterTable)
      .update({ lokasi, model, pn, pn1, description, yp: ypVal, ys: ysVal, total: ypVal + ysVal })
      .eq('id', req.params.rowNum);

    if (error) throw error;

    await recordActivityLog(req, {
      aksi: 'EDIT',
      aktivitas: `[${dbLabel}] Mengedit data master - PN: ${pn}, Model: ${model || '-'}, Lokasi: ${lokasi || '-'} (YP: ${ypVal}, YS: ${ysVal})`
    });

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal memperbarui data master', error: err.message });
  }
});


// ==============================================================
// BLOK API DELETE DATABASE MASTER (TELAH DIBERSIHKAN DARI DUPLIKAT)
// ==============================================================

// 1. API MENGHAPUS BANYAK DATA MASTER SEKALIGUS (BULK DELETE)
// HARUS DITETAPKAN LEBIH DULU DARI /:rowNum
app.delete('/api/database/bulk', async (req, res) => {
  const masterTable = getTable('data_master', req);
  const dbLabel = getDbSuffix(req).toUpperCase();
  const { ids } = req.body;
  
  if (!ids || !Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ success: false, message: 'Tidak ada data yang dipilih untuk dihapus.' });
  }

  try {
    const numericIds = ids.map(id => parseInt(id, 10)).filter(id => !isNaN(id));

    const { error } = await supabase
      .from(masterTable)
      .delete()
      .in('id', numericIds);

    if (error) throw error;

    await recordActivityLog(req, {
      aksi: 'DELETE',
      aktivitas: `[${dbLabel}] Menghapus massal ${numericIds.length} item dari Database Master`
    });

    res.json({ success: true, message: `${numericIds.length} data berhasil dihapus dari Master Database!` });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal menghapus data massal', error: err.message });
  }
});

// 2. API MENGHAPUS SATU DATA MASTER
app.delete('/api/database/:rowNum', async (req, res) => {
  const masterTable = getTable('data_master', req);
  const dbLabel = getDbSuffix(req).toUpperCase();
  try {
    const { data: targetItem } = await supabase
      .from(masterTable)
      .select('pn, model, lokasi')
      .eq('id', req.params.rowNum)
      .maybeSingle();

    const { error } = await supabase
      .from(masterTable)
      .delete()
      .eq('id', req.params.rowNum);

    if (error) throw error;

    await recordActivityLog(req, {
      aksi: 'DELETE',
      aktivitas: `[${dbLabel}] Menghapus data master - ${targetItem ? `PN: ${targetItem.pn}, Model: ${targetItem.model || '-'}, Lokasi: ${targetItem.lokasi || '-'}` : `ID: ${req.params.rowNum}`}`
    });

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal menghapus data master', error: err.message });
  }
});
// ==============================================================


// ==========================================
// --- API HISTORY SC (RIWAYAT KARTU STOK) ---
// ==========================================

// API READ HISTORY SC
app.get('/api/history', async (req, res) => {
  const historyScTable = getTable('data_history_sc', req);
  const search = req.query.search ? req.query.search.toLowerCase() : "";
  const page = parseInt(req.query.page) || 1;
  const pageSize = parseInt(req.query.pageSize) || 50;
  const offset = (page - 1) * pageSize;

  try {
    let query = supabase.from(historyScTable).select('*', { count: 'exact' });

    if (search) {
      query = query.or(`pn.ilike.%${search}%,model.ilike.%${search}%,lokasi.ilike.%${search}%,keterangan.ilike.%${search}%,no_ro.ilike.%${search}%,picker.ilike.%${search}%,approval.ilike.%${search}%`);
    }

    const { data, count, error } = await query
      .range(offset, offset + pageSize - 1)
      .order('id', { ascending: false });

    if (error) throw error;

    const { count: totalIn } = await supabase.from(historyScTable).select('*', { count: 'exact', head: true }).eq('in_out', 'IN');
    const { count: totalOut } = await supabase.from(historyScTable).select('*', { count: 'exact', head: true }).eq('in_out', 'OUT');

    const formattedData = data.map(d => ({ 
      ...d, 
      rowNum: d.id, 
      type: d.in_out, 
      noRo: d.no_ro,
      waktu: d.waktu ? new Date(d.waktu).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }) : '-'
    }));

    res.json({ 
      success: true, 
      data: formattedData, 
      totalPages: Math.ceil(count / pageSize), 
      currentPage: page, 
      totalItems: count, 
      totalIn: totalIn || 0, 
      totalOut: totalOut || 0 
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// API EDIT LOG TRANSAKSI HISTORY 
app.put('/api/history/:rowNum', async (req, res) => {
  const historyScTable = getTable('data_history_sc', req);
  const masterTable = getTable('data_master', req);
  const dbLabel = getDbSuffix(req).toUpperCase();
  const rowNum = req.params.rowNum;
  const { lokasi, model, pn, material, odf, yp, ys, type, keterangan, noRo, picker, approval } = req.body;
  const newYP = Number(yp) || 0;
  const newYS = Number(ys) || 0;

  try {
    const { data: oldItem, error: errOld } = await supabase.from(historyScTable).select('*').eq('id', rowNum).single();
    if (errOld || !oldItem) return res.status(404).json({ success: false, message: 'Data log history tidak ditemukan' });

    const oldMultiplier = (oldItem.in_out === 'IN') ? -1 : 1; 
    const revertYPChange = (Number(oldItem.yp) || 0) * oldMultiplier;
    const revertYSChange = (Number(oldItem.ys) || 0) * oldMultiplier;

    const { data: oldMaster } = await supabase.from(masterTable).select('id, yp, ys').eq('pn', oldItem.pn).eq('lokasi', oldItem.lokasi).maybeSingle();
    
    if (oldMaster) {
      const revertYP = Math.max(0, Number(oldMaster.yp) + revertYPChange);
      const revertYS = Math.max(0, Number(oldMaster.ys) + revertYSChange);
      await supabase.from(masterTable).update({ yp: revertYP, ys: revertYS, total: revertYP + revertYS }).eq('id', oldMaster.id);
    }

    const newMultiplier = (type === 'IN') ? 1 : -1; 
    const applyYPChange = newYP * newMultiplier;
    const applyYSChange = newYS * newMultiplier;

    const { data: newMaster } = await supabase.from(masterTable).select('id, yp, ys').eq('pn', pn).eq('lokasi', lokasi).maybeSingle();
    
    if (newMaster) {
      const applyYP = Math.max(0, Number(newMaster.yp) + applyYPChange);
      const applyYS = Math.max(0, Number(newMaster.ys) + applyYSChange);
      await supabase.from(masterTable).update({ yp: applyYP, ys: applyYS, total: applyYP + applyYS }).eq('id', newMaster.id);
    }

    const { error: updateError } = await supabase
      .from(historyScTable)
      .update({ 
        lokasi, model, pn, material, odf, 
        yp: newYP, ys: newYS, in_out: type, keterangan, no_ro: noRo,
        ...(picker !== undefined && { picker }),
        ...(approval !== undefined && { approval })
      })
      .eq('id', rowNum);

    if (updateError) throw updateError;

    await recordActivityLog(req, {
      aksi: 'EDIT',
      aktivitas: `[${dbLabel}] Mengedit log History SC - PN: ${pn}, Lokasi: ${lokasi}, Tipe: ${type} (YP: ${newYP}, YS: ${newYS}, Ket: ${keterangan || '-'})`
    });

    res.json({ success: true, message: 'Data history berhasil diperbarui!' });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal memperbarui data', error: err.message });
  }
});

// API MENGHAPUS SATU LOG HISTORY (DENGAN REVERT STOK MASTER)
app.delete('/api/history/:rowNum', async (req, res) => {
  const historyScTable = getTable('data_history_sc', req);
  const masterTable = getTable('data_master', req);
  const dbLabel = getDbSuffix(req).toUpperCase();
  try {
    const rowNum = req.params.rowNum;
    const { data: item, error: fetchErr } = await supabase
      .from(historyScTable)
      .select('*')
      .eq('id', rowNum)
      .single();

    if (fetchErr || !item) {
      return res.status(404).json({ success: false, message: 'Data history tidak ditemukan' });
    }

    // Revert stok di Master Database
    const { data: mRow } = await supabase
      .from(masterTable)
      .select('id, yp, ys')
      .eq('pn', item.pn)
      .eq('lokasi', item.lokasi)
      .maybeSingle();

    if (mRow) {
      let newYP = Number(mRow.yp) || 0;
      let newYS = Number(mRow.ys) || 0;
      if (item.in_out === 'IN') {
        newYP = Math.max(0, newYP - (Number(item.yp) || 0));
        newYS = Math.max(0, newYS - (Number(item.ys) || 0));
      } else if (item.in_out === 'OUT') {
        newYP += (Number(item.yp) || 0);
        newYS += (Number(item.ys) || 0);
      }
      await supabase
        .from(masterTable)
        .update({ yp: newYP, ys: newYS, total: newYP + newYS })
        .eq('id', mRow.id);
    }

    const { error: delErr } = await supabase
      .from(historyScTable)
      .delete()
      .eq('id', rowNum);

    if (delErr) throw delErr;

    await recordActivityLog(req, {
      aksi: 'DELETE',
      aktivitas: `[${dbLabel}] Menghapus log History SC - PN: ${item.pn}, Lokasi: ${item.lokasi}, Tipe: ${item.in_out} (YP: ${item.yp || 0}, YS: ${item.ys || 0})`
    });

    res.json({ success: true, message: 'Data history berhasil dihapus dan stok master disesuaikan kembali!' });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal menghapus log history', error: err.message });
  }
});


// ==========================================
// --- API SC PENDING (PROSES OUT) ---
// ==========================================

// API READ PENDING LIST
app.get('/api/pending', async (req, res) => {
  const pendingTable = getTable('data_sc_pending', req);
  const search = req.query.search ? req.query.search.toLowerCase() : "";
  const page = parseInt(req.query.page) || 1;
  const pageSize = parseInt(req.query.pageSize) || 50;
  const offset = (page - 1) * pageSize;

  try {
    let query = supabase.from(pendingTable).select('*', { count: 'exact' });

    if (search) {
      query = query.or(`pn.ilike.%${search}%,model.ilike.%${search}%,lokasi.ilike.%${search}%,keterangan.ilike.%${search}%,picker.ilike.%${search}%`);
    }

    const { data, count, error } = await query
      .range(offset, offset + pageSize - 1)
      .order('id', { ascending: false });

    if (error) throw error;

    const formattedData = data.map(d => ({ 
      ...d, 
      rowNum: d.id, 
      type: d.in_out, 
      noRo: d.no_ro,
      waktu: d.waktu ? new Date(d.waktu).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }) : '-'
    }));

    res.json({ success: true, data: formattedData, totalPages: Math.ceil(count / pageSize), currentPage: page, totalItems: count });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// API CANCEL / DELETE PENDING TRANSACTION
app.delete('/api/pending/:rowNum', async (req, res) => {
  const pendingTable = getTable('data_sc_pending', req);
  const dbLabel = getDbSuffix(req).toUpperCase();
  try {
    const { data: targetItem } = await supabase
      .from(pendingTable)
      .select('pn, lokasi, yp, ys')
      .eq('id', req.params.rowNum)
      .maybeSingle();

    const { error } = await supabase.from(pendingTable).delete().eq('id', req.params.rowNum);
    if (error) throw error;

    await recordActivityLog(req, {
      aksi: 'DELETE',
      aktivitas: `[${dbLabel}] Menghapus transaksi SC Pending - ${targetItem ? `PN: ${targetItem.pn}, Lokasi: ${targetItem.lokasi} (YP: ${targetItem.yp || 0}, YS: ${targetItem.ys || 0})` : `ID: ${req.params.rowNum}`}`
    });

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal membatalkan transaksi pending', error: err.message });
  }
});

// API APPROVE PENDING OUT
app.post('/api/pending/approve/:rowNum', async (req, res) => {
  const pendingTable = getTable('data_sc_pending', req);
  const masterTable = getTable('data_master', req);
  const historyScTable = getTable('data_history_sc', req);
  const dbLabel = getDbSuffix(req).toUpperCase();
  const rowNum = req.params.rowNum;
  const { approvedBy } = req.body; 

  try {
    const { data: item, error: errPending } = await supabase.from(pendingTable).select('*').eq('id', rowNum).single();
    if (errPending || !item) return res.status(504).json({ success: false, message: 'Data pending tidak ditemukan' });

    const { data: mRow, error: errM } = await supabase.from(masterTable).select('id, yp, ys').eq('pn', item.pn).eq('lokasi', item.lokasi).maybeSingle();
    if (errM || !mRow) return res.status(500).json({ success: false, message: `Item master untuk PN: ${item.pn} di Lokasi: ${item.lokasi} tidak ditemukan` });

    const reqYP = Number(item.yp) || 0;
    const reqYS = Number(item.ys) || 0;
    
    // Validasi stok master sebelum approve SC Pending (OUT)
    if (Number(mRow.yp) < reqYP) {
      return res.status(400).json({ success: false, message: `Stok YP di Master tidak mencukupi! (Tersedia: ${mRow.yp}, Dibutuhkan: ${reqYP})` });
    }
    if (Number(mRow.ys) < reqYS) {
      return res.status(400).json({ success: false, message: `Stok YS di Master tidak mencukupi! (Tersedia: ${mRow.ys}, Dibutuhkan: ${reqYS})` });
    }

    const newYP = Number(mRow.yp) - reqYP;
    const newYS = Number(mRow.ys) - reqYS;
    const newTotal = newYP + newYS;

    const { error: errUp } = await supabase.from(masterTable).update({ yp: newYP, ys: newYS, total: newTotal }).eq('id', mRow.id);
    if (errUp) throw errUp;

    const { error: errHist } = await supabase.from(historyScTable).insert([{
        lokasi: item.lokasi, model: item.model, pn: item.pn, material: item.material, waktu: item.waktu, 
        odf: item.odf, yp: item.yp, ys: item.ys, in_out: item.in_out, keterangan: item.keterangan, 
        no_ro: item.no_ro, status: 'APPROVED', picker: item.picker || 'System', approval: approvedBy || 'Admin'
      }]);
    if (errHist) throw errHist;

    await supabase.from(pendingTable).delete().eq('id', rowNum);

    await recordActivityLog(req, {
      aksi: 'EDIT',
      aktivitas: `[${dbLabel}] Approve SC Pending (OUT) - PN: ${item.pn}, Lokasi: ${item.lokasi} (YP: ${reqYP}, YS: ${reqYS})`,
      fallbackNama: approvedBy
    });

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal meng-approve transaksi', error: err.message });
  }
});


// ==========================================
// --- API NG PENDING & HISTORY NG ---
// ==========================================

// API READ NG PENDING LIST
app.get('/api/ng-pending', async (req, res) => {
  const ngPendingTable = getTable('data_ng_pending', req);
  const search = req.query.search ? req.query.search.toLowerCase() : "";
  const page = parseInt(req.query.page) || 1;
  const pageSize = parseInt(req.query.pageSize) || 50;
  const offset = (page - 1) * pageSize;

  try {
    let query = supabase.from(ngPendingTable).select('*', { count: 'exact' });

    if (search) {
      query = query.or(`pn.ilike.%${search}%,model.ilike.%${search}%,lokasi.ilike.%${search}%,picker.ilike.%${search}%`);
    }

    const { data, count, error } = await query
      .range(offset, offset + pageSize - 1)
      .order('id', { ascending: false });

    if (error) throw error;

    const formattedData = data.map(d => ({ 
      ...d, 
      rowNum: d.id, 
      type: d.in_out, 
      noRo: d.no_ro,
      waktu: d.waktu ? new Date(d.waktu).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }) : '-'
    }));

    res.json({ success: true, data: formattedData, totalPages: Math.ceil(count / pageSize), currentPage: page, totalItems: count });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// API CANCEL / DELETE NG PENDING
app.delete('/api/ng-pending/:rowNum', async (req, res) => {
  const ngPendingTable = getTable('data_ng_pending', req);
  const dbLabel = getDbSuffix(req).toUpperCase();
  try {
    const { data: targetItem } = await supabase
      .from(ngPendingTable)
      .select('pn, lokasi, yp, ys')
      .eq('id', req.params.rowNum)
      .maybeSingle();

    const { error } = await supabase.from(ngPendingTable).delete().eq('id', req.params.rowNum);
    if (error) throw error;

    await recordActivityLog(req, {
      aksi: 'DELETE',
      aktivitas: `[${dbLabel}] Menghapus transaksi NG Pending - ${targetItem ? `PN: ${targetItem.pn}, Lokasi: ${targetItem.lokasi} (YP: ${targetItem.yp || 0}, YS: ${targetItem.ys || 0})` : `ID: ${req.params.rowNum}`}`
    });

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal membatalkan NG pending', error: err.message });
  }
});

// API EDIT NG PENDING
app.put('/api/ng-pending/:rowNum', async (req, res) => {
  const ngPendingTable = getTable('data_ng_pending', req);
  const dbLabel = getDbSuffix(req).toUpperCase();
  const { odf, yp, ys, type, noRo } = req.body;
  try {
    const { data: targetItem } = await supabase
      .from(ngPendingTable)
      .select('pn, lokasi')
      .eq('id', req.params.rowNum)
      .maybeSingle();

    const { error } = await supabase
      .from(ngPendingTable)
      .update({ odf, yp, ys, in_out: type, no_ro: noRo })
      .eq('id', req.params.rowNum);
    if (error) throw error;

    await recordActivityLog(req, {
      aksi: 'EDIT',
      aktivitas: `[${dbLabel}] Mengedit NG Pending - ${targetItem ? `PN: ${targetItem.pn}, Lokasi: ${targetItem.lokasi}` : `ID: ${req.params.rowNum}`} (Tipe: ${type}, YP: ${yp}, YS: ${ys})`
    });

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal update NG pending', error: err.message });
  }
});

// API APPROVE NG PENDING
app.post('/api/ng-pending/approve/:rowNum', async (req, res) => {
  const ngPendingTable = getTable('data_ng_pending', req);
  const masterTable = getTable('data_master', req);
  const historyScTable = getTable('data_history_sc', req);
  const historyNgTable = getTable('data_history_ng', req);
  const dbLabel = getDbSuffix(req).toUpperCase();
  const rowNum = req.params.rowNum;
  const { approvedBy } = req.body; 

  try {
    const { data: item, error: errPending } = await supabase.from(ngPendingTable).select('*').eq('id', rowNum).single();
    if (errPending || !item) return res.status(404).json({ success: false, message: 'Data NG pending tidak ditemukan' });

    const { data: mRow, error: errM } = await supabase.from(masterTable).select('id, yp, ys').eq('pn', item.pn).eq('lokasi', item.lokasi).maybeSingle();
    
    // Sesuaikan Logic IN/OUT terhadap stok Master saat Approve NG
    if (mRow) {
      let newYP = Number(mRow.yp);
      let newYS = Number(mRow.ys);
      
      if(item.in_out === 'OUT') {
        const reqYP = Number(item.yp) || 0;
        const reqYS = Number(item.ys) || 0;
        
        // Validasi stok master sebelum approve NG Pending (OUT)
        if (newYP < reqYP) {
          return res.status(400).json({ success: false, message: `Stok YP di Master tidak mencukupi! (Tersedia: ${newYP}, Dibutuhkan: ${reqYP})` });
        }
        if (newYS < reqYS) {
          return res.status(400).json({ success: false, message: `Stok YS di Master tidak mencukupi! (Tersedia: ${newYS}, Dibutuhkan: ${reqYS})` });
        }
        
        newYP = newYP - reqYP;
        newYS = newYS - reqYS;
      } else if (item.in_out === 'IN') {
        newYP = newYP + (Number(item.yp) || 0);
        newYS = newYS + (Number(item.ys) || 0);
      }
      
      await supabase.from(masterTable).update({ yp: newYP, ys: newYS, total: newYP + newYS }).eq('id', mRow.id);
    } else {
      if (item.in_out === 'OUT') {
        return res.status(400).json({ success: false, message: 'Data Master tidak ditemukan untuk Lokasi dan PN ini. Approve OUT ditolak.' });
      }
    }

    // Insert ke History SC Master
    const { error: errHist } = await supabase.from(historyScTable).insert([{
        lokasi: item.lokasi, model: item.model, pn: item.pn, material: item.material, waktu: item.waktu, 
        odf: item.odf, yp: item.yp, ys: item.ys, in_out: item.in_out, keterangan: item.keterangan, 
        no_ro: item.no_ro, status: 'APPROVED', picker: item.picker || 'System', approval: approvedBy || 'Admin'
    }]);
    if (errHist) throw errHist;

    // Insert ke Tabel Khusus History NG
    const { error: errHistNg } = await supabase.from(historyNgTable).insert([{
        lokasi: item.lokasi, model: item.model, pn: item.pn, material: item.material, waktu: item.waktu, 
        odf: item.odf, yp: item.yp, ys: item.ys, in_out: item.in_out, keterangan: item.keterangan, 
        no_ro: item.no_ro, picker: item.picker || 'System', approval: approvedBy || 'Admin'
    }]);
    if (errHistNg) throw errHistNg;

    await supabase.from(ngPendingTable).delete().eq('id', rowNum);

    await recordActivityLog(req, {
      aksi: 'EDIT',
      aktivitas: `[${dbLabel}] Approve NG Pending (${item.in_out}) - PN: ${item.pn}, Lokasi: ${item.lokasi} (YP: ${item.yp || 0}, YS: ${item.ys || 0})`,
      fallbackNama: approvedBy
    });

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal meng-approve NG', error: err.message });
  }
});

// API READ HISTORY NG LIST
app.get('/api/history-ng', async (req, res) => {
  const historyNgTable = getTable('data_history_ng', req);
  const search = req.query.search ? req.query.search.toLowerCase() : "";
  const page = parseInt(req.query.page) || 1;
  const pageSize = parseInt(req.query.pageSize) || 50;
  const offset = (page - 1) * pageSize;

  try {
    let query = supabase.from(historyNgTable).select('*', { count: 'exact' });
    if (search) query = query.or(`pn.ilike.%${search}%,model.ilike.%${search}%,lokasi.ilike.%${search}%,picker.ilike.%${search}%`);
    const { data, count, error } = await query.range(offset, offset + pageSize - 1).order('id', { ascending: false });
    if (error) throw error;
    const formattedData = data.map(d => ({ ...d, rowNum: d.id, type: d.in_out, noRo: d.no_ro, waktu: d.waktu ? new Date(d.waktu).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }) : '-' }));
    res.json({ success: true, data: formattedData, totalPages: Math.ceil(count / pageSize), currentPage: page, totalItems: count });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// ==========================================
// --- API SHORTAGE PENDING & HISTORY SHORTAGE ---
// ==========================================

// API READ SHORTAGE PENDING LIST
app.get('/api/shortage-pending', async (req, res) => {
  const shortagePendingTable = getTable('data_shortage_pending', req);
  const search = req.query.search ? req.query.search.toLowerCase() : "";
  const page = parseInt(req.query.page) || 1;
  const pageSize = parseInt(req.query.pageSize) || 50;
  const offset = (page - 1) * pageSize;

  try {
    let query = supabase.from(shortagePendingTable).select('*', { count: 'exact' });

    if (search) {
      query = query.or(`pn.ilike.%${search}%,model.ilike.%${search}%,lokasi.ilike.%${search}%,picker.ilike.%${search}%`);
    }

    const { data, count, error } = await query
      .range(offset, offset + pageSize - 1)
      .order('id', { ascending: false });

    if (error) throw error;

    const formattedData = data.map(d => ({ 
      ...d, 
      rowNum: d.id, 
      type: d.in_out, 
      noRo: d.no_ro,
      waktu: d.waktu ? new Date(d.waktu).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }) : '-'
    }));

    res.json({ success: true, data: formattedData, totalPages: Math.ceil(count / pageSize), currentPage: page, totalItems: count });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// API CANCEL / DELETE SHORTAGE PENDING
app.delete('/api/shortage-pending/:rowNum', async (req, res) => {
  const shortagePendingTable = getTable('data_shortage_pending', req);
  const dbLabel = getDbSuffix(req).toUpperCase();
  try {
    const { data: targetItem } = await supabase
      .from(shortagePendingTable)
      .select('pn, lokasi, yp, ys')
      .eq('id', req.params.rowNum)
      .maybeSingle();

    const { error } = await supabase.from(shortagePendingTable).delete().eq('id', req.params.rowNum);
    if (error) throw error;

    await recordActivityLog(req, {
      aksi: 'DELETE',
      aktivitas: `[${dbLabel}] Menghapus transaksi Shortage Pending - ${targetItem ? `PN: ${targetItem.pn}, Lokasi: ${targetItem.lokasi} (YP: ${targetItem.yp || 0}, YS: ${targetItem.ys || 0})` : `ID: ${req.params.rowNum}`}`
    });

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal membatalkan Shortage pending', error: err.message });
  }
});

// API EDIT SHORTAGE PENDING
app.put('/api/shortage-pending/:rowNum', async (req, res) => {
  const shortagePendingTable = getTable('data_shortage_pending', req);
  const dbLabel = getDbSuffix(req).toUpperCase();
  const { odf, yp, ys, type, noRo } = req.body;
  try {
    const { data: targetItem } = await supabase
      .from(shortagePendingTable)
      .select('pn, lokasi')
      .eq('id', req.params.rowNum)
      .maybeSingle();

    const { error } = await supabase
      .from(shortagePendingTable)
      .update({ odf, yp, ys, in_out: type, no_ro: noRo })
      .eq('id', req.params.rowNum);
    if (error) throw error;

    await recordActivityLog(req, {
      aksi: 'EDIT',
      aktivitas: `[${dbLabel}] Mengedit Shortage Pending - ${targetItem ? `PN: ${targetItem.pn}, Lokasi: ${targetItem.lokasi}` : `ID: ${req.params.rowNum}`} (Tipe: ${type}, YP: ${yp}, YS: ${ys})`
    });

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal update Shortage pending', error: err.message });
  }
});

// API APPROVE SHORTAGE PENDING
app.post('/api/shortage-pending/approve/:rowNum', async (req, res) => {
  const shortagePendingTable = getTable('data_shortage_pending', req);
  const masterTable = getTable('data_master', req);
  const historyScTable = getTable('data_history_sc', req);
  const historyShortageTable = getTable('data_history_shortage', req);
  const dbLabel = getDbSuffix(req).toUpperCase();
  const rowNum = req.params.rowNum;
  const { approvedBy } = req.body; 

  try {
    const { data: item, error: errPending } = await supabase.from(shortagePendingTable).select('*').eq('id', rowNum).single();
    if (errPending || !item) return res.status(404).json({ success: false, message: 'Data Shortage pending tidak ditemukan' });

    const { data: mRow, error: errM } = await supabase.from(masterTable).select('id, yp, ys').eq('pn', item.pn).eq('lokasi', item.lokasi).maybeSingle();
    
    // Validasi stok master sebelum approve Shortage Pending
    if (mRow) {
      let newYP = Number(mRow.yp);
      let newYS = Number(mRow.ys);
      
      if(item.in_out === 'OUT') {
        const reqYP = Number(item.yp) || 0;
        const reqYS = Number(item.ys) || 0;
        
        // Cek kecukupan stok sebelum dikurangi
        if (newYP < reqYP) {
          return res.status(400).json({ success: false, message: `Stok YP di Master tidak mencukupi! (Tersedia: ${newYP}, Dibutuhkan: ${reqYP})` });
        }
        if (newYS < reqYS) {
          return res.status(400).json({ success: false, message: `Stok YS di Master tidak mencukupi! (Tersedia: ${newYS}, Dibutuhkan: ${reqYS})` });
        }
        
        newYP -= reqYP;
        newYS -= reqYS;
      } else if (item.in_out === 'IN') {
        newYP += (Number(item.yp) || 0);
        newYS += (Number(item.ys) || 0);
      }
      
      await supabase.from(masterTable).update({ yp: newYP, ys: newYS, total: newYP + newYS }).eq('id', mRow.id);
    } else {
      // Jika data master belum ada, tidak bisa approve transaksi OUT
      if (item.in_out === 'OUT') {
        return res.status(400).json({ success: false, message: 'Data Master tidak ditemukan untuk Lokasi dan PN ini. Approve OUT ditolak.' });
      }
    }

    // Insert ke History SC Master
    const { error: errHist } = await supabase.from(historyScTable).insert([{
        lokasi: item.lokasi, model: item.model, pn: item.pn, material: item.material, waktu: item.waktu, 
        odf: item.odf, yp: item.yp, ys: item.ys, in_out: item.in_out, keterangan: item.keterangan, 
        no_ro: item.no_ro, status: 'APPROVED', picker: item.picker || 'System', approval: approvedBy || 'Admin'
    }]);
    if (errHist) throw errHist;

    // Insert ke Tabel Khusus History Shortage
    const { error: errHistShortage } = await supabase.from(historyShortageTable).insert([{
        lokasi: item.lokasi, model: item.model, pn: item.pn, material: item.material, waktu: item.waktu, 
        odf: item.odf, yp: item.yp, ys: item.ys, in_out: item.in_out, keterangan: item.keterangan, 
        no_ro: item.no_ro, picker: item.picker || 'System', approval: approvedBy || 'Admin'
    }]);
    if (errHistShortage) throw errHistShortage;

    await supabase.from(shortagePendingTable).delete().eq('id', rowNum);

    await recordActivityLog(req, {
      aksi: 'EDIT',
      aktivitas: `[${dbLabel}] Approve Shortage Pending (${item.in_out}) - PN: ${item.pn}, Lokasi: ${item.lokasi} (YP: ${item.yp || 0}, YS: ${item.ys || 0})`,
      fallbackNama: approvedBy
    });

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal meng-approve Shortage', error: err.message });
  }
});

// API READ HISTORY SHORTAGE LIST
app.get('/api/history-shortage', async (req, res) => {
  const historyShortageTable = getTable('data_history_shortage', req);
  const search = req.query.search ? req.query.search.toLowerCase() : "";
  const page = parseInt(req.query.page) || 1;
  const pageSize = parseInt(req.query.pageSize) || 50;
  const offset = (page - 1) * pageSize;

  try {
    let query = supabase.from(historyShortageTable).select('*', { count: 'exact' });
    if (search) query = query.or(`pn.ilike.%${search}%,model.ilike.%${search}%,lokasi.ilike.%${search}%,picker.ilike.%${search}%`);
    const { data, count, error } = await query.range(offset, offset + pageSize - 1).order('id', { ascending: false });
    if (error) throw error;
    const formattedData = data.map(d => ({ ...d, rowNum: d.id, type: d.in_out, noRo: d.no_ro, waktu: d.waktu ? new Date(d.waktu).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }) : '-' }));
    res.json({ success: true, data: formattedData, totalPages: Math.ceil(count / pageSize), currentPage: page, totalItems: count });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// ==========================================
// --- API BULK ACTIONS (APPROVE & DELETE) ---
// ==========================================

// API BULK DELETE (Global untuk Pending & History dengan Revert Stok)
app.post('/api/bulk-delete', async (req, res) => {
  const { table, ids } = req.body;
  if (!table || !ids || !ids.length) return res.status(400).json({ success: false, message: 'Data tidak valid' });
  const targetTable = getTable(table, req);
  const masterTable = getTable('data_master', req);
  const dbLabel = getDbSuffix(req).toUpperCase();
  const cleanBase = table.replace(/_(lcm|assy)$/i, '');

  const tableLabelMap = {
    data_history_sc: 'History SC',
    data_history_ng: 'History NG',
    data_history_shortage: 'History Shortage',
    data_sc_pending: 'SC Pending',
    data_ng_pending: 'NG Pending',
    data_shortage_pending: 'Shortage Pending'
  };
  const tableLabel = tableLabelMap[cleanBase] || cleanBase;

  try {
      // Ambil detail item sebelum dihapus untuk pencatatan log aktivitas
      const { data: targetItems } = await supabase
        .from(targetTable)
        .select('*')
        .in('id', ids);

      // Revert Stok jika tabel yang dihapus adalah History SC
      if (cleanBase === 'data_history_sc' && Array.isArray(targetItems)) {
        for (const item of targetItems) {
          const { data: mRow } = await supabase.from(masterTable).select('id, yp, ys').eq('pn', item.pn).eq('lokasi', item.lokasi).maybeSingle();
          if (mRow) {
            let newYP = Number(mRow.yp) || 0;
            let newYS = Number(mRow.ys) || 0;
            if (item.in_out === 'IN') {
              newYP = Math.max(0, newYP - (Number(item.yp) || 0));
              newYS = Math.max(0, newYS - (Number(item.ys) || 0));
            } else if (item.in_out === 'OUT') {
              newYP += (Number(item.yp) || 0);
              newYS += (Number(item.ys) || 0);
            }
            await supabase.from(masterTable).update({ yp: newYP, ys: newYS, total: newYP + newYS }).eq('id', mRow.id);
          }
        }
      }

      const { error } = await supabase.from(targetTable).delete().in('id', ids);
      if (error) throw error;

      let detailText = `[${dbLabel}] Menghapus ${ids.length} data pada ${tableLabel}`;
      if (Array.isArray(targetItems) && targetItems.length > 0) {
        const preview = targetItems
          .slice(0, 3)
          .map(it => `PN: ${it.pn || '-'}, Model: ${it.model || '-'}, Lokasi: ${it.lokasi || '-'} (YP: ${it.yp || 0}, YS: ${it.ys || 0})`)
          .join('; ');
        const extra = targetItems.length > 3 ? ` (+${targetItems.length - 3} item lainnya)` : '';
        detailText += ` - ${preview}${extra}`;
      }

      await recordActivityLog(req, {
        aksi: 'DELETE',
        aktivitas: detailText
      });

      res.json({ success: true, message: `${ids.length} data berhasil dihapus.` });
  } catch(err) { 
      res.status(500).json({ success: false, message: err.message }); 
  }
});

// API BULK APPROVE PENDING (SC, NG, Shortage)
app.post('/api/bulk-approve', async (req, res) => {
  const { type, ids, approvedBy } = req.body; 
  if (!ids || !ids.length) return res.status(400).json({ success: false, message: 'Tidak ada data dipilih' });

  const tablePending = getTable(type === 'ng' ? 'data_ng_pending' : type === 'shortage' ? 'data_shortage_pending' : 'data_sc_pending', req);
  const tableHistory = type === 'ng' ? getTable('data_history_ng', req) : type === 'shortage' ? getTable('data_history_shortage', req) : null;
  const masterTable = getTable('data_master', req);
  const historyScTable = getTable('data_history_sc', req);
  const dbLabel = getDbSuffix(req).toUpperCase();

  let successCount = 0; 
  let errors = [];

  for (const id of ids) {
      try {
          const { data: item, error: errPending } = await supabase.from(tablePending).select('*').eq('id', id).single();
          if (errPending || !item) throw new Error(`Baris ID ${id} tidak ditemukan`);

          const { data: mRow } = await supabase.from(masterTable).select('id, yp, ys').eq('pn', item.pn).eq('lokasi', item.lokasi).maybeSingle();
          
          if (mRow) {
              let newYP = Number(mRow.yp); let newYS = Number(mRow.ys);
              if(item.in_out === 'OUT') {
                  const reqYP = Number(item.yp) || 0; const reqYS = Number(item.ys) || 0;
                  if (newYP < reqYP) throw new Error(`Stok YP di Master tidak cukup (PN: ${item.pn})`);
                  if (newYS < reqYS) throw new Error(`Stok YS di Master tidak cukup (PN: ${item.pn})`);
                  newYP -= reqYP; newYS -= reqYS;
              } else if (item.in_out === 'IN') {
                  newYP += (Number(item.yp) || 0); newYS += (Number(item.ys) || 0);
              }
              await supabase.from(masterTable).update({ yp: newYP, ys: newYS, total: newYP + newYS }).eq('id', mRow.id);
          } else if (item.in_out === 'OUT') {
              throw new Error(`Data Master ${item.pn} tidak ditemukan`);
          }

          // Insert ke History SC Master
          await supabase.from(historyScTable).insert([{
              lokasi: item.lokasi, model: item.model, pn: item.pn, material: item.material, waktu: item.waktu, 
              odf: item.odf, yp: item.yp, ys: item.ys, in_out: item.in_out, keterangan: item.keterangan, 
              no_ro: item.no_ro, status: 'APPROVED', picker: item.picker || 'System', approval: approvedBy || 'Admin'
          }]);

          // Insert ke Spesifik History
          if (tableHistory) {
              await supabase.from(tableHistory).insert([{
                  lokasi: item.lokasi, model: item.model, pn: item.pn, material: item.material, waktu: item.waktu, 
                  odf: item.odf, yp: item.yp, ys: item.ys, in_out: item.in_out, keterangan: item.keterangan, 
                  no_ro: item.no_ro, picker: item.picker || 'System', approval: approvedBy || 'Admin'
              }]);
          }

          await supabase.from(tablePending).delete().eq('id', id);
          successCount++;
      } catch(e) { 
          errors.push(e.message); 
      }
  }

  if (successCount > 0) {
      await recordActivityLog(req, {
        aksi: 'EDIT',
        aktivitas: `[${dbLabel}] Approve massal ${successCount} transaksi (${String(type || 'sc').toUpperCase()} Pending)`,
        fallbackNama: approvedBy
      });
  }

  if (successCount === 0) {
      res.status(400).json({ success: false, message: `Gagal semua: ${errors[0]}` });
  } else {
      res.json({ success: true, message: `Berhasil: ${successCount} baris. Gagal: ${errors.length} baris.` });
  }
});


// ==========================================
// --- API INPUT TRANSAKSI BATCH (IN/OUT) ---
// ==========================================

app.post('/api/transactions/batch', async (req, res) => {
  const ngPendingTable = getTable('data_ng_pending', req);
  const shortagePendingTable = getTable('data_shortage_pending', req);
  const masterTable = getTable('data_master', req);
  const historyScTable = getTable('data_history_sc', req);
  const scPendingTable = getTable('data_sc_pending', req);
  const dbLabel = getDbSuffix(req).toUpperCase();
  const allowedPrefixes = getAllowedPrefixes(req);

  const { items, picker } = req.body; 
  const transactionItems = items || req.body; 
  const defaultPicker = picker || 'System';

  if (!transactionItems || transactionItems.length === 0) {
    return res.status(400).json({ success: false, message: 'Item transaksi kosong' });
  }

  const waktuSekarang = new Date().toISOString();
  let errors = [];
  let succeededSummaries = [];
  
  const sessionPendingYP = {};
  const sessionPendingYS = {};

  try {
    for (const item of transactionItems) {
      const ypVal = parseInt(item.yp) || 0;
      const ysVal = parseInt(item.ys) || 0;
      const itemPicker = item.picker || defaultPicker; 

      if (allowedPrefixes && !matchesAllowedLocation(item.lokasi, allowedPrefixes)) {
        errors.push(`Akses Ditolak: Lokasi '${item.lokasi}' bukan wewenang PIC Brand Anda.`);
        continue;
      }
      
      // LOGIC KHUSUS NG PENDING
      if (item.keterangan === 'NG Pending') {
        await supabase.from(ngPendingTable).insert([{
            lokasi: item.lokasi, model: item.model, pn: item.pn, material: item.material, waktu: waktuSekarang, 
            odf: item.odf, yp: ypVal, ys: ysVal, in_out: item.type, keterangan: item.keterangan, 
            no_ro: item.noRo, status: 'PROSES', picker: itemPicker
        }]);
        succeededSummaries.push(`${item.pn} (${item.type} - NG Pending, YP:${ypVal}, YS:${ysVal})`);
        continue; // Langsung ke item transaksi berikutnya (jangan jalankan logic IN/OUT standard di bawahnya)
      } else if (item.keterangan === 'Dipakai Shortage') {
        await supabase.from(shortagePendingTable).insert([{
            lokasi: item.lokasi, model: item.model, pn: item.pn, material: item.material, waktu: waktuSekarang, 
            odf: item.odf, yp: ypVal, ys: ysVal, in_out: item.type, keterangan: item.keterangan, 
            no_ro: item.noRo, status: 'PROSES', picker: itemPicker
        }]);
        succeededSummaries.push(`${item.pn} (${item.type} - Dipakai Shortage, YP:${ypVal}, YS:${ysVal})`);
        continue;
      }

      if (item.type === 'IN') {
        const { data: mRow, error: findError } = await supabase
          .from(masterTable)
          .select('id, yp, ys')
          .eq('pn', item.pn)
          .eq('lokasi', item.lokasi)
          .maybeSingle();

        if (findError) throw findError;

        if (mRow) {
          const newYP = Number(mRow.yp) + ypVal;
          const newYS = Number(mRow.ys) + ysVal;
          await supabase.from(masterTable).update({ yp: newYP, ys: newYS, total: newYP + newYS }).eq('id', mRow.id);

          await supabase.from(historyScTable).insert([{
              lokasi: item.lokasi, model: item.model, pn: item.pn, material: item.material, waktu: waktuSekarang, 
              odf: item.odf, yp: ypVal, ys: ysVal, in_out: 'IN', keterangan: item.keterangan, 
              no_ro: item.noRo, status: 'APPROVED', picker: itemPicker, approval: 'AUTO'
            }]);
          succeededSummaries.push(`${item.pn} (IN - ${item.keterangan || '-'}, YP:${ypVal}, YS:${ysVal})`);
        } else {
          errors.push(`Gagal IN: PN '${item.pn}' di Lokasi '${item.lokasi}' tidak terdaftar di Database Master.`);
        }
      } else {
        const { data: mRow, error: findError } = await supabase
          .from(masterTable)
          .select('yp, ys')
          .eq('pn', item.pn)
          .eq('lokasi', item.lokasi)
          .maybeSingle();
        
        if (findError) throw findError;

        if (!mRow) {
          errors.push(`Gagal OUT: PN '${item.pn}' di Lokasi '${item.lokasi}' tidak ditemukan di Master.`);
          continue;
        }

        const { data: pendingRows, error: pendingError } = await supabase
          .from(scPendingTable)
          .select('yp, ys')
          .eq('pn', item.pn)
          .eq('lokasi', item.lokasi);

        if (pendingError) throw pendingError;

        let totalPendingYP = 0;
        let totalPendingYS = 0;
        if (pendingRows) {
            pendingRows.forEach(p => {
                totalPendingYP += (parseInt(p.yp) || 0);
                totalPendingYS += (parseInt(p.ys) || 0);
            });
        }

        const key = `${item.pn}_${item.lokasi}`;
        const currentSessionYP = sessionPendingYP[key] || 0;
        const currentSessionYS = sessionPendingYS[key] || 0;

        const availableYP = Math.max(0, (parseInt(mRow.yp) || 0) - totalPendingYP - currentSessionYP);
        const availableYS = Math.max(0, (parseInt(mRow.ys) || 0) - totalPendingYS - currentSessionYS);

        if (ypVal > availableYP || ysVal > availableYS) {
            errors.push(`Gagal OUT: Baris '${item.pn}' - Melebihi ketersediaan. (Sisa Stok Available -> YP: ${availableYP}, YS: ${availableYS})`);
            continue;
        }

        sessionPendingYP[key] = currentSessionYP + ypVal;
        sessionPendingYS[key] = currentSessionYS + ysVal;

        await supabase.from(scPendingTable).insert([{
            lokasi: item.lokasi, model: item.model, pn: item.pn, material: item.material, waktu: waktuSekarang, 
            odf: item.odf, yp: ypVal, ys: ysVal, in_out: 'OUT', keterangan: item.keterangan, 
            no_ro: item.noRo, status: 'PROSES', picker: itemPicker
          }]);
        succeededSummaries.push(`${item.pn} (OUT - ${item.keterangan || '-'}, YP:${ypVal}, YS:${ysVal})`);
      }
    }

    if (succeededSummaries.length > 0) {
      const previewList = succeededSummaries.slice(0, 3).join('; ') + (succeededSummaries.length > 3 ? ` (+${succeededSummaries.length - 3} item lainnya)` : '');
      await recordActivityLog(req, {
        aksi: 'INPUT',
        aktivitas: `[${dbLabel}] Input transaksi ${succeededSummaries.length} item: ${previewList}`,
        fallbackNama: defaultPicker
      });
    }
    
    if (errors.length > 0) {
      res.status(400).json({ success: false, message: errors.join('\n') });
    } else {
      res.json({ success: true });
    }
  } catch (err) {
    res.status(500).json({ success: false, message: 'Gagal memproses batch transaksi', error: err.message });
  }
});


// ==========================================
// --- API GRAFIK & ANALISA ---
// ==========================================

app.get('/api/chart-summary', async (req, res) => {
  const historyScTable = getTable('data_history_sc', req);
  try {
    const { startDate, endDate, pn, noRo } = req.query;
    let query = supabase.from(historyScTable).select('keterangan, lokasi');

    if (startDate) query = query.gte('waktu', startDate + 'T00:00:00.000Z');
    if (endDate) query = query.lte('waktu', endDate + 'T23:59:59.999Z');
    if (pn) query = query.ilike('pn', `%${pn}%`);
    if (noRo) query = query.ilike('no_ro', `%${noRo}%`);

    const { data, error } = await query;
    if (error) throw error;
    
    const summary = {};
    (data || []).forEach(r => { 
      if (r.keterangan) summary[r.keterangan] = (summary[r.keterangan] || 0) + 1;
    });
    res.json(summary);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/drilldown', async (req, res) => {
  const historyScTable = getTable('data_history_sc', req);
  const { keterangan, startDate, endDate, pn, noRo } = req.query;
  try {
    let logsQuery = supabase.from(historyScTable).select('lokasi, model, pn, material, waktu, yp, ys').eq('keterangan', keterangan).order('id', { ascending: false }).limit(30);
    let groupQuery = supabase.from(historyScTable).select('material, yp, ys, lokasi').eq('keterangan', keterangan);

    if (startDate) {
        logsQuery = logsQuery.gte('waktu', startDate + 'T00:00:00.000Z');
        groupQuery = groupQuery.gte('waktu', startDate + 'T00:00:00.000Z');
    }
    if (endDate) {
        logsQuery = logsQuery.lte('waktu', endDate + 'T23:59:59.999Z');
        groupQuery = groupQuery.lte('waktu', endDate + 'T23:59:59.999Z');
    }
    if (pn) {
        logsQuery = logsQuery.ilike('pn', `%${pn}%`);
        groupQuery = groupQuery.ilike('pn', `%${pn}%`);
    }
    if (noRo) {
        logsQuery = logsQuery.ilike('no_ro', `%${noRo}%`);
        groupQuery = groupQuery.ilike('no_ro', `%${noRo}%`);
    }

    const { data: logsRows, error: errLogs } = await logsQuery;
    if (errLogs) throw errLogs;

    const { data: allGroupData, error: errGroup } = await groupQuery;
    if (errGroup) throw errGroup;

    const materialGroups = {};
    (allGroupData || []).forEach(g => {
      const mat = g.material || '-';
      if (!materialGroups[mat]) materialGroups[mat] = { yp: 0, ys: 0 };
      materialGroups[mat].yp += (Number(g.yp) || 0);
      materialGroups[mat].ys += (Number(g.ys) || 0);
    });

    const formattedLogs = (logsRows || []).map(d => ({ ...d, waktu: d.waktu ? new Date(d.waktu).toLocaleString('id-ID') : '-' }));
    res.json({ recentLogs: formattedLogs, materialGroups });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/item-history', async (req, res) => {
  const historyScTable = getTable('data_history_sc', req);
  try {
    const { data, error } = await supabase.from(historyScTable).select('waktu, in_out, yp, ys, keterangan, no_ro, odf').eq('pn', req.query.pn).eq('lokasi', req.query.lokasi).order('id', { ascending: false }).limit(100);
    if (error) throw error;
    const formatted = (data || []).map(d => ({ waktu: d.waktu ? new Date(d.waktu).toLocaleString('id-ID') : '-', type: d.in_out, yp: d.yp, ys: d.ys, keterangan: d.keterangan, noRo: d.no_ro, odf: d.odf }));
    res.json(formatted);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});


// ==========================================
// --- API BACKUP DATA (2025 - 2026) ---
// ==========================================

app.get('/api/backup', async (req, res) => {
  const backupTable = getTable('data_backup_history_25_26', req);
  const search = req.query.search ? req.query.search.toLowerCase() : "";
  const page = parseInt(req.query.page) || 1;
  const pageSize = parseInt(req.query.pageSize) || 50;
  const offset = (page - 1) * pageSize;

  try {
    let query = supabase.from(backupTable).select('*', { count: 'exact' });
    if (search) query = query.or(`pn.ilike.%${search}%,model.ilike.%${search}%,no_ro.ilike.%${search}%`);

    const { data, count, error } = await query.range(offset, offset + pageSize - 1).order('id', { ascending: false });
    if (error) throw error;

    const formattedData = (data || []).map(d => ({ 
      ...d, rowNum: d.id, type: d.in_out, noRo: d.no_ro, waktu: d.waktu ? new Date(d.waktu).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }) : '-'
    }));
    res.json({ success: true, data: formattedData, totalPages: Math.ceil(count / pageSize), currentPage: page, totalItems: count });
  } catch (err) {
    res.json({ success: true, data: [], totalPages: 0, currentPage: 1, totalItems: 0, error: err.message });
  }
});

// START EXPRESS SERVER
app.listen(PORT, () => {
  console.log(`🚀 Server aktif menggunakan Supabase di port http://localhost:${PORT}`);
});

module.exports = app;