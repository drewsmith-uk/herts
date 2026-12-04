import { useState } from 'react';
import { CircleX, MoreHorizontal, RefreshCw } from 'lucide-react';
import { checkSubmission, resolveSubmission } from './data';
import { ActionMenu, ActionRow } from './ui';

export function SubmissionRecovery({ id }: { id: string }) {
  const [checking, setChecking] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState('');
  async function check() {
    setChecking(true); setError('');
    try { await checkSubmission(id); }
    catch { setError('Could not check this send. Select Check again.'); }
    finally { setChecking(false); }
  }
  async function cancel() {
    if (busy) return;
    setBusy(true); setError('');
    try { await resolveSubmission(id); }
    catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }
  const unavailable = checking || busy || !navigator.onLine;
  return <div className="submission-recovery">
    <div className="submission-recovery-controls">
      <span className="submission-status" role="status">{checking ? 'Checking…' : 'Unconfirmed'}</span>
      <ActionMenu label="Message options" title="Message options" icon={<MoreHorizontal size={18} aria-hidden="true"/>}>
        {close => <>
          <ActionRow icon={<RefreshCw size={18}/>} disabled={unavailable} onClick={() => { close(); void check(); }}>Check again</ActionRow>
          <ActionRow icon={<CircleX size={18}/>} disabled={unavailable} onClick={() => { close(); void cancel(); }}>Cancel if not yet received</ActionRow>
        </>}
      </ActionMenu>
    </div>
    {error && <p className="inline-error" role="alert">{error}</p>}
  </div>;
}
