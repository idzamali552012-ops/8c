/*
  akun.js — modul login terpusat buat semua halaman (index.html, csl.html, jadwal.html)

  CARA PAKAI: taruh di setiap halaman sebelum </body>:
    <script src="/socket.io/socket.io.js"></script>
    <script src="/akun.js"></script>

  Modul ini otomatis:
  - Bikin 1 koneksi socket.io yang dipakai bareng -> window.AkunSocket
  - Login nomor HP otomatis kalau device ini udah pernah login (localStorage)
  - Nyuntik tombol Admin di pojok kiri atas (ganti-ganti sesuai status login)
  - Nyimpen status admin PERMANEN di database.json lewat server, jadi begitu satu
    nomor HP jadi admin, dia tetap admin walau device/browser beda, sampai di-"berhenti admin"-in

  API buat dipakai di script lain:
    Akun.state -> { phone, nama, isAdmin, loggedIn }
    Akun.loginPhone(phone, nama)
    Akun.adminLogout()
    Akun.on(callback)  -> dipanggil tiap kali state berubah, callback(state)
*/

(function () {
  const socket = io();
  window.AkunSocket = socket;

  const state = {
    phone: localStorage.getItem('kirimin_phone') || '',
    nama: localStorage.getItem('kirimin_nama') || '',
    isAdmin: false,
    loggedIn: false
  };

  const listeners = [];
  function emitChange() {
    listeners.forEach(cb => { try { cb(state); } catch (e) { console.error(e); } });
    document.dispatchEvent(new CustomEvent('akun:update', { detail: state }));
  }

  // ================== KONEKSI & AUTO-LOGIN ==================
  socket.on('connect', () => {
    if (state.phone) socket.emit('login-phone', { phone: state.phone, nama: state.nama });
  });

  socket.on('login-phone-sukses', (data) => {
    state.phone = data.phone;
    state.nama = data.nama;
    state.isAdmin = !!data.isAdmin;
    state.loggedIn = true;
    localStorage.setItem('kirimin_phone', state.phone);
    localStorage.setItem('kirimin_nama', state.nama);
    perbaruiTombolAdmin();
    emitChange();
  });

  socket.on('admin-login-sukses', () => {
    state.isAdmin = true;
    tutupModalAdmin();
    perbaruiTombolAdmin();
    emitChange();
  });

  socket.on('admin-logout-sukses', () => {
    state.isAdmin = false;
    perbaruiTombolAdmin();
    emitChange();
  });

  // ================== FUNGSI PUBLIK ==================
  function loginPhone(phone, nama) {
    socket.emit('login-phone', { phone, nama });
  }

  function adminLogin(nickname, password) {
    socket.emit('admin-login', { nickname, password });
  }

  function adminLogout() {
    if (confirm('Berhenti jadi admin?')) socket.emit('admin-logout');
  }

  function on(callback) {
    listeners.push(callback);
    callback(state); // langsung kasih state saat ini
  }

  window.Akun = { state, loginPhone, adminLogin, adminLogout, on };

  // ================== UI: TOMBOL ADMIN POJOK KIRI ATAS ==================
  const style = document.createElement('style');
  style.textContent = `
    .akun-admin-btn{
      position:fixed; top:14px; left:14px; z-index:80;
      display:flex; align-items:center; gap:6px;
      font-family:'JetBrains Mono','Courier New',monospace; font-size:11px;
      background:#231C10; color:#A79A80; border:1px solid #3A2F1C;
      padding:8px 12px; border-radius:20px; cursor:pointer;
      transition:background .2s ease, color .2s ease, border-color .2s ease;
    }
    .akun-admin-btn.aktif{ background:#FFC940; color:#1A1508; border-color:#FFC940; font-weight:600; }
    .akun-admin-btn .titik{ width:6px; height:6px; border-radius:50%; background:#6E6350; }
    .akun-admin-btn.aktif .titik{ background:#1A1508; }

    .akun-overlay{
      display:none; position:fixed; inset:0; background:rgba(0,0,0,0.65); z-index:90;
      align-items:flex-end; justify-content:center;
    }
    .akun-overlay.show{ display:flex; animation:akunFade .25s ease; }
    @keyframes akunFade{ from{ opacity:0;} to{ opacity:1;} }
    .akun-modal{
      background:#1B160D; border:1px solid #3A2F1C; border-radius:20px 20px 0 0;
      width:100%; max-width:480px; padding:24px; animation:akunSlide .3s ease;
      font-family:'Inter',sans-serif; color:#FFF6E0;
    }
    @keyframes akunSlide{ from{ transform:translateY(30px); opacity:0;} to{ transform:translateY(0); opacity:1;} }
    .akun-modal h3{ font-family:'Space Grotesk',sans-serif; font-size:19px; margin-bottom:16px; }
    .akun-modal .akun-field{ margin-bottom:14px; }
    .akun-modal label{ display:block; font-size:12.5px; color:#A79A80; margin-bottom:8px; }
    .akun-modal input{
      width:100%; background:#231C10; border:1.5px solid #3A2F1C; border-radius:14px;
      padding:14px 16px; color:#FFF6E0; font-size:15px; outline:none; font-family:'Inter',sans-serif;
    }
    .akun-modal input:focus{ border-color:#FFC940; }
    .akun-modal button.akun-submit{
      width:100%; margin-top:6px; background:linear-gradient(135deg,#FFC940,#FFB020);
      color:#1A1508; border:none; padding:16px; border-radius:14px; font-weight:600;
      font-family:'Space Grotesk',sans-serif; font-size:15px; cursor:pointer;
    }
    .akun-modal .akun-close{ display:block; text-align:center; color:#6E6350; font-size:12.5px; margin-top:14px; cursor:pointer; }
    .akun-modal .akun-out{ display:block; text-align:center; color:#FF5A36; font-size:13px; margin-top:16px; cursor:pointer; }
    .akun-shake{ animation:akunShake .3s ease; }
    @keyframes akunShake{ 0%,100%{ transform:translateX(0);} 25%{ transform:translateX(-6px);} 75%{ transform:translateX(6px);} }
  `;
  document.head.appendChild(style);

  const tombol = document.createElement('button');
  tombol.className = 'akun-admin-btn';
  tombol.innerHTML = '<span class="titik"></span><span class="label">Admin</span>';
  tombol.addEventListener('click', () => {
    if (state.isAdmin) bukaModalKeluarAdmin(); else bukaModalLoginAdmin();
  });
  document.body.appendChild(tombol);

  function perbaruiTombolAdmin() {
    tombol.classList.toggle('aktif', state.isAdmin);
    tombol.querySelector('.label').textContent = state.isAdmin ? 'ADMIN' : 'Admin';
  }

  // ================== MODAL LOGIN ADMIN ==================
  const overlay = document.createElement('div');
  overlay.className = 'akun-overlay';
  overlay.innerHTML = `
    <div class="akun-modal" id="akunModalIsi"></div>
  `;
  document.body.appendChild(overlay);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) tutupModalAdmin(); });

  function tutupModalAdmin() { overlay.classList.remove('show'); }

  function bukaModalLoginAdmin() {
    document.getElementById('akunModalIsi').innerHTML = `
      <h3>Login Admin</h3>
      <div class="akun-field">
        <label for="akunNick">Nickname</label>
        <input id="akunNick" type="text" placeholder="Nickname admin">
      </div>
      <div class="akun-field">
        <label for="akunPass">Password</label>
        <input id="akunPass" type="password" placeholder="Password admin">
      </div>
      <button class="akun-submit" id="akunSubmitBtn">Masuk sebagai admin</button>
      <span class="akun-close" id="akunCloseBtn">Batal</span>
    `;
    overlay.classList.add('show');
    document.getElementById('akunSubmitBtn').onclick = () => {
      const nickname = document.getElementById('akunNick').value.trim();
      const password = document.getElementById('akunPass').value;
      adminLogin(nickname, password);
    };
    document.getElementById('akunCloseBtn').onclick = tutupModalAdmin;
  }

  function bukaModalKeluarAdmin() {
    document.getElementById('akunModalIsi').innerHTML = `
      <h3>Status Admin</h3>
      <p style="color:#A79A80; font-size:14px; margin-bottom:18px;">Kamu lagi login sebagai admin di akun ini.</p>
      <span class="akun-out" id="akunOutBtn">Berhenti jadi admin</span>
      <span class="akun-close" id="akunCloseBtn2">Tutup</span>
    `;
    overlay.classList.add('show');
    document.getElementById('akunOutBtn').onclick = () => { adminLogout(); tutupModalAdmin(); };
    document.getElementById('akunCloseBtn2').onclick = tutupModalAdmin;
  }

  socket.on('admin-login-gagal', () => {
    const passField = document.getElementById('akunPass');
    if (passField) { passField.classList.add('akun-shake'); setTimeout(() => passField.classList.remove('akun-shake'), 300); }
  });

  // ================== EFEK RIPPLE GLOBAL (dipakai semua halaman) ==================
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('.btn, .round-btn, .nav-card');
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const size = Math.max(rect.width, rect.height);
    const ripple = document.createElement('span');
    ripple.style.cssText = `position:absolute; border-radius:50%; background:rgba(255,255,255,0.4); transform:scale(0); animation:akunRipple .55s ease-out forwards; pointer-events:none; width:${size}px; height:${size}px; left:${e.clientX - rect.left - size/2}px; top:${e.clientY - rect.top - size/2}px;`;
    if (getComputedStyle(btn).position === 'static') btn.style.position = 'relative';
    btn.style.overflow = btn.style.overflow || 'hidden';
    btn.appendChild(ripple);
    setTimeout(() => ripple.remove(), 600);
  });
  const rippleStyle = document.createElement('style');
  rippleStyle.textContent = `@keyframes akunRipple{ to{ transform:scale(3.2); opacity:0; } }`;
  document.head.appendChild(rippleStyle);

  perbaruiTombolAdmin();
})();
