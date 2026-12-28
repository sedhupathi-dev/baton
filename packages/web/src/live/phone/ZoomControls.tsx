import type { DragMode } from "./useTouch.ts";
import type { Zoom } from "./useZoom.ts";
import { MAX_SCALE, zoomLabel } from "./zoom.ts";

/** Zoom without pinching: out, the level (between 1× and 2×), in. */
export function ZoomButtons({ zoom }: { zoom: Zoom }) {
  const { scale } = zoom.view;
  return (
    <span className="zoom-group">
      <button type="button" className="btn" aria-label="Zoom out" disabled={scale <= 1} onClick={() => zoom.zoomStep(-0.5)}>
        −
      </button>
      <ZoomPill zoom={zoom} />
      <button type="button" className="btn" aria-label="Zoom in" disabled={scale >= MAX_SCALE} onClick={() => zoom.zoomStep(0.5)}>
        +
      </button>
    </span>
  );
}

export function ZoomPill({ zoom }: { zoom: Zoom }) {
  const { scale } = zoom.view;
  return (
    <button
      type="button"
      className="btn zoom-level"
      aria-label={scale === 1 ? "Zoom to 2×" : "Reset zoom to fit"}
      onClick={() => (scale === 1 ? zoom.zoomTo(2) : zoom.reset())}
    >
      {zoomLabel(scale)}
    </button>
  );
}

/** Over a zoomed picture: back to the whole page, and what one finger does. */
export function ZoomPills({
  zoom,
  mode,
  onMode,
  watching,
}: {
  zoom: Zoom;
  mode: DragMode;
  onMode: (mode: DragMode) => void;
  watching: boolean;
}) {
  const { scale } = zoom.view;
  if (scale === 1) return null;
  return (
    <div className="zoom-pills">
      <button type="button" className="btn" aria-label="Reset zoom to fit" onClick={zoom.reset}>
        {zoomLabel(scale)} · Fit
      </button>
      {!watching && (
        <button
          type="button"
          className={`btn drag-mode ${mode}`}
          aria-label={mode === "pan" ? "Drag pans zoomed view" : "Drag scrolls page"}
          onClick={() => onMode(mode === "pan" ? "scroll" : "pan")}
        >
          {mode === "pan" ? "Pan" : "Scroll"}
        </button>
      )}
    </div>
  );
}
