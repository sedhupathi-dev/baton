import { Pace } from "@baton/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { api, keys } from "../api.ts";
import { useCan } from "../roles.ts";
import { sensitiveTexts, withTexts } from "../sensitive-fields.ts";
import { ErrorBox } from "./ErrorBox.tsx";
import { Icon } from "./Icon.tsx";
import { Modal } from "./Modal.tsx";

/** Queue a run: pick the automation and the profile, give the input as JSON. */
export function StartRunDialog({ automation, profile, onClose }: { automation?: string; profile?: string; onClose: () => void }) {
  const queries = useQueryClient();
  const navigate = useNavigate();
  const can = useCan();
  const automations = useQuery({ queryKey: keys.automations, queryFn: () => api.call("automations.list") });
  const profiles = useQuery({ queryKey: keys.profiles, queryFn: () => api.call("profiles.list") });
  const usable = (automations.data ?? []).filter((a) => a.info);
  const [chosen, setChosen] = useState(automation ?? "");
  const [who, setWho] = useState(profile ?? "");
  const [input, setInput] = useState("{}");
  const [inputError, setInputError] = useState<string | null>(null);
  const [priority, setPriority] = useState("");
  const [at, setAt] = useState("");
  const [pace, setPace] = useState<Pace | "">("");
  const [handoverAtEnd, setHandoverAtEnd] = useState(false);
  const name = chosen || usable[0]?.name || "";
  const target = who || profiles.data?.[0]?.name || "";
  const info = usable.find((a) => a.name === name)?.info;
  const hidden = sensitiveTexts(info?.inputSchema);
  // By automation and field, so what was typed for one is never sent to another.
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [shown, setShown] = useState<Record<string, boolean>>({});
  const fieldKey = (path: string[]) => JSON.stringify([name, ...path]);

  const start = useMutation({
    // What was sent can hold a password: not kept once the dialog is gone.
    gcTime: 0,
    mutationFn: (parsed: unknown) =>
      api.call("runs.start", {
        body: {
          automation: name,
          profile: target,
          input: parsed,
          ...(priority.trim() ? { priority: Number(priority) } : {}),
          ...(at ? { notBefore: new Date(at).toISOString() } : {}),
          ...(pace ? { pace } : {}),
          ...(handoverAtEnd ? { handoverAtEnd } : {}),
        },
      }),
    onSuccess: async (run) => {
      await queries.invalidateQueries({ queryKey: keys.runs });
      onClose();
      await navigate({ to: "/runs/$id", params: { id: run.id } });
    },
  });

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    let parsed: unknown;
    try {
      parsed = JSON.parse(input);
    } catch (err) {
      setInputError(`The input isn't valid JSON: ${(err as Error).message}`);
      return;
    }
    setInputError(null);
    start.mutate(
      withTexts(
        parsed,
        hidden.map((path) => [path, texts[fieldKey(path)] ?? ""]),
      ),
    );
  };

  const activeOptions = [
    priority.trim() ? `priority ${priority.trim()}` : null,
    at ? "scheduled" : null,
    pace ? `${pace} pace` : null,
    handoverAtEnd ? "handover at end" : null,
  ].filter(Boolean);

  return (
    <Modal title="Start a run" onClose={onClose} size="medium">
      <form className="stack" onSubmit={submit}>
        <div className="form-grid">
          <label className="field">
            Automation
            <select id="run-automation" value={name} onChange={(e) => setChosen(e.target.value)}>
              {usable.map((a) => (
                <option key={a.name} value={a.name}>
                  {a.name}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            Profile
            <select id="run-profile" value={target} onChange={(e) => setWho(e.target.value)}>
              {(profiles.data ?? []).map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        </div>
        {info?.describe && <span className="muted small">{info.describe}</span>}

        <label className="field">
          Input (JSON)
          <textarea
            id="run-input"
            className="code"
            rows={7}
            spellCheck={false}
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
              if (inputError) setInputError(null);
            }}
          />
        </label>

        {hidden.map((path) => {
          const key = fieldKey(path);
          const label = path.join(".");
          return (
            <label className="field" key={key}>
              <span>
                {label} <span className="field-hint">(sensitive: stored encrypted, never shown again)</span>
              </span>
              <span className="row secret-value-row">
                <input
                  type={shown[key] ? "text" : "password"}
                  aria-label={label}
                  autoComplete="off"
                  spellCheck={false}
                  value={texts[key] ?? ""}
                  onChange={(e) => setTexts((t) => ({ ...t, [key]: e.target.value }))}
                />
                <button
                  type="button"
                  className="btn small ghost"
                  aria-pressed={shown[key] ?? false}
                  aria-label={`${shown[key] ? "Hide" : "Show"} ${label}`}
                  onClick={() => setShown((s) => ({ ...s, [key]: !s[key] }))}
                >
                  {shown[key] ? "Hide" : "Show"}
                </button>
              </span>
            </label>
          );
        })}
        {hidden.length > 0 && <span className="muted small">Leave these out of the JSON above and type them here.</span>}

        {info?.inputSchema != null && (
          <details className="fold">
            <summary className="small muted">Expected input schema (JSON Schema)</summary>
            <pre className="block">{JSON.stringify(info.inputSchema, null, 2)}</pre>
          </details>
        )}

        <details className="form-fold">
          <summary>
            <span className="form-fold-summary">
              <Icon name="sliders" size={14} />
              Schedule &amp; pacing options
            </span>
            {activeOptions.length > 0 && <span className="mini-tag">{activeOptions.join(" · ")}</span>}
          </summary>
          <div className="stack">
            <div className="form-grid">
              <label className="field">
                Priority <span className="field-hint">(higher first)</span>
                <input
                  id="run-priority"
                  type="number"
                  min={-100}
                  max={100}
                  step={1}
                  placeholder="Profile default"
                  value={priority}
                  onChange={(e) => setPriority(e.target.value)}
                />
              </label>
              <label className="field">
                Start at <span className="field-hint">(optional)</span>
                <input id="run-at" type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} />
              </label>
            </div>
            <label className="field">
              Pace of typing and pauses
              <select id="run-pace" value={pace} onChange={(e) => setPace(e.target.value === "" ? "" : Pace.parse(e.target.value))}>
                <option value="">Automation default ({info?.pace ?? "normal"})</option>
                {Pace.options.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            </label>
            <label className="checkbox-row small">
              <input type="checkbox" checked={handoverAtEnd} onChange={(e) => setHandoverAtEnd(e.target.checked)} />
              <span>Hand over at the end: wait on the last page, browser open, until someone looks and finishes it.</span>
            </label>
          </div>
        </details>

        {inputError && (
          <div className="error" role="alert">
            {inputError}
          </div>
        )}
        <ErrorBox error={start.error} />
        {usable.length === 0 && (
          <span className="muted small">
            No automation is registered yet: {can("automations.add") ? "add one on the Automations page" : "ask a developer to add one"}.
          </span>
        )}
        <div className="actions">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={!name || !target || start.isPending}>
            {start.isPending ? "Starting…" : "Start"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
