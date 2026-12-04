/// <reference lib="dom" />
// Per-row mount idiom: message-list appends a plain host div to the
// container; the row body is a JSX tree mounted into it (tool-block.tsx
// precedent). mount() owns ONLY the host's children: row-root attributes
// (class, role, data-task-id) are message-list's and safe to stamp
// imperatively; mount placeholder nodes would count as rows in rows() and
// poison the retry-chip tail rule.
// The registry exists for teardown: clear()/destroy() must unmount every
// live tree; a raw container wipe detaches hosts but leaves each Mounted
// alive -- stale trees re-render into removed hosts, listeners stay bound.
// The append is injected: rows must ride appendRow because the retry chip
// offers only while its row is the LAST container child
// (message-list.ts refreshRetryAffordance).
// Each handle has a HOME registry (live map + keyed index). Lazy history
// splices mirror-rendered hosts into the live container; teardown
// authority follows as a refile (transferAllTo), never a reference copy:
// handles deregister from their home's maps, so a copied reference would
// deregister the dead registry and leave a stale forever-answering entry
// in the real owner.

import { mount, type DomNode, type JsxChild, type Mounted } from "@utils/jsx";

/** Handle for one mounted row. After a drop (unmount()/takeTree()) the
 *  handle is dead, enforced: render() no-ops, setTeardown() is ignored
 *  (each site warns once, naming the row), unmount()/takeTree() are
 *  idempotent, and the registry forgets the row, so lookup() never
 *  answers for a dead handle. */
export interface RowHandle {
  /** The container child message-list appended; the mount owns its children
   *  only, so stamping attributes on the host never fights the diff. */
  readonly host: HTMLElement;
  /** Re-render the row body, patching in place where props/text match.
   *  After a drop: no-op with a one-time warning -- re-rendering writes
   *  invisible DOM into a host nobody in the transcript holds (detached,
   *  or emptied-and-abandoned by takeTree). */
  render(node: JsxChild): void;
  /** Register the row's single teardown callback; unmount() runs it BEFORE
   *  the tree comes down. For row-scoped resources outliving the DOM (the
   *  footer's copy-flash timer is the only consumer) -- deliberately not a
   *  lifecycle framework: one slot, no ordering rules, no unregister.
   *  After a drop it is IGNORED with a one-time warning: a resource on a
   *  dead row would never release. */
  setTeardown(fn: () => void): void;
  /** Tear down the mount (dropping its listeners), deregister, run the
   *  teardown hook. A mountRow host is also removed from the transcript; a
   *  mountInto host belongs to its imperative parent and survives -- only
   *  the tree dies. Idempotent: no second teardown run, host removed at
   *  most once. */
  unmount(): void;
  /** Take the JSX tree down, LEAVE THE HOST attached and emptied:
   *  unmount()'s drop (teardown hook, deregistration incl. the kind+key
   *  index, mount unmount) minus the host removal. Serves the in-flight
   *  tool preview -> committed ToolBlockController upgrade
   *  (message-list.ts claimInflightHost): the tests pin the SAME host node
   *  surviving, and mount() refuses a non-empty container, so the upgrade
   *  needs the host back empty, not gone.
   *  unmount() instead takes the host out of the transcript (node identity
   *  dies); hand-clearing children off a live mount (`host.innerHTML = ""`)
   *  leaves the mount's entry table claiming nodes that no longer exist.
   *  The host's class reset belongs to the caller (row-root attributes are
   *  message-list's); keep it explicit at the call site. Idempotent: a
   *  second takeTree(), or unmount() after it, changes nothing. */
  takeTree(): void;
}

