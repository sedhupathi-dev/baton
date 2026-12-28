/**
 * Run ids: `r_` and 10 hex characters of a random UUID (40 bits), short enough to type. A repeat is unlikely but
 * possible over many runs, and storing a run with a used id would replace that run, so an id in use is never handed out.
 */
export async function newRunId(newId: () => string, inUse: (id: string) => Promise<boolean>, tries = 5): Promise<string> {
  for (let i = 0; i < tries; i++) {
    const id = `r_${newId().replace(/-/g, "").slice(0, 10)}`;
    if (!(await inUse(id))) return id;
  }
  throw new Error(`no unused run id after ${tries} tries`);
}
