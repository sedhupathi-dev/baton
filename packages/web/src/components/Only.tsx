import type { AccessRouteName } from "@baton/shared";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useCan } from "../roles.ts";
import { EmptyState } from "./EmptyState.tsx";

/** What someone sees who typed the address of a page that isn't for them. */
export function NotForYou() {
  return (
    <div className="page">
      <EmptyState
        icon="lock"
        title="Only an admin can open this"
        action={
          <Link to="/runs" search={{}} className="btn small primary">
            Go to runs
          </Link>
        }
      />
    </div>
  );
}

/** A page for those who may call `route`. It isn't mounted for others, so it asks the server for nothing. */
export function Only({ route, children }: { route: AccessRouteName; children: ReactNode }) {
  const can = useCan();
  return can(route) ? children : <NotForYou />;
}
