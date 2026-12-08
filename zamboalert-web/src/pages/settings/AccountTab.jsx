import { Lock, Save, Sliders, User } from "lucide-react";
import PasswordStrengthMeter from "../login/PasswordStrengthMeter";

// users.created_at is SQLite CURRENT_TIMESTAMP text ("YYYY-MM-DD HH:MM:SS", UTC).
function formatJoined(createdAt) {
  if (!createdAt) return "—";
  const text = String(createdAt);
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text.replace(" ", "T")}Z`;
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? "—"
    : date.toLocaleDateString("en-PH", { month: "short", day: "numeric", year: "numeric" });
}

export default function AccountTab({
  profile,
  setProfile,
  rules,
  handleToggleRule,
  passwords,
  setPasswords,
  handleProfileSave,
  profileLoaded,
  profileSaving,
  handleSecuritySave,
  passwordStrength,
  passwordSaving,
}) {
  return (
    <div className="space-y-6 animate-in fade-in-30 duration-200 flex-grow">
      <div>
        <h2 className="text-sm font-bold text-slate-900 uppercase tracking-wider font-mono">
          Account & System Administration
        </h2>
        <p className="text-[11px] text-slate-500 mt-1">
          Manage administrator profiles, system behavior settings, password security, and alerts dispatch rules.
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="border border-slate-100 rounded-xl p-4 bg-slate-50/50 space-y-4">
          <div className="flex items-center justify-between pb-2 border-b border-slate-100">
            <span className="text-[10px] font-bold text-slate-700 tracking-wider uppercase font-mono">
              Administrator Profile
            </span>
            <User size={13} className="text-slate-400" />
          </div>
          <form onSubmit={handleProfileSave} className="space-y-3.5">
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label htmlFor="profile-firstName" className="text-[10px] font-bold text-slate-500 uppercase">First Name</label>
                <input
                  id="profile-firstName"
                  type="text"
                  value={profile.firstName}
                  onChange={(e) => setProfile({ ...profile, firstName: e.target.value })}
                  maxLength={60}
                  disabled={!profileLoaded}
                  className="w-full bg-white border border-slate-200/80 rounded px-2.5 py-1.5 text-xs text-slate-900 focus:outline-none focus:ring-1 focus:ring-red-500/30 focus:border-red-500 disabled:bg-slate-100"
                  placeholder="First name"
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="profile-lastName" className="text-[10px] font-bold text-slate-500 uppercase">Last Name</label>
                <input
                  id="profile-lastName"
                  type="text"
                  value={profile.lastName}
                  onChange={(e) => setProfile({ ...profile, lastName: e.target.value })}
                  maxLength={60}
                  disabled={!profileLoaded}
                  className="w-full bg-white border border-slate-200/80 rounded px-2.5 py-1.5 text-xs text-slate-900 focus:outline-none focus:ring-1 focus:ring-red-500/30 focus:border-red-500 disabled:bg-slate-100"
                  placeholder="Last name"
                />
              </div>
            </div>
            <div className="space-y-1">
              <label htmlFor="profile-email" className="text-[10px] font-bold text-slate-500 uppercase">Government Email</label>
              <input
                id="profile-email"
                type="email"
                value={profile.email}
                readOnly
                className="w-full bg-slate-100 border border-slate-200/80 rounded px-2.5 py-1.5 text-xs text-slate-500 cursor-not-allowed focus:outline-none"
              />
              <p className="text-[9px] text-slate-400">Your sign-in email and where 2FA codes are sent. It can't be changed here.</p>
            </div>
            <div className="space-y-1">
              <label htmlFor="profile-jobTitle" className="text-[10px] font-bold text-slate-500 uppercase">Role / Title</label>
              <input
                id="profile-jobTitle"
                type="text"
                value={profile.jobTitle}
                onChange={(e) => setProfile({ ...profile, jobTitle: e.target.value })}
                maxLength={80}
                disabled={!profileLoaded}
                className="w-full bg-white border border-slate-200/80 rounded px-2.5 py-1.5 text-xs text-slate-900 focus:outline-none focus:ring-1 focus:ring-red-500/30 focus:border-red-500 disabled:bg-slate-100"
                placeholder="e.g. Barangay Captain"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="profile-station" className="text-[10px] font-bold text-slate-500 uppercase">Assigned Base / Station</label>
              <input
                id="profile-station"
                type="text"
                value={profile.station}
                onChange={(e) => setProfile({ ...profile, station: e.target.value })}
                maxLength={80}
                disabled={!profileLoaded}
                className="w-full bg-white border border-slate-200/80 rounded px-2.5 py-1.5 text-xs text-slate-900 focus:outline-none focus:ring-1 focus:ring-red-500/30 focus:border-red-500 disabled:bg-slate-100"
                placeholder="e.g. Tumaga Barangay Hall"
              />
            </div>
            <div className="flex items-center justify-between text-[10px] text-slate-400 font-mono pt-1">
              <span>Joined: {formatJoined(profile.createdAt)}</span>
            </div>
            <button
              type="submit"
              disabled={!profileLoaded || profileSaving}
              className="w-full py-2 bg-slate-900 hover:bg-slate-800 disabled:bg-slate-400 disabled:cursor-not-allowed text-white rounded text-xs font-semibold tracking-wide transition-colors cursor-pointer flex items-center justify-center gap-1.5"
            >
              <Save size={12} />
              {profileSaving ? "Saving…" : "Save Profile Changes"}
            </button>
          </form>
        </div>

        <div className="space-y-6">
          <div className="border border-slate-100 rounded-xl p-4 bg-slate-50/50 space-y-4">
            <div className="flex items-center justify-between pb-2 border-b border-slate-100">
              <span className="text-[10px] font-bold text-slate-700 tracking-wider uppercase font-mono">
                Rescuer Onboarding Rules
              </span>
              <Sliders size={13} className="text-slate-400" />
            </div>

            <div className="space-y-4">
              <div className="flex items-start gap-3">
                <input
                  type="checkbox"
                  id="require-approval-settings"
                  checked={rules.requireRescuerApproval}
                  onChange={() => handleToggleRule("requireRescuerApproval")}
                  className="mt-0.5 rounded border-slate-300 text-red-600 focus:ring-red-500 cursor-pointer"
                />
                <label htmlFor="require-approval-settings" className="flex-1 text-[10px] text-slate-600 leading-tight cursor-pointer font-sans">
                  <span className="font-bold text-slate-900 block uppercase mb-0.5">Require Admin Approval</span>
                  When enabled, rescuers signing up via the mobile application require manual admin review and approval before they can be dispatched.
                </label>
              </div>

              <div className="flex items-start gap-3">
                <input
                  type="checkbox"
                  id="auto-dispatch-settings"
                  checked={rules.autoDispatchOnSOS}
                  onChange={() => handleToggleRule("autoDispatchOnSOS")}
                  className="mt-0.5 rounded border-slate-300 text-red-600 focus:ring-red-500 cursor-pointer"
                />
                <label htmlFor="auto-dispatch-settings" className="flex-1 text-[10px] text-slate-600 leading-tight cursor-pointer font-sans">
                  <span className="font-bold text-slate-900 block uppercase mb-0.5">Auto-Route & Dispatch SOS</span>
                  When enabled, the nearest available verified rescuer unit will automatically receive dispatch orders immediately upon SOS detection.
                </label>
              </div>
            </div>
          </div>

          <div className="border border-slate-100 rounded-xl p-4 bg-slate-50/50 space-y-4">
            <div className="flex items-center justify-between pb-2 border-b border-slate-100">
              <span className="text-[10px] font-bold text-slate-700 tracking-wider uppercase font-mono">
                Security Settings
              </span>
              <Lock size={13} className="text-slate-400" />
            </div>
            <form onSubmit={handleSecuritySave} className="space-y-3">
              <div className="space-y-1">
                <label htmlFor="password-current" className="text-[10px] font-bold text-slate-500 uppercase">Current Password</label>
                <input
                  id="password-current"
                  type="password"
                  autoComplete="current-password"
                  value={passwords.current}
                  onChange={(e) => setPasswords({ ...passwords, current: e.target.value })}
                  className="w-full bg-white border border-slate-200/80 rounded px-2.5 py-1.2 text-xs focus:outline-none focus:ring-1 focus:ring-red-500/30 focus:border-red-500"
                  placeholder="••••••••"
                  required
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label htmlFor="password-new" className="text-[10px] font-bold text-slate-500 uppercase">New Password</label>
                  <input
                    id="password-new"
                    type="password"
                    autoComplete="new-password"
                    value={passwords.new}
                    onChange={(e) => setPasswords({ ...passwords, new: e.target.value })}
                    className="w-full bg-white border border-slate-200/80 rounded px-2.5 py-1.2 text-xs focus:outline-none focus:ring-1 focus:ring-red-500/30 focus:border-red-500"
                    placeholder="Min. 8 characters"
                    required
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor="password-confirm" className="text-[10px] font-bold text-slate-500 uppercase">Confirm Password</label>
                  <input
                    id="password-confirm"
                    type="password"
                    autoComplete="new-password"
                    value={passwords.confirm}
                    onChange={(e) => setPasswords({ ...passwords, confirm: e.target.value })}
                    className="w-full bg-white border border-slate-200/80 rounded px-2.5 py-1.2 text-xs focus:outline-none focus:ring-1 focus:ring-red-500/30 focus:border-red-500"
                    placeholder="Re-enter password"
                    required
                  />
                </div>
              </div>
              <PasswordStrengthMeter strength={passwordStrength} password={passwords.new} />
              {passwords.confirm && passwords.confirm !== passwords.new && (
                <p className="text-[10px] text-red-700">Passwords do not match.</p>
              )}

              <button
                type="submit"
                disabled={passwordSaving}
                className="w-full py-2 bg-red-700 hover:bg-red-800 disabled:bg-red-300 disabled:cursor-not-allowed text-white rounded text-xs font-semibold tracking-wide transition-colors cursor-pointer flex items-center justify-center gap-1.5"
              >
                <Lock size={12} />
                {passwordSaving ? "Changing…" : "Change Admin Password"}
              </button>
              <p className="text-[9px] text-slate-400">
                Also changes your password in the mobile app. Remembered browsers will ask for a 2FA code again.
              </p>
            </form>
          </div>
        </div>
      </div>
    </div>
  );
}
