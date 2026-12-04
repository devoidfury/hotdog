// System notice row (profile-switch / server system message). HEAD built it
// as an innerHTML template fed `sanitize(content)`; converting removes an
// innerHTML site. Bytes are unchanged: HEAD escaped
// (escapeHtml(spoofSafe(x))) and the parser decoded the entities back --
// net-net a spoofSafe'd text node, what renders now. `spoofSafe` keeps
// neutralizing bidi/zero-width spoofing; HTML escaping is the text node's
// job (mount makes real text nodes, no parser trust needed).

import { spoofSafe } from "@utils/spoof.ts";

export function SystemRow({ content }: { content?: string }) {
  return (
    <>
      <span className="message-role system-label">System</span>
      <div className="message-content">
        <p>{spoofSafe(content ?? "")}</p>
      </div>
    </>
  );
}
