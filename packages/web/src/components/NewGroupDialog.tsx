import { Name } from "@baton/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, keys } from "../api.ts";
import { ErrorBox } from "./ErrorBox.tsx";
import { Modal } from "./Modal.tsx";

/** Shared dialog to create a profile group, used from both Profiles and Groups pages. */
export function NewGroupDialog({ onClose }: { onClose: () => void }) {
  const queries = useQueryClient();
  const [name, setName] = useState("");
  const create = useMutation({
    mutationFn: () => api.call("groups.create", { body: { name } }),
    onSuccess: async () => {
      await queries.invalidateQueries({ queryKey: keys.groups });
      onClose();
    },
  });
  const valid = Name.safeParse(name).success;
  return (
    <Modal title="New group" onClose={onClose}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) create.mutate();
        }}
      >
        <label className="field">
          Name
          <input value={name} onChange={(e) => setName(e.target.value.toLowerCase())} placeholder="team" autoComplete="off" />
        </label>
        <span className="muted small">Lowercase letters, digits and dashes.</span>
        <ErrorBox error={create.error} />
        <div className="actions">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={!valid || create.isPending}>
            {create.isPending ? "Creating…" : "Create group"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
