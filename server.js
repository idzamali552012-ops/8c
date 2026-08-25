const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason } = require('@whiskeysockets/baileys');
const pino = require('pino');

// --- HELPER READLINE (Biar aman di Termux) ---
function createRl() {
    return readline.createInterface({ input: process.stdin, output: process.stdout });
}
let rl = createRl();
const question = (text) => new Promise((resolve) => {
    if (rl.closed) rl = createRl();
    rl.question(text, resolve);
});

// ========================================================
// --- KONFIGURASI ---
// ========================================================
const CHANNEL_INVITE_CODE = "0029VbDAh2k9RZAeQObLpu3G";
const COOLDOWN_MS = 5 * 60 * 1000; // jeda 5 menit antar kirim pesan (anti-spam)

// Login admin (bisa hapus pesan siapa aja & gak kena cooldown)
// PENTING: ganti ADMIN_PASSWORD sebelum dipakai beneran, jangan dibiarkan default.
const ADMIN_NICKNAME = "Idzam";
const ADMIN_PASSWORD = "ganti-password-ini";

let waSocket;
let waTerhubung = false;
let channelJid = null;

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    maxHttpBufferSize: 100 * 1024 * 1024 // 100MB
});

// ========================================================
// --- FOLDER UPLOAD & KEAMANAN SENSITIF ---
// ========================================================
const UPLOAD_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
app.use('/uploads', express.static(UPLOAD_DIR));

// Blokir akses publik ke kredensial sesi & file konfigurasi server
const AUTH_DIR = 'auth_info_baileys';
app.use(`/${AUTH_DIR}`, (req, res) => res.status(403).send("Akses Ditolak"));
app.get(['/server.js', '/database.json', '/jadwal.json', '/package.json', '/package-lock.json', '/.env'], (req, res) => {
    res.status(403).send("Akses Ditolak");
});
app.use(express.static(__dirname));

// ========================================================
// --- DATABASE (JSON) ---
// ========================================================
const dbFile = path.join(__dirname, 'database.json');
let db = { users: {}, chats: [] };

if (fs.existsSync(dbFile)) {
    try {
        db = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    } catch (e) {
        console.error("Gagal membaca database.json, menggunakan struktur default.");
    }
    if (!db.users) db.users = {};
    if (!db.chats) db.chats = [];
} else {
    fs.writeFileSync(dbFile, JSON.stringify(db, null, 2));
    console.log("📁 database.json otomatis dibuat!");
}

function saveDB() {
    fs.writeFileSync(dbFile, JSON.stringify(db, null, 2));
}

function normalisasiNomor(nomorMentah) {
    if (!nomorMentah) return '';
    let n = nomorMentah.replace(/[^\d]/g, '');
    if (n.startsWith('0')) n = '62' + n.slice(1);
    if (!n.startsWith('62')) n = '62' + n;
    return '+' + n;
}

// ========================================================
// --- JADWAL HARIAN (dikirim otomatis ke saluran tiap hari) ---
// ========================================================
const jadwalFile = path.join(__dirname, 'jadwal.json');
const HARI_LIST = ['minggu', 'senin', 'selasa', 'rabu', 'kamis', 'jumat', 'sabtu'];

function jadwalKosong() {
    const hari = {};
    HARI_LIST.forEach(h => { hari[h] = { pelajaran: '', piketPembiasaan: '', seragam: '' }; });
    return { aktif: false, jamKirim: '06:00', terakhirKirim: null, hari };
}

let jadwal = jadwalKosong();
if (fs.existsSync(jadwalFile)) {
    try {
        const dariFile = JSON.parse(fs.readFileSync(jadwalFile, 'utf8'));
        jadwal = { ...jadwalKosong(), ...dariFile, hari: { ...jadwalKosong().hari, ...(dariFile.hari || {}) } };
    } catch (e) {
        console.error("Gagal membaca jadwal.json, memakai struktur default.");
    }
} else {
    fs.writeFileSync(jadwalFile, JSON.stringify(jadwal, null, 2));
    console.log("📁 jadwal.json otomatis dibuat!");
}

function saveJadwal() {
    fs.writeFileSync(jadwalFile, JSON.stringify(jadwal, null, 2));
}

