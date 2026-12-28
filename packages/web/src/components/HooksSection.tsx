import { HookEvent, HookSpec } from "@baton/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, keys } from "../api.ts";
import { EmptyState } from "./EmptyState.tsx";
import { ErrorBox } from "./ErrorBox.tsx";

/** Global hooks: a shell command or a webhook on chosen events. */
export function HooksSection({ embedded = false }: { embedded?: boolean }) {
  const queries = useQueryClient();
  const hooks = useQuery({ queryKey: keys.hooks, queryFn: () => api.call("hooks.list") });
  const refresh = () => queries.invalidateQueries({ queryKey: keys.hooks });
  const [on, setOn] = useState<HookEvent[]>(["run.needs_takeover"]);
  const [kind, setKind] = useState<"command" | "webhook">("command");
  const [value, setValue] = useState("");
  const [invalid, setInvalid] = useState<string | null>(null);
  const add = useMutation({
    mutationFn: (spec: HookSpec) => api.call("hooks.add", { body: spec }),
    onSuccess: () => {
      setValue("");
      void refresh();
    },
  });
  const remove = useMutation({ mutationFn: (id: string) => api.call("hooks.delete", { params: { id } }), onSuccess: refresh });
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = HookSpec.safeParse({ on, [kind]: value.trim() });
    if (!parsed.success) return setInvalid(parsed.error.issues.map((i) => i.message).join("; "));
    setInvalid(null);
    add.mutate(parsed.data);
  };
  const toggle = (event: HookEvent) => setOn((now) => (now.includes(event) ? now.filter((x) => x !== event) : [...now, event]));

  return (
    <section className="section" aria-label={embedded ? "Hooks" : undefined} aria-labelledby={embedded ? undefined : "settings-hooks"}>
      {!embedded && (
        <div className="section-head">
          <h2 id="settings-hooks">Hooks</h2>
        </div>
      )}
      <p className="muted small section-desc">
        Run a command on this machine (the event as JSON on stdin; <code>baton …</code> works inside it) or call a webhook when these
        happen. Automations can bring their own hooks, and a run can add more when it's started.
      </p>
      <ErrorBox error={hooks.error ?? add.error ?? remove.error} />
      {hooks.data && hooks.data.length === 0 && (
        <EmptyState
          icon="events"
          title="No global hooks configured"
          description="Add a shell command or webhook below to notify a person or wake an agent on run events."
        />
      )}
      {hooks.data && hooks.data.length > 0 && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>On</th>
                <th>Does</th>
                <th className="col-actions">Actions</th>
              </tr>
            </thead>
            <tbody>
              {hooks.data.map((h) => (
                <tr key={h.id}>
                  <td>
                    <div className="event-tags">
                      {h.on.map((ev) => (
                        <span key={ev} className="mini-tag mono">
                          {ev}
                        </span>
                      ))}
                    </div>
                  </td>
                  <td>
                    <code>{h.command ?? h.webhook}</code>
                  </td>
                  <td className="col-actions">
                    <button type="button" className="btn small ghost danger" onClick={() => remove.mutate(h.id)}>
                      Remove
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <form className="card stack" onSubmit={submit} aria-label="Add a hook">
        <fieldset className="events">
          <legend className="small">When</legend>
          {HookEvent.options.map((event) => (
            <label key={event} className="check-chip">
              <input type="checkbox" checked={on.includes(event)} onChange={() => toggle(event)} />
              <span>{event}</span>
            </label>
          ))}
        </fieldset>
        <div className="hook-input-row">
          <select aria-label="Hook kind" value={kind} onChange={(e) => setKind(e.target.value === "webhook" ? "webhook" : "command")}>
            <option value="command">run a command</option>
            <option value="webhook">call a webhook</option>
          </select>
          <input
            id="hook-value"
            aria-label={kind === "command" ? "Command" : "Webhook URL"}
            value={value}
            placeholder={kind === "command" ? "/home/me/bin/takeover-agent" : "http://192.168.0.5:8080/baton"}
            onChange={(e) => {
              setValue(e.target.value);
              if (invalid) setInvalid(null);
            }}
          />
          <button type="submit" className="btn primary" disabled={!value.trim() || on.length === 0 || add.isPending}>
            {add.isPending ? "Adding…" : "Add hook"}
          </button>
        </div>
        {invalid && (
          <div className="error" role="alert">
            {invalid}
          </div>
        )}
      </form>
    </section>
  );
}
