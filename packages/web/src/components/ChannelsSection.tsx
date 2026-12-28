import {
  type ChannelAdd,
  type ChannelChange,
  ChannelEvent,
  ChannelKind,
  type ChannelSummary,
  DEFAULT_CHANNEL_EVENTS,
  type EmailInput,
  type MailSecurity,
} from "@baton/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, keys } from "../api.ts";
import { localDateTime } from "../format.ts";
import { ConfirmDialog } from "./ConfirmDialog.tsx";
import { EmptyState } from "./EmptyState.tsx";
import { ErrorBox } from "./ErrorBox.tsx";
import { Modal } from "./Modal.tsx";
import { TableSkeleton } from "./Skeleton.tsx";
import { useAction } from "./useAction.ts";

const KIND_NAMES: Record<ChannelKind, string> = { slack: "Slack", teams: "Teams", email: "Email" };
const EVENT_NAMES: Record<ChannelEvent, string> = {
  needs_takeover: "Needs takeover",
  failed: "Failed",
  parked: "Parked",
  done: "Done",
};
const WEBHOOK_HINTS = {
  slack: "https://hooks.slack.com/services/…",
  teams: "https://….environment.api.powerplatform.com/…",
} as const;

const lines = (text: string) =>
  text
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
const sameItems = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x) => b.includes(x));
const toggle = <T,>(list: T[], item: T) => (list.includes(item) ? list.filter((x) => x !== item) : [...list, item]);

function Chips({
  legend,
  options,
  chosen,
  onChange,
  label = (x) => x,
}: {
  legend: string;
  options: readonly string[];
  chosen: readonly string[];
  onChange: (next: string) => void;
  label?: (option: string) => string;
}) {
  return (
    <fieldset className="events">
      <legend className="small">{legend}</legend>
      {options.map((option) => (
        <label key={option} className="check-chip">
          <input type="checkbox" checked={chosen.includes(option)} onChange={() => onChange(option)} />
          <span>{label(option)}</span>
        </label>
      ))}
    </fieldset>
  );
}

