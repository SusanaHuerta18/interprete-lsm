/* Sincronización del modelo LSM entre navegadores, limitada a la cuenta autorizada. */
'use strict';
window.FirebaseSync = (() => {
  const OWNER = 'miguelcruz15052@gmail.com';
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
  let db, ref, own = {}, onModels = () => {}, onStatus = () => {}, connected = false, ready = false, timer;

  function say(text, signedIn = false) { onStatus({ text, signedIn }); }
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
    if (!ref || !connected || !navigator.onLine) return;
    try {
      await ref.child(clientId).set({ data: own, updatedAt: firebase.database.ServerValue.TIMESTAMP });
      say('Conectado: entrenamiento guardado y compartido con tu cuenta.', true);
    } catch (e) { say('No se pudo sincronizar ahora. El entrenamiento quedó guardado aquí y se reintentará al conectar.', true); console.warn(e); }
  }
  function attach(user) {
    if (user.email !== OWNER) {
      firebase.auth().signOut();
      say(`Esta cuenta no tiene acceso. Inicia con ${OWNER}.`);
      return;
    }
    ref = db.ref('modeloLSM/equipos');
    ref.on('value', snapshot => {
      ready = true; merge(snapshot);
      say(connected ? 'Conectado: ejemplos compartidos actualizados.' : 'Sin internet: se muestra el último modelo compartido guardado.', true);
      // Publica el entrenamiento local anterior al primer inicio de sesión.
      const mine = snapshot.child(clientId).val();
      if (!mine && Object.values(own).some(a => a.length)) upload();
    }, error => {
      connected = false;
      say('Sin conexión al servidor. Se conserva el último modelo guardado en este dispositivo.', true);
      console.warn('Firebase:', error);
    });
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
        if (!connected && firebase.auth().currentUser) say('Sin internet: entrenamiento guardado en este dispositivo; se sincronizará al reconectar.', true);
      });
      firebase.auth().onAuthStateChanged(user => {
        if (user) attach(user);
        else { if (ref) ref.off(); ref = null; ready = false; say('Inicia sesión con tu cuenta Google para sincronizar entre dispositivos.'); }
      });
    } catch (e) { say('No se pudo iniciar la sincronización: ' + e.message); console.warn(e); }
  }
  function capture(label, vector) {
    own[label] ||= [];
    own[label].push(vector.map(v => Math.round(v * 1000) / 1000));
    if (own[label].length > 80) own[label].splice(Math.floor(Math.random() * own[label].length), 1);
    queueUpload();
  }
  function clearOwn(label) {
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
