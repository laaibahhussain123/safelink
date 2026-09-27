/**
 * Helpers for searching household nodes. `node_id` is a UUID column, and Postgres cannot run
 * text operators like ILIKE on a UUID — so partial-ID searches use a UUID range instead.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string) {
  return UUID_RE.test(value.trim());
}

function formatUuid(hex32: string) {
  return `${hex32.slice(0, 8)}-${hex32.slice(8, 12)}-${hex32.slice(12, 16)}-${hex32.slice(16, 20)}-${hex32.slice(20, 32)}`;
}

/** "74bb1e" -> { from: "74bb1e00-0000-…", to: "74bb1eff-ffff-…" }, or null if not hex. */
export function uuidPrefixRange(prefix: string) {
  const hex = prefix.trim().toLowerCase().replace(/-/g, "");
  if (!hex || !/^[0-9a-f]+$/.test(hex) || hex.length > 32) return null;
  return {
    from: formatUuid((hex + "0".repeat(32)).slice(0, 32)),
    to: formatUuid((hex + "f".repeat(32)).slice(0, 32)),
  };
}

export type ParsedNodeSearch =
  | { kind: "none" }
  | { kind: "number"; nodeNumber: number }
  | { kind: "id"; nodeId: string }
  | { kind: "prefix"; prefix: string }
  | { kind: "invalid" };

/**
 * Understands every way a node can be typed or pasted:
 * "59", "Node 59", "Node 59 - 74bb1eea", "#59", a full UUID, or the first characters of a UUID.
 */
export function parseNodeSearch(raw: string | null | undefined): ParsedNodeSearch {
  const value = (raw ?? "").trim();
  if (!value) return { kind: "none" };

  const labelled = value.match(/^(?:node|tower)?\s*#?\s*(\d+)(?:\s*[-–—:]\s*([0-9a-f-]+))?\s*$/i);
  if (labelled && (/^\d+$/.test(value) || /^(node|tower|#)/i.test(value))) {
    return { kind: "number", nodeNumber: Number(labelled[1]) };
  }

  if (isUuid(value)) return { kind: "id", nodeId: value.toLowerCase() };
  if (uuidPrefixRange(value)) return { kind: "prefix", prefix: value.toLowerCase() };
  if (/^\d+$/.test(value)) return { kind: "number", nodeNumber: Number(value) };
  return { kind: "invalid" };
}
