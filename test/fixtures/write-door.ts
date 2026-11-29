import type { WriteDoor } from "../../src/broker/write-door";

/**
 * A door for writes that lets every write through: for tests of something other than
 * what a project may write to. `send` is where a sent write lands.
 */
export function openDoor(send: WriteDoor["send"]): WriteDoor {
  return { send, check: async () => ({ targets: [] }) };
}
