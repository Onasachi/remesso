/// A signed request to manage the webhooks for a builder code: every payment
/// an integrator's app creates, from whichever of its users' wallets.
///
/// The address webhooks (`webhook-actions.ts`) are signed by the receiving
/// address. A builder code has no address of its own, so it is claimed once,
/// first come first served, by a wallet that then signs for it: EIP-712 over
/// the code, the owner, the endpoint, the chain, the action, a nonce and an
/// expiry. The claim decides only who manages the code's webhooks. The
/// payments are public, and `payment-events?builderCode=` serves them to
/// anyone.
///
/// Pure: the checks that need neither the database nor the chain. The typed
/// data is in `webhook-actions.ts`, which the SDK carries a copy of, so an
/// integrator signs exactly what we verify. `webhooks` verifies with viem's `verifyTypedData` (ERC-1271 too).
import {
  BUILDER_CODE,
  BUILDER_CODE_ACTIONS,
  type BuilderCodeAction,
  type BuilderCodeActionName,
  endpointProblem,
  MAX_ACTION_TTL_SECS,
  WEBHOOK_DOMAIN,
} from "./webhook-actions.ts";

export { BUILDER_CODE, BUILDER_CODE_ACTIONS, BUILDER_CODE_TYPES, builderCodeTypedData } from "./webhook-actions.ts";
export type { BuilderCodeAction, BuilderCodeActionName } from "./webhook-actions.ts";

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const NONCE = /^[A-Za-z0-9_-]{8,128}$/;
const SIGNATURE = /^0x(?:[0-9a-fA-F]{2}){65,4096}$/;

export function checkBuilderCodeAction(
  body: Record<string, unknown>,
  nowSecs: number,
): { ok: true; action: BuilderCodeAction } | { ok: false; error: string } {
  const action = String(body.action ?? "");
  if (!(BUILDER_CODE_ACTIONS as readonly string[]).includes(action)) {
    return { ok: false, error: `action must be one of ${BUILDER_CODE_ACTIONS.join(", ")}` };
  }
  const code = String(body.builderCode ?? "");
  if (!BUILDER_CODE.test(code)) return { ok: false, error: "builderCode must be 1 to 32 of a-z, 0-9 and _" };

  const owner = String(body.owner ?? "");
  if (!ADDRESS.test(owner)) return { ok: false, error: "owner must be a 0x address" };

  const url = String(body.url ?? "");
  if (action !== "claim") {
    const bad = endpointProblem(url);
    if (bad) return { ok: false, error: bad };
  }

  if (Number(body.chainId) !== WEBHOOK_DOMAIN.chainId) {
    return { ok: false, error: `chainId must be ${WEBHOOK_DOMAIN.chainId} (Celo mainnet)` };
  }
  const nonce = String(body.nonce ?? "");
  if (!NONCE.test(nonce)) return { ok: false, error: "nonce must be 8 to 128 letters, digits, - or _" };

  const expiry = Number(body.expiry);
  if (!Number.isSafeInteger(expiry)) return { ok: false, error: "expiry must be unix seconds" };
  if (expiry <= nowSecs) return { ok: false, error: "this signed request has expired" };
  if (expiry > nowSecs + MAX_ACTION_TTL_SECS) return { ok: false, error: "expiry must be within an hour" };

  const signature = String(body.signature ?? "");
  if (!SIGNATURE.test(signature)) return { ok: false, error: "signature must be a hex signature" };

  return {
    ok: true,
    action: {
      code,
      owner: owner as `0x${string}`,
      url,
      chainId: WEBHOOK_DOMAIN.chainId,
      action: action as BuilderCodeActionName,
      nonce,
      expiry,
      signature: signature as `0x${string}`,
    },
  };
}