/** Adds a channel, or changes one. A stored address or password is never shown: empty keeps it. */
function ChannelDialog({ channel, onClose }: { channel: ChannelSummary | null; onClose: () => void }) {
  const queries = useQueryClient();
  const save = useAction();
  const groups = useQuery({ queryKey: keys.groups, queryFn: () => api.call("groups.list") });
  const profiles = useQuery({ queryKey: keys.profiles, queryFn: () => api.call("profiles.list", { query: {} }) });
  const [name, setName] = useState(channel?.name ?? "");
  const [kind, setKind] = useState<ChannelKind>(channel?.kind ?? "slack");
  const [events, setEvents] = useState<ChannelEvent[]>(channel?.events ?? DEFAULT_CHANNEL_EVENTS);
  const [inGroups, setGroups] = useState(channel?.groups ?? []);
  const [inProfiles, setProfiles] = useState(channel?.profiles ?? []);
  const [takeoverLink, setTakeoverLink] = useState(channel?.takeoverLink ?? false);
  const [webhook, setWebhook] = useState("");
  const mail = channel?.email;
  const [host, setHost] = useState(mail?.host ?? "");
  const [port, setPort] = useState(mail ? String(mail.port) : "");
  const [security, setSecurity] = useState<MailSecurity>(mail?.security ?? "starttls");
  const [user, setUser] = useState(mail?.user ?? "");
  const [password, setPassword] = useState("");
  const [from, setFrom] = useState(mail?.from ?? "");
  const [to, setTo] = useState(mail?.to.join("\n") ?? "");

  const email = (): EmailInput => ({
    host: host.trim(),
    security,
    ...(port.trim() ? { port: Number(port.trim()) } : {}),
    ...(user.trim() ? { user: user.trim() } : {}),
    ...(password ? { password } : {}),
    from: from.trim(),
    to: lines(to),
  });
  /** Whether the mail settings differ from the stored ones; unchanged ones aren't sent. */
  const mailChanged = () =>
    !mail ||
    password !== "" ||
    host.trim() !== mail.host ||
    security !== mail.security ||
    Number(port.trim() || (security === "tls" ? 465 : 587)) !== mail.port ||
    (user.trim() || null) !== mail.user ||
    from.trim() !== mail.from ||
    lines(to).join() !== mail.to.join();

  const complete =
    name.trim() !== "" &&
    events.length > 0 &&
    (kind === "email" ? host.trim() !== "" && from.trim() !== "" && lines(to).length > 0 : channel !== null || webhook.trim() !== "");

  const orphaned = channel?.limited === true && channel.groups.length === 0 && channel.profiles.length === 0;
  const [everyRun, setEveryRun] = useState(false);
  const none = inGroups.length === 0 && inProfiles.length === 0;
  /**
   * Sent only when the choice differs: saving something else mustn't widen a channel whose group or profile is gone.
   * Then both are sent, so that what's gone doesn't stay behind what's shown.
   */
  const limits = () => {
    if (orphaned && none) return everyRun ? { groups: [], profiles: [] } : {};
    const same = channel && sameItems(inGroups, channel.groups) && sameItems(inProfiles, channel.profiles);
    return same ? {} : { groups: inGroups, profiles: inProfiles };
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!complete) return;
    const rules = { events, takeoverLink, ...limits() };
    const saved = await save.run(async () => {
      if (channel) {
        const body: ChannelChange = {
          ...rules,
          ...(kind !== "email" && webhook.trim() ? { webhook: webhook.trim() } : {}),
          ...(kind === "email" && mailChanged() ? { email: email() } : {}),
        };
        await api.call("channels.change", { params: { name: channel.name }, body });
      } else {
        const body: ChannelAdd = {
          name: name.trim(),
          kind,
          ...rules,
          ...(kind === "email" ? { email: email() } : { webhook: webhook.trim() }),
        };
        await api.call("channels.add", { body });
      }
      await queries.invalidateQueries({ queryKey: keys.channels });
    });
    if (saved) onClose();
  };

  return (
    <Modal title={channel ? `Edit ${channel.name}` : "Add channel"} onClose={onClose} size="medium">
      <form className="stack" onSubmit={(e) => void submit(e)}>
        {!channel && (
          <>
            <label className="field">
              Name
              <input
                type="text"
                required
                autoComplete="off"
                spellCheck={false}
                placeholder="e.g. team-alerts"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
              <span className="field-hint">Lowercase letters, digits and dashes.</span>
            </label>
            <label className="field">
              Send to
              <select value={kind} onChange={(e) => setKind(ChannelKind.parse(e.target.value))}>
                {ChannelKind.options.map((k) => (
                  <option key={k} value={k}>
                    {KIND_NAMES[k]}
                  </option>
                ))}
              </select>
            </label>
          </>
        )}
        {kind !== "email" && (
          <label className="field">
            {channel ? "New webhook address (optional)" : "Webhook address"}
            <input
              type="password"
              required={!channel}
              autoComplete="new-password"
              spellCheck={false}
              placeholder={channel ? "Leave blank to keep the current one" : WEBHOOK_HINTS[kind]}
              value={webhook}
              onChange={(e) => setWebhook(e.target.value)}
            />
            <span className="field-hint">
              {kind === "slack"
                ? "From an incoming webhook of your Slack workspace."
                : "From the Workflows app in Teams (post to a channel when a webhook request is received)."}{" "}
              It's stored encrypted and never shown again.
            </span>
          </label>
        )}
        {kind === "email" && (
          <>
            <label className="field">
              Mail server
              <input
                type="text"
                required
                spellCheck={false}
                placeholder="mail.example.com"
                value={host}
                onChange={(e) => setHost(e.target.value)}
              />
            </label>
            <div className="channel-pair">
              <label className="field">
                Encryption
                <select value={security} onChange={(e) => setSecurity(e.target.value === "tls" ? "tls" : "starttls")}>
                  <option value="starttls">STARTTLS</option>
                  <option value="tls">TLS from the start</option>
                </select>
              </label>
              <label className="field">
                Port
                <input
                  type="number"
                  min={1}
                  max={65535}
                  placeholder={security === "tls" ? "465" : "587"}
                  value={port}
                  onChange={(e) => setPort(e.target.value)}
                />
              </label>
            </div>
            <label className="field">
              User (optional)
              <input type="text" autoComplete="off" spellCheck={false} value={user} onChange={(e) => setUser(e.target.value)} />
            </label>
            <label className="field">
              Password
              <input
                type="password"
                autoComplete="new-password"
                placeholder={mail?.hasPassword ? "Leave blank to keep the current one" : ""}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
              <span className="field-hint">Stored encrypted. Enter it again if you change the server, port, encryption or user.</span>
            </label>
            <label className="field">
              From
              <input
                type="email"
                required
                spellCheck={false}
                placeholder="baton@example.com"
                value={from}
                onChange={(e) => setFrom(e.target.value)}
              />
            </label>
            <label className="field">
              To (one address per line)
              <textarea
                rows={2}
                required
                spellCheck={false}
                placeholder="team@example.com"
                value={to}
                onChange={(e) => setTo(e.target.value)}
              />
            </label>
          </>
        )}
        <Chips
          legend="When a run"
          options={ChannelEvent.options}
          chosen={events}
          label={(e) => EVENT_NAMES[e as ChannelEvent]}
          onChange={(e) => setEvents((now) => toggle(now, e as ChannelEvent))}
        />
        {(groups.data?.length ?? 0) > 0 && (
          <Chips
            legend="Only for these groups"
            options={(groups.data ?? []).map((g) => g.name)}
            chosen={inGroups}
            onChange={(g) => setGroups((now) => toggle(now, g))}
          />
        )}
        {(profiles.data?.length ?? 0) > 0 && (
          <Chips
            legend="Or these profiles"
            options={(profiles.data ?? []).map((p) => p.name)}
            chosen={inProfiles}
            onChange={(p) => setProfiles((now) => toggle(now, p))}
          />
        )}
        {orphaned && none ? (
          <>
            <div className="callout warn" role="status">
              {everyRun
                ? "Once saved, every run is included."
                : "The groups and profiles this channel was limited to are deleted, so it hears of no run. Choose others to change that."}
            </div>
            <label className="checkbox-row">
              <input type="checkbox" checked={everyRun} onChange={(e) => setEveryRun(e.target.checked)} />
              <span>Include every run instead</span>
            </label>
          </>
        ) : (
          <span className="small muted">With no group or profile chosen, every run is included.</span>
        )}
        <label className="checkbox-row">
          <input type="checkbox" checked={takeoverLink} onChange={(e) => setTakeoverLink(e.target.checked)} />
          <span>Put a takeover link in the message when a run needs a takeover</span>
        </label>
        <span className="small muted">Links are only sent when the server's publicUrl is set.</span>
        {takeoverLink && (
          <div className="callout warn" role="status">
            Whoever reads this channel can then use the link. Without it, the message only has the run's address.
          </div>
        )}
        <ErrorBox error={save.error ?? groups.error ?? profiles.error} />
        <div className="actions">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={save.busy || !complete}>
            {save.busy ? "Saving…" : channel ? "Save" : "Add channel"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function State({ channel }: { channel: ChannelSummary }) {
  if (channel.paused) return <span className="pill bad">{channel.paused.why === "failures" ? "Paused after failures" : "Paused"}</span>;
  return channel.failures > 0 ? <span className="pill warn">Failing</span> : <span className="pill ok">On</span>;
}

function ChannelCard({ channel, onEdit, onRemove }: { channel: ChannelSummary; onEdit: () => void; onRemove: () => void }) {
  const queries = useQueryClient();
  const action = useAction();
  const [tested, setTested] = useState<string | null>(null);
  const refresh = () => queries.invalidateQueries({ queryKey: keys.channels });
  const test = () => {
    setTested(null);
    void action.run(async () => {
      const result = await api.call("channels.test", { params: { name: channel.name } });
      setTested(result.ok ? "Test message sent." : `Not sent: ${result.error}`);
    });
  };
  const pause = () =>
    void action.run(async () => {
      await api.call("channels.change", { params: { name: channel.name }, body: { paused: channel.paused === null } });
      await refresh();
    });
  const where = channel.email ? channel.email.to.join(", ") : channel.webhookHost;
  const only = [...channel.groups.map((g) => `group ${g}`), ...channel.profiles.map((p) => `profile ${p}`)].join(", ");
  return (
    <li className="panel channel-item" aria-label={channel.name}>
      <div className="channel-head">
        <b className="channel-name">{channel.name}</b>
        <span className="mini-tag">{KIND_NAMES[channel.kind]}</span>
        <State channel={channel} />
      </div>
      <span className="muted small">{where}</span>
      <span className="small">
        {channel.events.map((e) => EVENT_NAMES[e]).join(" · ")} —{" "}
        {only || (channel.limited ? "no run: its groups and profiles are deleted" : "every run")}
        {channel.takeoverLink && " — with takeover links"}
      </span>
      <span className="muted small">{channel.lastSentAt ? `Last sent ${localDateTime(channel.lastSentAt)}` : "Nothing sent yet"}</span>
      {channel.lastError && <span className="small channel-error">Last failure: {channel.lastError}</span>}
      {tested && (
        <span className="small" role="status">
          {tested}
        </span>
      )}
      <ErrorBox error={action.error} />
      <div className="channel-actions">
        <button type="button" className="btn small" disabled={action.busy} onClick={test}>
          Send test
        </button>
        <button type="button" className="btn small" disabled={action.busy} onClick={pause}>
          {channel.paused ? "Resume" : "Pause"}
        </button>
        <button type="button" className="btn small ghost" onClick={onEdit}>
          Edit
        </button>
        <button type="button" className="btn small ghost danger" onClick={onRemove}>
          Remove
        </button>
      </div>
    </li>
  );
}

/** Where messages about runs go: Slack, Teams and email, for admins. */
export function ChannelsSection() {
  const queries = useQueryClient();
  const channels = useQuery({ queryKey: keys.channels, queryFn: () => api.call("channels.list"), refetchInterval: 15_000 });
  const licence = useQuery({ queryKey: keys.licence, queryFn: () => api.call("licence.get") });
  const [editing, setEditing] = useState<ChannelSummary | "new" | null>(null);
  const [removing, setRemoving] = useState<ChannelSummary | null>(null);
  const remove = useAction();
  const unlicensed = licence.data !== undefined && licence.data.state !== "valid" && licence.data.state !== "grace";
  const confirmRemove = async (channel: ChannelSummary) => {
    const done = await remove.run(async () => {
      await api.call("channels.remove", { params: { name: channel.name } });
      await queries.invalidateQueries({ queryKey: keys.channels });
    });
    if (done) setRemoving(null);
  };
  return (
    <section className="section" aria-label="Channels">
      <div className="section-head">
        <p className="muted small section-desc">
          A short message when a run needs someone or ends: the automation, the profile, why, and the run's address. Never what was on the
          page.
        </p>
        <button type="button" className="btn primary" onClick={() => setEditing("new")}>
          + Add channel
        </button>
      </div>
      {unlicensed && (
        <div className="callout warn" role="status">
          Messages need a team licence. Nothing is sent without one.
        </div>
      )}
      <ErrorBox error={channels.error} />
      {channels.isLoading && <TableSkeleton rows={3} label="Loading channels" />}
      {channels.data?.length === 0 && (
        <EmptyState icon="events" title="No channels yet" description="Add Slack, Teams or email to hear when a run needs a takeover." />
      )}
      {channels.data && channels.data.length > 0 && (
        <ul className="link-list">
          {channels.data.map((c) => (
            <ChannelCard
              key={c.id}
              channel={c}
              onEdit={() => setEditing(c)}
              onRemove={() => {
                remove.setError(null);
                setRemoving(c);
              }}
            />
          ))}
        </ul>
      )}
      {editing && <ChannelDialog channel={editing === "new" ? null : editing} onClose={() => setEditing(null)} />}
      {removing && (
        <ConfirmDialog
          title={`Remove ${removing.name}?`}
          message="Nothing more is sent there, and its stored address or password is deleted."
          cancelLabel="Keep"
          confirmLabel={remove.busy ? "Removing…" : "Remove"}
          danger
          busy={remove.busy}
          error={remove.error}
          onConfirm={() => void confirmRemove(removing)}
          onClose={() => setRemoving(null)}
        />
      )}
    </section>
  );
}
