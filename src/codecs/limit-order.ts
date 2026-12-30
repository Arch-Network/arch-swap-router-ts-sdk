import { base58 } from "@scure/base";
import { RouterSdkError } from "../errors.js";
import type { CreateLimitOrderParams, LimitOrderAccount, LimitOrderStatus, SpotFee } from "../types.js";
import { assertIntegerRange, decodeAddress, U64_MAX } from "../utils.js";

// PropAMM program/src/limit_order.rs and instruction.rs.
export const CREATE_LIMIT_ORDER_TAG = 7;
export const CANCEL_LIMIT_ORDER_TAG = 8;
export const CREATE_LIMIT_ORDER_DATA_LEN = 58;
export const LIMIT_ORDER_ACCOUNT_LEN = 251;
export const LIMIT_ORDER_V2_ACCOUNT_LEN = 285;

export function spotFeeAmount(input: bigint, fee: SpotFee): bigint {
  if (!Number.isInteger(fee.bps) || fee.bps <= 0 || fee.bps >= 10_000) {
    throw new RouterSdkError("INVALID_INSTRUCTION", "Spot fee must be 1..9999 basis points.");
  }
  return input * BigInt(fee.bps) / 10_000n;
}
const STATUSES: readonly LimitOrderStatus[] = ["open", "filled", "cancelled"];

export function assertOrderId(orderId: Uint8Array): void {
  if (!(orderId instanceof Uint8Array) || orderId.length !== 32) {
    throw new RouterSdkError("INVALID_INSTRUCTION", "orderId must be a 32-byte Uint8Array.");
  }
}

/** Tag 13 appends the fee terms to the same gross order parameters as tag 7. */
export function encodeCreateLimitOrderData(params: CreateLimitOrderParams): Uint8Array {
  assertOrderId(params.orderId);
  if (params.side !== "buy" && params.side !== "sell") {
    throw new RouterSdkError("INVALID_INSTRUCTION", "side must be buy or sell.");
  }
  assertIntegerRange(params.inputAmount, "inputAmount", 1n, U64_MAX);
  assertIntegerRange(params.minOutputAmount, "minOutputAmount", 1n, U64_MAX);
  assertIntegerRange(params.fillAllowanceLamports, "fillAllowanceLamports", 0n, U64_MAX);
  const fee = params.spotFee;
  const data = new Uint8Array(CREATE_LIMIT_ORDER_DATA_LEN + (fee ? 34 : 0));
  const view = new DataView(data.buffer);
  data[0] = CREATE_LIMIT_ORDER_TAG;
  data.set(params.orderId, 1);
  data[33] = params.side === "buy" ? 0 : 1;
  view.setBigUint64(34, params.inputAmount, true);
  view.setBigUint64(42, params.minOutputAmount, true);
  view.setBigUint64(50, params.fillAllowanceLamports, true);
  if (fee) {
    if (spotFeeAmount(params.inputAmount, fee) === 0n) throw new RouterSdkError("INVALID_INSTRUCTION", "Zero spot fee.");
    data[0] = 13;
    view.setUint16(58, fee.bps, true);
    const recipient = decodeAddress(fee.recipient);
    if (recipient.every(byte => byte === 0)) throw new RouterSdkError("INVALID_INSTRUCTION", "Invalid fee recipient.");
    data.set(recipient, 60);
  }
  return data;
}

/** Tag 8 with no arguments. */
export function encodeCancelLimitOrderData(): Uint8Array {
  return Uint8Array.of(CANCEL_LIMIT_ORDER_TAG);
}

const invalid = (message: string) => new RouterSdkError("INVALID_ACCOUNT", `Invalid limit order: ${message}`);

/** Decode and validate as native `decode_limit_order`; owner and PDA checks are separate. */
export function decodeLimitOrder(data: Uint8Array): LimitOrderAccount {
  if (!(data instanceof Uint8Array) || (data.length !== LIMIT_ORDER_ACCOUNT_LEN && data.length !== LIMIT_ORDER_V2_ACCOUNT_LEN)) {
    throw invalid("expected 251 or 285 bytes.");
  }
  const version = data.length === LIMIT_ORDER_ACCOUNT_LEN ? 1 : 2;
  const discriminator = new TextEncoder().encode(`PROPORD${version}`);
  if (discriminator.some((byte, i) => data[i] !== byte) || data[8] !== version) throw invalid("wrong discriminator or version.");
  const status = STATUSES[data[9]!];
  if (!status) throw invalid(`unknown status ${data[9]}.`);
  const side = data[170] === 0 ? "buy" : data[170] === 1 ? "sell" : undefined;
  if (!side) throw invalid(`unknown side ${data[170]}.`);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const key = (offset: number) => base58.encode(data.slice(offset, offset + 32));
  const u64 = (offset: number) => view.getBigUint64(offset, true);
  const order: LimitOrderAccount = {
    ...(version === 2 ? { spotFee: { bps: view.getUint16(251, true), recipient: key(253) } } : {}),
    version, status, config: key(10), owner: key(42), orderId: data.slice(74, 106),
    baseMint: key(106), quoteMint: key(138), side, inputAmount: u64(171), minOutputAmount: u64(179),
    createdAt: u64(187), rentRefund: key(195), fillAllowanceLamports: u64(227),
    closedAt: u64(235), outputAmount: u64(243),
  };
  if (order.baseMint === order.quoteMint) throw invalid("base and quote mints are the same.");
  if (order.inputAmount === 0n || order.minOutputAmount === 0n) throw invalid("zero input or minimum output.");
  const fee = order.spotFee;
  if (fee && (fee.recipient === order.owner || data.subarray(253).every(byte => byte === 0) || fee.bps === 0 || fee.bps >= 10_000 || spotFeeAmount(order.inputAmount, fee) === 0n)) {
    throw invalid("invalid spot fee.");
  }
  return order;
}
