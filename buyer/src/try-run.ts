/**
 * The demo buyer behind the gateway's public "Try it" page (GET /try). One question, one purchase, through the
 * same steps as `npm run demo` (buyer/src/purchase.ts): registry search, card hash against the chain, badge,
 * the seller's zero-knowledge identity proof, payTo = on-chain agentWallet, then x402 against the card's public endpoint, paying from the demo buyer's account.
 *
 * Run by the gateway as `node dist/src/try-run.js` (compiled at build time; no tsx at run time):
 *   stdin   the question (UTF-8, at most 1000 characters)
 *   stdout  one JSON event per line: the purchase events, then {"type":"done", ...} or {"type":"error", ...}
 *   env     BUYER_ADDRESS + BUYER_PRIVATE_KEY (the gateway maps them from TRY_BUYER_*), NETWORK, TRUSTED_REGISTRY,
 *           CCD_SUBMIT=wallet-proxy, and the buyer's usual optional settings (CONCORDIUM_MCP_URL, WARMUP_SECONDS, ...)
 * Nothing secret is written to stdout or stderr.
 */
import { budget } from "./asset.js";
import { knownSellers, type Limits, payingFetch } from "./pay.js";
import { askOne, checkSellerIdentity, discover, type Emit, makeWaker, payEvents, type PurchaseEvent, reportingSigner, trustEvent, trustSeller } from "./purchase.js";
import { sellerProofChecker } from "./seller-identity.js";
import { assertRegistryOn, TESTNET_CAIP2 } from "./registry.js";
import { balanceReader, buyerAccount } from "./wallet.js";
import { warmupTimeoutMs } from "./warmup.js";

export type TryEvent =
  | PurchaseEvent
  | { type: "balance"; address: string; microccd: string | null; asset: string }
  | { type: "done"; paid: string; status: string | null; transaction: string | null; auditId: string | null; endpoint: string; maxRssMb: number }
  | { type: "error"; message: string };

const QUESTION_MAX = 1000;

async function readStdin(): Promise<string> {
  let raw = "";
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (raw.length > QUESTION_MAX * 4) break;
  }
  return raw.trim();
}

const write = (event: TryEvent) => process.stdout.write(`${JSON.stringify(event)}\n`);

async function main() {
  const question = await readStdin();
  if (question.length < 3 || question.length > QUESTION_MAX) throw new Error(`The question must be 3 to ${QUESTION_MAX} characters.`);
  const emit: Emit = write;
  const network = process.env.NETWORK || TESTNET_CAIP2;
  assertRegistryOn(network);
  const { asset, maxAmount } = budget();
  const limits: Limits = { network, asset, maxAmount };
  const account = buyerAccount();
  const balance = balanceReader(network, asset);
  const wake = makeWaker(warmupTimeoutMs(), emit);

  const { given, candidates } = await discover(process.env, emit);
  const seller = await trustSeller(given, candidates, wake, emit);
  emit(trustEvent(seller));
  if (!seller.report.ok) throw new Error(`Agent ${seller.agent.token_id} failed the trust checks: refusing to pay it.`);
  const endpoint = seller.report.endpoint!;
  await wake(endpoint);
  const sellerIdentity = sellerProofChecker();
  await checkSellerIdentity(seller, sellerIdentity, network, emit);

  const signer = reportingSigner(account.signer, account.address, emit);
  const pay = payingFetch({ address: account.address, signer }, limits, knownSellers(seller), { ...payEvents(emit), sellerIdentity });
  const start = await balance(account.address);
  write({ type: "balance", address: account.address, microccd: start === null ? null : start.toString(), asset });
  const outcome = await askOne(question, { pay, balance, address: account.address, network, endpoint }, emit);
  write({
    type: "done", paid: outcome.paid.toString(), status: outcome.status, transaction: outcome.transaction, auditId: outcome.auditId, endpoint,
    maxRssMb: Math.round(process.resourceUsage().maxRSS / 1024),
  });
}

/** Exit once stdout has been flushed (open keep-alive sockets would otherwise hold the process). */
const exit = (code: number) => process.stdout.write("", () => process.exit(code));

main().then(
  () => exit(0),
  (error) => {
    write({ type: "error", message: error instanceof Error ? error.message : String(error) });
    exit(1);
  },
);
