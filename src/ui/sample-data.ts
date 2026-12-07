// "Load sample data": save the sample settings, import the sample rows and
// start a sweep, through the same REST API as everything else (DESIGN
// §11). Asks before replacing settings that differ from the sample.
// Pure: the API client and the question are injected.
import { SAMPLE_ROWS, SAMPLE_SETTINGS } from "../seed/sample";
import { ApiError, type Api } from "./api";

const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function loadSampleData(
  api: Api,
  confirm: (question: string) => boolean
): Promise<{ ok: boolean; message: string }> {
  let etag: string;
  try {
    const current = await api.getSettings();
    const s = current.data.settings;
    const same =
      s !== null &&
      s.saas_target === SAMPLE_SETTINGS.saas_target &&
      JSON.stringify(s.apex_ips) === JSON.stringify(SAMPLE_SETTINGS.apex_ips);
    if (
      s !== null &&
      !same &&
      !confirm(
        `This replaces your settings (CNAME target ${s.saas_target}) with the sample's and resets every class. Continue?`
      )
    ) {
      return { ok: false, message: "Nothing changed." };
    }
    etag = current.etag ?? '"settings.0"';
  } catch (e) {
    return { ok: false, message: `Reading settings failed: ${why(e)}` };
  }

  try {
    await api.putSettings(SAMPLE_SETTINGS, etag);
  } catch (e) {
    return { ok: false, message: `Saving settings failed: ${why(e)}` };
  }

  let counts;
  try {
    const r = await api.importHostnames(
      SAMPLE_ROWS.map(({ hostname, customer_status, customer_ref }) => ({
        hostname,
        customer_status,
        customer_ref
      }))
    );
    counts = r.data.counts;
  } catch (e) {
    return { ok: false, message: `Import failed: ${why(e)}` };
  }
  const loaded = `Sample loaded: ${counts.created} created, ${counts.updated} updated.`;

  try {
    const s = await api.startSweep();
    return { ok: true, message: `${loaded} Sweep ${s.data.sweep_id} started.` };
  } catch (e) {
    if (e instanceof ApiError && e.problem.reason === "sweep-running") {
      return {
        ok: true,
        message: `${loaded} Sweep ${String(e.problem.sweep_id)} is already running.`
      };
    }
    return {
      ok: true,
      message: `${loaded} The sweep did not start: ${why(e)}`
    };
  }
}
