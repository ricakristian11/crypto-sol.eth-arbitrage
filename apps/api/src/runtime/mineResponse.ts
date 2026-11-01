/**
 * POST /api/patterns/mine response. The contract lives in `@arb/core/wire` (`MineResponseWireSchema`,
 * ARCHITECTURE §6) like every other payload the API emits; this module keeps the strict variant the
 * route tests assert against (no unknown keys may leave the orchestrator).
 */
import { MineResponseWireSchema as WireSchema, type MineResponseWire } from '@arb/core';

export const MineResponseWireSchema = WireSchema.strict();
export type MineResponse = MineResponseWire;