function formatPesanJadwal(namaHari) {
    const h = jadwal.hari[namaHari] || {};
    const tanggal = new Date().toLocaleDateString('id-ID', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    let teks = `📅 *Jadwal Hari Ini*\n${tanggal}\n`;
    if (h.pelajaran) teks += `\n📚 *Pelajaran:*\n${h.pelajaran}\n`;
    if (h.piketPembiasaan) teks += `\n🧹 *Piket & Pembiasaan:*\n${h.piketPembiasaan}\n`;
    if (h.seragam) teks += `\n👕 *Seragam:*\n${h.seragam}\n`;
    return teks.trim();
}

async function kirimJadwalHariIni(paksa) {
    const now = new Date();
    const namaHari = HARI_LIST[now.getDay()];
    const hariIni = now.toDateString();

    if (!paksa) {
        if (!jadwal.aktif) return { terkirim: false, alasan: 'nonaktif' };
        if (jadwal.terakhirKirim === hariIni) return { terkirim: false, alasan: 'sudah-terkirim-hari-ini' };
    }

    if (!waSocket || !waTerhubung) return { terkirim: false, alasan: 'wa-belum-terhubung' };
    if (!channelJid) return { terkirim: false, alasan: 'saluran-belum-ketemu' };

    try {
        await waSocket.sendMessage(channelJid, { text: formatPesanJadwal(namaHari) });
        jadwal.terakhirKirim = hariIni;
        saveJadwal();
        return { terkirim: true };
    } catch (err) {
        console.log("Gagal kirim jadwal:", err);
        return { terkirim: false, alasan: 'gagal-kirim' };
    }
}

// Cek tiap menit apakah udah waktunya kirim jadwal otomatis hari ini
setInterval(() => {
    if (!jadwal.aktif) return;
    const now = new Date();
    const jamSekarang = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    if (jamSekarang === jadwal.jamKirim && jadwal.terakhirKirim !== now.toDateString()) {
        kirimJadwalHariIni(false);
    }
}, 30 * 1000);

function simpanBase64KeFolder(base64Data, prefix) {
    try {
        if (!base64Data) return null;
        // Regex ini sengaja fleksibel: MediaRecorder browser kadang ngasih
        // "data:audio/webm;codecs=opus;base64,..." (ada parameter tambahan
        // sebelum "base64,"), bukan cuma "data:mime;base64,..." yang simpel.
        const matches = base64Data.match(/^data:([^;,]+);(?:[^,]*;)*base64,(.+)$/);
        if (!matches || matches.length !== 3) return null;

        let ext = matches[1].split('/')[1];
        if (ext === 'jpeg') ext = 'jpg';

        const buffer = Buffer.from(matches[2], 'base64');
        const namaFile = `${prefix}_${Date.now()}_${Math.floor(Math.random() * 1000)}.${ext}`;
        const lokasiFile = path.join(UPLOAD_DIR, namaFile);
        fs.writeFileSync(lokasiFile, buffer);
        return `/uploads/${namaFile}`;
    } catch (e) {
        console.error("Gagal menyimpan file:", e);
        return null;
    }
}

function hapusFileFisik(fileUrl) {
    if (!fileUrl || !fileUrl.startsWith('/uploads/')) return;
    const lokasiFile = path.join(UPLOAD_DIR, fileUrl.replace('/uploads/', ''));
    if (fs.existsSync(lokasiFile)) fs.unlinkSync(lokasiFile);
}

// ========================================================
// --- KONEKSI WHATSAPP ---
// ========================================================
async function connectToWhatsApp() {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

    waSocket = makeWASocket({
        logger: pino({ level: 'silent' }),
        auth: state,
        browser: ['Ubuntu', 'Chrome', '20.0.0'],
    });

    waSocket.ev.on('creds.update', saveCreds);

    if (!waSocket.authState.creds.registered) {
        setTimeout(async () => {
            try {
                if (!waSocket) return;

                const phoneNumber = await question('Masukkan nomor WhatsApp Anda (contoh: 628123456789):\n> ');
                const formattedNumber = phoneNumber.replace(/[^0-9]/g, '');

                if (formattedNumber) {
                    let code = await waSocket.requestPairingCode(formattedNumber);
                    code = code?.match(/.{1,4}/g)?.join('-') || code;
                    console.log("===================================");
                    console.log(`🔑 KODE PAIRING ANDA: ${code}`);
                    console.log("Masukkan kode ini di HP: WhatsApp > Perangkat Tertaut > Tautkan dengan nomor telepon");
                    console.log("===================================");
                } else {
                    console.log('Nomor tidak valid! Silakan restart bot.');
                }
            } catch (error) {
                console.error('Gagal meminta kode pairing (koneksi mungkin terputus, bot akan mencoba ulang).');
            }
        }, 3000);
    }

    waSocket.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect } = update;
        
        if (connection === 'close') {
            waTerhubung = false;
            io.emit('status-wa', { terhubung: false });
            
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            console.log(`❌ Koneksi WA terputus (Status Code: ${statusCode})`);

            // Jika sesi kadaluarsa/logout, hapus folder biar bisa pairing ulang otomatis
            if (statusCode === DisconnectReason.loggedOut || statusCode === 401) {
                console.log("🧹 Sesi lama tidak valid. Menghapus folder auth otomatis...");
                if (fs.existsSync(AUTH_DIR)) {
                    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
                }
            }

            // Reconnect otomatis
            setTimeout(() => connectToWhatsApp(), 2000);

        } else if (connection === 'open') {
            waTerhubung = true;
            console.log("✅ Bot WhatsApp terhubung!");
            io.emit('status-wa', { terhubung: true });
            if (rl && !rl.closed) rl.close();
            resolveChannelJid();
        }
    });
}

