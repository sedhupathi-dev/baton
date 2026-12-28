import { Link, type LinkProps, useCanGoBack, useRouter } from "@tanstack/react-router";
import { Icon } from "./Icon.tsx";

/**
 * A back arrow for a page's header. When the previous page was in baton, it goes back in history (so a list keeps its
 * filters and scroll); otherwise, e.g. when the page was opened from a link, it goes to `to`. It's a real link, so
 * opening it in a new tab works.
 */
export function BackButton({ label = "Back", ...link }: LinkProps & { label?: string }) {
  const router = useRouter();
  const canGoBack = useCanGoBack();
  return (
    <Link
      {...link}
      className="icon-btn back-btn"
      aria-label={label}
      title={label}
      onClick={(e) => {
        if (!canGoBack || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        router.history.back();
      }}
    >
      <Icon name="back" size={16} />
    </Link>
  );
}
