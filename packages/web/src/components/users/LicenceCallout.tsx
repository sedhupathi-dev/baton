import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { api, keys } from "../../api.ts";
import { day } from "../../format.ts";
import { useCan } from "../../roles.ts";
import { Icon } from "../Icon.tsx";

const CLOSED_KEY = "baton.licenceCalloutClosed";
const CLOSED_FOR_MS = 24 * 60 * 60 * 1000;

function closedLately(): boolean {
  try {
    return Date.now() - Number(localStorage.getItem(CLOSED_KEY) ?? 0) < CLOSED_FOR_MS;
  } catch {
    return false;
  }
}

/** In the days after the licence has ended, admins are told on every page. It can be closed for a day. */
export function LicenceCallout() {
  const can = useCan();
  const status = useQuery({
    queryKey: keys.licence,
    queryFn: () => api.call("licence.get"),
    enabled: can("licence.get"),
    refetchInterval: 60 * 60 * 1000,
  });
  const [closed, setClosed] = useState(closedLately);
  const licence = status.data?.state === "grace" ? status.data.licence : null;
  if (closed || !licence || !can("licence.get")) return null;
  const close = () => {
    try {
      localStorage.setItem(CLOSED_KEY, String(Date.now()));
    } catch {
      // storage refused: closed until the page is loaded again
    }
    setClosed(true);
  };
  return (
    <div className="callout warn licence-callout" role="status">
      <span>
        The team licence ended on {day(licence.expiresAt)}. Everything keeps working until {day(licence.graceEndsAt)}; after that only
        admins can sign in.{" "}
        <Link to="/settings" hash="users">
          See the licence
        </Link>
      </span>
      <button type="button" className="icon-btn" aria-label="Close for a day" title="Close for a day" onClick={close}>
        <Icon name="cross" size={14} />
      </button>
    </div>
  );
}
