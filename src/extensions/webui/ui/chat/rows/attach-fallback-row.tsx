// Failed-worker-attach card (subagent attach honesty): the notice with its
// two actions. The row root carries `message attach-fallback` +
// `role="alert"`; this is the bubble body. Callbacks ride mount listeners
// -- unmount() drops them with the nodes.

export function AttachFallbackRow({
  onViewLog,
  onClose,
}: {
  onViewLog: () => void;
  onClose: () => void;
}) {
  return (
    <div className="bubble">
      <div className="content">Live tail unavailable for this subagent.</div>
      <div className="attach-fallback-actions">
        <button type="button" className="attach-fallback-btn" onClick={onViewLog}>
          View log
        </button>
        <button type="button" className="attach-fallback-btn" onClick={onClose}>
          Close
        </button>
      </div>
    </div>
  );
}