export interface RowMounts {
  /** Create the host div (`className` + any `dataset` identity attributes),
   *  append it through appendRow, and mount `node` into it. Class AND
   *  data-* are stamped BEFORE the append: rows() observers (the retry
   *  sweep, affordance readers like nearestPromptRow) only see the row as
   *  it lands, so an attribute stamped after is missed by the append-time
   *  sweep.
   *  `kind` + `key` register an external identity so an upserting handler
   *  finds its row later (task progress by taskId) without scanning. The
   *  index lives INSIDE this registry: a keyed row and its tree die
   *  together, so unmount/removeRow/unmountAllRows prune it with the live
   *  set -- a parallel Map in message-list needs its own prune at every
   *  one of those sites and drifts the moment a cut path forgets it. Kind
   *  keeps wire-authored ids (queued/echo rows) namespace-isolated from
   *  future kinds; still not a generic state store -- rows looked up
   *  another way (attach-card handle, footer's lastBar) stay unkeyed. */
  mountRow(init: {
    className: string;
    node: JsxChild;
    kind?: string;
    key?: string;
    /** Host data-* identity attributes (e.g. {"data-client-message-id": id}),
     *  applied after `className` and before the append. Only host-root
     *  attributes belong here; anything inside the row is the tree's. */
    dataset?: Record<string, string>;
  }): RowHandle;
  /** Mount `node` as the CHILDREN of an existing (empty) host, appending
   *  the host nowhere. It belongs to the imperative tree that created it --
   *  the image strip's `.message-images` rides inside a still-imperative
   *  user bubble / tool-result host, which a mount may never append into or
   *  reach through. Same teardown registry, so clear()/destroy() kill these
   *  trees too; unmount() drops the tree but leaves the host (unlike
   *  mountRow). No kind/key: nothing looks a strip up by external id. */
  mountInto(host: HTMLElement, node: JsxChild): RowHandle;
  /** The live row mounted under `kind` + `key`, if any. */
  lookup(kind: string, key: string): RowHandle | undefined;
  /** Removal from an external cut site: a mounted row dies as a mount,
   *  anything else is removed raw. */
  removeRow(el: HTMLElement): void;
  /** Unmount every live row mount and drop its host (clear/destroy). */
  unmountAllRows(): void;
  /** Move EVERY registration this registry holds into `dest` -- the
   *  lazy-history handoff (message-list.ts renderOlderEntries): the mirror
   *  renders an older page detached, the splice moves the hosts into the
   *  live container, and teardown ownership follows the nodes, so after
   *  this call exactly ONE registry can tear down each tree. Sound only
   *  when every host this registry holds has moved under `dest`; violating
   *  it transfers ownership of foreign DOM, so a later clear() on the
   *  receiver tears down a tree it never owned.
   *  The receiver takes the live entry AND the keyed-index entry, moved
   *  with the handle under mountRow's last-wins rule (a collision can only
   *  mean a stale replay of a live id, and the loser's later drop keeps its
   *  identity guard); this registry ends EMPTY, so a mirror-side
   *  unmountAllRows()/destroy() can never reach a transferred tree. REFILE,
   *  not copy: each handle's home is reassigned so its later `unmount()`
   *  keeps the RECEIVING registry's maps exact -- copying the handle object
   *  with its home still pointed here leaves stale entries. `dropped`
   *  handles move as nothing; double-unmount across registries is a
   *  non-issue via one-handle-per-host + idempotence. */
  transferAllTo(dest: RowMounts): void;
}

/** The registration state a handle calls home. A handle closes over the
 *  home OBJECT, not the maps, because the lazy-history handoff re-points it
 *  (rehomeTo): dropTree's live and keyed deletes must hit the maps holding
 *  the handle TODAY -- after a splice, the receiving registry. */
interface RegistryHome {
  live: Map<HTMLElement, RegisteredHandle>;
  // kind -> key -> handle. Nested maps, not a joined key: wire ids are
  // arbitrary strings, and no separator choice makes collisions impossible
  // the way one map per kind does.
  keyed: Map<string, Map<string, RegisteredHandle>>;
}

/** The handle plus the registry-internal refile seam, deliberately NOT on
 *  the public RowHandle: transfer is what an OWNING registry does when its
 *  container's content moves to another manager, not something a row or
 *  controller decides for itself. */
