import { useEffect, useId, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle,
  ChevronRight,
  Compass,
  LifeBuoy,
  Loader2,
  Navigation,
  Siren,
  X,
} from "lucide-react";
import { RescuerBadge } from "./DashboardMap";
import {
  backupCandidates,
  callerName,
  comingLabel,
  isRescuerSos,
  openForLabel,
  positionOf,
  reasonLabel,
  responderName,
  sendConfirmText,
} from "./backupCalls";

const MAP_PANEL_ROWS = 3;

/**
 * Compact list of open calls over the Tactical Map (rescuer SOS first, see
 * openCalls). Nothing when there is none. With a rescuer SOS open the header
 * turns red: a rescuer is trapped or hurt.
 */
export function BackupMapPanel({ calls, onShowOnMap, onOpenTab }) {
  if (!calls.length) return null;
  const more = calls.length - MAP_PANEL_ROWS;
  const sosCount = calls.filter(isRescuerSos).length;
  return (
    <section
      aria-label={sosCount ? "Rescuer SOS and backup calls" : "Open backup calls"}
      className={`pointer-events-auto min-h-0 flex flex-col bg-green-50/95 backdrop-blur-md rounded-xl border shadow-md overflow-hidden ${
        sosCount ? "border-red-500 border-2" : "border-green-300"
      }`}
    >
      {sosCount ? (
        <h2 role="alert" className="shrink-0 px-3 py-1.5 bg-red-600 text-white text-[11px] font-bold font-mono uppercase tracking-wider flex items-center gap-1.5">
          <Siren size={13} />
          {sosCount === 1 ? "Rescuer SOS: trapped or hurt" : `${sosCount} rescuer SOS: trapped or hurt`}
        </h2>
      ) : (
        <h2 className="shrink-0 px-3 py-1.5 bg-green-700 text-white text-[11px] font-bold font-mono uppercase tracking-wider flex items-center gap-1.5">
          <LifeBuoy size={13} />
          Backup Calls
        </h2>
      )}
      <div className="min-h-0 overflow-y-auto custom-scrollbar divide-y divide-green-200">
        {calls.slice(0, MAP_PANEL_ROWS).map((call) => {
          const located = positionOf(call.caller) !== null;
          const sos = isRescuerSos(call);
          return (
            <button
              key={call.id}
              type="button"
              onClick={() => onShowOnMap(call)}
              disabled={!located}
              title={located ? "Show on map" : "The caller has no position yet"}
              className={`block w-full min-h-[48px] px-3 py-1.5 text-left text-slate-900 disabled:hover:bg-transparent transition-colors cursor-pointer disabled:cursor-default ${
                sos ? "bg-red-50 hover:bg-red-100" : "hover:bg-green-100"
              }`}
            >
              <span className={`block text-xs font-bold truncate ${sos ? "text-red-700" : ""}`}>
                {sos ? `SOS · ${callerName(call)}` : callerName(call)}
              </span>
              <span className="block text-[11px] text-slate-600 truncate">
                {reasonLabel(call.reason)} · {comingLabel(call)}
                {located ? "" : " · no location"}
              </span>
            </button>
          );
        })}
        {more > 0 && (
          <button
            type="button"
            onClick={onOpenTab}
            className="w-full min-h-[48px] @min-[900px]:min-h-[34px] px-3 text-xs font-bold text-green-800 hover:bg-green-100 transition-colors cursor-pointer flex items-center justify-between"
          >
            <span>+{more} more</span>
            <ChevronRight size={14} />
          </button>
        )}
      </div>
    </section>
  );
}

function ResponderBadge({ state }) {
  const arrived = state === "arrived";
  return (
    <span
      className={`text-[10px] font-mono font-semibold tracking-wider px-2.5 py-0.5 rounded-full uppercase border ${
        arrived ? "bg-teal-50 text-teal-700 border-teal-200/80" : "bg-amber-50 text-amber-700 border-amber-200/80"
      }`}
    >
      {arrived ? "Arrived" : "Coming"}
    </span>
  );
}

