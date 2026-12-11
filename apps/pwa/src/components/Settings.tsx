import { useState, type SyntheticEvent } from 'react';
import { listDevices, logoutDevice, revokeDevice, type Device } from '../api';

interface SettingsProps {
  currentDeviceId: string;
  onCurrentDeviceRevoked: () => void;
  onLogout: () => void;
}

export function Settings({ currentDeviceId, onCurrentDeviceRevoked, onLogout }: SettingsProps) {
  const [devices, setDevices] = useState<Device[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = async () => {
    setError(null);
    try {
      setDevices(await listDevices());
      setLoaded(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not load devices');
    }
  };

  const onToggle = (event: SyntheticEvent<HTMLDetailsElement>) => {
    if (event.currentTarget.open && !loaded) void refresh();
  };

  const revoke = async (device: Device) => {
    if (!window.confirm(`Revoke ${device.label}? This device will lose access immediately.`)) return;
    setBusy(true);
    setError(null);
    try {
      await revokeDevice(device.id);
      if (device.id === currentDeviceId) onCurrentDeviceRevoked();
      else await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not revoke device');
    } finally {
      setBusy(false);
    }
  };

  const logout = async () => {
    setBusy(true);
    setError(null);
    try {
      await logoutDevice();
      onLogout();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not log out');
      setBusy(false);
    }
  };

  return (
    <details className="settings" onToggle={onToggle}>
      <summary>Devices & settings</summary>
      <div className="settings-content">
        <div className="section-heading">
          <h2>Paired devices</h2>
          <button type="button" className="text-button" onClick={() => void refresh()}>Refresh</button>
        </div>
        {error && <p className="error" role="alert">{error}</p>}
        {!loaded && !error && <p className="muted">Open this section to load devices.</p>}
        <ul className="device-list">
          {devices.map((device) => (
            <li key={device.id}>
              <div>
                <strong>{device.label}</strong>
                {device.id === currentDeviceId && <span className="current-badge">This device</span>}
                <small>Last seen <time dateTime={device.lastSeenAt}>{new Date(device.lastSeenAt).toLocaleString()}</time></small>
              </div>
              <button type="button" className="danger-button" disabled={busy} onClick={() => void revoke(device)}>
                Revoke
              </button>
            </li>
          ))}
        </ul>
        <button type="button" className="secondary-button" disabled={busy} onClick={() => void logout()}>
          Log out this device
        </button>
      </div>
    </details>
  );
}
