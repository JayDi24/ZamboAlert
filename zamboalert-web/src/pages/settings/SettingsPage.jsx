import React, { useState, useEffect, useRef } from "react";
import { useNavigate } from "react-router-dom";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { Check, ArrowLeft, Compass, Settings } from "lucide-react";
import SettingsSidebar from "./SettingsSidebar";
import AccountTab from "./AccountTab";
import ActivityTab from "./ActivityTab";
import RescuersTab from "./RescuersTab";
import OfficialsTab from "./OfficialsTab";
import LocationTab from "./LocationTab";
import GatewaySetupTab from "./GatewaySetupTab";
import { apiFetch, updateSessionUserName } from "../dashboard/dashboardApi";
import { MIN_PASSWORD_SCORE, getPasswordStrength } from "../login/passwordStrength";
import ConfirmDeleteRescuerModal from "../../components/ConfirmDeleteRescuerModal";

export default function SettingsPage() {
  const navigate = useNavigate();
  const [activeTab, setActiveTab] = useState("account");
  const [toastMsg, setToastMsg] = useState(null);

  const showToast = (msg) => {
    setToastMsg(msg);
    setTimeout(() => setToastMsg(null), 4000);
  };

  const [profile, setProfile] = useState({
    firstName: "",
    lastName: "",
    email: "",
    jobTitle: "",
    station: "",
    createdAt: "",
  });
  const [profileLoaded, setProfileLoaded] = useState(false);
  const [profileSaving, setProfileSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await apiFetch("/api/officials/me");
        if (!response.ok) throw new Error("load failed");
        const data = await response.json();
        if (!cancelled) {
          setProfile(data);
          setProfileLoaded(true);
        }
      } catch (err) {
        console.error("Failed to load profile", err);
        if (!cancelled) showToast("Could not load your profile from the backend.");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const [rules, setRules] = useState({
    requireRescuerApproval: true,
    autoDispatchOnSOS: false,
    broadcastRadius: 1500,
    allowGuestSOS: true,
  });

  const [passwords, setPasswords] = useState({
    current: "",
    new: "",
    confirm: "",
  });

  const handleProfileSave = async (e) => {
    e.preventDefault();
    if (!profile.firstName.trim() || !profile.lastName.trim()) {
      showToast("First name and last name are required.");
      return;
    }
    setProfileSaving(true);
    try {
      const response = await apiFetch("/api/officials/me", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          firstName: profile.firstName,
          lastName: profile.lastName,
          jobTitle: profile.jobTitle,
          station: profile.station,
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        showToast(data.message || "Failed to save profile.");
        return;
      }
      setProfile(data);
      updateSessionUserName(`${data.firstName} ${data.lastName}`.trim());
      showToast("Profile saved.");
    } catch (err) {
      console.error("Failed to save profile", err);
      showToast("Error saving profile.");
    } finally {
      setProfileSaving(false);
    }
  };

  const [passwordSaving, setPasswordSaving] = useState(false);
  const passwordStrength = getPasswordStrength(passwords.new);

  const handleSecuritySave = async (e) => {
    e.preventDefault();
    if (passwords.new !== passwords.confirm) {
      showToast("New password and confirm password do not match.");
      return;
    }
    if (passwords.new.length < 8 || passwordStrength.score < MIN_PASSWORD_SCORE) {
      showToast("New password is too weak: use at least 8 characters and medium strength.");
      return;
    }
    if (passwords.new === passwords.current) {
      showToast("New password must be different from the current one.");
      return;
    }
    setPasswordSaving(true);
    try {
      const response = await apiFetch("/api/officials/me/password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ currentPassword: passwords.current, newPassword: passwords.new }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        showToast(data.message || "Failed to change password.");
        return;
      }
      setPasswords({ current: "", new: "", confirm: "" });
      showToast(data.message || "Password changed.");
    } catch (err) {
      console.error("Failed to change password", err);
      showToast("Error changing password.");
    } finally {
      setPasswordSaving(false);
    }
  };

  const handleToggleRule = async (key) => {
    const newValue = !rules[key];
    setRules((prev) => ({ ...prev, [key]: newValue }));

    let dbKey = key;
    if (key === "requireRescuerApproval") dbKey = "require_rescuer_approval";
    else if (key === "autoDispatchOnSOS") dbKey = "auto_dispatch_on_sos";
    else if (key === "broadcastRadius") dbKey = "broadcast_radius";
    else if (key === "allowGuestSOS") dbKey = "allow_guest_sos";

    try {
      const response = await apiFetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: dbKey, value: newValue }),
      });
      if (response.ok) {
        showToast(`Rule updated: ${key} is now ${newValue ? "Enabled" : "Disabled"}.`);
      } else {
        showToast("Failed to save setting in backend.");
      }
    } catch (err) {
      console.error("Failed to save rule setting", err);
      showToast("Error updating setting in backend database.");
    }
  };

  const [lat, setLat] = useState("6.9214");
  const [lng, setLng] = useState("122.0790");
  const [radius, setRadius] = useState("1200");
  const [mapType, setMapType] = useState("street");

  const mapContainerRef = useRef(null);
  const mapRef = useRef(null);
  const markerRef = useRef(null);
  const circleRef = useRef(null);
  const tileLayerRef = useRef(null);

  const [gatewayLat, setGatewayLat] = useState("");
  const [gatewayLng, setGatewayLng] = useState("");
  const [gatewaySaved, setGatewaySaved] = useState(false);
  const [gatewaySaving, setGatewaySaving] = useState(false);

  const [gwWifiSsid, setGwWifiSsid] = useState("");
  const [gwWifiPassword, setGwWifiPassword] = useState("");
  const [gwHasPassword, setGwHasPassword] = useState(false);
  const [gwServerUrl, setGwServerUrl] = useState("");
  const [gwConfigVersion, setGwConfigVersion] = useState(0);
  const [gwSerialConnected, setGwSerialConnected] = useState(false);
  const [gwSerialPort, setGwSerialPort] = useState(null);
  // Last check-in from the gateway itself (online, Wi-Fi, applied version), or null.
  const [gwStatus, setGwStatus] = useState(null);
  const [gwConfigSaving, setGwConfigSaving] = useState(false);
  const [gwConfigLoading, setGwConfigLoading] = useState(false);
  const gatewayMarkerRef = useRef(null);
  // Latest gateway inputs, read when the map is created (the init effect runs after a delay).
  const gatewayPosRef = useRef({ lat: "", lng: "" });
  gatewayPosRef.current = { lat: gatewayLat, lng: gatewayLng };

  const parseGatewayPosition = (latValue, lngValue) => {
    if (latValue === "" || lngValue === "" || latValue === null || lngValue === null) return null;
    const parsedLat = Number(latValue);
    const parsedLng = Number(lngValue);
    if (!Number.isFinite(parsedLat) || !Number.isFinite(parsedLng)) return null;
    if (parsedLat < -90 || parsedLat > 90 || parsedLng < -180 || parsedLng > 180) return null;
    return { lat: parsedLat, lng: parsedLng };
  };

  useEffect(() => {
    if (activeTab !== "location" || !mapContainerRef.current) return;

    const timer = setTimeout(() => {
      if (mapRef.current) return;

      const initialLat = parseFloat(lat) || 6.9214;
      const initialLng = parseFloat(lng) || 122.0790;
      const initialRadius = parseFloat(radius) || 1200;

      const map = L.map(mapContainerRef.current, {
        zoomControl: true,
        attributionControl: false,
      }).setView([initialLat, initialLng], 14);

      const mapboxToken = import.meta.env.VITE_MAPBOX_TOKEN;
      const mapboxStyle = mapType === "satellite" ? "satellite-streets-v12" : "streets-v12";

      const url = mapboxToken
        ? `https://api.mapbox.com/styles/v1/mapbox/${mapboxStyle}/tiles/512/{z}/{x}/{y}@2x?access_token=${mapboxToken}`
        : mapType === "satellite"
          ? "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
          : "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png";

      const attribution = mapboxToken
        ? '&copy; <a href="https://www.mapbox.com/about/maps/">Mapbox</a> &copy; <a href="http://www.openstreetmap.org/copyright">OpenStreetMap</a>'
        : mapType === "satellite"
          ? "&copy; Esri &mdash; Satellite Imagery"
          : "&copy; OpenStreetMap contributors";

      const tileLayer = L.tileLayer(url, {
        attribution,
        maxZoom: 19,
        tileSize: mapboxToken ? 512 : 256,
        zoomOffset: mapboxToken ? -1 : 0,
      }).addTo(map);
      tileLayerRef.current = tileLayer;
      mapRef.current = map;

      const marker = L.marker([initialLat, initialLng], { draggable: true }).addTo(map);
      markerRef.current = marker;

      const circle = L.circle([initialLat, initialLng], {
        color: "#dc2626",
        fillColor: "#fca5a5",
        fillOpacity: 0.15,
        weight: 2,
        dashArray: "5, 5",
        radius: initialRadius,
      }).addTo(map);
      circleRef.current = circle;

      map.on("click", (e) => {
        const { lat: clickLat, lng: clickLng } = e.latlng;
        setLat(clickLat.toFixed(6));
        setLng(clickLng.toFixed(6));
      });

      marker.on("dragend", () => {
        const position = marker.getLatLng();
        setLat(position.lat.toFixed(6));
        setLng(position.lng.toFixed(6));
      });

      const gatewayStart =
        parseGatewayPosition(gatewayPosRef.current.lat, gatewayPosRef.current.lng) ||
        { lat: initialLat, lng: initialLng };
      const gatewayIcon = L.divIcon({
        className: "",
        html: '<div style="width:16px;height:16px;border-radius:50%;background:#16a34a;border:2px solid #ffffff;box-shadow:0 1px 4px rgba(0,0,0,0.45);box-sizing:border-box;"></div>',
        iconSize: [16, 16],
        iconAnchor: [8, 8],
      });
      const gatewayMarker = L.marker([gatewayStart.lat, gatewayStart.lng], {
        draggable: true,
        icon: gatewayIcon,
      }).addTo(map);
      gatewayMarker.bindTooltip("Gateway", { direction: "top", offset: [0, -8] });
      gatewayMarkerRef.current = gatewayMarker;

      gatewayMarker.on("dragend", () => {
        const position = gatewayMarker.getLatLng();
        setGatewayLat(position.lat.toFixed(6));
        setGatewayLng(position.lng.toFixed(6));
      });
    }, 100);

    return () => {
      clearTimeout(timer);
      if (mapRef.current) {
        mapRef.current.remove();
        mapRef.current = null;
        markerRef.current = null;
        gatewayMarkerRef.current = null;
        circleRef.current = null;
        tileLayerRef.current = null;
      }
    };
  }, [activeTab]);

  useEffect(() => {
    if (!mapRef.current) return;

    const parsedLat = parseFloat(lat);
    const parsedLng = parseFloat(lng);
    const parsedRad = parseFloat(radius);

    if (isNaN(parsedLat) || isNaN(parsedLng)) return;

    const newLatLng = [parsedLat, parsedLng];

    if (markerRef.current) {
      markerRef.current.setLatLng(newLatLng);
    }

    if (circleRef.current && !isNaN(parsedRad)) {
      circleRef.current.setLatLng(newLatLng);
      circleRef.current.setRadius(parsedRad);
    }

    mapRef.current.panTo(newLatLng);
  }, [lat, lng, radius]);

  // Gateway inputs move the green pin; no panTo so it does not fight the command-center pan.
  useEffect(() => {
    if (!gatewayMarkerRef.current) return;
    const position = parseGatewayPosition(gatewayLat, gatewayLng);
    if (!position) return;
    gatewayMarkerRef.current.setLatLng([position.lat, position.lng]);
  }, [gatewayLat, gatewayLng]);

  useEffect(() => {
    if (!mapRef.current) return;

    if (tileLayerRef.current) {
      mapRef.current.removeLayer(tileLayerRef.current);
    }

    const mapboxToken = import.meta.env.VITE_MAPBOX_TOKEN;
    const mapboxStyle = mapType === "satellite" ? "satellite-streets-v12" : "streets-v12";

    const url = mapboxToken
      ? `https://api.mapbox.com/styles/v1/mapbox/${mapboxStyle}/tiles/512/{z}/{x}/{y}@2x?access_token=${mapboxToken}`
      : mapType === "satellite"
        ? "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
        : "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png";

    const attribution = mapboxToken
      ? '&copy; <a href="https://www.mapbox.com/about/maps/">Mapbox</a> &copy; <a href="http://www.openstreetmap.org/copyright">OpenStreetMap</a>'
      : mapType === "satellite"
        ? "&copy; Esri &mdash; Satellite Imagery"
        : "&copy; OpenStreetMap contributors";

    const tileLayer = L.tileLayer(url, {
      attribution,
      maxZoom: 19,
      tileSize: mapboxToken ? 512 : 256,
      zoomOffset: mapboxToken ? -1 : 0,
    }).addTo(mapRef.current);
    tileLayerRef.current = tileLayer;
  }, [mapType]);

  useEffect(() => {
    const fetchBackendSettings = async () => {
      try {
        const response = await apiFetch("/api/settings");
        if (response.ok) {
          const data = await response.json();
          setRules((prev) => ({
            ...prev,
            requireRescuerApproval:
              data.requireRescuerApproval !== undefined
                ? data.requireRescuerApproval
                : prev.requireRescuerApproval,
            autoDispatchOnSOS:
              data.auto_dispatch_on_sos !== undefined
                ? data.auto_dispatch_on_sos === "1" || data.auto_dispatch_on_sos === true
                : prev.autoDispatchOnSOS,
            broadcastRadius:
              data.broadcast_radius !== undefined ? parseInt(data.broadcast_radius) : prev.broadcastRadius,
            allowGuestSOS:
              data.allow_guest_sos !== undefined
                ? data.allow_guest_sos === "1" || data.allow_guest_sos === true
                : prev.allowGuestSOS,
          }));
          if (
            data.gateway_lat !== undefined && data.gateway_lat !== null && data.gateway_lat !== "" &&
            data.gateway_lng !== undefined && data.gateway_lng !== null && data.gateway_lng !== ""
          ) {
            setGatewayLat(String(data.gateway_lat));
            setGatewayLng(String(data.gateway_lng));
            setGatewaySaved(true);
          }
        }
      } catch (err) {
        console.error("Failed to fetch settings from backend", err);
      }
    };

    fetchBackendSettings();
    fetchGatewayConfig();
    fetchRescuers();
    fetchOfficials();
  }, []);

  // statusOnly: refresh the gateway's online status without touching the
  // form, so a background refresh never wipes what the official is typing.
  const loadGatewayConfig = async (statusOnly) => {
    if (!statusOnly) setGwConfigLoading(true);
    try {
      const response = await apiFetch("/api/settings/gateway-config");
      if (response.ok) {
        const data = await response.json();
        if (!statusOnly) {
          setGwWifiSsid(data.wifiSsid || "");
          setGwHasPassword(Boolean(data.hasPassword));
          setGwServerUrl(data.serverUrl || "");
        }
        setGwConfigVersion(Number(data.configVersion || 0));
        setGwSerialConnected(Boolean(data.serialConnected));
        setGwSerialPort(data.serialPort || null);
        setGwStatus(data.gateway || null);
      }
    } catch (err) {
      console.error("Failed to fetch gateway config", err);
    } finally {
      if (!statusOnly) setGwConfigLoading(false);
    }
  };
  const fetchGatewayConfig = () => loadGatewayConfig(false);
  const fetchGatewayStatus = () => loadGatewayConfig(true);

  const handleSaveGatewayConfig = async (e) => {
    e.preventDefault();
    setGwConfigSaving(true);
    try {
      const payload = {
        wifiSsid: gwWifiSsid.trim(),
        serverUrl: gwServerUrl.trim(),
      };
      if (gwWifiPassword) {
        payload.wifiPassword = gwWifiPassword;
      }
      const response = await apiFetch("/api/settings/gateway-config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        showToast(data.message || "Failed to update gateway configuration.");
        return;
      }
      setGwWifiSsid(data.wifiSsid || "");
      setGwHasPassword(Boolean(data.hasPassword));
      setGwServerUrl(data.serverUrl || "");
      setGwConfigVersion(Number(data.configVersion || 0));
      setGwWifiPassword("");
      fetchGatewayStatus();
      showToast(
        data.serialPushed
          ? "Gateway Wi-Fi saved and pushed immediately via USB Serial."
          : "Gateway Wi-Fi saved. Online gateway will switch within about 15 seconds."
      );
    } catch (err) {
      console.error("Failed to save gateway config", err);
      showToast("Error saving gateway configuration.");
    } finally {
      setGwConfigSaving(false);
    }
  };

  useEffect(() => {
    if (activeTab === "rescuers") {
      fetchRescuers();
    }
    if (activeTab === "officials") {
      fetchOfficials();
    }
    if (activeTab === "gateway") {
      fetchGatewayConfig();
    }
  }, [activeTab]);

  // While the Gateway tab is open, keep its online/offline status current.
  useEffect(() => {
    if (activeTab !== "gateway") return undefined;
    const id = setInterval(fetchGatewayStatus, 10000);
    return () => clearInterval(id);
  }, [activeTab]);

  const handleLocationSave = (e) => {
    e.preventDefault();
    showToast(`Barangay Geofence configuration updated! Radius: ${radius}m.`);
  };

  const handleRecenterMap = () => {
    setLat("6.9214");
    setLng("122.0790");
    setRadius("1200");
    if (mapRef.current) {
      mapRef.current.setView([6.9214, 122.0790], 14);
    }
    showToast("Reset map to default Tumaga Barangay Hall coordinates.");
  };

  const putGatewayLocation = async (body) => {
    const response = await apiFetch("/api/settings/gateway-location", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      throw new Error(errData.message || "Failed to save gateway position.");
    }
    return response.json().catch(() => ({}));
  };

  const handleGatewaySave = async (e) => {
    e.preventDefault();
    const position = parseGatewayPosition(gatewayLat, gatewayLng);
    if (!position) {
      showToast("Enter a valid gateway position: latitude -90 to 90, longitude -180 to 180.");
      return;
    }
    setGatewaySaving(true);
    try {
      await putGatewayLocation({ lat: position.lat, lng: position.lng });
      setGatewaySaved(true);
      showToast("Gateway position saved.");
    } catch (err) {
      console.error("Failed to save gateway position", err);
      showToast(err.message || "Failed to save gateway position.");
    } finally {
      setGatewaySaving(false);
    }
  };

  const handleGatewayReset = async () => {
    setGatewaySaving(true);
    try {
      await putGatewayLocation({ lat: null, lng: null });
      setGatewaySaved(false);
      setGatewayLat("");
      setGatewayLng("");
      showToast("Gateway position reset to firmware value.");
    } catch (err) {
      console.error("Failed to reset gateway position", err);
      showToast(err.message || "Failed to save gateway position.");
    } finally {
      setGatewaySaving(false);
    }
  };

  const [activitySearch, setActivitySearch] = useState("");

  const activityLogs = [];

  const filteredActivities = activityLogs.filter((log) => {
    const matchesSearch =
      log.action.toLowerCase().includes(activitySearch.toLowerCase()) ||
      log.detail.toLowerCase().includes(activitySearch.toLowerCase()) ||
      log.id.toLowerCase().includes(activitySearch.toLowerCase()) ||
      log.operator.toLowerCase().includes(activitySearch.toLowerCase());
    return matchesSearch;
  });

  const [rescuerSubTab, setRescuerSubTab] = useState("accounts");
  const [dbRescuers, setDbRescuers] = useState([]);
  const [isFetchingRescuers, setIsFetchingRescuers] = useState(false);
  const [selectedRescuerForReview, setSelectedRescuerForReview] = useState(null);
  const [showReviewModal, setShowReviewModal] = useState(false);
  const [accountsSearch, setAccountsSearch] = useState("");
  const [accountsFilter, setAccountsFilter] = useState("all");

  const fetchRescuers = async () => {
    setIsFetchingRescuers(true);
    try {
      const response = await apiFetch("/api/rescuers");
      if (response.ok) {
        const data = await response.json();
        setDbRescuers(data);
      }
    } catch (err) {
      console.error("Failed to fetch rescuers", err);
    } finally {
      setIsFetchingRescuers(false);
    }
  };

  const handleVerifyRescuer = async (id) => {
    try {
      const response = await apiFetch(`/api/rescuers/verify/${id}`, {
        method: "POST",
      });
      if (response.ok) {
        showToast("Rescuer verified and approved successfully.");
        fetchRescuers();
        setShowReviewModal(false);
        setSelectedRescuerForReview(null);
      } else {
        const errData = await response.json();
        alert(errData.message || "Failed to verify rescuer");
      }
    } catch (err) {
      console.error("Connection error", err);
      alert("Failed to connect to backend server");
    }
  };

  const [deleteTarget, setDeleteTarget] = useState(null);

  const handleRejectRescuer = (id) => {
    const row =
      (selectedRescuerForReview && selectedRescuerForReview.id === id ? selectedRescuerForReview : null) ||
      dbRescuers.find((r) => r.id === id);
    const name = row ? `${row.first_name || ""} ${row.last_name || ""}`.trim() : "";
    setDeleteTarget({ id, name, email: row?.email || "" });
  };

  const confirmDeleteRescuer = async () => {
    if (!deleteTarget) return;
    let response;
    try {
      response = await apiFetch(`/api/rescuers/${deleteTarget.id}`, {
        method: "DELETE",
      });
    } catch (err) {
      console.error("Connection error", err);
      throw new Error("Failed to connect to backend server.");
    }
    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      throw new Error(errData.message || "Failed to delete rescuer account.");
    }
    showToast("Rescuer account deleted. The same email can register again.");
    fetchRescuers();
    setShowReviewModal(false);
    setSelectedRescuerForReview(null);
    setDeleteTarget(null);
  };

  const [officials, setOfficials] = useState([]);
  const [isFetchingOfficials, setIsFetchingOfficials] = useState(false);

  const fetchOfficials = async () => {
    setIsFetchingOfficials(true);
    try {
      const response = await apiFetch("/api/officials");
      if (response.ok) {
        const data = await response.json();
        if (Array.isArray(data)) setOfficials(data);
      }
    } catch (err) {
      console.error("Failed to fetch officials", err);
    } finally {
      setIsFetchingOfficials(false);
    }
  };

  const pendingOfficialsCount = officials.filter((official) => !official.approved).length;

  const [rescuerSearch, setRescuerSearch] = useState("");
  const [rescuerFilter, setRescuerFilter] = useState("all");

  const rescuerLogs = [];

  const filteredRescuers = rescuerLogs.filter((log) => {
    const matchesSearch =
      log.unit.toLowerCase().includes(rescuerSearch.toLowerCase()) ||
      log.notes.toLowerCase().includes(rescuerSearch.toLowerCase()) ||
      log.type.toLowerCase().includes(rescuerSearch.toLowerCase());
    const matchesFilter = rescuerFilter === "all" || log.status === rescuerFilter;
    return matchesSearch && matchesFilter;
  });

  const handleLogout = () => {
    localStorage.removeItem("zamboalert_auth");
    navigate("/login");
  };

  return (
    <div className="min-h-screen bg-slate-50 text-slate-800 flex flex-col font-sans relative antialiased">
      {toastMsg && (
        <div className="fixed bottom-5 right-5 z-[9999] bg-slate-900 border border-slate-800 text-white px-4 py-3 rounded-lg shadow-xl shadow-slate-900/20 flex items-center gap-2.5 max-w-sm animate-in fade-in slide-in-from-bottom-5 duration-300">
          <div className="w-5 h-5 rounded-full bg-emerald-500/20 flex items-center justify-center text-emerald-400">
            <Check size={12} strokeWidth={3} />
          </div>
          <span className="text-[11px] font-medium tracking-wide">{toastMsg}</span>
        </div>
      )}

      {deleteTarget && (
        <ConfirmDeleteRescuerModal
          rescuer={deleteTarget}
          onCancel={() => setDeleteTarget(null)}
          onConfirm={confirmDeleteRescuer}
        />
      )}

      <header className="h-16 px-6 bg-white border-b border-slate-200 sticky top-0 z-[100] flex items-center justify-between select-none">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => navigate("/dashboard")}
            className="flex items-center justify-center w-9 h-9 rounded-xl hover:bg-slate-100 text-slate-600 transition-colors cursor-pointer border border-slate-200"
            title="Back to Tactical Dashboard"
          >
            <ArrowLeft size={16} />
          </button>
          <div className="h-5 w-px bg-slate-200" />
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-red-50 text-red-600 flex items-center justify-center border border-red-100">
              <Settings size={16} />
            </div>
            <div>
              <span className="text-sm font-extrabold text-slate-900 tracking-tight leading-none block">
                System & Account Settings
              </span>
              <span className="text-[10px] font-medium text-slate-500 block mt-0.5">
                Barangay Tumaga Command Node
              </span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => navigate("/dashboard")}
            className="px-3.5 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold rounded-xl transition-all cursor-pointer flex items-center gap-1.5"
          >
            <Compass size={14} />
            <span>Dashboard</span>
          </button>
        </div>
      </header>

      <main className="flex-grow max-w-7xl w-full mx-auto p-4 md:p-6 flex flex-col md:flex-row gap-6">
        <SettingsSidebar
          profile={profile}
          activeTab={activeTab}
          setActiveTab={setActiveTab}
          handleLogout={handleLogout}
          badges={{ officials: pendingOfficialsCount }}
        />

        <section className="flex-1 flex flex-col min-w-0">
          <div className="bg-white rounded-xl border border-slate-200/60 shadow-sm p-5 flex-grow flex flex-col min-h-[550px]">
            <div className="flex-grow flex flex-col">
              {activeTab === "account" && (
                <AccountTab
                  profile={profile}
                  setProfile={setProfile}
                  rules={rules}
                  handleToggleRule={handleToggleRule}
                  passwords={passwords}
                  setPasswords={setPasswords}
                  handleProfileSave={handleProfileSave}
                  profileLoaded={profileLoaded}
                  profileSaving={profileSaving}
                  handleSecuritySave={handleSecuritySave}
                  passwordStrength={passwordStrength}
                  passwordSaving={passwordSaving}
                />
              )}

              {activeTab === "activity" && (
                <ActivityTab
                  activitySearch={activitySearch}
                  setActivitySearch={setActivitySearch}
                  filteredActivities={filteredActivities}
                  activityLogs={activityLogs}
                />
              )}

              {activeTab === "rescuers" && (
                <RescuersTab
                  dbRescuers={dbRescuers}
                  isFetchingRescuers={isFetchingRescuers}
                  fetchRescuers={fetchRescuers}
                  showToast={showToast}
                  rescuerSubTab={rescuerSubTab}
                  setRescuerSubTab={setRescuerSubTab}
                  accountsSearch={accountsSearch}
                  setAccountsSearch={setAccountsSearch}
                  accountsFilter={accountsFilter}
                  setAccountsFilter={setAccountsFilter}
                  rescuerSearch={rescuerSearch}
                  setRescuerSearch={setRescuerSearch}
                  rescuerFilter={rescuerFilter}
                  setRescuerFilter={setRescuerFilter}
                  handleVerifyRescuer={handleVerifyRescuer}
                  handleRejectRescuer={handleRejectRescuer}
                  filteredRescuers={filteredRescuers}
                  selectedRescuerForReview={selectedRescuerForReview}
                  setSelectedRescuerForReview={setSelectedRescuerForReview}
                  showReviewModal={showReviewModal}
                  setShowReviewModal={setShowReviewModal}
                />
              )}

              {activeTab === "officials" && (
                <OfficialsTab
                  officials={officials}
                  isFetchingOfficials={isFetchingOfficials}
                  fetchOfficials={fetchOfficials}
                  showToast={showToast}
                />
              )}

              {activeTab === "location" && (
                <LocationTab
                  lat={lat}
                  setLat={setLat}
                  lng={lng}
                  setLng={setLng}
                  radius={radius}
                  setRadius={setRadius}
                  mapType={mapType}
                  setMapType={setMapType}
                  mapContainerRef={mapContainerRef}
                  handleLocationSave={handleLocationSave}
                  handleRecenterMap={handleRecenterMap}
                  gatewayLat={gatewayLat}
                  setGatewayLat={setGatewayLat}
                  gatewayLng={gatewayLng}
                  setGatewayLng={setGatewayLng}
                  gatewaySaved={gatewaySaved}
                  gatewaySaving={gatewaySaving}
                  handleGatewaySave={handleGatewaySave}
                  handleGatewayReset={handleGatewayReset}
                />
              )}

              {activeTab === "gateway" && (
                <GatewaySetupTab
                  wifiSsid={gwWifiSsid}
                  setWifiSsid={setGwWifiSsid}
                  wifiPassword={gwWifiPassword}
                  setWifiPassword={setGwWifiPassword}
                  hasPassword={gwHasPassword}
                  serverUrl={gwServerUrl}
                  setServerUrl={setGwServerUrl}
                  configVersion={gwConfigVersion}
                  serialConnected={gwSerialConnected}
                  serialPort={gwSerialPort}
                  gatewayStatus={gwStatus}
                  gatewayConfigSaving={gwConfigSaving}
                  gatewayConfigLoading={gwConfigLoading}
                  onRefreshGatewayConfig={fetchGatewayConfig}
                  onSaveGatewayConfig={handleSaveGatewayConfig}
                />
              )}
            </div>
          </div>
        </section>
      </main>

      <footer className="bg-white border-t border-slate-200/50 py-3 text-center text-[9px] text-slate-400 font-mono select-none">
        ZamboAlert Command Portal v2.0-Alpha • Barangay Tumaga Safety Operations • Developed for Emergency Services
      </footer>
    </div>
  );
}