function BackupCallCard({ call, now, onShowOnMap, onSend, onClose }) {
  const located = positionOf(call.caller) !== null;
  const sos = isRescuerSos(call);
  return (
    <div
      className={`bg-white rounded-2xl p-5 shadow-xs flex flex-col justify-between space-y-4 hover:shadow-md transition-shadow ${
        sos ? "border-2 border-red-500" : "border border-green-300"
      }`}
    >
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span
            className={`inline-flex items-center gap-1 text-[10px] font-mono font-bold tracking-wider px-2.5 py-0.5 rounded-full uppercase border ${
              sos ? "bg-red-600 text-white border-red-600" : "bg-green-50 text-green-800 border-green-200/80"
            }`}
          >
            {sos && <Siren size={11} />}
            {reasonLabel(call.reason)}
          </span>
          <span className="text-xs font-mono text-slate-500 whitespace-nowrap">
            {openForLabel(call.createdAt, now.getTime())}
          </span>
        </div>
        <div className="text-base font-bold text-slate-900 break-words">{callerName(call)}</div>
        {call.note && (
          <div className="text-xs text-slate-700 bg-slate-50 p-3 rounded-xl border border-slate-100 italic break-words">“{call.note}”</div>
        )}
        <div className="text-xs font-bold text-slate-700 pt-1">{comingLabel(call)}</div>
        {call.responders.length > 0 && (
          <ul className="divide-y divide-slate-100 border-y border-slate-100">
            {call.responders.map((responder) => (
              <li key={responder.rescuerId} className="py-2 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-slate-900 break-words">{responderName(responder)}</div>
                  {responder.sentByOfficial && <div className="text-[11px] text-slate-500">sent by barangay</div>}
                </div>
                <ResponderBadge state={responder.state} />
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="pt-3 border-t border-slate-100 flex flex-wrap items-center justify-end gap-2">
        <button
          type="button"
          onClick={() => onShowOnMap(call)}
          disabled={!located}
          title={located ? undefined : "The caller has no position yet"}
          className="px-3 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs rounded-xl transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
        >
          Show on map
        </button>
        <button
          type="button"
          onClick={() => onSend(call)}
          className={`px-3 py-2 text-white font-bold text-xs rounded-xl transition-colors cursor-pointer ${
            sos ? "bg-red-600 hover:bg-red-700" : "bg-green-700 hover:bg-green-800"
          }`}
        >
          Send rescuer
        </button>
        <button
          type="button"
          onClick={() => onClose(call)}
          className="px-3 py-2 border border-slate-200 hover:bg-slate-50 text-slate-600 font-bold text-xs rounded-xl transition-colors cursor-pointer"
        >
          {sos ? "Close SOS" : "Close call"}
        </button>
      </div>
    </div>
  );
}

/** The Backup Calls tab: one card per open call. */
export function BackupCallsTab({ calls, now, onShowOnMap, onSend, onClose, onOpenMap }) {
  return (
    <div className="flex-1 bg-white rounded-2xl border border-slate-200 shadow-sm p-6 overflow-y-auto custom-scrollbar">
      <div className="flex items-center justify-between gap-3 mb-6">
        <div>
          <h2 className="text-base font-extrabold text-slate-900 tracking-tight">Backup Calls</h2>
          <p className="text-xs text-slate-500 mt-0.5">Rescuers asking other rescuers to come and help. A rescuer SOS (trapped or hurt) comes first.</p>
        </div>
        <button onClick={onOpenMap} className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold rounded-xl transition-all cursor-pointer flex items-center gap-2 whitespace-nowrap">
          <Compass size={14} />
          <span>View on Map</span>
        </button>
      </div>

      {calls.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-20 text-center gap-3">
          <LifeBuoy size={40} className="text-slate-300" />
          <span className="text-sm font-bold text-slate-800">No open backup calls or rescuer SOS.</span>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {calls.map((call) => (
            <BackupCallCard key={call.id} call={call} now={now} onShowOnMap={onShowOnMap} onSend={onSend} onClose={onClose} />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Picker for "Send rescuer". `call` is the call as it is now, or null once it
 * is no longer open; `calls` is every open call. `onSend(rescuer)` resolves
 * when the server has added the rescuer (the parent then unmounts this) and
 * throws an Error to show here. `onRefresh` resolves to { rescuers, calls } as
 * the server has them now, or null when it could not be reached.
 */
export function SendRescuerModal({ call, calls, rescuers, onRefresh, onSend, onClose }) {
  const [chosen, setChosen] = useState(null);
  const [confirming, setConfirming] = useState(null); // { dbId, text } of the rescuer being asked about
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  // The heading keeps the call's details after it is gone.
  const lastCall = useRef(call);
  if (call) lastCall.current = call;
  const shown = lastCall.current;

  const candidates = call ? backupCandidates(call, rescuers, calls) : [];
  const picked = candidates.find((c) => c.rescuer.dbId === chosen)?.rescuer;

  const handleSend = async () => {
    if (!picked || sending) return;
    setSending(true);
    setError("");
    try {
      // The lists can be seconds old, and a rescuer who was given a citizen or
      // joined another call since then must not be pulled away unasked.
      const fresh = await onRefresh();
      if (!fresh) throw new Error("Cannot reach the server. The rescuer was not sent.");
      const current = fresh.rescuers.find((r) => r.dbId === picked.dbId);
      if (!current) throw new Error("This rescuer's account no longer exists.");
      const question = sendConfirmText(current, shown, fresh.calls);
      if (question) setConfirming({ dbId: picked.dbId, text: question });
      else await onSend(picked);
    } catch (err) {
      setError(err?.message || "The rescuer was not sent.");
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-slate-900/50 backdrop-blur-xs p-4 animate-in fade-in duration-200">
      <div className="bg-white border border-slate-200 rounded-2xl w-full max-w-md shadow-2xl overflow-hidden animate-in zoom-in-95 duration-200">
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-100 bg-slate-50/50">
          <div className="flex items-center gap-2.5">
            <div
              className={`w-8 h-8 rounded-xl flex items-center justify-center ${
                isRescuerSos(shown) ? "bg-red-50 text-red-700" : "bg-green-50 text-green-700"
              }`}
            >
              {isRescuerSos(shown) ? <Siren size={16} /> : <LifeBuoy size={16} />}
            </div>
            <div>
              <h3 className="text-sm font-bold text-slate-900 uppercase tracking-wide font-mono">Send Rescuer</h3>
              <p className="text-[11px] text-slate-500">
                {isRescuerSos(shown) ? "Send a rescuer to help this trapped or hurt rescuer" : "Send a rescuer to this backup call"}
              </p>
            </div>
          </div>
          <button onClick={onClose} aria-label="Close" className="text-slate-400 hover:text-slate-700 p-1 rounded-lg transition-colors cursor-pointer">
            <X size={18} />
          </button>
        </div>

        <div className="p-6 flex flex-col gap-4">
          <div
            className={`rounded-xl p-4 text-xs space-y-1.5 border ${
              isRescuerSos(shown) ? "bg-red-50/60 border-red-200" : "bg-green-50/60 border-green-200"
            }`}
          >
            <div className="text-sm font-bold text-slate-900 break-words">{callerName(shown)}</div>
            <div className="text-slate-600">{reasonLabel(shown.reason)} · {comingLabel(shown)}</div>
            {shown.note && (
              <div className="text-slate-700 italic border-t border-slate-200/60 pt-2 mt-2 break-words">“{shown.note}”</div>
            )}
          </div>

          <div className="text-xs font-bold text-slate-600 uppercase tracking-wider">Rescuers ({candidates.length})</div>

          <div className="flex flex-col gap-2 max-h-64 overflow-y-auto custom-scrollbar pr-1">
            {candidates.length === 0 ? (
              <div className="text-xs text-slate-500 text-center py-6 italic">
                {call ? "No other approved rescuer to send." : isRescuerSos(shown) ? "This rescuer SOS is closed." : "This backup call is closed."}
              </div>
            ) : (
              candidates.map(({ rescuer, distanceLabel, online, task }) => (
                <button
                  key={rescuer.dbId}
                  type="button"
                  onClick={() => setChosen(rescuer.dbId)}
                  aria-pressed={chosen === rescuer.dbId}
                  className={`flex items-center justify-between gap-3 p-3.5 rounded-xl border text-left transition-all cursor-pointer ${
                    chosen === rescuer.dbId ? "border-green-600 bg-green-50/60 shadow-xs" : "border-slate-200/80 hover:border-slate-300 bg-white"
                  }`}
                >
                  <div className="min-w-0">
                    <div className="text-xs font-bold text-slate-900 break-words">{rescuer.name}</div>
                    <div className="text-[11px] text-slate-500 font-mono mt-0.5">{distanceLabel}</div>
                    {task && <div className="text-[11px] text-slate-600 mt-0.5 break-words">{task}</div>}
                  </div>
                  <div className="flex items-center gap-3 shrink-0">
                    <RescuerBadge status={online ? rescuer.status : "offline"} />
                    {chosen === rescuer.dbId ? (
                      <CheckCircle size={16} className="text-green-700" />
                    ) : (
                      <div className="w-4 h-4 rounded-full border border-slate-300 bg-white" />
                    )}
                  </div>
                </button>
              ))
            )}
          </div>

          {error && <p role="alert" className="text-xs font-semibold text-red-600">{error}</p>}

          <button
            type="button"
            onClick={handleSend}
            disabled={!picked || sending}
            className="w-full flex items-center justify-center gap-2 py-3 bg-green-700 hover:bg-green-800 disabled:opacity-40 text-white text-xs font-bold uppercase tracking-wider rounded-xl transition-all shadow-sm cursor-pointer"
          >
            <Navigation size={14} />
            {sending ? "SENDING..." : "SEND RESCUER"}
          </button>
        </div>
      </div>

      {confirming && confirming.dbId === picked?.dbId && (
        <ConfirmModal
          title="Send Rescuer"
          confirmLabel="Yes, Send"
          busyLabel="Sending..."
          onCancel={() => setConfirming(null)}
          onConfirm={() => onSend(picked)}
        >
          <p className="text-sm font-bold text-slate-900 break-words">{confirming.text}</p>
        </ConfirmModal>
      )}
    </div>
  );
}

/** "Are you sure?" before a call is closed. `onConfirm` throws an Error to show. */
export function CloseBackupCallModal({ call, onCancel, onConfirm }) {
  return (
    <ConfirmModal
      title={isRescuerSos(call) ? "Close Rescuer SOS" : "Close Backup Call"}
      confirmLabel={isRescuerSos(call) ? "Yes, Close SOS" : "Yes, Close Call"}
      busyLabel="Closing..."
      onCancel={onCancel}
      onConfirm={onConfirm}
    >
      <p className="text-sm font-bold text-slate-900 break-words">
        {isRescuerSos(call) ? `Close ${callerName(call)}'s rescuer SOS? Only do this once they are safe.` : `Close ${callerName(call)}'s backup call?`}
      </p>
      <p className="text-xs text-slate-600">
        {reasonLabel(call.reason)} · {comingLabel(call)}. The call ends for the caller and for every rescuer on the way.
      </p>
    </ConfirmModal>
  );
}

// Same look and behaviour as ConfirmClearVictimsModal, in the backup colour (green).
function ConfirmModal({ title, confirmLabel, busyLabel, onCancel, onConfirm, children }) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const titleId = useId();

  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.key === "Escape" && !submitting) onCancel();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [submitting, onCancel]);

  const handleConfirm = async () => {
    if (submitting) return;
    setSubmitting(true);
    setError("");
    try {
      await onConfirm();
    } catch (err) {
      setError(err?.message || "That did not work.");
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[10002] flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs animate-in fade-in duration-200">
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="bg-white border border-slate-200 rounded-2xl shadow-2xl w-full max-w-md overflow-hidden flex flex-col animate-in zoom-in-95 duration-200"
      >
        <div className="bg-slate-900 text-white px-4 py-3 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <AlertTriangle size={16} className="text-amber-400" />
            <h3 id={titleId} className="text-xs font-bold uppercase tracking-wider font-mono">{title}</h3>
          </div>
          <button
            type="button"
            onClick={onCancel}
            disabled={submitting}
            aria-label="Close"
            className="text-slate-400 hover:text-white transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <X size={16} />
          </button>
        </div>

        <div className="p-5 space-y-3">
          {children}
          {error && (
            <p role="alert" className="text-[11px] text-red-700 bg-red-50 border border-red-200 rounded-lg px-2.5 py-2">
              {error}
            </p>
          )}
        </div>

        <div className="bg-slate-50 border-t border-slate-100 px-4 py-3 flex gap-2 justify-end">
          <button
            type="button"
            onClick={onCancel}
            disabled={submitting}
            autoFocus
            className="px-3 py-1.5 bg-white border border-slate-200 text-slate-600 hover:bg-slate-50 text-[10px] font-bold uppercase rounded-lg transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleConfirm}
            disabled={submitting}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-green-700 hover:bg-green-800 text-white text-[10px] font-bold uppercase tracking-wider rounded-lg transition-all shadow-xs cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {submitting && <Loader2 size={10} className="animate-spin" />}
            {submitting ? busyLabel : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
