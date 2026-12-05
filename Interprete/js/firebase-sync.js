/* Sincronización del modelo LSM entre navegadores, limitada a la cuenta autorizada. */
'use strict';
window.FirebaseSync = (() => {
  const ADMINS = new Set([
    'miguelcruz15052@gmail.com',
    'susy00hv@gmail.com'
  ]);
  const cfg = {
    apiKey: 'AIzaSyCVD90xhH2wtUIHjQn2KIgqeCIOGh3eE10',
    authDomain: 'interprete-lsm-compartido.firebaseapp.com',
    databaseURL: 'https://interprete-lsm-compartido-default-rtdb.firebaseio.com',
    projectId: 'interprete-lsm-compartido',
    storageBucket: 'interprete-lsm-compartido.firebasestorage.app',
    messagingSenderId: '347651200792',
    appId: '1:347651200792:web:d8634439872e2fa57d306d'
  };
  const OWN_KEY = 'lsm.modelo.local';
  const CLIENT_KEY = 'lsm.sync.client';
  const clientId = localStorage.getItem(CLIENT_KEY) || (() => {
    const id = (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);
    localStorage.setItem(CLIENT_KEY, id); return id;
  })();
  let db, ref, own = {}, onModels = () => {}, onStatus = () => {}, connected = false, ready = false, canWrite = false, timer;

  function say(text) { onStatus({ text, signedIn: canWrite, canWrite }); }
  function readOwn() {
    try {
      const saved = localStorage.getItem(OWN_KEY);
      if (saved) own = JSON.parse(saved).data || {};
      else {
        const old = localStorage.getItem('lsm.modelo');
        if (old) own = JSON.parse(old).data || {};
      }
    } catch (_) { own = {}; }
    saveOwn();
  }
  function saveOwn() {
    try { localStorage.setItem(OWN_KEY, JSON.stringify({ formato: 'lsm-knn', version: 1, dims: 99, data: own })); }
    catch (e) { console.warn('No se pudo guardar el entrenamiento local:', e); }
  }
  function cloneData(data) {
    const out = {};
    for (const [label, examples] of Object.entries(data || {})) {
      if (!Array.isArray(examples)) continue;
      out[label] = examples.filter(v => Array.isArray(v) && v.length === 99).map(v => v.slice());
    }
    return out;
  }
  function merge(snapshot) {
    const combined = {}, seen = {};
    const add = data => {
      for (const [label, vectors] of Object.entries(data || {})) {
        combined[label] ||= []; seen[label] ||= new Set();
        for (const vector of vectors || []) {
          if (!Array.isArray(vector) || vector.length !== 99) continue;
          const key = vector.join(',');
          if (!seen[label].has(key)) { seen[label].add(key); combined[label].push(vector); }
        }
      }
    };
    add(own);
    if (snapshot) snapshot.forEach(child => add(child.val() && child.val().data));
    for (const label of Object.keys(combined)) combined[label] = combined[label].slice(-400);
    onModels(combined);
  }
  function queueUpload() {
    saveOwn();
    clearTimeout(timer); timer = setTimeout(upload, 600);
  }
  async function upload() {
    if (!ref || !canWrite || !connected || !navigator.onLine) return;
    try {
      await ref.child(clientId).set({ data: own, updatedAt: firebase.database.ServerValue.TIMESTAMP });
      say('Conectado: entrenamiento guardado y compartido con tu cuenta.', true);
    } catch (e) { say('No se pudo sincronizar ahora. El entrenamiento quedó guardado aquí y se reintentará al conectar.', true); console.warn(e); }
  }
  function attach(user) {
    if (ref) ref.off();
    canWrite = !!user && ADMINS.has(String(user.email || '').toLowerCase());
    ref = db.ref('modeloLSM/equipos');
    ref.on('value', snapshot => {
      ready = true; merge(snapshot);
      say(connected
        ? (canWrite ? 'Conectado: modelo compartido actualizado. Puedes entrenar y modificarlo.' : 'Modelo compartido actualizado. Lectura pública; solo las cuentas administradoras pueden modificarlo.')
        : 'Sin internet: se muestra la última copia guardada de este modelo.');
      // Publica el entrenamiento local anterior al primer inicio de sesión.
      const mine = snapshot.child(clientId).val();
      if (!mine && Object.values(own).some(a => a.length)) upload();
    }, error => {
      connected = false;
      say('No se pudo leer Firebase. Se conserva el último modelo guardado en este dispositivo.');
      console.warn('Firebase:', error);
    });
    if (!canWrite) say('Conectando al modelo compartido en modo lectura…');
  }
  function init(knn, modelsChanged, statusChanged) {
    onModels = modelsChanged; onStatus = statusChanged; readOwn();
    if (Object.values(own).some(a => a.length)) onModels(cloneData(own));
    if (typeof firebase === 'undefined') { say('Sin conexión a Firebase. El entrenamiento local sigue disponible.'); return; }
    try {
      if (!firebase.apps.length) firebase.initializeApp(cfg);
      firebase.auth().setPersistence(firebase.auth.Auth.Persistence.LOCAL).catch(console.warn);
      db = firebase.database();
      db.ref('.info/connected').on('value', snap => {
        connected = snap.val() === true;
        if (connected && ready) upload();
        if (!connected && firebase.auth().currentUser && canWrite) say('Sin internet: los cambios quedan guardados aquí y se sincronizarán al reconectar.');
      });
      firebase.auth().onAuthStateChanged(user => {
        attach(user);
      });
    } catch (e) { say('No se pudo iniciar la sincronización: ' + e.message); console.warn(e); }
  }
  function capture(label, vector) {
    if (!canWrite) return;
    own[label] ||= [];
    own[label].push(vector.map(v => Math.round(v * 1000) / 1000));
    if (own[label].length > 80) own[label].splice(Math.floor(Math.random() * own[label].length), 1);
    queueUpload();
  }
  function clearOwn(label) {
    if (!canWrite) return;
    const removed = cloneData(own);
    if (label) delete own[label]; else own = {};
    const cached = JSON.parse(localStorage.getItem('lsm.modelo') || '{"data":{}}');
    const localModel = cloneData(cached.data || {});
    const labels = label ? [label] : Object.keys(removed);
    for (const key of labels) {
      const keys = new Set((removed[key] || []).map(v => v.join(',')));
      localModel[key] = (localModel[key] || []).filter(v => !keys.has(v.join(',')));
    }
    onModels(localModel);
    queueUpload();
  }
  function replaceOwn(data) {
    if (!canWrite) return;
    own = cloneData(data);
    queueUpload();
  }
  function signIn() {
    if (typeof firebase === 'undefined') return Promise.reject(new Error('Conéctate a internet para iniciar sesión.'));
    return firebase.auth().signInWithPopup(new firebase.auth.GoogleAuthProvider());
  }
  function signOut() { return firebase && firebase.auth().signOut(); }
  window.addEventListener('online', upload);
  return { init, capture, clearOwn, replaceOwn, signIn, signOut, flush: queueUpload };
})();
