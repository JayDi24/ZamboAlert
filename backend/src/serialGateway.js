const KNOWN_USB_VENDOR_IDS = new Set(['10c4', '1a86', '0403', '303a', '2341']);

/**
 * Extracts a parsed telemetry object from a Gateway UART line (`JSON:{...}`),
 * or returns null for non-JSON / malformed lines.
 */
function parseGatewaySerialLine(line) {
  if (typeof line !== 'string') return null;
  const trimmed = line.trim();
  if (!trimmed.startsWith('JSON:')) return null;
  try {
    const parsed = JSON.parse(trimmed.slice(5).trim());
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Selects the most likely ESP32 Gateway serial port from SerialPort.list().
 */
function pickGatewayPort(ports, configuredPath = '') {
  if (!Array.isArray(ports) || ports.length === 0) return null;
  if (configuredPath) {
    return ports.find((p) => p.path && p.path.toLowerCase() === configuredPath.toLowerCase()) || null;
  }
  const known = ports.find(
    (p) => p.vendorId && KNOWN_USB_VENDOR_IDS.has(String(p.vendorId).toLowerCase()),
  );
  if (known) return known;
  return ports.find((p) => Boolean(p.vendorId)) || null;
}

/**
 * Formats a WiFi/Server provisioning command line for the gateway UART.
 */
function formatWifiSerialCommand({ ssid, password = '', serverUrl = '', version = 1 }) {
  return `SET_WIFI:${JSON.stringify({
    ssid: String(ssid),
    password: String(password),
    serverUrl: String(serverUrl),
    version: Number(version) || 1,
  })}\n`;
}

/**
 * Watches USB Serial ports for a plugged-in ZamboAlert Gateway and forwards
 * every `JSON:{...}` line into `onPacket(packet)`. Safe to call when no
 * gateway is attached; reconnects automatically when plugged in.
 */
function startSerialGatewayReader(onPacket, options = {}) {
  const noop = () => {};
  noop.getStatus = () => ({ connected: false, portPath: null });
  noop.sendWifiConfig = () => false;

  if (process.env.GATEWAY_SERIAL_ENABLED === '0') return noop;

  let SerialPort;
  let ReadlineParser;
  try {
    ({ SerialPort, ReadlineParser } = require('serialport'));
  } catch (err) {
    console.warn('[USB Gateway] serialport package unavailable:', err.message);
    return noop;
  }

  const baudRate = Number(options.baudRate || process.env.GATEWAY_SERIAL_BAUD || 115200);
  const configuredPath = (options.path || process.env.GATEWAY_SERIAL_PORT || '').trim();
  const scanIntervalMs = options.scanIntervalMs || 5000;

  let stopped = false;
  let activePort = null;
  let scanning = false;

  const tryConnect = async () => {
    if (stopped || activePort || scanning) return;
    scanning = true;
    try {
      const ports = await SerialPort.list();
      const target = pickGatewayPort(ports, configuredPath);
      if (!target || stopped) return;

      const port = new SerialPort({ path: target.path, baudRate, autoOpen: false });
      const parser = port.pipe(new ReadlineParser({ delimiter: '\n' }));

      activePort = port;

      parser.on('data', (line) => {
        if (typeof line === 'string' && line.trim().startsWith('WIFI_UPDATED:')) {
          console.log(`[USB Gateway] ${line.trim()}`);
          return;
        }
        const packet = parseGatewaySerialLine(line);
        if (!packet) return;
        // onPacket may answer true/false or a promise of it.
        Promise.resolve(onPacket(packet)).then((ok) => {
          if (ok) console.log(`[USB Gateway] Packet from node ${packet.nodeId || '?'} (msgType=${packet.msgType})`);
        }, (error) => console.error('[USB Gateway] Packet handling failed', error));
      });

      port.on('close', () => {
        if (activePort === port) {
          activePort = null;
          console.log(`[USB Gateway] Disconnected from ${target.path}; waiting for reconnect...`);
        }
      });

      port.on('error', (err) => {
        console.warn(`[USB Gateway] Serial error on ${target.path}: ${err.message}`);
        if (activePort === port) activePort = null;
      });

      port.open((err) => {
        if (err) {
          console.warn(`[USB Gateway] Could not open ${target.path}: ${err.message}`);
          if (activePort === port) activePort = null;
          return;
        }
        console.log(`[USB Gateway] Listening on ${target.path} (${baudRate} baud)`);
      });
    } catch (err) {
      console.warn('[USB Gateway] Port scan failed:', err.message);
    } finally {
      scanning = false;
    }
  };

  void tryConnect();
  const timer = setInterval(() => {
    void tryConnect();
  }, scanIntervalMs);
  if (typeof timer.unref === 'function') timer.unref();

  const stop = () => {
    stopped = true;
    clearInterval(timer);
    if (activePort && activePort.isOpen) {
      activePort.close(() => {});
    }
    activePort = null;
  };

  stop.getStatus = () => ({
    connected: Boolean(activePort && activePort.isOpen),
    portPath: activePort && activePort.isOpen ? activePort.path : null,
  });

  stop.sendWifiConfig = (config) => {
    if (!activePort || !activePort.isOpen) return false;
    try {
      const cmd = formatWifiSerialCommand(config);
      activePort.write(cmd);
      return true;
    } catch (err) {
      console.warn('[USB Gateway] Failed to write WiFi config:', err.message);
      return false;
    }
  };

  return stop;
}

module.exports = {
  parseGatewaySerialLine,
  pickGatewayPort,
  formatWifiSerialCommand,
  startSerialGatewayReader,
};