async function resolveChannelJid() {
    try {
        const meta = await waSocket.newsletterMetadata("invite", CHANNEL_INVITE_CODE);
        if (meta && meta.id) {
            channelJid = meta.id.endsWith('@newsletter') ? meta.id : `${meta.id}@newsletter`;
            console.log("📣 Saluran ditemukan:", meta.name || '(tanpa nama)', "->", channelJid);
        } else {
            console.log("⚠️ Saluran tidak ditemukan lewat kode undangan tersebut.");
        }
    } catch (err) {
        console.log("⚠️ Gagal ambil data saluran (Pastikan bot adalah admin saluran):", err.message || err);
    }
}

// --- Cek apakah teks isinya cuma emoji doang (biar WA nampilin bubble gede) ---
function isEmojiOnlyText(text) {
    if (!text) return false;
    const bersih = text.replace(/[\s\u200d\ufe0f]/g, '');
    if (!bersih) return false;
    return /^\p{Extended_Pictographic}+$/u.test(bersih);
}

// --- Kirim satu pesan (teks/foto/video/voice) ke saluran WA ---
async function kirimKeSaluran(pesanBaru) {
    if (!waSocket || !waTerhubung) throw new Error('wa-belum-terhubung');
    if (!channelJid) throw new Error('saluran-belum-ketemu');

    const label = `${pesanBaru.sender} (${pesanBaru.phone})`;
    const caption = `${pesanBaru.text || ''}\n\n— ${label}`.trim();

    if (pesanBaru.type === 'image' && pesanBaru.imageData) {
        const filePath = path.join(UPLOAD_DIR, path.basename(pesanBaru.imageData));
        return waSocket.sendMessage(channelJid, { image: { url: filePath }, caption });
    }

    if (pesanBaru.type === 'file' && pesanBaru.fileData) {
        const filePath = path.join(UPLOAD_DIR, path.basename(pesanBaru.fileData));
        return waSocket.sendMessage(channelJid, { video: { url: filePath }, caption });
    }

    if (pesanBaru.type === 'audio' && pesanBaru.audioData) {
        const filePath = path.join(UPLOAD_DIR, path.basename(pesanBaru.audioData));
        // Pesan audio WA gak punya field caption, jadi label dikirim sebagai teks terpisah dulu
        await waSocket.sendMessage(channelJid, { text: `🎙️ Voice note — ${label}` });
        // Browser merekam pakai format webm/opus, bukan mp4 — mimetype disesuaikan biar WA bisa mutar
        return waSocket.sendMessage(channelJid, { audio: { url: filePath }, mimetype: 'audio/webm', ptt: true });
    }

    // Kalau isi pesan cuma emoji, kirim sendirian dulu biar WA nampilin bubble besar,
    // baru label pengirim nyusul di pesan terpisah (nempelin teks bikin emoji-nya "gak murni" lagi).
    if (isEmojiOnlyText(pesanBaru.text)) {
        await waSocket.sendMessage(channelJid, { text: pesanBaru.text });
        return waSocket.sendMessage(channelJid, { text: `— ${label}` });
    }

    return waSocket.sendMessage(channelJid, { text: caption });
}

