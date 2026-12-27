/**
 * Shared display values for Platform HTTP responses.
 *
 * `platform-types` currently owns the complete field catalogue while the
 * operations contract is being introduced.  Re-exporting it here gives both
 * modules one display-row type and provides a stable extraction point for the
 * next split, without changing existing UI call sites.
 */
export type {
  JsonObject,
  JsonPrimitive,
  JsonValue,
  PlatformItem,
} from "./platform-types.js";
