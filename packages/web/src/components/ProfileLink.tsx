import { Link } from "@tanstack/react-router";
import { useCan } from "../roles.ts";

/** A profile's name, linking to its page for those who may open it. */
export function ProfileLink({ name, className }: { name: string; className: string }) {
  const can = useCan();
  return can("profiles.get") ? (
    <Link className={className} to="/profiles/$name" params={{ name }}>
      {name}
    </Link>
  ) : (
    <span className={className === "title-link" ? undefined : className}>{name}</span>
  );
}