connectToWhatsApp();

// ========================================================
// --- SOCKET.IO ---
// ========================================================
io.on('connection', (socket) => {

    socket.emit('status-wa', { terhubung: waTerhubung });

    socket.on('cek-nomor', (nomorMentah) => {
        const phone = normalisasiNomor(nomorMentah);
        const user = db.users[phone];
        socket.emit('hasil-cek-nomor', {
            phone,
            terdaftar: !!user,
            nama: user ? user.nama : null
        });
    });

    // --- LOGIN ADMIN (nickname/password, terpisah dari login nomor HP) ---
    // Kalau socket ini udah login nomor HP, status admin-nya disimpan permanen
    // di database.json (db.users[phone].admin) — jadi gak perlu login admin lagi tiap buka web.
    socket.on('admin-login', (data) => {
        if (data && data.nickname === ADMIN_NICKNAME && data.password === ADMIN_PASSWORD) {
            socket.data.isAdmin = true;
            if (socket.data.phone && db.users[socket.data.phone]) {
                db.users[socket.data.phone].admin = true;
                saveDB();
            }
            socket.emit('admin-login-sukses');
        } else {
            socket.emit('admin-login-gagal');
        }
    });

    // --- BERHENTI JADI ADMIN ---
    socket.on('admin-logout', () => {
        socket.data.isAdmin = false;
        if (socket.data.phone && db.users[socket.data.phone]) {
            db.users[socket.data.phone].admin = false;
            saveDB();
        }
        socket.emit('admin-logout-sukses');
    });

    socket.on('login-phone', (data) => {
        if (!data || !data.phone) return;
        const phone = normalisasiNomor(data.phone);
        const sudahAda = !!db.users[phone];

        if (!sudahAda) {
            const nama = (data.nama || '').trim();
            if (!nama) {
                socket.emit('login-phone-gagal', { alasan: 'nama-kosong' });
                return;
            }
            db.users[phone] = {
                nama,
                joinDate: new Date().toISOString(),
                lastLogin: new Date().toISOString(),
                lastKirim: 0,
                admin: false
            };
        } else {
            db.users[phone].lastLogin = new Date().toISOString();
        }

        saveDB();

        socket.data.phone = phone;
        socket.data.nama = db.users[phone].nama;
        socket.data.isAdmin = !!db.users[phone].admin; // pulihkan status admin kalau akun ini pernah dijadiin admin

        const sisaCooldownMs = Math.max(0, COOLDOWN_MS - (Date.now() - (db.users[phone].lastKirim || 0)));

        socket.emit('login-phone-sukses', {
            phone,
            nama: db.users[phone].nama,
            sudahPernahLogin: sudahAda,
            sisaCooldownMs,
            isAdmin: socket.data.isAdmin
        });

        socket.emit('riwayat-chat', db.chats);
        socket.emit('status-wa', { terhubung: waTerhubung });
    });

    socket.on('pesan-global', (data) => {
        if (!socket.data.phone) {
            socket.emit('pesan-gagal', { alasan: 'belum-login' });
            return;
        }

        const user = db.users[socket.data.phone];
        const now = Date.now();

        // --- COOLDOWN ANTI-SPAM (5 menit), admin dikecualikan ---
        if (!socket.data.isAdmin) {
            const sisa = COOLDOWN_MS - (now - (user.lastKirim || 0));
            if (sisa > 0) {
                socket.emit('pesan-ditolak-cooldown', { sisaMs: sisa });
                return;
            }
        }

        let linkImage = null, linkFile = null, linkAudio = null;
        if (data.type === 'image') linkImage = simpanBase64KeFolder(data.imageData, 'img');
        if (data.type === 'file') linkFile = simpanBase64KeFolder(data.fileData, 'vid');
        if (data.type === 'audio') linkAudio = simpanBase64KeFolder(data.audioData, 'voice');

        const pesanBaru = {
            id: Date.now(),
            sender: socket.data.nama,
            phone: socket.data.phone,
            type: data.type || 'text',
            text: data.text || '',
            imageData: linkImage,
            fileData: linkFile,
            audioData: linkAudio,
            fileName: data.fileName || '',
            waMessageKey: null,
            date: new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })
        };

        db.chats.push(pesanBaru);

        // Catat waktu kirim SEKARANG (bukan nunggu WA selesai) biar gak bisa di-spam-klik
        if (!socket.data.isAdmin) user.lastKirim = now;

        // Hapus file fisik jika riwayat melewati batas 50 pesan
        if (db.chats.length > 50) {
            const pesanLama = db.chats.shift();
            if (pesanLama) {
                hapusFileFisik(pesanLama.imageData);
                hapusFileFisik(pesanLama.fileData);
                hapusFileFisik(pesanLama.audioData);
            }
        }
        saveDB();

        io.emit('pesan-global-baru', pesanBaru);
        if (!socket.data.isAdmin) socket.emit('cooldown-mulai', { sisaMs: COOLDOWN_MS });

        // POST KE SALURAN WHATSAPP
        kirimKeSaluran(pesanBaru)
            .then((sentMsg) => {
                if (sentMsg?.key) {
                    pesanBaru.waMessageKey = sentMsg.key;
                    saveDB();
                    io.emit('pesan-terkirim-wa', { id: pesanBaru.id });
                }
            })
            .catch(e => {
                const alasan = ['wa-belum-terhubung', 'saluran-belum-ketemu'].includes(e.message) ? e.message : 'gagal-post';
                console.log("Gagal posting ke saluran:", e);
                socket.emit('pesan-gagal-wa', { id: pesanBaru.id, alasan });
            });
    });

    socket.on('hapus-pesan-global', async (msgId) => {
        const target = db.chats.find(c => c.id === msgId);
        if (!target) return;

        if (target.phone !== socket.data.phone && !socket.data.isAdmin) {
            socket.emit('hapus-gagal', { id: msgId });
            return;
        }

        hapusFileFisik(target.imageData);
        hapusFileFisik(target.fileData);
        hapusFileFisik(target.audioData);

        if (waSocket && channelJid && target.waMessageKey) {
            try {
                await waSocket.sendMessage(channelJid, { delete: target.waMessageKey });
            } catch (err) {
                console.log("Gagal menarik pesan dari saluran:", err);
            }
        }

        db.chats = db.chats.filter(c => c.id !== msgId);
        saveDB();
        io.emit('pesan-global-dihapus', msgId);
    });

    // ========================================================
    // --- JADWAL HARIAN (khusus admin buat ubah, semua bisa lihat) ---
    // ========================================================
    socket.on('jadwal-ambil', () => {
        socket.emit('jadwal-data', jadwal);
    });

    socket.on('jadwal-simpan', (data) => {
        if (!socket.data.isAdmin) {
            socket.emit('jadwal-gagal', { alasan: 'bukan-admin' });
            return;
        }
        if (!data) return;

        if (typeof data.jamKirim === 'string') jadwal.jamKirim = data.jamKirim;
        if (typeof data.aktif === 'boolean') jadwal.aktif = data.aktif;

        if (data.hari && typeof data.hari === 'object') {
            HARI_LIST.forEach(h => {
                if (data.hari[h]) {
                    jadwal.hari[h] = {
                        pelajaran: String(data.hari[h].pelajaran || ''),
                        piketPembiasaan: String(data.hari[h].piketPembiasaan || ''),
                        seragam: String(data.hari[h].seragam || '')
                    };
                }
            });
        }

        saveJadwal();
        io.emit('jadwal-data', jadwal); // sinkron ke semua yang lagi buka jadwal.html
        socket.emit('jadwal-tersimpan');
    });

    socket.on('jadwal-kirim-sekarang', async () => {
        if (!socket.data.isAdmin) {
            socket.emit('jadwal-gagal', { alasan: 'bukan-admin' });
            return;
        }
        const hasil = await kirimJadwalHariIni(true);
        socket.emit('jadwal-kirim-hasil', hasil);
    });
});

server.listen(3000, () => {
    console.log("===================================");
    console.log("🚀 Kirimin server AKTIF di http://localhost:3000");
    console.log("===================================");
});
