/**
 * Checks for tool arguments that end up inside code evaluated in Zotero.
 *
 * The SDK's Server checks the shape of a tools/call request and of its result,
 * not the arguments against the tool's inputSchema, so a parameter declared as
 * a number or an enum can arrive as any JSON value. Whatever a handler splices
 * into evaluated code therefore goes through JSON.stringify (strings) or
 * through these checks (numbers, enums), which let only a finite number or a
 * listed value through.
 *
 * Imports nothing from index.ts, so tests can load it without starting the MCP
 * server (#33).
 */

/**
 * The finite number in `args[name]`, or undefined when the argument is absent
 * (undefined or null). A numeric string is taken as its number, so a client
 * that sends "42" keeps working. Anything else throws, naming the argument.
 */
export function optionalNumber(
  args: Record<string, unknown>,
  name: string,
  options: { integer?: boolean } = {}
): number | undefined {
  const raw = args[name];
  if (raw === undefined || raw === null) return undefined;
  const value = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    (options.integer && !Number.isInteger(value))
  ) {
    throw new Error(
      `Invalid ${name}: expected ${options.integer ? "an integer" : "a number"}, got ${JSON.stringify(raw)}`
    );
  }
  return value;
}

/**
 * `args[name]` when it is one of `allowed`, `fallback` when the argument is
 * absent or empty. Anything else throws, listing the allowed values.
 */
export function optionalEnum<T extends string>(
  args: Record<string, unknown>,
  name: string,
  allowed: readonly T[],
  fallback: T
): T {
  const raw = args[name];
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (typeof raw === "string" && (allowed as readonly string[]).includes(raw)) {
    return raw as T;
  }
  throw new Error(
    `Invalid ${name}: expected one of ${allowed.join(", ")}, got ${JSON.stringify(raw)}`
  );
}
