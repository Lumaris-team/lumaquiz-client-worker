// Journal structuralisé — une ligne JSON par événement, filtrable dans
// Workers Observability. `w` identifie le worker émetteur.
export type LogFields = Record<string, unknown>;

const NAME = "lumaquiz-client-worker";

function emit(lvl: "info" | "warn" | "error", ev: string, fields: LogFields = {}) {
  try {
    console[lvl](JSON.stringify({ w: NAME, lvl, ev, ...fields }));
  } catch { /* le logging ne doit jamais lever */ }
}

export const logInfo = (ev: string, fields?: LogFields) => emit("info", ev, fields);
export const logWarn = (ev: string, fields?: LogFields) => emit("warn", ev, fields);
export const logError = (ev: string, fields?: LogFields) => emit("error", ev, fields);
export const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

// Exécute une tâche en journalisant cycle de vie + durée.
export async function job<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const t0 = Date.now();
  logInfo(`job.${name}.start`);
  try {
    const result = await fn();
    logInfo(`job.${name}.done`, { ms: Date.now() - t0 });
    return result;
  } catch (e) {
    logError(`job.${name}.failed`, { ms: Date.now() - t0, error: errMsg(e) });
    throw e;
  }
}
