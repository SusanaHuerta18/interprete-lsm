/*
  usbserial.js — Puerto serie sobre WebUSB para Chrome Android (cable OTG)
  Soporta:  Arduino oficial / 16U2 (CDC-ACM), CH340/CH341, CP210x, FTDI FT232.
  Uso:
    const port = new UsbSerial({ baudRate: 9600, onLine: t => ..., onLog: t => ... });
    await port.connect();            // pide el dispositivo (requiere toque del usuario)
    await port.reconnect();          // reabre uno ya autorizado (sin diálogo)
    await port.writeLine("HOLA");
*/
(function (g) {
  'use strict';

  const VID = { ARDUINO: 0x2341, ARDUINO_ORG: 0x2A03, CH340: 0x1A86, CP210X: 0x10C4, FTDI: 0x0403 };
  const FILTERS = [
    { vendorId: VID.ARDUINO }, { vendorId: VID.ARDUINO_ORG },
    { vendorId: VID.CH340 }, { vendorId: VID.CP210X }, { vendorId: VID.FTDI }
  ];

  const hex = (n, w = 4) => '0x' + n.toString(16).toUpperCase().padStart(w, '0');
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  function chipOf(dev) {
    switch (dev.vendorId) {
      case VID.CH340: return 'ch340';
      case VID.CP210X: return 'cp210x';
      case VID.FTDI: return 'ftdi';
      default: return 'cdc';
    }
  }

  // Divisores de baudios CH34x (tabla de usb-serial-for-android / ch341.c)
  const CH34X_BAUD = {
    2400: [0xD901, 0x0038], 4800: [0x6402, 0x001F], 9600: [0xB202, 0x0013],
    19200: [0xD902, 0x000D], 38400: [0x6403, 0x000A], 57600: [0x9803, 0x0010],
    115200: [0xCC03, 0x0008]
  };
  // FTDI (reloj base 3 MHz). 9600 -> 312.5 -> 0x4138
  function ftdiDivisor(baud) {
    const div8 = Math.round((3000000 * 8) / baud);           // en octavos
    const intPart = div8 >> 3, frac = div8 & 7;
    const fracCode = [0, 3, 2, 4, 1, 5, 6, 7][frac];          // codificación sub-entera FTDI
    const v = intPart | ((fracCode & 3) << 14);
    const idx = (fracCode >> 2) & 1;
    return { value: v & 0xFFFF, index: idx };   // bit 17 del divisor va en wIndex (FT232R)
  }

  class UsbSerial {
    constructor(opts = {}) {
      this.baudRate = opts.baudRate || 9600;
      this.onLine = opts.onLine || (() => {});
      this.onLog = opts.onLog || (() => {});
      this.onState = opts.onState || (() => {});
      this.device = null;
      this.chip = null;
      this.ifNum = 0; this.ctrlIfNum = 0;
      this.epIn = 0; this.epOut = 0;
      this.connected = false;
      this._rx = '';
      this._queue = Promise.resolve();
      this._reading = false;
      this._readyResolve = null;

      if (g.navigator && navigator.usb) {
        navigator.usb.addEventListener('disconnect', e => {
          if (e.device === this.device) {
            this.log('USB desconectado');
            this._teardown();
          }
        });
        navigator.usb.addEventListener('connect', e => {
          this.log('USB conectado: ' + hex(e.device.vendorId) + ':' + hex(e.device.productId) + ' (reintentando)');
          if (!this.connected) this._open(e.device).catch(err => this.log('Reconexión falló: ' + err.message));
        });
      }
    }

    static get supported() { return !!(g.navigator && navigator.usb); }
    static get filters() { return FILTERS; }

    log(t) { this.onLog(t); }

    async connect() {
      if (!UsbSerial.supported) throw new Error('Este navegador no tiene WebUSB (usa Chrome en Android, sitio HTTPS).');
      const dev = await navigator.usb.requestDevice({ filters: FILTERS });
      await this._open(dev);
    }

    async reconnect() {
      if (!UsbSerial.supported) return false;
      const list = await navigator.usb.getDevices();
      const dev = list.find(d => FILTERS.some(f => f.vendorId === d.vendorId));
      if (!dev) return false;
      await this._open(dev);
      return true;
    }

    async _open(dev) {
      this.device = dev;
      this.chip = chipOf(dev);
      this.log(`Dispositivo: ${dev.manufacturerName || '?'} / ${dev.productName || '?'}  VID ${hex(dev.vendorId)} PID ${hex(dev.productId)}  chip=${this.chip}`);
      if (!dev.opened) await dev.open();
      if (dev.configuration === null) await dev.selectConfiguration(1);
      this._describe(dev);
      this._findEndpoints(dev);

      try {
        if (this.chip === 'cdc' && this.ctrlIfNum !== this.ifNum) await dev.claimInterface(this.ctrlIfNum);
        await dev.claimInterface(this.ifNum);
      } catch (e) {
        throw new Error('No se pudo reclamar la interfaz USB (' + e.message + '). ' +
          'Cierra apps que usen el Arduino (Serial USB Terminal, ArduinoDroid…), ' +
          'quita "Abrir de forma predeterminada" para esa app en Ajustes y vuelve a conectar el cable.');
      }

      const ready = new Promise(r => { this._readyResolve = r; });
      await this['_init_' + this.chip]();
      this.connected = true;
      this.onState(true);
      this._readLoop();

      // Abrir con DTR reinicia el Uno: esperar el "LISTO" del sketch (o 2.5 s)
      const t0 = performance.now();
      await Promise.race([ready, sleep(2500)]);
      this.log(`Enlace listo en ${Math.round(performance.now() - t0)} ms (IN ${hex(this.epIn, 2)}, OUT ${hex(this.epOut, 2)}, ${this.baudRate} bps)`);
    }

    _describe(dev) {
      for (const itf of dev.configuration.interfaces) {
        const a = itf.alternates[0];
        const eps = a.endpoints.map(e => `${e.direction}#${e.endpointNumber}/${e.type}/${e.packetSize}`).join(', ');
        this.log(`  interfaz ${itf.interfaceNumber}: clase ${hex(a.interfaceClass, 2)} [${eps}]`);
      }
    }

    _findEndpoints(dev) {
      const itfs = dev.configuration.interfaces;
      const withBulk = itfs.filter(i => i.alternates[0].endpoints.some(e => e.type === 'bulk'));
      const ctrl = itfs.find(i => i.alternates[0].interfaceClass === 0x02);           // CDC control
      const data = withBulk.find(i => i.alternates[0].interfaceClass === 0x0A)          // CDC data
                || withBulk[0];                                                         // vendor (CH340/CP210x/FTDI)
      if (!data) throw new Error('No encontré endpoints bulk en el dispositivo.');
      this.ifNum = data.interfaceNumber;
      this.ctrlIfNum = ctrl ? ctrl.interfaceNumber : data.interfaceNumber;
      const eps = data.alternates[0].endpoints;
      const epI = eps.find(e => e.type === 'bulk' && e.direction === 'in');
      const epO = eps.find(e => e.type === 'bulk' && e.direction === 'out');
      this.epIn = epI ? epI.endpointNumber : 0;
      this.epOut = epO.endpointNumber;
      this.packetSize = epO.packetSize || 64;
    }

    // ---------- Inicialización por chip ----------
    async _init_cdc() {
      const d = this.device, b = this.baudRate;
      const lineCoding = new Uint8Array([b & 0xFF, (b >> 8) & 0xFF, (b >> 16) & 0xFF, (b >> 24) & 0xFF, 0, 0, 8]); // 8N1
      await d.controlTransferOut({ requestType: 'class', recipient: 'interface', request: 0x20, value: 0, index: this.ctrlIfNum }, lineCoding); // SET_LINE_CODING
      await d.controlTransferOut({ requestType: 'class', recipient: 'interface', request: 0x22, value: 0x03, index: this.ctrlIfNum });            // SET_CONTROL_LINE_STATE DTR|RTS
    }

    async _ch(reqOut, value, index) {
      return this.device.controlTransferOut({ requestType: 'vendor', recipient: 'device', request: reqOut, value, index });
    }
    async _chIn(req, value, index) {
      try { return await this.device.controlTransferIn({ requestType: 'vendor', recipient: 'device', request: req, value, index }, 2); }
      catch (e) { this.log('  (aviso CH34x ' + hex(req, 2) + ': ' + e.message + ')'); }
    }
    async _chBaud() {
      const v = CH34X_BAUD[this.baudRate];
      if (!v) throw new Error('Baudios no soportados para CH340: ' + this.baudRate);
      await this._ch(0x9A, 0x1312, v[0]);
      await this._ch(0x9A, 0x0F2C, v[1]);
    }
    async _init_ch340() {
      await this._chIn(0x5F, 0, 0);
      await this._ch(0xA1, 0, 0);
      await this._chBaud();
      await this._chIn(0x95, 0x2518, 0);
      await this._ch(0x9A, 0x2518, 0x0050);       // 8N1
      await this._chIn(0x95, 0x0706, 0);
      await this._ch(0xA1, 0x501F, 0xD90A);
      await this._chBaud();
      await this._ch(0xA4, (~0x60) & 0xFFFF, 0);  // DTR+RTS activos (lógica invertida)
    }

    async _cp(request, value, data) {
      const s = { requestType: 'vendor', recipient: 'interface', request, value, index: this.ifNum };
      return data ? this.device.controlTransferOut(s, data) : this.device.controlTransferOut(s);
    }
    async _init_cp210x() {
      const b = this.baudRate;
      await this._cp(0x00, 0x0001);                                    // IFC_ENABLE
      await this._cp(0x1E, 0, new Uint8Array([b & 0xFF, (b >> 8) & 0xFF, (b >> 16) & 0xFF, (b >> 24) & 0xFF])); // SET_BAUDRATE
      await this._cp(0x03, 0x0800);                                    // SET_LINE_CTL 8N1
      await this._cp(0x07, 0x0303);                                    // SET_MHS DTR+RTS
    }

    async _ft(request, value, index = 0) {
      return this.device.controlTransferOut({ requestType: 'vendor', recipient: 'device', request, value, index });
    }
    async _init_ftdi() {
      const div = ftdiDivisor(this.baudRate);
      await this._ft(0x00, 0x0000);              // reset
      await this._ft(0x03, div.value, div.index);// baud
      await this._ft(0x04, 0x0008);              // 8N1
      await this._ft(0x02, 0x0000);              // sin control de flujo
      await this._ft(0x01, 0x0303);              // DTR+RTS
    }

    // ---------- Lectura ----------
    async _readLoop() {
      if (!this.epIn || this._reading) return;
      this._reading = true;
      const dec = new TextDecoder();
      while (this.connected) {
        try {
          const r = await this.device.transferIn(this.epIn, 64);
          if (r.status === 'stall') { await this.device.clearHalt('in', this.epIn); continue; }
          if (!r.data || !r.data.byteLength) continue;
          let bytes = new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength);
          if (this.chip === 'ftdi') bytes = bytes.slice(2);   // FTDI antepone 2 bytes de estado
          if (!bytes.length) { await sleep(10); continue; }
          this._rx += dec.decode(bytes, { stream: true });
          let i;
          while ((i = this._rx.indexOf('\n')) >= 0) {
            const line = this._rx.slice(0, i).replace(/\r$/, '');
            this._rx = this._rx.slice(i + 1);
            if (line === 'LISTO' && this._readyResolve) { this._readyResolve(); this._readyResolve = null; }
            this.onLine(line);
          }
        } catch (e) {
          if (this.connected) this.log('Lectura detenida: ' + e.message);
          break;
        }
      }
      this._reading = false;
    }

    // ---------- Escritura (en cola, troceada por paquete) ----------
    write(text) {
      const data = new TextEncoder().encode(text);
      this._queue = this._queue.then(async () => {
        if (!this.connected) throw new Error('Sin conexión USB');
        for (let o = 0; o < data.length; o += this.packetSize) {
          const r = await this.device.transferOut(this.epOut, data.slice(o, o + this.packetSize));
          if (r.status !== 'ok') throw new Error('transferOut: ' + r.status);
        }
      }).catch(e => { this.log('Error al enviar: ' + e.message); });
      return this._queue;
    }
    writeLine(text) { return this.write(text + '\n'); }

    async disconnect() {
      const d = this.device;
      this._teardown();
      if (d && d.opened) { try { await d.close(); } catch (_) {} }
    }
    _teardown() {
      this.connected = false;
      this._readyResolve = null;
      this.onState(false);
    }
  }

  g.UsbSerial = UsbSerial;
  g.UsbSerial._ftdiDivisor = ftdiDivisor;
})(typeof window !== 'undefined' ? window : globalThis);
