import type { PolicyRecord } from "../../src/contracts/policy";

/** A policy record for a made-up GitHub tool: tier 0 and callable from scripts unless overridden. */
export function record(tool: string, overrides: Partial<PolicyRecord> = {}): PolicyRecord {
  return {
    server: "github",
    tool,
    definitionHash: "a".repeat(64),
    callerRule: "both",
    dataClass: "internal",
    tier: 0,
    sensitive: false,
    outbound: false,
    destinationAllowlist: [],
    quotas: {},
    // A tool that writes must say whether it writes code (contract 1.9.0). The made-up
    // ones here do not, unless a test says otherwise.
    // And how its write is undone (contract 1.10.0).
    ...((overrides.tier ?? 0) > 0 ? { writesCode: false, compensation: `undo ${tool} by hand` } : {}),
    ...overrides,
  };
}
