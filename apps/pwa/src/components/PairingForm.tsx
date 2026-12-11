import { useState, type FormEvent } from 'react';
import { ApiError, pairDevice, type PairingIdentity } from '../api';

interface PairingFormProps {
  onPaired: (identity: PairingIdentity) => void;
  initialError?: string | null;
}

export function PairingForm({ onPaired, initialError }: PairingFormProps) {
  const [setup, setSetup] = useState('');
  const [label, setLabel] = useState('My iPhone');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(initialError ?? null);

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      onPaired(await pairDevice(setup.trim(), label.trim()));
    } catch (cause) {
      setError(cause instanceof ApiError || cause instanceof Error
        ? cause.message
        : 'Pairing failed. Check the setup code and try again.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="pairing-page">
      <section className="pairing-card" aria-labelledby="pairing-title">
        <div className="brand-mark" aria-hidden="true">LC</div>
        <p className="eyebrow">Private remote access</p>
        <h1 id="pairing-title">Link this device</h1>
        <p className="muted">
          Paste the one-time setup code from <code>daemon pair</code>. Pairing uses a secure,
          same-origin cookie; no token is stored by this app.
        </p>
        <form onSubmit={(event) => void onSubmit(event)} className="stack">
          <div className="field">
            <label htmlFor="setup-code">One-time setup code</label>
            <textarea
              id="setup-code"
              value={setup}
              onChange={(event) => setSetup(event.target.value)}
              required
              minLength={20}
              maxLength={512}
              rows={4}
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              autoComplete="off"
              placeholder="Paste setup code"
            />
          </div>
          <div className="field">
            <label htmlFor="device-label">Device name</label>
            <input
              id="device-label"
              value={label}
              onChange={(event) => setLabel(event.target.value)}
              required
              minLength={1}
              maxLength={80}
              autoComplete="off"
              placeholder="My iPhone"
            />
          </div>
          {error && <p className="error" role="alert">{error}</p>}
          <button type="submit" disabled={submitting || !setup.trim() || !label.trim()}>
            {submitting ? 'Pairing…' : 'Pair device'}
          </button>
        </form>
      </section>
    </main>
  );
}
