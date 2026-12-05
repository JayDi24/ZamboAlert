import { useState } from "react";
import { Eye, EyeOff, Info, RefreshCw, Save, Usb, Wifi } from "lucide-react";

export default function GatewaySetupTab({
  wifiSsid,
  setWifiSsid,
  wifiPassword,
  setWifiPassword,
  hasPassword,
  serverUrl,
  setServerUrl,
  configVersion,
  serialConnected,
  serialPort,
  gatewayConfigSaving,
  gatewayConfigLoading,
  onRefreshGatewayConfig,
  onSaveGatewayConfig,
}) {
  const [showPassword, setShowPassword] = useState(false);

  return (
    <div className="space-y-5 animate-in fade-in-30 duration-200 flex-grow flex flex-col">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h2 className="text-sm font-bold text-slate-900 uppercase tracking-wider font-mono">
            ZamboAlert Gateway Setup
          </h2>
          <p className="text-[11px] text-slate-500 mt-1">
            Update the ESP32 LoRa gateway&apos;s Wi-Fi credentials and backend endpoint without editing VS Code or re-flashing firmware.
          </p>
        </div>

        <button
          type="button"
          onClick={onRefreshGatewayConfig}
          disabled={gatewayConfigLoading}
          className="self-start sm:self-auto px-3 py-1.5 bg-white hover:bg-slate-50 border border-slate-200/80 rounded-lg text-[11px] font-semibold text-slate-700 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
        >
          <RefreshCw size={12} className={gatewayConfigLoading ? "animate-spin" : ""} />
          Refresh Status
        </button>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <div className="bg-slate-50/70 border border-slate-200/60 rounded-xl p-3.5 flex items-center gap-3">
          <div
            className={`w-9 h-9 rounded-lg flex items-center justify-center border ${
              serialConnected
                ? "bg-emerald-50 border-emerald-200 text-emerald-600"
                : "bg-slate-100 border-slate-200 text-slate-500"
            }`}
          >
            <Usb size={16} />
          </div>
          <div className="min-w-0">
            <div className="text-[10px] font-mono font-bold uppercase tracking-wider text-slate-500">
              USB Serial Link
            </div>
            <div className="text-xs font-semibold text-slate-900 truncate">
              {serialConnected
                ? `Connected (${serialPort || "USB UART"}) — pushes immediately`
                : "Not attached — syncs over Wi-Fi/HTTP"}
            </div>
          </div>
        </div>

        <div className="bg-slate-50/70 border border-slate-200/60 rounded-xl p-3.5 flex items-center gap-3">
          <div className="w-9 h-9 rounded-lg bg-red-50 border border-red-100 text-red-600 flex items-center justify-center">
            <Wifi size={16} />
          </div>
          <div className="min-w-0">
            <div className="text-[10px] font-mono font-bold uppercase tracking-wider text-slate-500">
              Sync Version
            </div>
            <div className="text-xs font-semibold text-slate-900 truncate font-mono">
              {configVersion > 0 ? `v${configVersion}` : "Using firmware defaults (secrets.h)"}
            </div>
          </div>
        </div>
      </div>

      <form
        onSubmit={onSaveGatewayConfig}
        className="space-y-4 bg-slate-50/50 p-5 border border-slate-100 rounded-xl max-w-2xl"
      >
        <div className="pb-2 border-b border-slate-200/55 flex justify-between items-center">
          <span className="text-[10px] font-bold text-slate-700 tracking-wider uppercase font-mono">
            Wi-Fi & Backend Endpoint
          </span>
          <span className="text-[9px] font-mono font-bold bg-red-50 border border-red-100 text-red-700 px-2 py-0.5 rounded uppercase">
            NVS Persistent
          </span>
        </div>

        <div className="space-y-1">
          <label className="text-[10px] font-bold text-slate-500 uppercase">
            Wi-Fi Network Name (SSID)
          </label>
          <input
            type="text"
            maxLength={32}
            value={wifiSsid}
            onChange={(e) => setWifiSsid(e.target.value)}
            className="w-full bg-white border border-slate-200/80 rounded px-3 py-2 text-xs text-slate-900 focus:outline-none focus:ring-1 focus:ring-red-500/30 focus:border-red-500 font-mono"
            placeholder="e.g. BarangayHall_WiFi"
            required
          />
        </div>

        <div className="space-y-1">
          <div className="flex items-center justify-between">
            <label className="text-[10px] font-bold text-slate-500 uppercase">
              Wi-Fi Password
            </label>
            {hasPassword && (
              <span className="text-[9px] font-mono text-emerald-700 bg-emerald-50 border border-emerald-100 px-1.5 rounded">
                Saved
              </span>
            )}
          </div>
          <div className="relative">
            <input
              type={showPassword ? "text" : "password"}
              maxLength={63}
              value={wifiPassword}
              onChange={(e) => setWifiPassword(e.target.value)}
              className="w-full bg-white border border-slate-200/80 rounded px-3 py-2 pr-9 text-xs text-slate-900 focus:outline-none focus:ring-1 focus:ring-red-500/30 focus:border-red-500 font-mono"
              placeholder={hasPassword ? "Leave blank to keep existing password" : "Enter Wi-Fi password"}
              required={!hasPassword}
            />
            <button
              type="button"
              onClick={() => setShowPassword((prev) => !prev)}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
              aria-label={showPassword ? "Hide password" : "Show password"}
            >
              {showPassword ? <EyeOff size={14} /> : <Eye size={14} />}
            </button>
          </div>
        </div>

        <div className="space-y-1">
          <label className="text-[10px] font-bold text-slate-500 uppercase">
            Backend Server URL (Optional)
          </label>
          <input
            type="url"
            value={serverUrl}
            onChange={(e) => setServerUrl(e.target.value)}
            className="w-full bg-white border border-slate-200/80 rounded px-3 py-2 text-xs text-slate-900 focus:outline-none focus:ring-1 focus:ring-red-500/30 focus:border-red-500 font-mono"
            placeholder="https://your-backend.onrender.com/api/telemetry"
          />
          <p className="text-[10px] text-slate-400">
            Leave blank to keep the gateway&apos;s current server URL. Supports both local LAN HTTP and Render HTTPS URLs.
          </p>
        </div>

        <div className="bg-white border border-slate-200/70 rounded-lg p-3 text-[11px] text-slate-600 flex items-start gap-2">
          <Info size={14} className="text-slate-500 flex-shrink-0 mt-0.5" />
          <div className="space-y-1 leading-relaxed">
            <p>
              <strong>Online gateway:</strong> automatically pulls the updated Wi-Fi &amp; Server URL within 60 seconds and saves it to flash (NVS).
            </p>
            <p>
              <strong>Moved to a new Wi-Fi network?</strong> Plug the gateway into the local server PC via USB and click Save to push the new credentials immediately over Serial.
            </p>
          </div>
        </div>

        <button
          type="submit"
          disabled={gatewayConfigSaving}
          className="w-full sm:w-auto px-5 py-2.5 bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white rounded-lg text-xs font-semibold tracking-wide transition-colors cursor-pointer flex items-center justify-center gap-1.5"
        >
          <Save size={13} />
          {gatewayConfigSaving ? "Saving & Pushing..." : "Save & Push to Gateway"}
        </button>
      </form>
    </div>
  );
}
