import { useEffect, useId, useState } from "react";
import { AlertTriangle, Loader2, Trash2, X } from "lucide-react";

/**
 * "Are you sure?" popup shown before the Victims tab is cleared.
 * `onConfirm` resolves on success (parent then unmounts this modal)
 * and throws an Error whose message is shown inside the modal on failure.
 */
export default function ConfirmClearVictimsModal({ victimUpdateCount = 0, casualtyCount = 0, onCancel, onConfirm }) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const titleId = useId();

  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.key === "Escape" && !submitting) onCancel?.();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [submitting, onCancel]);

  const handleClear = async () => {
    if (submitting) return;
    setSubmitting(true);
    setError("");
    try {
      await onConfirm?.();
    } catch (err) {
      setError(err?.message || "Failed to clear victim logs.");
      setSubmitting(false);
    }
  };

  const handleCancel = () => {
    if (!submitting) onCancel?.();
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
            <Trash2 size={16} className="text-red-500" />
            <h3 id={titleId} className="text-xs font-bold uppercase tracking-wider font-mono">
              Clear Victim Logs
            </h3>
          </div>
          <button
            type="button"
            onClick={handleCancel}
            disabled={submitting}
            aria-label="Close"
            className="text-slate-400 hover:text-white transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <X size={16} />
          </button>
        </div>

        <div className="p-5 space-y-4">
          <p className="text-sm font-bold text-slate-900">Are you sure you want to clear the victim logs?</p>

          <ul className="text-xs text-slate-600 list-disc pl-4 space-y-1">
            <li>
              {victimUpdateCount} victim update{victimUpdateCount === 1 ? "" : "s"} from rescuer phones leave
              this list and the map.
            </li>
            <li>
              {casualtyCount} casualty record{casualtyCount === 1 ? "" : "s"} {casualtyCount === 1 ? "is" : "are"} deleted.
            </li>
            <li>Casualty counts in Reports are kept. New updates from rescuers still appear.</li>
          </ul>

          <div className="flex items-start gap-1.5 p-2.5 bg-red-50 border border-red-100 rounded-lg text-[11px] text-red-700">
            <AlertTriangle size={12} className="shrink-0 mt-0.5" />
            <p>Do this only when rescue is done. It cannot be undone from the dashboard.</p>
          </div>

          {error && (
            <p role="alert" className="text-[11px] text-red-700 bg-red-50 border border-red-200 rounded-lg px-2.5 py-2">
              {error}
            </p>
          )}
        </div>

        <div className="bg-slate-50 border-t border-slate-100 px-4 py-3 flex gap-2 justify-end">
          <button
            type="button"
            onClick={handleCancel}
            disabled={submitting}
            autoFocus
            className="px-3 py-1.5 bg-white border border-slate-200 text-slate-600 hover:bg-slate-50 text-[10px] font-bold uppercase rounded-lg transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleClear}
            disabled={submitting}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-red-700 hover:bg-red-800 text-white text-[10px] font-bold uppercase tracking-wider rounded-lg transition-all shadow-xs cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {submitting ? (
              <>
                <Loader2 size={10} className="animate-spin" />
                Clearing...
              </>
            ) : (
              <>
                <Trash2 size={10} />
                Yes, Clear Logs
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
