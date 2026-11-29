import { useState } from "react";
import { CheckCircle, RefreshCw, XCircle } from "lucide-react";
import { apiFetch } from "../dashboard/dashboardApi";

const formatDate = (value) => {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return "--";
  return date.toLocaleDateString("en-PH", { year: "numeric", month: "short", day: "numeric" });
};

export default function OfficialsTab({ officials, isFetchingOfficials, fetchOfficials, showToast }) {
  const [busyId, setBusyId] = useState(null);

  const runAction = async (official, action) => {
    if (busyId !== null) return;
    if (
      action === "reject" &&
      !window.confirm("Reject and delete this registration? This cannot be undone.")
    ) {
      return;
    }

    setBusyId(official.id);
    try {
      const response = await apiFetch(`/api/officials/${encodeURIComponent(official.id)}/${action}`, {
        method: "POST",
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.message || `Request failed (${response.status}).`);
      }
      showToast?.(
        action === "approve"
          ? `${official.name || official.email} can now sign in to the dashboard.`
          : "Registration rejected and deleted.",
      );
    } catch (err) {
      console.error(`Failed to ${action} official`, err);
      window.alert(err.message || "Failed to connect to backend server.");
    } finally {
      setBusyId(null);
      fetchOfficials();
    }
  };

  const isBusy = busyId !== null;

  return (
    <div className="space-y-5 animate-in fade-in-30 duration-200 flex-grow flex flex-col">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h2 className="text-sm font-bold text-slate-900 uppercase tracking-wider font-mono">
            Barangay Officials
          </h2>
          <p className="text-[11px] text-slate-500 mt-1">
            Approve new dashboard accounts before they can sign in.
          </p>
        </div>

        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => fetchOfficials()}
            className="flex items-center gap-1.5 px-2.5 py-1.5 bg-white border border-slate-200 hover:border-slate-300 hover:bg-slate-50 text-slate-700 text-[10px] font-bold tracking-wider uppercase rounded transition-colors shadow-xs cursor-pointer font-mono"
          >
            <RefreshCw size={10} className={isFetchingOfficials ? "animate-spin" : ""} />
            Refresh Data
          </button>
        </div>
      </div>

      <div className="border border-slate-200/70 rounded-xl overflow-hidden flex-grow bg-white min-h-[300px]">
        <div className="overflow-x-auto">
          <table className="w-full text-[10.5px] text-left border-collapse">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-250 font-mono text-[9px] uppercase tracking-wider text-slate-500">
                <th className="p-3 pl-4">Official</th>
                <th className="p-3">Registered</th>
                <th className="p-3">Status</th>
                <th className="p-3 text-right pr-4">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 font-mono">
              {isFetchingOfficials && officials.length === 0 ? (
                <tr>
                  <td colSpan="4" className="p-8 text-center text-slate-400 italic">
                    Loading official accounts...
                  </td>
                </tr>
              ) : officials.length === 0 ? (
                <tr>
                  <td colSpan="4" className="p-8 text-center text-slate-400 italic">
                    No official accounts yet.
                  </td>
                </tr>
              ) : (
                officials.map((official) => (
                  <tr key={official.id} className="hover:bg-slate-50/60 transition-colors">
                    <td className="p-3 pl-4">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="font-semibold text-slate-800 text-[11px] font-sans">
                          {official.name || "--"}
                        </span>
                        {official.isSelf && (
                          <span className="px-1.5 py-0.5 rounded text-[8.5px] font-bold uppercase border bg-slate-100 text-slate-600 border-slate-200">
                            You
                          </span>
                        )}
                        {!official.emailVerified && (
                          <span className="px-1.5 py-0.5 rounded text-[8.5px] font-bold uppercase border bg-amber-50 text-amber-700 border-amber-100">
                            Email not verified
                          </span>
                        )}
                      </div>
                      <div className="text-slate-500 font-mono text-[9.5px] mt-0.5 select-all">{official.email}</div>
                    </td>
                    <td className="p-3 font-semibold text-slate-600">{formatDate(official.createdAt)}</td>
                    <td className="p-3">
                      {official.approved ? (
                        <span className="px-1.5 py-0.5 rounded text-[8.5px] font-bold uppercase flex items-center gap-1 w-fit border bg-emerald-50 text-emerald-700 border-emerald-100">
                          <span className="w-1 h-1 rounded-full bg-emerald-500" />
                          Approved
                        </span>
                      ) : (
                        <span className="px-1.5 py-0.5 rounded text-[8.5px] font-bold uppercase flex items-center gap-1 w-fit border bg-amber-50 text-amber-700 border-amber-100">
                          <span className="w-1 h-1 rounded-full bg-amber-500" />
                          Pending
                        </span>
                      )}
                    </td>
                    <td className="p-3 text-right pr-4">
                      {!official.approved && (
                        <div className="flex gap-1.5 justify-end">
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => runAction(official, "approve")}
                            className="text-white bg-emerald-600 hover:bg-emerald-700 border border-emerald-600 rounded transition-all cursor-pointer flex items-center justify-center gap-1 text-[9px] font-bold font-sans uppercase px-1.5 py-1 disabled:opacity-50 disabled:cursor-not-allowed"
                          >
                            <CheckCircle size={10} />
                            {busyId === official.id ? "Working..." : "Approve"}
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => runAction(official, "reject")}
                            className="text-red-700 bg-white hover:bg-red-50 border border-red-300 rounded transition-all cursor-pointer flex items-center justify-center gap-1 text-[9px] font-bold font-sans uppercase px-1.5 py-1 disabled:opacity-50 disabled:cursor-not-allowed"
                          >
                            <XCircle size={10} />
                            Reject
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