interface RegisteredHandle extends RowHandle {
  rehomeTo(to: RegistryHome): void;
}

/** RowMounts -> its home state, so transferAllTo() reaches the RECEIVING
 *  registry's maps without widening the interface. Every RowMounts comes
 *  out of createRowMounts; the WeakMap needs no pruning (entries die with
 *  the registry). */
const registryHomes = new WeakMap<RowMounts, RegistryHome>();

export function createRowMounts(appendRow: (el: HTMLElement) => void): RowMounts {
  const home: RegistryHome = { live: new Map(), keyed: new Map() };
  /** Wrap a live mount in its handle and register it. `ownsHost` marks the
   *  mountRow contract (this registry created and appended the host, so
   *  unmount takes it back down); mountInto hosts stay put under their
   *  imperative parent and only lose their tree. */
  function adopt(host: HTMLElement, mounted: Mounted, init?: { kind?: string; key?: string }, ownsHost = true): RowHandle {
    // Mutable home: reassigned only by rehomeTo() during a transfer.
    let myHome = home;
    let teardown: (() => void) | null = null;
    let dropped = false;
    // Enforcement, not documentation: a bare Mounted.render after the drop
    // reconciles against the emptied entry list and RESURRECTS children
    // into a host nobody in the transcript holds. No throw -- this runs
    // inside browser websocket frame handlers, where a thrown error takes
    // the whole pane down; jsx convention: bare console.warn, once per
    // site.
    let warnedRender = false;
    let warnedSetTeardown = false;
    const rowLabel = () =>
      init?.kind !== undefined && init?.key !== undefined
        ? `${init.kind}/${init.key}`
        : host.className;
    // The shared drop for unmount()/takeTree(): deregister (live + keyed --
    // a dead handle must never answer `lookup`), run the row's teardown
    // exactly once, then take the tree down. What the two callers differ on
    // is the host: unmount returns it to the void, takeTree hands it on.
    function dropTree(): void {
      if (dropped) return; // idempotent: no second teardown pass, no double drop
      dropped = true;
      myHome.live.delete(host);
      if (init !== undefined && init.kind !== undefined && init.key !== undefined) {
        const byKey = myHome.keyed.get(init.kind);
        // Identity guard: registration is last-wins, so the first handle
        // over the same kind+key loses; the loser's teardown must not
        // unindex the winner -- delete only while the entry still points
        // at THIS handle. Keyed callers (queued/echo rows) can collide on
        // a stale replay; the registry-level test pin "two claims, last
        // wins" keeps this guard tested code, not decoration.
        if (byKey && byKey.get(init.key) === handle) {
          byKey.delete(init.key);
          if (byKey.size === 0) myHome.keyed.delete(init.kind);
        }
      }
      if (teardown) {
        const fn = teardown;
        teardown = null;
        fn();
      }
      mounted.unmount();
    }
    const handle: RegisteredHandle = {
      host,
      render(node) {
        if (dropped) {
          if (!warnedRender) {
            warnedRender = true;
            console.warn(`[row-mount] dropped render() for ${rowLabel()}: the row was torn down`);
          }
          return;
        }
        mounted.render(node);
      },
      setTeardown(fn) {
        if (dropped) {
          if (!warnedSetTeardown) {
            warnedSetTeardown = true;
            console.warn(`[row-mount] ignored setTeardown() for ${rowLabel()}: the row was torn down`);
          }
          return;
        }
        teardown = fn;
      },
      unmount() {
        dropTree();
        if (ownsHost) host.remove();
      },
      takeTree(): void {
        dropTree();
      },
      rehomeTo(to: RegistryHome): void {
        if (dropped || to === myHome) return;
        // Unfile from the old home, re-point, register in the new. Map-edit
        // ORDER does not matter (transferAllTo is synchronous; nothing
        // looks up mid-edit) but BOTH maps must move: live is what
        // clear()/destroy() iterate, keyed is what upserting handlers find.
        myHome.live.delete(host);
        if (init !== undefined && init.kind !== undefined && init.key !== undefined) {
          const from = myHome.keyed.get(init.kind);
          if (from && from.get(init.key) === handle) {
            from.delete(init.key);
            if (from.size === 0) myHome.keyed.delete(init.kind);
          }
        }
        myHome = to;
        to.live.set(host, handle);
        if (init !== undefined && init.kind !== undefined && init.key !== undefined) {
          let byKey = to.keyed.get(init.kind);
          if (!byKey) {
            byKey = new Map();
            to.keyed.set(init.kind, byKey);
          }
          byKey.set(init.key, handle); // last-wins, same as adopt
        }
      },
    };
    myHome.live.set(host, handle);
    if (init !== undefined && init.kind !== undefined && init.key !== undefined) {
      let byKey = myHome.keyed.get(init.kind);
      if (!byKey) {
        byKey = new Map();
        myHome.keyed.set(init.kind, byKey);
      }
      byKey.set(init.key, handle);
    }
    return handle;
  }
  // Real HTMLElements satisfy the mount's structural DomNode surface;
  // the DOM lib's ParentNode widening blocks direct assignment (same
  // re-type as the tool-block host handoff, message-list.ts).
  const api: RowMounts = {
    mountRow(init) {
      const host = document.createElement("div");
      host.className = init.className;
      // Identity before the append (see the interface note): a row must
      // speak its dataset the moment it exists as a container child.
      if (init.dataset !== undefined) {
        for (const [name, value] of Object.entries(init.dataset)) host.setAttribute(name, value);
      }
      appendRow(host);
      return adopt(host, mount(init.node, host as unknown as DomNode), init, true);
    },
    mountInto(host, node) {
      return adopt(host, mount(node, host as unknown as DomNode), undefined, false);
    },
    lookup(kind, key) {
      return home.keyed.get(kind)?.get(key);
    },
    /** Removal from an external cut site: a mounted row dies as a mount,
     *  anything else is removed raw. A cut also tears down every registered
     *  mount whose host sits INSIDE the removed subtree: an image strip
     *  mounts into a host the row tree itself renders, and the outer handle
     *  does not know its nested mounts exist -- left alone they stay live,
     *  repaint a detached subtree on a late fetch, and leak until clear().
     *  O(live) per cut; cuts are rare (settleEdit, destroy) and the
     *  streaming hot path never cuts.
     *  ORDER MATTERS: collect nested handles BEFORE the outer drop. The
     *  production shape is a strip host rendered by the cut row's own tree,
     *  and the outer drop detaches that whole subtree -- afterwards `el`
     *  has no children and `el.contains(host)` reads false for exactly
     *  those hosts. A post-drop scan is STRUCTURALLY BLIND; only a pre-drop
     *  copy of `live` can see them. */
    removeRow(el) {
      const nested = [...home.live].filter(([host]) => host !== el && el.contains(host));
      const handle = home.live.get(el);
      if (handle) handle.unmount();
      else el.remove();
      for (const [, h] of nested) h.unmount();
    },
    unmountAllRows() {
      // Snapshot first: unmount() deletes from `live` while we iterate.
      for (const handle of [...home.live.values()]) handle.unmount();
      home.keyed.clear();
    },
    transferAllTo(dest) {
      // Only ever called with another createRowMounts registry; a foreign
      // object has no home to move into, so moving nothing is the safe read.
      // Every live handle moves, keyed entries riding with it: O(live), once
      // per lazy-history page. Handles dropped mid-render are already out of
      // `live` (dropTree unregisters).
      const to = registryHomes.get(dest);
      if (to === undefined || to === home) return;
      for (const handle of [...home.live.values()]) handle.rehomeTo(to);
      // No wholesale keyed sweep: rehomeTo already unfiled each moved
      // handle, and a last-wins loser's keyed slot stays filed where it is.
    },
  };
  registryHomes.set(api, home);
  return api;
}
