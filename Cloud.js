// =====================================================================
// 나의 냉장고 · 구글 드라이브 & 시트 자동 백업 플러그인 (cloud.js)
// =====================================================================
(function () {
  'use strict';

  const STORAGE_KEY = 'fridge_manager_v5_cart';
  const CLOUD_CFG_KEY = 'my_fridge_cloud_cfg_v1';
  const DB_NAME = 'MyFridgeDB';
  const DB_VERSION = 1;
  const PHOTO_STORE = 'notePhotos';

  let dbPromise = null;
  let isSyncing = false;
  let isInternalWrite = false;
  let readyForAutoSync = false;
  let autoSyncTimer = null;
  let lastSyncedRaw = '';
  let isEditingConfig = false;

  function loadCfg() {
    try {
      const raw = localStorage.getItem(CLOUD_CFG_KEY);
      if (!raw) return { url: '', key: '', lastSyncAt: '', uploadedPhotos: [] };
      const p = JSON.parse(raw);
      return {
        url: String(p.url || '').trim(),
        key: String(p.key || '').trim(),
        lastSyncAt: String(p.lastSyncAt || ''),
        uploadedPhotos: Array.isArray(p.uploadedPhotos) ? p.uploadedPhotos : []
      };
    } catch (e) {
      return { url: '', key: '', lastSyncAt: '', uploadedPhotos: [] };
    }
  }

  function saveCfg(cfg) {
    try {
      localStorage.setItem(CLOUD_CFG_KEY, JSON.stringify(cfg));
    } catch (e) {}
  }

  function isConnected(cfg) {
    const c = cfg || loadCfg();
    return Boolean(c.url && c.key);
  }

  function esc(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function cloudToast(msg, isError) {
    const wrap = document.getElementById('toast-container');
    if (!wrap) return;
    const el = document.createElement('div');
    el.className = 'toast' + (isError ? ' error' : '');
    const span = document.createElement('span');
    span.textContent = msg;
    el.appendChild(span);
    wrap.innerHTML = '';
    wrap.appendChild(el);
    setTimeout(() => { if (el.parentNode) el.remove(); }, 3200);
  }

  // ---- IndexedDB (공부 노트 사진 읽기/쓰기) ----
  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) {
        reject(new Error('IndexedDB 미지원'));
        return;
      }
      const req = window.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (ev) => {
        const db = ev.target.result;
        if (!db.objectStoreNames.contains(PHOTO_STORE)) {
          db.createObjectStore(PHOTO_STORE, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  async function getAllLocalPhotos() {
    try {
      const db = await openDB();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(PHOTO_STORE, 'readonly');
        const req = tx.objectStore(PHOTO_STORE).getAll();
        req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
        req.onerror = () => reject(req.error);
      });
    } catch (e) {
      return [];
    }
  }

  async function putLocalPhoto(rec) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(PHOTO_STORE, 'readwrite');
      tx.objectStore(PHOTO_STORE).put(rec);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result || ''));
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
  }

  function dataUrlToBlob(dataUrl, fallbackMime) {
    const parts = String(dataUrl).split(',');
    const m = parts[0] && parts[0].match(/data:([^;]+);base64/);
    const mime = m ? m[1] : (fallbackMime || 'image/jpeg');
    const bin = atob(parts[1] || '');
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: mime });
  }

  function collectNotePhotoIds(data) {
    const set = new Set();
    const notes = data && data.studyNotes;
    if (notes && typeof notes === 'object') {
      Object.values(notes).forEach((arr) => {
        if (!Array.isArray(arr)) return;
        arr.forEach((n) => {
          if (n && Array.isArray(n.photoIds)) {
            n.photoIds.forEach((pid) => { if (pid) set.add(pid); });
          }
        });
      });
    }
    return Array.from(set);
  }

  // ---- Apps Script API 통신 ----
  async function apiGet(cfg, params) {
    const qs = new URLSearchParams({ key: cfg.key, ...params }).toString();
    const sep = cfg.url.includes('?') ? '&' : '?';
    const res = await fetch(cfg.url + sep + qs, { method: 'GET', redirect: 'follow' });
    const json = await res.json();
    if (!json || !json.ok) {
      throw new Error((json && json.error) || '서버 응답 오류');
    }
    return json;
  }

  async function apiPost(cfg, body) {
    const res = await fetch(cfg.url, {
      method: 'POST',
      redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ key: cfg.key, ...body })
    });
    const json = await res.json();
    if (!json || !json.ok) {
      throw new Error((json && json.error) || '저장 실패');
    }
    return json;
  }

  // ---- 백업 (로컬 → 구글 드라이브) ----
  async function pushToCloud(silent) {
    const cfg = loadCfg();
    if (!isConnected(cfg) || isSyncing) return false;

    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return false;

    isSyncing = true;
    renderCloudCard();

    try {
      const data = JSON.parse(raw);
      const neededIds = collectNotePhotoIds(data);
      const uploadedSet = new Set(cfg.uploadedPhotos || []);

      // 아직 드라이브에 안 올라간 사진만 업로드
      if (neededIds.length > 0) {
        const localPhotos = await getAllLocalPhotos();
        const photoMap = new Map(localPhotos.map((p) => [p.id, p]));
        for (const pid of neededIds) {
          if (uploadedSet.has(pid)) continue;
          const rec = photoMap.get(pid);
          if (rec && rec.blob) {
            const dataUrl = await blobToDataUrl(rec.blob);
            await apiPost(cfg, {
              action: 'uploadPhoto',
              photoId: pid,
              mime: rec.mime || 'image/jpeg',
              base64: dataUrl
            });
            uploadedSet.add(pid);
          }
        }
      }

      const res = await apiPost(cfg, { action: 'saveState', data });
      cfg.lastSyncAt = res.updatedAt || new Date().toISOString();
      cfg.uploadedPhotos = Array.from(uploadedSet);
      saveCfg(cfg);
      lastSyncedRaw = raw;

      if (!silent) cloudToast('☁️ 구글 드라이브에 백업 완료!');
      return true;
    } catch (err) {
      if (!silent) cloudToast('백업 실패: ' + err.message, true);
      return false;
    } finally {
      isSyncing = false;
      renderCloudCard();
    }
  }

  // ---- 복원 (구글 드라이브 → 로컬) ----
  async function pullFromCloud(silent) {
    const cfg = loadCfg();
    if (!isConnected(cfg) || isSyncing) return false;

    isSyncing = true;
    renderCloudCard();

    try {
      const res = await apiGet(cfg, { action: 'load' });
      if (!res.hasData || !res.data) {
        if (!silent) cloudToast('드라이브에 아직 백업된 데이터가 없어요.');
        return false;
      }

      const remoteData = res.data;
      const drivePhotoSet = new Set(Array.isArray(res.photoIds) ? res.photoIds : []);
      const neededIds = collectNotePhotoIds(remoteData).filter((pid) => drivePhotoSet.has(pid));

      // 기기에 없는 공부 노트 사진만 다운로드
      const localPhotos = await getAllLocalPhotos();
      const localIdSet = new Set(localPhotos.map((p) => p.id));

      for (const pid of neededIds) {
        if (localIdSet.has(pid)) continue;
        try {
          const pRes = await apiGet(cfg, { action: 'getPhoto', photoId: pid });
          if (pRes && pRes.dataUrl) {
            const blob = dataUrlToBlob(pRes.dataUrl, pRes.mime || 'image/jpeg');
            await putLocalPhoto({
              id: pid,
              blob,
              mime: pRes.mime || 'image/jpeg',
              size: blob.size,
              createdAt: Date.now()
            });
          }
        } catch (e) {}
      }

      const nextRaw = JSON.stringify(remoteData);
      isInternalWrite = true;
      localStorage.setItem(STORAGE_KEY, nextRaw);
      isInternalWrite = false;
      lastSyncedRaw = nextRaw;

      cfg.lastSyncAt = res.updatedAt || new Date().toISOString();
      cfg.uploadedPhotos = Array.from(drivePhotoSet);
      saveCfg(cfg);

      cloudToast('☁️ 드라이브 백업을 복원했어요! 화면을 새로고침합니다.');
      setTimeout(() => window.location.reload(), 700);
      return true;
    } catch (err) {
      if (!silent) cloudToast('불러오기 실패: ' + err.message, true);
      return false;
    } finally {
      isSyncing = false;
      renderCloudCard();
    }
  }

  // ---- 최초 연결: 드라이브에 기존 백업이 있으면 복원, 없으면 첫 백업 ----
  async function connectAndSync(url, key) {
    const cleanUrl = String(url || '').trim();
    const cleanKey = String(key || '').trim();
    if (!cleanUrl || !cleanKey) {
      cloudToast('웹 앱 URL과 비밀번호를 모두 입력해 주세요.', true);
      return;
    }
    if (!cleanUrl.includes('script.google.com')) {
      cloudToast('Apps Script 웹 앱 URL(/exec)을 정확히 입력해 주세요.', true);
      return;
    }

    const cfg = { url: cleanUrl, key: cleanKey, lastSyncAt: '', uploadedPhotos: [] };
    isSyncing = true;
    renderCloudCard();

    try {
      const res = await apiGet(cfg, { action: 'load' });
      saveCfg(cfg);
      isEditingConfig = false;
      isSyncing = false;

      if (res.hasData && res.data) {
        await pullFromCloud(false);
      } else {
        const ok = await pushToCloud(false);
        if (ok) cloudToast('☁️ 연결 완료! 현재 데이터를 드라이브에 첫 백업했어요.');
      }
    } catch (err) {
      isSyncing = false;
      renderCloudCard();
      cloudToast('연결 실패: ' + err.message, true);
    }
  }

  // ---- 데이터 변경 자동 감지 (수정 후 2.5초 뒤 자동 백업) ----
  function scheduleAutoSync(newRaw) {
    if (!readyForAutoSync || isInternalWrite || !isConnected()) return;
    if (newRaw === lastSyncedRaw) return;
    clearTimeout(autoSyncTimer);
    autoSyncTimer = setTimeout(() => {
      pushToCloud(true);
    }, 2500);
  }

  const origSetItem = Storage.prototype.setItem;
  Storage.prototype.setItem = function (k, v) {
    origSetItem.apply(this, arguments);
    if (this === window.localStorage && k === STORAGE_KEY) {
      scheduleAutoSync(String(v || ''));
    }
  };

  // ---- 알림·설정 탭 상단에 구글 드라이브 자동 백업 카드 삽입 ----
  function formatTime(iso) {
    if (!iso) return '기록 없음';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '기록 없음';
    return d.toLocaleString('ko-KR', {
      month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'
    });
  }

  function renderCloudCard() {
    const panel = document.getElementById('panel-alerts');
    if (!panel) return;

    let card = document.getElementById('cloud-sync-card');
    if (!card) {
      card = document.createElement('div');
      card.id = 'cloud-sync-card';
      card.className = 'card';
      panel.insertBefore(card, panel.firstChild);
    }

    const cfg = loadCfg();
    const connected = isConnected(cfg);
    const badgeCls = isSyncing ? 'b-expiring' : (connected ? 'b-fresh' : 'b-neutral');
    const badgeTxt = isSyncing ? '동기화 중...' : (connected ? '자동 백업 ON' : '미연동');

    if (!connected || isEditingConfig) {
      card.innerHTML = `
        <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:10px;">
          <h3 style="font-size:15px; font-weight:800;">☁️ 구글 드라이브 자동 백업</h3>
          <span class="badge ${badgeCls}">${badgeTxt}</span>
        </div>
        <p style="font-size:12px; color:var(--text-sub); margin-bottom:10px; line-height:1.5;">
          연결해 두면 재료·레시피·공부 노트 사진이 구글 드라이브에 자동 백업되어 브라우저를 초기화해도 복원할 수 있어요.
        </p>
        <div class="form-group" style="margin-bottom:9px;">
          <label class="form-label">Apps Script 웹 앱 URL</label>
          <input id="cloud-url-input" type="url" class="form-input" placeholder="https://script.google.com/macros/s/.../exec" value="${esc(cfg.url)}" />
        </div>
        <div class="form-group" style="margin-bottom:11px;">
          <label class="form-label">비밀번호 (SECRET_KEY)</label>
          <input id="cloud-key-input" type="password" class="form-input" placeholder="Apps Script에 설정한 비밀번호" value="${esc(cfg.key)}" />
        </div>
        <div style="display:flex; gap:8px;">
          <button id="cloud-connect-btn" type="button" class="btn-primary" style="flex:1; font-size:13px;" ${isSyncing ? 'disabled' : ''}>
            ${isSyncing ? '연결 중...' : '🔗 연결 및 동기화 시작'}
          </button>
          ${isEditingConfig ? `<button id="cloud-cancel-edit" type="button" class="btn-secondary" style="font-size:13px;">취소</button>` : ''}
        </div>
      `;

      document.getElementById('cloud-connect-btn')?.addEventListener('click', () => {
        const u = document.getElementById('cloud-url-input')?.value || '';
        const k = document.getElementById('cloud-key-input')?.value || '';
        connectAndSync(u, k);
      });
      document.getElementById('cloud-cancel-edit')?.addEventListener('click', () => {
        isEditingConfig = false;
        renderCloudCard();
      });
      return;
    }

    card.innerHTML = `
      <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; margin-bottom:8px;">
        <h3 style="font-size:15px; font-weight:800;">☁️ 구글 드라이브 자동 백업</h3>
        <span class="badge ${badgeCls}">${badgeTxt}</span>
      </div>
      <div style="background:var(--primary-soft); border:1px solid var(--primary-border); border-radius:11px; padding:9px 11px; margin-bottom:10px; font-size:12px; color:var(--primary-dark);">
        <div style="font-weight:800;">최근 동기화: ${esc(formatTime(cfg.lastSyncAt))}</div>
        <div style="margin-top:2px; opacity:0.9;">데이터 수정 시 2~3초 후 자동으로 드라이브에 저장됩니다.</div>
      </div>
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-bottom:8px;">
        <button id="cloud-push-btn" type="button" class="btn-primary" style="font-size:12.5px; min-height:39px;" ${isSyncing ? 'disabled' : ''}>📤 지금 백업</button>
        <button id="cloud-pull-btn" type="button" class="btn-secondary" style="font-size:12.5px; min-height:39px;" ${isSyncing ? 'disabled' : ''}>📥 드라이브 복원</button>
      </div>
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px;">
        <button id="cloud-edit-btn" type="button" class="btn-soft btn-sm" style="justify-content:center; min-height:34px;">⚙️ 주소·비밀번호 변경</button>
        <button id="cloud-disconnect-btn" type="button" class="btn-danger-soft btn-sm" style="justify-content:center; min-height:34px;">연동 해제</button>
      </div>
    `;

    document.getElementById('cloud-push-btn')?.addEventListener('click', () => {
      pushToCloud(false);
    });
    document.getElementById('cloud-pull-btn')?.addEventListener('click', () => {
      if (window.confirm('구글 드라이브의 백업 데이터로 현재 기기 데이터를 덮어쓸까요?')) {
        pullFromCloud(false);
      }
    });
    document.getElementById('cloud-edit-btn')?.addEventListener('click', () => {
      isEditingConfig = true;
      renderCloudCard();
    });
    document.getElementById('cloud-disconnect-btn')?.addEventListener('click', () => {
      if (window.confirm('구글 드라이브 자동 백업 연동을 해제할까요? (드라이브 파일은 삭제되지 않습니다)')) {
        localStorage.removeItem(CLOUD_CFG_KEY);
        isEditingConfig = false;
        renderCloudCard();
        cloudToast('구글 드라이브 연동을 해제했어요.');
      }
    });
  }

  function init() {
    lastSyncedRaw = localStorage.getItem(STORAGE_KEY) || '';
    renderCloudCard();
    setTimeout(() => {
      lastSyncedRaw = localStorage.getItem(STORAGE_KEY) || '';
      readyForAutoSync = true;
    }, 1500);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
