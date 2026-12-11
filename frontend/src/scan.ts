// The generic scan's state, shared by the Anomalies page (trigger, progress, findings list) and the
// Explore page (finding ticks): loaded once, polled while a run is going.

import { useCallback, useEffect, useState } from "react";
import { api, type Finding, type ScanState } from "./api";

export interface ScanApi {
  scan: ScanState | null;
  run: () => void;
  /** dismiss as ordinary (recorded: who, when, why) or withdraw the dismissal */
  dismiss: (f: Finding, dismissed: boolean, comment?: string) => void;
  /** take a finding out of its automatic group (or put it back) */
  solo: (f: Finding, on: boolean) => void;
  /** attach findings to a recorded anomaly (null detaches) */
  link: (ids: string[], anomalyId: string | null) => Promise<void>;
  error: string | null;
}

export function useScan(generation: number | undefined): ScanApi {
  const [scan, setScan] = useState<ScanState | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (generation === undefined) return;
    api.scan().then(setScan).catch(() => {});
  }, [generation]);
  const running = scan?.state === "running";
  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => api.scan().then(setScan).catch(() => {}), 500);
    return () => clearInterval(id);
  }, [running]);
  const run = useCallback(() => {
    setError(null);
    api.startScan().then(setScan).catch((e) => setError(`Scan failed to start: ${e.message}`));
  }, []);
  const dismiss = useCallback((f: Finding, on: boolean, comment = "") => {
    const put = (dismissal: Finding["dismissal"]) =>
      setScan((s) => (s ? { ...s, findings: s.findings.map((x) => (x.id === f.id ? { ...x, dismissed: on, dismissal } : x)) } : s));
    put(on ? { by: "local", at: Date.now() / 1000, comment } : null);
    api
      .dismissFinding(f.id, on, comment)
      .then((r) => put(r.dismissal))
      .catch(() => {});
  }, []);
  const solo = useCallback((f: Finding, on: boolean) => {
    setScan((s) => (s ? { ...s, findings: s.findings.map((x) => (x.id === f.id ? { ...x, solo: on } : x)) } : s));
    api.soloFinding(f.id, on).catch(() => {});
  }, []);
  const link = useCallback(async (ids: string[], anomalyId: string | null) => {
    setScan((s) => (s ? { ...s, findings: s.findings.map((x) => (ids.includes(x.id) ? { ...x, anomaly_id: anomalyId } : x)) } : s));
    await api.linkFindings(ids, anomalyId);
  }, []);
  return { scan, run, dismiss, solo, link, error };
}
